import type { MonitoredNode } from './storage'
import { callFiberRpc } from './rpc'

export const INVOICE_STATUSES = ['Open', 'Received', 'Paid', 'Expired', 'Cancelled'] as const

export type InvoiceStatus = (typeof INVOICE_STATUSES)[number]

export const PENDING_INVOICE_STATUSES: readonly InvoiceStatus[] = ['Open', 'Received']

export const DEFAULT_INVOICES_LIMIT = 15

export const RECOVERY_INVOICES_LIMIT = 50

export const MAX_INVOICES_LIMIT = 500

export type ListInvoicesFilter = {
  statuses?: readonly InvoiceStatus[]
  createdAtStartMs?: number | bigint | null
  createdAtEndMs?: number | bigint | null
  limit?: number
  after?: string | null
  tenantId?: string | null
}

export type ListInvoicesRpcParams = {
  statuses?: InvoiceStatus[]
  created_at_start?: string
  created_at_end?: string
  limit?: string
  after?: string
  tenant_id?: string
}

export type ParsedInvoiceItem = {
  invoiceAddress: string
  status: string
  currency: string | null
  amountHex: string | null
  amountDecimal: string | null
  paymentHash: string | null
  timestampMs: number | null
  timestampHex: string | null
  expirySeconds: number | null
  expiresAtMs: number | null
  description: string | null
  hashAlgorithm: string | null
  payeePublicKey: string | null
  udtScript: string | null
  fallbackAddr: string | null
  finalExpiryDeltaMs: number | null
  features: string[]
  paymentSecret: string | null
  trampolineRouteHint: string | null
  signature: string | null
  raw: Record<string, unknown>
}

export type ListInvoicesPage = {
  invoices: ParsedInvoiceItem[]
  lastCursor: string | null
  raw: Record<string, unknown>
}

export type ScanInvoicesOptions = {
  rpc?: <T>(node: MonitoredNode, method: string, params?: unknown) => Promise<T>
  maxPages?: number
  stopOnFirstMatch?: boolean
  onPage?: (page: ListInvoicesPage, pageNumber: number) => void
}

export type ScanInvoicesResult = {
  invoices: ParsedInvoiceItem[]
  pages: ListInvoicesPage[]
  pagesScanned: number
  emptyPages: number
  lastCursor: string | null
  complete: boolean
  truncated: boolean
}

const HASH256_RE = /^0x[0-9a-fA-F]{64}$/
const HEX_UINT_RE = /^0x[0-9a-fA-F]+$/
const DEC_UINT_RE = /^\d+$/

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asString(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key]
  return typeof v === 'string' ? v : null
}

export function isInvoiceStatus(value: string): value is InvoiceStatus {
  return (INVOICE_STATUSES as readonly string[]).includes(value)
}

export function encodeUintHex(value: number | bigint): string {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('Expected a non-negative integer')
    return `0x${value.toString(16)}`
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Expected a non-negative integer')
  }
  return `0x${BigInt(value).toString(16)}`
}

export function parseUintHexToBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!HEX_UINT_RE.test(trimmed)) return null
  try {
    return BigInt(trimmed)
  } catch {
    return null
  }
}

export function parseUintHexToNumber(value: unknown): number | null {
  const big = parseUintHexToBigInt(value)
  if (big === null || big > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return Number(big)
}

export function parsePositiveLimit(raw: string | number): number {
  let n: number
  if (typeof raw === 'number') {
    n = raw
  } else {
    const trimmed = raw.trim()
    if (!trimmed) throw new Error('limit must be a positive integer')
    if (HEX_UINT_RE.test(trimmed)) {
      const big = BigInt(trimmed)
      if (big <= 0n || big > BigInt(MAX_INVOICES_LIMIT)) {
        throw new Error(`limit must be between 1 and ${MAX_INVOICES_LIMIT}`)
      }
      n = Number(big)
    } else if (DEC_UINT_RE.test(trimmed)) {
      n = Number(trimmed)
    } else {
      throw new Error('limit must be a positive integer or 0x-prefixed hex')
    }
  }
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_INVOICES_LIMIT) {
    throw new Error(`limit must be between 1 and ${MAX_INVOICES_LIMIT}`)
  }
  return n
}

