import assert from 'node:assert/strict'
import test from 'node:test'
import { buildNotification, sendDiscord } from '../cli/discord'
import { compareNodeStatus, lastDeliveredRun } from '../cli/discordHistory'

const mockWebhook = 'https://discord.com/api/webhooks/123456789/mock-token?thread_id=123'
const success = { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success', GITHUB_RUN_ID: '123', GITHUB_REPOSITORY: 'owner/repo' }
const failure = { ...success, CHECK_EXIT_CODE: '4', CHECK_OUTCOME: 'failure' }
const ping = '<@802020984097734656>'

function report() {
  return {
    schemaVersion: 1, command: 'check', status: 'complete', verdict: 'clear',
    counts: { nodes: 1, failedNodes: 0, incompleteNodes: 0, checkedChannels: 2, tlcs: 3, openTlcs: 2,
      payments: 2, paidAtRisk: 0, possibleLoss: 0, findings: 0 },
    nodes: [{ node: 'relay', verdict: 'clear', channels: 2, checkedChannels: 2, complete: true, findings: [], findingCount: 0 }],
    nodeErrors: [], peerErrors: [], onchain: { mode: 'all', selectedChannels: 2, issues: [] },
  }
}

async function capture(notification: Awaited<ReturnType<typeof buildNotification>>) {
  let body = ''
  await sendDiscord(mockWebhook, notification, async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.searchParams.get('wait'), 'true')
    assert.equal(url.searchParams.get('thread_id'), '123')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual(init?.headers, { 'content-type': 'application/json' })
    body = String(init?.body)
    return new Response('{}', { status: 200 })
  })
  return JSON.parse(body)
}

test('Discord confirms a complete and clear inspection without mentioning anyone', async () => {
  const data = report()
  data.nodes[0].node = '@everyone <@123> https://private.example'
  const notification = await buildNotification(JSON.stringify(data), success)
  const payload = await capture(notification)
  assert.equal(notification.alert, false)
  assert.deepEqual(payload.allowed_mentions, { parse: [] })
  assert.match(payload.content, /巡检正常/)
  assert.match(payload.content, /节点 1\/1/)
  assert.match(payload.content, /未结 TLC 2\/3/)
  assert.match(payload.content, /github.com\/owner\/repo\/actions\/runs\/123/)
  assert.doesNotMatch(payload.content, /@|private.example|mock-token/)
})

test('Discord mentions exactly the requested user for risks and incomplete inspections', async () => {
  for (const verdict of ['danger', 'warning', 'incomplete']) {
    const data = report()
    data.verdict = verdict
    const finding = { level: verdict, reason: 'peerDisconnected', paymentHash: '@everyone', channelId: '<@123>' }
    const raw = JSON.stringify({
      ...data, counts: { ...data.counts, findings: 1 },
      nodes: [{ ...data.nodes[0], verdict, findingCount: 1, findings: [finding] }],
    })
    const notification = await buildNotification(raw, failure)
    const payload = await capture(notification)
    assert.equal(notification.alert, true)
    assert.deepEqual(payload.allowed_mentions, { parse: [], users: ['802020984097734656'] })
    assert.equal(payload.content.split(ping).length, 2)
    assert.match(payload.content, /未结 TLC 的对端未连接/)
    assert.doesNotMatch(payload.content, /@everyone|<@123>/)
  }
})

test('an unreachable node exposes only a safe RPC error and no misleading zero-loss count', async () => {
  const data = report()
  const failed = {
    ...data, status: 'failed', verdict: 'incomplete',
    counts: { ...data.counts, failedNodes: 1, incompleteNodes: 1, findings: 1 },
    nodes: [{ ...data.nodes[0], complete: false, verdict: 'incomplete', findingCount: 1,
      findings: [{ level: 'incomplete', reason: 'nodeFailed' }] }],
  }
  for (const error of ['node_info: HTTP 401', 'node_info: private body']) {
    const raw = JSON.stringify({ ...failed, nodeErrors: [{ node: 'relay', error }] })
    const notification = await buildNotification(raw, { ...failure, CHECK_EXIT_CODE: '1' })
    assert.equal(notification.alert, true)
    assert.match(notification.content, /无法判断 TLC 风险/)
    assert.doesNotMatch(notification.content, /疑似亏损 0|private body/)
    assert.equal(notification.content.includes('HTTP 401'), error.endsWith('401'))
  }
})

