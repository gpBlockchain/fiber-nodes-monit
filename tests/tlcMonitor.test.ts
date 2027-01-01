import assert from 'node:assert/strict'
import test from 'node:test'
import type { CommitmentSettlementReport } from '../src/lib/ckb'
import { observeBalances, type BalanceSample } from '../src/lib/tlcBalances'
import { inspectTlcSafety } from '../src/lib/tlcInspection'
import {
  CLAIM_GRACE_MS, WARNING_LEAD_MS, assessForceClose, assessTlc, autoOnchainChannels, buildMonitoredChannel,
  buildTlcMonitorData, checkKeyOf, selectTlcChannels, settlementOutcome, type OnchainCheck,
} from '../src/lib/tlcMonitor'

const now = 1_800_000_000_000
const windowMs = 160 * 60_000
const fundingHash = `0x${'11'.repeat(32)}`
const closeHash = `0x${'22'.repeat(32)}`
const closed = (flag: string) => ({ state_name: 'Closed', state_flags: `${flag}|WAITING_ONCHAIN_SETTLEMENT` })

function nodeChannel(state: unknown, tlcs: unknown[] = [], nodeId = 'observer', channelId = 'channel', funding = fundingHash) {
  const channel = buildMonitoredChannel({ nodeId, nodeName: nodeId }, {
    channel_id: channelId, state, channel_outpoint: { tx_hash: funding, index: '0x0' },
    shutdown_transaction_hash: closeHash, pending_tlcs: tlcs,
  }, 'chain', new Map(), now)
  assert.ok(channel)
  return channel
}

function pending(status: unknown, timeLeft: number, forwarded = false) {
  return { id: '0x0', status, amount: '0x63', payment_hash: '0x1234', expiry: `0x${(now + timeLeft).toString(16)}`,
    forwarding_channel_id: forwarded ? 'other-leg' : null }
}

function reportAfterClaim(slot: '0xFF' | '0xFE'): CommitmentSettlementReport {
  const secondClaimed = slot === '0xFF'
  const first = '1700000000', second = '2300000000'
  return {
    status: 'settling', commitmentTxHash: closeHash, commitmentTxStatus: 'committed',
    commitmentTimestamp: now - windowMs - CLAIM_GRACE_MS, delayMs: 0, truncated: false,
    lastActivityAt: now, liveCell: {txHash: 'settlement', index: 0, capacity: '9999999999'},
    remaining: {htlcs: [], remoteAmount: secondClaimed ? first : '0', localAmount: secondClaimed ? '0' : second},
    steps: [{txHash: 'settlement', timestamp: now, parsed: true, revocation: false, htlcs: [],
      remoteAmount: first, localAmount: second, unlocks: [{htlc: null,
        kind: secondClaimed ? 'localBalance' : 'remoteBalance', amount: secondClaimed ? second : first}]}],
  }
}

function check(report: CommitmentSettlementReport): OnchainCheck {
  return { status: 'done', report, error: null, checkedAt: now }
}

test('inspection catches untracked HTLCs and incomplete or stale traces without any pending Fiber TLC', () => {
  const channel = nodeChannel(closed('UNCOOPERATIVE_LOCAL'))
  const scan = {
    scannedAt: now, channels: [channel],
    nodes: [{nodeId: channel.nodeId, nodeName: channel.nodeName, ok: true, chainHash: 'chain', channelCount: 1, error: null}],
  }
  const inspect = (value: OnchainCheck) => {
    const checks = {[checkKeyOf(channel)!]: value}
    return inspectTlcSafety(scan, checks, buildTlcMonitorData(scan, checks, now, windowMs))
  }
  const report = reportAfterClaim('0xFE')
  report.commitmentTimestamp = now
  report.remaining!.htlcs = [{index: 0, offered: true, paymentHash: fundingHash, amount: '1234', expiryMs: now + 1000}]
  const review = inspect(check(report))
  assert.equal(review.verdict, 'review')
  assert.equal(review.nodes[0].findings[0].reason, 'unmatchedHtlc')
  assert.equal(review.nodes[0].findings[0].forceClose, true)
  const overdue = structuredClone(report)
  overdue.commitmentTimestamp = now - 10000
  overdue.remaining!.htlcs[0].offered = false
  overdue.remaining!.htlcs[0].expiryMs = now - 1
  assert.equal(inspect(check(overdue)).verdict, 'warning')
  for (const value of [
    check({...report, delayMs: null}), check({...report, commitmentTimestamp: null}),
    check({...report, truncated: true}), {...check(report), checkedAt: now - 1},
  ]) {
    const partial = inspect(value)
    assert.equal(partial.complete, false)
    assert.equal(partial.verdict, 'incomplete')
    assert.equal(partial.checkedChannels, 0)
  }
})

test('inspection treats a confirmed outbound refund as evidence when the upstream TLC disappeared', () => {
  const {inbound, outbound, report, read} = forwardingPair()
  inbound.tlcs = []
  const nodes = [{nodeId: inbound.nodeId, nodeName: inbound.nodeName, ok: true, chainHash: 'chain', channelCount: 2, error: null}]
  const scan = {scannedAt: now, channels: [inbound, outbound], nodes}
  const checks = {
    [checkKeyOf(inbound)!]: check({...report, status: 'fundingLive', steps: []}),
    [checkKeyOf(outbound)!]: check(report),
  }
  const result = inspectTlcSafety(scan, checks, read(check(report)))
  assert.equal(result.verdict, 'clear')
  assert.equal(result.nodes[0].findings.length, 0)
})

test('expiry is relative to the offering side; inbound remains open, not locally dangerous from age alone', () => {
  for (const [left, outbound] of [[-1, 'danger'], [0, 'danger'], [windowMs - 1, 'danger'], [windowMs, 'warning']] as const) {
    const inbound = nodeChannel('ChannelReady', [pending({Inbound: 'Committed'}, left)])
    const peer = nodeChannel('ChannelReady', [pending({Outbound: 'Committed'}, left)], 'peer')
    const data = buildTlcMonitorData({scannedAt: now, nodes: [], channels: [inbound, peer]}, {}, now, windowMs)
    const ours = data.tlcRows.find(r => r.channel === inbound)!.assessment
    assert.equal(ours.severity, 'info')
    assert.equal(ours.resolved, false)
    assert.ok(ours.reasons.includes(left <= 0 ? 'inboundExpired' : 'inboundExpiring'))
    assert.equal(data.tlcRows.find(r => r.channel === peer)!.assessment.severity, outbound)
    assert.equal(data.counts.tlcOpen, 2)
    assert.equal(data.counts.attention, 1)
  }
  const ordinary = nodeChannel('ChannelReady', [pending({Inbound: 'Committed'}, windowMs + WARNING_LEAD_MS)])
  assert.equal(assessTlc(ordinary, ordinary.tlcs[0], null, now, windowMs).severity, 'ok')
})

test('independent risks, unknown directions, and confirmed removals keep their meaning', () => {
  for (const [state, status, forwarded, level, reason] of [
    ['ChannelReady', {Inbound: 'Committed'}, true, 'warning', 'inboundExpired'],
    ['Stale', {Inbound: 'Committed'}, false, 'warning', 'staleChannel'],
    ['ChannelReady', 'Committed', false, 'danger', 'unknownDirection'],
    ['ChannelReady', {Inbound: 'RemoveAckConfirmed'}, true, 'ok', 'removedOffchain'],
  ] as const) {
    const ch = nodeChannel(state, [pending(status, -1, forwarded)])
    const result = assessTlc(ch, ch.tlcs[0], null, now, windowMs)
    assert.equal(result.severity, level)
    assert.ok(result.reasons.includes(reason))
    assert.equal(result.resolved, reason === 'removedOffchain')
  }
  const confirming = nodeChannel({state_name:'ShuttingDown', state_flags:'WAITING_COMMITMENT_CONFIRMATION'}, [pending({Inbound:'Committed'}, -1)])
  assert.equal(assessTlc(confirming, confirming.tlcs[0], null, now, windowMs).severity, 'info')
  const report = reportAfterClaim('0xFF')
  report.steps = []
  assert.equal(assessTlc(confirming, confirming.tlcs[0], { ...report, status:'fundingLive', commitmentTxStatus:'rejected' }, now, windowMs).severity, 'danger')
  const ch = nodeChannel(closed('UNCOOPERATIVE_REMOTE'), [pending({Inbound:'Committed'}, -windowMs - 1)])
  assert.deepEqual(assessTlc(ch, ch.tlcs[0], report, now, windowMs).reasons, ['inboundExpiredOnchain'])
  assert.equal(assessTlc(ch, ch.tlcs[0], report, now, windowMs).severity, 'info')
})

function forwardingPair() {
  const hash = `0x${'ab'.repeat(32)}`
  const inbound = nodeChannel('ChannelReady', [{
    ...pending({Inbound: 'Committed'}, -windowMs), id: '0x01', amount: '0x4950c', payment_hash: hash,
    forwarding_channel_id: 'DOWN', forwarding_tlc_id: '0',
  }])
  const outbound = nodeChannel({state_name: 'Closed', state_flags: 'UNCOOPERATIVE_REMOTE'}, [{
    ...pending({Outbound: 'Committed'}, -windowMs - 1379), amount: '0x493e0', payment_hash: hash,
    forwarding_channel_id: 'channel', forwarding_tlc_id: '1',
  }], 'observer', 'down', closeHash)
  const htlc = {index: 0, offered: true, paymentHash: hash.slice(0, 42), amount: '300000',
    expiryMs: Math.floor(outbound.tlcs[0].expiryMs! / 1000) * 1000}
  const report: CommitmentSettlementReport = {...reportAfterClaim('0xFF'), status: 'settled', liveCell: null, remaining: null}
  report.steps[0] = {...report.steps[0], txHash: 'outbound-receipt', htlcs: [htlc], unlocks: [{kind: 'htlcTimeout', htlc, amount: htlc.amount}]}
  const channels = [inbound, outbound]
  const read = (chainCheck?: OnchainCheck) => buildTlcMonitorData({scannedAt: now, nodes: [], channels},
    chainCheck ? {[checkKeyOf(outbound)!]: chainCheck} : {}, now, windowMs)
  const assessment = (chainCheck?: OnchainCheck) => read(chainCheck).tlcRows.find(r => r.channel === inbound)!.assessment
  return { inbound, outbound, channels, htlc, report, read, assessment }
}

