import { detectNetworkByChainHash } from '../src/lib/ckb.ts'
import type { CheckReport, Hop, Payment } from './discordHistory.ts'

export function validHash(value?: string | null): value is string {
  return typeof value === 'string' && /^0x[\da-f]{64}$/i.test(value)
}

export function channelId(value?: string | null) {
  return validHash(value) ? value.slice(0, 10) + '…' + value.slice(-8) : null
}

export function nodeLabel(name: string, index: number) {
  return /^[\p{L}\p{N} _.-]{1,48}$/u.test(name) && !/\d+\.\d+\.\d+\.\d+/.test(name)
    ? name : `节点 #${index + 1}`
}

export function beijing(ms?: number | null) {
  return ms && Number.isSafeInteger(ms) && ms > 0 && ms < 253402271999999
    ? new Date(ms + 8 * 3600_000).toISOString().slice(5, 19).replace('-', '/').replace('T', ' ') : ''
}

export function transaction(chain: string | null, hash: string | null, title: string) {
  if (!validHash(hash)) return ''
  const network = detectNetworkByChainHash(chain ?? '')
  return network === 'custom' ? title + ' ' + channelId(hash)
    : `[${title}](<https://${network === 'testnet' ? 'pudge.' : ''}explorer.nervos.org/transaction/${hash}>)`
}

const codes = new Set(['LocalAnnounced', 'RemoteAnnounced', 'AnnounceWaitPrevAck', 'AnnounceWaitAck',
  'Committed', 'LocalRemoved', 'RemoteRemoved', 'RemoveWaitPrevAck', 'RemoveWaitAck', 'RemoveAckConfirmed'])
const states = new Set(['ChannelReady', 'Closed', 'ShuttingDown', 'Stale'])
const outcomes: Record<string, string> = {
  returnedToUpstream: '超时退回上游', refundedToUs: '超时退回本方', received: '本方已凭原像领取',
  paid: '下游已凭原像领取', locked: 'HTLC 仍锁定', unknown: '',
}
const channelStates = {
  fundingLive: 'Funding 存活', cooperative: '协商关闭', settled: '已结算', settling: '结算中',
  revoked: '已撤销', fundingUnknown: 'Funding 未知', untraceable: '无法追踪',
}

function numberId(id?: string | null) {
  return id && /^(0x[0-9a-f]{1,16}|\d{1,20})$/i.test(id) ? String(BigInt(id)) : ''
}

function side(route: Hop, inbound: boolean) {
  const channel = inbound ? route.upstreamChannel : route.downstreamChannel
  const leg = inbound ? route.inbound : route.outbound
  const ref = inbound ? route.outbound : route.inbound
  const id = numberId(leg?.tlcId ?? ref?.forwardingTlcId)
  const old = !leg && channel?.lookupEmpty && route.previous && numberId(route.previous.tlcId) === id &&
    route.previous.direction === (inbound ? 'inbound' : 'outbound')
    ? route.previous : undefined
  const status = leg?.offchain.status ?? old?.status
  const display = leg?.displayAmount ?? old?.displayAmount ?? ''
  const amount = /^\d{1,40}(\.\d{1,8})? (CKB|UDT)$/.test(display) ? display : ''
  const state = channel?.stateName ?? leg?.offchain.channelState
  const outcome = leg?.onchain.outcome ?? 'unknown'
  const proof = Object.hasOwn(outcomes, outcome) ? outcomes[outcome] : ''
  const check = leg?.onchain ?? channel?.onchain
  const chain = check?.channelStatus
  const chainState = check?.status === 'error' ? '检查失败'
    : chain && Object.hasOwn(channelStates, chain) ? channelStates[chain] : '未核实'
  const gap = !leg && (channel?.lookupEmpty ? '查询为空' : channel?.found ? '未唯一匹配' : '未查到通道')
  return {
    id, channel, leg, old, amount, code: status && codes.has(status) ? status : '状态未知',
    expiryMs: leg?.expiryMs ?? old?.expiryMs, expiry: beijing(leg?.expiryMs ?? old?.expiryMs),
    state: state && states.has(state) ? state : '状态未知',
    gap, proof, chainState, outcome, chain: route.chainHash,
  }
}

