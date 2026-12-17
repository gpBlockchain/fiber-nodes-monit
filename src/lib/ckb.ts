import { Address, Script } from '@ckb-ccc/core'

export type CkbNetwork = 'testnet' | 'mainnet' | 'custom'

export const SHANNON_PER_CKB = 100_000_000
const MIN_LOCK_ARGS_HEX_LEN = 72
const U128_HEX_LEN = 32

export const CKB_CHAIN_HASHES: Record<string, 'testnet' | 'mainnet'> = {
  '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606': 'testnet',
  '0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5': 'mainnet',
}

export function detectNetworkByChainHash(chainHash: string): CkbNetwork {
  return CKB_CHAIN_HASHES[chainHash.toLowerCase()] ?? 'custom'
}

export function getCkbRpcUrlForChainHash(chainHash: string, customRpcUrl?: string): string {
  const network = detectNetworkByChainHash(chainHash)
  if (network === 'custom') return customRpcUrl || ''
  return NETWORK_CONFIG[network].rpcUrl
}

export type CkbNetworkConfig = { rpcUrl: string; commitmentCodeHash: string }

const NETWORK_CONFIG: Record<'testnet' | 'mainnet', CkbNetworkConfig> = {
  testnet: {
    rpcUrl: 'https://testnet.ckb.dev/',
    commitmentCodeHash: '0x740dee83f87c6f309824d8fd3fbdd3c8380ee6fc9acc90b1a748438afcdf81d8',
  },
  mainnet: {
    rpcUrl: 'https://mainnet.ckb.dev/',
    commitmentCodeHash: '0x2d45c4d3ed3e942f1945386ee82a5d1b7e4bb16d7fe1ab015421174ab747406c',
  },
}

export function getNetworkConfig(network: 'testnet' | 'mainnet') {
  return NETWORK_CONFIG[network]
}

export function resolveNetworkConfig(
  network: CkbNetwork,
  customRpcUrl?: string,
  customCodeHash?: string,
): CkbNetworkConfig {
  if (network === 'custom') {
    return {
      rpcUrl: customRpcUrl || '',
      commitmentCodeHash: customCodeHash || '',
    }
  }
  return NETWORK_CONFIG[network]
}

type CkbEndpoint = string | (<T>(method: string, params: unknown[]) => Promise<T>)

async function callCkbRpc<T>(rpcUrl: CkbEndpoint, method: string, params: unknown[]): Promise<T> {
  if (typeof rpcUrl === 'function') return rpcUrl<T>(method, params)
  const res = await fetch('/api/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: rpcUrl, method, params }),
  })
  const text = await res.text()
  let json: unknown
  try {
    json = JSON.parse(text) as unknown
  } catch {
    const preview = text.length > 512 ? text.slice(0, 512) + '…' : text
    throw new Error(`CKB RPC response is not JSON (HTTP ${res.status})\n${preview}`)
  }
  const envelope = json as Record<string, unknown>
  if (envelope.error) {
    const err = envelope.error as Record<string, unknown>
    throw new Error((err.message as string) ?? 'CKB RPC error')
  }
  return envelope.result as T
}

type CkbTransaction = {
  transaction: {
    inputs: { previous_output: { tx_hash: string; index: string } }[]
    outputs: { capacity: string; lock: { code_hash: string; hash_type: string; args: string }; type?: { code_hash: string; hash_type: string; args: string } | null }[]
    outputs_data: string[]
    witnesses: string[]
  }
  tx_status: { block_hash?: string; status: string }
}

type CkbBlockHeader = {
  number: string
  timestamp: string
}

async function getTransaction(rpcUrl: string, txHash: string): Promise<CkbTransaction | null> {
  return callCkbRpc<CkbTransaction | null>(rpcUrl, 'get_transaction', [txHash])
}

async function getBlockHeader(rpcUrl: CkbEndpoint, blockHash: string): Promise<CkbBlockHeader | null> {
  return callCkbRpc<CkbBlockHeader | null>(rpcUrl, 'get_header', [blockHash])
}

type CkbIndexerResult = {
  objects: { tx_hash: string; io_type?: string; io_index?: string }[]
}

async function getTransactions(
  rpcUrl: CkbEndpoint,
  searchKey: Record<string, unknown>,
  order = 'asc',
  limit = '0xff',
  after: string | null = null,
): Promise<CkbIndexerResult> {
  return callCkbRpc<CkbIndexerResult>(rpcUrl, 'get_transactions', [searchKey, order, limit, after])
}

function littleEndianHexToBigInt(hex: string): bigint {
  if (hex.length % 2 !== 0) hex = '0' + hex
  const bytes: string[] = []
  for (let i = 0; i < hex.length; i += 2) bytes.push(hex.substring(i, i + 2))
  return BigInt('0x' + bytes.reverse().join(''))
}

function toIntFromBigUint128Le(hexStr: string): bigint {
  if (hexStr.startsWith('0x')) hexStr = hexStr.slice(2)
  const bytes: string[] = []
  for (let i = 0; i < hexStr.length; i += 2) bytes.push(hexStr.substring(i, i + 2))
  return BigInt('0x' + bytes.reverse().join(''))
}

export type ParsedEpoch = { number: string; index: string; length: string; value: string }

