import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openReport, sealReport } from '../cli/history'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import { parseOptions } from '../cli/options'
import { buildNotification } from '../cli/discord'
import { compareNodeStatus } from '../cli/discordHistory'

const cli = fileURLToPath(new URL('../fiber-monitor', import.meta.url))
const hash = (n: number) => '0x' + n.toString(16).padStart(2, '0').repeat(32)
const hex = (n: number) => '0x' + n.toString(16)
const le = (n: number, bytes: number) => Buffer.from(n.toString(16).padStart(bytes * 2, '0'), 'hex').reverse().toString('hex')
const paymentHash = hash(171)
const chainHash = hash(11)
const testToken = 'test-only-no-output'

async function invoke(args: string[], input = '', env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: {
      ...process.env, FIBER_RPC_URL: '', FIBER_RPC_TOKEN: '', FIBER_NODES_JSON: '', FIBER_CKB_RPC_URL: '', FIBER_BALANCE_CACHE: '', ...env,
    },
    timeout: 15000,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', data => { stdout += data })
  child.stderr.on('data', data => { stderr += data })
  child.stdin.end(input)
  const [code] = await once(child, 'close')
  assert.ok(!stdout.includes(testToken) && !stderr.includes(testToken))
  const output = code === 2 ? stderr : stdout
  assert.equal(code === 2 ? stdout : stderr, '')
  assert.equal(output.trim().split('\n').length, 1)
  const result = JSON.parse(output)
  assert.equal(result.schemaVersion, 1)
  return { code, result }
}

function fixture() {
  const transactions = new Map<string, unknown>()
  const spends = new Map<string, string>()
  const channels = [true, false].map(inbound => {
    const id = inbound ? 1 : 2
    const amount = inbound ? 100010000 : 100000000
    const expiry = 1700000000000 + (inbound ? 600000 : 0)
    const funding = hash(id + 10)
    const commitment = hash(id + 20)
    const receipt = hash(id + 30)
    const args = '0x' + '00'.repeat(56) + (inbound ? '01' : '02')
    const lock = { code_hash: hash(99), args, hash_type: 'type' }
    const view = (previous: string, outputs: unknown[], witness = '0x') => ({
      transaction: { inputs: [{ previous_output: { tx_hash: previous, index: '0x0' } }], outputs, witnesses: [witness] },
      tx_status: { status: 'committed', block_hash: hash(44) },
    })
    const htlc = (inbound ? '01' : '00') + le(amount, 16) + paymentHash.slice(2, 42) + '00'.repeat(40) + le(expiry / 1000, 8)
    const unlock = (inbound ? '0000' : '0001') + '00'.repeat(65) + (inbound ? '' : '11'.repeat(32))
    const witness = '0x' + '00'.repeat(16) + '0101' + htlc + '00'.repeat(72) + unlock
    transactions.set(funding, view(hash(0), [{ lock }]))
    transactions.set(commitment, view(funding, [{ lock }]))
    transactions.set(receipt, view(commitment, [], witness))
    spends.set(args, receipt)
    return {
      channel_id: hash(id), channel_outpoint: { tx_hash: funding, index: '0x0' },
      shutdown_transaction_hash: commitment, state: { state_name: 'Closed', state_flags: 'UNCOOPERATIVE_REMOTE' },
      pending_tlcs: [{ id: hex(id), amount: hex(amount), payment_hash: paymentHash, expiry: hex(expiry),
        status: { [inbound ? 'Inbound' : 'Outbound']: 'Committed' },
        forwarding_channel_id: hash(3 - id), forwarding_tlc_id: hex(3 - id) }],
    }
  })
  return { channels, transactions, spends }
}

