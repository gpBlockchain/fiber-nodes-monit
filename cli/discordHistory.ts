import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isNodeStatus } from '../src/lib/inspectionSummary.ts'
import { WARNING_LEAD_MS } from '../src/lib/tlcMonitor.ts'
import type { InspectionFinding } from '../src/lib/tlcInspection'
import { openReport } from './history.ts'
import { validHash } from './discordPayments.ts'

export type CheckReport = ReturnType<typeof openReport>
export type NoticeFinding = InspectionFinding & { statusChange?: 'new' | 'escalated' | 'ongoing' }
export type Payment = NonNullable<CheckReport['payments']>[number]
type Route = Payment['routes'][number]
export type Leg = NonNullable<Route['inbound']>
export type Hop = Route & {
  previous?: Pick<Leg, 'displayAmount' | 'expiryMs' | 'tlcId' | 'direction'> & { status: string | null; scannedAtMs: number }
}

function identity(route: Hop, inbound: boolean, id: string | null) {
  const side = inbound ? route.upstreamChannel : route.downstreamChannel
  const point = side?.onchain?.fundingOutpoint
  if (!route.chainHash || !point?.txHash || !side?.channelId || !id || !/^(0x[0-9a-f]+|\d+)$/i.test(id)) return null
  return JSON.stringify([route.node, route.chainHash, side.channelId, point.txHash, point.index, inbound, String(BigInt(id))])
}

export function historyLookup(report: CheckReport) {
  const hashes = new Set(report.nodes.flatMap(n => n.findings?.map(f => f.paymentHash?.toLowerCase()) ?? []))
  const pending = new Set<{ hash: string; route: Hop; inbound: boolean; key: string }>()
  for (const payment of report.payments ?? []) {
    const hash = payment.paymentHash?.toLowerCase()
    if (!hash || !hashes.has(hash)) continue
    for (const route of payment.routes) {
      const inbound = !route.inbound
      const side = inbound ? route.upstreamChannel : route.downstreamChannel
      const ref = inbound ? route.outbound : route.inbound
      if (side?.source !== 'forwarding' || !side.lookupEmpty || ref?.forwardingChannelId !== side.channelId) continue
      const key = identity(route, inbound, ref.forwardingTlcId)
      if (key) pending.add({ hash, route, inbound, key })
    }
  }
  return {
    pending,
    apply(previous: CheckReport) {
      if (previous.scannedAtMs >= report.scannedAtMs) return
      for (const item of pending) {
        const { hash, route, inbound, key } = item
        const matches = previous.payments?.filter(p => p.paymentHash?.toLowerCase() === hash)
          .flatMap(p => p.routes.filter(r => {
            const leg = inbound ? r.inbound : r.outbound
            return leg && identity(r, inbound, leg.tlcId) === key
          })) ?? []
        if (!matches.length) continue
        pending.delete(item)
        if (matches.length !== 1) continue
        const leg = inbound ? matches[0].inbound : matches[0].outbound
        const anchor = inbound ? route.outbound : route.inbound
        if (!leg || !anchor || leg.direction !== (inbound ? 'inbound' : 'outbound') ||
            leg.forwardingChannelId !== anchor.channelId ||
            identity(route, !inbound, leg.forwardingTlcId) !== identity(route, !inbound, anchor.tlcId) ||
            !identity(route, !inbound, anchor.tlcId)) continue
        route.previous = { direction: leg.direction, tlcId: leg.tlcId, displayAmount: leg.displayAmount,
          status: leg.offchain.status, expiryMs: leg.expiryMs, scannedAtMs: previous.scannedAtMs }
      }
    },
  }
}

type Artifact = {
  id: number
  name: string
  created_at: string
  expired: boolean
  size_in_bytes: number
  workflow_run?: { id: number; head_branch: string; repository_id?: number; head_repository_id?: number }
}

export type ArchivedRun = { id: number; runId: number; attempt: string; createdAtMs: number }