function cooperativePair() {
  const { inbound, outbound, channels, report } = forwardingPair()
  const checks: Record<string, OnchainCheck> = {}
  for (const channel of channels) {
    channel.phase = 'closed'
    channel.stateName = 'Closed'
    channel.stateFlags = ['COOPERATIVE']
    channel.initiator = null
    channel.offeredTlcBalance = '0x0'
    channel.receivedTlcBalance = '0'
    channel.peerConnected = false
    channel.tlcs[0].progress = 'removed'
    channel.tlcs[0].code = 'RemoveAckConfirmed'
    checks[checkKeyOf(channel)!] = check({
      ...report, status: 'cooperative', steps: [],
      commitmentTxHash: '0x' + (channel === inbound ? '33' : '44').repeat(32),
    })
  }
  const nodes = [{ nodeId: 'observer', nodeName: 'observer', ok: true, error: null, channelCount: 2, chainHash: 'chain' }]
  const scan = { scannedAt: now, nodes, channels }
  function read() {
    const data = buildTlcMonitorData(scan, checks, now, windowMs)
    return { group: data.payments[0], inspection: inspectTlcSafety(scan, checks, data) }
  }
  return { inbound, outbound, channels, checks, read }
}

test('confirmed cooperative closes finish the transfer without asserting fulfillment or refund', () => {
  const { channels, read } = cooperativePair()
  assert.deepEqual(autoOnchainChannels(channels), channels)
  const { group, inspection } = read()
  assert.equal(group.routes[0].verdict, 'cooperativeClosed')
  assert.equal(group.severity, 'ok')
  assert.deepEqual(group.rows.map(settlementOutcome), ['unknown', 'unknown'])
  assert.equal(inspection.verdict, 'clear')
  assert.equal(inspection.complete, true)
  assert.equal(inspection.counts.checkedChannels, 2)
  assert.equal(inspection.counts.openTlcs, 0)
  assert.equal(inspection.counts.findings, 0)
  assert.equal(inspection.paymentLevels.size, 0)
})

test('off-chain completion needs two fresh live cells, confirmed removals and no inconsistent balances or links', () => {
  type Pair = ReturnType<typeof cooperativePair>
  const changes: ((p: Pair, check: OnchainCheck) => void)[] = [
    p => { p.inbound.tlcs[0].progress = 'removing' },
    p => { p.outbound.tlcs[0].progress = 'active' },
    p => { p.inbound.receivedTlcBalance = null },
    p => { p.outbound.offeredTlcBalance = '0x1' },
    p => { p.outbound.outpoint = p.inbound.outpoint },
    p => { p.outbound.tlcs[0].forwardingTlcId = '4' },
    p => { p.inbound.tlcs[0].expiryMs = p.outbound.tlcs[0].expiryMs },
    p => { p.inbound.tlcs[0].amount = '1' },
    p => { p.outbound.phase = 'stale' },
    (_, c) => { c.checkedAt-- },
    (_, c) => { c.status = 'error' },
    (_, c) => { c.report!.truncated = true },
    (_, c) => { c.report!.status = 'settled' },
  ]
  for (const change of changes) {
    const p = cooperativePair()
    for (const channel of p.channels) {
      channel.phase = 'offchain'
      p.checks[checkKeyOf(channel)!].report!.status = 'fundingLive'
    }
    assert.equal(p.read().group.routes[0].verdict, 'offchainCompleted')
    change(p, p.checks[checkKeyOf(p.outbound)!])
    const { inspection } = p.read()
    assert.equal(inspection.counts.offchainCompletedPayments, 0, change.toString())
    assert.notEqual(inspection.verdict, 'clear', change.toString())
  }
})

test('a missing referenced TLC on either side is marked as handled while the payment outcome stays unknown', () => {
  for (const side of ['inbound', 'outbound'] as const) {
    const p = cooperativePair()
    p[side].tlcs = []
    const { group, inspection } = p.read()
    const [route] = group.routes
    assert.equal(route[side], null)
    assert.equal(route.verdict, 'tlcLookupEmpty')
    assert.equal(route.first.assessment.forwarding?.outcome, 'tlcLookupEmpty')
    assert.equal(settlementOutcome(route.first), 'unknown')
    assert.equal(group.severity, 'ok')
    assert.equal(inspection.verdict, 'clear')
    assert.equal(inspection.paymentLevels.size, 0)
    assert.equal(inspection.counts.emptyTlcPayments, 1)
  }
})

test('other transfers can account for a live channel balance without obscuring an empty lookup', () => {
  const p = cooperativePair()
  const c = p.outbound
  c.phase = 'offchain'
  c.peerConnected = c.enabled = true
  c.offeredTlcBalance = '0x12'
  Object.assign(c.tlcs[0], { id: '9', paymentHash: fundingHash, amount: '18', progress: 'active',
    expiryMs: now + windowMs * 2, forwardingChannelId: null, forwardingTlcId: null })
  p.checks[checkKeyOf(c)!].report!.status = 'fundingLive'
  assert.equal(p.read().inspection.counts.emptyTlcPayments, 1)
  assert.equal(p.read().inspection.verdict, 'clear')
  c.offeredTlcBalance = '0x13'
  assert.equal(p.read().inspection.verdict, 'review')
})

test('conflicting references, incomplete traces and matching chain evidence are not empty lookups', () => {
  type Pair = ReturnType<typeof cooperativePair>
  const changes: ((p: Pair, c: OnchainCheck) => void)[] = [
    p => { p.inbound.tlcs[0].forwardingTlcId = null },
    p => { p.inbound.tlcs[0].progress = 'removing' },
    p => { p.inbound.tlcs.push({ ...p.inbound.tlcs[0], id: '8' }) },
    p => { p.channels.push(structuredClone(p.outbound)) },
    p => { p.outbound.tlcs.push({ ...p.inbound.tlcs[0], id: '0x00', paymentHash: fundingHash }) },
    p => { p.outbound.tlcs.push({ ...p.inbound.tlcs[0], id: '7', direction: 'outbound' }) },
    p => { p.outbound.offeredTlcBalance = '1' },
    (_, c) => { c.checkedAt-- },
    (_, c) => { c.status = 'error' },
    (_, c) => { c.report!.truncated = true },
    (p, c) => {
      p.outbound.phase = 'settled'
      c.report = forwardingPair().report
    },
    (p, c) => {
      p.outbound.phase = 'settling'
      c.report = reportAfterClaim('0xFF')
      c.report.remaining!.htlcs.push(forwardingPair().htlc)
    },
  ]
  for (const change of changes) {
    const p = cooperativePair()
    p.outbound.tlcs = []
    change(p, p.checks[checkKeyOf(p.outbound)!])
    const { inspection } = p.read()
    assert.equal(inspection.counts.emptyTlcPayments, 0, change.toString())
    assert.notEqual(inspection.verdict, 'clear', change.toString())
  }
})

test('completion needs two matching removals, zero balances and fresh, independent cooperative closes', () => {
  type Pair = ReturnType<typeof cooperativePair>
  const mutations: ((p: Pair, c: OnchainCheck) => void)[] = [
    p => { p.inbound.tlcs[0].progress = 'removing' },
    p => { p.outbound.tlcs[0].progress = 'active' },
    p => { p.outbound.tlcs[0].forwardingTlcId = '3' },
    p => { p.outbound.offeredTlcBalance = '0x1' },
    p => { p.inbound.receivedTlcBalance = null },
    p => { p.inbound.phase = 'offchain' },
    p => { p.outbound.stateFlags = [] },
    p => { p.inbound.stateFlags.push('WAITING_ONCHAIN_SETTLEMENT') },
    p => { p.outbound.outpoint = p.inbound.outpoint },
    p => { delete p.checks[checkKeyOf(p.inbound)!] },
    (_, c) => { c.checkedAt-- },
    (_, c) => { c.status = 'error' },
    (_, c) => { c.report!.status = 'settled' },
    (_, c) => { c.report!.status = 'fundingLive' },
    (_, c) => { c.report!.commitmentTxStatus = 'pending' },
    (_, c) => { c.report!.commitmentTxHash = null },
    (_, c) => { c.report!.truncated = true },
  ]
  for (const mutate of mutations) {
    const p = cooperativePair()
    mutate(p, p.checks[checkKeyOf(p.outbound)!])
    const { group, inspection } = p.read()
    assert.ok(group.routes.every(route => route.verdict !== 'cooperativeClosed'), mutate.toString())
    assert.notEqual(inspection.verdict, 'clear', mutate.toString())
    assert.equal(inspection.paymentLevels.get(group.hash), 'review', mutate.toString())
  }
})

test('forwarded inbound: verify the outgoing leg, track even a final channel, and keep the incoming TLC open', () => {
  const { outbound, channels, htlc, report, read, assessment } = forwardingPair()
  assert.deepEqual(autoOnchainChannels(channels), [outbound])
  assert.deepEqual(autoOnchainChannels([outbound]), [])
  assert.equal(assessment().forwarding?.outcome, 'awaitingTrace')
  for (const [kind, outcome, level] of [['htlcTimeout', 'refunded', 'info'], ['htlcPreimage', 'paid', 'warning']] as const) {
    report.steps[0].unlocks = [{kind, htlc, amount: htlc.amount}]
    const a = assessment(check(report))
    assert.deepEqual(a.forwarding, {outcome, txHash: 'outbound-receipt', amount: '0x493e0', isUdt: false})
    assert.deepEqual([a.severity, a.resolved, a.settledTxHash], [level, false, null])
    assert.deepEqual([read(check(report)).counts.tlcOpen, read(check(report)).counts.attention], [1, level === 'warning' ? 1 : 0])
  }
  outbound.initiator = 'local'
  htlc.offered = false
  htlc.paymentHash = outbound.tlcs[0].paymentHash
  assert.equal(assessment(check(report)).forwarding?.outcome, 'paid')
})

test('do not borrow another node, channel, direction, hash or a conflicting backlink', () => {
  for (const change of [
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.nodeId = 'other-node' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.chainHash = 'other-chain' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.channelId = 'other-channel' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.tlcs[0].direction = 'inbound' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.tlcs[0].id = '0x2' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.tlcs[0].paymentHash += '00' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.tlcs[0].forwardingTlcId = '0x3' },
    (p: ReturnType<typeof forwardingPair>) => { p.outbound.tlcs = [] },
  ]) {
    const p = forwardingPair()
    change(p)
    assert.equal(p.assessment(check(p.report)).forwarding?.outcome, 'unmatched')
  }
  const p = forwardingPair()
  p.outbound.tlcs[0].forwardingChannelId = null
  p.outbound.tlcs[0].forwardingTlcId = null
  p.inbound.tlcs.push({...p.inbound.tlcs[0], id: '0x2', key: 'second-inbound'})
  const inboundRows = p.read(check(p.report)).tlcRows.filter(r => r.channel === p.inbound)
  assert.deepEqual(inboundRows.map(r => r.assessment.forwarding?.outcome), ['unmatched', 'unmatched'])
})