test('invalid input, failed setup, timeout and contradictory reports never send a healthy message', async () => {
  const clear = JSON.stringify(report())
  const attempts = [
    buildNotification('not JSON', success),
    buildNotification('{"status":"complete","verdict":"clear"}', success),
    buildNotification('', { CHECK_EXIT_CODE: '1', CHECK_OUTCOME: 'failure' }),
    buildNotification('', { CHECK_EXIT_CODE: '2', CHECK_OUTCOME: 'failure' }),
    buildNotification('', { CHECK_OUTCOME: 'skipped' }),
    buildNotification('', { CHECK_OUTCOME: 'failure' }),
    buildNotification(clear, failure),
    buildNotification(clear, { ...success, CHECK_OUTCOME: 'failure' }),
    buildNotification(JSON.stringify({ ...report(), status: 'partial' }), success),
    buildNotification(JSON.stringify({ ...report(), status: 'failed' }), success),
    buildNotification(JSON.stringify({ ...report(), counts: { ...report().counts, possibleLoss: 1 } }), success),
    buildNotification(JSON.stringify({ ...report(), nodeErrors: [{ node: 'relay', error: 'sensitive error' }] }), success),
    buildNotification(JSON.stringify({ ...report(), nodes: [] }), success),
  ]
  for (const notification of await Promise.all(attempts)) {
    assert.equal(notification.alert, true)
    assert.ok(notification.content.includes(ping))
    assert.doesNotMatch(notification.content, /正常|sensitive error/)
  }
})

test('long reports send every hash, highest risk first, with just one mention across pages', async () => {
  const data = report()
  const hash = '0x' + 'aa'.repeat(32)
  const findings = Array.from({ length: 75 }, (_, i) => ({
    level: 'warning', reason: 'peerDisconnected', paymentHash: '0x' + i.toString(16).padStart(64, '0'), channelId: hash, expiryMs: 1796458238000,
  }))
  findings.push({ ...findings[0], paymentHash: hash, level: 'danger', reason: 'mismatch' })
  const raw = JSON.stringify({
    ...data, verdict: 'danger', counts: { ...data.counts, findings: findings.length, possibleLoss: 1, paidAtRisk: 1 },
    nodes: [{ ...data.nodes[0], findings, findingCount: findings.length, verdict: 'danger' }],
  })
  const notice = await buildNotification(raw, failure)
  const pages: string[] = []
  await sendDiscord(mockWebhook, notice, async (_, init) => {
    const body = JSON.parse(String(init?.body))
    assert.deepEqual(body.allowed_mentions, pages.length ? { parse: [] } : { parse: [], users: ['802020984097734656'] })
    assert.ok(body.content.length <= 2000)
    pages.push(body.content)
    return new Response(null, { status: 204 })
  })
  const content = pages.join('\n')
  assert.ok(pages.length > 1 && pages[0].includes(hash))
  assert.equal(content.split(ping).length, 2)
  for (const finding of findings) assert.ok(content.includes(finding.paymentHash))
  assert.doesNotMatch(content, /项未显示/)
  assert.ok(content.indexOf('下游已领，上游已退回') < content.indexOf('未结 TLC 的对端未连接'))
  assert.match(content, /<t:1796458238:f>/)
  assert.match(content, /actions\/runs\/123/)
})

