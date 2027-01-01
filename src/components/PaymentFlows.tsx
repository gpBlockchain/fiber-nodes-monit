import { useMemo, useState } from 'react'
import { detectNetworkByChainHash, formatChannelAmount } from '../lib/ckb'
import { copyToClipboard } from '../lib/clipboard'
import { shorten } from '../lib/format'
import { useT, type Translations } from '../lib/i18n'
import type { InspectionFinding, TlcInspection } from '../lib/tlcInspection'
import { inspectionNotes, isNodeStatus, summarizeInspection } from '../lib/inspectionSummary'
import {
  checkKeyOf, formatDurationShort, isAttention, isForceClosePhase, isInformationalDisconnect, isOnchainTlcPhase,
  matchesPaymentFilter, paymentFilters, settlementOutcome, type PaymentFilter,
  type MonitoredChannel, type OnchainCheck, type PaymentGroup, type PaymentRoute, type TlcRow,
} from '../lib/tlcMonitor'
import './PaymentFlows.css'

type FlowActions = {
  onCheck: (channels: MonitoredChannel[]) => void
  onTrace: (channel: MonitoredChannel) => void
}

const pageSize = 30

function FlowHash({ value, long = false, full = false }: { value: string; long?: boolean; full?: boolean }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <button className="flowHash" title={value} aria-label={`${t.copy} ${value}`} onClick={() => {
      copyToClipboard(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }}>
      <span className="flowHashValue">{full ? value : long ? shorten(value, 18, 12) : shorten(value, 8, 6)}</span>
      {copied ? <span role="status">{t.flow.copied}</span> : long ? (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="9" rx="1.5" />
          <path d="M3.5 10.5h-1v-9h8v2" />
        </svg>
      ) : null}
    </button>
  )
}

function offchainLabel(row: TlcRow, t: Translations): string {
  if (row.tlc.progress === 'removed') return t.flow.removed
  if (row.tlc.progress === 'removing') return `${t.flow.removing} · ${row.tlc.code}`
  const code = row.tlc.code || '—'
  return code === 'Committed' ? t.flow.confirmed : code
}

function chainLabel(row: TlcRow, t: Translations): string {
  const { assessment, channel, check } = row
  if (check?.status === 'error') return t.fcResultLabels.checkFailed
  const outcome = settlementOutcome(row)
  if (outcome === 'returnedToUpstream') return t.flow.returned
  if (outcome === 'refundedToUs') return t.flow.refund
  if (outcome !== 'unknown') return t.flow[outcome]
  if (assessment.reasons.includes('commitmentMissing')) return t.fcResultLabels.commitmentMissing
  if (assessment.reasons.includes('notInCommitment')) return t.tlcReasonLabels.notInCommitment
  if (assessment.reasons.includes('possibleTlcWait')) return t.fcResultLabels.possibleTlcWait
  if (!check?.report) return channelChainLabel(channel, check, t)
  switch (check.report.status) {
    case 'settling': return assessment.reasons.includes('awaitingDelay') ? t.fcResultLabels.awaitingDelay : t.fcResultLabels.awaitingSettlement
    case 'settled': return t.flow.noProof
    default: return channelChainLabel(channel, check, t)
  }
}

function channelChainLabel(channel: MonitoredChannel, check: OnchainCheck | null, t: Translations): string {
  if (check?.status === 'error') return t.fcResultLabels.checkFailed
  if (!checkKeyOf(channel)) return t.flow.checkMissing
  if (!check?.report) return t.fcResultLabels.notChecked
  switch (check.report.status) {
    case 'fundingLive': return isForceClosePhase(channel.phase) ? t.fcResultLabels.confirming : t.flow.fundingLive
    case 'settling': return t.fcResultLabels.awaitingSettlement
    case 'cooperative':
      if (check.report.commitmentTxStatus !== 'committed') return t.flow.noProof
      return channel.phase === 'closed' ? t.flow.cooperativeClose : t.fcResultLabels.cooperativeOnchain
    default: return t.fcResultLabels[check.report.status]
  }
}

