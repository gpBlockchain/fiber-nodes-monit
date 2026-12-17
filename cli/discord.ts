import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { run } from './report'
import type { InspectionFinding, InspectionVerdict } from '../src/lib/tlcInspection'

type CheckReport = Extract<Awaited<ReturnType<typeof run>>['output'], { verdict: InspectionVerdict }>
type Notification = { alert: boolean; content: string }

const alertUser = '802020984097734656'
const maxLength = 2000
const severity = { danger: 0, warning: 1, incomplete: 2, review: 3 }

function nodeLabel(name: string, index: number) {
  return /^[\p{L}\p{N} _.-]{1,48}$/u.test(name) && !/\d+\.\d+\.\d+\.\d+/.test(name)
    ? name : `节点 #${index + 1}`
}

function channelId(value?: string) {
  return value && /^0x[\da-f]{64}$/i.test(value) ? value.slice(0, 10) + '…' + value.slice(-8) : null
}

function reference(finding: InspectionFinding) {
  const refs: string[] = []
  if (finding.paymentHash && /^0x[\da-f]{64}$/i.test(finding.paymentHash)) {
    refs.push('Payment Hash `' + finding.paymentHash + '`')
  }
  const upstream = channelId(finding.upstreamChannelId)
  const downstream = channelId(finding.downstreamChannelId)
  const channel = channelId(finding.channelId)
  if (upstream || downstream) refs.push(`上游 ${upstream ?? '未知'} → 下游 ${downstream ?? '未知'}`)
  else if (channel) refs.push(`通道 ${channel}`)
  if (finding.expiryMs && Number.isSafeInteger(finding.expiryMs) && finding.expiryMs > 0) {
    refs.push(`到期 <t:${Math.floor(finding.expiryMs / 1000)}:f>`)
  }
  return refs.length ? '\n' + refs.join(' · ') : ''
}

function rpcFailure(report: CheckReport, node: string, finding: InspectionFinding) {
  const error = finding.reason === 'nodeFailed' ? report.nodeErrors.find(item => item.node === node)?.error
    : finding.reason === 'peerListMissing' ? report.peerErrors.find(item => item.node === node)?.error
    : finding.reason === 'checkFailed' ? report.onchain.issues.find(item => item.node === node && item.channelId === finding.channelId)?.error
    : null
  if (error === 'custom chain requires --ckb-rpc') return '（自定义链需要配置 FIBER_CKB_RPC_URL）'
  if (error && /^(node_info|list_channels|list_peers|get_live_cell|get_transaction|get_transactions|get_header): (timeout|request failed|HTTP \d{3}|RPC error( -?\d+)?|invalid JSON|invalid RPC response|missing result)$/.test(error)) {
    return `（${error}）`
  }
  return ''
}

type NoticeLevel = 'loss' | 'risk' | 'review' | 'clear' | 'error'

function notice(level: NoticeLevel, text: string, link: string): Notification {
  const alert = level !== 'review' && level !== 'clear'
  const title = {
    loss: `🔴 <@${alertUser}> **Fiber TLC 疑似亏损**`,
    risk: `🟠 <@${alertUser}> **Fiber TLC 资金风险**`,
    error: `🟠 <@${alertUser}> **Fiber TLC 巡检异常**`,
    review: '🟡 **Fiber TLC 待核实摘要**',
    clear: '🟢 **Fiber TLC 巡检正常**',
  }[level]
  return { alert, content: [title, text, link].filter(Boolean).join('\n') }
}

