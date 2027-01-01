import { readFileSync } from 'node:fs'
import { formatChannelAmount } from '../src/lib/ckb'
import { compactBalances, observeBalances, parseBalanceCache } from '../src/lib/tlcBalances'
import {
  INVOICE_STATUSES,
  buildListInvoicesParams,
  countInvoicesByStatus,
  scanInvoices,
  type ParsedInvoiceItem,
} from '../src/lib/invoices'
import { fetchNodeSummary, runWithConcurrency, scanTlcNodes } from '../src/lib/monitorScan'
import { inspectTlcSafety } from '../src/lib/tlcInspection'
import {
  buildTlcMonitorData, isAttention, isForceClosePhase, matchesPaymentFilter, otherTransfersCoverBalance, settlementOutcome,
  type ForceCloseRow, type PaymentGroup, type RouteChannel, type TlcRow,
} from '../src/lib/tlcMonitor'
import type { Options } from './options'
import { checkChannels, fiberClient } from './rpc'

function leg(row: TlcRow | null) {
  if (!row) return null
  const { channel, tlc, check, assessment } = row
  return {
    channelId: channel.channelId, peer: channel.peer, peerName: channel.peerName ?? null,
    tlcId: tlc.id, direction: tlc.direction,
    forwardingChannelId: tlc.forwardingChannelId, forwardingTlcId: tlc.forwardingTlcId,
    amount: tlc.amount, asset: channel.isUdt ? 'UDT' : 'CKB',
    displayAmount: formatChannelAmount(tlc.amount, channel.isUdt),
    expiryMs: tlc.expiryMs, timeLeftMs: assessment.timeLeftMs,
    phase: assessment.phase, severity: assessment.severity, reasons: assessment.reasons,
    offchain: { status: tlc.code || null, progress: tlc.progress, channelState: channel.stateName },
    onchain: {
      status: check?.status ?? 'notChecked',
      error: check?.error ?? null, channelStatus: check?.report?.status ?? null,
      outcome: settlementOutcome(row), settlementTxHash: assessment.settledTxHash,
      settledAtMs: check?.report?.steps.find(step => step.txHash === assessment.settledTxHash)?.timestamp ?? null,
      commitmentTxHash: check?.report?.commitmentTxHash ?? null,
      claimableAtMs: assessment.claimableAt, fundingOutpoint: channel.outpoint,
    },
  }
}

function routeChannel(side: RouteChannel | null, opposite: TlcRow | null) {
  if (!side) return null
  const { channelId, channel, source, check } = side
  if (!channel) return { channelId, source, found: false }
  const ref = source === 'forwarding' && opposite?.tlc
  const id = ref && ref.forwardingTlcId
  const lookupEmpty = !!(ref && id && /^(0x[\da-f]+|\d+)$/i.test(id) &&
    channel.tlcs.every(t => /^(0x[\da-f]+|\d+)$/i.test(t.id) && BigInt(t.id) !== BigInt(id) &&
      t.paymentHash.toLowerCase() !== ref.paymentHash.toLowerCase()))
  return {
    channelId, source, found: true, stateName: channel.stateName, stateFlags: channel.stateFlags,
    lookupEmpty: ref ? lookupEmpty : undefined,
    noMatchingLock: ref && lookupEmpty && check?.report?.status === 'fundingLive'
      ? otherTransfersCoverBalance(channel, ref.direction === 'inbound' ? 'outbound' : 'inbound', ref.paymentHash) : undefined,
    phase: channel.phase, initiator: channel.initiator, enabled: channel.enabled,
    peer: channel.peer, peerName: channel.peerName ?? null, peerConnected: channel.peerConnected,
    asset: channel.isUdt ? 'UDT' : 'CKB',
    localBalance: channel.localBalance, remoteBalance: channel.remoteBalance,
    offeredTlcBalance: channel.offeredTlcBalance, receivedTlcBalance: channel.receivedTlcBalance,
    pendingTlcCount: channel.tlcs.length,
    onchain: {
      status: check?.status ?? 'notChecked', channelStatus: check?.report?.status ?? null,
      fundingOutpoint: channel.outpoint, commitmentTxHash: check?.report?.commitmentTxHash ?? null,
      checkedAtMs: check?.checkedAt ?? null, error: check?.error ?? null,
    },
  }
}

function payment(group: PaymentGroup) {
  return {
    paymentHash: group.hash || null, severity: group.severity,
    paidAtRisk: group.paidAtRisk, hasForwarding: group.hasForwarding, tlcCount: group.rows.length,
    routes: group.routes.map(route => ({
      node: route.first.channel.nodeName, chainHash: route.first.channel.chainHash,
      severity: route.severity, verdict: route.verdict, expiryDeltaMs: route.expiryDeltaMs,
      nextHopRefund: route.nextHopRefund,
      refundOrigin: route.refundOrigin,
      settledBalance: route.settledBalance,
      upstreamChannel: routeChannel(route.upstreamChannel, route.outbound),
      downstreamChannel: routeChannel(route.downstreamChannel, route.inbound),
      inbound: leg(route.inbound), outbound: leg(route.outbound),
      unknown: route.first.tlc.direction === 'unknown' ? leg(route.first) : undefined,
    })),
  }
}

