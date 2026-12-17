import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getLnTxTrace, parseCommitmentInput, parseLockArgsV2, parseWitnessV2, traceCommitmentSettlement,
} from '../src/lib/ckb'
import fixture from './fixtures/commitment-lock-testnet.json' with { type: 'json' }

const { lock, witness, txHash, commitmentTxHash } = fixture
const decode = (lockArgs = lock.args, hex = witness) => parseCommitmentInput({ lockArgs, witness: hex, version: '2' })
const hashes = [
  '0xd6289d0feaaf33518cd9119dd402579a8b73e5df4ff718446d45e73a3272eda3',
  '0xc76afe9ccaeaa49d48aca5c3efd3fd2e7086ca88ad5616ed8f8a842b79a5edc2',
  '0x6aa7aae4ef441c75af2700b944e021fa4e2f5c621b516923e709c7aa0d9a517b',
  '0xb53c4cf6108e3c801d4ff7f7b27444b62a43d8d4b0dbb89d99d2278c79bad238',
]
const expiries = ['1797274238000', '1796458238000', '1797005879000', '1797342650000']
const placeholder = '0x' + '10000000'.repeat(4)
const signature = 'ab'.repeat(65)
const preimage = 'cd'.repeat(32)
const balances = '00'.repeat(72)
const legacyArgs = lock.args.slice(0, -4) + '01'
const legacyHtlc = '03' + 'ff'.repeat(16) + hashes[0].slice(2, 42) + '11'.repeat(20) + '22'.repeat(20) + '7e3a206b00000040'

test('testnet block 23285381 decodes all four full hashes, amounts, keys, expiries and the timeout', () => {
  const decoded = decode()
  assert.equal(decoded.lockArgs.version, '33')
  assert.equal(decoded.lockArgs.settlement_flag, 0)
  assert.equal(decoded.lockArgs.features, 1)
  assert.equal(decoded.lockArgs.payment_hash_bytes, 32)
  assert.equal(decoded.witness.unlock_count, 1)
  const settlement = decoded.witness.settlement
  assert.ok(settlement)
  assert.equal(settlement.pending_htlc_count, 4)
  assert.deepEqual(settlement.htlcs.map(h => h.payment_hash), hashes)
  assert.deepEqual(settlement.htlcs.map(h => h.htlc_expiry_timestamp), expiries)
  for (const htlc of settlement.htlcs) {
    assert.equal(htlc.htlc_type, 3)
    assert.equal(htlc.payment_amount, '100000000')
    assert.equal(htlc.htlc_expiry, new Date(Number(htlc.htlc_expiry_timestamp)).toLocaleString('zh-CN'))
  }
  assert.equal(settlement.htlcs[0].remote_htlc_pubkey_hash, '0xd8c43f226453d2c4432884191a30718447476976')
  assert.equal(settlement.htlcs[0].local_htlc_pubkey_hash, '0x7cd25e90fe8df603bb761643e81af285c6ba3194')
  assert.equal(settlement.settlement_remote_amount, '23600000000')
  assert.equal(settlement.settlement_local_amount, '51000000000')
  assert.equal(settlement.unlocks.length, 1)
  const [unlock] = settlement.unlocks
  assert.equal(unlock.unlock_type, 1)
  assert.equal(unlock.with_preimage, 0)
  assert.equal(unlock.signature, '0x' + witness.slice(-130))
  assert.equal(unlock.preimage, 'N/A')
  assert.deepEqual(decode(legacyArgs + '01').witness, decoded.witness)
})

test('57-byte args ending in settlement flag 01 still use 20-byte hashes and preserve u128 amounts', () => {
  const hex = placeholder + '0201' + legacyHtlc + balances + '0001' + signature + preimage + 'fe00' + signature
  const decoded = decode(legacyArgs.slice(2), hex.slice(2))
  assert.equal(decoded.lockArgs.features, undefined)
  assert.equal(decoded.lockArgs.settlement_flag, 1)
  assert.equal(decoded.lockArgs.payment_hash_bytes, 20)
  const settlement = decoded.witness.settlement
  assert.ok(settlement)
  const [htlc] = settlement.htlcs
  assert.equal(htlc.payment_hash, hashes[0].slice(0, 42))
  assert.equal(htlc.payment_amount, ((1n << 128n) - 1n).toString())
  assert.equal(htlc.remote_htlc_pubkey_hash, '0x' + '11'.repeat(20))
  assert.equal(htlc.local_htlc_pubkey_hash, '0x' + '22'.repeat(20))
  assert.equal(htlc.htlc_expiry_timestamp, expiries[0])
  assert.deepEqual(settlement.unlocks.map(u => [u.unlock_type, u.preimage]), [[0, '0x' + preimage], [254, 'N/A']])
})