export async function buildNotification(raw: string, env: NodeJS.ProcessEnv): Promise<Notification> {
  const repo = env.GITHUB_REPOSITORY
  const id = env.GITHUB_RUN_ID
  const link = repo && /^[\w.-]+\/[\w.-]+$/.test(repo) && id && /^\d+$/.test(id)
    ? `[查看运行记录](<https://github.com/${repo}/actions/runs/${id}>)` : ''
  const code = env.CHECK_EXIT_CODE
  const outcome = env.CHECK_OUTCOME
  if (outcome === 'skipped') return notice('error', '巡检未执行，请检查代码检出、Node.js 和依赖安装步骤。', link)
  if (code === '2') return notice('error', '节点配置无效，请检查 Actions 中的 Fiber 节点配置和认证信息。', link)
  if (!code) return notice('error', '巡检超时或意外中断，未取得退出码。', link)
  try {
    const report: CheckReport = JSON.parse(raw)
    const { nodes, counts, status, verdict } = report
    if (report.schemaVersion !== 1 || report.command !== 'check' || report.onchain.mode !== 'all' || !Array.isArray(nodes) ||
        !nodes.length || counts.nodes !== nodes.length || !['complete', 'partial', 'failed'].includes(status) ||
        !['clear', 'review', 'incomplete', 'warning', 'danger'].includes(verdict) ||
        ![counts.failedNodes, counts.incompleteNodes, counts.checkedChannels, counts.tlcs, counts.openTlcs,
          counts.payments, counts.paidAtRisk, counts.possibleLoss, counts.findings].every(n => Number.isSafeInteger(n) && n >= 0) ||
        !nodes.every(n => typeof n.node === 'string' && Array.isArray(n.findings) && n.findingCount === n.findings.length)) {
      throw new Error('Invalid inspection report')
    }
    const { translations: { zh: t } } = await import('../src/lib/i18n.ts')
    const labels = { ...t.tlcReasonLabels, ...t.fcResultLabels, ...t.flow.verdict, ...t.inspection.reasons }
    const findings = nodes.flatMap((node, index) => (node.findings ?? []).map(finding => ({ node, index, finding })))
    const reviews = findings.filter(({ finding }) => finding.level === 'review')
    const loss = counts.possibleLoss > 0 || findings.some(({ finding }) => finding.reason === 'mismatch')
    const risk = counts.paidAtRisk > 0 || findings.some(({ finding }) =>
      finding.level === 'danger' || finding.level === 'warning' || finding.reason === 'paidUnverified')
    const archiveFailed = env.ARCHIVE_OUTCOME === 'failure' || env.UPLOAD_OUTCOME === 'failure'
    const completed = (code === '0' && outcome === 'success') ||
      (verdict === 'review' && code === '4' && outcome === 'failure')
    const consistent = !archiveFailed && status === 'complete' && completed &&
      counts.failedNodes === 0 && counts.incompleteNodes === 0 && counts.findings === findings.length &&
      counts.checkedChannels === report.onchain.selectedChannels && report.nodeErrors.length === 0 &&
      report.peerErrors.length === 0 && report.onchain.issues.length === 0 &&
      reviews.length === findings.length && verdict === (reviews.length ? 'review' : 'clear') &&
      nodes.every(node => node.complete === true && node.checkedChannels === node.channels &&
        node.verdict === (node.findingCount ? 'review' : 'clear'))
    const level: NoticeLevel = loss ? 'loss' : risk ? 'risk' : !consistent ? 'error' : reviews.length ? 'review' : 'clear'
    const summary = status === 'failed' ? [`全部 ${counts.nodes} 个节点读取失败，无法判断 TLC 风险。`] : [
      `节点 ${counts.nodes - counts.failedNodes}/${counts.nodes} 可读取 · 链上已核对 ${counts.checkedChannels} 条通道 · 未结 TLC ${counts.openTlcs}/${counts.tlcs}`,
      `Payment Hash ${counts.payments} 笔 · 已付未收风险 ${counts.paidAtRisk} 笔 · 疑似亏损 ${counts.possibleLoss} 笔`,
    ]
    if (Number.isSafeInteger(counts.awaitingHtlcs) && counts.awaitingHtlcs > 0) {
      summary.push(`强关通道中有 ${counts.awaitingHtlcs} 条正在等待未到期 HTLC 结算。`)
    }
    if (archiveFailed) summary.unshift('加密巡检记录保存失败，请检查工作流。')
    if (level === 'clear') {
      summary.push(nodes.slice(0, 10).map((n, i) => nodeLabel(n.node, i)).join(' · ') + (nodes.length > 10 ? ' …' : ''))
      return notice(level, summary.join('\n'), link)
    }
    if (status === 'partial') summary.unshift(`数据不完整，${counts.incompleteNodes} 个节点未能完成巡检。以下仅统计可见记录。`)
    else if (level === 'error' && !archiveFailed && status === 'complete') summary.unshift('巡检结果与执行状态不一致，请核查运行记录。')
    findings.sort((a, b) => severity[a.finding.level] - severity[b.finding.level] ||
      Number(b.finding.reason === 'mismatch') - Number(a.finding.reason === 'mismatch'))
    const compact = new Map<string, { count: number; hashes: Set<string> }>()
    const details: { line: string; count: number }[] = []
    for (const { node, index, finding } of findings) {
      const label = t.inspection.verdict[finding.level]
      const reason = labels[finding.reason]
      if (typeof label !== 'string' || typeof reason !== 'string') throw new Error('Unknown inspection finding')
      if (finding.level === 'review') {
        const title = `${nodeLabel(node.node, index)} · ${reason}`
        const group = compact.get(title) ?? { count: 0, hashes: new Set<string>() }
        const hash = channelId(finding.paymentHash) ?? channelId(finding.channelId)
        if (hash) group.hashes.add(hash)
        group.count++
        compact.set(title, group)
        continue
      }
      const line = `• **${label}** ${nodeLabel(node.node, index)} · ${reason}` +
        rpcFailure(report, node.node, finding) + reference(finding)
      details.push({ line, count: 1 })
    }
    if (reviews.length) summary.push(`待核实 ${reviews.length} 项，涉及 ${new Set(reviews.map(r => r.finding.paymentHash).filter(Boolean)).size} 个 Payment Hash`)
    for (const [title, group] of compact) {
      const hashes = [...group.hashes]
      const refs = hashes.slice(0, 8).join('、') + (hashes.length > 8 ? ` 等 ${hashes.length} 个` : '')
      details.push({ line: `• ${title} × ${group.count}` + (refs ? '\n' + refs : ''), count: group.count })
    }
    let remaining = findings.length
    for (const { line, count } of details) {
      if (notice(level, [...summary, line].join('\n'), link).content.length > maxLength - 80) break
      summary.push(line)
      remaining -= count
    }
    if (remaining) summary.push(`另有 ${remaining} 项未显示，请查看本次巡检记录。`)
    return notice(level, summary.join('\n'), link)
  } catch {
    return notice('error', '巡检失败或报告无效，无法确认节点状态。请检查运行记录。', link)
  }
}

