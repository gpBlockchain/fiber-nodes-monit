import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { gzipSync, gunzipSync } from 'node:zlib'
import { balanceHistoryFromReports } from '../src/lib/tlcBalances.ts'
import type { run } from './report'
import type { InspectionVerdict } from '../src/lib/tlcInspection'

type Report = Extract<Awaited<ReturnType<typeof run>>['output'], { verdict: InspectionVerdict }>
const header = Buffer.from('FTLC1')

function keyBytes(value: string) {
  if (!/^[a-f\d]{64}$/i.test(value.trim())) throw new Error('Invalid history key')
  return Buffer.from(value.trim(), 'hex')
}

function parseReport(raw: string): Report {
  const report: Report = JSON.parse(raw)
  if (report.schemaVersion !== 1 || report.command !== 'check' || !Number.isSafeInteger(report.scannedAtMs) ||
      !Array.isArray(report.nodes) || !Array.isArray(report.payments) || !Array.isArray(report.forceCloses)) {
    throw new Error('Expected a check report with evidence')
  }
  return report
}

export function sealReport(raw: string, key: string) {
  parseReport(raw)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyBytes(key), nonce)
  cipher.setAAD(header)
  const encrypted = Buffer.concat([cipher.update(gzipSync(raw)), cipher.final()])
  return Buffer.concat([header, nonce, cipher.getAuthTag(), encrypted])
}

export function openReport(file: Buffer, key: string) {
  if (!file.subarray(0, header.length).equals(header)) throw new Error('Unsupported history format')
  const body = file.subarray(header.length)
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(key), body.subarray(0, 12))
  decipher.setAAD(header)
  decipher.setAuthTag(body.subarray(12, 28))
  const compressed = Buffer.concat([decipher.update(body.subarray(28)), decipher.final()])
  return parseReport(gunzipSync(compressed).toString('utf8'))
}

export async function readHistory(args: string[]) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: { hash: { type: 'string' }, balances: { type: 'boolean' }, pretty: { type: 'boolean' } },
  })
  const hash = values.hash?.toLowerCase()
  if (positionals.length !== 1 || (hash !== undefined && (values.balances || !/^0x[a-f\d]{64}$/.test(hash)))) throw new Error('Invalid history query')
  const path = positionals[0]
  const key = process.env.FIBER_HISTORY_KEY || await readFile(join(homedir(), '.config/fiber-monitor/history.key'), 'utf8')
  const files = (await stat(path)).isDirectory()
    ? (await readdir(path)).filter(name => /^fiber-check-[\d-]+\.enc$/.test(name)).map(name => join(path, name))
    : [path]
  if (!files.length) throw new Error('No history files')
  const snapshots = []
  const reports: Report[] = []
  for (const file of files) {
    const report = openReport(await readFile(file), key)
    if (values.balances) {
      reports.push(report)
      continue
    }
    if (!hash) {
      snapshots.push(report)
      continue
    }
    const payment = report.payments?.find(group => group.paymentHash === hash)
    const findings = report.nodes.flatMap(n => (n.findings ?? [])
      .filter(f => f.paymentHash?.toLowerCase() === hash).map(f => ({ node: n.node, ...f })))
    const forceCloses = report.forceCloses?.filter(c => c.paymentHashes.includes(hash))
    snapshots.push({ scannedAtMs: report.scannedAtMs, status: report.status, found: !!payment, payment, findings, forceCloses })
  }
  if (values.balances) return {
    pretty: values.pretty,
    output: { schemaVersion: 1, command: 'history', balanceHistory: balanceHistoryFromReports(reports) },
  }
  snapshots.sort((a, b) => a.scannedAtMs - b.scannedAtMs)
  return { pretty: values.pretty, output: { schemaVersion: 1, command: 'history', paymentHash: hash, snapshots } }
}

async function archive() {
  const dir = process.env.RUNNER_TEMP!
  const id = process.env.GITHUB_RUN_ID
  const attempt = process.env.GITHUB_RUN_ATTEMPT
  if (!id || !/^\d+$/.test(id) || !attempt || !/^\d+$/.test(attempt)) throw new Error('Missing run id')
  const raw = await readFile(join(dir, 'fiber-check.json'), 'utf8')
  const file = sealReport(raw, process.env.FIBER_HISTORY_KEY ?? '')
  await writeFile(join(dir, `fiber-check-${id}-${attempt}.enc`), file, { mode: 0o600, flag: 'wx' })
}

if (import.meta.main) {
  archive().catch(() => {
    console.error('无法加密巡检记录，请检查 FIBER_HISTORY_KEY 和巡检报告。')
    process.exitCode = 1
  })
}