test('a channel reference survives a missing outgoing TLC without inventing a matching payment', () => {
  const { inbound, outbound, read, report } = forwardingPair()
  outbound.tlcs = []
  const data = read(check(report))
  const [route] = data.payments[0].routes
  assert.equal(route.inbound?.channel, inbound)
  assert.equal(route.outbound, null)
  assert.equal(route.verdict, 'unmatched')
  assert.equal(route.upstreamChannel?.source, 'tlc')
  assert.equal(route.downstreamChannel?.source, 'forwarding')
  assert.equal(route.downstreamChannel?.channel, outbound)
  assert.equal(route.downstreamChannel?.check?.report?.status, 'settled')
  assert.equal(data.payments[0].paidAtRisk, false)
  assert.equal(data.tlcRows.length, 1)
  assert.equal(data.counts.tlcOpen, 1)
})

test('empty linked channels stay scoped to one node and chain, ambiguous references stay unknown', () => {
  const { inbound } = forwardingPair()
  const linked = nodeChannel('ChannelReady', [], 'observer', 'down')
  const others = [
    { ...linked, nodeId: 'different' },
    { ...linked, chainHash: 'other' },
    { ...linked, channelId: 'unrelated' },
  ]
  const selected = selectTlcChannels([inbound, linked, ...others], inbound.tlcs[0].paymentHash)
  assert.deepEqual(selected, [inbound, linked])
  const resolve = (channels: typeof selected) =>
    buildTlcMonitorData({ scannedAt: now, nodes: [], channels }, {}, now, windowMs).payments[0].routes[0]
  assert.equal(resolve(selected).downstreamChannel?.channel, linked)
  for (const channels of [[inbound, ...others], [...selected, { ...linked, channelId: 'DOWN' }]]) {
    const route = resolve(channels)
    assert.equal(route.downstreamChannel?.channelId, 'DOWN')
    assert.equal(route.downstreamChannel?.channel, null)
    assert.equal(route.outbound, null)
  }
  inbound.tlcs[0].direction = 'unknown'
  const route = resolve(selected)
  assert.equal(route.upstreamChannel, null)
  assert.equal(route.downstreamChannel, null)
})

test('pending, removal, a final channel flag, ambiguous witnesses and failed lookups are not payment receipts', () => {
  const {outbound, htlc, report, assessment} = forwardingPair()
  outbound.phase = 'offchain'
  assert.equal(assessment().forwarding?.outcome, 'pending')
  for (const progress of ['removing', 'removed'] as const) {
    outbound.tlcs[0].progress = progress
    assert.equal(assessment().forwarding?.outcome, 'removed')
  }
  assert.equal(assessment({...check(report), status:'error', error:'unreachable'}).forwarding?.outcome, 'checkFailed')
  assert.equal(assessment(check({...report, steps:[]})).forwarding?.outcome, 'unproven')
  const step = report.steps[0]
  for (const htlcs of [[htlc, {...htlc, index:1}], [{...htlc, amount:'300300'}], [{...htlc, offered:false}], [{...htlc, expiryMs:htlc.expiryMs+1000}]]) {
    assert.equal(assessment(check({...report, steps:[{...step, htlcs}]})).forwarding?.outcome, 'unproven')
  }
  assert.equal(assessment(check({...report, status:'settling', steps:[{...step, unlocks:[]}],
    remaining:{htlcs:[htlc], localAmount:'0', remoteAmount:'0'}})).forwarding?.outcome, 'locked')
  outbound.tlcs.push({...outbound.tlcs[0], id:'0x7'})
  assert.equal(assessment(check(report)).forwarding?.outcome, 'unproven')
})

test('an expired outbound RemoteRemoved is handled even while its force-closed channel is settling', () => {
  const tlc = { ...pending({Outbound: 'RemoteRemoved'}, -89 * 86_400_000, true),
    id: '0x1', amount: '0x5f5e100', forwarding_tlc_id: '0x1' }
  const state = closed('UNCOOPERATIVE_LOCAL')
  const ch = nodeChannel(state, [tlc])
  const scan = { scannedAt: now, nodes: [], channels: [ch] }
  const noWitness = { ...reportAfterClaim('0xFE'), commitmentTimestamp: now, steps: [], remaining: null }
  for (const checks of [{}, { [checkKeyOf(ch)!]: check(noWitness) }]) {
    const { tlcRows, counts, forceCloseRows } = buildTlcMonitorData(scan, checks, now, windowMs)
    assert.equal(tlcRows.length, 1)
    const { assessment } = tlcRows[0]
    assert.deepEqual(assessment.reasons, ['removalHandled'])
    assert.equal(assessment.severity, 'info')
    assert.equal(assessment.resolved, true)
    assert.equal(assessment.settledTxHash, null)
    assert.equal(assessment.phase, 'onchainSettling')
    assert.deepEqual([counts.tlcOpen, counts.tlcOnchain, counts.danger, counts.attention], [0, 0, 0, 0])
    assert.equal(counts.forceCloseOpen, 1)
    assert.ok(!forceCloseRows[0].assessment.notes.includes('tlcDanger'))
  }
  const active = nodeChannel(state, [{...tlc, status: {Outbound: 'Committed'}}])
  const data = buildTlcMonitorData({...scan, channels: [active]}, {}, now, windowMs)
  assert.deepEqual(data.tlcRows[0].assessment.reasons, ['expiredOnchain', 'outboundFunds'])
  assert.deepEqual([data.counts.tlcOpen, data.counts.attention], [1, 1])
})

test('remove updates, final acknowledgements and announcement acknowledgements are distinct', () => {
  for (const status of [{Outbound: 'RemoveWaitPrevAck'}, {Outbound: 'RemoveWaitAck'}, {Inbound: 'LocalRemoved'}]) {
    const ch = nodeChannel('ChannelReady', [pending(status, -1)])
    const a = assessTlc(ch, ch.tlcs[0], null, now, windowMs)
    assert.deepEqual([a.severity, a.reasons, a.resolved], ['info', ['removalHandled'], true])
  }
  for (const [status, reason, resolved] of [
    [{Outbound: 'RemoveAckConfirmed'}, 'removedOffchain', true],
    [{Inbound: 'AnnounceWaitAck'}, 'inboundExpired', false],
    [{Outbound: 'UnknownRemoveState'}, 'expired', false],
  ] as const) {
    const ch = nodeChannel('ChannelReady', [pending(status, -1)])
    const a = assessTlc(ch, ch.tlcs[0], null, now, windowMs)
    assert.equal(a.reasons[0], reason)
    assert.equal(a.resolved, resolved)
  }
})

test('a removal update does not mask a stale channel or a missing commitment', () => {
  const removed = pending({Outbound: 'RemoteRemoved'}, -windowMs)
  const stale = nodeChannel('Stale', [removed])
  const a = assessTlc(stale, stale.tlcs[0], null, now, windowMs)
  assert.deepEqual([a.severity, a.reasons], ['warning', ['removalHandled', 'staleChannel']])
  const closing = nodeChannel({state_name: 'ShuttingDown', state_flags: 'WAITING_COMMITMENT_CONFIRMATION'}, [removed])
  const rejected: CommitmentSettlementReport = {...reportAfterClaim('0xFE'), status: 'fundingLive',
    commitmentTxStatus: 'rejected', steps: [], remaining: null, liveCell: null}
  const b = assessTlc(closing, closing.tlcs[0], rejected, now, windowMs)
  assert.deepEqual([b.severity, b.reasons], ['danger', ['commitmentMissing']])
})

test('a matching live HTLC or unlock is stronger evidence than an off-chain removal', () => {
  const ch = nodeChannel(closed('UNCOOPERATIVE_LOCAL'), [pending({Outbound: 'RemoteRemoved'}, -windowMs - 1)])
  const tlc = ch.tlcs[0]
  const htlc = { index: 0, offered: false, paymentHash: tlc.paymentHash, amount: '99', expiryMs: tlc.expiryMs! }
  const report = reportAfterClaim('0xFE')
  report.steps[0].htlcs = [htlc]
  report.remaining!.htlcs = [htlc]
  const locked = assessTlc(ch, tlc, report, now, windowMs)
  assert.deepEqual([locked.resolved, locked.severity, locked.reasons], [false, 'danger', ['expiredOnchain', 'outboundFunds']])
  const sibling = {...htlc, index: 1}
  const partial = {...report.steps[0], htlcs: [htlc, sibling], unlocks: [{kind: 'htlcTimeout' as const, htlc, amount: htlc.amount}]}
  const stillLocked = assessTlc(ch, tlc, {...report, steps: [partial], remaining: {...report.remaining!, htlcs: [sibling]}}, now, windowMs)
  assert.deepEqual([stillLocked.resolved, stillLocked.settledTxHash], [false, null])
  for (const [kind, reason] of [['htlcTimeout', 'settledTimeout'], ['htlcPreimage', 'settledPreimage']] as const) {
    const claim = {...report.steps[0], txHash: 'claim-tx', unlocks: [{kind, htlc, amount: htlc.amount}]}
    const paid = {...report, steps: [...report.steps, claim], remaining: {...report.remaining!, htlcs: []}}
    for (const status of ['RemoteRemoved', 'RemoveAckConfirmed']) {
      const ch = nodeChannel(closed('UNCOOPERATIVE_LOCAL'), [pending({Outbound: status}, -windowMs - 1)])
      const a = assessTlc(ch, ch.tlcs[0], paid, now, windowMs)
      assert.deepEqual([a.resolved, a.reasons, a.settledTxHash], [true, [reason], 'claim-tx'])
    }
  }
})

test('one shared settlement, two node perspectives; only the unclaimed owner is counted', () => {
  const observer = nodeChannel(closed('UNCOOPERATIVE_REMOTE'))
  const broadcaster = nodeChannel(closed('UNCOOPERATIVE_LOCAL'), [], 'peer')
  for (const [slot, owner, paid, outstanding] of [
    ['0xFF', broadcaster, observer, '1700000000'], ['0xFE', observer, broadcaster, '2300000000'],
  ] as const) {
    const data = buildTlcMonitorData({scannedAt: now, nodes: [], channels:[observer, broadcaster]},
      { [checkKeyOf(observer)!]: check(reportAfterClaim(slot)) }, now, windowMs)
    const owing = data.forceCloseRows.find(row => row.channel === owner)!.assessment
    const received = data.forceCloseRows.find(row => row.channel === paid)!.assessment
    assert.deepEqual([owing.result, owing.ourAmount, owing.theirAmount, owing.theirBalanceClaimed], ['ownBalanceUnclaimed', outstanding, '0', true])
    assert.deepEqual([received.result, received.ourAmount, received.theirAmount, received.ourBalanceClaimed], ['peerBalanceUnclaimed', '0', outstanding, true])
    assert.equal(received.severity, 'info')
    assert.equal(data.counts.unclaimedChannels, 1)
    assert.equal(data.counts.unclaimedShannons, BigInt(outstanding))
    assert.equal(data.counts.attention, 1)
  }
})

