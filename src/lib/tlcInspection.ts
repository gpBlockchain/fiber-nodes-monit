import type { CommitmentSettlementReport } from './ckb'
import {
  channelKey, checkKeyOf, freshTrace, isAttention, isCooperativeSpend, isForceClosePhase, positiveAmount, settlementOutcome,
  isInformationalDisconnect, validTlcData, zeroTlcBalances,
  type ForceCloseResult, type OnchainCheck, type PaymentRoute, type PaymentVerdict, type TlcMonitorData,
  type TlcMonitorScan, type TlcReason, type TlcRow,
} from './tlcMonitor'

export function traceIssue(report: CommitmentSettlementReport) {
  if (report.status === 'fundingUnknown' || report.status === 'untraceable') return report.status
  if (report.truncated || report.steps.some(s => !s.parsed)) return 'incompleteTrace'
  if (report.status === 'settling' && !Number.isFinite(report.commitmentTimestamp)) return 'missingTimestamp'
  return null
}

const rank = { clear: 0, review: 1, incomplete: 2, warning: 3, danger: 4 }
export type InspectionVerdict = keyof typeof rank

type Reason = TlcReason | PaymentVerdict | ForceCloseResult | NonNullable<ReturnType<typeof traceIssue>>
  | 'nodeFailed' | 'peerListMissing' | 'channelDataMissing' | 'tlcDataMissing' | 'channelMissing'
  | 'peerDisconnected' | 'channelDisabled' | 'chainConflict' | 'expiryOrder' | 'amountShortfall'
  | 'unmatchedHtlc' | 'unknownDelay'

export type InspectionFinding = {
  level: Exclude<InspectionVerdict, 'clear'>
  reason: Reason
  channelId?: string
  paymentHash?: string
  tlcId?: string
  forwardingTlcId?: string | null
  direction?: string
  expiryMs?: number | null
  upstreamChannelId?: string
  downstreamChannelId?: string
  forceClose?: boolean
  nodeStatus?: 'closingLag' | 'peerOffline'
  nextHopRefund?: PaymentRoute['nextHopRefund']
}

type NodeInspection = {
  node: string
  verdict: InspectionVerdict
  complete: boolean
  tlcs: number
  openTlcs: number
  channels: number
  checkedChannels: number
  findings: InspectionFinding[]
}

function paymentRef(row: TlcRow) {
  return {
    channelId: row.channel.channelId, paymentHash: row.tlc.paymentHash, tlcId: row.tlc.id,
    direction: row.tlc.direction, expiryMs: row.tlc.expiryMs, forwardingTlcId: row.tlc.forwardingTlcId,
  }
}