test('Discord retries a short rate limit once and fails on rejection or an unsafe destination', async () => {
  const notification = await buildNotification('', failure)
  let attempts = 0
  await sendDiscord(mockWebhook, notification, async () => {
    if (attempts++ === 0) return Response.json({ retry_after: 0.001 }, { status: 429 })
    return new Response(null, { status: 204 })
  })
  assert.equal(attempts, 2)
  attempts = 0
  await assert.rejects(sendDiscord(mockWebhook, notification, async () => {
    attempts++
    return new Response(null, { status: 429, headers: { 'retry-after': '0' } })
  }), /rejected/)
  assert.equal(attempts, 2)
  await assert.rejects(sendDiscord(mockWebhook, notification, async () =>
    new Response('private error', { status: 401 })), /rejected/)
  for (const url of ['http://discord.com/api/webhooks/123/x', 'https://discord.com.invalid/api/webhooks/123/x',
    'https://discord.com/other', 'https://user:pass@discord.com/api/webhooks/123/x']) {
    await assert.rejects(sendDiscord(url, notification, async () => assert.fail('unexpected request')), /Invalid Discord/)
  }
})

test('review-only CI expands each distinct full hash without pinging or declaring the node clear', async () => {
  const data = report()
  const findings = ['ab','cd','ab'].map(prefix => ({
    level: 'review', reason: 'unmatched', paymentHash: '0x' + prefix.repeat(32),
  }))
  const review = {
    ...data, verdict: 'review', counts: { ...data.counts, findings: 3, awaitingHtlcs: 1,
      distantInboundDisconnects: 8, possibleTlcWaits: 7 },
    nodes: [{ ...data.nodes[0], verdict: 'review', findingCount: 3, findings }],
  }
  const notification = await buildNotification(JSON.stringify(review), success)
  assert.equal((await buildNotification(JSON.stringify(review), failure)).alert, false)
  const payload = await capture(notification)
  assert.equal(notification.alert, false)
  assert.deepEqual(payload.allowed_mentions, { parse: [] })
  assert.match(payload.content, /🟡.*待核实/)
  assert.match(payload.content, /ℹ️ 提示/)
  assert.match(payload.content, /等待未到期 HTLC/)
  assert.match(payload.content, /8 笔入站 TLC 对端断连/)
  assert.match(payload.content, /7 条强关通道疑似等待 TLC 到期/)
  assert.equal(payload.content.match(/转发未匹配/g)?.length, 2)
  for (const f of findings) assert.equal(payload.content.split(f.paymentHash).length, 2)
  assert.match(payload.content, /涉及 2 个 Payment Hash/)
  assert.doesNotMatch(payload.content, /正常|@/)
  for (const bad of [
    { ...review, counts: { ...review.counts, findings: 1 } },
    { ...review, counts: { ...review.counts, paidAtRisk: 1 } },
    { ...review, status: 'partial' },
    { ...review, nodes: [{ ...review.nodes[0], complete: false }] },
  ]) {
    assert.equal((await buildNotification(JSON.stringify(bad), success)).alert, true)
  }
  for (const step of ['ARCHIVE_OUTCOME','UPLOAD_OUTCOME']) {
    const failed = await buildNotification(JSON.stringify(review), { ...success, [step]: 'failure' })
    assert.ok(failed.alert && failed.content.includes(ping))
    assert.match(failed.content, /保存失败/)
  }
})

test('a suspected loss takes priority over an incomplete scan and ordinary funding risks', async () => {
  for (const reason of ['mismatch', 'paidUnverified']) {
    const data = report()
    const raw = JSON.stringify({
      ...data, status: 'partial', verdict: 'danger',
      counts: { ...data.counts, findings: 2, paidAtRisk: 1, incompleteNodes: 1 },
      nodes: [{ ...data.nodes[0], verdict: 'danger', complete: false, findingCount: 2,
        findings: [{ level: 'incomplete', reason: 'nodeFailed' }, { level: 'danger', reason }] }],
    })
    const notification = await buildNotification(raw, { ...failure, CHECK_EXIT_CODE: '3' })
    assert.equal(notification.content.startsWith(reason === 'mismatch' ? '🔴' : '🟠'), true)
    assert.ok(notification.alert && notification.content.includes(ping))
    assert.match(notification.content, /数据不完整/)
  }
})