export function archiveClient(dir: string, repo: string, key: string) {
  const api = (path: string) => execFileSync('gh', ['api', 'repos/' + repo + '/actions' + path], {
    timeout: 12_000, maxBuffer: 8_000_000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: process.env.GH_TOKEN },
  })
  return {
    api,
    list(page: number) {
      const { artifacts } = JSON.parse(api('/artifacts?per_page=100&page=' + page).toString()) as { artifacts: Artifact[] }
      const items: ArchivedRun[] = []
      for (const item of artifacts) {
        const run = item.workflow_run
        const attempt = /^fiber-tlc-history-(\d+)$/.exec(item.name)?.[1]
        if (!attempt || item.expired || item.size_in_bytes > 8_000_000 || run?.head_branch !== 'main' ||
            run.repository_id !== run.head_repository_id || !Number.isSafeInteger(item.id) || !Number.isSafeInteger(run.id)) continue
        items.push({ id: item.id, runId: run.id, attempt, createdAtMs: Date.parse(item.created_at) })
      }
      return { items, hasMore: artifacts.length === 100 }
    },
    read(item: ArchivedRun) {
      const zip = join(dir, 'fiber-history.zip')
      try {
        writeFileSync(zip, api('/artifacts/' + item.id + '/zip'), { mode: 0o600 })
        const file = execFileSync('unzip', ['-p', zip, 'fiber-check-' + item.runId + '-' + item.attempt + '.enc'], {
          timeout: 3000, maxBuffer: 8_000_000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH },
        })
        return openReport(file, key)
      } finally {
        rmSync(zip, { force: true })
      }
    },
  }
}

function statusIdentity(report: CheckReport, node: string, f: InspectionFinding) {
  if (f.level !== 'warning' || !validHash(f.channelId)) return null
  const key = (chain: string | null, point: { txHash: string; index: number } | null | undefined, ...fields: unknown[]) =>
    validHash(chain) && point && validHash(point.txHash) && Number.isSafeInteger(point.index) && point.index >= 0
      ? JSON.stringify([node, chain, f.channelId, point.txHash, point.index, f.reason, ...fields]) : null
  if (f.reason === 'chainConflict' && f.forceClose) {
    const matches = report.forceCloses?.filter(c => c.node === node && c.channelId === f.channelId)
    if (matches?.length !== 1) return null
    const [c] = matches
    return c.result === 'cooperativeOnchain' && c.channelPhase === 'forceClosing' &&
      c.paymentHashes.length === 0 && validHash(c.commitmentTxHash)
      ? key(c.chainHash, c.fundingOutpoint, c.commitmentTxHash) : null
  }
  if (f.reason !== 'peerDisconnected' || !validHash(f.paymentHash) || !f.tlcId || !f.expiryMs ||
      (f.direction !== 'inbound' && f.direction !== 'outbound')) return null
  const matches = report.payments?.filter(p => p.paymentHash === f.paymentHash).flatMap(p => p.routes)
    .filter(r => {
      const leg = f.direction === 'inbound' ? r.inbound : r.outbound
      return r.node === node && leg?.channelId === f.channelId && leg?.tlcId === f.tlcId &&
        leg?.expiryMs === f.expiryMs && leg?.onchain.channelStatus === 'fundingLive'
    })
  if (matches?.length !== 1) return null
  const [r] = matches
  const leg = f.direction === 'inbound' ? r.inbound : r.outbound
  return key(r.chainHash, leg?.onchain.fundingOutpoint, f.direction, f.paymentHash, f.tlcId, f.expiryMs,
    leg?.asset, leg?.amount, leg?.forwardingChannelId, leg?.forwardingTlcId)
}

function urgency(report: CheckReport, f: InspectionFinding) {
  if (!f.expiryMs) return 0
  const left = f.expiryMs - report.assessedAtMs
  const windowMs = report.windowMinutes * 60_000
  return left <= 0 ? 3 : left <= windowMs ? 2 : left <= windowMs + WARNING_LEAD_MS ? 1 : 0
}

