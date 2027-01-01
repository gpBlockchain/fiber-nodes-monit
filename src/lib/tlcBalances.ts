import type { FundingOutPoint, MonitoredChannel, PaymentGroup, TlcRow } from './tlcMonitor'

type Balances = Pick<MonitoredChannel, 'localBalance' | 'remoteBalance' | 'offeredTlcBalance' | 'receivedTlcBalance'>

export type BalanceSample = {
  key: string
  scannedAtMs: number
  status: 'Committed' | 'RemoveAckConfirmed'
  local: string
  remote: string
  offered: string
  received: string
}

type BalanceReport = {
  status: string
  scannedAtMs: number
  balanceHistory?: BalanceSample[]
  payments?: {
    paymentHash: string | null
    paidAtRisk: boolean
    routes: {
      node: string
      chainHash: string | null
      outbound: {
        channelId: string
        tlcId: string
        amount: string
        asset: string
        direction: string
        expiryMs: number | null
        forwardingChannelId: string | null
        forwardingTlcId: string | null
        offchain: { status: string | null }
        onchain: { outcome: string }
      } | null
      downstreamChannel: {
        channelId: string
        phase?: string
        localBalance?: string | null
        remoteBalance?: string | null
        offeredTlcBalance?: string | null
        receivedTlcBalance?: string | null
        onchain?: {
          status: string
          channelStatus: string | null
          checkedAtMs: number | null
          fundingOutpoint: FundingOutPoint | null
          error: string | null
        }
      } | null
    }[]
  }[]
}

const retention = 30 * 86_400_000
const uint = (value: unknown): value is string => typeof value === 'string' && /^(?:0x[\da-f]+|\d+)$/i.test(value)
const hash = (value: unknown): value is string => typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value)

type Identity = {
  node: string
  chainHash: string | null
  point: FundingOutPoint | null
  channelId: string
  paymentHash: string | null
  id: string
  amount: string
  expiryMs: number | null
  forwardingChannelId: string | null
  forwardingTlcId: string | null
}

function identity({ node, chainHash, point, channelId, paymentHash, id, amount, expiryMs, forwardingChannelId, forwardingTlcId }: Identity) {
  if (!node || !point || !Number.isSafeInteger(point.index) || point.index < 0 || !hash(point.txHash) ||
      !hash(chainHash) || !hash(channelId) || !hash(paymentHash) || !hash(forwardingChannelId) ||
      !uint(id) || !uint(forwardingTlcId) || !uint(amount) || BigInt(amount) <= 0n || !Number.isSafeInteger(expiryMs)) return null
  return JSON.stringify([node, chainHash.toLowerCase(), point.txHash.toLowerCase(), point.index,
    channelId.toLowerCase(), paymentHash.toLowerCase(), String(BigInt(id)), String(BigInt(amount)), expiryMs,
    forwardingChannelId.toLowerCase(), String(BigInt(forwardingTlcId))])
}

export function outboundBalanceKey({ channel, tlc }: TlcRow) {
  if (channel.isUdt || tlc.direction !== 'outbound') return null
  return identity({ ...tlc, node: channel.nodeName, chainHash: channel.chainHash, point: channel.outpoint, channelId: channel.channelId })
}

function sample(key: string | null, scannedAtMs: number, status: string | null, balances: Partial<Balances>): BalanceSample[] {
  const { localBalance: local, remoteBalance: remote, offeredTlcBalance: offered, receivedTlcBalance: received } = balances
  if (!key || (status !== 'Committed' && status !== 'RemoveAckConfirmed') ||
      !uint(local) || !uint(remote) || !uint(offered) || !uint(received)) return []
  return [{ key, scannedAtMs, status, local, remote, offered, received }]
}

function validSample(s: BalanceSample) {
  return s && typeof s.key === 'string' && Number.isSafeInteger(s.scannedAtMs) &&
    uint(s.local) && uint(s.remote) && uint(s.offered) && uint(s.received) &&
    (s.status === 'Committed' || s.status === 'RemoveAckConfirmed')
}

export function compactBalances(samples: BalanceSample[], now: number): BalanceSample[] {
  const indexed = new Map<string, BalanceSample>()
  const conflicts = new Set<string>()
  for (const s of samples) {
    if (!validSample(s) || s.scannedAtMs <= now - retention || s.scannedAtMs > now) continue
    const id = s.key + s.status
    const old = indexed.get(id)
    if (old?.scannedAtMs === s.scannedAtMs && (old.local !== s.local || old.remote !== s.remote ||
        old.offered !== s.offered || old.received !== s.received)) conflicts.add(s.key)
    if (!old || (s.status === 'Committed' ? s.scannedAtMs > old.scannedAtMs : s.scannedAtMs < old.scannedAtMs)) indexed.set(id, s)
  }
  return [...indexed.values()].filter(s => !conflicts.has(s.key))
}

export function parseBalanceCache(raw: string, now: number) {
  const file = JSON.parse(raw)
  const parsed: unknown = file?.schemaVersion === 1 && file.command === 'history' ? file.balanceHistory : file
  if (!Array.isArray(parsed) || !parsed.every(validSample)) throw new Error('Invalid balance samples')
  return compactBalances(parsed, now)
}

export function balanceHistoryFromReports(reports: BalanceReport[]): BalanceSample[] {
  const samples: BalanceSample[] = []
  let now = 0
  for (const report of reports) {
    if (!Number.isSafeInteger(report.scannedAtMs)) continue
    now = Math.max(now, report.scannedAtMs)
    if (report.status !== 'complete') continue
    if (Array.isArray(report.balanceHistory)) samples.push(...report.balanceHistory)
    for (const payment of report.payments ?? []) {
      if (payment.paidAtRisk !== false) continue
      for (const route of payment.routes) {
        const { outbound: leg, downstreamChannel: channel } = route
        const chain = channel?.onchain
        if (!leg || leg.direction !== 'outbound' || leg.asset !== 'CKB' || leg.onchain.outcome !== 'unknown' ||
            !channel || channel.channelId !== leg.channelId || channel.phase !== 'offchain' ||
            chain?.status !== 'done' || chain.error || chain.channelStatus !== 'fundingLive' ||
            !chain.checkedAtMs || chain.checkedAtMs < report.scannedAtMs) continue
        const key = identity({ ...leg, node: route.node, chainHash: route.chainHash, id: leg.tlcId,
          point: chain.fundingOutpoint, paymentHash: payment.paymentHash })
        samples.push(...sample(key, report.scannedAtMs, leg.offchain.status, channel))
      }
    }
  }
  return compactBalances(samples, now)
}

export function observeBalances(payments: PaymentGroup[], scannedAtMs: number) {
  return payments.flatMap(group => group.paidAtRisk ? [] : group.routes.flatMap(({ outbound }) => {
    if (!outbound || outbound.channel.phase !== 'offchain') return []
    const { check, tlc, channel } = outbound
    if (check?.status !== 'done' || check.error || check.checkedAt < scannedAtMs || check.report?.status !== 'fundingLive' ||
        check.report.truncated || check.report.steps.length || check.report.remaining) return []
    return sample(outboundBalanceKey(outbound), scannedAtMs, tlc.code, channel)
  }))
}
