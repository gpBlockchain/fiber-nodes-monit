import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { balanceHistoryFromReports } from '../src/lib/tlcBalances.ts'
import { archiveClient, type ArchivedRun, type CheckReport } from './discordHistory.ts'

const HOUR = 3_600_000
const BACKFILL_WINDOW = 16 * HOUR

type ArchiveReader = Pick<ReturnType<typeof archiveClient>, 'list' | 'read'>

export function balanceReports(client: ArchiveReader, currentRunId: string, now = Date.now()) {
  const deadline = Date.now() + 60_000
  const inRange = (ms: number) => Number.isSafeInteger(ms) && ms < now && ms >= now - 30 * 24 * HOUR
  const eligible = (a: ArchivedRun) => String(a.runId) !== currentRunId && inRange(a.createdAtMs)
  const page = client.list(1)
  const items = page.items.filter(eligible).sort((a, b) => b.createdAtMs - a.createdAtMs)
  const seen = new Set<number>()
  const reports: CheckReport[] = []
  function load(item: ArchivedRun) {
    if (seen.has(item.id) || Date.now() >= deadline) return
    seen.add(item.id)
    try {
      const report = client.read(item)
      if (report.status === 'complete' && inRange(report.scannedAtMs)) reports.push(report)
    } catch {
      return
    }
  }
  for (const item of items.slice(0, 4)) {
    load(item)
    if (reports.length) break
  }
  const expiries = reports[0]?.payments?.flatMap(p => p.routes.flatMap(({ verdict, outbound }) =>
    verdict === 'upstreamRefund' && outbound?.offchain.status === 'RemoveAckConfirmed' &&
    outbound.onchain.channelStatus === 'settled' && outbound.expiryMs && inRange(outbound.expiryMs)
      ? [outbound.expiryMs] : []))
  if (!expiries?.length) return reports
  if (page.hasMore && items.at(-1)!.createdAtMs > Math.min(...expiries) - BACKFILL_WINDOW && Date.now() < deadline) {
    items.push(...client.list(2).items.filter(eligible))
  }
  const nearby = items.filter(a => !seen.has(a.id))
    .map(item => ({ item, distance: Math.min(...expiries.map(t => Math.abs(t - item.createdAtMs))) }))
    .filter(a => a.distance <= BACKFILL_WINDOW)
    .sort((a, b) => a.distance - b.distance)
  for (const { item } of nearby.slice(0, 12)) load(item)
  return reports.sort((a, b) => a.scannedAtMs - b.scannedAtMs)
}

if (import.meta.main && process.env.GITHUB_REF === 'refs/heads/main') {
  try {
    const { RUNNER_TEMP, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, FIBER_HISTORY_KEY } = process.env
    if (RUNNER_TEMP && GH_TOKEN && GITHUB_REPOSITORY && GITHUB_RUN_ID && FIBER_HISTORY_KEY) {
      const client = archiveClient(RUNNER_TEMP, GITHUB_REPOSITORY, FIBER_HISTORY_KEY)
      const history = balanceHistoryFromReports(balanceReports(client, GITHUB_RUN_ID))
      writeFileSync(join(RUNNER_TEMP, 'fiber-balances.json'), JSON.stringify(history), { mode: 0o600, flag: 'wx' })
    }
  } catch {
    console.log('无法恢复历史余额，本轮保留未核实的资金风险提醒。')
  }
}
