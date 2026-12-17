import { detectNetworkByChainHash, resolveNetworkConfig, traceCommitmentSettlement } from '../src/lib/ckb'
import { runWithConcurrency } from '../src/lib/monitorScan'
import type { MonitoredNode } from '../src/lib/storage'
import {
  autoOnchainChannels, checkKeyOf, isForceClosePhase, type MonitoredChannel, type OnchainCheck,
} from '../src/lib/tlcMonitor'
import { UsageError, type Options } from './options'

class RpcError extends Error {}

let requestId = 0

async function request<T>(url: string, method: string, params: unknown[], timeoutMs: number, token?: string): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers.authorization = `Bearer ${token}`
  const id = ++requestId
  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: 'POST', headers, signal, redirect: 'error',
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
    })
    text = await response.text()
  } catch {
    throw new RpcError(`${method}: ${signal.aborted ? 'timeout' : 'request failed'}`)
  }
  if (!response.ok) throw new RpcError(`${method}: HTTP ${response.status}`)
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new RpcError(`${method}: invalid JSON`)
  }
  if (!body || typeof body !== 'object' || !('id' in body) || body.id !== id) throw new RpcError(`${method}: invalid RPC response`)
  if ('error' in body && body.error) {
    const code = typeof body.error === 'object' && 'code' in body.error ? body.error.code : null
    throw new RpcError(`${method}: RPC error${typeof code === 'number' ? ' ' + code : ''}`)
  }
  if (!('result' in body)) throw new RpcError(`${method}: missing result`)
  return body.result as T
}

export function fiberClient(timeoutMs: number) {
  return async <T>(node: MonitoredNode, method: string, params?: unknown): Promise<T> => {
    const args = params == null ? [] : Array.isArray(params) ? params : [params]
    return request<T>(node.rpcUrl, method, args, timeoutMs, node.token)
  }
}

type ChainIssue = { node: string; channelId: string; error: string }

export async function checkChannels(channels: MonitoredChannel[], options: Options) {
  const checks: Record<string, OnchainCheck> = {}
  const issues: ChainIssue[] = []
  const closed = channels.filter(c => isForceClosePhase(c.phase))
  const targets = options.onchain === 'off' ? [] :
    options.onchain === 'all' || options.hash ? (options.command === 'force-close' ? closed : channels)
      : autoOnchainChannels(channels)
  const jobs = new Map<string, MonitoredChannel>()
  const issue = (c: MonitoredChannel, error: string) => ({ node: c.nodeName, channelId: c.channelId, error })
  for (const channel of targets) {
    const key = checkKeyOf(channel)
    if (!key) issues.push(issue(channel, 'missing chain hash or funding outpoint'))
    else if (!jobs.has(key)) jobs.set(key, channel)
  }
  if (options.ckbRpc && new Set([...jobs.values()].map(c => c.chainHash?.toLowerCase())).size > 1) {
    throw new UsageError('A single --ckb-rpc override cannot be used across different chains')
  }

  const results = await runWithConcurrency([...jobs], 4, async ([key, channel]) => {
    const cfg = resolveNetworkConfig(detectNetworkByChainHash(channel.chainHash ?? ''), options.ckbRpc, '')
    const url = options.ckbRpc ?? cfg.rpcUrl
    try {
      if (!url || !channel.outpoint) throw new RpcError('custom chain requires --ckb-rpc')
      const rpc = <T>(method: string, params: unknown[]) => request<T>(url, method, params, options.timeoutMs)
      const knownTx = isForceClosePhase(channel.phase) ? channel.knownCommitmentTxHash : null
      const report = await traceCommitmentSettlement(rpc, cfg.commitmentCodeHash, channel.outpoint, knownTx)
      checks[key] = { status: 'done', report, error: null, checkedAt: Date.now() }
      if (report.status === 'fundingUnknown' || report.status === 'untraceable') return issue(channel, report.status)
      if (report.truncated || report.steps.some(step => !step.parsed)) return issue(channel, 'incomplete settlement trace')
      if (report.status === 'settling' && (report.commitmentTimestamp == null || !Number.isFinite(report.commitmentTimestamp))) {
        return issue(channel, 'missing commitment timestamp')
      }
      return null
    } catch (err) {
      const error = err instanceof RpcError ? err.message : 'invalid settlement data'
      checks[key] = { status: 'error', report: null, error, checkedAt: Date.now() }
      return issue(channel, error)
    }
  })
  for (const result of results) if (result) issues.push(result)
  const coverage = {
    mode: options.onchain,
    forceCloseChannels: closed.length,
    selectedChannels: targets.length,
    uniqueOutpoints: jobs.size,
    issues,
  }
  return { checks, coverage }
}