function tlcNumber(id: string) {
  return /^(0x[\da-f]+|\d+)$/i.test(id) ? BigInt(id).toString() : id
}

function Peer({ channel, completed }: { channel: MonitoredChannel; completed?: boolean }) {
  const t = useT()
  return (
    <>
      {channel.peer && <span title={channel.peer}>{channel.peerName ?? shorten(channel.peer, 8, 5)}</span>}
      {!completed && <span className="flowConnection" data-online={channel.peerConnected ?? 'unknown'}>
        {channel.peerConnected == null ? t.flow.peerUnknown : channel.peerConnected ? t.flow.peerOnline : t.flow.peerOffline}
      </span>}
    </>
  )
}

function enabledLabel(channel: MonitoredChannel, t: Translations) {
  return channel.enabled == null ? t.flow.enabledUnknown : channel.enabled ? t.flow.enabled : t.flow.disabled
}

function ChannelLine({ channel }: { channel: MonitoredChannel }) {
  const t = useT()
  const ready = channel.phase === 'offchain'
  return (
    <div className="flowChannel">
      <span>{t.flow.channel}</span>
      <FlowHash value={channel.channelId} />
      <strong data-phase={channel.phase} title={channel.stateFlags.join(' | ')}>
        {channel.stateName === '—' ? t.flow.stateUnknown : channel.stateName}
      </strong>
      {ready ? <span data-disabled={channel.enabled === false}>{enabledLabel(channel, t)}</span>
        : channel.initiator && <span>{channel.initiator === 'local' ? t.flow.localClose : t.flow.remoteClose}</span>}
    </div>
  )
}

type ChannelDetailsProps = {
  channel: MonitoredChannel
  check: OnchainCheck | null
  onTrace: FlowActions['onTrace']
}

function ChannelDetails({ channel, check, onTrace }: ChannelDetailsProps) {
  const t = useT()
  const commitment = check?.report?.commitmentTxHash ?? (isForceClosePhase(channel.phase) ? channel.knownCommitmentTxHash : null)
  const amount = (value: string | null) => formatChannelAmount(value, channel.isUdt)
  return (
    <>
      {channel.peer && <div>{t.flow.peer} <FlowHash value={channel.peer} /></div>}
      {channel.stateFlags.length > 0 && <div>{channel.stateFlags.join(' | ')}</div>}
      {channel.phase !== 'offchain' && <div>{t.flow.config} · {enabledLabel(channel, t)}</div>}
      {channel.phase === 'offchain' && (channel.localBalance || channel.remoteBalance) && (
        <div>{t.flow.channelBalance} · {t.fcOurBalance(amount(channel.localBalance))} · {t.fcTheirBalance(amount(channel.remoteBalance))}</div>
      )}
      {(channel.phase === 'offchain' || channel.phase === 'closed') && (channel.offeredTlcBalance || channel.receivedTlcBalance) && (
        <div>{t.flow.offered} {amount(channel.offeredTlcBalance)} · {t.flow.receivedTlc} {amount(channel.receivedTlcBalance)}</div>
      )}
      {channel.outpoint && <div>Funding <FlowHash value={channel.outpoint.txHash} />:{channel.outpoint.index}</div>}
      {commitment && <div>{check?.report?.status === 'cooperative' ? t.flow.closeTx : t.fcColCommitment} <FlowHash value={commitment} /></div>}
      {check && check.checkedAt > 0 && <div>{t.fcCheckedAt(new Date(check.checkedAt).toLocaleString())}</div>}
      {check?.error && <div className="flowError">{check.error}</div>}
      {channel.outpoint && <button className="btn btnGhost" onClick={() => onTrace(channel)}>{t.fcTrace} ↗</button>}
    </>
  )
}