function forceClose({ channel, check, assessment }: ForceCloseRow) {
  return {
    node: channel.nodeName, chainHash: channel.chainHash, channelId: channel.channelId,
    fundingOutpoint: channel.outpoint, initiator: channel.initiator,
    asset: channel.isUdt ? 'UDT' : 'CKB', channelPhase: channel.phase,
    paymentHashes: [...new Set(channel.tlcs.map(tlc => tlc.paymentHash.toLowerCase()).filter(Boolean))],
    commitmentTxHash: check?.report?.commitmentTxHash ?? null,
    settlementTxHashes: check?.report?.steps.map(step => step.txHash) ?? [],
    ...assessment,
  }
}

function invoiceRecord(inv: ParsedInvoiceItem) {
  return {
    paymentHash: inv.paymentHash,
    status: inv.status,
    currency: inv.currency,
    amount: inv.amountDecimal,
    amountHex: inv.amountHex,
    asset: inv.udtScript ? 'UDT' : 'CKB',
    createdAtMs: inv.timestampMs,
    expirySeconds: inv.expirySeconds,
    expiresAtMs: inv.expiresAtMs,
    description: inv.description,
    hashAlgorithm: inv.hashAlgorithm,
    payeePublicKey: inv.payeePublicKey,
    finalExpiryDeltaMs: inv.finalExpiryDeltaMs,
    udtScript: inv.udtScript,
    fallbackAddr: inv.fallbackAddr,
    trampolineRouteHint: inv.trampolineRouteHint,
    features: inv.features.length > 0 ? inv.features : undefined,
    invoiceAddress: inv.invoiceAddress,
  }
}

function safeInvoiceError(err: unknown): string {
  if (err instanceof Error && err.message.startsWith('list_invoices:')) {
    return err.message
  }
  return 'list_invoices: request failed'
}

function result<T extends object>(options: Options, scannedAt: number, failed: number, incomplete: boolean, alert: boolean, data: T) {
  const status = failed === options.nodes.length ? 'failed' : failed || incomplete ? 'partial' : 'complete'
  const exitCode = status === 'failed' ? 1 : status === 'partial' ? 3 : alert ? 4 : 0
  return {
    exitCode,
    output: { schemaVersion: 1, command: options.command, status, scannedAtMs: scannedAt, ...data },
  }
}

function loadBalances(scannedAtMs: number) {
  const path = process.env.FIBER_BALANCE_CACHE
  if (!path) return []
  try {
    return parseBalanceCache(readFileSync(path, 'utf8'), scannedAtMs)
  } catch {
    return []
  }
}

