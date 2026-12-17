import { checkFunding } from '../src/lib/monitorScan'
import type { MonitoredNode } from '../src/lib/storage'
import {
  autoOnchainChannels, checkKeyOf, isForceClosePhase, type MonitoredChannel,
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

export async function checkChannels(channels: MonitoredChannel[], options: Options) {
  const closed = channels.filter(c => isForceClosePhase(c.phase))
  const scope = options.command === 'force-close' ? closed : channels
  const targets = options.onchain === 'off' ? [] : options.onchain === 'all' || options.hash
    ? scope : autoOnchainChannels(channels).filter(c => options.command !== 'force-close' || isForceClosePhase(c.phase))
  if (options.ckbRpc && new Set(targets.filter(checkKeyOf).map(c => c.chainHash?.toLowerCase())).size > 1) {
    throw new UsageError('A single --ckb-rpc override cannot be used across different chains')
  }
  const { checks, issues, uniqueOutpoints } = await checkFunding(targets, {
    endpoint: defaultUrl => {
      const url = options.ckbRpc ?? defaultUrl
      if (!url) throw new RpcError('custom chain requires --ckb-rpc')
      return <T>(method: string, params: unknown[]) => request<T>(url, method, params, options.timeoutMs)
    },
    describeError: err => err instanceof RpcError ? err.message : 'invalid settlement data',
  })
  const coverage = {
    mode: options.onchain, forceCloseChannels: closed.length, selectedChannels: targets.length, uniqueOutpoints, issues,
  }
  return { checks, coverage }
}