test('zero is not a claim receipt; missing ownership, delay or witness does not identify an overdue owner', () => {
  const ch = nodeChannel(closed('UNCOOPERATIVE_REMOTE'))
  const report = reportAfterClaim('0xFF')
  const beforeGrace = assessForceClose(ch, check(report), [], report.commitmentTimestamp! + CLAIM_GRACE_MS)
  assert.equal(beforeGrace.result, 'awaitingSettlement')
  report.steps[0].unlocks = []
  assert.equal(assessForceClose(ch, check(report), [], now).ourBalanceClaimed, false)
  for (const flag of ['UNCOOPERATIVE', 'UNCOOPERATIVE_LOCAL|UNCOOPERATIVE_REMOTE']) {
    const unknown = assessForceClose(nodeChannel(closed(flag)), check(report), [], now)
    assert.deepEqual([unknown.ourAmount, unknown.theirAmount, unknown.result], [null, null, 'awaitingSettlement'])
  }
  assert.equal(assessForceClose(ch, check({...report, remaining: null}), [], now).ourAmount, null)
  assert.equal(assessForceClose(ch, check({...report, delayMs: null}), [], now).result, 'awaitingSettlement')
})

function settledForward(inKind: 'htlcPreimage' | 'htlcTimeout', outKind: 'htlcPreimage' | 'htlcTimeout') {
  const { inbound, outbound, channels, report } = forwardingPair()
  inbound.phase = 'settled'
  inbound.initiator = 'remote'
  report.steps[0].unlocks[0].kind = outKind
  const upstream = structuredClone(report)
  const step = upstream.steps[0]
  const htlc = { ...step.htlcs[0], amount: '300300', expiryMs: inbound.tlcs[0].expiryMs!, offered: false }
  step.txHash = 'inbound-receipt'
  step.htlcs = [htlc]
  step.unlocks = [{ kind: inKind, htlc, amount: htlc.amount }]
  const checks = { [checkKeyOf(inbound)!]: check(upstream), [checkKeyOf(outbound)!]: check(report) }
  const read = () => buildTlcMonitorData({ scannedAt: now, nodes: [], channels }, checks, now, windowMs)
  return { inbound, outbound, channels, checks, htlc, upstream, read }
}

test('one hash compares two independent receipts, including when no TLC is left open', () => {
  for (const [inKind, outKind, verdict] of [
    ['htlcTimeout', 'htlcPreimage', 'mismatch'],
    ['htlcPreimage', 'htlcPreimage', 'bothClaimed'],
    ['htlcTimeout', 'htlcTimeout', 'bothRefunded'],
    ['htlcPreimage', 'htlcTimeout', 'outboundRefund'],
  ] as const) {
    const { channels, read } = settledForward(inKind, outKind)
    assert.deepEqual(autoOnchainChannels(channels), channels)
    const { payments, counts } = read()
    assert.equal(payments.length, 1)
    const [group] = payments
    assert.equal(group.routes.length, 1)
    const [route] = group.routes
    assert.equal(route.verdict, verdict)
    assert.equal(route.inbound?.assessment.settledTxHash, 'inbound-receipt')
    assert.equal(route.outbound?.assessment.settledTxHash, 'outbound-receipt')
    assert.equal(route.expiryDeltaMs, 1379)
    assert.equal(counts.tlcOpen, 0)
    assert.equal(group.paidAtRisk, verdict === 'mismatch')
    assert.equal(counts.danger, verdict === 'mismatch' ? 1 : 0)
  }
})

test('a completed cooperative pair cannot mask another relay losing funds on the same hash', () => {
  const pair = cooperativePair()
  const other = settledForward('htlcTimeout', 'htlcPreimage')
  const checks = { ...pair.checks }
  for (const channel of other.channels) {
    const evidence = other.checks[checkKeyOf(channel)!]
    channel.nodeId = channel.nodeName = 'other'
    channel.outpoint!.index++
    checks[checkKeyOf(channel)!] = evidence
    pair.channels.push(channel)
  }
  const nodes = ['observer', 'other'].map(nodeId => ({
    nodeId, nodeName: nodeId, ok: true, error: null, channelCount: 2, chainHash: 'chain',
  }))
  const scan = { nodes, channels: pair.channels, scannedAt: now }
  const data = buildTlcMonitorData(scan, checks, now, windowMs)
  const inspection = inspectTlcSafety(scan, checks, data)
  assert.deepEqual(data.payments[0].routes.map(r => r.verdict), ['mismatch', 'cooperativeClosed'])
  assert.equal(inspection.paymentLevels.get(data.payments[0].hash), 'danger')
  assert.equal(inspection.counts.possibleLoss, 1)
  assert.equal(inspection.counts.paidAtRisk, 1)
  assert.equal(inspection.counts.findings, 1)
  for (const channel of [pair.inbound, pair.outbound]) {
    channel.phase = 'offchain'
    checks[checkKeyOf(channel)!].report!.status = 'fundingLive'
  }
  const live = buildTlcMonitorData(scan, checks, now, windowMs)
  const liveResult = inspectTlcSafety(scan, checks, live)
  assert.deepEqual(live.payments[0].routes.map(r => r.verdict), ['mismatch', 'offchainCompleted'])
  assert.equal(liveResult.verdict, 'danger')
  assert.equal(liveResult.counts.possibleLoss, 1)
  assert.equal(liveResult.counts.offchainCompletedPayments, 1)
  pair.outbound.tlcs = []
  const missing = buildTlcMonitorData(scan, checks, now, windowMs)
  const result = inspectTlcSafety(scan, checks, missing)
  assert.deepEqual(missing.payments[0].routes.map(r => r.verdict), ['mismatch', 'tlcLookupEmpty'])
  assert.equal(result.verdict, 'danger')
  assert.equal(result.counts.emptyTlcPayments, 1)
  assert.equal(result.counts.possibleLoss, 1)
  assert.equal(result.counts.paidAtRisk, 1)
})

test('a paid downstream leg needs its own upstream proof, even with a removal or an old report', () => {
  for (const change of [
    (p: ReturnType<typeof settledForward>) => { p.htlc.offered = true },
    (p: ReturnType<typeof settledForward>) => { p.htlc.expiryMs += 1000 },
    (p: ReturnType<typeof settledForward>) => { p.htlc.amount = '300000' },
    (p: ReturnType<typeof settledForward>) => { p.upstream.steps[0].htlcs.push({ ...p.htlc, index: 1 }) },
    (p: ReturnType<typeof settledForward>) => { p.upstream.steps[0].unlocks = [] },
    (p: ReturnType<typeof settledForward>) => { p.checks[checkKeyOf(p.inbound)!].status = 'error' },
    (p: ReturnType<typeof settledForward>) => { p.inbound.initiator = null },
    (p: ReturnType<typeof settledForward>) => { p.channels.splice(0, 1) },
  ]) {
    const p = settledForward('htlcPreimage', 'htlcPreimage')
    p.inbound.tlcs[0].progress = 'removed'
    change(p)
    const { payments, counts } = p.read()
    assert.equal(payments[0].routes[0].verdict, 'paidUnverified')
    assert.equal(payments[0].paidAtRisk, true)
    assert.equal(payments[0].severity, 'warning')
    assert.ok(counts.attention >= 1)
  }
})

test('hash grouping keeps each forwarding attempt and each node separate, including a reverse-only link', () => {
  const { inbound, outbound, channels, read } = forwardingPair()
  inbound.tlcs[0].forwardingChannelId = null
  inbound.tlcs[0].forwardingTlcId = null
  inbound.tlcs[0].paymentHash = inbound.tlcs[0].paymentHash.toUpperCase()
  inbound.tlcs.push({ ...inbound.tlcs[0], id: '0x03', key: 'next-in', forwardingChannelId: 'down', forwardingTlcId: '4' })
  outbound.tlcs.push({ ...outbound.tlcs[0], id: '0x4', key: 'next-out', forwardingTlcId: '0x3' })
  const other = structuredClone(outbound)
  other.nodeId = 'peer'
  other.tlcs = [other.tlcs[0]]
  channels.push(other)
  const { payments } = read()
  assert.equal(payments.length, 1)
  assert.equal(payments[0].rows.length, 5)
  const { routes } = payments[0]
  assert.equal(routes.length, 3)
  assert.equal(routes.find(r => r.inbound?.tlc.id === '0x01')?.outbound?.tlc.id, '0x0')
  assert.equal(routes.find(r => r.inbound?.tlc.id === '0x03')?.outbound?.tlc.id, '0x4')
  assert.equal(routes.find(r => r.first.channel === other)?.verdict, 'unmatched')
})

test('no pairing based on a common hash alone and no shared bucket for absent or malformed hashes', () => {
  const { inbound, outbound, read } = forwardingPair()
  for (const tlc of [inbound.tlcs[0], outbound.tlcs[0]]) {
    tlc.forwardingChannelId = null
    tlc.forwardingTlcId = null
  }
  const [group] = read().payments
  assert.equal(group.hasForwarding, false)
  assert.deepEqual(group.routes.map(r => r.verdict).sort(), ['inboundOnly', 'outboundOnly'])
  for (const hash of ['', '0x123']) {
    inbound.tlcs[0].paymentHash = hash
    outbound.tlcs[0].paymentHash = hash
    assert.equal(read().payments.length, 2)
  }
})

test('a confirmed outgoing payment with unverified income is listed before unrelated expiry alerts', () => {
  const { channels, report, read } = forwardingPair()
  report.steps[0].unlocks[0].kind = 'htlcPreimage'
  channels.push(nodeChannel('ChannelReady', [{ ...pending({Outbound: 'Committed'}, -1), payment_hash: fundingHash }], 'other'))
  const { payments } = read(check(report))
  assert.equal(payments.length, 2)
  assert.equal(payments[0].routes[0].verdict, 'paidUnverified')
  assert.equal(payments[1].severity, 'danger')
})

