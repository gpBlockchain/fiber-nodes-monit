import type { CommitmentHtlc, CommitmentSettlementReport } from './ckb'
import { formatJson, hexToNumberMaybe } from './format.ts'
import { compactBalances, outboundBalanceKey, type BalanceSample } from './tlcBalances.ts'

export type TlcSeverity = 'danger' | 'warning' | 'info' | 'ok'

const SEVERITY_RANK: Record<TlcSeverity, number> = { ok: 0, info: 1, warning: 2, danger: 3 }

export function maxSeverity(a: TlcSeverity, b: TlcSeverity): TlcSeverity {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b
}

export function isAttention(severity: TlcSeverity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK.warning
}

export const DEFAULT_SAFETY_WINDOW_MINUTES = 160
export const AUTO_RESCAN_OPTIONS = [0, 1, 5, 15]
export const WARNING_LEAD_MS = 60 * 60 * 1000
export const LONG_PENDING_MS = 30 * 60 * 1000
export const CLAIM_GRACE_MS = 60 * 60 * 1000

export type TlcMonitorSettings = {
  safetyWindowMinutes: number
  autoRescanMinutes: number
}

const SETTINGS_STORAGE_KEY = 'fiber-nodes-monits:tlcMonitor'

export function loadTlcMonitorSettings(): TlcMonitorSettings {
  const fallback: TlcMonitorSettings = { safetyWindowMinutes: DEFAULT_SAFETY_WINDOW_MINUTES, autoRescanMinutes: 0 }
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<TlcMonitorSettings> | null
    if (!parsed || typeof parsed !== 'object') return fallback
    const safetyWindow = parsed.safetyWindowMinutes
    const rescan = parsed.autoRescanMinutes
    return {
      safetyWindowMinutes: typeof safetyWindow === 'number' && safetyWindow > 0 ? safetyWindow : fallback.safetyWindowMinutes,
      autoRescanMinutes: typeof rescan === 'number' && AUTO_RESCAN_OPTIONS.includes(rescan) ? rescan : 0,
    }
  } catch {
    return fallback
  }
}

export function saveTlcMonitorSettings(settings: TlcMonitorSettings) {
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings))
}

export type ChannelPhase = 'offchain' | 'closing' | 'forceClosing' | 'settling' | 'settled' | 'closed' | 'stale' | 'other'

export type ForceCloseInitiator = 'local' | 'remote' | null

type ChannelStateInfo = { name: string; flags: string[] }

function normalizeToken(value: string): string {
  return value.replace(/[^a-z0-9]/gi, '').toLowerCase()
}

function splitFlags(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((f): f is string => typeof f === 'string')
  if (typeof raw === 'string') return raw.split('|').map((f) => f.trim()).filter(Boolean)
  return []
}

function parseChannelState(raw: unknown): ChannelStateInfo {
  if (typeof raw === 'string') return { name: raw, flags: [] }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { name: '', flags: [] }
  const obj = raw as Record<string, unknown>
  if (typeof obj.state_name === 'string') return { name: obj.state_name, flags: splitFlags(obj.state_flags) }
  const [name] = Object.keys(obj)
  return name ? { name, flags: splitFlags(obj[name]) } : { name: '', flags: [] }
}

function getChannelPhase(state: ChannelStateInfo): ChannelPhase {
  const name = normalizeToken(state.name)
  const flags = new Set(state.flags.map(normalizeToken))
  if (name === 'channelready') return 'offchain'
  if (name === 'stale') return 'stale'
  if (name === 'shuttingdown') return flags.has('waitingcommitmentconfirmation') ? 'forceClosing' : 'closing'
  if (name !== 'closed') return 'other'
  const uncooperative = ['uncooperative', 'uncooperativelocal', 'uncooperativeremote'].some((f) => flags.has(f))
  if (!uncooperative) return 'closed'
  return flags.has('waitingonchainsettlement') ? 'settling' : 'settled'
}

function getForceCloseInitiator(state: ChannelStateInfo, phase: ChannelPhase): ForceCloseInitiator {
  const flags = new Set(state.flags.map(normalizeToken))
  if (flags.has('uncooperativeremote') && flags.has('uncooperativelocal')) return null
  if (flags.has('uncooperativeremote')) return 'remote'
  if (flags.has('uncooperativelocal') || phase === 'forceClosing') return 'local'
  return null
}

export function ourWitnessBalanceKind(initiator: ForceCloseInitiator): 'localBalance' | 'remoteBalance' | null {
  if (initiator === 'remote') return 'localBalance'
  if (initiator === 'local') return 'remoteBalance'
  return null
}

export function isForceClosePhase(phase: ChannelPhase): boolean {
  return phase === 'forceClosing' || phase === 'settling' || phase === 'settled'
}

export type FundingOutPoint = { txHash: string; index: number }

export function parseChannelOutpoint(raw: unknown): FundingOutPoint | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const index = typeof obj.index === 'number' ? obj.index : hexToNumberMaybe(obj.index)
    return typeof obj.tx_hash === 'string' && index != null ? { txHash: obj.tx_hash.toLowerCase(), index } : null
  }
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  const pair = /^(0x[0-9a-f]{64}):(0x[0-9a-f]+|\d+)$/.exec(value)
  if (pair) return { txHash: pair[1], index: Number(pair[2]) }
  const hex = value.startsWith('0x') ? value.slice(2) : value
  if (!/^[0-9a-f]{72}$/.test(hex)) return null
  const indexBytes = hex.slice(64).match(/../g) ?? []
  return { txHash: `0x${hex.slice(0, 64)}`, index: parseInt(indexBytes.reverse().join(''), 16) }
}

export function onchainKeyOf(chainHash: string, outpoint: FundingOutPoint): string {
  return `${chainHash.toLowerCase()}|${outpoint.txHash}:${outpoint.index}`
}

export type TlcDirection = 'outbound' | 'inbound' | 'unknown'

export type TlcProgress = 'active' | 'removing' | 'removed'

const REMOVING_TLC_STATUSES = new Set(['remoteremoved', 'removewaitprevack', 'removewaitack', 'localremoved'])

function parseTlcProgress(status: unknown): { direction: TlcDirection; progress: TlcProgress; code: string } {
  let direction: TlcDirection = 'unknown'
  let code = ''
  if (typeof status === 'string') {
    code = status
  } else if (status && typeof status === 'object' && !Array.isArray(status)) {
    const [key] = Object.keys(status)
    const inner = key ? (status as Record<string, unknown>)[key] : null
    direction = key === 'Outbound' ? 'outbound' : key === 'Inbound' ? 'inbound' : 'unknown'
    code = typeof inner === 'string' ? inner : stringOrNull((inner as { state?: unknown } | null)?.state) ?? ''
  }
  const token = normalizeToken(code)
  const progress: TlcProgress =
    token === 'removeackconfirmed' ? 'removed' : REMOVING_TLC_STATUSES.has(token) ? 'removing' : 'active'
  return { direction, progress, code }
}

export type MonitoredTlc = {
  key: string
  id: string
  direction: TlcDirection
  status: unknown
  code: string
  progress: TlcProgress
  amount: string
  expiryMs: number | null
  paymentHash: string
  forwardingChannelId: string | null
  forwardingTlcId: string | null
  firstSeenAt: number
}

export type MonitoredChannel = {
  key: string
  nodeId: string
  nodeName: string
  channelId: string
  peer: string | null
  peerField: 'pubkey' | 'peer_id'
  peerName?: string
  peerConnected: boolean | null
  enabled: boolean | null
  localBalance: string | null
  remoteBalance: string | null
  offeredTlcBalance: string | null
  receivedTlcBalance: string | null
  stateName: string
  stateFlags: string[]
  phase: ChannelPhase
  initiator: ForceCloseInitiator
  outpoint: FundingOutPoint | null
  knownCommitmentTxHash: string | null
  isUdt: boolean
  chainHash: string | null
  tlcs: MonitoredTlc[]
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

export function buildMonitoredChannel(
  owner: { nodeId: string; nodeName: string },
  raw: unknown,
  chainHash: string | null,
  firstSeen: Map<string, number>,
  scannedAt: number,
): MonitoredChannel | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const state = parseChannelState(obj.state)
  const phase = getChannelPhase(state)
  const pending = Array.isArray(obj.pending_tlcs) ? obj.pending_tlcs : []
  const channelId = stringOrNull(obj.channel_id) ?? formatJson(obj.channel_id ?? '—')
  const key = `${owner.nodeId}|${channelId}`
  const tlcs = pending.map((item): MonitoredTlc => {
    const tlc = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : {}
    const id = typeof tlc.id === 'string' || typeof tlc.id === 'number' ? String(tlc.id) : formatJson(tlc.id ?? '—')
    const { direction, progress, code } = parseTlcProgress(tlc.status)
    const tlcKey = `${key}|${direction}|${id}`
    const firstSeenAt = firstSeen.get(tlcKey) ?? scannedAt
    firstSeen.set(tlcKey, firstSeenAt)
    const expiry = hexToNumberMaybe(tlc.expiry)
    return {
      key: tlcKey,
      id,
      direction,
      status: tlc.status,
      code,
      progress,
      amount: stringOrNull(tlc.amount) ?? '0x0',
      expiryMs: expiry && expiry > 0 ? expiry : null,
      paymentHash: stringOrNull(tlc.payment_hash) ?? '',
      forwardingChannelId: stringOrNull(tlc.forwarding_channel_id),
      forwardingTlcId: tlc.forwarding_tlc_id == null ? null : String(tlc.forwarding_tlc_id),
      firstSeenAt,
    }
  })
  return {
    key,
    nodeId: owner.nodeId,
    nodeName: owner.nodeName,
    channelId,
    peer: stringOrNull(obj.pubkey) ?? stringOrNull(obj.peer_id),
    peerField: stringOrNull(obj.pubkey) ? 'pubkey' : 'peer_id',
    peerConnected: null,
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : null,
    localBalance: stringOrNull(obj.local_balance),
    remoteBalance: stringOrNull(obj.remote_balance),
    offeredTlcBalance: stringOrNull(obj.offered_tlc_balance),
    receivedTlcBalance: stringOrNull(obj.received_tlc_balance),
    stateName: state.name || '—',
    stateFlags: state.flags,
    phase,
    initiator: getForceCloseInitiator(state, phase),
    outpoint: parseChannelOutpoint(obj.channel_outpoint),
    knownCommitmentTxHash: stringOrNull(obj.shutdown_transaction_hash) ?? stringOrNull(obj.latest_commitment_transaction_hash),
    isUdt: obj.funding_udt_type_script != null,
    chainHash,
    tlcs,
  }
}

