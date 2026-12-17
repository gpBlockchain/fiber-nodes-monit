import { callFiberRpc } from './rpc'
import { detectNetworkByChainHash, resolveNetworkConfig, traceCommitmentSettlement } from './ckb'
import { traceIssue } from './tlcInspection'
import type { MonitoredNode } from './storage'
import {
  buildMonitoredChannel, checkKeyOf, isForceClosePhase, pruneTlcFirstSeen, selectTlcChannels,
  type MonitoredChannel, type OnchainCheck, type TlcMonitorNodeResult, type TlcMonitorScan,
} from './tlcMonitor'

type JsonObj = Record<string, unknown>

export type NodeSummary = {
  nodeId: string
  ok: boolean
  updatedAt: number
  latencyMs: number
  nodeInfo?: JsonObj
  peersCount?: number
  channelsCount?: number
  error?: string
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIndex = 0
  let active = 0

  return new Promise((resolve, reject) => {
    if (!items.length) {
      resolve(results)
      return
    }

    const runNext = () => {
      if (nextIndex >= items.length) {
        if (active === 0) {
          resolve(results)
        }
        return
      }

      const currentIndex = nextIndex
      nextIndex += 1
      active += 1

      fn(items[currentIndex], currentIndex)
        .then((res) => {
          results[currentIndex] = res
        })
        .catch((err) => {
          reject(err)
        })
        .finally(() => {
          active -= 1
          runNext()
        })
    }

    const initial = Math.min(concurrency, items.length)
    for (let i = 0; i < initial; i += 1) {
      runNext()
    }
  })
}

type ChainIssue = { node: string; channelId: string; error: string }

export async function checkFunding(channels: MonitoredChannel[], options: {
  endpoint: (defaultUrl: string) => Parameters<typeof traceCommitmentSettlement>[0]
  describeError: (error: unknown) => string
  onRemaining?: (count: number) => void
}) {
  const jobs = new Map<string, MonitoredChannel>()
  const checks: Record<string, OnchainCheck> = {}
  const issues: ChainIssue[] = []
  const issue = (c: MonitoredChannel, error: string) => ({ node: c.nodeName, channelId: c.channelId, error })
  for (const channel of channels) {
    const key = checkKeyOf(channel)
    if (!key) issues.push(issue(channel, 'missing chain hash or funding outpoint'))
    else if (!jobs.has(key)) jobs.set(key, channel)
  }
  let remaining = jobs.size
  options.onRemaining?.(remaining)
  const results = await runWithConcurrency([...jobs], 4, async ([key, channel]) => {
    const cfg = resolveNetworkConfig(detectNetworkByChainHash(channel.chainHash ?? ''))
    try {
      const knownTx = isForceClosePhase(channel.phase) ? channel.knownCommitmentTxHash : null
      const report = await traceCommitmentSettlement(options.endpoint(cfg.rpcUrl), cfg.commitmentCodeHash, channel.outpoint!, knownTx)
      checks[key] = { status: 'done', report, error: null, checkedAt: Date.now() }
      const problem = traceIssue(report)
      if (problem === 'incompleteTrace') return issue(channel, 'incomplete settlement trace')
      if (problem === 'missingTimestamp') return issue(channel, 'missing commitment timestamp')
      return problem ? issue(channel, problem) : null
    } catch (err) {
      const error = options.describeError(err)
      checks[key] = { status: 'error', report: null, error, checkedAt: Date.now() }
      return issue(channel, error)
    } finally {
      options.onRemaining?.(--remaining)
    }
  })
  for (const result of results) if (result) issues.push(result)
  return { checks, issues, uniqueOutpoints: jobs.size }
}