export async function run(options: Options) {
  const rpc = fiberClient(options.timeoutMs)
  if (options.command === 'overview') {
    const scannedAt = Date.now()
    const nodes = await runWithConcurrency(options.nodes, 10, async node => {
      const { nodeInfo, ...summary } = await fetchNodeSummary(node, rpc)
      return {
        ...summary, nodeName: node.name,
        chainHash: typeof nodeInfo?.chain_hash === 'string' ? nodeInfo.chain_hash : null,
        version: typeof nodeInfo?.version === 'string' ? nodeInfo.version : null,
      }
    })
    const failed = nodes.filter(n => !n.ok).length
    return result(options, scannedAt, failed, false, false, { nodes, counts: { nodes: nodes.length, failed } })
  }

  if (options.command === 'invoices') {
    const scannedAt = Date.now()
    const filter = {
      statuses: options.invoiceStatuses,
      createdAtStartMs: options.invoiceCreatedAtStartMs,
      createdAtEndMs: options.invoiceCreatedAtEndMs,
      limit: options.invoiceLimit,
      after: options.invoiceAfter,
      tenantId: options.invoiceTenantId,
    }
    const rpcParams = buildListInvoicesParams(filter)
    const nodes = await runWithConcurrency(options.nodes, 10, async (node) => {
      try {
        const scan = await scanInvoices(node, filter, {
          rpc,
          maxPages: options.invoiceAll ? options.invoiceMaxPages : 1,
        })
        const byStatus = countInvoicesByStatus(scan.invoices)
        return {
          node: node.name,
          ok: true as const,
          complete: scan.complete,
          truncated: options.invoiceAll ? scan.truncated : false,
          pagesScanned: scan.pagesScanned,
          emptyPages: scan.emptyPages,
          lastCursor: scan.lastCursor,
          invoiceCount: scan.invoices.length,
          byStatus,
          invoices: options.summary ? undefined : scan.invoices.map(invoiceRecord),
        }
      } catch (err) {
        return {
          node: node.name,
          ok: false as const,
          error: safeInvoiceError(err),
        }
      }
    })
    const failed = nodes.filter((n) => !n.ok)
    const truncatedScans = nodes.filter((n) => n.ok && n.truncated).length
    const incompleteScans = nodes.filter((n) => n.ok && !n.complete).length
    const byStatus: Record<string, number> = {}
    for (const status of INVOICE_STATUSES) byStatus[status] = 0
    let totalInvoices = 0
    for (const n of nodes) {
      if (!n.ok) continue
      totalInvoices += n.invoiceCount
      for (const [k, v] of Object.entries(n.byStatus)) {
        byStatus[k] = (byStatus[k] ?? 0) + v
      }
    }
    return result(options, scannedAt, failed.length, truncatedScans > 0, false, {
      filter: rpcParams,
      allPages: options.invoiceAll,
      counts: {
        nodes: nodes.length,
        failedNodes: failed.length,
        invoices: totalInvoices,
        byStatus,
        incompleteScans,
        truncatedScans,
      },
      nodeErrors: failed.map((n) => ({ node: n.node, error: n.error })),
      nodes,
    })
  }

  const scan = await scanTlcNodes(options.nodes, new Map(), undefined, rpc, options.hash)
  const { checks, coverage } = await checkChannels(scan.channels, options)
  const assessedAtMs = Date.now()
  const history = loadBalances(scan.scannedAt)
  const data = buildTlcMonitorData(scan, checks, assessedAtMs, options.windowMinutes * 60_000, history)
  const failed = scan.nodes.filter(n => !n.ok)
  const peerErrors = scan.nodes.filter(n => n.peerError).map(n => ({ node: n.nodeName, error: n.peerError }))
  if (options.command === 'check') {
    const inspection = inspectTlcSafety(scan, checks, data)
    const alert = inspection.verdict !== 'clear' && !(inspection.verdict === 'review' && options.failOn === 'warning')
    return result(options, scan.scannedAt, failed.length, !inspection.complete, alert, {
      assessedAtMs, windowMinutes: options.windowMinutes, verdict: inspection.verdict,
      counts: inspection.counts,
      nodes: inspection.nodes.map(n => ({
        ...n, findingCount: n.findings.length, findings: options.summary ? undefined : n.findings,
      })),
      payments: options.evidence ? data.payments.map(payment) : undefined,
      balanceHistory: options.evidence ? compactBalances([
        ...history, ...inspection.complete ? observeBalances(data.payments, scan.scannedAt) : [],
      ], scan.scannedAt) : undefined,
      forceCloses: options.evidence ? data.forceCloseRows.map(forceClose) : undefined,
      onchain: coverage, nodeErrors: failed.map(n => ({ node: n.nodeName, error: n.error })), peerErrors,
    })
  }
  const closes = options.command === 'force-close'
  const groups = data.payments.filter(g => closes
    ? g.rows.some(r => isForceClosePhase(r.channel.phase))
    : !options.hash || g.hash === options.hash)
  const selected = groups.filter(g => matchesPaymentFilter(g, options.filter))
  const counts = {
    nodes: scan.nodes.length, failedNodes: failed.length,
    payments: groups.length, matchedPayments: selected.length,
    paidAtRisk: groups.filter(g => g.paidAtRisk).length,
    possibleLoss: groups.filter(g => g.routes.some(r => r.verdict === 'mismatch')).length,
    danger: groups.filter(g => g.severity === 'danger').length,
    attention: groups.filter(g => isAttention(g.severity)).length,
    forceCloseAttention: data.counts.forceCloseAttention,
    unclaimedShannons: data.counts.unclaimedShannons.toString(),
  }
  const alert = options.failOn === 'risk' ? counts.paidAtRisk > 0 :
    options.failOn === 'danger' ? counts.danger > 0 :
    options.failOn === 'attention' && counts.attention + counts.forceCloseAttention > 0
  return result(options, scan.scannedAt, failed.length, coverage.issues.length + peerErrors.length > 0, alert, {
    assessedAtMs, windowMinutes: options.windowMinutes, filter: options.filter,
    paymentHash: options.hash,
    found: options.hash ? (groups.length > 0 ? true : failed.length ? null : false) : undefined,
    counts, onchain: coverage,
    nodes: options.summary ? undefined : scan.nodes,
    nodeErrors: failed.map(n => ({ node: n.nodeName, error: n.error })),
    peerErrors,
    payments: !closes && !options.summary ? selected.map(payment) : undefined,
    forceCloses: closes && !options.summary ? data.forceCloseRows.map(forceClose) : undefined,
  })
}