function Evidence({ row, onTrace }: { row: TlcRow; onTrace: FlowActions['onTrace'] }) {
  const t = useT()
  const { channel, tlc, assessment, check } = row
  return (
    <div className="flowEvidence">
      <div>TLC #{tlcNumber(tlc.id)} · {tlc.code || '—'}</div>
      <div>{t.tlcColExpiry} {tlc.expiryMs == null ? '—' : new Date(tlc.expiryMs).toLocaleString()}</div>
      {assessment.resolved && assessment.claimableAt != null && (
        <div>{t.flow.claim} {new Date(assessment.claimableAt).toLocaleString()}</div>
      )}
      {(tlc.forwardingChannelId || tlc.forwardingTlcId) && (
        <div>{t.tlcForwarding} {tlc.forwardingChannelId && <FlowHash value={tlc.forwardingChannelId} />}
          {tlc.forwardingTlcId && ` · #${tlcNumber(tlc.forwardingTlcId)}`}</div>
      )}
      {assessment.settledTxHash && <div>{t.flow.tx} <FlowHash value={assessment.settledTxHash} /></div>}
      <ChannelDetails channel={channel} check={check} onTrace={onTrace} />
      {!isAttention(assessment.severity) && <div>{assessment.reasons.map(r => t.tlcReasonLabels[r]).join(' · ')}</div>}
    </div>
  )
}

type SideProps = { expanded: boolean; onTrace: FlowActions['onTrace'] }

function LegView({ row, expanded, onTrace, route }: SideProps & { row: TlcRow; route: PaymentRoute }) {
  const t = useT()
  const { channel, tlc, assessment } = row
  const left = assessment.timeLeftMs
  const side = tlc.direction === 'inbound' ? t.flow.up : tlc.direction === 'outbound' ? t.flow.down : t.flow.unknown
  const attention = isAttention(assessment.severity)
  const inboundOffline = isInformationalDisconnect(assessment)
  const possibleWait = assessment.reasons.includes('possibleTlcWait')
  const onchain = isOnchainTlcPhase(assessment.phase)
  const removalConfirmed = tlc.progress === 'removed' && (route.severity === 'ok' ||
    route.verdict === 'upstreamRefundRemoved' || route.verdict === 'upstreamRefundSettled' || route.verdict === 'downstreamRemoved')
  const reasons = assessment.reasons.map(reason =>
    assessment.forwarding?.outcome === 'paid' && reason.startsWith('inbound') ? t.flow.verifyIncome : t.tlcReasonLabels[reason])
  return (
    <div className="flowLeg" data-level={assessment.severity} data-monitoring={inboundOffline || possibleWait}>
      <div className="flowSide">
        <strong>{side}</strong>
        <Peer channel={channel} completed={route.verdict === 'cooperativeClosed'} />
        <span title={channel.channelId}>#{tlcNumber(tlc.id)}</span>
      </div>
      <ChannelLine channel={channel} />
      <div className="flowAmount">
        <b>{formatChannelAmount(tlc.amount, channel.isUdt)}</b>
        {left != null && !assessment.resolved && (
          <span title={new Date(tlc.expiryMs!).toLocaleString()}>
            {left > 0 ? t.tlcTimeLeft(formatDurationShort(left)) : t.tlcExpiredAgo(formatDurationShort(left))}
          </span>
        )}
      </div>
      <div className="flowState" data-active={!onchain}>
        <span>{t.flow.off}</span>
        <div title={tlc.code || '—'}>{removalConfirmed ? t.flow.removalConfirmed : offchainLabel(row, t)}
          {!removalConfirmed && !onchain && tlc.progress !== 'active' ? ` · ${t.flow.unknownResult}` : null}
        </div>
      </div>
      <div className="flowState" data-active={onchain}>
        <span>{t.flow.chain}</span>
        <div className={row.check?.status === 'error' ? 'flowError' : assessment.settledTxHash ? 'flowProof' : ''}>
          {chainLabel(row, t)}
        </div>
      </div>
      {assessment.phase === 'onchainSettling' && !assessment.resolved && assessment.claimableAt != null && (
        <span className="smallNote">{t.flow.claim} {new Date(assessment.claimableAt).toLocaleString()}</span>
      )}
      {(attention || (!expanded && inboundOffline)) &&
        <div className="flowReason">{reasons.join(' · ')}</div>}
      {expanded && <Evidence row={row} onTrace={onTrace} />}
    </div>
  )
}

