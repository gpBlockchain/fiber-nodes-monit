import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '../lib/clipboard'
import { formatCkbBalance } from '../lib/ckb'
import { shorten } from '../lib/format'
import { useT } from '../lib/i18n'
import {
  DEFAULT_INVOICES_LIMIT,
  INVOICE_STATUSES,
  PENDING_INVOICE_STATUSES,
  RECOVERY_INVOICES_LIMIT,
  fetchListInvoicesPage,
  formatDurationSeconds,
  formatInvoiceAmountDisplay,
  invoiceStatusPillClass,
  scanInvoices,
  type InvoiceStatus,
  type ListInvoicesFilter,
  type ListInvoicesPage,
  type ParsedInvoiceItem,
} from '../lib/invoices'
import type { MonitoredNode } from '../lib/storage'

const LIMIT_OPTIONS = [15, 50, 100, 500] as const
const AUTO_SCAN_MAX_PAGES = 10

type QuerySnapshot = {
  statuses: InvoiceStatus[]
  limit: number
  createdStart: string
  createdEnd: string
  tenantId: string
}

const DEFAULT_QUERY: QuerySnapshot = {
  statuses: [],
  limit: DEFAULT_INVOICES_LIMIT,
  createdStart: '',
  createdEnd: '',
  tenantId: '',
}

function parseDateTimeInputToMs(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms) || ms < 0) return null
  return Math.trunc(ms)
}

function buildFilterFromQuery(q: QuerySnapshot): { filter?: ListInvoicesFilter; error?: string } {
  const startMs = parseDateTimeInputToMs(q.createdStart)
  const endMs = parseDateTimeInputToMs(q.createdEnd)
  if (startMs !== null && endMs !== null && startMs > endMs) {
    return { error: 'range' }
  }
  const filter: ListInvoicesFilter = {
    limit: q.limit,
    createdAtStartMs: startMs,
    createdAtEndMs: endMs,
    tenantId: q.tenantId.trim() || undefined,
  }
  if (q.statuses.length > 0 && q.statuses.length < INVOICE_STATUSES.length) {
    filter.statuses = q.statuses
  }
  return { filter }
}

function formatMsLocal(ms: number | null): string {
  if (ms === null) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString()
}