export function parseTimeInputToMs(raw: string): bigint | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (HEX_UINT_RE.test(trimmed)) {
    return BigInt(trimmed)
  }
  if (DEC_UINT_RE.test(trimmed)) {
    return BigInt(trimmed)
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid timestamp: ${trimmed}`)
  }
  return BigInt(Math.trunc(parsed))
}

function normalizeTimestampMs(value: number | bigint | null | undefined, label: string): bigint | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${label} must be non-negative`)
    return value
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer`)
  }
  return BigInt(value)
}

export function buildListInvoicesParams(filter: ListInvoicesFilter = {}): ListInvoicesRpcParams {
  const params: ListInvoicesRpcParams = {}

  if (filter.statuses !== undefined) {
    if (filter.statuses.length === 0) {
      throw new Error('statuses must not be empty')
    }
    const seen = new Set<InvoiceStatus>()
    for (const s of filter.statuses) {
      if (!isInvoiceStatus(s)) {
        throw new Error(`Invalid invoice status: ${String(s)}`)
      }
      seen.add(s)
    }
    const ordered = INVOICE_STATUSES.filter((s) => seen.has(s))
    if (ordered.length < INVOICE_STATUSES.length) {
      params.statuses = ordered
    }
  }

  const startMs = normalizeTimestampMs(filter.createdAtStartMs, 'created_at_start')
  const endMs = normalizeTimestampMs(filter.createdAtEndMs, 'created_at_end')
  if (startMs !== null && endMs !== null && startMs > endMs) {
    throw new Error('created_at_start must not exceed created_at_end')
  }
  if (startMs !== null) {
    params.created_at_start = encodeUintHex(startMs)
  }
  if (endMs !== null) {
    params.created_at_end = encodeUintHex(endMs)
  }

  if (filter.limit !== undefined) {
    const limit = parsePositiveLimit(filter.limit)
    params.limit = encodeUintHex(limit)
  }

  if (filter.after !== undefined && filter.after !== null) {
    const after = filter.after.trim().toLowerCase()
    if (after) {
      if (!HASH256_RE.test(after)) {
        throw new Error('after must be a 0x-prefixed 32-byte payment hash')
      }
      params.after = after
    }
  }

  if (filter.tenantId !== undefined && filter.tenantId !== null) {
    const tenantId = filter.tenantId.trim()
    if (tenantId) {
      params.tenant_id = tenantId
    }
  }

  return params
}

export function parseInvoiceItem(raw: unknown): ParsedInvoiceItem {
  const obj = asRecord(raw)
  const invoiceAddress = asString(obj, 'invoice_address') ?? ''
  const status = typeof obj.status === 'string'
    ? obj.status
    : obj.status != null
      ? JSON.stringify(obj.status)
      : ''

  const invoice = asRecord(obj.invoice)
  const data = asRecord(invoice.data)
  const currency = asString(invoice, 'currency') ?? asString(data, 'currency')
  const amountHex = asString(invoice, 'amount')
  const amountBig = parseUintHexToBigInt(amountHex)
  const amountDecimal = amountBig !== null
    ? amountBig.toString()
    : typeof invoice.amount === 'number' && Number.isFinite(invoice.amount)
      ? String(invoice.amount)
      : null

  const paymentHash = asString(data, 'payment_hash') ?? asString(invoice, 'payment_hash')
  const timestampHex = asString(data, 'timestamp')
  const timestampMs = parseUintHexToNumber(timestampHex)
  const signature = asString(invoice, 'signature')

  let description = asString(invoice, 'description')
  let expirySeconds: number | null = null
  let hashAlgorithm: string | null = null
  let payeePublicKey: string | null = null
  let udtScript: string | null = null
  let fallbackAddr: string | null = null
  let finalExpiryDeltaMs: number | null = null
  let features: string[] = []
  let paymentSecret: string | null = null
  let trampolineRouteHint: string | null = null

  const attrs = Array.isArray(data.attrs) ? data.attrs : []
  for (const attr of attrs) {
    const attrObj = asRecord(attr)
    if (typeof attrObj.description === 'string') {
      description = attrObj.description
    }
    if (attrObj.expiry_time !== undefined) {
      const secs = parseUintHexToNumber(attrObj.expiry_time)
      if (secs !== null) expirySeconds = secs
    }
    if (attrObj.final_htlc_minimum_expiry_delta !== undefined) {
      const ms = parseUintHexToNumber(attrObj.final_htlc_minimum_expiry_delta)
      if (ms !== null) finalExpiryDeltaMs = ms
    } else if (finalExpiryDeltaMs === null && attrObj.final_htlc_timeout !== undefined) {
      const ms = parseUintHexToNumber(attrObj.final_htlc_timeout)
      if (ms !== null) finalExpiryDeltaMs = ms
    }
    if (typeof attrObj.hash_algorithm === 'string') {
      hashAlgorithm = attrObj.hash_algorithm
    }
    if (typeof attrObj.payee_public_key === 'string') {
      payeePublicKey = attrObj.payee_public_key
    }
    if (typeof attrObj.udt_script === 'string') {
      udtScript = attrObj.udt_script
    }
    if (typeof attrObj.fallback_addr === 'string') {
      fallbackAddr = attrObj.fallback_addr
    }
    if (Array.isArray(attrObj.feature)) {
      features = attrObj.feature.filter((f): f is string => typeof f === 'string')
    }
    if (typeof attrObj.payment_secret === 'string') {
      paymentSecret = attrObj.payment_secret
    }
    if (typeof attrObj.trampoline_route_hint === 'string') {
      trampolineRouteHint = attrObj.trampoline_route_hint
    }
  }

  const expiresAtMs =
    timestampMs !== null && expirySeconds !== null
      ? timestampMs + expirySeconds * 1000
      : null

  return {
    invoiceAddress,
    status,
    currency,
    amountHex,
    amountDecimal,
    paymentHash,
    timestampMs,
    timestampHex,
    expirySeconds,
    expiresAtMs,
    description,
    hashAlgorithm,
    payeePublicKey,
    udtScript,
    fallbackAddr,
    finalExpiryDeltaMs,
    features,
    paymentSecret,
    trampolineRouteHint,
    signature,
    raw: obj,
  }
}

export function parseListInvoicesResult(raw: unknown): ListInvoicesPage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('list_invoices: invalid response')
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.invoices)) {
    throw new Error('list_invoices: missing invoices array')
  }
  const cursorRaw = obj.last_cursor
  if (cursorRaw !== undefined && cursorRaw !== null && typeof cursorRaw !== 'string') {
    throw new Error('list_invoices: invalid last_cursor')
  }
  const lastCursor = typeof cursorRaw === 'string' && cursorRaw.trim().length > 0
    ? cursorRaw.trim()
    : null
  return {
    invoices: obj.invoices.map(parseInvoiceItem),
    lastCursor,
    raw: obj,
  }
}

export async function fetchListInvoicesPage(
  node: MonitoredNode,
  filter: ListInvoicesFilter = {},
  rpc: <T>(n: MonitoredNode, method: string, params?: unknown) => Promise<T> = callFiberRpc,
): Promise<ListInvoicesPage> {
  const params = buildListInvoicesParams(filter)
  const raw = await rpc<unknown>(node, 'list_invoices', params)
  return parseListInvoicesResult(raw)
}

export async function scanInvoices(
  node: MonitoredNode,
  filter: ListInvoicesFilter = {},
  options: ScanInvoicesOptions = {},
): Promise<ScanInvoicesResult> {
  const rpc = options.rpc ?? callFiberRpc
  const maxPages = options.maxPages ?? 100
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error('maxPages must be a positive integer')
  }

  const pages: ListInvoicesPage[] = []
  const invoices: ParsedInvoiceItem[] = []
  let emptyPages = 0
  let after = filter.after ?? null
  let lastCursor: string | null = null
  let complete = false

  for (let i = 0; i < maxPages; i++) {
    const page = await fetchListInvoicesPage(node, { ...filter, after }, rpc)
    pages.push(page)
    options.onPage?.(page, i + 1)
    if (page.invoices.length === 0) {
      emptyPages += 1
    } else {
      invoices.push(...page.invoices)
    }
    lastCursor = page.lastCursor
    if (lastCursor === null) {
      complete = true
      break
    }
    if (after && lastCursor.toLowerCase() === after.toLowerCase()) {
      throw new Error('list_invoices: last_cursor did not advance')
    }
    if (options.stopOnFirstMatch && page.invoices.length > 0) {
      break
    }
    after = lastCursor
  }

  return {
    invoices,
    pages,
    pagesScanned: pages.length,
    emptyPages,
    lastCursor,
    complete,
    truncated: !complete && !(options.stopOnFirstMatch && invoices.length > 0),
  }
}

export function invoiceStatusPillClass(status: string): string {
  if (status === 'Paid') return 'pillOk'
  if (status === 'Received') return 'pillWarn'
  if (status === 'Cancelled' || status === 'Expired') return 'pillBad'
  return ''
}

export function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const parts: string[] = []
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (mins) parts.push(`${mins}m`)
  if (secs || parts.length === 0) parts.push(`${secs}s`)
  return parts.slice(0, 2).join(' ')
}

export function formatInvoiceAmountDisplay(item: ParsedInvoiceItem): string {
  if (item.amountDecimal === null) return '—'
  return item.amountHex ? `${item.amountDecimal} (${item.amountHex})` : item.amountDecimal
}

export function countInvoicesByStatus(invoices: readonly ParsedInvoiceItem[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const status of INVOICE_STATUSES) counts[status] = 0
  for (const inv of invoices) {
    counts[inv.status] = (counts[inv.status] ?? 0) + 1
  }
  return counts
}