function Gap({ route, upstream, expanded, onTrace }: SideProps & { route: PaymentRoute; upstream: boolean }) {
  const t = useT()
  const { forwardingChannelId, forwardingTlcId } = route.first.tlc
  const linked = forwardingChannelId || forwardingTlcId
  const side = upstream ? route.upstreamChannel : route.downstreamChannel
  const label = upstream ? t.flow.up : t.flow.down
  if (side?.channel) {
    const { channel, check } = side
    const cleared = route.verdict === 'forwardingEnded' || route.verdict === 'outboundRefund'
    const empty = route.verdict === 'tlcLookupEmpty'
    const name = empty ? t.flow.emptyTlc : cleared ? t.flow.middleTlc : t.flow.missing
    return (
      <div className="flowLeg flowReferenced">
        <div className="flowSide"><strong>{label}</strong><Peer channel={channel} /></div>
        <ChannelLine channel={channel} />
        <div className="flowMissing">{name}{forwardingTlcId && ` #${tlcNumber(forwardingTlcId)}`}</div>
        <div className="flowState"><span>{t.flow.off}</span>{empty ? t.flow.handled : cleared ? t.flow.noLockedTlc : t.flow.unknownResult}</div>
        <div className="flowState"><span>{t.flow.chain}</span>
          {check?.status === 'done' && check.report?.status === 'settled' ? t.flow.noProof : channelChainLabel(channel, check, t)}
        </div>
        {expanded && <div className="flowEvidence">
          <div>{empty ? t.flow.emptyNote : cleared ? t.flow.clearedNote : t.flow.linked}</div>
          <ChannelDetails channel={channel} check={check} onTrace={onTrace} />
        </div>}
      </div>
    )
  }
  return (
    <div className="flowGap">
      <strong>{label}</strong>
      <span>{linked ? t.flow.missing : t.flow.noLink}</span>
      {forwardingChannelId && <span>{t.flow.channelMissing}</span>}
      {linked && <div>{forwardingChannelId && <FlowHash value={forwardingChannelId} />}
        {forwardingTlcId && ` · #${tlcNumber(forwardingTlcId)}`}</div>}
    </div>
  )
}