export function compareNodeStatus(current: CheckReport, previous: CheckReport) {
  if (previous.scannedAtMs >= current.scannedAtMs || [current, previous].some(report =>
    report.status !== 'complete' || !Number.isSafeInteger(report.assessedAtMs) || !report.windowMinutes ||
    new Set(report.nodes.map(n => n.node)).size !== report.nodes.length ||
    report.nodes.some(n => !n.complete || !n.findings || n.findingCount !== n.findings.length))) return
  const before = new Map<string, number>()
  for (const n of previous.nodes) for (const f of n.findings ?? []) {
    const id = statusIdentity(previous, n.node, f)
    if (id) before.set(id, urgency(previous, f))
  }
  for (const n of current.nodes) for (const f of n.findings ?? []) {
    if (!isNodeStatus(f)) continue
    const id = statusIdentity(current, n.node, f)
    if (!id) continue
    const last = before.get(id)
    const finding: NoticeFinding = f
    finding.statusChange = last == null ? 'new' : urgency(current, f) > last ? 'escalated' : 'ongoing'
  }
}

type Run = { id: number; run_attempt: number; status: string; updated_at: string }

export function lastDeliveredRun(api: (path: string) => Buffer, env: NodeJS.ProcessEnv) {
  if (env.GITHUB_REF !== 'refs/heads/main') return
  const { workflow_runs: runs } = JSON.parse(api('/workflows/fiber-tlc-inspection.yml/runs?branch=main&per_page=25').toString()) as { workflow_runs: Run[] }
  const candidates = runs.filter(r => String(r.id) !== env.GITHUB_RUN_ID && r.status === 'completed')
  const attempt = Number(env.GITHUB_RUN_ATTEMPT)
  if (Number.isSafeInteger(attempt) && attempt > 1 && /^\d+$/.test(env.GITHUB_RUN_ID ?? '')) {
    const prior = JSON.parse(api('/runs/' + env.GITHUB_RUN_ID + '/attempts/' + (attempt - 1)).toString()) as Run
    if (prior.status === 'completed') candidates.push(prior)
  }
  const last = candidates.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]
  if (!last || !Number.isSafeInteger(last.id) || !Number.isSafeInteger(last.run_attempt)) return
  const { jobs } = JSON.parse(api('/runs/' + last.id + '/attempts/' + last.run_attempt + '/jobs').toString()) as {
    jobs: { steps: { name: string; conclusion: string }[] }[]
  }
  if (jobs.some(job => job.steps.some(s => s.name === '发送 Discord 巡检结果' && s.conclusion === 'success'))) return last
}

export function enrichFromArchives(report: CheckReport, dir: string, repo: string, key: string) {
  const lookup = historyLookup(report)
  const hasStatus = report.nodes.some(n => n.findings?.some(isNodeStatus))
  if (!lookup.pending.size && !hasStatus) return
  const total = lookup.pending.size
  const deadline = Date.now() + 75_000
  const client = archiveClient(dir, repo, key)
  let baseline: Run | undefined
  if (hasStatus) {
    try {
      baseline = lastDeliveredRun(client.api, process.env)
    } catch {
      console.log('无法确认上轮通知是否送达，本轮保留提醒。')
    }
  }
  for (let page = 1; page <= 2 && (lookup.pending.size || baseline) && Date.now() < deadline; page++) {
    const { items, hasMore } = client.list(page)
    for (const item of items) {
      if ((!lookup.pending.size && !baseline) || Date.now() >= deadline) break
      const compare = baseline?.id === item.runId && String(baseline.run_attempt) === item.attempt
      if (!compare && (!lookup.pending.size || String(item.runId) === process.env.GITHUB_RUN_ID)) continue
      try {
        const previous = client.read(item)
        if (compare) compareNodeStatus(report, previous)
        lookup.apply(previous)
      } catch {
        continue
      } finally {
        if (compare) baseline = undefined
      }
    }
    if (!hasMore) break
  }
  console.log('Discord 已匹配历史 TLC ' + (total - lookup.pending.size) + '/' + total)
}

if (import.meta.main && process.env.GH_TOKEN) {
  const file = join(process.env.RUNNER_TEMP!, 'fiber-check.json')
  try {
    const report: CheckReport = JSON.parse(readFileSync(file, 'utf8'))
    enrichFromArchives(report, process.env.RUNNER_TEMP!, process.env.GITHUB_REPOSITORY!, process.env.FIBER_HISTORY_KEY!)
    writeFileSync(file + '.tmp', JSON.stringify(report), { mode: 0o600 })
    renameSync(file + '.tmp', file)
  } catch {
    console.log('历史记录不可用，Discord 将使用本轮巡检记录。')
  } finally {
    rmSync(file + '.tmp', { force: true })
  }
}