type Side = ReturnType<typeof side>
type Edge = { from: string; to: string; views: Side[] }

function connects(left: Hop, right: Hop) {
  const a = side(left, false)
  const b = side(right, true)
  const x = a.channel?.onchain?.fundingOutpoint
  const y = b.channel?.onchain?.fundingOutpoint
  return left.node !== right.node && !!left.chainHash && left.chainHash === right.chainHash &&
    a.channel?.peerName === right.node && b.channel?.peerName === left.node &&
    validHash(a.channel?.channelId) && a.channel.channelId === b.channel?.channelId &&
    x && y && validHash(x.txHash) && x.txHash === y.txHash && x.index === y.index &&
    !!a.id && a.id === b.id && (!a.amount || !b.amount || a.amount === b.amount) &&
    (!a.expiryMs || !b.expiryMs || a.expiryMs === b.expiryMs)
}

function paths(routes: Hop[]) {
  const next = new Map<Hop, Hop>()
  for (const r of routes) {
    const matches = routes.filter(other => connects(r, other))
    if (matches.length === 1 && routes.filter(other => connects(other, matches[0])).length === 1) next.set(r, matches[0])
  }
  const seen = new Set<Hop>()
  const incoming = new Set(next.values())
  const result: Hop[][] = []
  for (const first of routes.filter(r => !incoming.has(r))) {
    const path: Hop[] = []
    for (let hop: Hop | undefined = first; hop && !seen.has(hop); hop = next.get(hop)) {
      seen.add(hop)
      path.push(hop)
    }
    result.push(path)
  }
  return [...result, ...routes.filter(r => !seen.has(r)).map(r => [r])]
}

function centered(value: string, width: number) {
  if (value.length > width) value = '见明细'
  const length = value.replace(/\p{Script=Han}/gu, '  ').length
  const left = Math.max(0, Math.floor((width - length) / 2))
  return ' '.repeat(left) + value + ' '.repeat(Math.max(0, width - length - left))
}

function diagram(edges: Edge[]) {
  const width = 17
  const columns = edges.map(({ views, from }) => {
    const s = representative(views)
    const date = s.expiry.split(' ')
    const label = s.outcome === 'refundedToUs' ? '退回 ' + from : s.outcome === 'returnedToUpstream' ? '退回上游' : s.proof
    const amount = s.amount.replace(' CKB', '')
    return ['↑', 'TLC #' + (s.id || '?'), amount.length <= width ? amount || '金额未知' : '见明细',
      date[0] || '到期未知', date[1] || '', s.state, s.gap || (s.code === 'RemoveAckConfirmed' ? '已确认移除' : s.code),
      label || (views.every(v => v.channel?.noMatchingLock) ? '无对应锁定' : s.chainState)]
  })
  const first = edges[0].from
  const head = first + edges.map(({to}) => ' ' + '─'.repeat(width - 3 - (to === '下游' ? 3 : to.length)) + '→ ' + to).join('')
  const fence = '```'
  return [fence, head, ...columns[0].map((_, i) => ' '.repeat(first === '上游' ? 2 : 1) +
    columns.map(col => centered(col[i], width)).join('').trimEnd()), fence].join('\n')
}

function representative(views: Side[]) {
  return views.find(v => v.leg) ?? views.find(v => v.old) ?? views[0]
}