export type OnchainCheck = {
  status: 'done' | 'error'
  report: CommitmentSettlementReport | null
  error: string | null
  checkedAt: number
}

export type TlcPhase =
  | 'offchain'
  | 'offchainClosing'
  | 'stale'
  | 'onchainConfirming'
  | 'onchainSettling'
  | 'onchainSettled'
  | 'closed'

export function isOnchainTlcPhase(phase: TlcPhase): boolean {
  return phase === 'onchainConfirming' || phase === 'onchainSettling' || phase === 'onchainSettled'
}

export type TlcReason =
  | 'removalHandled'
  | 'removedOffchain'
  | 'settledPreimage'
  | 'settledTimeout'
  | 'settledOnchain'
  | 'closedChannel'
  | 'revoked'
  | 'notInCommitment'
  | 'commitmentMissing'
  | 'expired'
  | 'expiredOnchain'
  | 'inboundExpired'
  | 'inboundExpiredOnchain'
  | 'inboundExpiring'
  | 'inboundPeerOffline'
  | 'peerFundedInbound'
  | 'possibleTlcWait'
  | 'outboundFunds'
  | 'unknownDirection'
  | 'awaitingConfirmation'
  | 'awaitingDelay'
  | 'awaitingSettlement'
  | 'pastThreshold'
  | 'nearThreshold'
  | 'staleChannel'
  | 'longPending'
  | 'healthy'

export type TlcAssessment = {
  phase: TlcPhase
  severity: TlcSeverity
  reasons: TlcReason[]
  resolved: boolean
  timeLeftMs: number | null
  claimableAt: number | null
  settledTxHash: string | null
  locked: boolean
  forwarding: ForwardingEvidence | null
}

export function isInformationalDisconnect(assessment: TlcAssessment) {
  return assessment.reasons.includes('inboundPeerOffline') || assessment.reasons.includes('peerFundedInbound')
}

type ForwardingEvidence =
  | { outcome: 'paid' | 'refunded' | 'forwardingEnded'; txHash: string; amount: string; isUdt: boolean }
  | { outcome: 'offchainCompleted' | 'endsRefunded' | 'upstreamRefundRemoved' | 'upstreamRefundSettled' | 'downstreamRemoved' }
  | { outcome: 'pending' | 'locked' | 'removed' | 'awaitingTrace' | 'checkFailed' | 'unmatched' | 'tlcLookupEmpty' | 'unproven' }

type Leg = { channel: MonitoredChannel; tlc: MonitoredTlc }

function hasForwardingLink(tlc: MonitoredTlc): boolean {
  return tlc.direction === 'inbound' && (tlc.forwardingChannelId != null || tlc.forwardingTlcId != null)
}

function canonicalTlcId(id: string | null): string | null {
  return id != null && /^(0x[\da-f]+|\d+)$/i.test(id) ? BigInt(id).toString() : null
}

export function channelKey(channel: MonitoredChannel, id: string): string {
  return JSON.stringify([channel.nodeId, channel.chainHash?.toLowerCase(), id.toLowerCase()])
}

export function selectTlcChannels(channels: MonitoredChannel[], hash?: string): MonitoredChannel[] {
  const selected = new Set<string>()
  for (const channel of channels) {
    if (!hash && isForceClosePhase(channel.phase)) selected.add(channelKey(channel, channel.channelId))
    for (const tlc of channel.tlcs) {
      if (hash && tlc.paymentHash.toLowerCase() !== hash) continue
      selected.add(channelKey(channel, channel.channelId))
      if (tlc.forwardingChannelId) selected.add(channelKey(channel, tlc.forwardingChannelId))
    }
  }
  return channels.filter(c => selected.has(channelKey(c, c.channelId)))
}

function legKey(channel: MonitoredChannel, channelId: string | null, tlcId: string | null): string | null {
  const id = canonicalTlcId(tlcId)
  return channelId && id != null ? JSON.stringify([channel.nodeId, channel.chainHash?.toLowerCase(), channelId.toLowerCase(), id]) : null
}

function validHash(hash: string): boolean {
  return /^0x[\da-f]{64}$/i.test(hash)
}

function pairForwardingLegs(channels: MonitoredChannel[]): Map<MonitoredTlc, Leg | null> {
  const legs: Leg[] = []
  const inbound = new Map<string, Leg | null>()
  const outbound = new Map<string, Leg | null>()
  for (const channel of channels) {
    for (const tlc of channel.tlcs) {
      if (tlc.direction === 'unknown') continue
      const leg = { channel, tlc }
      legs.push(leg)
      const key = legKey(channel, channel.channelId, tlc.id)
      const index = tlc.direction === 'inbound' ? inbound : outbound
      if (key) index.set(key, index.has(key) ? null : leg)
    }
  }
  const links = new Map<Leg, Set<Leg>>()
  function link(a: Leg, b: Leg) {
    const candidates = links.get(a) ?? new Set<Leg>()
    candidates.add(b)
    links.set(a, candidates)
  }
  const pairs = new Map<MonitoredTlc, Leg | null>()
  for (const leg of legs) {
    const { channel, tlc } = leg
    if (hasForwardingLink(tlc)) pairs.set(tlc, null)
    const ownKey = legKey(channel, channel.channelId, tlc.id)
    const targetKey = legKey(channel, tlc.forwardingChannelId, tlc.forwardingTlcId)
    const incoming = tlc.direction === 'inbound'
    if (!ownKey || !targetKey || (incoming ? inbound : outbound).get(ownKey) !== leg) continue
    const target = (incoming ? outbound : inbound).get(targetKey)
    if (!target || !validHash(tlc.paymentHash) || target.tlc.paymentHash.toLowerCase() !== tlc.paymentHash.toLowerCase()) continue
    const back = target.tlc
    if (back.forwardingChannelId != null && back.forwardingChannelId.toLowerCase() !== channel.channelId.toLowerCase()) continue
    if (back.forwardingTlcId != null && canonicalTlcId(back.forwardingTlcId) !== canonicalTlcId(tlc.id)) continue
    link(leg, target)
    link(target, leg)
  }
  for (const [leg, targets] of links) {
    if (leg.tlc.direction !== 'inbound') continue
    const [other] = targets
    pairs.set(leg.tlc, targets.size === 1 && links.get(other)?.size === 1 ? other : null)
  }
  return pairs
}

export function zeroTlcBalances(channel: MonitoredChannel) {
  const zero = (value: string | null) => value != null && /^(?:0x)?0+$/i.test(value)
  return zero(channel.offeredTlcBalance) && zero(channel.receivedTlcBalance)
}

function removedOnClosedChannel({ channel, tlc }: Leg) {
  return channel.phase === 'closed' && channel.stateFlags.length === 1 && normalizeToken(channel.stateFlags[0]) === 'cooperative' &&
    tlc.progress === 'removed' && zeroTlcBalances(channel)
}

function indexChannels(channels: MonitoredChannel[]) {
  const byChannel = new Map<string, MonitoredChannel | null>()
  for (const channel of channels) {
    const key = channelKey(channel, channel.channelId)
    byChannel.set(key, byChannel.has(key) ? null : channel)
  }
  return byChannel
}

function hasEmptyTlcLookup({ channel, tlc }: Leg, target: MonitoredChannel) {
  const id = canonicalTlcId(tlc.id)
  const targetId = canonicalTlcId(tlc.forwardingTlcId)
  if (tlc.progress !== 'removed' || tlc.direction === 'unknown' || id == null || targetId == null ||
      !validHash(tlc.paymentHash) || !tlc.expiryMs || (toBigInt(tlc.amount) ?? 0n) <= 0n ||
      channel.isUdt !== target.isUdt || checkKeyOf(channel) === checkKeyOf(target)) return false
  if (channel.tlcs.some(t => t !== tlc && t.direction === tlc.direction && canonicalTlcId(t.id) === id)) return false
  return target.tlcs.every(t => {
    const candidateId = canonicalTlcId(t.id)
    if (candidateId == null || !validHash(t.paymentHash) || candidateId === targetId ||
        t.paymentHash.toLowerCase() === tlc.paymentHash.toLowerCase()) return false
    return t.forwardingChannelId?.toLowerCase() !== channel.channelId.toLowerCase() || canonicalTlcId(t.forwardingTlcId) !== id
  })
}

function forwardingCandidates(channels: MonitoredChannel[], byChannel = indexChannels(channels)) {
  type Reference = Leg & { middle: MonitoredChannel }
  const references = new Map<string, Reference[]>()
  const byPayment = new Map<string, number>()
  const paymentKey = (ref: Reference) => JSON.stringify([checkKeyOf(ref.middle), ref.tlc.paymentHash.toLowerCase()])
  for (const channel of channels) {
    for (const tlc of channel.tlcs) {
      const id = canonicalTlcId(tlc.forwardingTlcId)
      if (id == null || !tlc.forwardingChannelId) continue
      const middle = byChannel.get(channelKey(channel, tlc.forwardingChannelId))
      const funding = middle && checkKeyOf(middle)
      if (!middle || !funding) continue
      const key = JSON.stringify([funding, id])
      const refs = references.get(key) ?? []
      const ref = { channel, tlc, middle }
      refs.push(ref)
      references.set(key, refs)
      const payment = paymentKey(ref)
      byPayment.set(payment, (byPayment.get(payment) ?? 0) + 1)
    }
  }
  const cleared: { start: Reference; end: Reference }[] = []
  const empty = new Map<MonitoredTlc, Reference>()
  for (const refs of references.values()) {
    if (refs.length === 1) {
      const [ref] = refs
      const { channel, tlc, middle } = ref
      if (byPayment.get(paymentKey(ref)) === 1 && byChannel.get(channelKey(channel, channel.channelId)) === channel &&
          hasEmptyTlcLookup(ref, middle)) empty.set(tlc, ref)
      continue
    }
    if (refs.length !== 2) continue
    const start = refs.find(r => r.tlc.direction === 'inbound')
    const end = refs.find(r => r.tlc.direction === 'outbound')
    if (!start || !end || start.channel.nodeId === end.channel.nodeId) continue
    if (start.middle.tlcs.length || end.middle.tlcs.length ||
        start.middle.channelId.toLowerCase() !== end.middle.channelId.toLowerCase()) continue
    if (!validHash(start.tlc.paymentHash) || start.tlc.paymentHash.toLowerCase() !== end.tlc.paymentHash.toLowerCase() ||
        canonicalTlcId(start.tlc.id) == null || canonicalTlcId(end.tlc.id) == null) continue
    if (start.tlc.progress !== 'removed' || end.channel.phase !== 'settled' || end.channel.isUdt ||
        ![start.channel, start.middle, end.middle].every(c => !c.isUdt && c.phase === 'offchain' && zeroTlcBalances(c))) continue
    const fundingKeys = new Set([start.channel, start.middle, end.channel].map(checkKeyOf))
    if (fundingKeys.has(null) || fundingKeys.size !== 3 ||
        !start.tlc.expiryMs || !end.tlc.expiryMs || start.tlc.expiryMs <= end.tlc.expiryMs) continue
    const incoming = toBigInt(start.tlc.amount)
    const outgoing = toBigInt(end.tlc.amount)
    if (incoming == null || outgoing == null || outgoing <= 0n || incoming < outgoing) continue
    cleared.push({ start, end })
  }
  return { cleared, empty }
}