function parseEpoch(epoch: bigint): ParsedEpoch {
  const number = (epoch >> 0n) & ((1n << 24n) - 1n)
  const index = (epoch >> 24n) & ((1n << 16n) - 1n)
  const length = (epoch >> 40n) & ((1n << 16n) - 1n)
  return { number: number.toString(), index: index.toString(), length: length.toString(), value: epoch.toString() }
}

export type ParsedLockArgs = {
  pubkey_hash: string
  delay_epoch: ParsedEpoch
  version: string
  htlcs?: string
  settlement_hash?: string
  settlement_flag?: number
}

export function parseLockArgs(hex: string): ParsedLockArgs {
  const data = hex.startsWith('0x') ? hex.substring(2) : hex
  let offset = 0
  const pubkeyHash = data.substring(offset, offset + 40); offset += 40
  const delayEpochHex = data.substring(offset, offset + 16)
  const delayEpoch = littleEndianHexToBigInt(delayEpochHex); offset += 16
  const versionHex = data.substring(offset, offset + 16)
  const version = littleEndianHexToBigInt(versionHex); offset += 16
  const htlcs = data.substring(offset)
  return {
    pubkey_hash: `0x${pubkeyHash}`,
    delay_epoch: parseEpoch(delayEpoch),
    version: version.toString(),
    htlcs: htlcs ? `0x${htlcs}` : '',
  }
}

export function parseLockArgsV2(hex: string): ParsedLockArgs {
  const data = hex.startsWith('0x') ? hex.substring(2) : hex
  let offset = 0
  const pubkeyHash = data.substring(offset, offset + 40); offset += 40
  const delayEpochHex = data.substring(offset, offset + 16)
  const delayEpoch = littleEndianHexToBigInt(delayEpochHex); offset += 16
  const versionHex = data.substring(offset, offset + 16)
  const version = BigInt('0x' + versionHex); offset += 16
  const settlementHash = data.substring(offset, offset + 40); offset += 40
  const settlementFlagHex = data.substring(offset, offset + 2)
  const settlementFlag = settlementFlagHex ? parseInt(settlementFlagHex, 16) : undefined
  const result: ParsedLockArgs = {
    pubkey_hash: `0x${pubkeyHash}`,
    delay_epoch: parseEpoch(delayEpoch),
    version: version.toString(),
    settlement_hash: settlementHash ? `0x${settlementHash}` : '',
  }
  if (settlementFlag !== undefined && !isNaN(settlementFlag)) result.settlement_flag = settlementFlag
  return result
}

export type ParsedHtlc = {
  htlc_type: number
  payment_amount: string
  payment_hash: string
  remote_htlc_pubkey_hash: string
  local_htlc_pubkey_hash: string
  htlc_expiry: string
  htlc_expiry_timestamp: string
}

export type ParsedWitness = {
  empty_witness_args: string
  unlock_type?: number
  unlock_count?: number
  revocation?: { version: string; pubkey: string; signature: string }
  non_pending_htlc?: { pubkey: string; signature: string }
  pending_htlc?: { pending_htlc_count: number; htlcs: ParsedHtlc[]; signature: string; preimage: string }
  settlement?: {
    pending_htlc_count: number
    htlcs: ParsedHtlc[]
    settlement_remote_pubkey_hash: string
    settlement_remote_amount: string
    settlement_local_pubkey_hash: string
    settlement_local_amount: string
    unlocks: { unlock_type: number; with_preimage: number; signature: string; preimage: string }[]
  }
  error?: string
}

export function parseWitness(hex: string): ParsedWitness {
  const data = hex.startsWith('0x') ? hex.substring(2) : hex
  let offset = 0
  const emptyWitnessArgs = data.substring(offset, offset + 32); offset += 32
  const unlockType = parseInt(data.substring(offset, offset + 2), 16); offset += 2
  const witnessData: ParsedWitness = { empty_witness_args: `0x${emptyWitnessArgs}`, unlock_type: unlockType }

  if (unlockType === 0xFF) {
    witnessData.revocation = {
      version: BigInt('0x' + data.substring(offset, offset + 16)).toString(),
      pubkey: `0x${data.substring(offset + 16, offset + 16 + 64)}`,
      signature: `0x${data.substring(offset + 16 + 64)}`,
    }
  } else if (unlockType === 0xFE) {
    witnessData.non_pending_htlc = {
      pubkey: `0x${data.substring(offset, offset + 64)}`,
      signature: `0x${data.substring(offset + 64)}`,
    }
  } else {
    const pendingHtlcCount = parseInt(data.substring(offset, offset + 2), 16); offset += 2
    const htlcs: ParsedHtlc[] = []
    for (let i = 0; i < pendingHtlcCount; i++) {
      const htlc_type = parseInt(data.substring(offset, offset + 2), 16); offset += 2
      const paymentAmountHex = data.substring(offset, offset + 32)
      const payment_amount = littleEndianHexToBigInt(paymentAmountHex); offset += 32
      const payment_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
      const remote_htlc_pubkey_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
      const local_htlc_pubkey_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
      const htlcExpiryHex = data.substring(offset, offset + 16)
      let htlc_expiry_ts = littleEndianHexToBigInt(htlcExpiryHex)
      htlc_expiry_ts = (htlc_expiry_ts & ((1n << 56n) - 1n)) * 1000n; offset += 16
      htlcs.push({
        htlc_type,
        payment_amount: payment_amount.toString(),
        payment_hash,
        remote_htlc_pubkey_hash,
        local_htlc_pubkey_hash,
        htlc_expiry: new Date(Number(htlc_expiry_ts)).toLocaleString('zh-CN'),
        htlc_expiry_timestamp: htlc_expiry_ts.toString(),
      })
    }
    const signature = `0x${data.substring(offset, offset + 130)}`; offset += 130
    const preimage = data.length > offset ? `0x${data.substring(offset, offset + 64)}` : 'N/A'
    witnessData.pending_htlc = { pending_htlc_count: pendingHtlcCount, htlcs, signature, preimage }
  }
  return witnessData
}