async function mockRpc(t: TestContext, snapshot?: {
  channels: unknown[]; peers?: unknown[]; cooperative?: boolean; liveFunding?: string; balanceCloseAt?: number
}) {
  const { channels, transactions, spends } = fixture()
  if (snapshot?.balanceCloseAt) {
    const tx = transactions.get(hash(32)) as { transaction: { witnesses: string[] } }
    tx.transaction.witnesses = ['0x' + '00'.repeat(16) + '0200' +
      '00'.repeat(20) + le(10000000000 + 0x456, 16) + '00'.repeat(20) + le(10000000000 + 0x123, 16) +
      'fe00' + '00'.repeat(65) + 'ff00' + '00'.repeat(65)]
  }
  if (snapshot?.cooperative) {
    for (const [i, args] of [...spends.keys()].entries()) {
      const closing = hash(21 + i)
      spends.set(args, closing)
      transactions.set(closing, {
        transaction: { inputs: [{ previous_output: channels[i].channel_outpoint }], outputs: [], witnesses: [] },
        tx_status: { status: 'committed', block_hash: hash(44) },
      })
    }
  }
  const calls: { path: string; method: string; auth?: string; params: unknown[] }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    const path = req.url!
    calls.push({ path, method, auth: req.headers.authorization, params })
    if (path === '/timeout') return
    if (path === '/error' || (path === '/no-peers' && method === 'list_peers')) {
      res.end(JSON.stringify({ id, error: { code: -1, message: testToken } }))
      return
    }
    let result
    switch (method) {
      case 'node_info': result = { chain_hash: chainHash, version: 'test' }; break
      case 'list_channels': result = path === '/invalid' ? {} : { channels: snapshot?.channels ?? channels }; break
      case 'list_peers': result = { peers: snapshot?.peers ?? [{}] }; break
      case 'get_live_cell': {
        const live = snapshot?.liveFunding ? params[0].tx_hash === snapshot.liveFunding : snapshot && !snapshot.cooperative
        result = { status: live ? 'live' : 'dead' }
        break
      }
      case 'get_header': result = { timestamp: hex(snapshot?.balanceCloseAt ?? 1699999000000) }; break
      case 'get_transaction': result = transactions.get(params[0]); break
      case 'get_transactions': result = { objects: [{ io_type: 'input', tx_hash: spends.get(params[0].script.args) }] }; break
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return { url: 'http://127.0.0.1:' + addr.port, calls }
}

test('CLI rejects bad arguments before contacting nodes', () => {
  const node = ['--node', 'http://127.0.0.1:8227']
  for (const args of [['payment', '0x1234'], ['--onchain', 'maybe'], ['--window-minutes', '0'],
    ['check', '--onchain', 'off'], ['check', '--fail-on', 'danger'], ['check', '--filter', 'open'],
    ['--timeout-ms', '-1'], ['--filter', 'bad'], ['--node', 'http://127.0.0.1:8227'], ['--token', testToken]]) {
    assert.throws(() => parseOptions([...args, ...node]))
  }
})

test('CLI verifies both settlement witnesses and only sends the configured token to Fiber', async t => {
  const { url, calls } = await mockRpc(t)
  const config = JSON.stringify([{ name: 'relay', rpcUrl: url + '/fiber', tokenEnv: 'FIBER_TEST_AUTH' }])
  const { code, result } = await invoke(['tlc', '--config', '-', '--ckb-rpc', url + '/ckb', '--filter', 'risk',
    '--fail-on', 'risk'], config, { FIBER_TEST_AUTH: testToken })
  assert.equal(code, 4)
  assert.equal(result.status, 'complete')
  assert.equal(result.counts.possibleLoss, 1)
  assert.equal(result.counts.paidAtRisk, 1)
  assert.equal(result.onchain.uniqueOutpoints, 2)
  assert.equal(result.payments[0].paymentHash, paymentHash)
  const [route] = result.payments[0].routes
  assert.equal(route.verdict, 'mismatch')
  assert.equal(route.node, 'relay')
  assert.equal(route.expiryDeltaMs, 600000)
  assert.equal(route.upstreamChannel.stateName, 'Closed')
  assert.deepEqual(route.upstreamChannel.stateFlags, ['UNCOOPERATIVE_REMOTE'])
  assert.equal(route.upstreamChannel.initiator, 'remote')
  assert.equal(route.upstreamChannel.peerConnected, null)
  assert.equal(route.downstreamChannel.onchain.channelStatus, 'settled')
  assert.equal(route.inbound.onchain.outcome, 'returnedToUpstream')
  assert.equal(route.inbound.onchain.settlementTxHash, hash(31))
  assert.equal(route.outbound.onchain.outcome, 'paid')
  assert.equal(route.outbound.onchain.settlementTxHash, hash(32))
  assert.equal(route.outbound.displayAmount, '1 CKB')
  assert.equal(route.outbound.offchain.status, 'Committed')
  assert.deepEqual(calls.filter(c => c.path === '/fiber').map(c => c.method).sort(), ['list_channels', 'node_info'])
  assert.deepEqual(calls.find(c => c.method === 'list_channels')?.params, [{ include_closed: true }])
  for (const call of calls) assert.equal(call.auth, call.path === '/fiber' ? 'Bearer ' + testToken : undefined)
  assert.ok(!JSON.stringify(result).includes(url))
})

function openChannels() {
  return fixture().channels.map((c, index) => ({
    ...c, shutdown_transaction_hash: null, latest_commitment_transaction_hash: hash(90 + index),
    state: { state_name: 'ChannelReady' }, pubkey: hash(50 + index),
    enabled: !index, local_balance: '0x123', remote_balance: '0x456',
    offered_tlc_balance: '0x0', received_tlc_balance: '0x123',
  }))
}

function forwardingSnapshot() {
  const channels = openChannels()
  const now = Date.now()
  channels.forEach((c, i) => {
    c.enabled = true
    c.pending_tlcs[0].expiry = hex(now + (12 - 4 * i) * 3_600_000)
  })
  return { channels, peers: channels.map(c => ({ pubkey: c.pubkey })) }
}

test('check and notification clear an acknowledged pair after verifying both cooperative spends', async t => {
  const channels = fixture().channels.map((c, i) => ({
    ...c, pubkey: hash(50 + i), state: { state_name: 'Closed', state_flags: 'COOPERATIVE' },
    offered_tlc_balance: '0x0', received_tlc_balance: '0x0',
    pending_tlcs: [{ ...c.pending_tlcs[0], status: { [i ? 'Outbound' : 'Inbound']: 'RemoveAckConfirmed' } }],
  }))
  const { url } = await mockRpc(t, { channels, peers: [], cooperative: true })
  const args = ['--node', 'relay=' + url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke(['check', '--fail-on', 'warning', '--evidence', ...args])
  assert.equal(code, 0)
  assert.equal(result.verdict, 'clear')
  assert.equal(result.counts.checkedChannels, 2)
  assert.equal(result.counts.findings, 0)
  const route = result.payments[0].routes[0]
  assert.equal(route.verdict, 'cooperativeClosed')
  assert.equal(route.upstreamChannel.peerConnected, false)
  assert.equal(route.inbound.onchain.outcome, 'unknown')
  assert.equal(route.outbound.onchain.outcome, 'unknown')
  const notice = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: String(code), CHECK_OUTCOME: 'success' })
  assert.equal(notice.alert, false)
  assert.match(notice.content, /巡检正常/)
  assert.doesNotMatch(notice.content, /待核实|<@/)
  const unchecked = await invoke(['tlc', '--onchain', 'off', '--node', 'relay=' + url])
  assert.equal(unchecked.code, 0)
  assert.equal(unchecked.result.payments[0].routes[0].verdict, 'unverified')
})