function relayEvidence() {
  const hash = (n: number) => '0x' + n.toString(16).padStart(64, '0')
  const base = report()
  const channel = (i: number, peerName: string | null = null) => ({
    channelId: hash(i), found: true, source: i === 2 ? 'forwarding' : 'tlc',
    lookupEmpty: i === 2, noMatchingLock: i === 2, peerName, stateName: i === 2 ? 'ChannelReady' : 'Closed',
    onchain: { status: 'done', channelStatus: i === 2 ? 'fundingLive' : 'settled',
      fundingOutpoint: { txHash: hash(i + 50), index: 0 } },
  })
  const leg = (i: number, direction: string, next: number) => ({
    channelId: hash(i), direction, tlcId: String(i), forwardingChannelId: hash(next), forwardingTlcId: '0x' + next,
    offchain: { status: i === 2 ? 'RemoveAckConfirmed' : i === 1 ? 'LocalRemoved' : 'RemoteRemoved' },
    displayAmount: 4 - i + ' CKB', expiryMs: Date.UTC(2026, 11, 21, 12 - i * 4),
    onchain: { status: 'done', channelStatus: 'settled', settlementTxHash: hash(i + 100),
      outcome: i === 1 ? 'returnedToUpstream' : i === 3 ? 'refundedToUs' : 'unknown' },
  })
  const chainHash = '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606'
  const paymentHash = hash(200)
  const finding = { level: 'review', reason: 'unmatched', paymentHash, channelId: hash(1) }
  const nodes = [{ ...base.nodes[0], node: 'relay-2', verdict: 'review', findings: [finding], findingCount: 1 },
    { ...base.nodes[0], node: 'relay-1' }]
  const routes = [
    { node: 'relay-1', chainHash, upstreamChannel: channel(2, 'relay-2'), downstreamChannel: channel(3),
      inbound: null, outbound: leg(3, 'outbound', 2) },
    { node: 'relay-2', chainHash, upstreamChannel: channel(1), downstreamChannel: channel(2, 'relay-1'),
      inbound: leg(1, 'inbound', 2), outbound: null },
  ]
  const current = {
    ...base, scannedAtMs: 2000, verdict: 'review', nodes, counts: { ...base.counts, nodes: 2, findings: 1 },
    payments: [{ paymentHash, routes }], forceCloses: [],
  }
  const previous = { ...current, scannedAtMs: 1000, payments: [{ paymentHash, routes: [
    { ...routes[0], inbound: leg(2, 'inbound', 3) }, { ...routes[1], outbound: leg(2, 'outbound', 1) },
  ] }] }
  return { current, previous, hash }
}

test('three-hop Discord path uses prior per-side status and expiry only for an exact empty lookup', async () => {
  const { historyLookup } = await import('../cli/discordHistory')
  const { current, previous, hash } = relayEvidence()
  const before = await buildNotification(JSON.stringify(current), success)
  assert.match(before.content, /查询为空/)
  assert.match(before.content, /到期未知/)
  assert.doesNotMatch(before.content, /RemoveAckConfirmed/)
  const lookup = historyLookup(current)
  assert.equal(lookup.pending.size, 2)
  lookup.apply(previous)
  assert.equal(lookup.pending.size, 0)
  const notice = await buildNotification(JSON.stringify(current), success)
  assert.equal(notice.alert, false)
  assert.ok(notice.content.includes(hash(200)))
  assert.match(notice.content, /上游 ─+→ 02 ─+→ 01 ─+→ 下游/)
  assert.match(notice.content, /16:00:00 +12:00:00 +08:00:00/)
  assert.match(notice.content, /02 出站 查询为空（历史 RemoveAckConfirmed）.*01 入站 查询为空（历史 RemoveAckConfirmed）/)
  assert.match(notice.content, /本笔未见锁定/)
  assert.match(notice.content, /到期间隔 4h \/ 4h/)
  assert.match(notice.content, /链下收付未知/)
  assert.ok(notice.content.includes('pudge.explorer.nervos.org/transaction/' + hash(101)))
  assert.ok(notice.content.includes('pudge.explorer.nervos.org/transaction/' + hash(103)))
})

