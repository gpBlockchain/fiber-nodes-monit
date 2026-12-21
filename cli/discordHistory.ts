import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openReport } from './history.ts'

export type CheckReport = ReturnType<typeof openReport>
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

type Artifact = { id: number; name: string; expired: boolean; size_in_bytes: number; workflow_run?: { id: number; head_branch: string } }

export function enrichFromArchives(report: CheckReport, dir: string, repo: string, key: string) {
  const lookup = historyLookup(report)
  if (!lookup.pending.size) return
  const total = lookup.pending.size
  const deadline = Date.now() + 75_000
  const api = (path: string) => execFileSync('gh', ['api', 'repos/' + repo + '/actions/artifacts' + path], {
    timeout: 12_000, maxBuffer: 8_000_000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: process.env.GH_TOKEN },
  })
  const zip = join(dir, 'fiber-history.zip')
  for (let page = 1; page <= 2 && lookup.pending.size && Date.now() < deadline; page++) {
    const { artifacts } = JSON.parse(api('?per_page=100&page=' + page).toString()) as { artifacts: Artifact[] }
    for (const item of artifacts) {
      if (!lookup.pending.size || Date.now() >= deadline) break
      const run = item.workflow_run
      const attempt = /^fiber-tlc-history-(\d+)$/.exec(item.name)?.[1]
      if (!attempt || item.expired || item.size_in_bytes > 8_000_000 || run?.head_branch !== 'main' ||
          !Number.isSafeInteger(item.id) || !Number.isSafeInteger(run.id) || String(run.id) === process.env.GITHUB_RUN_ID) continue
      try {
        writeFileSync(zip, api('/' + item.id + '/zip'), { mode: 0o600 })
        const file = execFileSync('unzip', ['-p', zip, 'fiber-check-' + run.id + '-' + attempt + '.enc'], {
          timeout: 3000, maxBuffer: 8_000_000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH },
        })
        lookup.apply(openReport(file, key))
      } catch {
        continue
      } finally {
        rmSync(zip, { force: true })
      }
    }
    if (artifacts.length < 100) break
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