function RouteView({ route, expanded, onTrace }: SideProps & { route: PaymentRoute }) {
  const t = useT()
  const { first, inbound, outbound, expiryDeltaMs, severity, verdict } = route
  const { channel } = first
  const atRisk = verdict === 'paidUnverified' || verdict === 'mismatch'
  const paired = inbound && outbound
  const network = channel.chainHash && detectNetworkByChainHash(channel.chainHash)
  const delta = expiryDeltaMs == null || expiryDeltaMs === 0 ? '0'
    : `${expiryDeltaMs > 0 ? '+' : '−'}${formatDurationShort(expiryDeltaMs)}`
  return (
    <div className={`flowRoute${paired ? ' flowPaired' : ''}`} data-level={severity}>
      {outbound && !inbound ? <Gap route={route} upstream expanded={expanded} onTrace={onTrace} /> :
        <LegView row={first} route={route} expanded={expanded} onTrace={onTrace} />}
      <div className="flowRelay">
        <div className="flowNode">
          <span>{paired ? t.flow.relay : t.flow.node}</span>
          <b title={channel.nodeName}>{channel.nodeName}</b>
        </div>
        <strong className="flowVerdict">{t.flow.verdict[verdict]}</strong>
        {expanded && verdict === 'cooperativeClosed' && <span>{t.flow.completedNote}</span>}
        {expanded && verdict === 'offchainCompleted' && <span>{t.flow.offchainNote}</span>}
        {expanded && verdict === 'endsRefunded' && <span>{t.flow.endsRefundedNote}</span>}
        {expanded && (verdict === 'upstreamRefundRemoved' || verdict === 'downstreamRemoved') &&
          <span>{t.flow.refundRemovedNote}</span>}
        {expanded && route.settledBalance && <>
          <span>{t.flow.refundSettledNote}</span>
          <span>{t.flow.balanceSnapshots} {new Date(route.settledBalance.committedAtMs).toLocaleString()} → {new Date(route.settledBalance.removedAtMs).toLocaleString()}</span>
          <span>{t.flow.channelBalance} {formatChannelAmount(route.settledBalance.localBalance, false)} / {formatChannelAmount(route.settledBalance.remoteBalance, false)}</span>
          <span>{t.flow.balanceClaim} <FlowHash value={route.settledBalance.localClaimTxHash} /></span>
        </>}
        {expanded && route.refundOrigin && <span>{route.refundOrigin.node} · {t.flow.upstreamRefundTx} <FlowHash value={route.refundOrigin.txHash} /></span>}
        {route.nextHopRefund && <span>{route.nextHopRefund.node} · {t.flow.tx} <FlowHash value={route.nextHopRefund.txHash} /></span>}
        {atRisk && outbound && <b className="flowPaid">{t.flow.atRisk} {formatChannelAmount(outbound.tlc.amount, outbound.channel.isUdt)}</b>}
        {expiryDeltaMs != null && <span title={t.flow.deltaHint}>{t.flow.delta} {delta}</span>}
        {expanded && channel.chainHash && <span title={channel.chainHash}>{network === 'custom' ? shorten(channel.chainHash) : network}</span>}
      </div>
      {outbound ? <LegView row={outbound} route={route} expanded={expanded} onTrace={onTrace} /> :
        inbound ? <Gap route={route} upstream={false} expanded={expanded} onTrace={onTrace} /> : <div />}
    </div>
  )
}

function paymentChannels(group: PaymentGroup) {
  const channels = new Map<MonitoredChannel, OnchainCheck | null>()
  for (const row of group.rows) channels.set(row.channel, row.check)
  for (const route of group.routes) {
    for (const side of [route.upstreamChannel, route.downstreamChannel]) {
      if (side?.channel) channels.set(side.channel, side.check)
    }
  }
  return channels
}

