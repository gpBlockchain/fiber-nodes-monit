import assert from 'node:assert/strict'
import test from 'node:test'
import { buildNotification, sendDiscord } from '../cli/discord'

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

test('Discord mentions exactly the requested user for all abnormal inspection outcomes', async () => {
  for (const verdict of ['danger', 'warning', 'review', 'incomplete']) {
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

test('long reports keep the most urgent payment first and fit in one Discord message', async () => {
  const data = report()
  const hash = '0x' + 'aa'.repeat(32)
  const findings = Array.from({ length: 75 }, () => ({
    level: 'warning', reason: 'peerDisconnected', paymentHash: hash, channelId: hash, expiryMs: 1796458238000,
  }))
  findings.push({ ...findings[0], level: 'danger', reason: 'mismatch' })
  const raw = JSON.stringify({
    ...data, verdict: 'danger', counts: { ...data.counts, findings: findings.length, possibleLoss: 1, paidAtRisk: 1 },
    nodes: [{ ...data.nodes[0], findings, findingCount: findings.length, verdict: 'danger' }],
  })
  const { content } = await buildNotification(raw, failure)
  assert.ok(content.length <= 2000)
  assert.ok(content.includes(hash))
  assert.match(content, /另有 \d+ 项未显示/)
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
