import { appendFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { CheckReport, NoticeFinding } from './discordHistory.ts'
import type { InspectionFinding } from '../src/lib/tlcInspection'
import { inspectionNotes, isNodeStatus, summarizeInspection, type NoticeLevel } from '../src/lib/inspectionSummary.ts'

type Notification = { alert: boolean; content: string; followups?: string[] }

const alertUser = '802020984097734656'
const maxLength = 2000
const severity = { danger: 0, warning: 1, incomplete: 2, node: 3, ongoing: 4, review: 5 }
const statusLabels = { new: '新增节点异常', escalated: '节点异常升级', ongoing: '持续节点异常' }

function priority(f: NoticeFinding) {
  if (!isNodeStatus(f)) return severity[f.level]
  return f.statusChange === 'ongoing' ? severity.ongoing : severity.node
}

type Section = { title: string; rows: string[] }

function paginate(first: Notification, sections: Section[]) {
  const pages = [first.content]
  for (const { title, rows } of sections) {
    let block = title
    for (const row of rows) {
      if (block.length + row.length + 1 > maxLength) {
        pages.push(block)
        block = title
      }
      block += '\n' + row
    }
    if (pages.at(-1)!.length + block.length + 2 > maxLength) pages.push(block)
    else pages[pages.length - 1] += '\n\n' + block
  }
  if (pages.some(page => page.length > maxLength)) throw new Error('Oversized notification')
  return { ...first, content: pages[0], followups: pages.slice(1) }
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

function notice(level: NoticeLevel, text: string, link: string, repeat = false): Notification {
  const alert = level !== 'review' && level !== 'clear' && !(level === 'node' && repeat)
  const title = {
    loss: `🔴 <@${alertUser}> **Fiber TLC 疑似亏损**`,
    risk: `🟠 <@${alertUser}> **Fiber TLC 资金风险**`,
    node: repeat ? '🔵 **Fiber TLC 节点状态摘要**' : `🟠 <@${alertUser}> **Fiber TLC 节点状态异常**`,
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
    const { nodeLabel, channelId, validHash, beijing, paymentDetails, closeDetails } = await import('./discordPayments.ts')
    const labels = { ...t.tlcReasonLabels, ...t.fcResultLabels, ...t.flow.verdict, ...t.inspection.reasons }
    const findings = nodes.flatMap((node, index) => (node.findings ?? []).map((finding: NoticeFinding) => ({ node, index, finding })))
    const items = findings.map(({ finding }) => finding)
    const archiveFailed = [env.ARCHIVE_OUTCOME, env.UPLOAD_OUTCOME].some(value => value != null && value !== 'success')
    const expected = (rows: InspectionFinding[]) => rows.some(isNodeStatus) ? 'warning' : rows.length ? 'review' : 'clear'
    const completed = (outcome === 'success' && code === (verdict === 'warning' ? '4' : '0')) ||
      (verdict === 'review' && code === '4' && outcome === 'failure')
    const consistent = !archiveFailed && status === 'complete' && completed &&
      counts.failedNodes === 0 && counts.incompleteNodes === 0 && counts.findings === findings.length &&
      counts.checkedChannels === report.onchain.selectedChannels && report.nodeErrors.length === 0 &&
      report.peerErrors.length === 0 && report.onchain.issues.length === 0 &&
      items.every(f => f.level === 'review' || isNodeStatus(f)) && verdict === expected(items) &&
      nodes.every(node => node.complete === true && node.checkedChannels === node.channels &&
        node.verdict === expected(node.findings!))
    const { level, nodeIssues, reviews, reviewPayments } = summarizeInspection(counts, items, consistent)
    const changes = items.filter(isNodeStatus).map(f => f.statusChange)
    const repeats = changes.filter(c => c === 'ongoing').length
    const repeat = level === 'node' && repeats === nodeIssues
    const summary = status === 'failed' ? [`全部 ${counts.nodes} 个节点读取失败，无法判断 TLC 风险。`] : [
      `节点 ${counts.nodes - counts.failedNodes}/${counts.nodes} 可读取 · 链上已核对 ${counts.checkedChannels} 条通道 · 未结 TLC ${counts.openTlcs}/${counts.tlcs}`,
      `Payment Hash ${counts.payments} 笔 · 已付未收风险 ${counts.paidAtRisk} 笔 · 疑似亏损 ${counts.possibleLoss} 笔`,
    ]
    if (nodeIssues) {
      const details = [
        ['新增', changes.filter(c => c === 'new').length],
        ['升级', changes.filter(c => c === 'escalated').length],
        ['未能比对', changes.filter(c => !c).length],
        ['持续', repeats],
      ].filter(([, n]) => n).map(([label, n]) => label + ' ' + n + ' 项')
      summary.unshift('节点状态 · ' + details.join(' · ') + (repeat ? '，无新增或升级' : ''))
    }
    const { processed, monitoring } = inspectionNotes(counts, t.inspection)
    if (monitoring.length) summary.push('ℹ️ 提示 · ' + monitoring.join(' · '))
    if (processed.length) summary.push(processed.join(' · '))
    if (archiveFailed) summary.unshift('加密巡检记录保存失败，请检查工作流。')
    if (level === 'clear') {
      summary.push(nodes.slice(0, 10).map((n, i) => nodeLabel(n.node, i)).join(' · ') + (nodes.length > 10 ? ' …' : ''))
      return notice(level, summary.join('\n'), link)
    }
    if (status === 'partial') summary.unshift(`数据不完整，${counts.incompleteNodes} 个节点未能完成巡检。以下仅统计可见记录。`)
    else if (level === 'error' && !archiveFailed && status === 'complete') summary.unshift('巡检结果与执行状态不一致，请核查运行记录。')
    findings.sort((a, b) => priority(a.finding) - priority(b.finding) ||
      Number(b.finding.reason === 'mismatch') - Number(a.finding.reason === 'mismatch'))
    const trigger = findings[0]
    if (trigger && (priority(trigger.finding) <= severity.warning || (level === 'node' && !repeat))) {
      const { node, index, finding } = trigger
      const ref = channelId(finding.paymentHash) ?? channelId(finding.channelId)
      summary.unshift(['本轮提醒', nodeLabel(node.node, index), labels[finding.reason], ref].filter(Boolean).join(' · '))
    }
    if (reviews) summary.push(t.inspection.reviews(reviews, reviewPayments))
    const when = beijing(report.assessedAtMs)
    if (when) summary.push('北京时间 ' + when + ' · 金额单位 CKB，其他资产另标')
    const sections: Section[] = []
    const payments = new Map<string, Section>()
    const addPayment = (hash: string, reason: string) => {
      const key = hash.toLowerCase()
      let section = payments.get(key)
      if (!section) {
        section = { title: '**Payment Hash** `' + hash + '`', rows: [] }
        sections.push(section)
        payments.set(key, section)
      }
      if (!section.rows.includes(reason)) section.rows.push(reason)
    }
    for (const { node, index, finding } of findings) {
      const label = isNodeStatus(finding)
        ? finding.statusChange ? statusLabels[finding.statusChange] : '节点异常，未能比对'
        : t.inspection.verdict[finding.level]
      const reason = labels[finding.reason]
      if (typeof label !== 'string' || typeof reason !== 'string') throw new Error('Unknown inspection finding')
      const heading = '• **' + label + '** ' + nodeLabel(node.node, index) + ' · ' + reason +
        rpcFailure(report, node.node, finding)
      const channel = channelId(finding.channelId)
      const upstream = channelId(finding.upstreamChannelId)
      const downstream = channelId(finding.downstreamChannelId)
      const ref = upstream || downstream ? '上游 ' + (upstream ?? '未知') + ' → 下游 ' + (downstream ?? '未知')
        : channel ? '通道 ' + channel : ''
      if (validHash(finding.paymentHash)) {
        const expiry = finding.expiryMs && beijing(finding.expiryMs)
          ? '到期 <t:' + Math.floor(finding.expiryMs / 1000) + ':f>' : ''
        addPayment(finding.paymentHash, [heading, ref, expiry].filter(Boolean).join(' · '))
        continue
      }
      const rows = closeDetails(report, node.node, finding.channelId)
      sections.push({ title: [heading, ref].filter(Boolean).join(' · '), rows })
      if (!channel) continue
      const close = report.forceCloses?.find(c => c.node === node.node && c.channelId === finding.channelId)
      const related = new Set(close?.paymentHashes ?? [])
      for (const payment of report.payments ?? []) {
        if (payment.paymentHash && payment.routes.some(r => r.node === node.node &&
            [r.inbound, r.outbound, r.unknown].some(leg => leg?.channelId === finding.channelId))) related.add(payment.paymentHash)
      }
      for (const hash of related) {
        if (validHash(hash)) addPayment(hash, '关联通道 ' + channel + ' · ' + nodeLabel(node.node, index) + ' · ' + reason)
      }
    }
    for (const payment of report.payments ?? []) {
      const section = payment.paymentHash && payments.get(payment.paymentHash.toLowerCase())
      if (section) section.rows.push(...paymentDetails(payment))
    }
    return paginate(notice(level, summary.join('\n'), link, repeat), sections)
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
  const messages = [notification.content, ...(notification.followups ?? [])]
  for (const [i, content] of messages.entries()) {
    await sendPage(url, content, i === 0 && notification.alert, post)
  }
}

async function sendPage(url: URL, content: string, alert: boolean, post: typeof fetch) {
  const body = JSON.stringify({
    content,
    allowed_mentions: alert ? { parse: [], users: [alertUser] } : { parse: [] },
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
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'alert=' + notification.alert + '\n')
  else if (notification.alert && process.env.CHECK_OUTCOME === 'success') process.exitCode = 1
  console.log((notification.alert ? '已发送 Discord 异常提醒' : '已发送 Discord 巡检摘要') + '，共 ' + (1 + (notification.followups?.length ?? 0)) + ' 条。')
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Discord 通知未送达，请检查 DISCORD_WEBHOOK_URL、网络连接和 Webhook 权限。')
    process.exitCode = 1
  })
}