test('history and route diagrams reject conflicting references and do not expose unchecked RPC text', async () => {
  const { historyLookup } = await import('../cli/discordHistory')
  for (const mutation of ['wrong id','wrong funding','wrong chain','ambiguous','future']) {
    const { current, previous, hash } = relayEvidence()
    const lookup = historyLookup(current)
    const old = structuredClone(previous)
    const r = old.payments[0].routes[0]
    if (mutation === 'wrong id') r.inbound.forwardingTlcId = '0x8'
    if (mutation === 'wrong funding') r.upstreamChannel.onchain.fundingOutpoint.txHash = hash(55)
    if (mutation === 'wrong chain') r.chainHash = hash(22)
    if (mutation === 'ambiguous') old.payments[0].routes.push(r)
    if (mutation === 'future') old.scannedAtMs = current.scannedAtMs
    lookup.apply(old)
    assert.equal('previous' in current.payments[0].routes[0], false)
  }
  const { current, hash } = relayEvidence()
  const r = current.payments[0].routes[0]
  r.upstreamChannel.onchain.fundingOutpoint.txHash = hash(98)
  r.outbound.offchain.status = '@everyone'
  r.outbound.displayAmount = 'https://private.example'
  r.outbound.onchain.settlementTxHash = '<@123>'
  const notice = await buildNotification(JSON.stringify(current), success)
  assert.doesNotMatch(notice.content, /@|private.example|02 ─+→ 01/)
  assert.match(notice.content, /状态未知/)
})

test('a channel alert distinguishes linked payments and a closure without any TLC', async () => {
  const { current, hash } = relayEvidence()
  const node = current.nodes[0]
  const close = { node: node.node, channelId: hash(4), paymentHashes: [], channelPhase: 'forceClosing',
    commitmentTxHash: hash(100), chainHash: current.payments[0].routes[0].chainHash, result: 'cooperativeOnchain' }
  const data = { ...current, verdict: 'warning', forceCloses: [close],
    nodes: [{ ...node, findings: [{ level: 'warning', reason: 'chainConflict', channelId: hash(4) }] }, current.nodes[1]] }
  const notice = await buildNotification(JSON.stringify(data), failure)
  assert.ok(notice.alert)
  assert.match(notice.content, /等待关闭交易确认.*链上协商关闭.*本轮未见关联 TLC/)
  assert.ok(!notice.content.includes(hash(200)))
  const related = { ...data, forceCloses: [{ ...close, paymentHashes: [hash(200)] }] }
  const other = await buildNotification(JSON.stringify(related), failure)
  assert.ok(other.content.includes(hash(200)))
  assert.match(other.content, /关联通道/)
})

test('only the last completed main attempt with a confirmed Discord delivery can suppress an alert', () => {
  const env = { GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ID: '3', GITHUB_RUN_ATTEMPT: '1' }
  const run = (id: number) => ({ id, run_attempt: 1, updated_at: String(id), status: 'completed' })
  const requests: string[] = []
  let conclusion = 'failure'
  const api = (path: string) => {
    requests.push(path)
    if (path.startsWith('/workflows/')) return Buffer.from(JSON.stringify({ workflow_runs: [run(1), run(3), run(2)] }))
    if (path === '/runs/3/attempts/1') return Buffer.from(JSON.stringify(run(3)))
    return Buffer.from(JSON.stringify({ jobs: [{ steps: [{ name: '发送 Discord 巡检结果', conclusion }] }] }))
  }
  assert.equal(lastDeliveredRun(api, { ...env, GITHUB_REF: 'refs/heads/dev' }), undefined)
  assert.equal(requests.length, 0)
  assert.equal(lastDeliveredRun(api, env), undefined)
  assert.equal(requests.at(-1), '/runs/2/attempts/1/jobs')
  assert.equal(requests.length, 2)
  conclusion = 'success'
  assert.equal(lastDeliveredRun(api, env)?.id, 2)
  assert.equal(lastDeliveredRun(api, { ...env, GITHUB_RUN_ATTEMPT: '2' })?.id, 3)
  assert.equal(requests.at(-1), '/runs/3/attempts/1/jobs')
})