test('V1 pending HTLC and V2 revocation or balance-only witnesses retain their respective layouts', () => {
  const v1 = parseCommitmentInput({
    version: '1', lockArgs: '0x' + '11'.repeat(28) + '0000000000000001' + '22'.repeat(20),
    witness: placeholder + '0001' + legacyHtlc + signature + preimage,
  })
  assert.equal(v1.lockArgs.version, '1')
  assert.equal(v1.witness.pending_htlc?.htlcs[0].payment_hash, hashes[0].slice(0, 42))
  assert.equal(v1.witness.pending_htlc?.preimage, '0x' + preimage)
  const pubkey = '33'.repeat(32)
  const sig = '44'.repeat(64)
  const revocation = placeholder + '00' + '0000000000000021' + pubkey + sig
  assert.deepEqual(decode(lock.args, revocation).witness.revocation, {
    version: '33', pubkey: '0x' + pubkey, signature: '0x' + sig,
  })
  const balance = decode(lock.args, placeholder + '0100' + balances + 'ff00' + signature).witness.settlement
  assert.deepEqual(balance?.htlcs, [])
  assert.equal(balance?.unlocks[0].unlock_type, 0xff)
})

test('invalid lock layouts and damaged witnesses fail explicitly instead of returning shifted fields', () => {
  for (const feature of ['00', '02', '03', 'ff']) {
    assert.throws(() => parseLockArgsV2(legacyArgs + feature), /Unsupported commitment features/)
  }
  assert.throws(() => decode(legacyArgs.slice(0, -2)), /57 or 58/)
  assert.throws(() => decode(lock.args, '0x123'), /Invalid witness hex/)
  assert.throws(() => decode(lock.args, '0xZZ'), /Invalid witness hex/)
  assert.throws(() => decode(lock.args, witness.slice(0, -2)), /Truncated witness/)
  assert.throws(() => decode(lock.args, witness + '11'), /trailing bytes/)
  assert.throws(() => parseWitnessV2(witness, 20), /expiry|unlock|trailing/)
  const body = placeholder + '0101' + legacyHtlc + balances
  assert.throws(() => decode(legacyArgs, body + '0100' + signature), /unlock index/)
  assert.throws(() => decode(legacyArgs, body + '0002' + signature), /with_preimage/)
  assert.throws(() => decode(legacyArgs, body + '0001' + signature), /Truncated witness/)
  const invalidExpiry = legacyHtlc.slice(0, -16) + 'ff'.repeat(8)
  assert.throws(() => decode(legacyArgs, placeholder + '0101' + invalidExpiry + balances + '0000' + signature), /expiry/)
})

function mockChain(args = lock.args, raw = witness) {
  const funding = '0x' + '55'.repeat(32)
  const fee = '0x' + '66'.repeat(32)
  const unrelated = '0x' + '77'.repeat(32)
  const standard = { ...lock, args: '0x' + '11'.repeat(20), code_hash: '0x' + '22'.repeat(32) }
  const walletCell = { capacity: '0x123', lock: standard }
  const commitmentCell = { capacity: '0x123', lock: { ...lock, args } }
  const input = (hash: string, index = 0) => ({ previous_output: { tx_hash: hash, index: '0x' + index.toString(16) } })
  const view = (inputs: ReturnType<typeof input>[], outputs: typeof walletCell[], witnesses: string[]) => ({
    transaction: { inputs, outputs, outputs_data: outputs.map(() => '0x'), witnesses },
    tx_status: { status: 'committed' },
  })
  const transactions = new Map([
    [fee, view([], [walletCell], [])],
    [funding, view([], [walletCell], [])],
    [commitmentTxHash, view([input(funding)], [walletCell, commitmentCell], ['0x'])],
    [unrelated, view([input(commitmentTxHash)], [walletCell], ['0x'])],
    [txHash, view([input(fee), input(commitmentTxHash, 1)], [walletCell], ['0x', raw])],
  ])
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    if (method === 'get_transaction') return transactions.get(String(params[0])) as T
    if (method === 'get_live_cell') return { status: 'dead' } as T
    assert.equal(method, 'get_transactions')
    assert.deepEqual((params[0] as { script: unknown }).script, commitmentCell.lock)
    return { objects: [unrelated, txHash].map(tx_hash => ({ tx_hash, io_type: 'input' })) } as T
  }
  return { funding, rpc }
}

