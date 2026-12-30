import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer as createViteServer } from 'vite'
import {
  buildListInvoicesParams,
  countInvoicesByStatus,
  encodeUintHex,
  parseInvoiceItem,
  parseListInvoicesResult,
  parsePositiveLimit,
  parseTimeInputToMs,
  scanInvoices,
} from '../src/lib/invoices'
import type { MonitoredNode } from '../src/lib/storage'

const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0')

const sampleNode: MonitoredNode = {
  id: 'node-1',
  name: 'fiber-1',
  rpcUrl: 'http://127.0.0.1:8227',
  createdAt: 0,
}

function makeRawInvoice(n: number, overrides: Partial<{
  status: string
  amount: string | null
  timestamp: string
  description: string
  expiryHex: string
  udtScript: string
}> = {}) {
  const attrs: Record<string, unknown>[] = [
    { description: overrides.description ?? `Invoice #${n}` },
    { expiry_time: overrides.expiryHex ?? '0xe10' },
    { final_htlc_minimum_expiry_delta: '0x5265c00' },
    { hash_algorithm: 'sha256' },
    { payee_public_key: '02' + 'ab'.repeat(32) },
    { feature: ['basic_mpp'] },
    { fallback_addr: 'ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsq' },
    { payment_secret: hash(n + 100) },
    { trampoline_route_hint: '03' + 'cd'.repeat(32) },
  ]
  if (overrides.udtScript) {
    attrs.push({ udt_script: overrides.udtScript })
  }
  return {
    invoice_address: `fibt1invoice${n}`,
    status: overrides.status ?? 'Open',
    invoice: {
      currency: 'Fibt',
      amount: overrides.amount === undefined ? '0x5f5e100' : overrides.amount,
      signature: '11'.repeat(65),
      data: {
        timestamp: overrides.timestamp ?? '0x195d0f2a000',
        payment_hash: hash(n),
        attrs,
      },
    },
  }
}

test('buildListInvoicesParams encodes hex values, canonicalizes statuses and validates bounds', () => {
  assert.deepEqual(buildListInvoicesParams(), {})

  assert.deepEqual(
    buildListInvoicesParams({
      statuses: ['Received', 'Open', 'Open'],
      createdAtStartMs: 0,
      createdAtEndMs: 1700000000000,
      limit: 50,
      after: hash(7).toUpperCase(),
      tenantId: '  tenant-alpha  ',
    }),
    {
      statuses: ['Open', 'Received'],
      created_at_start: '0x0',
      created_at_end: '0x18bcfe56800',
      limit: '0x32',
      after: hash(7),
      tenant_id: 'tenant-alpha',
    },
  )

  assert.deepEqual(
    buildListInvoicesParams({
      statuses: ['Open', 'Received', 'Paid', 'Expired', 'Cancelled'],
      limit: 15,
      tenantId: '   ',
    }),
    { limit: '0xf' },
  )

  assert.equal(encodeUintHex(0), '0x0')
  assert.equal(encodeUintHex(500), '0x1f4')
  assert.equal(parsePositiveLimit('0x32'), 50)
  assert.equal(parsePositiveLimit('500'), 500)
  assert.equal(parseTimeInputToMs('0x10'), 16n)
  assert.equal(parseTimeInputToMs('1700000000000'), 1700000000000n)
  assert.equal(parseTimeInputToMs('2026-01-01T00:00:00Z'), BigInt(Date.parse('2026-01-01T00:00:00Z')))
  assert.equal(parseTimeInputToMs(''), null)

  assert.throws(() => buildListInvoicesParams({ statuses: [] }), /statuses must not be empty/)
  assert.throws(
    () => buildListInvoicesParams({ createdAtStartMs: 200, createdAtEndMs: 100 }),
    /created_at_start must not exceed created_at_end/,
  )
  assert.throws(() => buildListInvoicesParams({ limit: 0 }), /limit must be between 1 and 500/)
  assert.throws(() => buildListInvoicesParams({ limit: 501 }), /limit must be between 1 and 500/)
  assert.throws(() => buildListInvoicesParams({ after: '0x1234' }), /32-byte payment hash/)
  assert.throws(() => parseTimeInputToMs('not-a-date'), /Invalid timestamp/)
})

