import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  DEFAULT_INVOICES_LIMIT,
  INVOICE_STATUSES,
  MAX_INVOICES_LIMIT,
  RECOVERY_INVOICES_LIMIT,
  isInvoiceStatus,
  parsePositiveLimit,
  parseTimeInputToMs,
  type InvoiceStatus,
} from '../src/lib/invoices'
import { DEFAULT_SAFETY_WINDOW_MINUTES, paymentFilters } from '../src/lib/tlcMonitor'
import type { MonitoredNode } from '../src/lib/storage'

export const usage = `fiber-monitor [check | tlc | payment HASH | force-close | overview | invoices] [options]
fiber-monitor history FILE_OR_DIR [--hash HASH | --balances] [--pretty]

Read-only Fiber monitoring. Run from the repository after npm ci.
  check               Full TLC safety check. Per-node verdicts and findings.
                      Exits 0 only when clear unless --fail-on warning is set.
  tlc                 All Payment Hash groups, highest risk first (default)
  payment HASH        Check both channels and TLCs for an exact 32-byte hash.
  force-close         Force-closed channels, including channels without TLCs
  overview            Node availability, chain, peers, channels and latency
  invoices            List locally issued invoices via list_invoices
  history             Read encrypted inspection archives offline using
                      FIBER_HISTORY_KEY or ~/.config/fiber-monitor/history.key
  --balances          Export private balance samples for the web UI or CLI.
                      Set FIBER_BALANCE_CACHE to the exported JSON file path.

Choose one source:
  --node [NAME=]URL   Fiber HTTP(S) endpoint. Repeat for multiple nodes.
  --config PATH       JSON array of {name, rpcUrl, tokenEnv?}. Use - for stdin.
  FIBER_NODES_JSON    JSON array of {name, rpcUrl, tokenEnv?}. Reference a
                      FIBER_NODE_TOKEN_N variable or use an inline token.
  FIBER_RPC_URL       Single node from environment, optional FIBER_RPC_TOKEN.
                      Tokens are read from the environment only.

Scan options:
  --hash HASH         Same scope as payment HASH
  --filter FILTER     tlc groups: ${paymentFilters.join(', ')}
  --onchain MODE      auto (default), all or off. Auto uses public mainnet/testnet
                      CKB RPCs for relevant force closes, paired cooperative
                      closes and cleared relay links. All or an exact hash
                      checks funding for all payment channels in scope.
                      Use off for Fiber-only scans.
  --ckb-rpc URL       Override CKB RPC for one chain. Required for custom chains.
                      check also accepts FIBER_CKB_RPC_URL.
  --window-minutes N  Safety window (default ${DEFAULT_SAFETY_WINDOW_MINUTES})
  --timeout-ms N      Per RPC timeout (default 10000)
  --summary           Omit payment, force-close, invoice and individual finding details
  --evidence          Include payment routes and force closes in a check report
  --fail-on LEVEL     check: warning (review-only reports exit 0)
                      Other scans: risk, danger or attention (before --filter)

Invoice options (invoices command only):
  --status LIST       Filter statuses (${INVOICE_STATUSES.join(', ')}). Repeatable or comma-separated.
  --created-at-start  Inclusive lower bound (Unix ms, 0x hex ms, or ISO timestamp)
  --created-at-end    Inclusive upper bound (Unix ms, 0x hex ms, or ISO timestamp)
  --limit N           Matches per page, 1-${MAX_INVOICES_LIMIT} or 0x hex (default ${DEFAULT_INVOICES_LIMIT}, or ${RECOVERY_INVOICES_LIMIT} with --all)
  --after HASH        Resume strictly after this 32-byte payment hash (single node)
  --tenant-id ID      Hosted LSP tenant namespace to query
  --all               Follow last_cursor until null, including across empty pages
  --max-pages N       Maximum RPC pages per node with --all (default 100)

Output:
  --json              Compact JSON (default)
  --pretty            Indent JSON
  -h, --help          Show this help

Exit codes: 0 completed, 1 failed, 2 invalid arguments/config, 3 partial data,
            4 check needs review or --fail-on matched. Missing data takes precedence.
Examples:
  ./fiber-monitor check --config nodes.local --pretty
  ./fiber-monitor tlc --node relay=http://127.0.0.1:8227 --filter risk
  ./fiber-monitor payment "$HASH" --config nodes.local --pretty
  ./fiber-monitor invoices --node relay=http://127.0.0.1:8227 --status Open,Received --all --pretty
  ./fiber-monitor overview --config -
`