test('trace follows output 1 to input 1 and agrees with TLC inspection on which full hash timed out', async () => {
  const { rpc, funding } = mockChain()
  const codeHash = lock.code_hash.toUpperCase()
  const trace = await getLnTxTrace(rpc, codeHash, commitmentTxHash)
  assert.deepEqual(trace.map(item => item.tx_hash), [commitmentTxHash, txHash])
  assert.equal(trace[0].msg.parsed_witness, null)
  assert.equal(trace[0].msg.commitment_input, null)
  const { msg } = trace[1]
  assert.deepEqual(msg.commitment_input, { lockArgs: lock.args, witness, version: '2', index: 1 })
  assert.equal(msg.parsed_lock_args?.payment_hash_bytes, 32)
  assert.deepEqual(msg.parsed_witness, decode().witness)
  const [direct] = await getLnTxTrace(rpc, codeHash, txHash)
  assert.deepEqual(direct.msg, msg)
  const report = await traceCommitmentSettlement(rpc, codeHash, { txHash: funding, index: 0 }, commitmentTxHash)
  assert.equal(report.status, 'settled')
  assert.deepEqual(report.steps[0].htlcs.map(h => h.paymentHash), hashes)
  assert.equal(report.steps[0].unlocks[0].kind, 'htlcTimeout')
  assert.equal(report.steps[0].unlocks[0].htlc?.paymentHash, hashes[1])
})

test('a V2 commitment number resembling the old version marker never overrides the layout', async () => {
  const args = lock.args.slice(0, 58) + '0100000000000000' + lock.args.slice(74)
  const { rpc } = mockChain(args)
  const [direct] = await getLnTxTrace(rpc, lock.code_hash, txHash)
  assert.equal(direct.msg.commitment_input?.version, '2')
  assert.equal(direct.msg.parsed_witness?.settlement?.htlcs[3].payment_hash, hashes[3])
})

test('historical 36- and 56-byte V1 locks use a big-endian commitment number and a single unlock type', async () => {
  for (const hash of ['', '22'.repeat(20)]) {
    const args = '0x' + '11'.repeat(28) + '0000000000015928' + hash
    const { rpc } = mockChain(args, placeholder + 'fe' + '33'.repeat(32) + '44'.repeat(64))
    const [direct] = await getLnTxTrace(rpc, lock.code_hash, txHash)
    assert.equal(direct.msg.commitment_input?.version, '1')
    assert.equal(direct.msg.parsed_lock_args?.version, '88360')
    assert.equal(direct.msg.parsed_witness?.unlock_type, 0xfe)
    assert.equal(direct.msg.parsed_witness?.non_pending_htlc?.pubkey, '0x' + '33'.repeat(32))
  }
})

test('unsupported commitments remain visible in the trace and never create TLC claim evidence', async () => {
  const { rpc, funding } = mockChain(legacyArgs + '02')
  const [direct] = await getLnTxTrace(rpc, lock.code_hash, txHash)
  assert.match(direct.msg.parsed_witness?.error ?? '', /Unsupported commitment features/)
  assert.equal(direct.msg.parsed_witness?.settlement, undefined)
  const report = await traceCommitmentSettlement(rpc, lock.code_hash, { txHash: funding, index: 0 }, commitmentTxHash)
  assert.equal(report.steps[0].parsed, false)
  assert.deepEqual(report.steps[0].unlocks, [])
})