test('payment alert escalates only while the paid forward has an open and expired inbound leg', () => {
  const { inbound, report, read } = forwardingPair()
  report.steps[0].unlocks[0].kind = 'htlcPreimage'
  const snapshot = () => read(check(report))
  assert.equal(snapshot().payments[0].severity, 'danger')
  assert.equal(snapshot().counts.danger, 1)
  inbound.tlcs[0].expiryMs = now + windowMs * 2
  assert.equal(snapshot().payments[0].severity, 'warning')
  inbound.tlcs[0].expiryMs = now - 1
  inbound.tlcs[0].progress = 'removed'
  assert.equal(snapshot().payments[0].severity, 'warning')
  assert.equal(snapshot().counts.tlcOpen, 0)
  assert.equal(snapshot().counts.attention, 1)
})

test('off-chain removal and a failed on-chain recheck do not prove an outgoing payment', () => {
  const { outbound, report, read } = forwardingPair()
  outbound.tlcs[0].progress = 'removing'
  outbound.phase = 'offchain'
  const [removed] = read().payments
  assert.equal(removed.routes[0].verdict, 'outboundRemoved')
  assert.equal(removed.paidAtRisk, false)
  report.steps[0].unlocks[0].kind = 'htlcPreimage'
  outbound.phase = 'settled'
  const failed = read({ ...check(report), status: 'error', error: 'unavailable' })
  assert.equal(failed.payments[0].paidAtRisk, false)
  assert.equal(failed.forceCloseRows[0].assessment.result, 'checkFailed')
  assert.equal(failed.payments[0].routes[0].outbound?.assessment.settledTxHash, null)
})

test('unrelated risks for the same hash count once, without losing a single TLC', () => {
  const { outbound } = forwardingPair()
  outbound.phase = 'offchain'
  const peer = structuredClone(outbound)
  peer.nodeId = 'second-node'
  const { counts, payments } = buildTlcMonitorData({scannedAt: now, nodes: [], channels: [outbound, peer]}, {}, now, windowMs)
  assert.equal(counts.tlcDanger, 2)
  assert.equal(counts.danger, 1)
  assert.equal(counts.attention, 1)
  assert.equal(payments[0].routes.length, 2)
  assert.ok(payments[0].routes.every(route => !route.inbound))
})

test('before the first settlement, only a fresh live commitment with distant active TLCs suggests a wait', () => {
  const horizon = windowMs + WARNING_LEAD_MS
  const incoming = { ...pending({ Inbound: 'AnnounceWaitAck' }, horizon + 1), payment_hash: fundingHash }
  const outgoing = { ...pending({ Outbound: 'Committed' }, horizon * 2), payment_hash: closeHash }
  const channel = nodeChannel(closed('UNCOOPERATIVE_LOCAL'), [incoming, outgoing])
  const scan = { scannedAt: now, channels: [channel], nodes: [
    { nodeId: channel.nodeId, nodeName: channel.nodeName, ok: true, chainHash: 'chain', channelCount: 1, error: null },
  ] }
  const report = { ...reportAfterClaim('0xFF'), steps: [], remaining: null,
    liveCell: { txHash: closeHash, index: 0, capacity: '9999999999' } }
  const read = (value = check(report), time = now) => {
    const checks = { [checkKeyOf(channel)!]: value }
    const data = buildTlcMonitorData(scan, checks, time, windowMs)
    return { data, inspection: inspectTlcSafety(scan, checks, data), close: data.forceCloseRows[0].assessment }
  }
  const { data, inspection, close } = read()
  assert.equal(inspection.verdict, 'clear')
  assert.equal(inspection.counts.possibleTlcWaits, 1)
  assert.equal(inspection.counts.awaitingHtlcs, 0)
  assert.equal(inspection.counts.findings, 0)
  assert.equal(close.result, 'possibleTlcWait')
  assert.equal(close.severity, 'info')
  assert.equal(close.pendingHtlcs, 0)
  assert.equal(close.lastHtlcExpiryMs, null)
  assert.ok(data.tlcRows.every(row => !row.assessment.resolved && row.assessment.reasons.includes('possibleTlcWait')))
  assert.equal(read(check(report), now + 1).close.result, 'settlementNotStarted')
  assert.equal(read(check(report), now + horizon + 2).inspection.verdict, 'warning')
  assert.equal(read(check(report), now + horizon * 3).inspection.verdict, 'danger')
  for (const invalid of [
    { ...check(report), checkedAt: now - 1 }, check({ ...report, truncated: true }),
    check({ ...report, liveCell: null }), check({ ...report, commitmentTxStatus: 'unknown' }),
    check({ ...report, liveCell: { ...report.liveCell, txHash: fundingHash } }),
  ]) {
    assert.equal(read(invalid).close.result, 'settlementNotStarted')
  }
  const [first] = channel.tlcs
  for (const tlcs of [[], [{ ...first, progress: 'removed' as const }], [{ ...first, progress: 'removing' as const }],
    [{ ...first, paymentHash: 'bad' }], [{ ...first, expiryMs: null }], [{ ...first, direction: 'unknown' as const }]]) {
    channel.tlcs = tlcs
    assert.equal(read().close.result, 'settlementNotStarted')
    assert.equal(read().inspection.counts.possibleTlcWaits, 0)
  }
})

function offlineInbound() {
  const { inbound, outbound, channels, htlc } = forwardingPair()
  for (const c of channels) {
    c.tlcs[0].forwardingChannelId = null
    c.tlcs[0].forwardingTlcId = null
  }
  inbound.enabled = true
  inbound.peerConnected = false
  inbound.offeredTlcBalance = '0x0'
  inbound.receivedTlcBalance = inbound.tlcs[0].amount
  outbound.phase = 'settling'
  outbound.tlcs[0].progress = 'removing'
  outbound.tlcs[0].code = 'RemoteRemoved'
  const scan = { scannedAt: now, channels, nodes: [
    { nodeId: inbound.nodeId, nodeName: inbound.nodeName, ok: true, chainHash: 'chain', channelCount: 2, error: null },
  ] }
  const report = reportAfterClaim('0xFF')
  const up = check({ ...report, status: 'fundingLive', steps: [], remaining: null, liveCell: null })
  const down = check(report)
  function read() {
    const checks = { [checkKeyOf(inbound)!]: up, [checkKeyOf(outbound)!]: down }
    const data = buildTlcMonitorData(scan, checks, now, windowMs)
    const result = inspectTlcSafety(scan, checks, data)
    return { result, data }
  }
  return { inbound, outbound, channels, htlc, report, up, down, scan, read }
}

test('an offline peer-funded inbound stays open across expiry when the outgoing close excludes it and our funds were claimed', () => {
  const { inbound, outbound, report, read } = offlineInbound()
  const horizon = windowMs + WARNING_LEAD_MS
  for (const left of [horizon + 1, horizon, 1, 0, -1, -windowMs]) {
    inbound.tlcs[0].expiryMs = now + left
    const { result, data } = read()
    assert.equal(result.verdict, 'clear')
    assert.equal(result.counts.openTlcs, 1)
    assert.equal(result.counts.distantInboundDisconnects, Number(left > horizon))
    assert.equal(result.counts.peerFundedInboundDisconnects, Number(left <= horizon))
    assert.equal(result.paymentLevels.size, 0)
    assert.equal(data.forceCloseRows[0].assessment.ourBalanceClaimed, true)
    const row = data.tlcRows.find(r => r.channel === inbound)!
    assert.equal(row.assessment.severity, 'info')
    assert.equal(row.assessment.resolved, false)
    assert.equal(settlementOutcome(row), 'unknown')
    assert.equal(data.payments[0].routes.length, 2)
  }
  outbound.phase = 'settled'
  report.status = 'settled'
  report.liveCell = report.remaining = null
  assert.equal(read().result.counts.peerFundedInboundDisconnects, 1)
  assert.deepEqual(autoOnchainChannels([inbound, outbound]), [inbound, outbound])
})

test('an offline inbound keeps its warning when balances, forwarding or downstream settlement cannot be verified', () => {
  const mutations: ((pair: ReturnType<typeof offlineInbound>) => void)[] = [
    p => { p.inbound.offeredTlcBalance = null },
    p => { p.inbound.receivedTlcBalance = '0x0' },
    p => { p.inbound.enabled = false },
    p => { p.inbound.tlcs[0].forwardingChannelId = 'missing' },
    p => { p.outbound.tlcs[0].progress = 'active' },
    p => { p.outbound.tlcs[0].direction = 'unknown' },
    p => { p.up.checkedAt-- },
    p => { p.down.checkedAt-- },
    p => { p.report.commitmentTxStatus = 'unknown' },
    p => { p.report.truncated = true },
    p => { p.report.steps[0].parsed = false },
    p => { p.report.steps[0].revocation = true },
    p => { p.report.steps[0].unlocks = [] },
    p => { p.report.remaining!.localAmount = '100' },
    p => { p.report.steps[0].htlcs.push({ ...p.htlc, amount: '1' }) },
    p => { p.report.remaining!.htlcs.push(p.htlc) },
    p => { p.report.steps[0].unlocks.push({ kind: 'htlcPreimage', amount: p.htlc.amount, htlc: p.htlc }) },
  ]
  for (const mutate of mutations) {
    const p = offlineInbound()
    mutate(p)
    const { result } = p.read()
    assert.equal(result.counts.peerFundedInboundDisconnects, 0, mutate.toString())
    assert.ok(result.nodes[0].findings.some(f => f.reason === 'peerDisconnected'), mutate.toString())
  }
})

test('a pruned outbound TLC cannot hide a matching chain lock or preimage claim', () => {
  for (const locked of [true, false]) {
    const { outbound, report, htlc, read } = offlineInbound()
    outbound.tlcs = []
    report.steps[0].htlcs.push(htlc)
    if (locked) report.remaining!.htlcs.push(htlc)
    else report.steps[0].unlocks.push({ kind: 'htlcPreimage', htlc, amount: htlc.amount })
    const { result } = read()
    assert.equal(result.counts.peerFundedInboundDisconnects, 0)
    assert.ok(result.nodes[0].findings.some(f => f.reason === 'peerDisconnected'))
  }
})