function detail(edge: Edge) {
  const { from, to, views } = edge
  const s = representative(views)
  const id = channelId(s.channel?.channelId ?? s.leg?.channelId)
  const states = [...new Set(views.map(v => v.state))].join(' / ')
  const title = [`**${from} → ${to}**`, id, s.id && '#' + s.id, states, s.amount, '到期 ' + (s.expiry || '未知') + (s.old ? '（历史）' : '')]
  const statuses = views.map((v, i) => {
    const prefix = views.length > 1 ? (i ? to + ' 入站 ' : from + ' 出站 ') :
      v.leg?.direction === 'unknown' ? '' : from === '上游' ? '入站 ' : '出站 '
    return prefix + (v.gap ? v.gap + (v.old ? '（历史 ' + v.code + '）' : '') : v.code)
  })
  const tx = s.leg?.onchain.settlementTxHash
  const chain = [s.proof || s.chainState, beijing(s.leg?.onchain.settledAtMs),
    tx && transaction(s.chain, tx, '交易')].filter(Boolean).join(' ')
  return [title.filter(Boolean).join(' · '), '链下 ' + statuses.join(' / ') +
    (views.every(v => v.channel?.noMatchingLock) ? ' · 本笔未见锁定' : ''), '链上 ' + chain].join('\n')
}

function conclusion(edges: Edge[]) {
  const start = edges[0].views[0]
  const end = edges.at(-1)!.views[0]
  const refunded = start.outcome === 'returnedToUpstream' && end.outcome === 'refundedToUs'
  const times = edges.map(e => representative(e.views).expiryMs)
  const gaps = times.slice(1).map((ms, i) => ms && times[i] ? (times[i]! - ms) / 60000 : null)
  const gap = gaps.length && gaps.every(m => m != null)
    ? '到期间隔 ' + gaps.map(m => m! % 60 ? Math.round(m!) + 'm' : m! / 60 + 'h').join(' / ') : ''
  const middle = edges.slice(1, -1).flatMap(e => e.views)
  const result = refunded && middle.length && middle.every(v => v.gap)
    ? '首尾已超时退款，中间 TLC ' + (middle.every(v => v.old?.status === 'RemoveAckConfirmed')
      ? '历史已确认移除' : '未匹配') + '，链下收付未知' : ''
  return [result, gap].filter(Boolean).join(' · ')
}

export function paymentDetails(payment: Payment) {
  const names = [...new Set(payment.routes.map(r => r.node))].sort()
  const num = (r: Hop) => String(names.indexOf(r.node) + 1).padStart(2, '0')
  const blocks = names.map((name, i) => String(i + 1).padStart(2, '0') + ' ' + nodeLabel(name, i))
  const lines: string[] = blocks.length <= 6 ? [blocks.join(' · ') + ' · 北京时间'] : blocks
  for (const path of paths(payment.routes)) {
    const edges: Edge[] = []
    for (const [i, r] of path.entries()) {
      const prev = path[i - 1]
      if (prev) edges.push({ from: num(prev), to: num(r), views: [side(prev, false), side(r, true)] })
      else if (r.inbound || r.upstreamChannel) edges.push({ from: '上游', to: num(r), views: [side(r, true)] })
      if (!path[i + 1] && (r.outbound || r.downstreamChannel)) edges.push({ from: num(r), to: '下游', views: [side(r, false)] })
      if (r.unknown) lines.push(detail({ from: '方向未知', to: num(r), views: [side({ ...r, inbound: r.unknown }, true)] }))
    }
    if (!edges.length) continue
    if (edges.length <= 4) lines.push(diagram(edges))
    lines.push(...edges.map(detail), conclusion(edges))
  }
  return lines.filter(Boolean)
}

export function closeDetails(report: CheckReport, node: string, id?: string) {
  if (!id) return []
  const c = report.forceCloses?.find(c => c.node === node && c.channelId === id)
  if (!c) return []
  const tx = transaction(c.chainHash, c.commitmentTxHash, '关闭交易')
  const state = c.channelPhase === 'forceClosing' ? 'ShuttingDown · 等待关闭交易确认' :
    c.channelPhase === 'settling' ? 'Closed · 等待链上结算' : 'Closed'
  const info = ['Fiber ' + state, c.result === 'cooperativeOnchain' ? '链上协商关闭' : '',
    c.claimableAt ? '预计可领取 ' + beijing(c.claimableAt) : '', tx]
  if (!c.paymentHashes.length) info.push('本轮未见关联 TLC')
  return [info.filter(Boolean).join(' · ')]
}