test('CI and Discord show an upstream refund with confirmed downstream removal as info, but still ping for a payout', async t => {
  const [upstream] = fixture().channels
  const downstream = openChannels()[1]
  downstream.enabled = true
  downstream.received_tlc_balance = '0'
  downstream.pending_tlcs[0].status = { Outbound: 'RemoveAckConfirmed' }
  const snapshot = { channels: [upstream, downstream], peers: [{ pubkey: downstream.pubkey }], liveFunding: hash(12) }
  const { url } = await mockRpc(t, snapshot)
  const args = ['check', '--fail-on', 'warning', '--evidence', '--node', url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke(args)
  assert.equal(code, 0)
  assert.equal(result.verdict, 'clear')
  assert.equal(result.counts.upstreamRefundRemovedPayments, 1)
  assert.equal(result.counts.findings, 0)
  const [route] = result.payments[0].routes
  assert.equal(route.severity, 'info')
  assert.equal(route.verdict, 'upstreamRefundRemoved')
  assert.equal(route.inbound.onchain.settlementTxHash, hash(31))
  assert.equal(route.outbound.onchain.outcome, 'unknown')
  assert.equal(route.outbound.onchain.settlementTxHash, null)
  const notice = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
  assert.equal(notice.alert, false)
  assert.match(notice.content, /ℹ️ 提示 · 上游已退款，下游链下已移除 1 笔/)
  assert.doesNotMatch(notice.content, /<@|待核实|资金风险/)
  snapshot.liveFunding = hash(99)
  snapshot.channels[1] = { ...fixture().channels[1], pending_tlcs: downstream.pending_tlcs }
  const loss = await invoke(args)
  assert.equal(loss.code, 4)
  assert.equal(loss.result.counts.possibleLoss, 1)
  assert.equal(loss.result.counts.upstreamRefundRemovedPayments, 0)
  const alert = await buildNotification(JSON.stringify(loss.result), { CHECK_EXIT_CODE: '4', CHECK_OUTCOME: 'failure' })
  assert.ok(alert.alert && alert.content.includes('<@802020984097734656>'))
})

test('two acknowledged removals on live zero-balance channels complete off-chain across CLI, CI and Discord', async t => {
  const snapshot = forwardingSnapshot()
  for (const [i, channel] of snapshot.channels.entries()) {
    channel.pending_tlcs[0].status = { [i ? 'Outbound' : 'Inbound']: 'RemoveAckConfirmed' }
    channel.received_tlc_balance = '0x0'
  }
  const { url } = await mockRpc(t, snapshot)
  const args = ['--node', url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke(['check', '--evidence', ...args])
  assert.equal(code, 0)
  assert.equal(result.verdict, 'clear')
  assert.equal(result.counts.findings, 0)
  assert.equal(result.counts.offchainCompletedPayments, 1)
  assert.equal(result.counts.emptyTlcPayments, 0)
  const [route] = result.payments[0].routes
  assert.equal(route.verdict, 'offchainCompleted')
  assert.equal(route.severity, 'ok')
  assert.equal(route.inbound.onchain.outcome, 'unknown')
  assert.equal(route.outbound.onchain.outcome, 'unknown')
  const notice = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
  assert.equal(notice.alert, false)
  assert.match(notice.content, /巡检正常/)
  assert.match(notice.content, /链下处理完成 1 笔/)
  assert.doesNotMatch(notice.content, /待核实|<@/)
  const auto = await invoke(['tlc', ...args])
  assert.equal(auto.result.onchain.selectedChannels, 2)
  assert.equal(auto.result.payments[0].routes[0].verdict, route.verdict)
  const unchecked = await invoke(['tlc', '--onchain', 'off', '--node', url])
  assert.equal(unchecked.result.payments[0].routes[0].verdict, 'unverified')
  snapshot.channels[0].received_tlc_balance = '0x1'
  const locked = await invoke(['check', ...args])
  assert.equal(locked.result.verdict, 'review')
  assert.equal(locked.result.counts.offchainCompletedPayments, 0)
})

test('a distant inbound disconnect needs fresh funding and entering the window requires matching balances', async t => {
  const snapshot = forwardingSnapshot()
  const [incoming] = snapshot.channels
  snapshot.peers.shift()
  const { url } = await mockRpc(t, snapshot)
  const args = ['check', '--evidence', '--fail-on', 'warning', '--node', url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke(args)
  assert.equal(code, 0)
  assert.equal(result.verdict, 'clear')
  assert.equal(result.counts.distantInboundDisconnects, 1)
  assert.equal(result.counts.openTlcs, 2)
  assert.deepEqual(result.nodes[0].findings, [])
  const leg = result.payments[0].routes[0].inbound
  assert.equal(leg.severity, 'info')
  assert.deepEqual(leg.reasons, ['inboundPeerOffline'])
  const note = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
  assert.equal(note.alert, false)
  assert.match(note.content, /1 笔入站 TLC 对端断连/)
  assert.doesNotMatch(note.content, /<@|待核实|资金风险/)
  const partial = await invoke([...args.slice(0, -1), url + '/error'])
  assert.equal(partial.code, 3)
  assert.equal(partial.result.counts.distantInboundDisconnects, 0)
  const failure = await buildNotification(JSON.stringify(partial.result), { CHECK_EXIT_CODE: '3', CHECK_OUTCOME: 'failure' })
  assert.ok(failure.alert && failure.content.includes('<@802020984097734656>'))
  incoming.pending_tlcs[0].expiry = hex(Date.now() + 240 * 60_000)
  snapshot.channels.pop()
  Object.assign(incoming.pending_tlcs[0], { forwarding_channel_id: null, forwarding_tlc_id: null })
  assert.equal((await invoke(args)).result.counts.distantInboundDisconnects, 1)
  const near = await invoke([...args, '--window-minutes', '180'])
  assert.equal(near.code, 4)
  assert.equal(near.result.counts.distantInboundDisconnects, 0)
  assert.equal(near.result.nodes[0].findings[0].reason, 'peerDisconnected')
  const alert = await buildNotification(JSON.stringify(near.result), { CHECK_EXIT_CODE: '4', CHECK_OUTCOME: 'failure' })
  assert.ok(alert.alert && alert.content.includes('<@802020984097734656>'))
  incoming.pending_tlcs[0].expiry = hex(Date.now() - 1)
  assert.equal((await invoke(args)).result.verdict, 'warning')
  incoming.received_tlc_balance = incoming.pending_tlcs[0].amount
  for (const left of [210, 100, -1]) {
    incoming.pending_tlcs[0].expiry = hex(Date.now() + left * 60_000)
    const { code, result } = await invoke(args)
    assert.equal(code, 0)
    assert.equal(result.verdict, 'clear')
    assert.equal(result.counts.openTlcs, 1)
    assert.equal(result.counts.distantInboundDisconnects, 0)
    assert.equal(result.counts.peerFundedInboundDisconnects, 1)
    assert.deepEqual(result.nodes[0].findings, [])
    const leg = result.payments[0].routes[0].inbound
    assert.equal(leg.severity, 'info')
    assert.deepEqual(leg.reasons, ['peerFundedInbound', left > 0 ? 'inboundExpiring' : 'inboundExpired'])
    assert.equal(leg.onchain.outcome, 'unknown')
    const note = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
    assert.equal(note.alert, false)
    assert.match(note.content, /1 笔入站断连，临期或已过期，仅见对方资金锁定/)
    assert.doesNotMatch(note.content, /<@|距到期仍远|节点状态异常/)
  }
  incoming.offered_tlc_balance = '0x1'
  assert.equal((await invoke(args)).result.verdict, 'warning')
})

test('confirmed cooperative close lag and an offline peer remain visible without repeated mentions', async t => {
  const [first, second] = fixture().channels
  const closing = { ...first, state: { state_name: 'ShuttingDown', state_flags: 'WAITING_COMMITMENT_CONFIRMATION' },
    pending_tlcs: [], offered_tlc_balance: '0x0', received_tlc_balance: '0x0' }
  const inbound = { ...second, shutdown_transaction_hash: null, state: 'ChannelReady', enabled: true, pubkey: 'peer',
    pending_tlcs: [{ ...second.pending_tlcs[0], status: { Inbound: 'Committed' },
      forwarding_channel_id: null, forwarding_tlc_id: null }] }
  const snapshot = { channels: [closing, inbound], peers: [] as { pubkey: string }[], cooperative: true, liveFunding: hash(12) }
  const { url } = await mockRpc(t, snapshot)
  const args = ['check', '--evidence', '--fail-on', 'warning', '--node', url, '--ckb-rpc', url + '/ckb']
  const firstRun = await invoke(args)
  const secondRun = await invoke(args)
  assert.equal(firstRun.code, 4)
  assert.equal(secondRun.code, 4)
  const { result } = secondRun
  assert.equal(result.verdict, 'warning')
  assert.equal(result.counts.openTlcs, 1)
  const findings = result.nodes[0].findings
  assert.deepEqual(findings.map(f => f.nodeStatus), ['closingLag', 'peerOffline'])
  const env = { CHECK_EXIT_CODE: '4', CHECK_OUTCOME: 'success' }
  const firstNotice = await buildNotification(JSON.stringify(firstRun.result), env)
  assert.ok(firstNotice.alert)
  assert.match(firstNotice.content, /节点状态异常/)
  assert.doesNotMatch(firstNotice.content, /资金风险/)
  compareNodeStatus(result, firstRun.result)
  const ongoing = await buildNotification(JSON.stringify(result), env)
  assert.equal(ongoing.alert, false)
  assert.match(ongoing.content, /持续 2 项/)
  assert.match(ongoing.content, /链上协商关闭/)
  assert.ok(ongoing.content.includes(paymentHash))
  assert.doesNotMatch(ongoing.content, /<@|巡检正常|资金风险/)

  snapshot.peers.push({ pubkey: 'peer' })
  const recovered = await invoke(args)
  assert.equal(recovered.result.counts.findings, 1)
  snapshot.peers.pop()
  const again = await invoke(args)
  compareNodeStatus(again.result, recovered.result)
  const resumed = await buildNotification(JSON.stringify(again.result), env)
  assert.equal(resumed.alert, true)
  assert.match(resumed.content, /新增 1 项 · 持续 1 项/)
  assert.ok(resumed.content.indexOf('新增节点异常') < resumed.content.indexOf('持续节点异常'))

  closing.offered_tlc_balance = '0x1'
  const conflict = await invoke(args)
  compareNodeStatus(conflict.result, again.result)
  assert.equal(conflict.result.nodes[0].findings[0].nodeStatus, undefined)
  const alert = await buildNotification(JSON.stringify(conflict.result), env)
  assert.equal(alert.alert, true)
  assert.match(alert.content, /资金风险/)
})

test('check requires complete live funding and peer evidence before returning clear', async t => {
  const snapshot = forwardingSnapshot()
  const { url, calls } = await mockRpc(t, snapshot)
  const args = ['check', '--node', 'relay=' + url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke(args)
  assert.equal(code, 0)
  assert.equal(result.verdict, 'clear')
  assert.equal(result.status, 'complete')
  assert.equal(result.onchain.mode, 'all')
  assert.equal(result.counts.openTlcs, 2)
  assert.equal(result.counts.checkedChannels, 2)
  assert.deepEqual(result.nodes[0].findings, [])
  assert.equal(calls.filter(c => c.method === 'get_live_cell').length, 2)
  snapshot.peers.pop()
  const offline = await invoke(args)
  assert.equal(offline.code, 4)
  assert.equal(offline.result.verdict, 'warning')
  assert.equal(offline.result.nodes[0].findings[0].paymentHash, paymentHash)
  assert.equal(offline.result.nodes[0].findings[0].reason, 'peerDisconnected')
  const unknown = await invoke(['check', '--node', url + '/no-peers', '--ckb-rpc', url + '/ckb'])
  assert.equal(unknown.code, 3)
  assert.equal(unknown.result.verdict, 'incomplete')
  assert.equal(unknown.result.nodes[0].findings[0].reason, 'peerListMissing')
})

test('CI rejects invalid or ambiguous environment configuration and keeps tokens out of files and error output', async () => {
  const url = 'http://127.0.0.1:8227'
  const nodes = JSON.stringify([{ name: 'relay', rpcUrl: url, token: testToken }])
  const bad = [
    await invoke(['check'], '', { FIBER_NODES_JSON: testToken }),
    await invoke(['check'], '', { FIBER_NODES_JSON: nodes, FIBER_RPC_URL: url }),
    await invoke(['check'], '', { FIBER_NODES_JSON: JSON.stringify([{ rpcUrl: url, tokenEnv: 'PATH' }]) }),
    await invoke(['check'], '', {
      FIBER_NODES_JSON: JSON.stringify([{ rpcUrl: url, token: testToken, tokenEnv: 'FIBER_NODE_TOKEN_1' }]),
      FIBER_NODE_TOKEN_1: testToken,
    }),
    await invoke(['check'], '', {
      FIBER_NODES_JSON: JSON.stringify([{ rpcUrl: url, tokenEnv: 'FIBER_NODE_TOKEN_1' }]),
      FIBER_NODE_TOKEN_1: '',
    }),
    await invoke(['check', '--config', '-'], nodes),
  ]
  for (const { code, result } of bad) {
    assert.equal(code, 2)
    assert.equal(result.status, 'failed')
    assert.doesNotMatch(result.error, /127\.0\.0\.1/)
  }
})

test('CI checks multiple environment nodes without sharing credentials with other nodes, CKB or Discord', async t => {
  const { url, calls } = await mockRpc(t, forwardingSnapshot())
  const env = {
    FIBER_NODES_JSON: JSON.stringify([
      { name: 'relay-1', rpcUrl: url + '/one', token: testToken },
      { name: 'relay-2', rpcUrl: url + '/two' },
    ]),
    FIBER_CKB_RPC_URL: url + '/ckb',
  }
  const { code, result } = await invoke(['check'], '', env)
  assert.equal(code, 0)
  assert.equal(result.counts.nodes, 2)
  assert.ok(calls.some(c => c.path === '/one') && calls.some(c => c.path === '/two') && calls.some(c => c.path === '/ckb'))
  for (const call of calls) assert.equal(call.auth, call.path === '/one' ? 'Bearer ' + testToken : undefined)
  const notice = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: String(code), CHECK_OUTCOME: 'success' })
  assert.equal(notice.alert, false)
  assert.match(notice.content, /relay-1.*relay-2/)
  assert.ok(!notice.content.includes(url) && !notice.content.includes(testToken))
})

test('CI sends the right secret to each of eight nodes in three token groups', async t => {
  const { url, calls } = await mockRpc(t, { channels: [] })
  const groups = [1, 1, 1, 1, 2, 2, 3, 3]
  const { code, result } = await invoke(['check'], '', {
    FIBER_NODES_JSON: JSON.stringify(groups.map((number, index) => ({
      name: 'relay-' + index, rpcUrl: url + '/' + index, tokenEnv: 'FIBER_NODE_TOKEN_' + number,
    }))),
    FIBER_NODE_TOKEN_1: testToken + '1', FIBER_NODE_TOKEN_2: testToken + '2', FIBER_NODE_TOKEN_3: testToken + '3',
  })
  assert.equal(code, 0)
  assert.equal(result.counts.nodes, 8)
  assert.equal(new Set(calls.map(c => c.path)).size, 8)
  for (const c of calls) assert.equal(c.auth, 'Bearer ' + testToken + groups[Number(c.path.slice(1))])
})

test('CI retains loss evidence and sends an alert even when another node is down', async t => {
  const { url } = await mockRpc(t)
  const { code, result } = await invoke(['check'], '', {
    FIBER_NODES_JSON: JSON.stringify([
      { name: 'relay-1', rpcUrl: url + '/one' },
      { name: 'relay-2', rpcUrl: url + '/error', token: testToken },
    ]),
    FIBER_CKB_RPC_URL: url + '/ckb',
  })
  assert.equal(code, 3)
  const notice = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: String(code), CHECK_OUTCOME: 'failure' })
  assert.equal(notice.alert, true)
  assert.match(notice.content, /<@802020984097734656>/)
  assert.match(notice.content, /数据不完整/)
  assert.match(notice.content, /relay-1 · 下游已领，上游已退回/)
  assert.match(notice.content, /relay-2 · 无法读取节点/)
  assert.ok(notice.content.includes(paymentHash))
  assert.match(notice.content, /上游 0x.* → 下游 0x/)
  assert.ok(!notice.content.includes(url) && !notice.content.includes(testToken))
})