test('an expired offline inbound with a verified downstream refund is informational until payout evidence appears', () => {
  const { inbound, outbound, channels, report } = forwardingPair()
  inbound.enabled = true
  inbound.peerConnected = false
  inbound.offeredTlcBalance = '0'
  inbound.receivedTlcBalance = inbound.tlcs[0].amount
  const scan = { scannedAt: now, channels, nodes: [
    { nodeId: inbound.nodeId, nodeName: inbound.nodeName, ok: true, chainHash: 'chain', channelCount: 2, error: null },
  ] }
  const checks = {
    [checkKeyOf(inbound)!]: check({ ...report, status: 'fundingLive', steps: [] }),
    [checkKeyOf(outbound)!]: check(report),
  }
  const read = () => inspectTlcSafety(scan, checks, buildTlcMonitorData(scan, checks, now, windowMs))
  const refunded = read()
  assert.equal(refunded.verdict, 'clear')
  assert.equal(refunded.counts.peerFundedInboundDisconnects, 1)
  assert.equal(refunded.counts.openTlcs, 1)
  report.steps[0].unlocks[0].kind = 'htlcPreimage'
  const paid = read()
  assert.equal(paid.verdict, 'danger')
  assert.equal(paid.counts.paidAtRisk, 1)
  assert.equal(paid.counts.peerFundedInboundDisconnects, 0)
})

test('a disconnected inbound still warns when the same node paid downstream with or without forwarding IDs', () => {
  const { inbound, outbound, channels, report } = forwardingPair()
  inbound.peerConnected = false
  inbound.enabled = true
  inbound.tlcs[0].expiryMs = now + windowMs + WARNING_LEAD_MS + 1
  report.steps[0].unlocks[0].kind = 'htlcPreimage'
  const scan = { scannedAt: now, channels, nodes: [
    { nodeId: inbound.nodeId, nodeName: inbound.nodeName, ok: true, chainHash: 'chain', channelCount: 2, error: null },
  ] }
  const checks = {
    [checkKeyOf(inbound)!]: check({ ...report, status: 'fundingLive', steps: [] }),
    [checkKeyOf(outbound)!]: check(report),
  }
  for (const linked of [true, false]) {
    if (!linked) for (const c of channels) {
      c.tlcs[0].forwardingChannelId = null
      c.tlcs[0].forwardingTlcId = null
    }
    const data = buildTlcMonitorData(scan, checks, now, windowMs)
    const result = inspectTlcSafety(scan, checks, data)
    assert.equal(result.verdict, 'warning')
    assert.equal(result.counts.distantInboundDisconnects, 0)
    assert.ok(result.nodes[0].findings.some(f => f.reason === 'peerDisconnected' && !f.nodeStatus))
    if (linked) assert.ok(result.nodes[0].findings.some(f => f.reason === 'paidUnverified'))
  }
  inbound.phase = 'settling'
  checks[checkKeyOf(inbound)!] = check({ ...reportAfterClaim('0xFF'), steps: [], remaining: null,
    liveCell: { txHash: closeHash, index: 0, capacity: '9999999999' } })
  const result = inspectTlcSafety(scan, checks, buildTlcMonitorData(scan, checks, now, windowMs))
  assert.equal(result.counts.possibleTlcWaits, 0)
  assert.ok(result.nodes[0].findings.some(f => f.reason === 'settlementNotStarted'))
})

test('a future HTLC defers the balance warning while independent expiry and settlement checks stay active', () => {
  const channel = nodeChannel(closed('UNCOOPERATIVE_REMOTE'))
  const report = reportAfterClaim('0xFE')
  const htlc = { index: 0, offered: false, paymentHash: fundingHash, amount: '1234', expiryMs: now + 5000 }
  report.remaining = { localAmount: '12345', remoteAmount: '23000', htlcs: [htlc] }
  const before = assessForceClose(channel, check(report), [], now)
  assert.equal(before.result, 'awaitingHtlcs')
  assert.equal(before.lastHtlcExpiryMs, htlc.expiryMs)
  assert.equal(before.ownSeverity, 'info')
  const expired = assessTlc(channel, { ...nodeChannel('ChannelReady', [pending({Outbound:'Committed'}, -windowMs * 2)]).tlcs[0] },
    null, now, windowMs)
  assert.equal(assessForceClose(channel, check(report), [expired], now).severity, 'danger')
  assert.equal(assessForceClose(channel, check(report), [], now + 5001).result, 'ownBalanceUnclaimed')
  report.remaining.remoteAmount = '0'
  assert.equal(assessForceClose(channel, check(report), [], now).result, 'ownBalanceUnclaimed')
  channel.phase = 'settled'
  report.remaining.remoteAmount = '12345'
  assert.equal(assessForceClose(channel, check(report), [], now).ownSeverity, 'warning')
})

function twoRelays() {
  const p = settledForward('htlcTimeout', 'htlcTimeout')
  const first = p.inbound
  const end = p.outbound
  const sharedFunding = '0x' + '78'.repeat(32)
  const mid = (tag: 'Inbound'|'Outbound', node: string, target: typeof first, peer: string) => {
    const channel = nodeChannel('ChannelReady', [{
      ...pending({ [tag]: 'RemoveAckConfirmed' }, -windowMs - 400), id: '0x04', payment_hash: first.tlcs[0].paymentHash,
      amount:'0x49444', forwarding_channel_id: target.channelId, forwarding_tlc_id: target.tlcs[0].id,
    }], node, 'shared', sharedFunding)
    channel.peer = peer
    channel.peerField = 'pubkey'
    channel.peerConnected = true
    channel.enabled = true
    target.tlcs[0].forwardingChannelId = channel.channelId
    target.tlcs[0].forwardingTlcId = '4'
    return channel
  }
  end.nodeId = end.nodeName = 'next'
  const out = mid('Outbound', 'observer', first, '0x02bb')
  const incoming = mid('Inbound', 'next', end, '02aa')
  const channels = [first, out, incoming, end]
  const nodes = ['observer','next'].map((nodeId,i) => ({
    nodeId, nodeName: nodeId, ok: true, error:null, channelCount: 2, chainHash: 'chain', pubkey: i ? '02bb' : '02aa',
  }))
  const checks = { ...p.checks, [checkKeyOf(out)!]:check({...p.upstream,status:'fundingLive',steps:[]}) }
  const scan = { scannedAt: now, channels, nodes }
  function read() {
    const data = buildTlcMonitorData(scan, checks, now, windowMs)
    return { data, inspection: inspectTlcSafety(scan,checks,data),
      route: data.payments.flatMap(group => group.routes).find(route => route.first.channel === first)! }
  }
  return { read, channels, out, incoming, end, checks, nodes }
}

test('a shared transfer with missing balance data stays under review, never a local refund receipt', () => {
  const { read } = twoRelays()
  const { data, inspection, route } = read()
  assert.equal(route.verdict, 'nextHopRefund')
  assert.equal(route.severity, 'info')
  assert.equal(data.payments[0].severity, 'info')
  assert.equal(route.outbound?.assessment.settledTxHash, null)
  assert.equal(inspection.verdict, 'review')
  assert.equal(inspection.paymentLevels.get(data.payments[0].hash), 'review')
  assert.deepEqual(inspection.nodes[0].findings[0].nextHopRefund,
    { node: 'next', channelId: 'down', txHash: 'outbound-receipt' })
})

test('two refunds and a removed middle transfer clear without treating the final refund as a middle receipt', () => {
  const p = twoRelays()
  p.out.offeredTlcBalance = p.incoming.receivedTlcBalance = '0x0'
  assert.deepEqual(autoOnchainChannels(p.channels), p.channels)
  const { data, inspection, route } = p.read()
  assert.deepEqual(data.payments[0].routes.map(r => r.verdict), ['endsRefunded', 'outboundRefund'])
  assert.equal(data.payments[0].severity, 'ok')
  assert.equal(inspection.verdict, 'clear')
  assert.equal(inspection.counts.endsRefundedPayments, 1)
  assert.equal(inspection.counts.findings, 0)
  assert.equal(inspection.paymentLevels.size, 0)
  assert.equal(route.nextHopRefund?.txHash, 'outbound-receipt')
  assert.equal(route.inbound?.assessment.settledTxHash, 'inbound-receipt')
  assert.equal(route.outbound?.assessment.settledTxHash, null)
  assert.equal(settlementOutcome(route.outbound!), 'unknown')
  assert.equal(settlementOutcome(data.payments[0].routes[1].inbound!), 'unknown')
  p.checks[checkKeyOf(p.end)!].report!.commitmentTxStatus = 'pending'
  assert.equal(p.read().inspection.verdict, 'review')
  p.checks[checkKeyOf(p.end)!].report!.commitmentTxStatus = 'committed'
  p.checks[checkKeyOf(p.end)!].report!.steps[0].unlocks[0].kind = 'htlcPreimage'
  const paid = p.read()
  assert.equal(paid.inspection.verdict, 'warning')
  assert.equal(paid.inspection.counts.endsRefundedPayments, 0)
  assert.equal(paid.inspection.counts.paidAtRisk, 1)
})

test('the shared channel may lock funds only for other payments with balances accounted for on both nodes', () => {
  const p = twoRelays()
  for (const [c, tag] of [[p.out, 'Outbound'], [p.incoming, 'Inbound']] as const) {
    c.tlcs.push(nodeChannel('ChannelReady', [{
      ...pending({ [tag]: 'Committed' }, windowMs * 2), payment_hash: fundingHash, id: '0xf',
    }], c.nodeId, c.channelId).tlcs[0])
  }
  p.out.offeredTlcBalance = '0x63'
  p.incoming.receivedTlcBalance = '99'
  assert.equal(p.read().route.verdict, 'endsRefunded')
  assert.equal(p.read().inspection.verdict, 'clear')
  p.incoming.receivedTlcBalance = '100'
  assert.equal(p.read().route.verdict, 'nextHopRefund')
  p.incoming.receivedTlcBalance = '99'
  p.out.tlcs[1].paymentHash = p.out.tlcs[0].paymentHash
  assert.equal(p.read().inspection.verdict, 'review')
  assert.equal(p.read().inspection.counts.endsRefundedPayments, 0)
})

function refundedWithRemovals() {
  const p = twoRelays()
  p.out.offeredTlcBalance = p.incoming.receivedTlcBalance = '0'
  const { end } = p
  end.phase = 'offchain'
  end.stateName = 'ChannelReady'
  end.initiator = null
  end.peerConnected = end.enabled = true
  end.tlcs[0].progress = 'removed'
  end.tlcs[0].code = 'RemoveAckConfirmed'
  end.tlcs[0].status = { Outbound: 'RemoveAckConfirmed' }
  end.tlcs.push(nodeChannel('ChannelReady', [{
    ...pending({ Outbound: 'Committed' }, windowMs * 2), payment_hash: fundingHash, id: '0x5',
  }]).tlcs[0])
  end.offeredTlcBalance = '99'
  p.checks[checkKeyOf(end)!] = structuredClone(p.checks[checkKeyOf(p.out)!])
  return p
}