export function parseWitnessV2(hex: string, paymentHashLen = 20): ParsedWitness {
  const data = hex.startsWith('0x') ? hex.substring(2) : hex
  let offset = 0
  const emptyWitnessArgs = data.substring(offset, offset + 32); offset += 32
  const unlockCount = parseInt(data.substring(offset, offset + 2), 16); offset += 2
  const witnessData: ParsedWitness = { empty_witness_args: `0x${emptyWitnessArgs}`, unlock_count: unlockCount }

  if (unlockCount === 0x00) {
    witnessData.revocation = {
      version: BigInt('0x' + data.substring(offset, offset + 16)).toString(),
      pubkey: `0x${data.substring(offset + 16, offset + 16 + 64)}`,
      signature: `0x${data.substring(offset + 16 + 64)}`,
    }
  } else {
    const pendingHtlcCount = parseInt(data.substring(offset, offset + 2), 16); offset += 2
    const htlcs: ParsedHtlc[] = []
    for (let i = 0; i < pendingHtlcCount; i++) {
      const htlc_type = parseInt(data.substring(offset, offset + 2), 16); offset += 2
      const paymentAmountHex = data.substring(offset, offset + 32)
      const payment_amount = littleEndianHexToBigInt(paymentAmountHex); offset += 32
      const payment_hash = `0x${data.substring(offset, offset + paymentHashLen * 2)}`; offset += paymentHashLen * 2
      const remote_htlc_pubkey_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
      const local_htlc_pubkey_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
      const htlcExpiryHex = data.substring(offset, offset + 16)
      let htlc_expiry_ts = littleEndianHexToBigInt(htlcExpiryHex)
      htlc_expiry_ts = (htlc_expiry_ts & ((1n << 56n) - 1n)) * 1000n; offset += 16
      htlcs.push({
        htlc_type,
        payment_amount: payment_amount.toString(),
        payment_hash,
        remote_htlc_pubkey_hash,
        local_htlc_pubkey_hash,
        htlc_expiry: new Date(Number(htlc_expiry_ts)).toLocaleString('zh-CN'),
        htlc_expiry_timestamp: htlc_expiry_ts.toString(),
      })
    }
    const settlement_remote_pubkey_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
    const settlement_remote_amount = littleEndianHexToBigInt(data.substring(offset, offset + 32)); offset += 32
    const settlement_local_pubkey_hash = `0x${data.substring(offset, offset + 40)}`; offset += 40
    const settlement_local_amount = littleEndianHexToBigInt(data.substring(offset, offset + 32)); offset += 32
    const unlocks: { unlock_type: number; with_preimage: number; signature: string; preimage: string }[] = []
    for (let i = 0; i < unlockCount; i++) {
      const unlock_type = parseInt(data.substring(offset, offset + 2), 16); offset += 2
      const with_preimage = parseInt(data.substring(offset, offset + 2), 16); offset += 2
      const signature = `0x${data.substring(offset, offset + 130)}`; offset += 130
      let preimage = 'N/A'
      if (with_preimage === 0x01) { preimage = `0x${data.substring(offset, offset + 64)}`; offset += 64 }
      unlocks.push({ unlock_type, with_preimage, signature, preimage })
    }
    witnessData.settlement = {
      pending_htlc_count: pendingHtlcCount,
      htlcs,
      settlement_remote_pubkey_hash,
      settlement_remote_amount: settlement_remote_amount.toString(),
      settlement_local_pubkey_hash,
      settlement_local_amount: settlement_local_amount.toString(),
      unlocks,
    }
  }
  return witnessData
}

type CellInfo = {
  args: string
  capacity: bigint
  lock?: { code_hash: string; hash_type: string; args: string }
  outpoint?: { txHash: string; index: number }
  udt_args?: string
  udt_capacity?: bigint
}

type BalanceChange = { ckb: string; udt: string }

export type TxMessage = {
  input_cells: CellInfo[]
  output_cells: CellInfo[]
  fee: string
  udt_fee: string
  parsed_witness: ParsedWitness | null
  balance_changes: Record<string, BalanceChange>
  block_number: string
  block_timestamp: string
}

export type TraceItem = {
  tx_hash: string
  msg: TxMessage
}