export function autoOnchainChannels(channels: MonitoredChannel[]): MonitoredChannel[] {
  const pairs = pairForwardingLegs(channels)
  const linked = new Set<MonitoredTlc>()
  for (const [incoming, outgoing] of pairs) {
    if (!outgoing) continue
    linked.add(incoming)
    linked.add(outgoing.tlc)
  }
  const { cleared, empty } = forwardingCandidates(channels)
  const candidates = new Set(cleared.flatMap(({ start, end }) =>
    [start.channel, start.middle, end.middle, end.channel]))
  for (const { channel, middle } of empty.values()) {
    candidates.add(channel)
    candidates.add(middle)
  }
  const offline = new Set<string>()
  for (const c of channels) {
    if (c.phase !== 'offchain' || c.peerConnected !== false) continue
    for (const t of c.tlcs) {
      if (t.direction !== 'inbound' || t.progress !== 'active') continue
      candidates.add(c)
      offline.add(channelKey(c, t.paymentHash))
    }
  }
  return channels.filter((c) => candidates.has(c) || c.phase === 'forceClosing' || c.phase === 'settling' ||
    (c.phase === 'settled' && c.tlcs.some(t => t.direction === 'outbound' && offline.has(channelKey(c, t.paymentHash)))) ||
    c.tlcs.some(tlc => linked.has(tlc) && (c.phase === 'settled' || removedOnClosedChannel({ channel: c, tlc }) ||
      (c.phase === 'offchain' && tlc.progress === 'removed'))))
}

function checkForwardingLeg(leg: Leg | null, checks: Record<string, OnchainCheck>): ForwardingEvidence {
  if (!leg) return { outcome: 'unmatched' }
  const { channel, tlc } = leg
  const key = checkKeyOf(channel)
  const check = key ? checks[key] : null
  if (check?.status === 'error') return { outcome: 'checkFailed' }
  const report = check?.report
  if (!report) {
    if (isForceClosePhase(channel.phase)) return { outcome: key ? 'awaitingTrace' : 'unproven' }
    if (tlc.progress !== 'active') return { outcome: 'removed' }
    return { outcome: channel.phase === 'closed' ? 'unproven' : 'pending' }
  }
  const receipt = settlementOf(channel, tlc, report)
  if (!receipt) return { outcome: 'unproven' }
  if (receipt.kind === 'locked') return { outcome: 'locked' }
  return { outcome: receipt.kind === 'htlcPreimage' ? 'paid' : 'refunded', txHash: receipt.txHash, amount: tlc.amount, isUdt: channel.isUdt }
}

function claimableAtOf(report: CommitmentSettlementReport | null): number | null {
  if (report?.commitmentTimestamp == null || report.delayMs == null) return null
  return report.commitmentTimestamp + report.delayMs
}

function tlcPhaseOf(channel: MonitoredChannel, report: CommitmentSettlementReport | null): TlcPhase {
  if (report?.status === 'settled' || report?.status === 'revoked') return 'onchainSettled'
  if (report?.status === 'settling') return 'onchainSettling'
  if (report?.status === 'cooperative') return 'closed'
  if (report?.status === 'fundingLive' && isForceClosePhase(channel.phase)) return 'onchainConfirming'
  switch (channel.phase) {
    case 'closing':
      return 'offchainClosing'
    case 'stale':
      return 'stale'
    case 'forceClosing':
      return 'onchainConfirming'
    case 'settling':
      return 'onchainSettling'
    case 'settled':
      return 'onchainSettled'
    case 'closed':
      return 'closed'
    default:
      return 'offchain'
  }
}