test('parseInvoiceItem preserves u128 amounts, amountless invoices and all attributes', () => {
  const largeU128Hex = '0x100000000000000000000'
  const udt = parseInvoiceItem(
    makeRawInvoice(1, {
      status: 'Received',
      amount: largeU128Hex,
      udtScript: '0xdeadbeef',
      description: 'Hold invoice',
      expiryHex: '0x708',
    }),
  )
  assert.equal(udt.invoiceAddress, 'fibt1invoice1')
  assert.equal(udt.status, 'Received')
  assert.equal(udt.currency, 'Fibt')
  assert.equal(udt.amountDecimal, BigInt(largeU128Hex).toString())
  assert.equal(udt.amountHex, largeU128Hex)
  assert.equal(udt.paymentHash, hash(1))
  assert.equal(udt.timestampMs, Number(BigInt('0x195d0f2a000')))
  assert.equal(udt.expirySeconds, 1800)
  assert.equal(udt.expiresAtMs, Number(BigInt('0x195d0f2a000')) + 1_800_000)
  assert.equal(udt.description, 'Hold invoice')
  assert.equal(udt.hashAlgorithm, 'sha256')
  assert.equal(udt.finalExpiryDeltaMs, 0x5265c00)
  assert.equal(udt.udtScript, '0xdeadbeef')
  assert.deepEqual(udt.features, ['basic_mpp'])
  assert.equal(udt.trampolineRouteHint, '03' + 'cd'.repeat(32))

  const amountless = parseInvoiceItem(makeRawInvoice(2, { amount: null, status: 'Expired' }))
  assert.equal(amountless.amountDecimal, null)
  assert.equal(amountless.amountHex, null)
  assert.equal(amountless.status, 'Expired')

  assert.throws(() => parseListInvoicesResult(null), /invalid response/)
  assert.throws(() => parseListInvoicesResult({}), /missing invoices array/)
  assert.throws(() => parseListInvoicesResult({ invoices: [], last_cursor: 123 }), /invalid last_cursor/)
})

test('scanInvoices follows last_cursor across empty filtered pages until cursor is null', async () => {
  const seenParams: unknown[] = []
  const pages = [
    { invoices: [], last_cursor: hash(1000) },
    { invoices: [makeRawInvoice(1001, { status: 'Received' })], last_cursor: hash(1001) },
    { invoices: [], last_cursor: null },
  ]
  let idx = 0
  const rpc = async <T>(_node: MonitoredNode, method: string, params?: unknown): Promise<T> => {
    assert.equal(method, 'list_invoices')
    seenParams.push(params)
    return pages[idx++] as T
  }

  const res = await scanInvoices(
    sampleNode,
    { statuses: ['Received'], limit: 50, tenantId: 'tenant-1' },
    { rpc },
  )
  assert.equal(res.complete, true)
  assert.equal(res.truncated, false)
  assert.equal(res.pagesScanned, 3)
  assert.equal(res.emptyPages, 2)
  assert.equal(res.lastCursor, null)
  assert.equal(res.invoices.length, 1)
  assert.equal(res.invoices[0].paymentHash, hash(1001))
  assert.deepEqual(countInvoicesByStatus(res.invoices), {
    Open: 0,
    Received: 1,
    Paid: 0,
    Expired: 0,
    Cancelled: 0,
  })
  assert.deepEqual(seenParams, [
    { statuses: ['Received'], limit: '0x32', tenant_id: 'tenant-1' },
    { statuses: ['Received'], limit: '0x32', tenant_id: 'tenant-1', after: hash(1000) },
    { statuses: ['Received'], limit: '0x32', tenant_id: 'tenant-1', after: hash(1001) },
  ])
})