async function getTxMessage(rpcUrl: string, commitmentCodeHash: string, txHash: string): Promise<TxMessage> {
  const txData = await getTransaction(rpcUrl, txHash)
  if (!txData) throw new Error(`Transaction not found: ${txHash}`)
  const tx = txData.transaction
  let parsedWitness: ParsedWitness | null = null

  const inputPromises = tx.inputs.map(async (input, index) => {
    const prevTxHash = input.previous_output.tx_hash
    const outputIndex = parseInt(input.previous_output.index, 16)
    const prevTxData = await getTransaction(rpcUrl, prevTxHash)
    if (!prevTxData) throw new Error(`Previous tx not found: ${prevTxHash}`)
    const prevOutput = prevTxData.transaction.outputs[outputIndex]
    const prevOutputData = prevTxData.transaction.outputs_data[outputIndex]
    const cell: CellInfo = {
      args: prevOutput.lock.args,
      capacity: BigInt(prevOutput.capacity),
      lock: prevOutput.lock,
      outpoint: { txHash: prevTxHash.toLowerCase(), index: outputIndex },
    }
    if (prevOutput.type) {
      cell.udt_args = prevOutput.type.args
      cell.udt_capacity = toIntFromBigUint128Le(prevOutputData)
    }
    if (prevOutput.lock.code_hash === commitmentCodeHash && !parsedWitness) {
      try {
        const witnessHex = tx.witnesses[index]
        const args = prevOutput.lock.args
        const argsData = args.startsWith('0x') ? args.slice(2) : args
        if (argsData.length >= MIN_LOCK_ARGS_HEX_LEN) {
          const versionHex = argsData.substring(56, 72)
          const v1 = littleEndianHexToBigInt(versionHex)
          if (v1 === 1n) {
            parsedWitness = parseWitness(witnessHex)
          } else {
            parsedWitness = parseWitnessV2(witnessHex)
          }
        }
      } catch (e) {
        parsedWitness = { empty_witness_args: '', error: e instanceof Error ? e.message : String(e) }
      }
    }
    return cell
  })

  const inputCells = await Promise.all(inputPromises)
  const outputCells: CellInfo[] = tx.outputs.map((output, i) => {
    const cell: CellInfo = { args: output.lock.args, capacity: BigInt(output.capacity), lock: output.lock }
    if (output.type) {
      cell.udt_args = output.type.args
      cell.udt_capacity = toIntFromBigUint128Le(tx.outputs_data[i])
    }
    return cell
  })

  let inputCap = 0n, outputCap = 0n
  inputCells.forEach(c => (inputCap += c.capacity))
  outputCells.forEach(c => (outputCap += c.capacity))
  const fee = inputCap - outputCap
  let udtFee = 0n
  inputCells.forEach(c => { if (c.udt_capacity) udtFee += c.udt_capacity })
  outputCells.forEach(c => { if (c.udt_capacity) udtFee -= c.udt_capacity })

  const balanceMap: Record<string, { ckb: bigint; udt: bigint }> = {}
  const updateBal = (args: string, ckbDelta: bigint, udtDelta: bigint) => {
    if (!balanceMap[args]) balanceMap[args] = { ckb: 0n, udt: 0n }
    balanceMap[args].ckb += ckbDelta
    balanceMap[args].udt += udtDelta
  }
  inputCells.forEach(c => updateBal(c.args, -c.capacity, -(c.udt_capacity || 0n)))
  outputCells.forEach(c => updateBal(c.args, c.capacity, c.udt_capacity || 0n))

  const balance_changes: Record<string, BalanceChange> = {}
  for (const [args, bal] of Object.entries(balanceMap)) {
    if (bal.ckb !== 0n || bal.udt !== 0n) {
      balance_changes[args] = { ckb: bal.ckb.toString(), udt: bal.udt.toString() }
    }
  }

  let block_number = 'Pending'
  let block_timestamp = ''
  if (txData.tx_status?.block_hash) {
    try {
      const header = await getBlockHeader(rpcUrl, txData.tx_status.block_hash)
      if (header) {
        block_number = parseInt(header.number, 16).toString()
        block_timestamp = new Date(parseInt(header.timestamp, 16)).toLocaleString()
      }
    } catch { /* ignore */ }
  }

  return {
    input_cells: inputCells,
    output_cells: outputCells,
    fee: fee.toString(),
    udt_fee: udtFee.toString(),
    parsed_witness: parsedWitness,
    balance_changes,
    block_number,
    block_timestamp,
  }
}

async function getLnCellDeathHash(rpcUrl: string, txHash: string): Promise<{ txHash: string | null; codeHash: string | null }> {
  const txData = await getTransaction(rpcUrl, txHash)
  if (!txData) return { txHash: null, codeHash: null }
  const cellLock = txData.transaction.outputs[0].lock
  const txs = await getTransactions(rpcUrl, { script: cellLock, script_type: 'lock', script_search_mode: 'exact' })
  if (txs?.objects?.length === 2) {
    return { txHash: txs.objects[1].tx_hash, codeHash: cellLock.code_hash }
  }
  return { txHash: null, codeHash: null }
}