test('a confirmed upstream refund with downstream removals is one note and keeps the off-chain outcomes unknown', () => {
  const p = refundedWithRemovals()
  assert.deepEqual(autoOnchainChannels(p.channels), p.channels)
  const { data, inspection, route } = p.read()
  const group = data.payments.find(g => g.hash === route.first.tlc.paymentHash)!
  assert.equal(group.severity, 'info')
  assert.deepEqual(group.routes.map(r => r.verdict), ['upstreamRefundRemoved', 'downstreamRemoved'])
  assert.equal(route.inbound?.assessment.settledTxHash, 'inbound-receipt')
  assert.equal(settlementOutcome(route.inbound!), 'returnedToUpstream')
  assert.deepEqual(group.routes[1].refundOrigin, {
    node: 'observer', channelId: p.channels[0].channelId, txHash: 'inbound-receipt',
  })
  for (const row of [route.outbound!, group.routes[1].inbound!, group.routes[1].outbound!]) {
    assert.equal(settlementOutcome(row), 'unknown')
    assert.equal(row.assessment.settledTxHash, null)
  }
  assert.equal(inspection.counts.upstreamRefundRemovedPayments, 1)
  assert.equal(inspection.counts.endsRefundedPayments, 0)
  assert.equal(inspection.counts.offchainCompletedPayments, 0)
  assert.equal(inspection.counts.openTlcs, 1)
  assert.equal(inspection.counts.findings, 0)
  assert.equal(inspection.verdict, 'clear')
  assert.equal(data.counts.attention, 0)
  p.end.tlcs[1].expiryMs = now - 1
  const risk = p.read().inspection
  assert.equal(risk.counts.upstreamRefundRemovedPayments, 1)
  assert.equal(risk.verdict, 'danger')
  assert.equal(risk.paymentLevels.get(fundingHash), 'danger')
})

test('pruning the last removed TLC keeps the upstream refund informational and preserves the empty lookup', () => {
  for (const otherLocks of [true, false]) {
    const p = refundedWithRemovals()
    assert.equal(p.read().route.verdict, 'upstreamRefundRemoved')
    p.end.tlcs.shift()
    if (!otherLocks) {
      p.end.tlcs = []
      p.end.offeredTlcBalance = '0x0'
    }
    p.channels.reverse()
    assert.deepEqual(autoOnchainChannels(p.channels), p.channels)
    const { route, data, inspection } = p.read()
    const group = data.payments.find(g => g.hash === route.first.tlc.paymentHash)!
    assert.equal(group.severity, 'info')
    assert.deepEqual(group.routes.map(r => r.verdict), ['upstreamRefundRemoved', 'tlcLookupEmpty'])
    const last = group.routes[1]
    assert.equal(last.outbound, null)
    assert.equal(last.downstreamChannel?.channel, p.end)
    assert.equal(last.refundOrigin?.txHash, route.inbound?.assessment.settledTxHash)
    assert.equal(last.inbound?.assessment.forwarding?.outcome, 'tlcLookupEmpty')
    assert.equal(settlementOutcome(last.inbound!), 'unknown')
    assert.equal(inspection.verdict, 'clear')
    assert.equal(inspection.counts.upstreamRefundRemovedPayments, 1)
    assert.equal(inspection.counts.emptyTlcPayments, 0)
    assert.equal(inspection.counts.findings, 0)
    assert.equal(inspection.counts.openTlcs, otherLocks ? 1 : 0)
  }
})

test('an empty terminal lookup cannot clear an unverified refund, ambiguous hop, missing trace or unexplained lock', () => {
  type Path = ReturnType<typeof refundedWithRemovals>
  const changes: ((p: Path) => void)[] = [
    p => { p.checks[checkKeyOf(p.channels[0])!].report!.commitmentTxStatus = 'pending' },
    p => { p.incoming.tlcs[0].progress = 'removing' },
    p => { p.incoming.tlcs[0].forwardingTlcId = null },
    p => { p.incoming.tlcs[0].amount = '125' },
    p => { p.incoming.peer = '02cc' },
    p => { p.incoming.receivedTlcBalance = '1' },
    p => { p.channels.pop() },
    p => { p.channels.push(structuredClone(p.end)) },
    p => { p.end.peerName = 'another monitored relay' },
    p => { p.end.outpoint = p.channels[0].outpoint },
    p => { p.end.offeredTlcBalance = null },
    p => { p.end.offeredTlcBalance = '100' },
    p => { p.end.tlcs[0].id = p.incoming.tlcs[0].forwardingTlcId! },
    p => { p.end.tlcs[0].paymentHash = p.incoming.tlcs[0].paymentHash },
    p => { p.end.tlcs[0].progress = 'removing' },
    p => { p.checks[checkKeyOf(p.end)!].checkedAt-- },
    p => { p.checks[checkKeyOf(p.end)!].status = 'error' },
    p => { p.checks[checkKeyOf(p.end)!].report!.truncated = true },
    p => { p.end.phase = 'settled'; p.checks[checkKeyOf(p.end)!].report = forwardingPair().report },
  ]
  for (const change of changes) {
    const p = refundedWithRemovals()
    p.end.tlcs.shift()
    change(p)
    const { route, inspection } = p.read()
    assert.equal(route.verdict, 'upstreamRefund', change.toString())
    assert.equal(inspection.counts.upstreamRefundRemovedPayments, 0, change.toString())
    assert.ok(inspection.nodes.some(n => n.findings.some(f => f.reason === 'upstreamRefund')), change.toString())
  }
})

test('a refund never suppresses a warning with missing, conflicting or still locked downstream evidence', () => {
  type Path = ReturnType<typeof refundedWithRemovals>
  const changes: ((p: Path) => void)[] = [
    p => { p.checks[checkKeyOf(p.channels[0])!].report!.commitmentTxStatus = 'pending' },
    p => { p.checks[checkKeyOf(p.channels[0])!].checkedAt-- },
    p => { p.checks[checkKeyOf(p.end)!].report!.truncated = true },
    p => { p.checks[checkKeyOf(p.end)!].status = 'error' },
    p => { p.checks[checkKeyOf(p.end)!].checkedAt-- },
    p => { p.checks[checkKeyOf(p.end)!].report!.status = 'settling' },
    p => { p.end.phase = 'stale' },
    p => { p.out.tlcs[0].progress = 'removing' },
    p => { p.incoming.tlcs[0].progress = 'active' },
    p => { p.end.tlcs[0].progress = 'removing' },
    p => { p.end.tlcs[0].amount = '9999999' },
    p => { p.end.tlcs[0].expiryMs = p.incoming.tlcs[0].expiryMs },
    p => { p.end.tlcs[1].paymentHash = p.end.tlcs[0].paymentHash },
    p => { p.end.offeredTlcBalance = '100' },
    p => { p.end.offeredTlcBalance = null },
    p => { p.incoming.receivedTlcBalance = '1' },
    p => { p.out.offeredTlcBalance = null },
    p => { p.incoming.peer = '02cc' },
    p => { p.incoming.tlcs[0].amount = '10' },
    p => { p.incoming.tlcs[0].expiryMs!++ },
    p => { p.incoming.tlcs = [] },
    p => { p.channels.push(structuredClone(p.end)) },
    p => { p.end.tlcs[0].forwardingTlcId = '123' },
    p => { p.out.peerName = 'next'; p.channels.splice(2) },
    p => { p.channels.splice(2) },
  ]
  for (const change of changes) {
    const p = refundedWithRemovals()
    change(p)
    const { route, inspection } = p.read()
    assert.equal(route.verdict, 'upstreamRefund', change.toString())
    assert.equal(inspection.counts.upstreamRefundRemovedPayments, 0, change.toString())
    assert.ok(inspection.nodes.some(n => n.findings.some(f => f.reason === 'upstreamRefund')), change.toString())
  }
})

function clearedMiddle() {
  const p = twoRelays()
  const first = p.channels[0]
  first.phase = 'offchain'
  first.stateName = 'ChannelReady'
  first.initiator = null
  first.tlcs[0].progress = 'removed'
  first.tlcs[0].code = 'RemoveAckConfirmed'
  p.end.tlcs[0].forwardingTlcId = '0x04'
  p.end.tlcs[0].code = 'RemoteRemoved'
  p.end.tlcs[0].progress = 'removing'
  p.incoming.tlcs = []
  p.out.tlcs = []
  for (const channel of [first, p.incoming, p.out]) {
    channel.offeredTlcBalance = '0x0'
    channel.receivedTlcBalance = '0'
  }
  p.checks[checkKeyOf(first)!] = structuredClone(p.checks[checkKeyOf(p.out)!])
  return { ...p, first }
}

test('a unique cleared intermediate TLC and a final timeout end forwarding without inventing a local refund', () => {
  const p = clearedMiddle()
  assert.deepEqual(autoOnchainChannels(p.channels), p.channels)
  const { data, route, inspection } = p.read()
  assert.equal(data.tlcRows.length, 2)
  assert.equal(data.counts.tlcOpen, 0)
  assert.equal(data.payments[0].severity, 'ok')
  assert.deepEqual(data.payments[0].routes.map(r => r.verdict), ['forwardingEnded', 'outboundRefund'])
  assert.equal(route.outbound, null)
  assert.equal(route.first.assessment.forwarding?.outcome, 'forwardingEnded')
  assert.equal(settlementOutcome(route.first), 'unknown')
  assert.equal(route.first.assessment.settledTxHash, null)
  assert.deepEqual(route.nextHopRefund, { node: 'next', channelId: 'down', txHash: 'outbound-receipt' })
  assert.equal(inspection.verdict, 'clear')
  assert.equal(inspection.counts.findings, 0)
  assert.equal(inspection.paymentLevels.size, 0)
})