test('scanInvoices supports stopOnFirstMatch, maxPages truncation and rejects stagnant cursors', async () => {
  let calls = 0
  const rpcMatchOnSecond = async <T>(): Promise<T> => {
    calls += 1
    if (calls === 1) return { invoices: [], last_cursor: hash(1000) } as T
    return { invoices: [makeRawInvoice(1001, { status: 'Open' })], last_cursor: hash(1001) } as T
  }
  const stopped = await scanInvoices(
    sampleNode,
    { statuses: ['Open'] },
    { rpc: rpcMatchOnSecond, stopOnFirstMatch: true, maxPages: 5 },
  )
  assert.equal(stopped.pagesScanned, 2)
  assert.equal(stopped.emptyPages, 1)
  assert.equal(stopped.invoices.length, 1)
  assert.equal(stopped.complete, false)
  assert.equal(stopped.truncated, false)
  assert.equal(stopped.lastCursor, hash(1001))

  const truncated = await scanInvoices(
    sampleNode,
    {},
    {
      rpc: async <T>() => ({ invoices: [], last_cursor: hash(500) }) as T,
      maxPages: 1,
    },
  )
  assert.equal(truncated.complete, false)
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.lastCursor, hash(500))

  await assert.rejects(
    () => scanInvoices(
      sampleNode,
      { after: hash(500) },
      { rpc: async <T>() => ({ invoices: [], last_cursor: hash(500) }) as T, maxPages: 3 },
    ),
    /last_cursor did not advance/,
  )
})

test('InvoicesCard renders invoices, empty-page continuation banner and errors cleanly', async (t) => {
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  })
  t.after(() => vite.close())
  const { default: InvoicesCard } = await vite.ssrLoadModule('/src/components/InvoicesCard.tsx')
  const { I18nContext: ViteI18nContext, translations: viteTranslations } = await vite.ssrLoadModule('/src/lib/i18n.ts')

  const populatedPage = parseListInvoicesResult({
    invoices: [
      makeRawInvoice(1, { status: 'Paid', description: 'Coffee order' }),
      makeRawInvoice(2, { status: 'Received', udtScript: '0x1234', description: 'UDT hold' }),
    ],
    last_cursor: null,
  })
  const htmlPopulated = renderToStaticMarkup(
    createElement(
      ViteI18nContext.Provider,
      { value: viteTranslations.en },
      createElement(InvoicesCard, {
        selectedNode: sampleNode,
        initialPages: [populatedPage],
        disableAutoLoad: true,
      }),
    ),
  )
  assert.match(htmlPopulated, /Invoices \(list_invoices\)/)
  assert.match(htmlPopulated, /Scan complete/)
  assert.match(htmlPopulated, /Coffee order/)
  assert.match(htmlPopulated, /UDT hold/)
  assert.match(htmlPopulated, /UDT/)
  assert.match(htmlPopulated, /Paid/)
  assert.match(htmlPopulated, /Received/)

  const emptyWithCursorPage = parseListInvoicesResult({
    invoices: [],
    last_cursor: hash(1000),
  })
  const htmlEmptyCursor = renderToStaticMarkup(
    createElement(
      ViteI18nContext.Provider,
      { value: viteTranslations.zh },
      createElement(InvoicesCard, {
        selectedNode: sampleNode,
        initialPages: [emptyWithCursorPage],
        disableAutoLoad: true,
      }),
    ),
  )
  assert.match(htmlEmptyCursor, /仍有未扫描区间/)
  assert.match(htmlEmptyCursor, /继续扫描/)
  assert.match(htmlEmptyCursor, /自动查找下一批/)

  const htmlError = renderToStaticMarkup(
    createElement(
      ViteI18nContext.Provider,
      { value: viteTranslations.en },
      createElement(InvoicesCard, {
        selectedNode: sampleNode,
        initialPages: [],
        initialError: 'Method not found',
        disableAutoLoad: true,
      }),
    ),
  )
  assert.match(htmlError, /Failed to fetch list_invoices/)
  assert.match(htmlError, /Method not found/)
})