export async function getLnTxTrace(
  rpcUrl: string,
  commitmentCodeHash: string,
  openChannelTxHash: string,
  onStep?: (count: number) => void,
): Promise<TraceItem[]> {
  const txTrace: TraceItem[] = []
  const msg = await getTxMessage(rpcUrl, commitmentCodeHash, openChannelTxHash)
  txTrace.push({ tx_hash: openChannelTxHash, msg })
  onStep?.(txTrace.length)

  const { txHash: nextTx } = await getLnCellDeathHash(rpcUrl, openChannelTxHash)
  if (nextTx) {
    const nextMsg = await getTxMessage(rpcUrl, commitmentCodeHash, nextTx)
    txTrace.push({ tx_hash: nextTx, msg: nextMsg })
    onStep?.(txTrace.length)

    let currentTx: string | null = nextTx
    while (currentTx) {
      const result = await getLnCellDeathHash(rpcUrl, currentTx)
      if (!result.txHash) break
      const newMsg = await getTxMessage(rpcUrl, commitmentCodeHash, result.txHash)
      txTrace.push({ tx_hash: result.txHash, msg: newMsg })
      onStep?.(txTrace.length)
      if (result.codeHash !== commitmentCodeHash) break
      currentTx = result.txHash
    }
  }
  return txTrace
}

export async function fetchAndParseTx(
  rpcUrl: string,
  txHash: string,
): Promise<{ lockArgs: string; witness: string; version: string }> {
  const tx = await getTransaction(rpcUrl, txHash)
  if (!tx) throw new Error('Transaction not found.')
  const witness = tx.transaction.witnesses[0]
  const previousTxHash = tx.transaction.inputs[0].previous_output.tx_hash
  const prevTx = await getTransaction(rpcUrl, previousTxHash)
  if (!prevTx) throw new Error('Previous transaction not found.')
  const lockArgs = prevTx.transaction.outputs[0].lock.args
  const argsData = lockArgs.startsWith('0x') ? lockArgs.slice(2) : lockArgs
  let version = '2'
  if (argsData.length >= MIN_LOCK_ARGS_HEX_LEN) {
    const versionHex = argsData.substring(56, 72)
    const v1 = littleEndianHexToBigInt(versionHex)
    if (v1 === 1n) version = '1'
  }
  return { lockArgs, witness, version }
}

type CkbScript = { code_hash: string; hash_type: string; args: string }

type CkbTxView = {
  transaction: {
    inputs: { previous_output: { tx_hash: string; index: string } }[]
    outputs: { capacity: string; lock: CkbScript }[]
    witnesses: string[]
  } | null
  tx_status: { status: string; block_hash?: string | null }
}

type SpendingTx = { txHash: string; view: CkbTxView; inputIndex: number }

export type CommitmentHtlc = {
  index: number
  offered: boolean
  paymentHash: string
  amount: string
  expiryMs: number
}

export type CommitmentUnlockKind = 'htlcPreimage' | 'htlcTimeout' | 'remoteBalance' | 'localBalance' | 'unknown'

export type CommitmentUnlock = {
  kind: CommitmentUnlockKind
  htlc: CommitmentHtlc | null
  amount: string | null
}

export type CommitmentSettlementStep = {
  txHash: string
  timestamp: number | null
  revocation: boolean
  parsed: boolean
  htlcs: CommitmentHtlc[]
  localAmount: string | null
  remoteAmount: string | null
  unlocks: CommitmentUnlock[]
}

export type CommitmentRemaining = {
  htlcs: CommitmentHtlc[]
  localAmount: string
  remoteAmount: string
}

export type CommitmentSettlementStatus =
  | 'fundingLive'
  | 'fundingUnknown'
  | 'cooperative'
  | 'settling'
  | 'settled'
  | 'revoked'
  | 'untraceable'

export type CommitmentSettlementReport = {
  status: CommitmentSettlementStatus
  commitmentTxHash: string | null
  commitmentTxStatus: string | null
  commitmentTimestamp: number | null
  delayMs: number | null
  liveCell: { txHash: string; index: number; capacity: string } | null
  remaining: CommitmentRemaining | null
  steps: CommitmentSettlementStep[]
  lastActivityAt: number | null
  truncated: boolean
}

const COMMITMENT_ARGS_LEGACY_LEN = 57
const COMMITMENT_ARGS_FEATURES_LEN = 58
const MAX_SETTLEMENT_STEPS = 32
const EPOCH_DURATION_MS = 4 * 60 * 60 * 1000

function scriptArgsByteLength(args: string): number {
  return (args.startsWith('0x') ? args.length - 2 : args.length) / 2
}

function hasCommitmentArgs(args: string): boolean {
  const len = scriptArgsByteLength(args)
  return len === COMMITMENT_ARGS_LEGACY_LEN || len === COMMITMENT_ARGS_FEATURES_LEN
}

function findCommitmentOutput(outputs: { lock: CkbScript }[], codeHash: string): number {
  const target = codeHash.toLowerCase()
  if (target) return outputs.findIndex((o) => o.lock.code_hash.toLowerCase() === target)
  return outputs.findIndex((o) => hasCommitmentArgs(o.lock.args))
}

function settlementPaymentHashLen(lockArgs: string): number {
  if (scriptArgsByteLength(lockArgs) !== COMMITMENT_ARGS_FEATURES_LEN) return 20
  return parseInt(lockArgs.slice(-2), 16) & 1 ? 32 : 20
}