export class UsageError extends Error {}

function choice<T extends string>(raw: string, allowed: readonly T[], option: string): T {
  const value = allowed.find(item => item === raw)
  if (!value) throw new UsageError(`--${option} must be one of ${allowed.join(', ')}`)
  return value
}

function positive(raw: string, option: string, max: number): number {
  if (!/^[1-9]\d*$/.test(raw) || Number(raw) > max) throw new UsageError(`--${option} requires an integer from 1 to ${max}`)
  return Number(raw)
}

function endpoint(value: unknown, label: string): string {
  if (typeof value === 'string') {
    try {
      const url = new URL(value)
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash) return url.href
    } catch {
      throw new UsageError(`Invalid ${label} URL`)
    }
  }
  throw new UsageError(`${label} requires an HTTP(S) URL without credentials or fragment`)
}

function nodeSpec(value: string) {
  const match = /^([^=:/]+)=(.*)$/.exec(value)
  return match ? { name: match[1], rpcUrl: match[2] } : { rpcUrl: value }
}

function readNodes(config: string | undefined, urls: string[] | undefined): MonitoredNode[] {
  if (config !== undefined && urls) throw new UsageError('Choose either --config or --node')
  let input: unknown
  let fromEnvJson = false
  if (config !== undefined) {
    try {
      input = JSON.parse(readFileSync(config === '-' ? 0 : config, 'utf8'))
    } catch {
      throw new UsageError('Cannot read config or parse JSON')
    }
  } else if (urls) {
    input = urls.map(nodeSpec)
  } else if (process.env.FIBER_NODES_JSON) {
    if (process.env.FIBER_RPC_URL || process.env.FIBER_RPC_TOKEN) {
      throw new UsageError('Choose either FIBER_NODES_JSON or the single-node environment variables')
    }
    fromEnvJson = true
    try {
      input = JSON.parse(process.env.FIBER_NODES_JSON)
    } catch {
      throw new UsageError('Invalid JSON in FIBER_NODES_JSON')
    }
  } else if (process.env.FIBER_RPC_URL) {
    input = [{ rpcUrl: process.env.FIBER_RPC_URL, tokenEnv: process.env.FIBER_RPC_TOKEN ? 'FIBER_RPC_TOKEN' : undefined }]
  } else {
    throw new UsageError('Specify --node, --config, FIBER_NODES_JSON or FIBER_RPC_URL. See --help.')
  }
  if (!Array.isArray(input) || input.length === 0) throw new UsageError('Expected a nonempty JSON array of nodes')
  const names = new Set<string>()
  const endpoints = new Set<string>()
  const fields = ['name', 'rpcUrl', 'tokenEnv']
  if (fromEnvJson) fields.push('token')
  return input.map((entry, i) => {
    const label = `node ${i + 1}`
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).some(key => !fields.includes(key))) {
      throw new UsageError(`Invalid ${label}. Allowed fields: ${fields.join(', ')}`)
    }
    const { name, rpcUrl, tokenEnv } = entry
    const url = endpoint(rpcUrl, label)
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || /[|\r\n]/.test(name))) {
      throw new UsageError(`Invalid name for ${label}`)
    }
    const id = name?.trim() ?? `node-${i + 1}`
    if (names.has(id) || endpoints.has(url)) throw new UsageError(`Duplicate name or endpoint for ${label}`)
    names.add(id)
    endpoints.add(url)
    let token: string | undefined
    if (fromEnvJson && entry.token !== undefined) {
      if (tokenEnv !== undefined) throw new UsageError(`Choose token or tokenEnv for ${label}`)
      if (typeof entry.token !== 'string' || !entry.token.trim() || /[\r\n]/.test(entry.token)) {
        throw new UsageError(`Invalid token for ${label}`)
      }
      token = entry.token.trim()
    } else if (tokenEnv !== undefined) {
      const allowed = fromEnvJson ? /^FIBER_NODE_TOKEN_[1-9]\d*$/ : /^[A-Za-z_][A-Za-z0-9_]*$/
      if (typeof tokenEnv !== 'string' || !allowed.test(tokenEnv)) {
        throw new UsageError(`Invalid tokenEnv for ${label}`)
      }
      token = process.env[tokenEnv]?.trim()
      if (!token) throw new UsageError(`Token environment variable missing or empty for ${label}`)
      if (/[\r\n]/.test(token)) throw new UsageError(`Invalid token for ${label}`)
    }
    return { id, name: id, rpcUrl: url, token, createdAt: 0 }
  })
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        node: { type: 'string', multiple: true },
        config: { type: 'string' },
        hash: { type: 'string' },
        filter: { type: 'string' },
        onchain: { type: 'string' },
        'ckb-rpc': { type: 'string' },
        'window-minutes': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'fail-on': { type: 'string' },
        status: { type: 'string', multiple: true },
        'created-at-start': { type: 'string' },
        'created-at-end': { type: 'string' },
        limit: { type: 'string' },
        after: { type: 'string' },
        'tenant-id': { type: 'string' },
        all: { type: 'boolean' },
        'max-pages': { type: 'string' },
        summary: { type: 'boolean' },
        evidence: { type: 'boolean' },
        pretty: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    })
  } catch {
    throw new UsageError('Invalid option or missing value. See --help.')
  }
}