function PaymentCard({ group, onCheck, onTrace, checking, level }: FlowActions & {
  group: PaymentGroup; checking: boolean; level?: InspectionFinding['level']
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const channels = paymentChannels(group)
  const targets = [...channels.keys()].filter(channel => checkKeyOf(channel))
  const label = level ? t.inspection.verdict[level] : t.tlcSeverityLabels[group.severity]
  return (
    <article className="flowPayment" data-level={level ?? group.severity}>
      <header>
        <span className="flowLevel">
          {group.routes[0].verdict === 'mismatch' ? t.flow.possibleLoss : label}
        </span>
        {group.hash ? <FlowHash value={group.hash} long full={expanded} /> : <span>{t.flow.missingHash}</span>}
        <span className="flowCount">{group.rows.length} TLC</span>
        <div className="flowActions">
          {targets.length > 0 && (
            <button className="btn btnGhost" disabled={checking} title={t.flow.checkHash}
              onClick={() => onCheck(targets)}>
              {t.flow.checkHash}
            </button>
          )}
          <button className="btn btnGhost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t.flow.hide : t.flow.details} {expanded ? '−' : '+'}
          </button>
        </div>
      </header>
      {group.routes.map((route, i) => (
        <RouteView key={`${route.first.tlc.key}:${i}`} route={route} expanded={expanded} onTrace={onTrace} />
      ))}
    </article>
  )
}

type InspectionProps = {
  result: TlcInspection
  defaultExpanded: boolean
  onSelect: (query: string) => void
  onCloses: () => void
}

function InspectionSummary({ result, onSelect, onCloses, defaultExpanded }: InspectionProps) {
  const t = useT()
  const labels = t.inspection
  const reasons = { ...t.tlcReasonLabels, ...t.fcResultLabels, ...t.flow.verdict, ...labels.reasons }
  const reasonText = (item: InspectionFinding) => {
    if (item.reason !== 'unmatched') return reasons[item.reason]
    const side = item.direction === 'inbound' ? labels.missingDown : labels.missingUp
    return item.forwardingTlcId ? side + ' #' + tlcNumber(item.forwardingTlcId) : side
  }
  const [showAll, setShowAll] = useState(false)
  const [expanded, setExpanded] = useState(defaultExpanded)
  const { counts } = result
  const summary = summarizeInspection(counts, result.nodes.flatMap(node => node.findings), result.complete)
  const { processed, monitoring } = inspectionNotes(counts, labels)
  const nodes = showAll ? result.nodes : result.nodes.slice(0, 5)
  return (
    <section className="inspectionPanel" data-verdict={result.verdict}>
      <header role="status">
        <strong>Fiber TLC · {labels.notice[summary.level]}</strong>
        {!result.complete && <b>{labels.verdict.incomplete}</b>}
        <span>{t.tlcStatNodes} {counts.nodes - counts.failedNodes}/{counts.nodes}</span>
        {counts.failedNodes < counts.nodes && <>
          <span>{labels.channels(counts.checkedChannels, result.channels)}</span>
          <span>{t.tlcStatOpenTlcs} {counts.openTlcs}/{counts.tlcs}</span>
          <span>{t.flow.payments} {counts.payments}</span>
          <span>{t.flow.risk} {counts.paidAtRisk}</span>
          <span>{t.flow.possibleLoss} {counts.possibleLoss}</span>
        </>}
        <button className="btn btnGhost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? labels.hideDetails : labels.showDetails}
        </button>
      </header>
      {(summary.nodeIssues > 0 || summary.reviews > 0 || processed.length > 0 || monitoring.length > 0) && <div className="inspectionFoot">
        {summary.nodeIssues > 0 && <span>{labels.nodeIssues(summary.nodeIssues)}</span>}
        {summary.reviews > 0 && <span>{labels.reviews(summary.reviews, summary.reviewPayments)}</span>}
        {monitoring.map(note => <span key={note} data-level="info">{note}</span>)}
        {processed.map(note => <span key={note}>{note}</span>)}
      </div>}
      {expanded && nodes.map((node, index) => (
        <div className="inspectionNode" key={node.node + index} data-verdict={node.verdict}>
          <div className="inspectionLine">
            <b>{node.node}</b>
            <strong>{labels.verdict[node.verdict]}</strong>
            <span>{labels.tlcs(node.openTlcs, node.tlcs)}</span>
            {!!node.findings.length && <span>{labels.issues(node.findings.length)}</span>}
          </div>
          {node.findings.length > 0 && <div className="inspectionFindings">
            {node.findings.map((item, i) => (
              <div className="inspectionLine" key={i} data-verdict={item.level}>
                <strong>{isNodeStatus(item) ? labels.notice.node : labels.verdict[item.level]}</strong>
                <span>{reasonText(item)}</span>
                {item.paymentHash && (
                  <button className="btn btnGhost" title={item.paymentHash} onClick={() => onSelect(item.paymentHash!)}>
                    {labels.locate} · {shorten(item.paymentHash, 12, 6)} ↘
                  </button>
                )}
                {item.channelId && <span>{t.flow.channel} <FlowHash value={item.channelId} /></span>}
                {item.tlcId && <span>TLC #{tlcNumber(item.tlcId)}</span>}
                {item.forceClose ? <button className="btn btnGhost" onClick={onCloses}>{t.flow.closes} ↗</button>
                  : !item.paymentHash && item.channelId && <button className="btn btnGhost"
                    onClick={() => onSelect(item.channelId!)}>{t.flow.payments} ↘</button>}
              </div>
            ))}
          </div>}
        </div>
      ))}
      {expanded && result.nodes.length > 5 && <button className="btn btnGhost" onClick={() => setShowAll(!showAll)}>
        {showAll ? labels.fewer : labels.more}
      </button>}
      {expanded && <div className="inspectionFoot">
        <span>{labels.hint}</span>
        <button className="btn btnGhost" onClick={onCloses}>{t.flow.closes} ↗</button>
      </div>}
    </section>
  )
}

type PaymentFlowsProps = FlowActions & {
  payments: PaymentGroup[]
  inspection: TlcInspection | null
  showInspection: boolean
  checking: boolean
  onCloses: () => void
}

export default function PaymentFlows({ payments, onCheck, onTrace, inspection, onCloses, showInspection, checking }: PaymentFlowsProps) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<PaymentFilter>('all')
  const [limit, setLimit] = useState(pageSize)
  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const contains = (value?: string | null) => value?.toLowerCase().includes(needle)
    return needle ? payments.filter(g => g.hash.includes(needle)
      || g.rows.some(r => contains(r.tlc.forwardingChannelId))
      || [...paymentChannels(g).keys()].some(c => [c.nodeName, c.peer, c.peerName, c.channelId].some(contains))) : payments
  }, [payments, query])
  const matchesFilter = (group: PaymentGroup, current: PaymentFilter) => {
    const level = inspection?.paymentLevels.get(group.hash)
    if (current === 'attention' && level) return level === 'warning' || level === 'danger'
    return matchesPaymentFilter(group, current)
  }
  const filtered = matches.filter(g => matchesFilter(g, filter))
  const labels = { ...t.tlcFilterLabels, risk: t.flow.risk, forwarding: t.flow.forwarding }
  return (
    <div className="flowBoard">
      {inspection && <InspectionSummary result={inspection} defaultExpanded={showInspection} onCloses={onCloses} onSelect={value => {
        setQuery(value)
        setFilter('all')
        setLimit(pageSize)
      }} />}
      <div className="flowToolbar">
        <div className="flowFilters">
          {paymentFilters.map(f => (
            <button key={f} aria-pressed={filter === f} data-filter={f} onClick={() => { setFilter(f); setLimit(pageSize) }}>
              {labels[f]} <b>{matches.filter(g => matchesFilter(g, f)).length}</b>
            </button>
          ))}
        </div>
        <input type="search" className="input" placeholder={t.flow.search} aria-label={t.flow.search}
          value={query} onChange={e => { setQuery(e.target.value); setLimit(pageSize) }} />
      </div>
      {filtered.slice(0, limit).map(group => (
        <PaymentCard key={group.key} group={group} onTrace={onTrace} onCheck={onCheck}
          checking={checking} level={inspection?.paymentLevels.get(group.hash)} />
      ))}
      {filtered.length === 0 && (
        <div className="flowEmpty">
          <span>{payments.length ? t.flow.noResult : t.flow.empty}</span>
          {payments.length > 0 && <button className="btn btnGhost" onClick={() => {
            setQuery('')
            setFilter('all')
            setLimit(pageSize)
          }}>{t.flow.reset}</button>}
        </div>
      )}
      {filtered.length > limit && (
        <button className="btn btnGhost" onClick={() => setLimit(limit + pageSize)}>
          {t.flow.more} · {limit} / {filtered.length}
        </button>
      )}
    </div>
  )
}