function commitmentDelayMs(lockArgs: string): number | null {
  const data = lockArgs.startsWith('0x') ? lockArgs.slice(2) : lockArgs
  if (data.length < 56) return null
  const epoch = parseEpoch(littleEndianHexToBigInt(data.substring(40, 56)))
  const length = Number(epoch.length)
  const fraction = length > 0 ? Number(epoch.index) / length : 0
  return Math.round((Number(epoch.number) + fraction) * EPOCH_DURATION_MS)
}

async function getTxView(rpcUrl: CkbEndpoint, txHash: string): Promise<CkbTxView | null> {
  return callCkbRpc<CkbTxView | null>(rpcUrl, 'get_transaction', [txHash])
}

async function isCellLive(rpcUrl: CkbEndpoint, txHash: string, index: number): Promise<boolean> {
  const res = await callCkbRpc<{ status?: string } | null>(rpcUrl, 'get_live_cell', [
    { tx_hash: txHash, index: `0x${index.toString(16)}` },
    false,
  ])
  return res?.status === 'live'
}

async function getBlockTimestamp(rpcUrl: CkbEndpoint, blockHash: string | null | undefined): Promise<number | null> {
  if (!blockHash) return null
  try {
    const header = await getBlockHeader(rpcUrl, blockHash)
    return header ? parseInt(header.timestamp, 16) : null
  } catch {
    return null
  }
}

function findSpentInputIndex(view: CkbTxView, txHash: string, index: number): number {
  if (!view.transaction) return -1
  const target = txHash.toLowerCase()
  return view.transaction.inputs.findIndex(
    (input) =>
      input.previous_output.tx_hash.toLowerCase() === target &&
      parseInt(input.previous_output.index, 16) === index,
  )
}

async function findSpendingTx(rpcUrl: CkbEndpoint, lock: CkbScript, txHash: string, index: number): Promise<SpendingTx | null> {
  const res = await getTransactions(rpcUrl, { script: lock, script_type: 'lock', script_search_mode: 'exact' }, 'asc', '0x64')
  const candidates = Array.from(new Set((res?.objects ?? []).filter((o) => o.io_type === 'input').map((o) => o.tx_hash)))
  for (const candidate of candidates) {
    const view = await getTxView(rpcUrl, candidate)
    if (!view) continue
    const inputIndex = findSpentInputIndex(view, txHash, index)
    if (inputIndex >= 0) return { txHash: candidate, view, inputIndex }
  }
  return null
}

function parseSettlementStep(
  txHash: string,
  witness: string | undefined,
  lockArgs: string,
  timestamp: number | null,
): CommitmentSettlementStep {
  const step: CommitmentSettlementStep = {
    txHash,
    timestamp,
    revocation: false,
    parsed: false,
    htlcs: [],
    localAmount: null,
    remoteAmount: null,
    unlocks: [],
  }
  if (!witness || !hasCommitmentArgs(lockArgs)) return step
  let parsed: ParsedWitness
  try {
    parsed = parseWitnessV2(witness, settlementPaymentHashLen(lockArgs))
  } catch {
    return step
  }
  if (parsed.unlock_count === 0) {
    step.revocation = true
    step.parsed = true
    return step
  }
  const settlement = parsed.settlement
  if (!settlement) return step
  step.parsed = true
  step.localAmount = settlement.settlement_local_amount
  step.remoteAmount = settlement.settlement_remote_amount
  step.htlcs = settlement.htlcs.map((htlc, index): CommitmentHtlc => ({
    index,
    offered: (htlc.htlc_type & 1) === 0,
    paymentHash: htlc.payment_hash,
    amount: htlc.payment_amount,
    expiryMs: Number(htlc.htlc_expiry_timestamp),
  }))
  step.unlocks = settlement.unlocks.map((unlock): CommitmentUnlock => {
    if (unlock.unlock_type === 0xFE) return { kind: 'remoteBalance', htlc: null, amount: settlement.settlement_remote_amount }
    if (unlock.unlock_type === 0xFF) return { kind: 'localBalance', htlc: null, amount: settlement.settlement_local_amount }
    const htlc = step.htlcs[unlock.unlock_type]
    if (!htlc) return { kind: 'unknown', htlc: null, amount: null }
    return { kind: unlock.with_preimage === 1 ? 'htlcPreimage' : 'htlcTimeout', htlc, amount: htlc.amount }
  })
  return step
}

function remainingAfter(step: CommitmentSettlementStep): CommitmentRemaining | null {
  if (!step.parsed || step.revocation) return null
  const unlockedHtlcs = new Set(step.unlocks.map((u) => u.htlc?.index))
  const claimed = new Set(step.unlocks.map((u) => u.kind))
  return {
    htlcs: step.htlcs.filter((h) => !unlockedHtlcs.has(h.index)),
    localAmount: claimed.has('localBalance') ? '0' : step.localAmount ?? '0',
    remoteAmount: claimed.has('remoteBalance') ? '0' : step.remoteAmount ?? '0',
  }
}