function parseInvoiceStatuses(rawValues: string[] | undefined): InvoiceStatus[] | undefined {
  if (!rawValues) return undefined
  const seen = new Set<InvoiceStatus>()
  for (const item of rawValues) {
    const parts = item.split(',').map((s) => s.trim())
    if (parts.length === 0 || parts.some((p) => !p)) {
      throw new UsageError(`--status must be one or more of ${INVOICE_STATUSES.join(', ')}`)
    }
    for (const part of parts) {
      if (!isInvoiceStatus(part)) {
        throw new UsageError(`--status must be one or more of ${INVOICE_STATUSES.join(', ')}`)
      }
      seen.add(part)
    }
  }
  if (seen.size === 0) {
    throw new UsageError(`--status must be one or more of ${INVOICE_STATUSES.join(', ')}`)
  }
  return INVOICE_STATUSES.filter((s) => seen.has(s))
}

function parseInvoiceTimestamp(raw: string | undefined, option: string): bigint | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) throw new UsageError(`--${option} requires a non-empty timestamp`)
  try {
    const parsed = parseTimeInputToMs(trimmed)
    if (parsed === null) throw new UsageError(`--${option} requires a non-empty timestamp`)
    return parsed
  } catch {
    throw new UsageError(`Invalid --${option} timestamp`)
  }
}