function toBigInt(value: string | null): bigint | null {
  if (!value) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

export function positiveAmount(value: string) {
  return /^(0x[\da-f]+|\d+)$/i.test(value) && BigInt(value) > 0n
}

export function validTlcData(tlc: MonitoredTlc) {
  return validHash(tlc.paymentHash) && !!tlc.code && canonicalTlcId(tlc.id) != null &&
    positiveAmount(tlc.amount) && tlc.direction !== 'unknown' && tlc.expiryMs != null &&
    Number.isSafeInteger(tlc.expiryMs) && tlc.expiryMs > 0
}

function distantActiveTlc(tlc: MonitoredTlc, now: number, windowMs: number) {
  return tlc.progress === 'active' && tlc.expiryMs != null && tlc.expiryMs - now > windowMs + WARNING_LEAD_MS && validTlcData(tlc)
}

function htlcMatchesTlc(htlc: CommitmentHtlc, tlc: MonitoredTlc): boolean {
  const hash = htlc.paymentHash.toLowerCase()
  if (hash.length <= 2 || !tlc.paymentHash.toLowerCase().startsWith(hash)) return false
  const a = toBigInt(htlc.amount)
  return a != null && a === toBigInt(tlc.amount)
}

type Settlement = { kind: 'locked' } | { kind: 'htlcPreimage' | 'htlcTimeout'; txHash: string }

function settlementOf(channel: MonitoredChannel, tlc: MonitoredTlc, report: CommitmentSettlementReport): Settlement | null {
  const first = report.steps[0]
  if (!first?.parsed || first.revocation || channel.initiator == null || tlc.direction === 'unknown') return null
  const offered = (tlc.direction === 'outbound') === (channel.initiator === 'remote')
  const matches = (h: CommitmentHtlc, t: MonitoredTlc) =>
    h.offered === offered && t.expiryMs != null && (t.expiryMs === h.expiryMs || Math.floor(t.expiryMs / 1000) * 1000 === h.expiryMs) &&
    (h.paymentHash.length === 42 || h.paymentHash.length === t.paymentHash.length) && htlcMatchesTlc(h, t)
  const candidates = first.htlcs.filter((h) => matches(h, tlc))
  if (candidates.length !== 1) return null
  const ambiguous = channel.tlcs.some((t) =>
    t !== tlc && (t.direction === tlc.direction || t.direction === 'unknown') && matches(candidates[0], t))
  if (ambiguous) return null
  if (report.remaining?.htlcs.some((h) => matches(h, tlc))) return { kind: 'locked' }
  let receipt: Settlement | null = null
  for (const step of report.steps) {
    if (!step.parsed || step.revocation) continue
    for (const { kind, htlc } of step.unlocks) {
      if (!htlc || !matches(htlc, tlc) || (kind !== 'htlcPreimage' && kind !== 'htlcTimeout')) continue
      if (receipt) return null
      receipt = { kind, txHash: step.txHash }
    }
  }
  return receipt
}

function tlcInCommitment(report: CommitmentSettlementReport, tlc: MonitoredTlc): boolean | null {
  const first = report.steps[0]
  if (!first?.parsed || first.revocation) return null
  return first.htlcs.some((h) => htlcMatchesTlc(h, tlc))
}

export function assessTlc(
  channel: MonitoredChannel,
  tlc: MonitoredTlc,
  report: CommitmentSettlementReport | null,
  now: number,
  windowMs: number,
  forwarding: ForwardingEvidence | null = hasForwardingLink(tlc) ? { outcome: 'unmatched' } : null,
): TlcAssessment {
  const phase = tlcPhaseOf(channel, report)
  const timeLeftMs = tlc.expiryMs != null ? tlc.expiryMs - now : null
  const claimableAt = claimableAtOf(report)
  const settlement = report ? settlementOf(channel, tlc, report) : null
  const verdict = (severity: TlcSeverity, reasons: TlcReason[], resolved = false): TlcAssessment => ({
    phase,
    severity,
    reasons,
    resolved,
    timeLeftMs,
    claimableAt,
    settledTxHash: null,
    locked: settlement?.kind === 'locked',
    forwarding,
  })
  const expiryVerdict = (level: 'danger' | 'warning', reason: 'expired' | 'expiredOnchain' | 'pastThreshold' | 'nearThreshold') => {
    if (tlc.direction !== 'inbound') {
      return verdict(level, [reason, tlc.direction === 'outbound' ? 'outboundFunds' : 'unknownDirection'])
    }
    const inboundReason = reason === 'expired' ? 'inboundExpired' : reason === 'expiredOnchain' ? 'inboundExpiredOnchain' : 'inboundExpiring'
    return verdict(forwarding && forwarding.outcome !== 'refunded' ? 'warning' : 'info', [inboundReason])
  }

  const stillLocked = report?.remaining?.htlcs.some((htlc) => htlcMatchesTlc(htlc, tlc))
  if (settlement && settlement.kind !== 'locked') {
    return {
      ...verdict('ok', [settlement.kind === 'htlcPreimage' ? 'settledPreimage' : 'settledTimeout'], true),
      phase: 'onchainSettled',
      settledTxHash: settlement.txHash,
    }
  }
  if (tlc.progress === 'removed' && !stillLocked) return verdict('ok', ['removedOffchain'], true)
  if (phase === 'closed') return verdict('ok', ['closedChannel'], true)
  if (phase === 'onchainSettled') {
    return report?.status === 'revoked' ? verdict('info', ['revoked'], true) : verdict('ok', ['settledOnchain'], true)
  }
  if (phase === 'onchainConfirming' && (report?.commitmentTxStatus === 'unknown' || report?.commitmentTxStatus === 'rejected')) {
    return verdict('danger', ['commitmentMissing'])
  }
  if (phase === 'onchainSettling' && report && !stillLocked && tlcInCommitment(report, tlc) === false) {
    return verdict('info', ['notInCommitment'], true)
  }
  if (tlc.progress === 'removing' && !stillLocked) {
    return phase === 'stale'
      ? verdict('warning', ['removalHandled', 'staleChannel'])
      : verdict('info', ['removalHandled'], true)
  }
  if (phase === 'onchainConfirming') {
    if (timeLeftMs != null && timeLeftMs <= 0) return expiryVerdict('danger', 'expired')
    return verdict('info', ['awaitingConfirmation'])
  }
  if (phase === 'onchainSettling') {
    if (tlc.expiryMs != null && tlc.expiryMs <= now) {
      const overdueMs = now - Math.max(tlc.expiryMs, claimableAt ?? 0)
      if (overdueMs > windowMs) return expiryVerdict('danger', 'expiredOnchain')
      if (overdueMs > 0) return expiryVerdict('warning', 'expiredOnchain')
      return verdict('info', ['awaitingDelay'])
    }
    if (claimableAt != null && now < claimableAt) return verdict('info', ['awaitingDelay'])
    return verdict('info', ['awaitingSettlement'])
  }

  let assessment = verdict('ok', [])
  if (timeLeftMs != null) {
    if (timeLeftMs <= 0) {
      assessment = expiryVerdict('danger', 'expired')
    } else if (timeLeftMs < windowMs) {
      assessment = expiryVerdict('danger', 'pastThreshold')
    } else if (timeLeftMs < windowMs + WARNING_LEAD_MS) {
      assessment = expiryVerdict('warning', 'nearThreshold')
    }
  }
  if (phase === 'stale') {
    assessment.severity = maxSeverity(assessment.severity, 'warning')
    assessment.reasons.push('staleChannel')
  }
  if (now - tlc.firstSeenAt > LONG_PENDING_MS) {
    assessment.severity = maxSeverity(assessment.severity, 'info')
    assessment.reasons.push('longPending')
  }
  if (!assessment.reasons.length) assessment.reasons.push('healthy')
  return assessment
}

export type ForceCloseResult =
  | 'notChecked'
  | 'checkFailed'
  | 'confirming'
  | 'commitmentMissing'
  | 'awaitingDelay'
  | 'awaitingHtlcs'
  | 'possibleTlcWait'
  | 'awaitingSettlement'
  | 'ownBalanceUnclaimed'
  | 'peerBalanceUnclaimed'
  | 'settlementNotStarted'
  | 'settled'
  | 'revoked'
  | 'cooperativeOnchain'
  | 'fundingUnknown'
  | 'untraceable'

const FORCE_CLOSE_RESULT_ORDER: ForceCloseResult[] = [
  'commitmentMissing',
  'ownBalanceUnclaimed',
  'settlementNotStarted',
  'revoked',
  'cooperativeOnchain',
  'untraceable',
  'fundingUnknown',
  'checkFailed',
  'confirming',
  'awaitingDelay',
  'awaitingHtlcs',
  'possibleTlcWait',
  'peerBalanceUnclaimed',
  'awaitingSettlement',
  'notChecked',
  'settled',
]

export type ForceCloseNote = 'flagMismatch' | 'flagLagging' | 'htlcPending' | 'truncated' | 'tlcDanger' | 'tlcWarning'

export type ForceCloseAssessment = {
  result: ForceCloseResult
  ownSeverity: TlcSeverity
  severity: TlcSeverity
  notes: ForceCloseNote[]
  claimableAt: number | null
  ourAmount: string | null
  theirAmount: string | null
  ourBalanceClaimed: boolean
  theirBalanceClaimed: boolean
  pendingHtlcs: number
  lastHtlcExpiryMs: number | null
}

function hasBalanceClaim(report: CommitmentSettlementReport, kind: 'localBalance' | 'remoteBalance') {
  return report.steps.some(step => step.parsed &&
    step.unlocks.some(u => u.kind === kind && (toBigInt(u.amount) ?? 0n) > 0n))
}

export function assessForceClose(
  channel: MonitoredChannel,
  check: OnchainCheck | null,
  tlcAssessments: TlcAssessment[],
  now: number,
  context?: { windowMs: number; scannedAt: number; hasPayout: boolean },
): ForceCloseAssessment {
  const report = check?.status === 'error' ? null : check?.report ?? null
  const claimableAt = claimableAtOf(report)
  const notes: ForceCloseNote[] = []
  let result: ForceCloseResult
  let ownSeverity: TlcSeverity
  let ourAmount: string | null = null
  let theirAmount: string | null = null
  let ourBalanceClaimed = false
  let theirBalanceClaimed = false
  let pendingHtlcs = 0
  let lastHtlcExpiryMs: number | null = null

  if (!report) {
    result = check?.status === 'error' ? 'checkFailed' : 'notChecked'
    ownSeverity = result === 'checkFailed' ? 'warning' : channel.phase === 'settled' ? 'ok' : 'info'
  } else if (report.status === 'fundingLive') {
    const missing = report.commitmentTxStatus === 'unknown' || report.commitmentTxStatus === 'rejected'
    result = missing ? 'commitmentMissing' : 'confirming'
    ownSeverity = missing ? 'warning' : 'info'
    if (channel.phase !== 'forceClosing') {
      notes.push('flagMismatch')
      ownSeverity = 'warning'
    }
  } else if (report.status === 'settling') {
    const remaining = report.remaining
    if (remaining) {
      pendingHtlcs = remaining.htlcs.length
      if (pendingHtlcs && remaining.htlcs.every(h => Number.isSafeInteger(h.expiryMs) && h.expiryMs > 0)) {
        lastHtlcExpiryMs = Math.max(...remaining.htlcs.map(h => h.expiryMs))
      }
      const ourKind = ourWitnessBalanceKind(channel.initiator)
      if (ourKind) {
        ourAmount = ourKind === 'localBalance' ? remaining.localAmount : remaining.remoteAmount
        theirAmount = ourKind === 'localBalance' ? remaining.remoteAmount : remaining.localAmount
        ourBalanceClaimed = toBigInt(ourAmount) === 0n && hasBalanceClaim(report, ourKind)
        theirBalanceClaimed = toBigInt(theirAmount) === 0n && hasBalanceClaim(report, ourKind === 'localBalance' ? 'remoteBalance' : 'localBalance')
      }
    }
    const graceOver = claimableAt != null && now > claimableAt + CLAIM_GRACE_MS
    const waitingForHtlcs = lastHtlcExpiryMs != null && lastHtlcExpiryMs > now &&
      (toBigInt(ourAmount) ?? 0n) > 0n && (toBigInt(theirAmount) ?? 0n) > 0n
    if (claimableAt != null && now >= claimableAt && waitingForHtlcs) {
      result = 'awaitingHtlcs'
      ownSeverity = 'info'
    } else if (graceOver && (toBigInt(ourAmount) ?? 0n) > 0n) {
      result = 'ownBalanceUnclaimed'
      ownSeverity = 'warning'
    } else if (graceOver && toBigInt(ourAmount) === 0n && (toBigInt(theirAmount) ?? 0n) > 0n) {
      result = 'peerBalanceUnclaimed'
      ownSeverity = 'info'
    } else if (graceOver && !report.steps.length) {
      const open = channel.tlcs.filter(t => t.progress !== 'removed')
      const windowMs = context?.windowMs ?? DEFAULT_SAFETY_WINDOW_MINUTES * 60_000
      const possibleWait = channel.phase === 'settling' && freshTrace(check, context?.scannedAt ?? now) && !remaining &&
        report.commitmentTxStatus === 'committed' && report.liveCell?.txHash === report.commitmentTxHash &&
        validHash(report.commitmentTxHash ?? '') && open.length > 0 && open.every(t => distantActiveTlc(t, now, windowMs)) &&
        !context?.hasPayout && tlcAssessments.every(a => !isAttention(a.severity) && a.forwarding?.outcome !== 'paid')
      result = possibleWait ? 'possibleTlcWait' : 'settlementNotStarted'
      ownSeverity = possibleWait ? 'info' : 'warning'
    } else if (claimableAt != null && now < claimableAt) {
      result = 'awaitingDelay'
      ownSeverity = 'info'
    } else {
      result = 'awaitingSettlement'
      ownSeverity = 'info'
    }
    if (pendingHtlcs > 0) notes.push('htlcPending')
    if (report.truncated) notes.push('truncated')
    if (channel.phase === 'settled') {
      notes.push('flagMismatch')
      ownSeverity = maxSeverity(ownSeverity, 'warning')
    }
  } else if (report.status === 'settled') {
    result = 'settled'
    ownSeverity = 'ok'
    if (channel.phase !== 'settled') {
      notes.push('flagLagging')
      ownSeverity = 'info'
    }
  } else if (report.status === 'cooperative') {
    result = 'cooperativeOnchain'
    ownSeverity = 'warning'
    notes.push('flagMismatch')
  } else {
    result = report.status
    ownSeverity = 'warning'
  }

  const worstTlc = tlcAssessments.reduce<TlcSeverity>((acc, a) => maxSeverity(acc, a.severity), 'ok')
  if (worstTlc === 'danger') notes.push('tlcDanger')
  else if (worstTlc === 'warning') notes.push('tlcWarning')
  return {
    result,
    ownSeverity,
    severity: maxSeverity(ownSeverity, worstTlc),
    notes,
    claimableAt,
    ourAmount,
    theirAmount,
    ourBalanceClaimed,
    theirBalanceClaimed,
    pendingHtlcs,
    lastHtlcExpiryMs,
  }
}

export type TlcMonitorNodeResult = {
  nodeId: string
  nodeName: string
  ok: boolean
  error: string | null
  chainHash: string | null
  channelCount: number
  pubkey?: string | null
  peerError?: string
  incompleteChannels?: number
}

export type TlcMonitorScan = {
  scannedAt: number
  nodes: TlcMonitorNodeResult[]
  channels: MonitoredChannel[]
}

export function pruneTlcFirstSeen(firstSeen: Map<string, number>, scan: TlcMonitorScan) {
  const scannedNodes = new Set(scan.nodes.filter((n) => n.ok).map((n) => n.nodeId))
  const currentKeys = new Set(scan.channels.flatMap((c) => c.tlcs.map((tlc) => tlc.key)))
  for (const key of firstSeen.keys()) {
    if (scannedNodes.has(key.split('|')[0]) && !currentKeys.has(key)) firstSeen.delete(key)
  }
}

export type TlcRow = Leg & { assessment: TlcAssessment; check: OnchainCheck | null }

export type PaymentVerdict =
  | 'mismatch' | 'paidUnverified' | 'upstreamRefund' | 'bothClaimed' | 'bothRefunded'
  | 'nextHopRefund' | 'endsRefunded' | 'cooperativeClosed' | 'offchainCompleted' | 'forwardingEnded' | 'tlcLookupEmpty'
  | 'upstreamRefundRemoved' | 'upstreamRefundSettled' | 'downstreamRemoved'
  | 'outboundRefund' | 'received' | 'pending' | 'unverified' | 'unmatched' | 'outboundRemoved'
  | 'inboundOnly' | 'outboundOnly' | 'unknown'

export type PaymentRoute = {
  first: TlcRow
  inbound: TlcRow | null
  outbound: TlcRow | null
  upstreamChannel: RouteChannel | null
  downstreamChannel: RouteChannel | null
  verdict: PaymentVerdict
  severity: TlcSeverity
  expiryDeltaMs: number | null
  nextHopRefund?: { node: string; channelId: string; txHash: string }
  refundOrigin?: { node: string; channelId: string; txHash: string }
  settledBalance?: {
    committedAtMs: number; removedAtMs: number; localBalance: string; remoteBalance: string
    localClaim: string; remoteClaim: string; localClaimTxHash: string
  }
}

export type RouteChannel = {
  channelId: string
  source: 'tlc' | 'forwarding'
  channel: MonitoredChannel | null
  check: OnchainCheck | null
}

export type PaymentGroup = {
  key: string
  hash: string
  rows: TlcRow[]
  routes: PaymentRoute[]
  severity: TlcSeverity
  hasForwarding: boolean
  paidAtRisk: boolean
}

export const paymentFilters = ['all', 'risk', 'attention', 'forwarding', 'open', 'onchain', 'offchain'] as const
export type PaymentFilter = typeof paymentFilters[number]

export function matchesPaymentFilter(group: PaymentGroup, filter: PaymentFilter): boolean {
  switch (filter) {
    case 'risk': return group.paidAtRisk
    case 'attention': return isAttention(group.severity)
    case 'forwarding': return group.hasForwarding
    case 'open': return group.rows.some(r => !r.assessment.resolved)
    case 'onchain': return group.rows.some(r => isOnchainTlcPhase(r.assessment.phase))
    case 'offchain': return group.rows.some(r => !isOnchainTlcPhase(r.assessment.phase))
    default: return true
  }
}

function hasLink(row: TlcRow): boolean {
  return row.tlc.forwardingChannelId != null || row.tlc.forwardingTlcId != null
}

export function settlementOutcome(row: TlcRow) {
  const inbound = row.tlc.direction === 'inbound'
  if (row.assessment.reasons.includes('settledPreimage')) return inbound ? 'received' : 'paid'
  if (row.assessment.reasons.includes('settledTimeout')) return inbound ? 'returnedToUpstream' : 'refundedToUs'
  return row.assessment.locked ? 'locked' : 'unknown'
}

export function isCooperativeSpend(report: CommitmentSettlementReport | null | undefined) {
  return report?.status === 'cooperative' && report.commitmentTxStatus === 'committed' &&
    validHash(report.commitmentTxHash ?? '') && !report.truncated && !report.remaining && !report.liveCell && !report.steps.length
}

function confirmedCooperativeClose(row: TlcRow, scannedAt: number) {
  const { check, tlc } = row
  return removedOnClosedChannel(row) && tlc.expiryMs != null && (toBigInt(tlc.amount) ?? 0n) > 0n &&
    check?.status === 'done' && check.checkedAt >= scannedAt && !check.error && isCooperativeSpend(check.report)
}

function paymentVerdict(first: TlcRow, incoming: TlcRow | null, outgoing: TlcRow | null, scannedAt: number): PaymentVerdict {
  const upstream = incoming && settlementOutcome(incoming)
  const downstream = outgoing && settlementOutcome(outgoing)
  const received = upstream === 'received'
  const returned = upstream === 'returnedToUpstream'
  const paid = downstream === 'paid'
  const refunded = downstream === 'refundedToUs'
  if (!incoming || !outgoing) {
    if (first.tlc.direction === 'unknown') return 'unknown'
    if (!hasLink(first)) return incoming ? 'inboundOnly' : 'outboundOnly'
    if (paid && validHash(first.tlc.paymentHash)) return 'paidUnverified'
    return 'unmatched'
  }
  if (paid) return returned ? 'mismatch' : received ? 'bothClaimed' : 'paidUnverified'
  if (refunded) return returned ? 'bothRefunded' : 'outboundRefund'
  if (returned) return 'upstreamRefund'
  if (received) return 'received'
  if (confirmedCooperativeClose(incoming, scannedAt) && confirmedCooperativeClose(outgoing, scannedAt) &&
      checkKeyOf(incoming.channel) !== checkKeyOf(outgoing.channel)) return 'cooperativeClosed'
  if (!incoming.assessment.resolved && outgoing.tlc.progress !== 'active' && !outgoing.assessment.locked) return 'outboundRemoved'
  if (incoming.assessment.resolved || outgoing.assessment.resolved ||
    incoming.check?.status === 'error' || outgoing.check?.status === 'error') return 'unverified'
  return 'pending'
}

function makeRoute(first: TlcRow, paired: TlcRow | null, linked: RouteChannel | null, scannedAt: number): PaymentRoute {
  const inbound = first.tlc.direction === 'inbound' ? first : null
  const outbound = first.tlc.direction === 'outbound' ? first : paired
  const verdict = paymentVerdict(first, inbound, outbound, scannedAt)
  let severity = maxSeverity(first.assessment.severity, paired?.assessment.severity ?? 'ok')
  if (verdict === 'unmatched' || verdict === 'unverified' || verdict === 'unknown' || verdict === 'outboundRemoved' ||
    (verdict !== 'cooperativeClosed' && [first, paired].some(row => row && row.assessment.resolved && !row.assessment.settledTxHash))) {
    severity = maxSeverity(severity, 'info')
  }
  if (verdict === 'mismatch') severity = 'danger'
  if (verdict === 'paidUnverified' || verdict === 'upstreamRefund') severity = maxSeverity(severity, 'warning')
  const timeLeft = inbound?.assessment.timeLeftMs
  if (verdict === 'paidUnverified' && !inbound?.assessment.resolved && timeLeft != null && timeLeft <= 0) severity = 'danger'
  const expiryDeltaMs = inbound?.tlc.expiryMs != null && outbound?.tlc.expiryMs != null
    ? inbound.tlc.expiryMs - outbound.tlc.expiryMs : null
  const observed = (row: TlcRow): RouteChannel => ({
    source: 'tlc', channelId: row.channel.channelId, channel: row.channel, check: row.check,
  })
  const upstreamChannel = inbound ? observed(inbound) : outbound ? linked : null
  const downstreamChannel = outbound ? observed(outbound) : inbound ? linked : null
  return { first, inbound, outbound, upstreamChannel, downstreamChannel, verdict, severity, expiryDeltaMs }
}

function routeRank(route: PaymentRoute): number {
  if (route.verdict === 'mismatch') return 7
  if (route.verdict === 'paidUnverified') return 3 + SEVERITY_RANK[route.severity]
  return SEVERITY_RANK[route.severity]
}

function compareRoutes(a: PaymentRoute, b: PaymentRoute): number {
  const urgent = (route: PaymentRoute) => route.outbound && compareTlcRows(route.outbound, route.first) < 0 ? route.outbound : route.first
  return routeRank(b) - routeRank(a) ||
    Number(!!a.refundOrigin) - Number(!!b.refundOrigin) ||
    Number(!!b.nextHopRefund) - Number(!!a.nextHopRefund) ||
    compareTlcRows(urgent(a), urgent(b))
}

export function freshTrace(check: OnchainCheck | null, scannedAt: number) {
  return check?.status === 'done' && !check.error && check.checkedAt >= scannedAt && check.report &&
    !check.report.truncated && check.report.steps.every(s => s.parsed && !s.revocation)
}

function peerPubkey(channel: MonitoredChannel) {
  return channel.peerField === 'pubkey' ? channel.peer?.toLowerCase().replace(/^0x/, '') : null
}

function mutualPeers(a: MonitoredChannel, b: MonitoredChannel, nodes: Map<string, string>) {
  const owner = nodes.get(a.nodeId)
  const other = nodes.get(b.nodeId)
  return !!owner && !!other && owner !== other && peerPubkey(a) === other && peerPubkey(b) === owner
}

function removedOnLiveChannel(row: TlcRow, scannedAt: number) {
  const report = row.check?.report
  return row.tlc.progress === 'removed' && row.channel.phase === 'offchain' && row.assessment.resolved &&
    freshTrace(row.check, scannedAt) && report?.status === 'fundingLive' && !report.steps.length && !report.remaining
}

function consistentForward(inbound: TlcRow, outbound: TlcRow) {
  const incoming = toBigInt(inbound.tlc.amount)
  const outgoing = toBigInt(outbound.tlc.amount)
  return incoming != null && outgoing != null && incoming >= outgoing && outgoing > 0n &&
    inbound.tlc.expiryMs != null && outbound.tlc.expiryMs != null && inbound.tlc.expiryMs > outbound.tlc.expiryMs &&
    inbound.channel.isUdt === outbound.channel.isUdt && checkKeyOf(inbound.channel) !== checkKeyOf(outbound.channel)
}

function confirmedTimeout(row: TlcRow) {
  const report = row.check?.report
  return !!row.assessment.settledTxHash && row.assessment.reasons.includes('settledTimeout') &&
    report?.commitmentTxStatus === 'committed' && (report.status === 'settling' || report.status === 'settled')
}

export function otherTransfersCoverBalance(channel: MonitoredChannel, direction: TlcDirection, paymentHash: string) {
  return activeTlcsMatchBalance(channel, direction, paymentHash)
}

function activeTlcsMatchBalance(channel: MonitoredChannel, direction: TlcDirection, excludedHash?: string) {
  const locked = direction === 'outbound' ? channel.offeredTlcBalance : channel.receivedTlcBalance
  if (locked == null || !/^(0x[\da-f]+|\d+)$/i.test(locked)) return false
  const ids = new Set<string>()
  let sum = 0n
  for (const other of channel.tlcs) {
    if (other.progress === 'removed') continue
    if (other.direction === 'unknown') return false
    if (other.direction !== direction) continue
    const id = canonicalTlcId(other.id)
    if (other.progress !== 'active' || !validTlcData(other) || id == null || ids.has(id) ||
        other.paymentHash.toLowerCase() === excludedHash?.toLowerCase()) return false
    ids.add(id)
    sum += BigInt(other.amount)
  }
  return BigInt(locked) === sum
}

function mirrorRoute(group: PaymentGroup, outbound: TlcRow, nodes: Map<string, string>) {
  const shared = checkKeyOf(outbound.channel)
  const id = canonicalTlcId(outbound.tlc.id)
  if (!shared || id == null) return null
  const mirrors = group.routes.filter(({ inbound: other }) => other &&
    other.channel.nodeId !== outbound.channel.nodeId && checkKeyOf(other.channel) === shared &&
    other.channel.channelId.toLowerCase() === outbound.channel.channelId.toLowerCase() &&
    canonicalTlcId(other.tlc.id) === id)
  const other = mirrors[0]?.inbound
  if (mirrors.length !== 1 || !other || !mutualPeers(outbound.channel, other.channel, nodes) ||
      outbound.tlc.expiryMs == null || outbound.tlc.expiryMs !== other.tlc.expiryMs ||
      toBigInt(outbound.tlc.amount) == null || toBigInt(outbound.tlc.amount) !== toBigInt(other.tlc.amount) ||
      outbound.channel.isUdt !== other.channel.isUdt) return null
  return mirrors[0]
}

function hasMonitoredPeer(channel: MonitoredChannel, scan: TlcMonitorScan) {
  const peer = peerPubkey(channel)
  return !!channel.peerName || (!!peer && scan.nodes.some(n =>
    n.chainHash?.toLowerCase() === channel.chainHash?.toLowerCase() && n.pubkey?.toLowerCase().replace(/^0x/, '') === peer))
}

function otherChannelViews(channel: MonitoredChannel, funding: string, scan: TlcMonitorScan) {
  return scan.channels.filter(c => c !== channel && (checkKeyOf(c) === funding ||
    (c.chainHash === channel.chainHash && c.channelId.toLowerCase() === channel.channelId.toLowerCase())))
}

function removedDownstreamPath(
  root: PaymentRoute, group: PaymentGroup, nodes: Map<string, string>, scan: TlcMonitorScan,
  byChannel: ReturnType<typeof indexChannels>,
) {
  const start = root.inbound
  if (!start || !confirmedTimeout(start) || !isForceClosePhase(start.channel.phase) ||
      group.rows.some(row => row.channel.chainHash === start.channel.chainHash && settlementOutcome(row) === 'paid')) return null
  const path: { route: PaymentRoute; inbound: TlcRow }[] = []
  const seen = new Set([checkKeyOf(start.channel)])
  const released = (row: TlcRow) => removedOnLiveChannel(row, scan.scannedAt) &&
    otherTransfersCoverBalance(row.channel, row.tlc.direction, group.hash)
  let route = root
  while (route.inbound && route.outbound) {
    const { inbound, outbound } = route
    const channel = outbound.channel
    const funding = checkKeyOf(channel)
    if (!funding || seen.has(funding) || !nodes.has(channel.nodeId) || !consistentForward(inbound, outbound) ||
        ![inbound, outbound].every(row => validTlcData(row.tlc) &&
          byChannel.get(channelKey(row.channel, row.channel.channelId)) === row.channel) || !released(outbound)) return null
    seen.add(funding)
    path.push({ route, inbound })
    const peers = otherChannelViews(channel, funding, scan)
    if (!peers.length) return hasMonitoredPeer(channel, scan) ? null : path
    const next = mirrorRoute(group, outbound, nodes)
    if (peers.length !== 1 || !next?.inbound || !released(next.inbound) ||
        toBigInt(channel.offeredTlcBalance) !== toBigInt(next.inbound.channel.receivedTlcBalance)) return null
    if (next.verdict === 'tlcLookupEmpty') {
      const end = next.downstreamChannel?.channel
      const key = end && checkKeyOf(end)
      if (!end || !key || seen.has(key) || end.phase !== 'offchain' || !validTlcData(next.inbound.tlc) ||
          hasMonitoredPeer(end, scan) || otherChannelViews(end, key, scan).length ||
          !otherTransfersCoverBalance(end, 'outbound', group.hash)) return null
      path.push({ route: next, inbound: next.inbound })
      return path
    }
    if (next.verdict !== 'unverified') return null
    route = next
  }
  return null
}

function balanceClaims(row: TlcRow, scannedAt: number) {
  const report = row.check?.report
  const own = ourWitnessBalanceKind(row.channel.initiator)
  if (!own || !freshTrace(row.check, scannedAt) || report?.status !== 'settled' || report.liveCell ||
      report.remaining || report.commitmentTxStatus !== 'committed' || !validHash(report.commitmentTxHash ?? '') ||
      !report.commitmentTimestamp || !Number.isSafeInteger(report.commitmentTimestamp) || !report.steps.length) return null
  const first = report.steps[0]
  let local = toBigInt(first.localAmount)
  let remote = toBigInt(first.remoteAmount)
  if (local == null || remote == null || local <= 0n || remote <= 0n) return null
  const localClaim = own === 'localBalance' ? local : remote
  const remoteClaim = own === 'localBalance' ? remote : local
  let localClaimTxHash = ''
  let lastTimestamp = report.commitmentTimestamp
  for (const step of report.steps) {
    if (!step.timestamp || !Number.isSafeInteger(step.timestamp) || step.timestamp < lastTimestamp ||
        step.htlcs.length || !step.unlocks.length || !validHash(step.txHash) ||
        toBigInt(step.localAmount) !== local || toBigInt(step.remoteAmount) !== remote) return null
    lastTimestamp = step.timestamp
    for (const unlock of step.unlocks) {
      if (unlock.htlc) return null
      if (unlock.kind === 'localBalance' && local > 0n && toBigInt(unlock.amount) === local) local = 0n
      else if (unlock.kind === 'remoteBalance' && remote > 0n && toBigInt(unlock.amount) === remote) remote = 0n
      else return null
      if (unlock.kind === own) localClaimTxHash = step.txHash
    }
  }
  if (local || remote || !localClaimTxHash) return null
  return { localClaim, remoteClaim, localClaimTxHash, closedAt: report.commitmentTimestamp }
}

function settledRefundBalance(
  inbound: TlcRow, outbound: TlcRow, group: PaymentGroup, scan: TlcMonitorScan, history: BalanceSample[],
  checks: Record<string, OnchainCheck>,
): PaymentRoute['settledBalance'] {
  const { channel, tlc } = outbound
  if (channel.phase !== 'settled' || channel.isUdt || tlc.code !== 'RemoveAckConfirmed' || tlc.progress !== 'removed' ||
      !isForceClosePhase(inbound.channel.phase) || !validHash(inbound.check?.report?.commitmentTxHash ?? '') ||
      !zeroTlcBalances(channel) || !confirmedTimeout(inbound) || !validHash(inbound.assessment.settledTxHash ?? '') ||
      !consistentForward(inbound, outbound) || !validTlcData(tlc) || !validTlcData(inbound.tlc) ||
      !inbound.assessment.resolved || !outbound.assessment.resolved || isAttention(inbound.assessment.severity) ||
      isAttention(outbound.assessment.severity) || settlementOutcome(outbound) !== 'unknown' ||
      group.rows.some(row => row !== inbound && row !== outbound && row.channel.chainHash === channel.chainHash) ||
      scan.nodes.some(n => !n.ok || n.incompleteChannels || n.peerError) ||
      scan.nodes.filter(n => n.nodeName === channel.nodeName).length !== 1) return
  const key = outboundBalanceKey(outbound)
  const funding = checkKeyOf(channel)
  if (!key || !funding || !channel.chainHash) return
  const chainPrefix = channel.chainHash.toLowerCase() + '|'
  const matches = (h: CommitmentHtlc) => group.hash.startsWith(h.paymentHash.toLowerCase())
  for (const [id, check] of Object.entries(checks)) {
    if (!id.startsWith(chainPrefix)) continue
    if (check.report?.remaining?.htlcs.some(matches) || check.report?.steps.some(step =>
      step.unlocks.some(u => u.kind === 'htlcPreimage' && u.htlc && matches(u.htlc)))) return
  }
  const before = history.find(s => s.key === key && s.status === 'Committed')
  const after = history.find(s => s.key === key && s.status === 'RemoveAckConfirmed')
  const claims = balanceClaims(outbound, scan.scannedAt)
  if (!before || !after || !claims || before.scannedAtMs >= after.scannedAtMs ||
      after.scannedAtMs >= claims.closedAt || claims.closedAt > scan.scannedAt ||
      BigInt(before.offered) !== BigInt(tlc.amount) || BigInt(before.received) !== 0n ||
      BigInt(after.offered) !== 0n || BigInt(after.received) !== 0n) return
  const local = BigInt(before.local)
  const remote = BigInt(before.remote)
  if (BigInt(after.local) !== local || BigInt(after.remote) !== remote ||
      toBigInt(channel.localBalance) !== local || toBigInt(channel.remoteBalance) !== remote) return
  const peers = otherChannelViews(channel, funding, scan)
  if (peers.length > 1 || peers.some(peer => peer.phase !== 'settled' ||
      checkKeyOf(peer) !== funding || peer.channelId !== channel.channelId || peer.isUdt ||
      !peer.initiator || peer.initiator === channel.initiator ||
      toBigInt(peer.localBalance) !== remote || toBigInt(peer.remoteBalance) !== local)) return
  const reserve = claims.localClaim - local
  if (reserve <= 0n || reserve % 100_000_000n !== 0n || reserve !== claims.remoteClaim - remote) return
  return {
    committedAtMs: before.scannedAtMs, removedAtMs: after.scannedAtMs,
    localBalance: String(local), remoteBalance: String(remote), localClaim: String(claims.localClaim),
    remoteClaim: String(claims.remoteClaim), localClaimTxHash: claims.localClaimTxHash,
  }
}

function correlateRefunds(
  group: PaymentGroup, nodes: Map<string, string>, scan: TlcMonitorScan, byChannel: ReturnType<typeof indexChannels>,
  history: BalanceSample[], checks: Record<string, OnchainCheck>,
) {
  const { scannedAt } = scan
  for (const route of group.routes) {
    const { inbound, outbound } = route
    if (route.verdict !== 'upstreamRefund' || !inbound || !outbound || !freshTrace(inbound.check, scannedAt)) continue
    if (history.length && [inbound, outbound].every(row =>
        byChannel.get(channelKey(row.channel, row.channel.channelId)) === row.channel)) {
      const balance = settledRefundBalance(inbound, outbound, group, scan, history, checks)
      if (balance) {
        route.settledBalance = balance
        route.verdict = 'upstreamRefundSettled'
        route.severity = 'info'
        inbound.assessment.forwarding = { outcome: route.verdict }
        continue
      }
    }
    if (!removedOnLiveChannel(outbound, scannedAt)) continue
    const removed = removedDownstreamPath(route, group, nodes, scan, byChannel)
    if (removed && inbound.assessment.settledTxHash) {
      const origin = { node: inbound.channel.nodeName, channelId: inbound.channel.channelId, txHash: inbound.assessment.settledTxHash }
      for (const { route: hop, inbound: leg } of removed) {
        if (hop !== route) hop.refundOrigin = origin
        if (hop.verdict === 'tlcLookupEmpty') continue
        hop.verdict = hop === route ? 'upstreamRefundRemoved' : 'downstreamRemoved'
        hop.severity = 'info'
        leg.assessment.forwarding = { outcome: hop.verdict }
      }
      continue
    }
    const mirror = mirrorRoute(group, outbound, nodes)
    if (!mirror) continue
    const { inbound: other, outbound: end } = mirror
    if (!other || !end || !removedOnLiveChannel(other, scannedAt) || !freshTrace(end.check, scannedAt) ||
        settlementOutcome(end) !== 'refundedToUs' ||
        !end.assessment.settledTxHash || checkKeyOf(end.channel) === checkKeyOf(inbound.channel)) continue
    route.nextHopRefund = {
      node: end.channel.nodeName, channelId: end.channel.channelId, txHash: end.assessment.settledTxHash,
    }
    if (confirmedTimeout(inbound) && confirmedTimeout(end) &&
        consistentForward(inbound, outbound) && consistentForward(other, end) &&
        otherTransfersCoverBalance(outbound.channel, 'outbound', group.hash) &&
        otherTransfersCoverBalance(other.channel, 'inbound', group.hash) &&
        toBigInt(outbound.channel.offeredTlcBalance) === toBigInt(other.channel.receivedTlcBalance)) {
      route.verdict = 'endsRefunded'
      route.severity = maxSeverity(inbound.assessment.severity, outbound.assessment.severity)
      mirror.severity = maxSeverity(other.assessment.severity, end.assessment.severity)
      inbound.assessment.forwarding = { outcome: 'endsRefunded' }
      continue
    }
    route.verdict = 'nextHopRefund'
    route.severity = maxSeverity('info', maxSeverity(inbound.assessment.severity, outbound.assessment.severity))
  }
}

function confirmClearedForward(upstream: PaymentRoute, downstream: PaymentRoute, scannedAt: number) {
  if (upstream.verdict !== 'unmatched' || downstream.verdict !== 'unmatched') return
  const live = (check: OnchainCheck | null) => freshTrace(check, scannedAt) && check?.report?.status === 'fundingLive'
  if (!live(upstream.first.check) || !live(upstream.downstreamChannel?.check ?? null)) return
  const last = downstream.first
  const txHash = last.assessment.settledTxHash
  const report = last.check?.report
  if (!freshTrace(last.check, scannedAt) || report?.status !== 'settled' || report.liveCell || report.remaining ||
      report.commitmentTxStatus !== 'committed' || settlementOutcome(last) !== 'refundedToUs' || !txHash) return
  upstream.verdict = 'forwardingEnded'
  upstream.nextHopRefund = { node: last.channel.nodeName, channelId: last.channel.channelId, txHash }
  upstream.first.assessment.forwarding = { outcome: 'forwardingEnded', txHash, amount: last.tlc.amount, isUdt: last.channel.isUdt }
  upstream.severity = upstream.first.assessment.severity
  downstream.verdict = 'outboundRefund'
  downstream.severity = last.assessment.severity
}

function traceIncludesPayment(report: CommitmentSettlementReport, hash: string) {
  const matches = (h: CommitmentHtlc) => hash.startsWith(h.paymentHash.toLowerCase())
  return report.remaining?.htlcs.some(matches) || report.steps.some(step =>
    step.htlcs.some(matches) || step.unlocks.some(u => u.htlc && matches(u.htlc)))
}

function allowsEmptyLookup(side: RouteChannel | null, direction: TlcDirection, hash: string, scannedAt: number) {
  const channel = side?.channel
  const check = side?.check
  const report = check?.report
  if (!channel || !report || !freshTrace(check, scannedAt)) return false
  if (traceIncludesPayment(report, hash)) return false
  if (channel.phase === 'offchain') {
    if (report.status !== 'fundingLive') return false
    const balance = direction === 'inbound' ? channel.receivedTlcBalance : channel.offeredTlcBalance
    const locked = toBigInt(balance)
    if (balance == null || locked === 0n) return true
    const otherLocks = channel.tlcs.filter(t => t.direction === direction && t.progress !== 'removed')
    return locked === otherLocks.reduce((sum, t) => sum + (toBigInt(t.amount) ?? 0n), 0n)
  }
  if (channel.phase === 'closed') return isCooperativeSpend(report) && zeroTlcBalances(channel)
  return isForceClosePhase(channel.phase) && report.commitmentTxStatus === 'committed' && report.steps.length > 0 &&
    (report.status === 'settled' || report.status === 'settling')
}

function buildPaymentGroups(
  rows: TlcRow[],
  pairs: Map<MonitoredTlc, Leg | null>,
  scan: TlcMonitorScan,
  checks: Record<string, OnchainCheck>,
  history: BalanceSample[],
): PaymentGroup[] {
  const nodes = new Map(scan.nodes.filter(n => n.ok && !n.incompleteChannels)
    .map(n => [n.nodeId, n.pubkey?.toLowerCase().replace(/^0x/, '') ?? '']))
  const byChannel = indexChannels(scan.channels)
  function referencedChannel(row: TlcRow): RouteChannel | null {
    const channelId = row.tlc.forwardingChannelId
    if (!channelId || row.tlc.direction === 'unknown') return null
    const channel = byChannel.get(channelKey(row.channel, channelId)) ?? null
    const key = channel && checkKeyOf(channel)
    return { source: 'forwarding', channelId, channel, check: key ? checks[key] ?? null : null }
  }
  const byTlc = new Map(rows.map((r) => [r.tlc, r]))
  const { cleared, empty } = forwardingCandidates(scan.channels, byChannel)
  const pairedOutbounds = new Set<MonitoredTlc>()
  for (const leg of pairs.values()) if (leg) pairedOutbounds.add(leg.tlc)
  const groups = new Map<string, PaymentGroup>()
  for (const row of rows) {
    const hash = row.tlc.paymentHash.toLowerCase()
    const key = validHash(hash) ? hash : `single:${row.tlc.key}:${groups.size}`
    let group = groups.get(key)
    if (!group) {
      group = { key, hash, rows: [], routes: [], severity: 'ok', hasForwarding: false, paidAtRisk: false }
      groups.set(key, group)
    }
    group.rows.push(row)
    if (hasLink(row)) group.hasForwarding = true
    if (pairedOutbounds.has(row.tlc)) continue
    const leg = pairs.get(row.tlc)
    const route = makeRoute(row, leg ? byTlc.get(leg.tlc) ?? null : null, leg ? null : referencedChannel(row), scan.scannedAt)
    if (route.verdict === 'unmatched' && empty.has(row.tlc) && nodes.has(row.channel.nodeId) &&
        row.assessment.resolved && settlementOutcome(row) === 'unknown' &&
        allowsEmptyLookup(route.upstreamChannel, 'inbound', hash, scan.scannedAt) &&
        allowsEmptyLookup(route.downstreamChannel, 'outbound', hash, scan.scannedAt)) {
      route.verdict = 'tlcLookupEmpty'
      route.severity = row.assessment.severity
      row.assessment.forwarding = { outcome: 'tlcLookupEmpty' }
    }
    group.routes.push(route)
  }
  for (const { start, end } of cleared) {
    if (!mutualPeers(start.middle, end.middle, nodes)) continue
    const group = groups.get(start.tlc.paymentHash.toLowerCase())
    const upstream = group?.routes.find(r => r.first.tlc === start.tlc)
    const downstream = group?.routes.find(r => r.first.tlc === end.tlc)
    if (upstream && downstream) confirmClearedForward(upstream, downstream, scan.scannedAt)
  }
  for (const group of groups.values()) {
    if (validHash(group.hash)) correlateRefunds(group, nodes, scan, byChannel, history, checks)
    for (const route of group.routes) {
      const { first, inbound, outbound } = route
      if (route.verdict === 'unverified' && inbound && outbound && nodes.has(first.channel.nodeId) &&
          consistentForward(inbound, outbound) && [inbound, outbound].every(row =>
            byChannel.get(channelKey(row.channel, row.channel.channelId)) === row.channel &&
            removedOnLiveChannel(row, scan.scannedAt) && zeroTlcBalances(row.channel))) {
        route.verdict = 'offchainCompleted'
        route.severity = maxSeverity(inbound.assessment.severity, outbound.assessment.severity)
        inbound.assessment.forwarding = { outcome: 'offchainCompleted' }
      }
      group.severity = maxSeverity(group.severity, route.severity)
      if (route.verdict === 'mismatch' || route.verdict === 'paidUnverified') group.paidAtRisk = true
    }
    group.routes.sort(compareRoutes)
  }
  return Array.from(groups.values()).sort((a, b) => compareRoutes(a.routes[0], b.routes[0]) || a.key.localeCompare(b.key))
}

export type ForceCloseRow = {
  channel: MonitoredChannel
  check: OnchainCheck | null
  assessment: ForceCloseAssessment
}

export type TlcMonitorCounts = {
  nodesFailed: number
  tlcOpen: number
  tlcOffchain: number
  tlcOnchain: number
  tlcDanger: number
  tlcWarning: number
  forceCloseTotal: number
  forceCloseOpen: number
  forceCloseAttention: number
  unclaimedChannels: number
  unclaimedShannons: bigint
  danger: number
  attention: number
}

export type TlcMonitorData = {
  payments: PaymentGroup[]
  tlcRows: TlcRow[]
  forceCloseRows: ForceCloseRow[]
  counts: TlcMonitorCounts
}

export function checkKeyOf(channel: MonitoredChannel): string | null {
  return channel.chainHash && channel.outpoint ? onchainKeyOf(channel.chainHash, channel.outpoint) : null
}

function compareTlcRows(a: TlcRow, b: TlcRow): number {
  const bySeverity = SEVERITY_RANK[b.assessment.severity] - SEVERITY_RANK[a.assessment.severity]
  if (bySeverity) return bySeverity
  if (a.assessment.resolved !== b.assessment.resolved) return a.assessment.resolved ? 1 : -1
  const byExpiry = (a.tlc.expiryMs ?? Number.MAX_SAFE_INTEGER) - (b.tlc.expiryMs ?? Number.MAX_SAFE_INTEGER)
  if (byExpiry) return byExpiry
  return a.channel.nodeName.localeCompare(b.channel.nodeName)
}

function compareForceCloseRows(a: ForceCloseRow, b: ForceCloseRow): number {
  const bySeverity = SEVERITY_RANK[b.assessment.severity] - SEVERITY_RANK[a.assessment.severity]
  if (bySeverity) return bySeverity
  const byResult =
    FORCE_CLOSE_RESULT_ORDER.indexOf(a.assessment.result) - FORCE_CLOSE_RESULT_ORDER.indexOf(b.assessment.result)
  if (byResult) return byResult
  return (b.check?.report?.lastActivityAt ?? 0) - (a.check?.report?.lastActivityAt ?? 0)
}

function outboundCleared(row: TlcRow, scannedAt: number) {
  const { channel, tlc, check } = row
  const report = check?.report
  if (tlc.direction !== 'outbound' || !validTlcData(tlc) || !report || !freshTrace(check, scannedAt) ||
      report.commitmentTxStatus !== 'committed' || !validHash(report.commitmentTxHash ?? '')) return false
  if (confirmedTimeout(row)) return true
  const kind = ourWitnessBalanceKind(channel.initiator)
  if (!kind || tlc.progress === 'active' || !hasBalanceClaim(report, kind) ||
      traceIncludesPayment(report, tlc.paymentHash.toLowerCase())) return false
  if (report.status === 'settled') return !report.liveCell && !report.remaining
  if (report.status !== 'settling' || !report.liveCell || !report.remaining) return false
  return toBigInt(kind === 'localBalance' ? report.remaining.localAmount : report.remaining.remoteAmount) === 0n
}

function peerFundsOnly(row: TlcRow, related: TlcRow[], onchainExposure: Set<string>, scannedAt: number) {
  const { channel, tlc, assessment } = row
  if (assessment.forwarding && assessment.forwarding.outcome !== 'refunded') return false
  if (onchainExposure.has(channelKey(channel, tlc.paymentHash)) ||
      onchainExposure.has(channelKey(channel, tlc.paymentHash.slice(0, 42)))) return false
  if (!activeTlcsMatchBalance(channel, 'inbound') ||
      !otherTransfersCoverBalance(channel, 'outbound', tlc.paymentHash)) return false
  return related.every(other => other === row || (consistentForward(row, other) && outboundCleared(other, scannedAt)))
}

export function buildTlcMonitorData(
  scan: TlcMonitorScan,
  checks: Record<string, OnchainCheck>,
  now: number,
  windowMs: number,
  history: BalanceSample[] = [],
): TlcMonitorData {
  const pairs = pairForwardingLegs(scan.channels)
  const channels = scan.channels.map(channel => {
    const key = checkKeyOf(channel)
    const check = key ? checks[key] ?? null : null
    const rows = channel.tlcs.map((tlc) => {
      const leg = pairs.get(tlc)
      const forwarding = leg === undefined ? null : checkForwardingLeg(leg, checks)
      const report = check?.status === 'error' ? null : check?.report ?? null
      return { channel, tlc, check, assessment: assessTlc(channel, tlc, report, now, windowMs, forwarding) }
    })
    return { channel, check, rows }
  })
  const tlcRows = channels.flatMap(c => c.rows)
  const paymentKey = (row: TlcRow) => channelKey(row.channel, row.tlc.paymentHash)
  const paid = new Set<string>()
  const byPayment = new Map<string, TlcRow[]>()
  for (const row of tlcRows) {
    const key = paymentKey(row)
    if (settlementOutcome(row) === 'paid') paid.add(key)
    const group = byPayment.get(key)
    if (group) group.push(row)
    else byPayment.set(key, [row])
  }
  const forceCloseRows: ForceCloseRow[] = []
  const onchainExposure = new Set<string>()
  for (const { channel, check, rows } of channels) {
    if (!isForceClosePhase(channel.phase)) continue
    for (const h of check?.report?.remaining?.htlcs ?? []) onchainExposure.add(channelKey(channel, h.paymentHash))
    for (const step of check?.report?.steps ?? []) {
      for (const u of step.unlocks) {
        if (u.htlc && u.kind !== 'htlcTimeout') onchainExposure.add(channelKey(channel, u.htlc.paymentHash))
      }
    }
    const hasPayout = rows.some(row => !row.assessment.resolved && paid.has(paymentKey(row)))
    const assessment = assessForceClose(channel, check, rows.map(r => r.assessment), now,
      { windowMs, scannedAt: scan.scannedAt, hasPayout })
    if (assessment.result === 'possibleTlcWait') {
      for (const row of rows) {
        if (!row.assessment.resolved) row.assessment.reasons = ['possibleTlcWait']
      }
    }
    forceCloseRows.push({ channel, check, assessment })
  }
  const completeNodes = new Set(scan.nodes.filter(n => n.ok && n.chainHash && !n.incompleteChannels && !n.peerError).map(n => n.nodeId))
  for (const row of tlcRows) {
    const { channel, tlc, assessment, check } = row
    if (channel.phase !== 'offchain' || !channel.enabled || channel.peerConnected !== false ||
        tlc.direction !== 'inbound' || tlc.progress !== 'active' || !validTlcData(tlc) || paid.has(paymentKey(row)) ||
        assessment.resolved || isAttention(assessment.severity) || !freshTrace(check, scan.scannedAt) ||
        check?.report?.status !== 'fundingLive') continue
    const distant = distantActiveTlc(tlc, now, windowMs)
    if (!distant && (!completeNodes.has(channel.nodeId) || check.report.remaining || check.report.steps.length ||
        !peerFundsOnly(row, byPayment.get(paymentKey(row))!, onchainExposure, scan.scannedAt))) continue
    assessment.severity = 'info'
    assessment.reasons = [distant ? 'inboundPeerOffline' : 'peerFundedInbound', ...assessment.reasons.filter(r => r !== 'healthy')]
  }
  tlcRows.sort(compareTlcRows)
  forceCloseRows.sort(compareForceCloseRows)

  const payments = buildPaymentGroups(tlcRows, pairs, scan, checks, compactBalances(history, scan.scannedAt))
  const openTlcs = tlcRows.filter((r) => !r.assessment.resolved)
  const tlcOnchain = openTlcs.filter((r) => isOnchainTlcPhase(r.assessment.phase)).length
  const tlcDanger = tlcRows.filter((r) => r.assessment.severity === 'danger').length
  const tlcWarning = tlcRows.filter((r) => r.assessment.severity === 'warning').length
  const forceCloseDanger = forceCloseRows.filter((r) => r.assessment.ownSeverity === 'danger').length
  const forceCloseAttention = forceCloseRows.filter((r) => isAttention(r.assessment.ownSeverity)).length
  const unclaimed = forceCloseRows.filter((r) => r.assessment.result === 'ownBalanceUnclaimed')
  const unclaimedShannons = unclaimed
    .filter((r) => !r.channel.isUdt)
    .reduce((sum, r) => sum + (toBigInt(r.assessment.ourAmount) ?? 0n), 0n)
  const nodesFailed = scan.nodes.filter((n) => !n.ok).length

  return {
    payments,
    tlcRows,
    forceCloseRows,
    counts: {
      nodesFailed,
      tlcOpen: openTlcs.length,
      tlcOffchain: openTlcs.length - tlcOnchain,
      tlcOnchain,
      tlcDanger,
      tlcWarning,
      forceCloseTotal: forceCloseRows.length,
      forceCloseOpen: forceCloseRows.filter((r) => r.assessment.severity !== 'ok').length,
      forceCloseAttention,
      unclaimedChannels: unclaimed.length,
      unclaimedShannons,
      danger: payments.filter((p) => p.severity === 'danger').length + forceCloseDanger,
      attention: payments.filter((p) => isAttention(p.severity)).length + forceCloseAttention + nodesFailed,
    },
  }
}

export function formatDurationShort(ms: number): string {
  const minutes = Math.floor(Math.abs(ms) / 60000)
  if (minutes < 1) return '<1m'
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return hours ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return mins ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
}