export async function traceCommitmentSettlement(
  rpcUrl: CkbEndpoint,
  commitmentCodeHash: string,
  fundingOutPoint: { txHash: string; index: number },
  knownCommitmentTxHash: string | null,
  previous: CommitmentSettlementReport | null = null,
): Promise<CommitmentSettlementReport> {
  if (previous?.status === 'settling' && previous.liveCell && !previous.truncated) {
    if (await isCellLive(rpcUrl, previous.liveCell.txHash, previous.liveCell.index)) return previous
  }

  const report: CommitmentSettlementReport = {
    status: 'fundingUnknown',
    commitmentTxHash: knownCommitmentTxHash,
    commitmentTxStatus: null,
    commitmentTimestamp: null,
    delayMs: null,
    liveCell: null,
    remaining: null,
    steps: [],
    lastActivityAt: null,
    truncated: false,
  }

  if (await isCellLive(rpcUrl, fundingOutPoint.txHash, fundingOutPoint.index)) {
    report.status = 'fundingLive'
    if (knownCommitmentTxHash) {
      const view = await getTxView(rpcUrl, knownCommitmentTxHash)
      report.commitmentTxStatus = view?.tx_status?.status ?? 'unknown'
    }
    return report
  }

  const fundingTx = await getTxView(rpcUrl, fundingOutPoint.txHash)
  const fundingOutput = fundingTx?.transaction?.outputs[fundingOutPoint.index]
  if (!fundingOutput || fundingTx?.tx_status.status !== 'committed') return report

  let closing: SpendingTx | null = null
  if (knownCommitmentTxHash) {
    const view = await getTxView(rpcUrl, knownCommitmentTxHash)
    if (view?.tx_status.status === 'committed') {
      const inputIndex = findSpentInputIndex(view, fundingOutPoint.txHash, fundingOutPoint.index)
      if (inputIndex >= 0) closing = { txHash: knownCommitmentTxHash, view, inputIndex }
    }
  }
  if (!closing) closing = await findSpendingTx(rpcUrl, fundingOutput.lock, fundingOutPoint.txHash, fundingOutPoint.index)
  if (!closing?.view.transaction) {
    report.status = 'untraceable'
    return report
  }

  report.commitmentTxHash = closing.txHash
  report.commitmentTxStatus = closing.view.tx_status.status
  report.commitmentTimestamp = await getBlockTimestamp(rpcUrl, closing.view.tx_status.block_hash)
  report.lastActivityAt = report.commitmentTimestamp

  let cellTxHash = closing.txHash
  let outputs = closing.view.transaction.outputs
  let cellIndex = findCommitmentOutput(outputs, commitmentCodeHash)
  if (cellIndex < 0) {
    report.status = 'cooperative'
    return report
  }
  report.delayMs = commitmentDelayMs(outputs[cellIndex].lock.args)

  for (let i = 0; i < MAX_SETTLEMENT_STEPS; i += 1) {
    const cell = outputs[cellIndex]
    if (await isCellLive(rpcUrl, cellTxHash, cellIndex)) {
      report.status = 'settling'
      report.liveCell = { txHash: cellTxHash, index: cellIndex, capacity: cell.capacity }
      const lastStep = report.steps[report.steps.length - 1]
      report.remaining = lastStep ? remainingAfter(lastStep) : null
      return report
    }
    const spender = await findSpendingTx(rpcUrl, cell.lock, cellTxHash, cellIndex)
    if (!spender?.view.transaction) {
      report.status = 'untraceable'
      return report
    }
    const timestamp = await getBlockTimestamp(rpcUrl, spender.view.tx_status.block_hash)
    const step = parseSettlementStep(spender.txHash, spender.view.transaction.witnesses[spender.inputIndex], cell.lock.args, timestamp)
    report.steps.push(step)
    report.lastActivityAt = timestamp ?? report.lastActivityAt
    if (step.revocation) {
      report.status = 'revoked'
      return report
    }
    const nextIndex = findCommitmentOutput(spender.view.transaction.outputs, cell.lock.code_hash)
    if (nextIndex < 0) {
      report.status = 'settled'
      return report
    }
    cellTxHash = spender.txHash
    outputs = spender.view.transaction.outputs
    cellIndex = nextIndex
  }

  report.status = 'settling'
  report.truncated = true
  return report
}

export type LiveCell = {
  capacity: string
  lock: { code_hash: string; hash_type: string; args: string }
  type: { code_hash: string; hash_type: string; args: string } | null
  data: string
  out_point: { tx_hash: string; index: string }
}

type GetCellsResult = {
  objects: {
    output: {
      capacity: string
      lock: { code_hash: string; hash_type: string; args: string }
      type?: { code_hash: string; hash_type: string; args: string } | null
    }
    output_data: string
    out_point: { tx_hash: string; index: string }
  }[]
  last_cursor: string
}

export const DEFAULT_GET_CELLS_LIMIT = '0x64'

export async function getCells(
  rpcUrl: string,
  lockScript: { code_hash: string; hash_type: string; args: string },
  cursor: string | null = null,
  limit: string = DEFAULT_GET_CELLS_LIMIT,
): Promise<{ cells: LiveCell[]; lastCursor: string }> {
  const searchKey = {
    script: lockScript,
    script_type: 'lock',
    script_search_mode: 'exact',
    with_data: true,
  }
  const params: unknown[] = [searchKey, 'asc', limit]
  if (cursor) params.push(cursor)
  const result = await callCkbRpc<GetCellsResult>(rpcUrl, 'get_cells', params)
  const cells: LiveCell[] = (result?.objects ?? []).map((obj) => ({
    capacity: obj.output.capacity,
    lock: obj.output.lock,
    type: obj.output.type ?? null,
    data: obj.output_data ?? '0x',
    out_point: obj.out_point,
  }))
  return { cells, lastCursor: result?.last_cursor ?? '' }
}