export function parseOptions(argv: string[]) {
  const { values, positionals } = parse(argv)
  if (values.help) return null
  const command = positionals[0] ?? 'tlc'
  if (command !== 'check' && command !== 'tlc' && command !== 'overview' && command !== 'payment' && command !== 'force-close' && command !== 'invoices') {
    throw new UsageError('Unknown command. Choose check, tlc, payment, force-close, overview or invoices')
  }
  if (positionals.length > (command === 'payment' ? 2 : 1)) throw new UsageError('Unexpected positional argument. See --help.')
  if (command === 'payment' && (!positionals[1] || values.hash !== undefined)) throw new UsageError('Expected payment HASH')
  if (command !== 'tlc' && (values.hash !== undefined || values.filter !== undefined)) throw new UsageError('--filter and --hash require tlc')
  const invoiceOnlySet = [
    values.status, values['created-at-start'], values['created-at-end'],
    values.limit, values.after, values['tenant-id'], values.all, values['max-pages'],
  ].some((v) => v !== undefined)
  if (command !== 'invoices' && invoiceOnlySet) {
    throw new UsageError('Invoice options require the invoices command')
  }
  if (command === 'overview' && [values.onchain, values['ckb-rpc'], values['window-minutes'], values['fail-on'], values.summary].some(v => v !== undefined)) {
    throw new UsageError('overview accepts node sources, --timeout-ms and output formatting only')
  }
  if (command === 'invoices' && [values.onchain, values['ckb-rpc'], values['window-minutes'], values['fail-on'], values.evidence].some(v => v !== undefined)) {
    throw new UsageError('invoices does not accept TLC or on-chain options')
  }
  const hash = (positionals[1] ?? values.hash)?.toLowerCase()
  if (hash !== undefined && !/^0x[0-9a-f]{64}$/.test(hash)) throw new UsageError('Expected a 0x-prefixed 32-byte payment hash')
  const filter = choice(values.filter ?? 'all', paymentFilters, 'filter')
  const onchain = choice(values.onchain ?? (command === 'check' ? 'all' : 'auto'), ['auto', 'off', 'all'], 'onchain')
  if (command === 'check' && onchain !== 'all') throw new UsageError('check requires full on-chain coverage.')
  if (values.evidence && (command !== 'check' || values.summary)) throw new UsageError('--evidence requires check without --summary')
  const ckbUrl = values['ckb-rpc'] ?? (command === 'check' ? process.env.FIBER_CKB_RPC_URL || undefined : undefined)
  const ckbRpc = ckbUrl === undefined ? undefined : endpoint(ckbUrl, 'CKB RPC')
  if (ckbRpc && onchain === 'off') throw new UsageError('--ckb-rpc conflicts with --onchain off')
  const failOn = values['fail-on'] === undefined ? undefined :
    choice(values['fail-on'], command === 'check' ? ['warning'] : ['risk', 'danger', 'attention'], 'fail-on')
  const windowMinutes = positive(values['window-minutes'] ?? String(DEFAULT_SAFETY_WINDOW_MINUTES), 'window-minutes', Math.floor(Number.MAX_SAFE_INTEGER / 60000))
  const timeoutMs = positive(values['timeout-ms'] ?? '10000', 'timeout-ms', 2_147_483_647)
  const nodes = readNodes(values.config, values.node)

  const invoiceStatuses = parseInvoiceStatuses(values.status)
  const invoiceCreatedAtStartMs = parseInvoiceTimestamp(values['created-at-start'], 'created-at-start')
  const invoiceCreatedAtEndMs = parseInvoiceTimestamp(values['created-at-end'], 'created-at-end')
  if (
    invoiceCreatedAtStartMs !== undefined &&
    invoiceCreatedAtEndMs !== undefined &&
    invoiceCreatedAtStartMs > invoiceCreatedAtEndMs
  ) {
    throw new UsageError('--created-at-start must not exceed --created-at-end')
  }
  const invoiceAll = Boolean(values.all)
  if (values['max-pages'] !== undefined && !invoiceAll) {
    throw new UsageError('--max-pages requires --all')
  }
  const invoiceMaxPages = positive(values['max-pages'] ?? '100', 'max-pages', 10_000)
  let invoiceLimit = invoiceAll ? RECOVERY_INVOICES_LIMIT : DEFAULT_INVOICES_LIMIT
  if (values.limit !== undefined) {
    try {
      invoiceLimit = parsePositiveLimit(values.limit)
    } catch {
      throw new UsageError(`--limit must be an integer or 0x hex between 1 and ${MAX_INVOICES_LIMIT}`)
    }
  }
  const invoiceAfter = values.after?.trim().toLowerCase()
  if (invoiceAfter !== undefined) {
    if (!/^0x[0-9a-f]{64}$/.test(invoiceAfter)) {
      throw new UsageError('--after expects a 0x-prefixed 32-byte payment hash')
    }
    if (nodes.length > 1) {
      throw new UsageError('--after can only be used with a single node')
    }
  }
  const invoiceTenantId = values['tenant-id']?.trim()
  if (values['tenant-id'] !== undefined && !invoiceTenantId) {
    throw new UsageError('--tenant-id must not be empty')
  }

  return {
    command, hash, filter, onchain, ckbRpc, failOn, windowMinutes, timeoutMs, nodes,
    summary: values.summary, evidence: values.evidence, pretty: values.pretty,
    invoiceStatuses, invoiceCreatedAtStartMs, invoiceCreatedAtEndMs,
    invoiceLimit, invoiceAfter, invoiceTenantId, invoiceAll, invoiceMaxPages,
  }
}

export type Options = NonNullable<ReturnType<typeof parseOptions>>