export async function sendDiscord(webhook: string, notification: Notification, post = fetch) {
  const url = new URL(webhook)
  if (url.protocol !== 'https:' || !/^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/.test(url.hostname) ||
      url.username || url.password || url.port || !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w.-]+\/?$/.test(url.pathname)) {
    throw new Error('Invalid Discord webhook')
  }
  url.searchParams.set('wait', 'true')
  const body = JSON.stringify({
    content: notification.content,
    allowed_mentions: notification.alert ? { parse: [], users: [alertUser] } : { parse: [] },
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await post(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
      signal: AbortSignal.timeout(15_000), redirect: 'error',
    })
    if (response.ok) return
    if (response.status === 429 && attempt === 0) {
      const retry = Number(response.headers.get('retry-after') ?? (await response.json() as { retry_after?: number }).retry_after)
      if (Number.isFinite(retry) && retry >= 0 && retry <= 30) {
        await delay(Math.ceil(retry * 1000))
        continue
      }
    }
    throw new Error('Discord rejected notification')
  }
}

async function main() {
  const webhook = process.env.DISCORD_WEBHOOK_URL
  const file = join(process.env.RUNNER_TEMP!, 'fiber-check.json')
  const raw = await readFile(file, 'utf8').catch(() => '')
  await rm(file, { force: true })
  if (!webhook) throw new Error('Missing Discord webhook')
  const notification = await buildNotification(raw, process.env)
  await sendDiscord(webhook, notification)
  if (notification.alert && process.env.CHECK_OUTCOME === 'success') process.exitCode = 1
  console.log(notification.alert ? '已发送 Discord 异常提醒。' : '已发送 Discord 巡检摘要。')
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Discord 通知未送达，请检查 DISCORD_WEBHOOK_URL、网络连接和 Webhook 权限。')
    process.exitCode = 1
  })
}