test('empty linked TLC after removal is a normal marker in CLI, CI and Discord, without a fabricated receipt', async t => {
  const snapshot = forwardingSnapshot()
  const [up, down] = snapshot.channels
  up.received_tlc_balance = down.received_tlc_balance = '0x0'
  up.pending_tlcs[0].status = { Inbound: 'RemoveAckConfirmed' }
  down.pending_tlcs = []
  const { url } = await mockRpc(t, snapshot)
  const args = ['--node', url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke(['check', '--evidence', ...args])
  assert.equal(code, 0)
  assert.equal(result.verdict, 'clear')
  assert.equal(result.counts.emptyTlcPayments, 1)
  assert.equal(result.counts.findings, 0)
  assert.equal(result.counts.paidAtRisk, 0)
  assert.equal(result.counts.possibleLoss, 0)
  const route = result.payments[0].routes[0]
  assert.equal(route.verdict, 'tlcLookupEmpty')
  assert.equal(route.severity, 'ok')
  assert.equal(route.outbound, null)
  assert.equal(route.inbound.onchain.outcome, 'unknown')
  assert.equal(route.downstreamChannel.found, true)
  assert.equal(route.downstreamChannel.pendingTlcCount, 0)
  const notice = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
  assert.equal(notice.alert, false)
  assert.match(notice.content, /巡检正常/)
  assert.match(notice.content, /TLC 查询为空 1 笔/)
  assert.doesNotMatch(notice.content, /待核实|警告|<@/)
  const auto = await invoke(['tlc', '--fail-on', 'attention', ...args])
  assert.equal(auto.code, 0)
  assert.equal(auto.result.onchain.selectedChannels, 2)
  assert.equal(auto.result.payments[0].routes[0].verdict, route.verdict)
  Reflect.deleteProperty(down, 'pending_tlcs')
  const incomplete = await invoke(['check', '--evidence', ...args])
  assert.equal(incomplete.code, 3)
  assert.equal(incomplete.result.counts.emptyTlcPayments, 0)
  assert.equal(incomplete.result.nodes[0].findings[0].reason, 'channelDataMissing')
})

test('check distinguishes a missing TLC on an open forward from loss and a missing channel from a complete scan', async t => {
  const snapshot = forwardingSnapshot()
  snapshot.channels[1].pending_tlcs = []
  const { url } = await mockRpc(t, snapshot)
  const args = ['check', '--node', url, '--ckb-rpc', url + '/ckb']
  const review = await invoke(args)
  assert.equal(review.code, 4)
  assert.equal(review.result.verdict, 'review')
  assert.equal(review.result.nodes[0].findings[0].reason, 'unmatched')
  assert.equal(review.result.nodes[0].findings[0].upstreamChannelId, hash(1))
  assert.equal(review.result.nodes[0].findings[0].downstreamChannelId, hash(2))
  assert.equal(review.result.counts.paidAtRisk, 0)
  const quiet = await invoke([...args, '--fail-on', 'warning'])
  assert.equal(quiet.code, 0)
  assert.equal(quiet.result.verdict, 'review')
  const notice = await buildNotification(JSON.stringify(quiet.result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
  assert.equal(notice.alert, false)
  assert.match(notice.content, /待核实/)
  snapshot.channels.pop()
  const missing = await invoke([...args, '--fail-on', 'warning'])
  assert.equal(missing.code, 3)
  assert.equal(missing.result.verdict, 'incomplete')
  assert.equal(missing.result.nodes[0].findings[0].reason, 'channelMissing')
})

test('check flags expiry order and native amount shortfalls without counting a proven loss', async t => {
  const snapshot = forwardingSnapshot()
  const [up, down] = snapshot.channels
  up.pending_tlcs[0].expiry = down.pending_tlcs[0].expiry
  up.pending_tlcs[0].amount = '0x20000000000000'
  down.pending_tlcs[0].amount = '0x20000000000001'
  down.enabled = false
  const { url } = await mockRpc(t, snapshot)
  const { code, result } = await invoke(['check', '--fail-on', 'warning', '--node', url, '--ckb-rpc', url + '/ckb'])
  assert.equal(code, 4)
  assert.equal(result.verdict, 'warning')
  assert.equal(result.counts.possibleLoss, 0)
  assert.deepEqual(result.nodes[0].findings.map((f: { reason: string }) => f.reason),
    ['expiryOrder', 'amountShortfall', 'channelDisabled'])
})

test('encrypted evidence survives TLC removal, can be queried offline and rejects tampering', async t => {
  const { url } = await mockRpc(t)
  const { code, result } = await invoke(['check', '--fail-on', 'warning', '--evidence', '--node', url, '--ckb-rpc', url + '/ckb'])
  assert.equal(code, 4)
  assert.equal(result.payments[0].routes[0].verdict, 'mismatch')
  const key = '37'.repeat(32)
  const raw = JSON.stringify(result)
  const encrypted = sealReport(raw, key)
  assert.ok(!encrypted.includes(paymentHash))
  assert.notDeepEqual(encrypted, sealReport(raw, key))
  assert.deepEqual(openReport(encrypted, key), result)
  assert.throws(() => sealReport(raw, ''))
  assert.throws(() => sealReport('{}', key))
  assert.throws(() => openReport(encrypted, '45'.repeat(32)))
  const dir = await mkdtemp(join(tmpdir(), 'fiber-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'fiber-check-100-1.enc')
  await writeFile(file, encrypted)
  const later = { ...result, scannedAtMs: result.scannedAtMs + 1234, payments: [], forceCloses: [], nodes: [] }
  await writeFile(join(dir, 'fiber-check-101-1.enc'), sealReport(JSON.stringify(later), key))
  const history = await invoke(['history', dir, '--hash', paymentHash], '', { FIBER_HISTORY_KEY: key })
  assert.equal(history.code, 0)
  assert.deepEqual(history.result.snapshots.map((s: {found:boolean}) => s.found), [true, false])
  assert.equal(history.result.snapshots[0].findings[0].reason, 'mismatch')
  assert.equal(history.result.snapshots[0].payment.routes[0].outbound.onchain.settlementTxHash, hash(32))
  assert.equal(history.result.snapshots[0].forceCloses.length, 2)
  encrypted[encrypted.length - 1] ^= 1
  await writeFile(file, encrypted)
  const rejected = await invoke(['history', file], '', { FIBER_HISTORY_KEY: key })
  assert.equal(rejected.code, 2)
  assert.doesNotMatch(JSON.stringify(rejected.result), new RegExp(key + '|' + paymentHash))
})

test('check retains confirmed danger when another node fails and respects summary mode', async t => {
  const { url } = await mockRpc(t)
  const args = ['check', '--node', 'relay=' + url, '--ckb-rpc', url + '/ckb']
  const { code, result } = await invoke([...args, '--node', 'offline=' + url + '/error'])
  assert.equal(code, 3)
  assert.equal(result.verdict, 'danger')
  assert.equal(result.status, 'partial')
  assert.equal(result.nodes[0].node, 'relay')
  assert.equal(result.nodes[0].findings[0].reason, 'mismatch')
  assert.equal(result.nodes[1].verdict, 'incomplete')
  const summary = await invoke([...args, '--summary'])
  assert.equal(summary.code, 4)
  assert.equal(summary.result.counts.possibleLoss, 1)
  assert.equal(summary.result.nodes[0].findingCount, 1)
  assert.equal(summary.result.nodes[0].findings, undefined)
})

test('check distinguishes empty scans, malformed channels, unavailable chain and total failure', async t => {
  const snapshot: { channels: unknown[] } = { channels: [] }
  const { url } = await mockRpc(t, snapshot)
  const args = ['check', '--node', url]
  const empty = await invoke(args)
  assert.equal(empty.code, 0)
  assert.equal(empty.result.counts.tlcs, 0)
  snapshot.channels.push({ channel_id: hash(1), state: 'ChannelReady' })
  const malformed = await invoke(args)
  assert.equal(malformed.code, 3)
  assert.equal(malformed.result.verdict, 'incomplete')
  const unavailable = await invoke(['check', '--node', url + '/error'])
  assert.equal(unavailable.code, 1)
  assert.equal(unavailable.result.verdict, 'incomplete')
  const active = await mockRpc(t, forwardingSnapshot())
  const chain = await invoke(['check', '--node', active.url])
  assert.equal(chain.code, 3)
  assert.equal(chain.result.verdict, 'incomplete')
  assert.equal(chain.result.counts.checkedChannels, 0)
})

test('a payment keeps the channel referenced by a missing TLC and checks funding without leaking local commitments', async t => {
  const channels = openChannels()
  channels[0].pending_tlcs = []
  const unrelated = { ...channels[0], channel_id: hash(7), channel_outpoint: { tx_hash: hash(8), index: '0x0' } }
  const { url, calls } = await mockRpc(t, {
    channels: [unrelated, ...channels], peers: [{ pubkey: channels[0].pubkey.slice(2).toUpperCase() }],
  })
  const { code, result } = await invoke(['payment', paymentHash, '--node', url, '--ckb-rpc', url + '/ckb'])
  assert.equal(code, 0)
  assert.equal(result.onchain.uniqueOutpoints, 2)
  assert.equal(result.counts.payments, 1)
  const [route] = result.payments[0].routes
  assert.equal(route.verdict, 'unmatched')
  assert.equal(route.inbound, null)
  assert.equal(route.upstreamChannel.channelId, hash(1))
  assert.equal(route.upstreamChannel.source, 'forwarding')
  assert.equal(route.upstreamChannel.stateName, 'ChannelReady')
  assert.equal(route.upstreamChannel.peerConnected, true)
  assert.equal(route.upstreamChannel.enabled, true)
  assert.equal(route.upstreamChannel.pendingTlcCount, 0)
  assert.equal(route.upstreamChannel.localBalance, '0x123')
  assert.equal(route.upstreamChannel.onchain.channelStatus, 'fundingLive')
  assert.equal(route.downstreamChannel.source, 'tlc')
  assert.equal(route.downstreamChannel.enabled, false)
  assert.equal(route.downstreamChannel.peerConnected, false)
  assert.equal(route.outbound.onchain.outcome, 'unknown')
  assert.deepEqual(calls.filter(c => c.path === '/ckb').map(c => c.method), ['get_live_cell', 'get_live_cell'])
  assert.equal(calls.filter(c => c.method === 'list_peers').length, 1)
})

test('unavailable peer lists leave TLC evidence intact with unknown connectivity and a partial status', async t => {
  const { url } = await mockRpc(t, { channels: openChannels() })
  for (const path of ['/no-peers', '']) {
    const { code, result } = await invoke(['tlc', '--node', url + path, '--onchain', 'off'])
    assert.equal(code, 3)
    assert.equal(result.status, 'partial')
    assert.equal(result.counts.failedNodes, 0)
    assert.equal(result.peerErrors.length, 1)
    const [route] = result.payments[0].routes
    assert.equal(route.upstreamChannel.peerConnected, null)
    assert.equal(route.downstreamChannel.peerConnected, null)
    assert.equal(route.downstreamChannel.enabled, false)
    assert.equal(route.inbound.offchain.status, 'Committed')
    assert.equal(route.outbound.offchain.status, 'Committed')
  }
})

test('CLI reports partial coverage even when a payment is missing or an alert fires', async t => {
  const { url, calls } = await mockRpc(t)
  const args = ['--node', 'relay=' + url, '--node', 'offline=' + url + '/error', '--ckb-rpc', url + '/ckb']
  const missing = await invoke(['payment', hash(40), ...args])
  assert.equal(missing.code, 3)
  assert.equal(missing.result.found, null)
  assert.equal(missing.result.counts.failedNodes, 1)
  assert.equal(calls.some(c => c.path === '/ckb'), false)
  const risk = await invoke(['payment', paymentHash.toUpperCase(), ...args, '--summary', '--fail-on', 'danger'])
  assert.equal(risk.code, 3)
  assert.equal(risk.result.counts.danger, 1)
  assert.equal(risk.result.found, true)
  assert.equal(risk.result.payments, undefined)
  assert.equal(risk.result.nodeErrors[0].node, 'offline')
})

test('disabled and unavailable CKB checks are distinguishable and never imply a receipt', async t => {
  const { url, calls } = await mockRpc(t)
  const disabled = await invoke(['--node', url, '--onchain', 'off'])
  assert.equal(disabled.code, 0)
  assert.equal(disabled.result.onchain.selectedChannels, 0)
  assert.equal(disabled.result.payments[0].routes[0].outbound.onchain.outcome, 'unknown')
  assert.equal(disabled.result.counts.paidAtRisk, 0)
  const unavailable = await invoke(['force-close', '--node', url])
  assert.equal(unavailable.code, 3)
  assert.equal(unavailable.result.forceCloses.length, 2)
  assert.equal(unavailable.result.forceCloses[0].result, 'checkFailed')
  assert.equal(unavailable.result.onchain.issues.length, 2)
  assert.equal(calls.length, 4)
})

test('overview uses environment, timeouts and invalid channel data are node failures', async t => {
  const { url, calls } = await mockRpc(t)
  const overview = await invoke(['overview'], '', { FIBER_RPC_URL: url, FIBER_RPC_TOKEN: testToken })
  assert.equal(overview.code, 0)
  assert.ok(calls.every(c => c.auth === 'Bearer ' + testToken))
  assert.equal(overview.result.nodes[0].peersCount, 1)
  assert.equal(overview.result.nodes[0].channelsCount, 2)
  const failure = await invoke(['tlc', '--node', url + '/timeout', '--node', url + '/invalid', '--timeout-ms', '500'])
  assert.equal(failure.code, 1)
  assert.equal(failure.result.status, 'failed')
  assert.match(failure.result.nodes[0].error, /timeout/)
  assert.match(failure.result.nodes[1].error, /list_channels/)
})

test('CLI invoices rejects invalid options before contacting nodes', () => {
  const node = ['--node', 'http://127.0.0.1:8227']
  for (const args of [
    ['invoices', '--status', 'Unknown'],
    ['invoices', '--status', ''],
    ['invoices', '--limit', '0'],
    ['invoices', '--limit', '501'],
    ['invoices', '--created-at-start', '200', '--created-at-end', '100'],
    ['invoices', '--after', '0x1234'],
    ['invoices', '--after', hash(1), '--node', 'http://127.0.0.1:8228'],
    ['invoices', '--max-pages', '5'],
    ['invoices', '--tenant-id', '   '],
    ['invoices', '--onchain', 'off'],
    ['tlc', '--status', 'Open'],
  ]) {
    assert.throws(() => parseOptions([...args, ...node]))
  }
})

test('CLI invoices paginates across empty pages, enforces auth isolation and reports truncation or partial failures', async t => {
  const calls: { path: string; method: string; auth?: string; params: unknown[] }[] = []
  const invoiceItem = (n: number, status: string) => ({
    invoice_address: `fibt1inv${n}`,
    status,
    invoice: {
      currency: 'Fibt',
      amount: hex(100_000_000 * n),
      signature: '22'.repeat(65),
      data: {
        timestamp: hex(1_700_000_000_000 + n * 1000),
        payment_hash: hash(n),
        attrs: [
          { description: `Hold ${n}` },
          { expiry_time: '0xe10' },
          { hash_algorithm: 'sha256' },
        ],
      },
    },
  })
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    const path = req.url!
    calls.push({ path, method, auth: req.headers.authorization, params })
    if (path === '/error') {
      res.end(JSON.stringify({ id, error: { code: -32601, message: testToken } }))
      return
    }
    const arg = (params?.[0] ?? {}) as Record<string, unknown>
    let result
    if (!arg.after) {
      result = { invoices: [], last_cursor: hash(10) }
    } else if (arg.after === hash(10)) {
      result = { invoices: [invoiceItem(11, 'Received'), invoiceItem(12, 'Open')], last_cursor: hash(12) }
    } else {
      result = { invoices: [], last_cursor: null }
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = 'http://127.0.0.1:' + addr.port

  const allRes = await invoke(
    [
      'invoices', '--status', 'Open,Received', '--created-at-start', '1700000000000',
      '--created-at-end', '0x18bcfe60000', '--tenant-id', 'tenant-a', '--all',
    ],
    '',
    { FIBER_RPC_URL: url + '/ok', FIBER_RPC_TOKEN: testToken },
  )
  assert.equal(allRes.code, 0)
  assert.equal(allRes.result.command, 'invoices')
  assert.equal(allRes.result.status, 'complete')
  assert.equal(allRes.result.counts.invoices, 2)
  assert.equal(allRes.result.counts.byStatus.Received, 1)
  assert.equal(allRes.result.counts.byStatus.Open, 1)
  assert.equal(allRes.result.nodes[0].complete, true)
  assert.equal(allRes.result.nodes[0].pagesScanned, 3)
  assert.equal(allRes.result.nodes[0].emptyPages, 2)
  assert.equal(allRes.result.nodes[0].lastCursor, null)
  assert.equal(allRes.result.nodes[0].invoices[0].paymentHash, hash(11))
  assert.equal(allRes.result.nodes[0].invoices[0].description, 'Hold 11')
  assert.ok(calls.every(c => c.method === 'list_invoices' && c.auth === 'Bearer ' + testToken))
  assert.deepEqual(calls.map(c => c.params[0]), [
    {
      statuses: ['Open', 'Received'],
      created_at_start: '0x18bcfe56800',
      created_at_end: '0x18bcfe60000',
      limit: '0x32',
      tenant_id: 'tenant-a',
    },
    {
      statuses: ['Open', 'Received'],
      created_at_start: '0x18bcfe56800',
      created_at_end: '0x18bcfe60000',
      limit: '0x32',
      after: hash(10),
      tenant_id: 'tenant-a',
    },
    {
      statuses: ['Open', 'Received'],
      created_at_start: '0x18bcfe56800',
      created_at_end: '0x18bcfe60000',
      limit: '0x32',
      after: hash(12),
      tenant_id: 'tenant-a',
    },
  ])

  const truncated = await invoke(['invoices', '--node', 'n1=' + url + '/ok', '--all', '--max-pages', '1', '--summary'])
  assert.equal(truncated.code, 3)
  assert.equal(truncated.result.status, 'partial')
  assert.equal(truncated.result.counts.truncatedScans, 1)
  assert.equal(truncated.result.nodes[0].truncated, true)
  assert.equal(truncated.result.nodes[0].lastCursor, hash(10))
  assert.equal(truncated.result.nodes[0].invoices, undefined)

  const partial = await invoke(['invoices', '--node', 'ok=' + url + '/ok', '--node', 'bad=' + url + '/error'])
  assert.equal(partial.code, 3)
  assert.equal(partial.result.status, 'partial')
  assert.equal(partial.result.counts.failedNodes, 1)
  assert.equal(partial.result.nodeErrors[0].node, 'bad')
  assert.equal(partial.result.nodeErrors[0].error, 'list_invoices: RPC error -32601')
  assert.ok(!JSON.stringify(partial.result).includes(url))
})

test('encrypted history reconciles a later force close, preserving the unknown off-chain outcome and real payout alerts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fiber-balances-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const [up] = fixture().channels
  const down = openChannels()[1]
  down.enabled = true
  down.received_tlc_balance = '0'
  down.offered_tlc_balance = down.pending_tlcs[0].amount
  const live = await mockRpc(t, { channels: [up, down], peers: [{ pubkey: down.pubkey }], liveFunding: hash(12) })
  const args = (url: string) => ['check', '--fail-on', 'warning', '--evidence', '--node', 'relay=' + url, '--ckb-rpc', url + '/ckb']
  const key = '32'.repeat(32)
  const now = Date.now()
  for (const n of [1, 2]) {
    if (n === 2) {
      down.pending_tlcs[0].status = { Outbound: 'RemoveAckConfirmed' }
      down.offered_tlc_balance = '0'
    }
    const { result } = await invoke(args(live.url))
    assert.equal(result.status, 'complete')
    assert.equal(result.balanceHistory.length, 1)
    delete result.balanceHistory
    result.scannedAtMs = now - (4 - n) * 3600000
    await writeFile(join(dir, 'fiber-check-' + n + '-1.enc'), sealReport(JSON.stringify(result), key))
  }
  const history = await invoke(['history', dir, '--balances'], '', { FIBER_HISTORY_KEY: key })
  assert.equal(history.result.balanceHistory.length, 2)
  const file = join(dir, 'balances.json')
  const env = { FIBER_BALANCE_CACHE: file }
  const closed = { ...down, state: fixture().channels[1].state, shutdown_transaction_hash: hash(22) }
  const rpc = await mockRpc(t, { channels: [up, closed], peers: [], liveFunding: hash(99), balanceCloseAt: now - 3600000 })
  const missing = await invoke(args(rpc.url), '', env)
  assert.equal(missing.code, 4)
  assert.equal(missing.result.payments[0].routes[0].verdict, 'upstreamRefund')
  await writeFile(file, JSON.stringify(history.result))
  const { result, code } = await invoke(args(rpc.url), '', env)
  assert.equal(code, 0)
  assert.equal(result.counts.upstreamRefundSettledPayments, 1)
  assert.equal(result.balanceHistory.length, 2)
  const route = result.payments[0].routes[0]
  assert.equal(route.verdict, 'upstreamRefundSettled')
  assert.equal(route.outbound.onchain.outcome, 'unknown')
  assert.equal(route.settledBalance.localClaimTxHash, hash(32))
  const note = await buildNotification(JSON.stringify(result), { CHECK_EXIT_CODE: '0', CHECK_OUTCOME: 'success' })
  assert.equal(note.alert, false)
  assert.match(note.content, /通道已结算，未发现资金损失 1 笔/)
  assert.doesNotMatch(note.content, /<@/)
  const payout = await mockRpc(t, { channels: [up, closed], peers: [], liveFunding: hash(99) })
  const loss = await invoke(args(payout.url), '', env)
  assert.equal(loss.code, 4)
  assert.equal(loss.result.counts.possibleLoss, 1)
  assert.equal(loss.result.counts.upstreamRefundSettledPayments, 0)
  const alert = await buildNotification(JSON.stringify(loss.result), { CHECK_EXIT_CODE: '4', CHECK_OUTCOME: 'success' })
  assert.ok(alert.alert && alert.content.includes('<@802020984097734656>'))
})