export async function fetchNodeSummary(node: MonitoredNode, rpc = callFiberRpc): Promise<NodeSummary> {
  const started = performance.now()
  try {
    const nodeInfo = await rpc<JsonObj>(node, 'node_info')
    const peers = await rpc<{ peers: unknown[] }>(node, 'list_peers')
    const channels = await rpc<{ channels: unknown[] }>(node, 'list_channels', {
      include_closed: true,
    })

    if (!nodeInfo || typeof nodeInfo !== 'object' || Array.isArray(nodeInfo)) throw new Error('Invalid node_info result')
    if (!Array.isArray(peers?.peers)) throw new Error('Invalid list_peers result')
    if (!Array.isArray(channels?.channels)) throw new Error('Invalid list_channels result')
    const peersCount = peers.peers.length
    const channelsCount = channels.channels.length
    const latencyMs = Math.max(0, Math.round(performance.now() - started))

    return {
      nodeId: node.id,
      ok: true,
      updatedAt: Date.now(),
      latencyMs,
      nodeInfo,
      peersCount,
      channelsCount,
    }
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started))
    return {
      nodeId: node.id,
      ok: false,
      updatedAt: Date.now(),
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

function peerKey(field: MonitoredChannel['peerField'], value: string) {
  return field === 'pubkey' ? 'key:' + value.toLowerCase().replace(/^0x/, '') : 'id:' + value
}

async function readPeerConnections(
  node: MonitoredNode,
  rpc: typeof callFiberRpc,
  channels: MonitoredChannel[],
): Promise<string | undefined> {
  if (!channels.some(c => c.peer)) return
  try {
    const result = await rpc<{ peers: JsonObj[] }>(node, 'list_peers')
    if (!Array.isArray(result?.peers)) return 'Invalid list_peers result'
    const connected = new Set<string>()
    const complete = { pubkey: true, peer_id: true }
    for (const peer of result.peers) {
      for (const field of ['pubkey', 'peer_id'] as const) {
        const value = peer?.[field]
        if (typeof value === 'string' && value) connected.add(peerKey(field, value))
        else complete[field] = false
      }
    }
    for (const channel of channels) {
      if (!channel.peer) continue
      if (connected.has(peerKey(channel.peerField, channel.peer))) channel.peerConnected = true
      else if (complete[channel.peerField]) channel.peerConnected = false
    }
    if (channels.some(c => c.peer && c.peerConnected == null)) return 'Incomplete list_peers identifiers'
  } catch (err) {
    return err instanceof Error ? err.message : 'list_peers failed'
  }
}

async function scanNodeForTlcMonitor(
  node: MonitoredNode,
  firstSeen: Map<string, number>,
  scannedAt: number,
  rpc: typeof callFiberRpc,
  hash?: string,
): Promise<{ result: TlcMonitorNodeResult; channels: MonitoredChannel[] }> {
  const owner = { nodeId: node.id, nodeName: node.name }
  try {
    const [nodeInfo, channelsRes] = await Promise.all([
      rpc<JsonObj>(node, 'node_info'),
      rpc<{ channels: unknown[] }>(node, 'list_channels', { include_closed: true }),
    ])
    if (!nodeInfo || typeof nodeInfo !== 'object' || Array.isArray(nodeInfo)) throw new Error('Invalid node_info result')
    if (!Array.isArray(channelsRes?.channels)) throw new Error('Invalid list_channels result')
    const chainHash = typeof nodeInfo.chain_hash === 'string' ? nodeInfo.chain_hash : null
    const pubkey = typeof nodeInfo.pubkey === 'string' ? nodeInfo.pubkey : typeof nodeInfo.node_id === 'string' ? nodeInfo.node_id : null
    const rawChannels = channelsRes.channels
    const incompleteChannels = rawChannels.filter(raw => {
      const c = raw as JsonObj | null
      return !c?.channel_id || !c.state || !Array.isArray(c.pending_tlcs)
    }).length
    const channels = selectTlcChannels(rawChannels
      .map(raw => buildMonitoredChannel(owner, raw, chainHash, firstSeen, scannedAt))
      .filter((c): c is MonitoredChannel => c !== null), hash)
    const peerError = await readPeerConnections(node, rpc, channels)
    return {
      result: {
        ...owner, ok: true, error: null, chainHash, pubkey, channelCount: rawChannels.length, peerError,
        incompleteChannels: incompleteChannels || undefined,
      },
      channels,
    }
  } catch (err) {
    return {
      result: {
        ...owner,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        chainHash: null,
        channelCount: 0,
      },
      channels: [],
    }
  }
}

export async function scanTlcNodes(
  nodes: MonitoredNode[],
  firstSeen: Map<string, number>,
  onProgress?: () => void,
  rpc = callFiberRpc,
  hash?: string,
): Promise<TlcMonitorScan> {
  const scannedAt = Date.now()
  const perNode = await runWithConcurrency(nodes, 10, async (node) => {
    const res = await scanNodeForTlcMonitor(node, firstSeen, scannedAt, rpc, hash)
    onProgress?.()
    return res
  })
  const scan: TlcMonitorScan = {
    scannedAt,
    nodes: perNode.map((r) => r.result),
    channels: perNode.flatMap((r) => r.channels),
  }
  const aliases = new Map<string, string>()
  for (const node of scan.nodes) {
    if (node.chainHash && node.pubkey) aliases.set(`${node.chainHash}|${node.pubkey}`.toLowerCase(), node.nodeName)
  }
  for (const channel of scan.channels) {
    if (channel.chainHash && channel.peer) channel.peerName = aliases.get(`${channel.chainHash}|${channel.peer}`.toLowerCase())
  }
  pruneTlcFirstSeen(firstSeen, scan)
  return scan
}