test('missing or conflicting links, balances, or chain evidence keep cleared forwards under review', () => {
  type Case = ReturnType<typeof clearedMiddle>
  const changes: ((p: Case) => void)[] = [
    p => { p.first.tlcs[0].progress = 'removing' },
    p => { Object.assign(p.nodes[0], { incompleteChannels: 1 }) },
    p => { p.first.tlcs[0].id = '' },
    p => { p.first.receivedTlcBalance = '0x1' },
    p => { p.first.tlcs[0].amount = '1' },
    p => { p.first.tlcs[0].expiryMs = p.end.tlcs[0].expiryMs },
    p => { p.first.tlcs[0].forwardingTlcId = null },
    p => { p.end.tlcs[0].forwardingTlcId = '5' },
    p => { p.end.tlcs[0].paymentHash = closeHash },
    p => { p.out.peer = '02cc' },
    p => { p.incoming.peer = null },
    p => { p.incoming.offeredTlcBalance = null },
    p => { p.out.receivedTlcBalance = '0x1' },
    p => { p.out.phase = 'stale' },
    p => { p.incoming.tlcs.push({ ...p.first.tlcs[0], id: '4', paymentHash: fundingHash }) },
    p => { p.out.outpoint!.index++ },
    p => { p.end.chainHash = 'other' },
    p => { p.end.isUdt = true },
    p => { p.channels.push(structuredClone(p.incoming)) },
    p => { p.first.tlcs.push({ ...p.first.tlcs[0], id: '8', paymentHash: fundingHash }) },
    p => { p.end.tlcs.push({ ...p.end.tlcs[0], id: '9' }) },
    p => { delete p.checks[checkKeyOf(p.end)!] },
    p => { p.checks[checkKeyOf(p.first)!].checkedAt-- },
    p => { p.checks[checkKeyOf(p.out)!].status = 'error' },
    p => { p.checks[checkKeyOf(p.out)!].report!.status = 'settled' },
    p => { p.checks[checkKeyOf(p.end)!].checkedAt-- },
    p => { p.checks[checkKeyOf(p.end)!].report!.truncated = true },
    p => { p.checks[checkKeyOf(p.end)!].report!.commitmentTxStatus = 'pending' },
    p => { p.checks[checkKeyOf(p.end)!].report!.steps[0].unlocks = [] },
  ]
  for (const change of changes) {
    const p = clearedMiddle()
    change(p)
    const { data, inspection } = p.read()
    assert.ok(data.payments.every(group => group.routes.every(r => r.verdict !== 'forwardingEnded')), change.toString())
    assert.notEqual(inspection.verdict, 'clear', change.toString())
  }
})

test('a downstream preimage with a missing intermediate TLC still flags paid-unverified risk', () => {
  const p = clearedMiddle()
  p.checks[checkKeyOf(p.end)!].report!.steps[0].unlocks[0].kind = 'htlcPreimage'
  const { data, inspection } = p.read()
  assert.equal(data.payments[0].routes[0].verdict, 'paidUnverified')
  assert.equal(inspection.verdict, 'warning')
  assert.equal(inspection.counts.paidAtRisk, 1)
  assert.equal(inspection.paymentLevels.get(data.payments[0].hash), 'warning')
})

test('a shared hash cannot suppress a warning for a different, stale, active or ambiguous transfer', () => {
  for (const change of [
    (p: ReturnType<typeof twoRelays>) => { p.incoming.tlcs[0].amount = '0x99' },
    (p: ReturnType<typeof twoRelays>) => { p.incoming.tlcs[0].expiryMs!++ },
    (p: ReturnType<typeof twoRelays>) => { p.incoming.tlcs[0].id = '5' },
    (p: ReturnType<typeof twoRelays>) => { p.out.tlcs[0].progress = 'active' },
    (p: ReturnType<typeof twoRelays>) => { p.incoming.peer = '02cc' },
    (p: ReturnType<typeof twoRelays>) => { p.incoming.chainHash = 'other' },
    (p: ReturnType<typeof twoRelays>) => { p.incoming.outpoint!.index++ },
    (p: ReturnType<typeof twoRelays>) => { p.incoming.channelId = 'other' },
    (p: ReturnType<typeof twoRelays>) => { p.channels.push(structuredClone(p.incoming)) },
    (p: ReturnType<typeof twoRelays>) => { p.checks[checkKeyOf(p.end)!].checkedAt-- },
    (p: ReturnType<typeof twoRelays>) => { p.checks[checkKeyOf(p.end)!].report!.steps[0].unlocks[0].kind = 'htlcPreimage' },
  ]) {
    const p = twoRelays()
    change(p)
    assert.equal(p.read().route.verdict, 'upstreamRefund', change.toString())
  }
})

function settledWithBalanceHistory() {
  const { inbound, outbound, channels, upstream } = settledForward('htlcTimeout', 'htlcTimeout')
  const hash = (n: number) => '0x' + String(n).repeat(64)
  const chainHash = hash(1)
  inbound.channelId = outbound.tlcs[0].forwardingChannelId = hash(2)
  outbound.channelId = inbound.tlcs[0].forwardingChannelId = hash(3)
  inbound.chainHash = outbound.chainHash = chainHash
  upstream.steps[0].txHash = hash(4)
  const node = { nodeId: 'observer', nodeName: 'observer', ok: true, error: null, chainHash, channelCount: 2 }
  const scan = { nodes: [node], channels, scannedAt: now }
  const local = 9007199254740993n, remote = 7000000000n, reserve = 10000000000n
  outbound.localBalance = local.toString()
  outbound.remoteBalance = remote.toString()
  outbound.receivedTlcBalance = '0'
  const live: CommitmentSettlementReport = { ...upstream, status: 'fundingLive', steps: [], commitmentTxHash: null }
  const checks = { [checkKeyOf(inbound)!]: check(upstream), [checkKeyOf(outbound)!]: check(live) }
  const history: BalanceSample[] = []
  function read() {
    const data = buildTlcMonitorData(scan, checks, now, windowMs, history)
    return { route: data.payments[0].routes[0], inspection: inspectTlcSafety(scan, checks, data), data }
  }
  outbound.phase = 'offchain'
  outbound.offeredTlcBalance = outbound.tlcs[0].amount
  history.push(...observeBalances(read().data.payments, now - 6 * 3600000))
  outbound.offeredTlcBalance = '0x0'
  outbound.tlcs[0].progress = 'removed'
  outbound.tlcs[0].code = 'RemoveAckConfirmed'
  history.push(...observeBalances(read().data.payments, now - 4 * 3600000))
  outbound.phase = 'settled'
  const first = { txHash: hash(5), timestamp: now - 2000, parsed: true, revocation: false,
    htlcs: [], localAmount: String(local + reserve), remoteAmount: String(remote + reserve) }
  const close: CommitmentSettlementReport = {
    ...upstream, commitmentTimestamp: now - 3600000, steps: [
      { ...first, unlocks: [{ kind: 'remoteBalance', amount: first.remoteAmount, htlc: null }] },
      { ...first, txHash: hash(6), timestamp: now - 1000, remoteAmount: '0',
        unlocks: [{ kind: 'localBalance', amount: first.localAmount, htlc: null }] },
    ],
  }
  checks[checkKeyOf(outbound)!] = check(close)
  return { read, scan, history, close, outbound, inbound, upstream, checks }
}

test('a verified refund and balanced force close retain both observation times and the balance claim, never a TLC receipt', () => {
  const p = settledWithBalanceHistory()
  const { route, inspection } = p.read()
  assert.equal(route.verdict, 'upstreamRefundSettled')
  assert.equal(route.severity, 'info')
  assert.equal(inspection.verdict, 'clear')
  assert.equal(inspection.counts.upstreamRefundSettledPayments, 1)
  assert.equal(route.settledBalance?.committedAtMs, p.history[0].scannedAtMs)
  assert.equal(route.settledBalance?.removedAtMs, p.history[1].scannedAtMs)
  assert.equal(route.settledBalance?.localClaimTxHash, p.close.steps[1].txHash)
  assert.equal(route.settledBalance?.localBalance, '9007199254740993')
  assert.equal(settlementOutcome(route.outbound!), 'unknown')
  assert.equal(route.outbound?.assessment.settledTxHash, null)
  p.outbound.initiator = 'local'
  assert.equal(p.read().route.verdict, 'upstreamRefund')
  for (const step of p.close.steps) {
    ;[step.localAmount, step.remoteAmount] = [step.remoteAmount, step.localAmount]
    step.unlocks[0].kind = step.unlocks[0].kind === 'localBalance' ? 'remoteBalance' : 'localBalance'
  }
  assert.equal(p.read().route.verdict, 'upstreamRefundSettled')
})

test('a closed channel cannot clear a refunded forward with missing, inconsistent or ambiguous evidence', () => {
  const cases: ((p: ReturnType<typeof settledWithBalanceHistory>) => void)[] = [
    p => { p.history.pop() },
    p => { p.history.shift() },
    p => { p.history.push({ ...p.history[0], local: '1' }) },
    p => { p.history[1].key = 'another-payment' },
    p => { p.history[0].scannedAtMs -= 31 * 86400000 },
    p => { p.history[1].scannedAtMs = p.history[0].scannedAtMs },
    p => { p.history[1].scannedAtMs = now - 100 },
    p => { p.history[1].local = '9007199254740992' },
    p => { p.history[0].remote = '1' },
    p => { p.history[0].offered = '1' },
    p => { p.history[1].received = '1' },
    p => { p.outbound.localBalance = '9007199254740992' },
    p => { p.outbound.offeredTlcBalance = '1' },
    p => { p.outbound.tlcs[0].expiryMs! += 1 },
    p => { p.outbound.tlcs[0].code = 'RemoteRemoved' },
    p => { p.outbound.isUdt = true },
    p => { p.outbound.initiator = null },
    p => { p.outbound.phase = 'settling' },
    p => { p.checks[checkKeyOf(p.outbound)!].checkedAt-- },
    p => { p.upstream.truncated = true },
    p => { p.close.truncated = true },
    p => { p.close.steps[0].revocation = true },
    p => { p.close.steps[1].timestamp = null },
    p => { p.close.steps[0].parsed = false },
    p => { p.close.commitmentTxStatus = 'pending' },
    p => { p.close.remaining = { localAmount: '0', remoteAmount: '0', htlcs: [] } },
    p => { p.close.steps[0].htlcs.push(p.upstream.steps[0].htlcs[0]) },
    p => { p.close.steps[1].unlocks[0].kind = 'htlcPreimage' },
    p => {
      const previous = structuredClone(p.upstream)
      previous.steps[0].unlocks[0].kind = 'htlcPreimage'
      p.checks[p.inbound.chainHash + '|other:0'] = check(previous)
    },
    p => { p.close.steps.pop() },
    p => { p.close.steps[0].unlocks[0].amount = '5' },
    p => { p.close.steps[0].remoteAmount = p.close.steps[0].unlocks[0].amount = '17000000001' },
    p => { p.scan.nodes[0].ok = false },
  ]
  for (const mutate of cases) {
    const p = settledWithBalanceHistory()
    mutate(p)
    const { inspection, route } = p.read()
    assert.equal(route.verdict, 'upstreamRefund', mutate.toString())
    assert.equal(inspection.counts.upstreamRefundSettledPayments, 0, mutate.toString())
    assert.ok(inspection.nodes[0].findings.some(f => f.reason === 'upstreamRefund'), mutate.toString())
  }
})