export async function getAllCells(
  rpcUrl: string,
  lockScript: { code_hash: string; hash_type: string; args: string },
  limit: string = DEFAULT_GET_CELLS_LIMIT,
): Promise<LiveCell[]> {
  const allCells: LiveCell[] = []
  let cursor: string | null = null
  for (;;) {
    const { cells, lastCursor } = await getCells(rpcUrl, lockScript, cursor, limit)
    allCells.push(...cells)
    if (!lastCursor || lastCursor === cursor || cells.length === 0) break
    cursor = lastCursor
  }
  return allCells
}

export type UdtBalance = {
  name: string
  typeScript: { code_hash: string; hash_type: string; args: string }
  balance: bigint
  cellCount: number
}

export type AccountBalance = {
  ckbBalance: bigint
  ckbCellCount: number
  ckbFreeBalance: bigint
  ckbFreeCellCount: number
  ckbInUdtBalance: bigint
  ckbInUdtCellCount: number
  udtBalances: UdtBalance[]
  cells: LiveCell[]
  network: CkbNetwork
}

function buildScriptKey(script: { code_hash: string; hash_type: string; args: string }): string {
  return `${script.code_hash.toLowerCase()}:${script.hash_type}:${script.args.toLowerCase()}`
}

export function computeAccountBalance(
  cells: LiveCell[],
  udtCfgInfos: { name: string; script: { code_hash: string; hash_type: string; args: string } }[],
  network: CkbNetwork,
): AccountBalance {
  let ckbBalance = 0n
  let ckbCellCount = 0
  let ckbFreeBalance = 0n
  let ckbFreeCellCount = 0
  let ckbInUdtBalance = 0n
  let ckbInUdtCellCount = 0
  const udtMap = new Map<string, UdtBalance>()

  const udtCfgMap = new Map<string, { name: string; script: { code_hash: string; hash_type: string; args: string } }>()
  for (const udt of udtCfgInfos) {
    udtCfgMap.set(buildScriptKey(udt.script), udt)
  }

  for (const cell of cells) {
    ckbBalance += BigInt(cell.capacity)
    ckbCellCount++
    if (cell.type) {
      const matchedUdt = udtCfgMap.get(buildScriptKey(cell.type))
      if (matchedUdt) {
        ckbInUdtBalance += BigInt(cell.capacity)
        ckbInUdtCellCount++
        const key = buildScriptKey(matchedUdt.script)
        const existing = udtMap.get(key)
        const dataHex = cell.data.startsWith('0x') ? cell.data.slice(2) : cell.data
        let amount = 0n
        if (dataHex.length >= U128_HEX_LEN) {
          amount = toIntFromBigUint128Le('0x' + dataHex.substring(0, U128_HEX_LEN))
        }
        if (existing) {
          existing.balance += amount
          existing.cellCount++
        } else {
          udtMap.set(key, {
            name: matchedUdt.name,
            typeScript: matchedUdt.script,
            balance: amount,
            cellCount: 1,
          })
        }
      } else {
        ckbFreeBalance += BigInt(cell.capacity)
        ckbFreeCellCount++
      }
    } else {
      ckbFreeBalance += BigInt(cell.capacity)
      ckbFreeCellCount++
    }
  }

  return {
    ckbBalance,
    ckbCellCount,
    ckbFreeBalance,
    ckbFreeCellCount,
    ckbInUdtBalance,
    ckbInUdtCellCount,
    udtBalances: Array.from(udtMap.values()),
    cells,
    network,
  }
}

export function formatCkbBalance(shannons: bigint): string {
  const shannonsPerCkb = BigInt(SHANNON_PER_CKB)
  const wholeCkb = shannons / shannonsPerCkb
  const fractionShannons = shannons % shannonsPerCkb
  if (fractionShannons === 0n) return wholeCkb.toString()
  let fractionStr = fractionShannons.toString().padStart(8, '0')
  fractionStr = fractionStr.replace(/0+$/, '')
  return `${wholeCkb.toString()}.${fractionStr}`
}

export function formatChannelAmount(value: string | null, isUdt: boolean): string {
  if (value == null) return '—'
  try {
    const amount = BigInt(value)
    return isUdt ? `${amount.toString()} UDT` : `${formatCkbBalance(amount)} CKB`
  } catch {
    return value
  }
}

const NETWORK_PREFIX: Record<string, string> = { testnet: 'ckt', mainnet: 'ckb' }

export function lockScriptToAddress(
  lockScript: { code_hash: string; hash_type: string; args: string },
  network: CkbNetwork,
): string | null {
  try {
    const prefix = NETWORK_PREFIX[network]
    if (!prefix) return null
    const script = Script.from({
      codeHash: lockScript.code_hash,
      hashType: lockScript.hash_type,
      args: lockScript.args,
    })
    return new Address(script, prefix).toString()
  } catch {
    return null
  }
}