function formatInvoiceAmountCell(item: ParsedInvoiceItem, amountlessLabel: string) {
  if (item.amountDecimal === null) {
    return <span className="dim">{amountlessLabel}</span>
  }
  if (item.udtScript) {
    return (
      <div style={{ display: 'grid', gap: 2 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span>{item.amountDecimal}</span>
          <span className="pill" style={{ fontSize: 9, padding: '1px 5px' }}>UDT</span>
        </div>
        {item.amountHex ? <span className="dim" style={{ fontSize: 10 }}>{item.amountHex}</span> : null}
      </div>
    )
  }
  const ckb = formatCkbBalance(BigInt(item.amountDecimal))
  return (
    <div style={{ display: 'grid', gap: 2 }}>
      <span>{ckb} CKB</span>
      <span className="dim" style={{ fontSize: 10 }}>{formatInvoiceAmountDisplay(item)}</span>
    </div>
  )
}

export type InvoicesCardProps = {
  selectedNode: MonitoredNode | null
  initialPages?: ListInvoicesPage[]
  initialError?: string
  disableAutoLoad?: boolean
}

export default function InvoicesCard({
  selectedNode,
  initialPages,
  initialError,
  disableAutoLoad,
}: InvoicesCardProps) {
  const t = useT()
  const [query, setQuery] = useState<QuerySnapshot>(DEFAULT_QUERY)
  const [draftStart, setDraftStart] = useState('')
  const [draftEnd, setDraftEnd] = useState('')
  const [draftTenant, setDraftTenant] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [pages, setPages] = useState<ListInvoicesPage[]>(() => initialPages ?? [])
  const [pageIndex, setPageIndex] = useState(0)
  const [loading, setLoading] = useState(false)
  const [autoScanCount, setAutoScanCount] = useState(0)
  const [autoScanNote, setAutoScanNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(() => initialError ?? null)
  const [expandedRows, setExpandedRows] = useState<Set<string>>(() => new Set())
  const requestSeqRef = useRef(0)

  const executeFreshScan = useCallback(async (nextQuery: QuerySnapshot) => {
    if (!selectedNode) return
    const built = buildFilterFromQuery(nextQuery)
    if (built.error || !built.filter) {
      setError(t.invoicesRangeError)
      return
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    setAutoScanCount(0)
    setAutoScanNote(null)
    setError(null)
    try {
      const page = await fetchListInvoicesPage(selectedNode, built.filter)
      if (seq !== requestSeqRef.current) return
      setPages([page])
      setPageIndex(0)
      setExpandedRows(new Set())
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false)
      }
    }
  }, [selectedNode, t.invoicesRangeError])

  useEffect(() => {
    if (disableAutoLoad || !selectedNode || initialPages !== undefined) return
    const timer = window.setTimeout(() => {
      void executeFreshScan(DEFAULT_QUERY)
    }, 0)
    return () => {
      window.clearTimeout(timer)
      requestSeqRef.current += 1
    }
  }, [disableAutoLoad, selectedNode, initialPages, executeFreshScan])

  const applyQueryAndScan = useCallback((nextQuery: QuerySnapshot) => {
    setQuery(nextQuery)
    void executeFreshScan(nextQuery)
  }, [executeFreshScan])

  const toggleStatus = (status: InvoiceStatus) => {
    const exists = query.statuses.includes(status)
    const next = exists
      ? query.statuses.filter((s) => s !== status)
      : INVOICE_STATUSES.filter((s) => s === status || query.statuses.includes(s))
    const normalized = next.length === INVOICE_STATUSES.length ? [] : next
    applyQueryAndScan({ ...query, statuses: normalized })
  }

  const selectAllStatuses = () => {
    applyQueryAndScan({ ...query, statuses: [] })
  }

  const selectPendingPreset = () => {
    const nextLimit = query.limit < RECOVERY_INVOICES_LIMIT ? RECOVERY_INVOICES_LIMIT : query.limit
    applyQueryAndScan({
      ...query,
      statuses: [...PENDING_INVOICE_STATUSES],
      limit: nextLimit,
    })
  }

  const handleLimitChange = (nextLimit: number) => {
    applyQueryAndScan({ ...query, limit: nextLimit })
  }

  const applyAdvancedFilters = () => {
    applyQueryAndScan({
      ...query,
      createdStart: draftStart,
      createdEnd: draftEnd,
      tenantId: draftTenant,
    })
  }

  const resetAllFilters = () => {
    setDraftStart('')
    setDraftEnd('')
    setDraftTenant('')
    applyQueryAndScan(DEFAULT_QUERY)
  }

  const loadNextPage = useCallback(async () => {
    if (!selectedNode) return
    if (pageIndex < pages.length - 1) {
      setPageIndex((prev) => prev + 1)
      setAutoScanNote(null)
      return
    }
    const lastPage = pages[pages.length - 1]
    if (!lastPage?.lastCursor) return
    const built = buildFilterFromQuery(query)
    if (built.error || !built.filter) {
      setError(t.invoicesRangeError)
      return
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    setAutoScanCount(0)
    setAutoScanNote(null)
    setError(null)
    try {
      const page = await fetchListInvoicesPage(selectedNode, {
        ...built.filter,
        after: lastPage.lastCursor,
      })
      if (seq !== requestSeqRef.current) return
      setPages((prev) => [...prev, page])
      setPageIndex(pages.length)
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false)
      }
    }
  }, [selectedNode, pageIndex, pages, query, t.invoicesRangeError])

  const findNextMatch = useCallback(async () => {
    if (!selectedNode) return
    const existingMatchIdx = pages.findIndex((p, idx) => idx > pageIndex && p.invoices.length > 0)
    if (existingMatchIdx !== -1) {
      setPageIndex(existingMatchIdx)
      setAutoScanNote(null)
      return
    }
    const lastPage = pages[pages.length - 1]
    if (!lastPage?.lastCursor) {
      if (pageIndex < pages.length - 1) {
        setPageIndex(pages.length - 1)
      }
      return
    }
    const built = buildFilterFromQuery(query)
    if (built.error || !built.filter) {
      setError(t.invoicesRangeError)
      return
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    setAutoScanCount(0)
    setAutoScanNote(null)
    setError(null)
    try {
      const result = await scanInvoices(
        selectedNode,
        { ...built.filter, after: lastPage.lastCursor },
        {
          maxPages: AUTO_SCAN_MAX_PAGES,
          stopOnFirstMatch: true,
          onPage: (_page, n) => {
            if (seq === requestSeqRef.current) setAutoScanCount(n)
          },
        },
      )
      if (seq !== requestSeqRef.current) return
      if (result.pages.length > 0) {
        const nextPages = [...pages, ...result.pages]
        setPages(nextPages)
        setPageIndex(nextPages.length - 1)
      }
      if (result.invoices.length === 0 && result.lastCursor !== null) {
        setAutoScanNote(t.invoicesAutoScanStopped(result.pagesScanned))
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false)
        setAutoScanCount(0)
      }
    }
  }, [selectedNode, pageIndex, pages, query, t])

  const loadPrevPage = () => {
    setPageIndex((prev) => Math.max(0, prev - 1))
    setAutoScanNote(null)
  }

  const toggleRow = (key: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const currentPage = pages[pageIndex] ?? null
  const currentInvoices = currentPage?.invoices ?? []
  const hasMoreAfterCurrent =
    pageIndex < pages.length - 1 || Boolean(currentPage?.lastCursor)
  const isEmptyWithCursor =
    currentPage !== null && currentInvoices.length === 0 && currentPage.lastCursor !== null
  const isPendingPresetActive =
    query.statuses.length === PENDING_INVOICE_STATUSES.length &&
    PENDING_INVOICE_STATUSES.every((s) => query.statuses.includes(s))
  const advancedFilterCount =
    (query.createdStart ? 1 : 0) + (query.createdEnd ? 1 : 0) + (query.tenantId.trim() ? 1 : 0)
  const draftStartMs = parseDateTimeInputToMs(draftStart)
  const draftEndMs = parseDateTimeInputToMs(draftEnd)
  const draftRangeInvalid = draftStartMs !== null && draftEndMs !== null && draftStartMs > draftEndMs

  return (
    <section className="card">
      <div className="cardHeader" style={{ flexWrap: 'wrap', gap: 12 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="cardTitle">{t.invoicesTitle}</div>
            {currentPage ? (
              <span className={`pill ${currentPage.lastCursor === null ? 'pillOk' : 'pillWarn'}`} style={{ fontSize: 10 }}>
                {currentPage.lastCursor === null ? t.invoicesScanComplete : t.invoicesMoreAvailable}
              </span>
            ) : null}
          </div>
          <div className="muted" style={{ fontSize: 11 }}>
            {pages.length > 0
              ? `${t.pageInfo(currentInvoices.length, pages.length)} · ${t.invoicesOrderNote}`
              : t.invoicesOrderNote}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11 }} className="muted">
            <span>{t.invoicesLimitLabel}</span>
            <select
              className="input"
              value={query.limit}
              onChange={(e) => handleLimitChange(Number(e.target.value))}
              disabled={!selectedNode || loading}
              style={{ padding: '4px 8px', fontSize: 11, width: 'auto' }}
            >
              {LIMIT_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt} (0x{opt.toString(16)})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btnGhost"
            onClick={() => setFiltersOpen((v) => !v)}
            style={{ padding: '6px 10px', borderRadius: 10, fontSize: 11 }}
          >
            {t.invoicesFiltersToggle}
            {advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ''}
          </button>
          <button
            type="button"
            className="btn btnGhost"
            onClick={() => void executeFreshScan(query)}
            disabled={loading || !selectedNode}
            style={{ padding: '6px 12px', borderRadius: 10, minWidth: 72 }}
          >
            {loading
              ? autoScanCount > 0
                ? t.invoicesScanningPages(autoScanCount)
                : t.paymentsLoading
              : t.invoicesFreshScan}
          </button>
          <span className="muted" style={{ fontSize: 12 }}>
            {t.pageLabel(pageIndex + 1, pages.length || 1)}
          </span>
          <button
            type="button"
            className="btn btnGhost"
            onClick={loadPrevPage}
            disabled={pageIndex === 0 || loading}
            style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
          >
            {t.prevPage}
          </button>
          <button
            type="button"
            className="btn btnGhost"
            onClick={() => void loadNextPage()}
            disabled={loading || !selectedNode || !hasMoreAfterCurrent}
            style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
          >
            {loading
              ? t.paymentsLoading
              : isEmptyWithCursor
                ? t.invoicesContinueScan
                : t.nextPage}
          </button>
        </div>
      </div>

      <div className="invFilterBar">
        <div className="invChipRow">
          <button
            type="button"
            className={`invChip ${query.statuses.length === 0 ? 'invChipActive' : ''}`}
            disabled={!selectedNode || loading}
            onClick={selectAllStatuses}
          >
            {t.invoicesFilterAll}
          </button>
          <button
            type="button"
            className={`invChip ${isPendingPresetActive ? 'invChipActive' : ''}`}
            disabled={!selectedNode || loading}
            onClick={selectPendingPreset}
          >
            {t.invoicesFilterPending}
          </button>
          <span className="invChipDivider" />
          {INVOICE_STATUSES.map((status) => {
            const active = query.statuses.includes(status)
            return (
              <button
                key={status}
                type="button"
                className={`invChip ${active ? 'invChipActive' : ''}`}
                disabled={!selectedNode || loading}
                onClick={() => toggleStatus(status)}
              >
                {status}
              </button>
            )
          })}
        </div>

        {filtersOpen ? (
          <div className="invAdvancedGrid">
            <div className="field">
              <div className="label">{t.invoicesCreatedStart}</div>
              <input
                type="datetime-local"
                className="input"
                style={{ padding: '6px 10px', fontSize: 12 }}
                value={draftStart}
                onChange={(e) => setDraftStart(e.target.value)}
              />
            </div>
            <div className="field">
              <div className="label">{t.invoicesCreatedEnd}</div>
              <input
                type="datetime-local"
                className="input"
                style={{ padding: '6px 10px', fontSize: 12 }}
                value={draftEnd}
                onChange={(e) => setDraftEnd(e.target.value)}
              />
            </div>
            <div className="field">
              <div className="label">{t.invoicesTenantId}</div>
              <input
                type="text"
                className="input"
                style={{ padding: '6px 10px', fontSize: 12 }}
                value={draftTenant}
                onChange={(e) => setDraftTenant(e.target.value)}
                placeholder={t.invoicesTenantPlaceholder}
              />
            </div>
            <div className="invAdvancedActions">
              <button
                type="button"
                className="btn"
                style={{ padding: '7px 12px', fontSize: 12 }}
                disabled={!selectedNode || loading || draftRangeInvalid}
                onClick={applyAdvancedFilters}
              >
                {t.invoicesApplyFreshScan}
              </button>
              <button
                type="button"
                className="btn btnGhost"
                style={{ padding: '7px 12px', fontSize: 12 }}
                disabled={!selectedNode || loading}
                onClick={resetAllFilters}
              >
                {t.invoicesResetFilters}
              </button>
            </div>
            {draftRangeInvalid ? (
              <div style={{ gridColumn: '1 / -1', color: 'var(--bad)', fontSize: 11 }}>
                {t.invoicesRangeError}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {error ? (
        <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--line)' }}>
          <div className="dangerRow">
            <div>
              <div style={{ fontWeight: 600, fontSize: 12 }}>{t.invoicesFetchFailed}</div>
              <div className="smallNote">{error}</div>
            </div>
            <button
              type="button"
              className="btn"
              onClick={() => void executeFreshScan(query)}
              disabled={!selectedNode || loading}
            >
              {t.retry}
            </button>
          </div>
        </div>
      ) : null}

      {isEmptyWithCursor ? (
        <div className="invEmptyCursorBanner">
          <div className="smallNote" style={{ color: 'rgba(255, 230, 179, 0.92)' }}>
            {autoScanNote ?? t.invoicesEmptyPageWithCursor}
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btnGhost"
              style={{ padding: '6px 10px', fontSize: 11 }}
              disabled={loading || !selectedNode}
              onClick={() => void loadNextPage()}
            >
              {t.invoicesContinueScan}
            </button>
            <button
              type="button"
              className="btn"
              style={{ padding: '6px 10px', fontSize: 11 }}
              disabled={loading || !selectedNode}
              onClick={() => void findNextMatch()}
            >
              {loading && autoScanCount > 0
                ? t.invoicesScanningPages(autoScanCount)
                : t.invoicesFindNextMatch}
            </button>
          </div>
        </div>
      ) : null}

      <div className="cardBody" style={{ padding: 0, maxHeight: 520, overflow: 'auto' }}>
        {selectedNode && pages.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 20 }}></th>
                <th>payment_hash</th>
                <th>status</th>
                <th>amount</th>
                <th>currency</th>
                <th>created_at</th>
                <th>expiry</th>
                <th>description</th>
                <th>invoice_address</th>
              </tr>
            </thead>
            <tbody>
              {currentInvoices.length > 0 ? (
                currentInvoices.map((inv, idx) => {
                  const rowKey = inv.paymentHash ?? inv.invoiceAddress ?? `inv-${pageIndex}-${idx}`
                  const expanded = expandedRows.has(rowKey)
                  const statusClass = invoiceStatusPillClass(inv.status)
                  return (
                    <Fragment key={rowKey}>
                      <tr
                        onClick={() => toggleRow(rowKey)}
                        style={{ cursor: 'pointer', background: expanded ? 'rgba(255,255,255,0.03)' : undefined }}
                      >
                        <td className="muted" style={{ fontSize: 10 }}>
                          {expanded ? '▼' : '▶'}
                        </td>
                        <td className="monoSmall" title={inv.paymentHash ?? ''}>
                          {inv.paymentHash ? (
                            <span
                              className="ctHashCopy"
                              onClick={(e) => {
                                e.stopPropagation()
                                void copyToClipboard(inv.paymentHash!)
                              }}
                            >
                              {shorten(inv.paymentHash, 14, 10)}
                            </span>
                          ) : '—'}
                        </td>
                        <td>
                          <span className={`pill ${statusClass}`}>{inv.status || '—'}</span>
                        </td>
                        <td className="monoSmall">
                          {formatInvoiceAmountCell(inv, t.invoicesAmountless)}
                        </td>
                        <td className="monoSmall">{inv.currency ?? '—'}</td>
                        <td className="monoSmall">{formatMsLocal(inv.timestampMs)}</td>
                        <td className="monoSmall">
                          {inv.expirySeconds !== null ? (
                            <div style={{ display: 'grid', gap: 2 }}>
                              <span>{formatDurationSeconds(inv.expirySeconds)}</span>
                              {inv.expiresAtMs !== null ? (
                                <span className="dim" style={{ fontSize: 10 }}>
                                  {formatMsLocal(inv.expiresAtMs)}
                                </span>
                              ) : null}
                            </div>
                          ) : '—'}
                        </td>
                        <td
                          style={{
                            maxWidth: 180,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={inv.description ?? ''}
                        >
                          {inv.description ?? <span className="dim">—</span>}
                        </td>
                        <td className="monoSmall" title={inv.invoiceAddress}>
                          {inv.invoiceAddress ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span>{shorten(inv.invoiceAddress, 12, 8)}</span>
                              <button
                                type="button"
                                className="btn btnGhost"
                                style={{ padding: '2px 6px', fontSize: 10, borderRadius: 8 }}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void copyToClipboard(inv.invoiceAddress)
                                }}
                              >
                                {t.copy}
                              </button>
                            </div>
                          ) : '—'}
                        </td>
                      </tr>
                      {expanded ? (
                        <tr>
                          <td colSpan={9} style={{ padding: 0, background: 'rgba(6, 8, 14, 0.42)' }}>
                            <div className="kvGrid" style={{ padding: '12px 16px' }}>
                              <div className="k">invoice_address</div>
                              <div className="v monoSmall">
                                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
                                  <span style={{ wordBreak: 'break-all' }}>{inv.invoiceAddress || '—'}</span>
                                  {inv.invoiceAddress ? (
                                    <button
                                      type="button"
                                      className="btn btnGhost"
                                      style={{ padding: '2px 8px', fontSize: 10, flexShrink: 0 }}
                                      onClick={() => void copyToClipboard(inv.invoiceAddress)}
                                    >
                                      {t.invoicesCopyInvoice}
                                    </button>
                                  ) : null}
                                </div>
                              </div>

                              <div className="k">payment_hash</div>
                              <div className="v monoSmall">{inv.paymentHash ?? '—'}</div>

                              <div className="k">status / currency</div>
                              <div className="v monoSmall">
                                {inv.status || '—'} · {inv.currency ?? '—'}
                              </div>

                              <div className="k">amount</div>
                              <div className="v monoSmall">{formatInvoiceAmountDisplay(inv)}</div>

                              <div className="k">timestamp</div>
                              <div className="v monoSmall">
                                {formatMsLocal(inv.timestampMs)}
                                {inv.timestampHex ? ` (${inv.timestampHex})` : ''}
                              </div>

                              <div className="k">expiry_time</div>
                              <div className="v monoSmall">
                                {inv.expirySeconds !== null
                                  ? `${inv.expirySeconds}s (${formatDurationSeconds(inv.expirySeconds)})${inv.expiresAtMs !== null ? ` · ${formatMsLocal(inv.expiresAtMs)}` : ''}`
                                  : '—'}
                              </div>

                              <div className="k">description</div>
                              <div className="v">{inv.description ?? '—'}</div>

                              <div className="k">hash_algorithm</div>
                              <div className="v monoSmall">{inv.hashAlgorithm ?? '—'}</div>

                              <div className="k">payee_public_key</div>
                              <div className="v monoSmall">{inv.payeePublicKey ?? '—'}</div>

                              <div className="k">final_expiry_delta</div>
                              <div className="v monoSmall">
                                {inv.finalExpiryDeltaMs !== null
                                  ? `${inv.finalExpiryDeltaMs} ms (${formatDurationSeconds(inv.finalExpiryDeltaMs / 1000)})`
                                  : '—'}
                              </div>

                              {inv.udtScript ? (
                                <>
                                  <div className="k">udt_script</div>
                                  <div className="v monoSmall">{inv.udtScript}</div>
                                </>
                              ) : null}

                              {inv.fallbackAddr ? (
                                <>
                                  <div className="k">fallback_addr</div>
                                  <div className="v monoSmall">{inv.fallbackAddr}</div>
                                </>
                              ) : null}

                              {inv.trampolineRouteHint ? (
                                <>
                                  <div className="k">trampoline_route_hint</div>
                                  <div className="v monoSmall">{inv.trampolineRouteHint}</div>
                                </>
                              ) : null}

                              {inv.features.length > 0 ? (
                                <>
                                  <div className="k">feature</div>
                                  <div className="v monoSmall">{inv.features.join(', ')}</div>
                                </>
                              ) : null}

                              {inv.paymentSecret ? (
                                <>
                                  <div className="k">payment_secret</div>
                                  <div className="v monoSmall">{inv.paymentSecret}</div>
                                </>
                              ) : null}

                              {inv.signature ? (
                                <>
                                  <div className="k">signature</div>
                                  <div className="v monoSmall">{shorten(inv.signature, 20, 16)}</div>
                                </>
                              ) : null}

                              <div className="k">raw</div>
                              <div className="v">
                                <button
                                  type="button"
                                  className="btn btnGhost"
                                  style={{ padding: '4px 10px', fontSize: 11 }}
                                  onClick={() => void copyToClipboard(JSON.stringify(inv.raw, null, 2))}
                                >
                                  {t.invoicesCopyJson}
                                </button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  )
                })
              ) : (
                <tr>
                  <td colSpan={9} className="muted" style={{ padding: 14 }}>
                    {isEmptyWithCursor ? t.invoicesEmptyPageWithCursor : t.invoicesEmpty}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        ) : (
          <div className="muted" style={{ padding: 14 }}>
            {selectedNode ? (loading ? t.paymentsLoading : t.invoicesEmpty) : t.selectNodeInvoices}
          </div>
        )}
      </div>

      {currentPage ? (
        <div className="invFooter">
          <span className="dim">{t.invoicesLastCursor}:</span>
          {currentPage.lastCursor ? (
            <span
              className="monoSmall ctHashCopy"
              title={currentPage.lastCursor}
              onClick={() => void copyToClipboard(currentPage.lastCursor!)}
            >
              {shorten(currentPage.lastCursor, 18, 12)}
            </span>
          ) : (
            <span className="monoSmall dim">{t.invoicesCursorDone}</span>
          )}
        </div>
      ) : null}
    </section>
  )
}