function offlineReport(minutesLeft: number) {
  const { current, hash } = relayEvidence()
  const payment = current.payments[0]
  const route = payment.routes[1]
  const leg = route.inbound!
  const scannedAtMs = leg.expiryMs - minutesLeft * 60_000
  leg.onchain = { status: 'done', channelStatus: 'fundingLive', outcome: 'unknown',
    fundingOutpoint: { txHash: hash(50), index: 0 } }
  const finding = { level: 'warning', reason: 'peerDisconnected', nodeStatus: 'peerOffline',
    paymentHash: payment.paymentHash, channelId: hash(1), direction: 'inbound', tlcId: '1', expiryMs: leg.expiryMs }
  const node = { ...current.nodes[0], verdict: 'warning', findings: [finding, ...current.nodes[0].findings], findingCount: 2 }
  return { ...current, verdict: 'warning', nodes: [node, current.nodes[1]], counts: { ...current.counts, findings: 2 },
    scannedAtMs, assessedAtMs: scannedAtMs, windowMinutes: 160 }
}

test('only the same delivered node warning stays quiet, escalation and recurrence ping once', async () => {
  const env = { ...success, CHECK_EXIT_CODE: '4' }
  for (const [before, after, alert] of [[200, 195, false], [195, 150, true], [150, 1, false], [1, 0, true], [0, -240, false]] as const) {
    const current = offlineReport(after)
    compareNodeStatus(current, offlineReport(before))
    const notice = await buildNotification(JSON.stringify(current), env)
    const payload = await capture(notice)
    assert.equal(notice.alert, alert)
    assert.match(payload.content, alert ? /节点异常升级/ : /持续节点异常/)
    assert.match(payload.content, /转发未匹配/)
    assert.equal(payload.content.includes(ping), alert)
    assert.deepEqual(payload.allowed_mentions.users, alert ? ['802020984097734656'] : undefined)
  }
  for (const mutate of [
    r => r.nodes[0].node = 'other',
    r => r.nodes[0].findings[0].tlcId = '3',
    r => r.nodes[0].findings[0].paymentHash = r.nodes[0].findings[0].channelId,
    r => r.nodes[0].findings[0].direction = 'outbound',
    r => r.payments[0].routes[1].inbound.onchain.fundingOutpoint.index++,
    r => r.payments[0].routes[1].chainHash = r.nodes[0].findings[0].channelId,
    r => r.status = 'partial',
    r => r.nodes[0].complete = false,
    r => r.scannedAtMs += 300_000,
  ]) {
    const current = offlineReport(-2)
    const previous = offlineReport(-1)
    mutate(previous)
    compareNodeStatus(current, previous)
    assert.equal((await buildNotification(JSON.stringify(current), env)).alert, true, mutate.toString())
  }
})

test('recurring node issues never silence financial risk, incomplete checks or archive failures', async () => {
  const env = { ...success, CHECK_EXIT_CODE: '4' }
  const current = offlineReport(-2)
  compareNodeStatus(current, offlineReport(-1))
  for (const reason of ['paidUnverified', 'nearThreshold', 'settlementNotStarted', 'ownBalanceUnclaimed', 'chainConflict', 'amountShortfall']) {
    const mixed = structuredClone(current)
    Object.assign(mixed.nodes[0].findings[1], { level: 'warning', reason, statusChange: 'ongoing', nodeStatus: 'peerOffline' })
    const notice = await buildNotification(JSON.stringify(mixed), env)
    assert.ok(notice.alert && notice.content.includes(ping))
    assert.match(notice.content, /资金风险/)
  }
  for (const counts of [{ paidAtRisk: 1 }, { possibleLoss: 1 }, { findings: 3 }, { incompleteNodes: 1 }]) {
    const mixed = { ...current, counts: { ...current.counts, ...counts } }
    assert.equal((await buildNotification(JSON.stringify(mixed), env)).alert, true)
  }
  for (const o of [{ ARCHIVE_OUTCOME: 'failure' }, { UPLOAD_OUTCOME: 'skipped' }, { CHECK_EXIT_CODE: '3' },
    { CHECK_OUTCOME: 'failure' }]) {
    const notice = await buildNotification(JSON.stringify(current), { ...env, ...o })
    assert.ok(notice.alert && notice.content.includes(ping))
    assert.match(notice.content, /巡检异常/)
  }
})
