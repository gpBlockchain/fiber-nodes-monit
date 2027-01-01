import assert from 'node:assert/strict'
import test from 'node:test'
import type { ArchivedRun, CheckReport } from '../cli/discordHistory'
import { balanceReports } from '../cli/restoreBalances'
import { balanceHistoryFromReports } from '../src/lib/tlcBalances'

const hour = 3_600_000
const now = Date.UTC(2026, 5, 1)
const expiryMs = now - 10 * 24 * hour
const hash = (n: string) => '0x' + n.repeat(64)

function item(id: number, createdAtMs: number): ArchivedRun {
  return { id, runId: id, attempt: '1', createdAtMs }
}

function snapshot(scannedAtMs: number, status: string, settled = false) {
  const channelId = hash('1')
  const route = {
    node: 'relay', chainHash: hash('2'), verdict: settled ? 'upstreamRefund' : 'pending',
    outbound: {
      channelId, direction: 'outbound', tlcId: '0x1', amount: '100', expiryMs, asset: 'CKB',
      forwardingChannelId: hash('3'), forwardingTlcId: '0x5', offchain: { status },
      onchain: { outcome: 'unknown', channelStatus: settled ? 'settled' : 'fundingLive' },
    },
    downstreamChannel: {
      channelId, phase: settled ? 'settled' : 'offchain', localBalance: '500', remoteBalance: '400',
      receivedTlcBalance: '0', offeredTlcBalance: status === 'Committed' ? '100' : '0',
      onchain: { status: 'done', checkedAtMs: scannedAtMs, channelStatus: settled ? 'settled' : 'fundingLive',
        error: null, fundingOutpoint: { txHash: hash('4'), index: 0 } },
    },
  }
  return { scannedAtMs, status: 'complete', payments: [
    { paymentHash: hash('5'), paidAtRisk: false, routes: [route] },
  ] } as CheckReport
}

test('a settled refund backfills only nearby archives even when the removal occurred many runs ago', () => {
  const items = Array.from({ length: 90 }, (_, i) => item(i + 1, now - (i + 1) * 4 * hour))
  const reads: number[] = []
  const reports = balanceReports({
    list: () => ({ items, hasMore: false }),
    read: a => {
      reads.push(a.id)
      if (a.id === 1) return snapshot(a.createdAtMs, 'RemoveAckConfirmed', true)
      if (a.id === 60) throw new Error('archive unavailable')
      return snapshot(a.createdAtMs, a.createdAtMs < expiryMs - 4 * hour ? 'Committed' : 'RemoveAckConfirmed')
    },
  }, '999', now)
  assert.equal(reads[0], 1)
  assert.ok(reads.length <= 10)
  assert.ok(reads.slice(1).every(id => Math.abs(id - 60) <= 4))
  const samples = balanceHistoryFromReports(reports)
  assert.deepEqual(samples.map(s => [s.status, s.scannedAtMs]), [
    ['Committed', expiryMs - 8 * hour], ['RemoveAckConfirmed', expiryMs - 4 * hour],
  ])
  const previous = { ...reports.at(-1)!, balanceHistory: samples, payments: [] }
  const restored = balanceReports({
    list: () => ({ items, hasMore: true }),
    read: a => {
      assert.equal(a.id, 1)
      return previous
    },
  }, '999', now)
  assert.deepEqual(balanceHistoryFromReports(restored), samples)
})

test('selection excludes current, future, expired, incomplete and unreadable archives', () => {
  const items = [
    item(1, now - 1), item(2, now + 1), item(3, now - 31 * 24 * hour),
    item(4, now - hour), item(5, now - 2 * hour), item(6, now - 3 * hour), item(7, now - 4 * hour),
  ]
  const reads: number[] = []
  const reports = balanceReports({
    list: () => ({ items, hasMore: false }),
    read: a => {
      reads.push(a.id)
      if (a.id === 4) throw new Error('cannot decrypt')
      if (a.id === 5) return snapshot(now + hour, 'Committed')
      const report = snapshot(a.createdAtMs, 'Committed')
      if (a.id === 6) report.status = 'partial'
      return report
    },
  }, '1', now)
  assert.deepEqual(reads, [4, 5, 6, 7])
  assert.deepEqual(reports.map(r => r.scannedAtMs), [now - 4 * hour])
})

test('backfill retries an unresolved warning with a partial cache and caps archive downloads', () => {
  const pages: number[] = []
  const reads: number[] = []
  const previous = { ...snapshot(now - hour, 'RemoveAckConfirmed', true), balanceHistory: [] }
  balanceReports({
    list: page => {
      pages.push(page)
      if (page === 1) return { items: [item(1, now - hour)], hasMore: true }
      return { items: Array.from({ length: 30 }, (_, i) => item(i + 2, expiryMs - i * 60_000)), hasMore: true }
    },
    read: a => {
      reads.push(a.id)
      if (a.id === 1) return previous
      throw new Error('archive unavailable')
    },
  }, '999', now)
  assert.deepEqual(pages, [1, 2])
  assert.equal(reads.length, 13)
})