export function inspectTlcSafety(scan: TlcMonitorScan, checks: Record<string, OnchainCheck>, data: TlcMonitorData) {
  const results = new Map<string, NodeInspection>()
  const paymentLevels = new Map<string, InspectionFinding['level']>()
  const peerFailures = new Set(scan.nodes.filter(n => n.peerError).map(n => n.nodeId))
  const locked = new Map<TlcRow['channel'], number>()
  const paid = new Set<string>()
  const referenced = new Set<string>()
  for (const row of data.tlcRows) {
    if (row.assessment.locked) locked.set(row.channel, (locked.get(row.channel) ?? 0) + 1)
    if (settlementOutcome(row) === 'paid') paid.add(channelKey(row.channel, row.tlc.paymentHash))
    if (row.tlc.forwardingChannelId) referenced.add(channelKey(row.channel, row.tlc.forwardingChannelId))
  }
  function flag(id: string, finding: InspectionFinding) {
    const node = results.get(id)!
    node.findings.push(finding)
    const hash = finding.paymentHash?.toLowerCase()
    if (hash && rank[finding.level] > rank[paymentLevels.get(hash) ?? 'clear']) paymentLevels.set(hash, finding.level)
    if (finding.level === 'incomplete') node.complete = false
    if (rank[finding.level] > rank[node.verdict]) node.verdict = finding.level
  }

  for (const n of scan.nodes) {
    results.set(n.nodeId, {
      node: n.nodeName, verdict: 'clear', complete: true, tlcs: 0, openTlcs: 0,
      channels: 0, checkedChannels: 0, findings: [],
    })
    if (!n.ok) flag(n.nodeId, { level: 'incomplete', reason: 'nodeFailed' })
    else if (!n.chainHash || n.incompleteChannels) flag(n.nodeId, { level: 'incomplete', reason: 'channelDataMissing' })
    if (n.peerError) flag(n.nodeId, { level: 'incomplete', reason: 'peerListMissing' })
  }

  for (const c of scan.channels) {
    const node = results.get(c.nodeId)!
    node.channels++
    const channelId = c.channelId
    const key = checkKeyOf(c)
    const check = key ? checks[key] : null
    const report = check?.status === 'done' && check.checkedAt >= scan.scannedAt ? check.report : null
    const issue = report ? traceIssue(report) ?? (report.status === 'settling' && !Number.isFinite(report.delayMs) ? 'unknownDelay' : null)
      : check?.status === 'error' ? 'checkFailed' : 'notChecked'
    if (issue) flag(c.nodeId, { level: 'incomplete', reason: issue, channelId, forceClose: isForceClosePhase(c.phase) })
    else {
      node.checkedChannels++
      if (c.phase === 'offchain' && report?.status !== 'fundingLive') {
        flag(c.nodeId, { level: 'warning', reason: 'chainConflict', channelId })
      }
    }
    if (c.phase === 'other') flag(c.nodeId, { level: 'incomplete', reason: 'channelDataMissing', channelId })
  }

  for (const { channel, assessment, check } of data.forceCloseRows) {
    const { ownSeverity, result, notes } = assessment
    if (isAttention(ownSeverity) && !['checkFailed', 'fundingUnknown', 'untraceable'].includes(result)) {
      const closingLag = result === 'cooperativeOnchain' && channel.phase === 'forceClosing' &&
        !channel.tlcs.length && zeroTlcBalances(channel) && freshTrace(check, scan.scannedAt) &&
        isCooperativeSpend(check?.report) && !referenced.has(channelKey(channel, channel.channelId))
      flag(channel.nodeId, {
        level: ownSeverity === 'danger' ? 'danger' : 'warning',
        reason: notes.includes('flagMismatch') && result !== 'commitmentMissing' ? 'chainConflict' : result,
        nodeStatus: closingLag ? 'closingLag' : undefined,
        channelId: channel.channelId, forceClose: true,
      })
    }
    if (assessment.pendingHtlcs > (locked.get(channel) ?? 0)) {
      const overdue = assessment.claimableAt != null && assessment.claimableAt < scan.scannedAt &&
        check?.report?.remaining?.htlcs.some(h => h.expiryMs < scan.scannedAt &&
          (channel.initiator == null || h.offered === (channel.initiator === 'remote')))
      flag(channel.nodeId, {
        level: overdue ? 'warning' : 'review', reason: 'unmatchedHtlc', channelId: channel.channelId, forceClose: true,
      })
    }
  }

  for (const row of data.tlcRows) {
    const { channel: c, assessment: a, tlc } = row
    const node = results.get(c.nodeId)!
    node.tlcs++
    const ref = paymentRef(row)
    if (!validTlcData(tlc)) {
      flag(c.nodeId, { ...ref, level: 'incomplete', reason: 'tlcDataMissing' })
    }
    if (isAttention(a.severity)) {
      const reason = a.reasons.find(r => r === 'staleChannel') ?? a.reasons[0]
      flag(c.nodeId, { ...ref, level: a.severity === 'danger' ? 'danger' : 'warning', reason })
    }
    if (a.resolved) continue
    node.openTlcs++
    if (!isForceClosePhase(c.phase)) {
      if (c.peerConnected === false && !isInformationalDisconnect(a)) {
        const offlineOnly = c.phase === 'offchain' && tlc.progress === 'active' && validTlcData(tlc) &&
          !isAttention(a.severity) && !paid.has(channelKey(c, tlc.paymentHash)) &&
          freshTrace(row.check, scan.scannedAt) && row.check?.report?.status === 'fundingLive'
        flag(c.nodeId, { ...ref, level: 'warning', reason: 'peerDisconnected', nodeStatus: offlineOnly ? 'peerOffline' : undefined })
      }
      if (c.enabled === false) flag(c.nodeId, { ...ref, level: 'review', reason: 'channelDisabled' })
      if (c.enabled == null || (c.peerConnected == null && !peerFailures.has(c.nodeId))) {
        flag(c.nodeId, { ...ref, level: 'incomplete', reason: 'channelDataMissing' })
      }
    }
  }

  for (const group of data.payments) {
    for (const route of group.routes) {
      const { first, inbound, outbound, verdict: outcome } = route
      const id = first.channel.nodeId
      const ref = {
        ...paymentRef(outbound ?? first),
        upstreamChannelId: route.upstreamChannel?.channelId, downstreamChannelId: route.downstreamChannel?.channelId,
      }
      for (const side of [route.upstreamChannel, route.downstreamChannel]) {
        if (side && !side.channel) flag(id, { level: 'incomplete', reason: 'channelMissing', paymentHash: group.hash, channelId: side.channelId })
      }
      if (outcome === 'mismatch' || outcome === 'paidUnverified' || outcome === 'upstreamRefund') {
        flag(id, { ...ref, level: route.severity === 'danger' ? 'danger' : 'warning', reason: outcome })
      } else if (outcome === 'nextHopRefund') {
        flag(id, { ...ref, level: 'review', reason: outcome, nextHopRefund: route.nextHopRefund })
      } else if (outcome === 'unverified' || outcome === 'outboundRemoved' ||
        (outcome === 'unmatched' && settlementOutcome(first) !== 'refundedToUs')) {
        flag(id, { ...ref, level: 'review', reason: outcome })
      }
      if (inbound && outbound && (!outbound.assessment.resolved || settlementOutcome(outbound) === 'paid')) {
        if (!inbound.assessment.resolved && !outbound.assessment.resolved && route.expiryDeltaMs != null && route.expiryDeltaMs <= 0) {
          flag(id, { ...ref, level: 'warning', reason: 'expiryOrder' })
        }
        if (!inbound.channel.isUdt && !outbound.channel.isUdt && positiveAmount(inbound.tlc.amount) &&
            positiveAmount(outbound.tlc.amount) && BigInt(inbound.tlc.amount) < BigInt(outbound.tlc.amount)) {
          flag(id, { ...ref, level: 'warning', reason: 'amountShortfall' })
        }
      }
    }
  }

  const nodes = [...results.values()].sort((a, b) => rank[b.verdict] - rank[a.verdict])
  for (const n of nodes) n.findings.sort((a, b) => rank[b.level] - rank[a.level])
  const checkedChannels = nodes.reduce((sum, n) => sum + n.checkedChannels, 0)
  return {
    verdict: nodes[0]?.verdict ?? 'incomplete', complete: nodes.length > 0 && nodes.every(n => n.complete),
    paymentLevels,
    counts: {
      nodes: nodes.length, failedNodes: data.counts.nodesFailed,
      incompleteNodes: nodes.filter(n => !n.complete).length,
      findings: nodes.reduce((sum, n) => sum + n.findings.length, 0),
      emptyTlcPayments: data.payments.filter(g => g.routes.some(r => r.verdict === 'tlcLookupEmpty' && !r.refundOrigin)).length,
      endsRefundedPayments: data.payments.filter(g => g.routes.some(r => r.verdict === 'endsRefunded')).length,
      upstreamRefundSettledPayments: data.payments.filter(g => g.routes.some(r => r.verdict === 'upstreamRefundSettled')).length,
      upstreamRefundRemovedPayments: data.payments.filter(g => g.routes.some(r => r.verdict === 'upstreamRefundRemoved')).length,
      offchainCompletedPayments: data.payments.filter(g => g.routes.some(r => r.verdict === 'offchainCompleted')).length,
      payments: data.payments.length, paidAtRisk: data.payments.filter(g => g.paidAtRisk).length,
      possibleLoss: data.payments.filter(g => g.routes.some(r => r.verdict === 'mismatch')).length,
      tlcs: data.tlcRows.length, openTlcs: data.counts.tlcOpen,
      checkedChannels,
      unclaimedShannons: data.counts.unclaimedShannons.toString(),
      awaitingHtlcs: data.forceCloseRows.filter(row => row.assessment.result === 'awaitingHtlcs').length,
      possibleTlcWaits: data.forceCloseRows.filter(row => row.assessment.result === 'possibleTlcWait').length,
      distantInboundDisconnects: data.tlcRows.filter(row => row.assessment.reasons.includes('inboundPeerOffline')).length,
      peerFundedInboundDisconnects: data.tlcRows.filter(row => row.assessment.reasons.includes('peerFundedInbound')).length,
    },
    checkedChannels, channels: scan.channels.length, nodes,
  }
}

export type TlcInspection = ReturnType<typeof inspectTlcSafety>
