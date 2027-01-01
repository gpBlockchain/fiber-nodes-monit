import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './App.css'
import { copyToClipboard } from './lib/clipboard'
import { hexToNumberMaybe, formatJson, isHttpUrl, safeUrlLabel, shorten } from './lib/format'
import { loadNodes, saveNodes, type MonitoredNode } from './lib/storage'
import { callFiberRpc } from './lib/rpc'
import { checkFunding, fetchNodeSummary, runWithConcurrency, scanTlcNodes, type NodeSummary } from './lib/monitorScan'
import { inspectTlcSafety, type TlcInspection } from './lib/tlcInspection'
import { compactBalances, observeBalances, parseBalanceCache, type BalanceSample } from './lib/tlcBalances'
import { addressPresenceInTrace, buildTraceEvidence, matchChannelToTrace, type AddressPresence } from './lib/traceAssociation'
import { loadLang, saveLang, translations, I18nContext, useT, type Lang, type Translations } from './lib/i18n'
import PaymentFlows from './components/PaymentFlows'
import NetworkTopology from './components/NetworkTopology'
import RelatedChannelRecords, { type RelatedChannel } from './components/RelatedChannelRecords'
import InvoicesCard from './components/InvoicesCard'
import {
  INVOICE_STATUSES,
  PENDING_INVOICE_STATUSES,
  buildListInvoicesParams,
  formatDurationSeconds,
  formatInvoiceAmountDisplay,
  invoiceStatusPillClass,
  parseInvoiceItem,
  parseListInvoicesResult,
  parsePositiveLimit,
  parseTimeInputToMs,
  type InvoiceStatus,
} from './lib/invoices'
import {
  resolveNetworkConfig,
  getLnTxTrace,
  parseCommitmentInput,
  SHANNON_PER_CKB,
  detectNetworkByChainHash,
  getCkbRpcUrlForChainHash,
  getAllCells,
  computeAccountBalance,
  formatCkbBalance,
  formatChannelAmount,
  lockScriptToAddress,
  type CkbNetwork,
  type TraceItem,
  type ParsedLockArgs,
  type ParsedWitness,
  type AccountBalance,
  type CommitmentSettlementReport,
  type CommitmentUnlockKind,
} from './lib/ckb'
import {
  AUTO_RESCAN_OPTIONS,
  CLAIM_GRACE_MS,
  WARNING_LEAD_MS,
  buildTlcMonitorData,
  checkKeyOf,
  formatDurationShort,
  isAttention,
  isOnchainTlcPhase,
  loadTlcMonitorSettings,
  ourWitnessBalanceKind,
  saveTlcMonitorSettings,
  parseChannelOutpoint,
  type ForceCloseInitiator,
  type ForceCloseRow,
  type MonitoredChannel,
  type OnchainCheck,
  type TlcMonitorData,
  type TlcMonitorScan,
  type TlcMonitorSettings,
  type TlcRow,
  type TlcSeverity,
} from './lib/tlcMonitor'

type JsonObj = Record<string, unknown>

function asObj(value: unknown): JsonObj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as JsonObj
}

function getString(obj: JsonObj, key: string): string | null {
  const v = obj[key]
  return typeof v === 'string' ? v : null
}

function getArray(obj: JsonObj, key: string): unknown[] | null {
  const v = obj[key]
  return Array.isArray(v) ? v : null
}

/**
 * RPC 调试页快捷调用预设：点击按钮会自动填充 Method 与 Params 模板。
 * 支持 send_payment（invoice / keysend）、new_invoice、parse_invoice、
 * get_payment、open_channel、shutdown_channel 等常用方法，用户可在模板上修改后再调用。
 */
const RPC_QUICK_PRESETS: { method: string; label: string; params: string }[] = [
  { method: 'send_payment', label: 'send_payment', params: JSON.stringify({ invoice: '' }, null, 2) },
  { method: 'send_payment', label: 'send_payment (keysend)', params: JSON.stringify({ target_pubkey: '', amount: '0x5f5e100', keysend: true }, null, 2) },
  { method: 'new_invoice', label: 'new_invoice', params: JSON.stringify({ amount: '0x5f5e100', currency: 'Fibt', description: '', expiry: '0xe10', final_expiry_delta: '0x5265c00', payment_preimage: '0x', hash_algorithm: 'sha256' }, null, 2) },
  { method: 'parse_invoice', label: 'parse_invoice', params: JSON.stringify({ invoice: '' }, null, 2) },
  { method: 'get_payment', label: 'get_payment', params: JSON.stringify({ payment_hash: '0x' }, null, 2) },
  { method: 'open_channel', label: 'open_channel', params: JSON.stringify({ pubkey: '', funding_amount: '0x2540be400', public: true }, null, 2) },
  { method: 'shutdown_channel', label: 'shutdown_channel', params: JSON.stringify({ channel_id: '0x', close_script: { code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8', hash_type: 'type', args: '' }, fee_rate: '0x3FC' }, null, 2) },
  { method: 'list_channels', label: 'list_channels', params: JSON.stringify({ include_closed: true }, null, 2) },
  { method: 'list_channels', label: 'list_channels (only_pending)', params: JSON.stringify({ only_pending: true }, null, 2) },
  { method: 'list_payments', label: 'list_payments', params: JSON.stringify({}, null, 2) },
  { method: 'list_payments', label: 'list_payments (by status)', params: JSON.stringify({ status: 'Success', limit: '0xf' }, null, 2) },
  { method: 'list_invoices', label: 'list_invoices', params: JSON.stringify({}, null, 2) },
  { method: 'list_invoices', label: 'list_invoices (pending)', params: JSON.stringify({ statuses: ['Open', 'Received'], limit: '0x32' }, null, 2) },
]

function formatAmountWithHex(value: unknown): string {
  const hex = typeof value === 'string' ? value : null
  const dec = hexToNumberMaybe(value)
  if (dec != null) {
    return hex ? `${dec} (${hex})` : String(dec)
  }
  if (value == null) return '—'
  return String(value)
}

function hexMillisToLocalTimeLabel(value: unknown): string {
  const ms = hexToNumberMaybe(value)
  if (ms == null) return '—'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString()
}

/** Unix timestamp: value < 1e12 视为秒，否则视为毫秒 */
function hexTimestampToLocalTimeLabel(value: unknown): string {
  const n = hexToNumberMaybe(value)
  if (n == null) return '—'
  const ms = n < 1e12 ? n * 1000 : n
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString()
}

function parseTlcStatus(value: unknown, t: Translations): { direction: string; label: string } {
  if (typeof value === 'string') {
    return { direction: t.dirUnknown, label: value }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { direction: t.dirUnknown, label: t.dirUnknown }
  }
  const obj = value as JsonObj
  const keys = Object.keys(obj)
  if (!keys.length) return { direction: t.dirUnknown, label: t.dirUnknown }
  const dirKey = keys[0]
  const direction =
    dirKey === 'Outbound' ? t.dirOutbound : dirKey === 'Inbound' ? t.dirInbound : dirKey
  const inner = obj[dirKey]

  if (typeof inner === 'string') {
    const code = inner
    if (dirKey === 'Outbound') {
      if (code === 'LocalAnnounced') return { direction, label: t.tlcOutboundLocalAnnounced }
      if (code === 'Committed') return { direction, label: t.tlcOutboundCommitted }
      if (code === 'RemoteRemoved') return { direction, label: t.tlcOutboundRemoteRemoved }
      if (code === 'RemoveWaitPrevAck') return { direction, label: t.tlcOutboundRemoveWaitPrevAck }
      if (code === 'RemoveWaitAck') return { direction, label: t.tlcOutboundRemoveWaitAck }
      if (code === 'RemoveAckConfirmed') return { direction, label: t.tlcOutboundRemoveAckConfirmed }
    }
    if (dirKey === 'Inbound') {
      if (code === 'RemoteAnnounced') return { direction, label: t.tlcInboundRemoteAnnounced }
      if (code === 'AnnounceWaitPrevAck') return { direction, label: t.tlcInboundAnnounceWaitPrevAck }
      if (code === 'AnnounceWaitAck') return { direction, label: t.tlcInboundAnnounceWaitAck }
      if (code === 'Committed') return { direction, label: t.tlcInboundCommitted }
      if (code === 'LocalRemoved') return { direction, label: t.tlcInboundLocalRemoved }
      if (code === 'RemoveAckConfirmed') return { direction, label: t.tlcInboundRemoveAckConfirmed }
    }
    return { direction, label: code }
  }

  if (!inner || typeof inner !== 'object') {
    return { direction, label: direction }
  }
  const innerObj = asObj(inner)
  const state = innerObj.state
  if (typeof state === 'string') {
    return { direction, label: state }
  }
  return { direction, label: direction }
}

type NodeDetails = {
  fetchedAt: number
  nodeInfo: JsonObj
  peers: JsonObj[]
  channels: JsonObj[]
  graphNodes: { nodes: JsonObj[]; last_cursor?: unknown }
  graphChannels: { channels: JsonObj[]; last_cursor?: unknown }
}

type PaymentSearchMatch = {
  nodeName: string
  nodeId: string
  rpcUrl: string
  channelIdShort: string
  channelStateLabel: string
  tlcId: string
  amountLabel: string
  expiryLabel: string
  directionLabel: string
  statusLabel: string
  forwardingLabel: string | null
  isExpired: boolean
  expiryVal: number
}

type ChannelOutpointSearchMatch = {
  nodeName: string
  nodeId: string
  rpcUrl: string
  channelIdShort: string
  channelId: string
  channelStateLabel: string
  channelOutpoint: string
  pubkey: string
  isPublic: boolean
  localBalance: string
  remoteBalance: string
  enabled: boolean
  createdAt: string
}

type TraceAddressMatch = {
  nodeId: string
  nodeName: string
  address: string
  presence: AddressPresence
}

function fundingLockOf(nodeInfo: JsonObj): { code_hash: string; hash_type: string; args: string } | null {
  const lock = asObj(nodeInfo.default_funding_lock_script)
  if (typeof lock.code_hash !== 'string' || typeof lock.hash_type !== 'string' || typeof lock.args !== 'string') return null
  return { code_hash: lock.code_hash, hash_type: lock.hash_type, args: lock.args }
}



function useInterval(callback: () => void, delay: number | null) {
  const callbackRef = useRef(callback)
  useEffect(() => {
    callbackRef.current = callback
  }, [callback])

  useEffect(() => {
    if (delay == null) return
    const id = window.setInterval(() => callbackRef.current(), delay)
    return () => window.clearInterval(id)
  }, [delay])
}

async function fetchNodeDetails(node: MonitoredNode, opts?: { onlyPending?: boolean }): Promise<NodeDetails> {
  const channelParams = opts?.onlyPending ? { only_pending: true } : { include_closed: true }
  const [nodeInfo, peersRes, channelsRes, graphNodes, graphChannels] = await Promise.all([
    callFiberRpc<JsonObj>(node, 'node_info'),
    callFiberRpc<{ peers: unknown[] }>(node, 'list_peers'),
    callFiberRpc<{ channels: unknown[] }>(node, 'list_channels', channelParams),
    callFiberRpc<{ nodes: unknown[]; last_cursor?: unknown }>(node, 'graph_nodes', { limit: "0x14" }),
    callFiberRpc<{ channels: unknown[]; last_cursor?: unknown }>(node, 'graph_channels', { limit: "0x14" }),
  ])

  return {
    fetchedAt: Date.now(),
    nodeInfo,
    peers: (peersRes?.peers ?? []).map(asObj),
    channels: (channelsRes?.channels ?? []).map(asObj),
    graphNodes: {
      nodes: (graphNodes?.nodes ?? []).map(asObj),
      last_cursor: graphNodes?.last_cursor,
    },
    graphChannels: {
      channels: (graphChannels?.channels ?? []).map(asObj),
      last_cursor: graphChannels?.last_cursor,
    },
  }
}

const BASE_DOCUMENT_TITLE = document.title

type TlcScanState = {
  status: 'idle' | 'scanning' | 'done' | 'error'
  inspection?: boolean
  error?: string
}

function App() {
  const [lang, setLang] = useState<Lang>(() => loadLang())
  const t = translations[lang]
  const toggleLang = useCallback(() => {
    setLang((prev) => {
      const next = prev === 'zh' ? 'en' : 'zh'
      saveLang(next)
      return next
    })
  }, [])
  const [nodes, setNodes] = useState<MonitoredNode[]>(() => loadNodes())
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    nodes[0]?.id ?? null,
  )
  const [summaries, setSummaries] = useState<Record<string, NodeSummary>>({})
  const [details, setDetails] = useState<NodeDetails | null>(null)
  const [detailsState, setDetailsState] = useState<
    { status: 'idle' | 'loading' | 'ready' | 'error'; error?: string }
  >({ status: 'idle' })
  const [modalOpen, setModalOpen] = useState(false)
  const [autoRefresh] = useState(true)
  const [overviewRefreshState, setOverviewRefreshState] = useState<{
    status: 'idle' | 'refreshing' | 'error'
    error?: string
  }>({ status: 'idle' })
  const [overviewRefreshProgress, setOverviewRefreshProgress] = useState<{
    completed: number
    total: number
  }>({
    completed: 0,
    total: 0,
  })
  const [expandedChannels, setExpandedChannels] = useState<Set<string>>(new Set())
  const [viewMode, setViewMode] = useState<'dashboard' | 'paymentSearch' | 'rpcDebug' | 'channelOutpointSearch' | 'tlcMonitor' | 'commitmentTrace' | 'nodeControl' | 'networkTopology'>(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('view') === 'tlcMonitor'
      ? 'tlcMonitor' : 'dashboard',
  )
  const [isOverviewCollapsed, setIsOverviewCollapsed] = useState(false)
  const [channelStateFilter, setChannelStateFilter] = useState<string>('ALL')
  const [paymentHashQuery, setPaymentHashQuery] = useState('')
  const [paymentSearchState, setPaymentSearchState] = useState<{
    status: 'idle' | 'searching' | 'done' | 'error';
    error?: string
  }>({ status: 'idle' })
  const [paymentSearchProgress, setPaymentSearchProgress] = useState<{
    completed: number;
    total: number
  }>({
    completed: 0,
    total: 0,
  })
  const [paymentSearchResults, setPaymentSearchResults] = useState<PaymentSearchMatch[]>([])
  const [channelOutpointQuery, setChannelOutpointQuery] = useState('')
  const [channelOutpointSearchState, setChannelOutpointSearchState] = useState<{
    status: 'idle' | 'searching' | 'done' | 'error';
    error?: string
  }>({ status: 'idle' })
  const [channelOutpointSearchProgress, setChannelOutpointSearchProgress] = useState<{
    completed: number;
    total: number
  }>({
    completed: 0,
    total: 0,
  })
  const [channelOutpointSearchResults, setChannelOutpointSearchResults] = useState<ChannelOutpointSearchMatch[]>([])
  const [rpcMethod, setRpcMethod] = useState('node_info')
  const [rpcParams, setRpcParams] = useState('{}')
  const [rpcState, setRpcState] = useState<'idle' | 'pending' | 'success' | 'error'>('idle')
  const [rpcResponse, setRpcResponse] = useState('')

  const [ncActiveOp, setNcActiveOp] = useState<'connect_peer' | 'open_channel' | 'new_invoice' | 'send_payment' | 'shutdown_channel' | 'get_payment' | 'get_invoice' | 'list_invoices'>('connect_peer')
  const [ncState, setNcState] = useState<'idle' | 'pending' | 'success' | 'error'>('idle')
  const [ncResult, setNcResult] = useState('')
  const [ncResultObj, setNcResultObj] = useState<unknown>(null)
  const [ncResultOp, setNcResultOp] = useState('')
  const [ncConnectAddr, setNcConnectAddr] = useState('')
  const [ncConnectSave, setNcConnectSave] = useState(true)
  const [ncOpenPubkey, setNcOpenPubkey] = useState('')
  const [ncOpenAmount, setNcOpenAmount] = useState('0x2540be400')
  const [ncOpenPublic, setNcOpenPublic] = useState(true)
  const [ncInvoiceAmount, setNcInvoiceAmount] = useState('0x5f5e100')
  const [ncInvoiceCurrency, setNcInvoiceCurrency] = useState('Fibt')
  const [ncInvoiceDesc, setNcInvoiceDesc] = useState('')
  const [ncInvoiceHashAlgo, setNcInvoiceHashAlgo] = useState('sha256')
  const [ncPayInvoice, setNcPayInvoice] = useState('')
  const [ncPayKeysend, setNcPayKeysend] = useState(false)
  const [ncPayTarget, setNcPayTarget] = useState('')
  const [ncPayAmount, setNcPayAmount] = useState('0x5f5e100')
  const [ncShutdownChannelId, setNcShutdownChannelId] = useState('')
  const [ncShutdownForce, setNcShutdownForce] = useState(false)
  const [ncGetPaymentHash, setNcGetPaymentHash] = useState('')
  const [ncGetInvoiceHash, setNcGetInvoiceHash] = useState('')
  const [ncGetInvoiceTenant, setNcGetInvoiceTenant] = useState('')
  const [ncListInvStatuses, setNcListInvStatuses] = useState<InvoiceStatus[]>([])
  const [ncListInvLimit, setNcListInvLimit] = useState('0xf')
  const [ncListInvAfter, setNcListInvAfter] = useState('')
  const [ncListInvStart, setNcListInvStart] = useState('')
  const [ncListInvEnd, setNcListInvEnd] = useState('')
  const [ncListInvTenant, setNcListInvTenant] = useState('')
  const [ncNodeInfo, setNcNodeInfo] = useState<JsonObj | null>(null)
  const [ncNodeInfoState, setNcNodeInfoState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [ncNodeInfoError, setNcNodeInfoError] = useState('')

  const [ctNetwork, setCtNetwork] = useState<CkbNetwork>('testnet')
  const [ctCustomRpcUrl, setCtCustomRpcUrl] = useState('')
  const [ctCustomCodeHash, setCtCustomCodeHash] = useState('')
  const [ctTxHash, setCtTxHash] = useState('')
  const [ctTraceState, setCtTraceState] = useState<'idle' | 'pending' | 'done' | 'error'>('idle')
  const [ctTraceError, setCtTraceError] = useState('')
  const [ctTraceItems, setCtTraceItems] = useState<TraceItem[]>([])
  const [ctTraceStepCount, setCtTraceStepCount] = useState(0)
  const [ctRelatedState, setCtRelatedState] = useState<'idle' | 'searching' | 'done'>('idle')
  const [ctRelatedChannels, setCtRelatedChannels] = useState<RelatedChannel[]>([])
  const [ctTraceAddressMatches, setCtTraceAddressMatches] = useState<TraceAddressMatch[]>([])
  const [ctRelatedFailedNodes, setCtRelatedFailedNodes] = useState(0)
  const ctRelatedRequestRef = useRef(0)
  const ctTraceRequestRef = useRef(0)
  const [ctManualVersion, setCtManualVersion] = useState<'1' | '2'>('2')
  const [ctManualLockArgs, setCtManualLockArgs] = useState('')
  const [ctManualWitness, setCtManualWitness] = useState('')
  const [ctParsedLockArgs, setCtParsedLockArgs] = useState<ParsedLockArgs | null>(null)
  const [ctParsedWitness, setCtParsedWitness] = useState<ParsedWitness | null>(null)
  const [ctParseError, setCtParseError] = useState('')
  const [ctExpandedWitness, setCtExpandedWitness] = useState<Set<number>>(new Set())
  const GRAPH_NODES_PAGE_SIZE = 20
  const [graphNodesPages, setGraphNodesPages] = useState<Array<{ nodes: JsonObj[]; last_cursor?: unknown }>>([])
  const [graphNodesCurrentPageIndex, setGraphNodesCurrentPageIndex] = useState(0)
  const [graphNodesLoading, setGraphNodesLoading] = useState(false)
  const GRAPH_CHANNELS_PAGE_SIZE = 20
  const [graphChannelsPages, setGraphChannelsPages] = useState<Array<{ channels: JsonObj[]; last_cursor?: unknown }>>([])
  const [graphChannelsCurrentPageIndex, setGraphChannelsCurrentPageIndex] = useState(0)
  const [graphChannelsLoading, setGraphChannelsLoading] = useState(false)

  const [accountBalance, setAccountBalance] = useState<AccountBalance | null>(null)
  const [accountBalanceState, setAccountBalanceState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [accountBalanceError, setAccountBalanceError] = useState('')
  const [accountBalanceCellsExpanded, setAccountBalanceCellsExpanded] = useState(false)
  const [accountBalanceCustomRpcUrl, setAccountBalanceCustomRpcUrl] = useState('')
  const ACCOUNT_BALANCE_CELLS_LIMIT = 20

  const [channelOnlyPending, setChannelOnlyPending] = useState(false)

  const PAYMENTS_PAGE_SIZE = 15
  const [paymentsPages, setPaymentsPages] = useState<Array<{ payments: JsonObj[]; last_cursor?: unknown }>>([])
  const [paymentsCurrentPageIndex, setPaymentsCurrentPageIndex] = useState(0)
  const [paymentsLoading, setPaymentsLoading] = useState(false)
  const [paymentsStatusFilter, setPaymentsStatusFilter] = useState<string>('ALL')

  const toggleChannel = (id: string) => {
    setExpandedChannels((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  useEffect(() => {
    saveNodes(nodes)
  }, [nodes])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const urls = params.getAll('rpcurl').map((u) => u.trim()).filter(isHttpUrl)
    if (!urls.length) return
    const name = params.get('name')?.trim() || ''
    const token = params.get('token')?.trim() || ''
    setNodes((prev) => {
      const existingUrls = new Set(prev.map((n) => n.rpcUrl))
      const toAdd = urls.filter((u) => !existingUrls.has(u))
      if (!toAdd.length) return prev
      const now = Date.now()
      const newNodes: MonitoredNode[] = toAdd.map((u) => ({
        id: globalThis.crypto?.randomUUID?.() ?? `${now}-${Math.random()}`,
        name: toAdd.length === 1 && name ? name : safeUrlLabel(u),
        rpcUrl: u,
        token: token || undefined,
        createdAt: now,
      }))
      setSelectedNodeId(newNodes[0]?.id ?? null)
      return [...newNodes, ...prev]
    })
    window.history.replaceState({}, '', window.location.pathname)
  }, [])

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  )

  const selectedSummary = selectedNode ? summaries[selectedNode.id] : undefined

  const onlinePubkeys = useMemo(() => {
    const ids = new Set<string>()
    if (details?.peers) {
      for (const p of details.peers) {
        const id = getString(p, 'pubkey')
        if (id) ids.add(id)
      }
    }
    return ids
  }, [details?.peers])

  const pollSummaries = useCallback(async () => {
    if (!nodes.length) return
    setOverviewRefreshState({ status: 'refreshing' })
    setOverviewRefreshProgress({
      completed: 0,
      total: nodes.length,
    })
    try {
      const results = await runWithConcurrency(
        nodes,
        10,
        async (n: MonitoredNode) => {
          const res = await fetchNodeSummary(n)
          setOverviewRefreshProgress((prev) => ({
            completed: Math.min(prev.completed + 1, prev.total),
            total: prev.total,
          }))
          return res
        },
      )
      setSummaries((prev) => {
        const next = { ...prev }
        for (const r of results) next[r.nodeId] = r
        return next
      })
      setOverviewRefreshState({ status: 'idle' })
    } catch (err) {
      setOverviewRefreshState({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }, [nodes])

  const refreshDetails = useCallback(async () => {
    if (!selectedNode) return
    setDetailsState({ status: 'loading' })
    try {
      const next = await fetchNodeDetails(selectedNode, { onlyPending: channelOnlyPending })
      setDetails(next)
      setDetailsState({ status: 'ready' })
    } catch (err) {
      setDetails(null)
      setDetailsState({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }, [selectedNode, channelOnlyPending])

  const refreshAccountBalance = useCallback(async () => {
    if (!selectedNode || !details?.nodeInfo) return
    const chainHash = getString(details.nodeInfo, 'chain_hash')
    if (!chainHash) {
      setAccountBalanceState('error')
      setAccountBalanceError('node_info missing chain_hash')
      return
    }
    const network = detectNetworkByChainHash(chainHash)
    const ckbRpcUrl = network === 'custom' ? accountBalanceCustomRpcUrl : getCkbRpcUrlForChainHash(chainHash)
    if (!ckbRpcUrl) {
      setAccountBalanceState('error')
      setAccountBalanceError(t.customNetworkNoRpc)
      return
    }
    const lockScript = details.nodeInfo['default_funding_lock_script']
    if (!lockScript || typeof lockScript !== 'object') {
      setAccountBalanceState('error')
      setAccountBalanceError('node_info missing default_funding_lock_script')
      return
    }
    const ls = lockScript as { code_hash: string; hash_type: string; args: string }
    const udtCfgInfosRaw = details.nodeInfo['udt_cfg_infos']
    const udtCfgInfos: { name: string; script: { code_hash: string; hash_type: string; args: string } }[] = []
    if (Array.isArray(udtCfgInfosRaw)) {
      for (const item of udtCfgInfosRaw) {
        const obj = item as Record<string, unknown>
        const name = typeof obj.name === 'string' ? obj.name : 'Unknown UDT'
        const scriptRaw = obj.script as unknown
        if (scriptRaw && typeof scriptRaw === 'object') {
          const { code_hash, hash_type, args } = scriptRaw as { code_hash?: unknown; hash_type?: unknown; args?: unknown }
          if (typeof code_hash === 'string' && typeof hash_type === 'string' && typeof args === 'string') {
            udtCfgInfos.push({ name, script: { code_hash, hash_type, args } })
          }
        }
      }
    }
    setAccountBalanceState('loading')
    setAccountBalanceError('')
    try {
      const cells = await getAllCells(ckbRpcUrl, ls)
      const balance = computeAccountBalance(cells, udtCfgInfos, network)
      setAccountBalance(balance)
      setAccountBalanceState('ready')
    } catch (err) {
      setAccountBalanceState('error')
      setAccountBalanceError(err instanceof Error ? err.message : String(err))
    }
  }, [selectedNode, details?.nodeInfo, accountBalanceCustomRpcUrl, t])

  useEffect(() => {
    setAccountBalance(null)
    setAccountBalanceState('idle')
    setAccountBalanceCellsExpanded(false)
  }, [selectedNodeId])

  useEffect(() => {
    if (viewMode !== 'nodeControl' || !selectedNode) {
      setNcNodeInfo(null)
      setNcNodeInfoState('idle')
      return
    }
    let cancelled = false
    setNcNodeInfoState('loading')
    setNcNodeInfoError('')
    callFiberRpc<JsonObj>(selectedNode, 'node_info')
      .then((info) => {
        if (cancelled) return
        setNcNodeInfo(info)
        setNcNodeInfoState('ready')
      })
      .catch((err) => {
        if (cancelled) return
        setNcNodeInfoState('error')
        setNcNodeInfoError(err instanceof Error ? err.message : String(err))
      })
    return () => { cancelled = true }
  }, [viewMode, selectedNode])

  useEffect(() => {
    const t = window.setTimeout(() => {
      void refreshDetails()
    }, 0)
    return () => window.clearTimeout(t)
  }, [refreshDetails])

  useEffect(() => {
    if (details?.graphNodes) {
      setGraphNodesPages([{
        nodes: details.graphNodes.nodes,
        last_cursor: details.graphNodes.last_cursor,
      }])
      setGraphNodesCurrentPageIndex(0)
    } else {
      setGraphNodesPages([])
      setGraphNodesCurrentPageIndex(0)
    }
  }, [selectedNodeId, details?.fetchedAt])

  const loadGraphNodesNextPage = useCallback(async () => {
    if (!selectedNode) return
    const pages = graphNodesPages
    const current = pages[graphNodesCurrentPageIndex]
    if (!current?.last_cursor) return
    setGraphNodesLoading(true)
    try {
      const res = await callFiberRpc<{ nodes: unknown[]; last_cursor?: unknown }>(
        selectedNode,
        'graph_nodes',
        {
          limit: `0x${GRAPH_NODES_PAGE_SIZE.toString(16)}`,
          after: current.last_cursor,
        },
      )
      const nextPage = {
        nodes: (res?.nodes ?? []).map(asObj),
        last_cursor: res?.last_cursor,
      }
      setGraphNodesPages((prev) => [...prev, nextPage])
      setGraphNodesCurrentPageIndex((prev) => prev + 1)
    } catch {
      // keep state unchanged on error
    } finally {
      setGraphNodesLoading(false)
    }
  }, [selectedNode, graphNodesPages, graphNodesCurrentPageIndex])

  const loadGraphNodesPrevPage = useCallback(() => {
    setGraphNodesCurrentPageIndex((prev) => Math.max(0, prev - 1))
  }, [])

  useEffect(() => {
    if (details?.graphChannels) {
      setGraphChannelsPages([{
        channels: details.graphChannels.channels,
        last_cursor: details.graphChannels.last_cursor,
      }])
      setGraphChannelsCurrentPageIndex(0)
    } else {
      setGraphChannelsPages([])
      setGraphChannelsCurrentPageIndex(0)
    }
  }, [selectedNodeId, details?.fetchedAt])

  const loadGraphChannelsNextPage = useCallback(async () => {
    if (!selectedNode) return
    const pages = graphChannelsPages
    const current = pages[graphChannelsCurrentPageIndex]
    if (!current?.last_cursor) return
    setGraphChannelsLoading(true)
    try {
      const res = await callFiberRpc<{ channels: unknown[]; last_cursor?: unknown }>(
        selectedNode,
        'graph_channels',
        {
          limit: `0x${GRAPH_CHANNELS_PAGE_SIZE.toString(16)}`,
          after: current.last_cursor,
        },
      )
      const nextPage = {
        channels: (res?.channels ?? []).map(asObj),
        last_cursor: res?.last_cursor,
      }
      setGraphChannelsPages((prev) => [...prev, nextPage])
      setGraphChannelsCurrentPageIndex((prev) => prev + 1)
    } catch {
      // keep state unchanged on error
    } finally {
      setGraphChannelsLoading(false)
    }
  }, [selectedNode, graphChannelsPages, graphChannelsCurrentPageIndex])

  const loadGraphChannelsPrevPage = useCallback(() => {
    setGraphChannelsCurrentPageIndex((prev) => Math.max(0, prev - 1))
  }, [])

  const loadPaymentsRef = useRef<((reset?: boolean) => Promise<void>) | null>(null)

  const loadPayments = useCallback(async (reset?: boolean) => {
    if (!selectedNode) return
    setPaymentsLoading(true)
    try {
      const params: Record<string, unknown> = {
        limit: `0x${PAYMENTS_PAGE_SIZE.toString(16)}`,
      }
      if (paymentsStatusFilter !== 'ALL') {
        params.status = paymentsStatusFilter
      }
      if (!reset && paymentsPages.length > 0) {
        const lastPage = paymentsPages[paymentsPages.length - 1]
        if (lastPage.last_cursor) {
          params.after = lastPage.last_cursor
        }
      }
      const res = await callFiberRpc<{ payments: unknown[]; last_cursor?: unknown }>(
        selectedNode,
        'list_payments',
        params,
      )
      const page = {
        payments: (res?.payments ?? []).map(asObj),
        last_cursor: res?.last_cursor,
      }
      if (reset) {
        setPaymentsPages([page])
        setPaymentsCurrentPageIndex(0)
      } else {
        setPaymentsPages((prev) => [...prev, page])
        setPaymentsCurrentPageIndex((prev) => prev + 1)
      }
    } catch {
      // keep state unchanged on error
    } finally {
      setPaymentsLoading(false)
    }
  }, [selectedNode, paymentsPages, paymentsStatusFilter])

  useEffect(() => {
    loadPaymentsRef.current = loadPayments
  }, [loadPayments])

  const loadPaymentsPrevPage = useCallback(() => {
    setPaymentsCurrentPageIndex((prev) => Math.max(0, prev - 1))
  }, [])

  const loadPaymentsNextPage = useCallback(async () => {
    if (paymentsCurrentPageIndex < paymentsPages.length - 1) {
      setPaymentsCurrentPageIndex((prev) => prev + 1)
    } else {
      await loadPayments(false)
    }
  }, [paymentsCurrentPageIndex, paymentsPages.length, loadPayments])

  useEffect(() => {
    if (selectedNode) {
      setPaymentsPages([])
      setPaymentsCurrentPageIndex(0)
      void loadPaymentsRef.current?.(true)
    } else {
      setPaymentsPages([])
      setPaymentsCurrentPageIndex(0)
    }
  }, [selectedNodeId, paymentsStatusFilter, selectedNode])

  useInterval(
    () => {
      if (!autoRefresh) return
      void refreshDetails()
    },
    selectedNode ? 15_000 : null,
  )

  const removeNode = (nodeId: string) => {
    setNodes((prev) => {
      const next = prev.filter((n) => n.id !== nodeId)
      if (selectedNodeId === nodeId) {
        setSelectedNodeId(next[0]?.id ?? null)
      }
      return next
    })
  }

  const addNode = (node: Omit<MonitoredNode, 'id' | 'createdAt'>) => {
    const newNode: MonitoredNode = {
      id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
      name: node.name.trim(),
      rpcUrl: node.rpcUrl.trim(),
      token: node.token?.trim() ? node.token.trim() : undefined,
      createdAt: Date.now(),
    }
    setNodes((prev) => [newNode, ...prev])
    setSelectedNodeId(newNode.id)
  }

  const addNodesBulk = (nodesToAdd: Omit<MonitoredNode, 'id' | 'createdAt'>[]) => {
    if (!nodesToAdd.length) return
    const now = Date.now()
    const newNodes: MonitoredNode[] = nodesToAdd.map((node) => ({
      id: globalThis.crypto?.randomUUID?.() ?? `${now}-${Math.random()}`,
      name: node.name.trim(),
      rpcUrl: node.rpcUrl.trim(),
      token: node.token?.trim() ? node.token.trim() : undefined,
      createdAt: now,
    }))
    setNodes((prev) => [...newNodes, ...prev])
    setSelectedNodeId(newNodes[0]?.id ?? null)
  }

  const overviewRows = useMemo(() => {
    return nodes.map((n) => {
      const s = summaries[n.id]
      const info = asObj(s?.nodeInfo)
      const peersCount =
        s?.peersCount ??
        (hexToNumberMaybe(info['peers_count']) ?? (getArray(info, 'peers')?.length ?? 0))
      const channelsCount =
        s?.channelsCount ??
        (hexToNumberMaybe(info['channel_count']) ?? (getArray(info, 'channels')?.length ?? 0))
      return {
        node: n,
        summary: s,
        peersCount,
        channelsCount,
      }
    })
  }, [nodes, summaries])

  const overviewRefreshPercent =
    overviewRefreshProgress.total > 0
      ? Math.round((overviewRefreshProgress.completed / overviewRefreshProgress.total) * 100)
      : 0

  const channelStateOptions = useMemo(() => {
    if (!details?.channels?.length) return []
    const set = new Set<string>()
    for (const c of details.channels) {
      const info = asObj(c)
      const label = formatJson(info.state ?? '—')
      if (label !== '—') set.add(label)
    }
    return Array.from(set).sort()
  }, [details])

  const pendingTlcRows = useMemo(() => {
    if (!details?.channels?.length) return []
    const now = Date.now()
    const rows: {
      channelIdShort: string
      channelStateLabel: string
      tlcId: string
      amountLabel: string
      expiryLabel: string
      directionLabel: string
      statusLabel: string
      paymentHashLabel: string
      paymentHashRaw: string | null
      forwardingLabel: string | null
      expiryVal: number
      isExpired: boolean
    }[] = []
    for (const channel of details.channels) {
      const chObj = asObj(channel)
      const channelIdRaw = chObj.channel_id
      const channelIdShort =
        typeof channelIdRaw === 'string' ? shorten(channelIdRaw, 10, 8) : '—'
      const channelStateLabel = formatJson(chObj.state ?? '—')
      const pending = getArray(chObj, 'pending_tlcs') ?? []
      for (const item of pending) {
        const tlc = asObj(item)
        const tlcIdRaw = tlc.id
        const tlcId =
          typeof tlcIdRaw === 'string' || typeof tlcIdRaw === 'number'
            ? String(tlcIdRaw)
            : formatJson(tlcIdRaw ?? '—')
        const amountLabel = formatAmountWithHex(tlc.amount)
        const expiryLabel = hexMillisToLocalTimeLabel(tlc.expiry)
        const expiryVal = hexToNumberMaybe(tlc.expiry) ?? 0
        const isExpired = expiryVal > 0 && expiryVal < now
        const paymentHashRaw = tlc.payment_hash
        const paymentHashLabel =
          typeof paymentHashRaw === 'string'
            ? shorten(paymentHashRaw, 12, 10)
            : formatJson(paymentHashRaw ?? '—')
        const forwardingChannelRaw = tlc.forwarding_channel_id
        const forwardingTlcIdRaw = tlc.forwarding_tlc_id
        const forwardingParts: string[] = []
        if (forwardingChannelRaw) {
          const label =
            typeof forwardingChannelRaw === 'string'
              ? shorten(forwardingChannelRaw, 10, 8)
              : String(forwardingChannelRaw)
          forwardingParts.push(label)
        }
        if (forwardingTlcIdRaw != null) {
          forwardingParts.push(`#${String(forwardingTlcIdRaw)}`)
        }
        const forwardingLabel = forwardingParts.length ? forwardingParts.join(' · ') : null
        const statusInfo = parseTlcStatus(tlc.status, t)
        rows.push({
          channelIdShort,
          channelStateLabel,
          tlcId,
          amountLabel,
          expiryLabel,
          directionLabel: statusInfo.direction,
          statusLabel: statusInfo.label,
          paymentHashLabel,
          paymentHashRaw: typeof paymentHashRaw === 'string' ? paymentHashRaw : null,
          forwardingLabel,
          expiryVal,
          isExpired,
        })
      }
    }
    // Sort: expiry (desc), then direction (Inbound first)
    rows.sort((a, b) => {
      if (a.expiryVal !== b.expiryVal) {
        return b.expiryVal - a.expiryVal
      }
      // '入站' (Inbound) should come before '出站' (Outbound)
      const dirA = a.directionLabel === t.dirInbound ? 0 : 1
      const dirB = b.directionLabel === t.dirInbound ? 0 : 1
      return dirA - dirB
    })
    return rows
  }, [details, t])

  const groupedPendingTlcs = useMemo(() => {
    const groups: Record<string, typeof pendingTlcRows> = {}
    for (const row of pendingTlcRows) {
      const key = row.paymentHashRaw ?? 'unknown'
      if (!groups[key]) {
        groups[key] = []
      }
      groups[key].push(row)
    }
    return groups
  }, [pendingTlcRows])

  const totalPendingTlcs = pendingTlcRows.length

  const progressPercent = paymentSearchProgress.total
    ? Math.round((paymentSearchProgress.completed / paymentSearchProgress.total) * 100)
    : 0

  const runPaymentSearch = useCallback(async () => {
    const query = paymentHashQuery.trim()
    if (!query || !nodes.length) return

    setPaymentSearchState({ status: 'searching' })
    setPaymentSearchProgress({
      completed: 0,
      total: nodes.length,
    })
    setPaymentSearchResults([])

    try {
      const perNode = await runWithConcurrency(
        nodes,
        10,
        async (node: MonitoredNode) => {
        const res = await callFiberRpc<{ channels: unknown[] }>(node, 'list_channels', {
          include_closed: true,
        })
        const channels = Array.isArray(res?.channels) ? res.channels : []
        const matches: PaymentSearchMatch[] = []

        for (const channel of channels) {
          const chObj = asObj(channel)
          const channelIdRaw = chObj.channel_id
          const channelIdShort =
            typeof channelIdRaw === 'string' ? shorten(channelIdRaw, 10, 8) : '—'
          const channelStateLabel = formatJson(chObj.state ?? '—')
          const pending = getArray(chObj, 'pending_tlcs') ?? []
          for (const item of pending) {
            const tlc = asObj(item)
            const paymentHashRaw = tlc.payment_hash
            if (typeof paymentHashRaw !== 'string') continue
            if (paymentHashRaw.toLowerCase() !== query.toLowerCase()) continue

            const tlcIdRaw = tlc.id
            const tlcId =
              typeof tlcIdRaw === 'string' || typeof tlcIdRaw === 'number'
                ? String(tlcIdRaw)
                : formatJson(tlcIdRaw ?? '—')
            const amountLabel = formatAmountWithHex(tlc.amount)
            const expiryLabel = hexMillisToLocalTimeLabel(tlc.expiry)
            const expiryVal = hexToNumberMaybe(tlc.expiry) ?? 0
            const isExpired = expiryVal > 0 && expiryVal < Date.now()
            const statusInfo = parseTlcStatus(tlc.status, t)

            const forwardingChannelRaw = tlc.forwarding_channel_id
            const forwardingTlcIdRaw = tlc.forwarding_tlc_id
            const forwardingParts: string[] = []
            if (forwardingChannelRaw) {
              const label =
                typeof forwardingChannelRaw === 'string'
                  ? shorten(forwardingChannelRaw, 10, 8)
                  : String(forwardingChannelRaw)
              forwardingParts.push(label)
            }
            if (forwardingTlcIdRaw != null) {
              forwardingParts.push(`#${String(forwardingTlcIdRaw)}`)
            }
            const forwardingLabel = forwardingParts.length ? forwardingParts.join(' · ') : null

            matches.push({
              nodeName: node.name,
              nodeId: node.id,
              rpcUrl: node.rpcUrl,
              channelIdShort,
              channelStateLabel,
              tlcId,
              amountLabel,
              expiryLabel,
              directionLabel: statusInfo.direction,
              statusLabel: statusInfo.label,
              forwardingLabel,
              isExpired,
              expiryVal,
            })
          }
        }

        setPaymentSearchProgress((prev) => ({
          completed: prev.completed + 1,
          total: nodes.length,
        }))

          return matches
        },
      )

      const flat = perNode.flat()
      
      // Sort: expiry (desc), then direction (Outbound first)
      flat.sort((a, b) => {
        if (a.expiryVal !== b.expiryVal) {
          return b.expiryVal - a.expiryVal
        }
        const dirA = a.directionLabel === t.dirOutbound ? 0 : 1
        const dirB = b.directionLabel === t.dirOutbound ? 0 : 1
        return dirA - dirB
      })

      setPaymentSearchResults(flat)
      setPaymentSearchState({ status: 'done' })
    } catch (err) {
      setPaymentSearchState({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }, [nodes, paymentHashQuery, t])

  const runChannelOutpointSearch = useCallback(async () => {
    const query = channelOutpointQuery.trim()
    if (!query || !nodes.length) return

    setChannelOutpointSearchState({ status: 'searching' })
    setChannelOutpointSearchProgress({
      completed: 0,
      total: nodes.length,
    })
    setChannelOutpointSearchResults([])

    try {
      const perNode = await runWithConcurrency(
        nodes,
        10,
        async (node: MonitoredNode) => {
          const res = await callFiberRpc<{ channels: unknown[] }>(node, 'list_channels', {
            include_closed: true,
          })
          const channels = Array.isArray(res?.channels) ? res.channels : []
          const matches: ChannelOutpointSearchMatch[] = []

          for (const channel of channels) {
            const chObj = asObj(channel)
            const channelOutpointRaw = chObj.channel_outpoint
            if (!channelOutpointRaw) continue
            
            // 支持完整匹配或部分匹配（不区分大小写）
            const outpointStr = typeof channelOutpointRaw === 'string' 
              ? channelOutpointRaw 
              : formatJson(channelOutpointRaw)
            
            if (!outpointStr.toLowerCase().includes(query.toLowerCase())) continue

            const channelIdRaw = chObj.channel_id
            const channelId = typeof channelIdRaw === 'string' ? channelIdRaw : formatJson(channelIdRaw ?? '—')
            const channelIdShort =
              typeof channelIdRaw === 'string' ? shorten(channelIdRaw, 10, 8) : '—'
            const channelStateLabel = formatJson(chObj.state ?? '—')
            const pubkey = String(chObj.pubkey ?? '—')
            const isPublic = chObj.is_public === true
            const localBalance = formatAmountWithHex(chObj.local_balance)
            const remoteBalance = formatAmountWithHex(chObj.remote_balance)
            const enabled = typeof chObj.enabled === 'boolean' ? chObj.enabled : false
            const createdAt = hexMillisToLocalTimeLabel(chObj.created_at)

            matches.push({
              nodeName: node.name,
              nodeId: node.id,
              rpcUrl: node.rpcUrl,
              channelIdShort,
              channelId,
              channelStateLabel,
              channelOutpoint: outpointStr,
              pubkey,
              isPublic,
              localBalance,
              remoteBalance,
              enabled,
              createdAt,
            })
          }

          setChannelOutpointSearchProgress((prev) => ({
            completed: prev.completed + 1,
            total: nodes.length,
          }))

          return matches
        },
      )

      const flat = perNode.flat()
      
      // Sort by node name, then by channel ID
      flat.sort((a, b) => {
        if (a.nodeName !== b.nodeName) {
          return a.nodeName.localeCompare(b.nodeName)
        }
        return a.channelId.localeCompare(b.channelId)
      })

      setChannelOutpointSearchResults(flat)
      setChannelOutpointSearchState({ status: 'done' })
    } catch (err) {
      setChannelOutpointSearchState({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }, [nodes, channelOutpointQuery])

  const runRpcCall = useCallback(async () => {
    if (!selectedNode) return
    const method = rpcMethod.trim()
    if (!method) return

    let parsedParams: unknown
    const raw = rpcParams.trim()
    if (raw) {
      try {
        parsedParams = JSON.parse(raw) as unknown
      } catch (err) {
        setRpcState('error')
        setRpcResponse(
          t.paramsJsonError(err instanceof Error ? err.message : String(err)),
        )
        return
      }
    }

    setRpcState('pending')
    setRpcResponse('')

    try {
      const result = await callFiberRpc<unknown>(selectedNode, method, parsedParams)
      setRpcState('success')
      setRpcResponse(formatJson(result))
    } catch (err) {
      setRpcState('error')
      setRpcResponse(err instanceof Error ? err.message : String(err))
    }
  }, [selectedNode, rpcMethod, rpcParams, t])

  const runNodeControl = useCallback(async () => {
    if (!selectedNode) return
    setNcState('pending')
    setNcResult('')
    setNcResultObj(null)
    setNcResultOp(ncActiveOp)
    try {
      let method = ''
      let params: unknown = {}
      switch (ncActiveOp) {
        case 'connect_peer':
          method = 'connect_peer'
          params = { address: ncConnectAddr.trim(), save: ncConnectSave }
          break
        case 'open_channel':
          method = 'open_channel'
          params = { pubkey: ncOpenPubkey.trim(), funding_amount: ncOpenAmount.trim(), public: ncOpenPublic }
          break
        case 'new_invoice':
          method = 'new_invoice'
          params = {
            amount: ncInvoiceAmount.trim(),
            currency: ncInvoiceCurrency.trim() || 'Fibt',
            description: ncInvoiceDesc.trim() || undefined,
            hash_algorithm: ncInvoiceHashAlgo.trim() || 'sha256',
          }
          break
        case 'send_payment':
          if (ncPayKeysend) {
            method = 'send_payment'
            params = { target_pubkey: ncPayTarget.trim(), amount: ncPayAmount.trim(), keysend: true }
          } else {
            method = 'send_payment'
            params = { invoice: ncPayInvoice.trim() }
          }
          break
        case 'shutdown_channel':
          method = 'shutdown_channel'
          params = { channel_id: ncShutdownChannelId.trim(), force: ncShutdownForce }
          break
        case 'get_payment':
          method = 'get_payment'
          params = { payment_hash: ncGetPaymentHash.trim() }
          break
        case 'get_invoice':
          method = 'get_invoice'
          params = {
            payment_hash: ncGetInvoiceHash.trim(),
            ...(ncGetInvoiceTenant.trim() ? { tenant_id: ncGetInvoiceTenant.trim() } : {}),
          }
          break
        case 'list_invoices':
          method = 'list_invoices'
          params = buildListInvoicesParams({
            statuses: ncListInvStatuses.length > 0 ? ncListInvStatuses : undefined,
            limit: ncListInvLimit.trim() ? parsePositiveLimit(ncListInvLimit) : undefined,
            after: ncListInvAfter.trim() || undefined,
            createdAtStartMs: parseTimeInputToMs(ncListInvStart),
            createdAtEndMs: parseTimeInputToMs(ncListInvEnd),
            tenantId: ncListInvTenant.trim() || undefined,
          })
          break
      }
      const result = await callFiberRpc<unknown>(selectedNode, method, params)
      setNcState('success')
      setNcResult(JSON.stringify(result, null, 2))
      setNcResultObj(result)
    } catch (err) {
      setNcState('error')
      setNcResult(err instanceof Error ? err.message : String(err))
      setNcResultObj(null)
    }
  }, [selectedNode, ncActiveOp, ncConnectAddr, ncConnectSave, ncOpenPubkey, ncOpenAmount, ncOpenPublic, ncInvoiceAmount, ncInvoiceCurrency, ncInvoiceDesc, ncInvoiceHashAlgo, ncPayInvoice, ncPayKeysend, ncPayTarget, ncPayAmount, ncShutdownChannelId, ncShutdownForce, ncGetPaymentHash, ncGetInvoiceHash, ncGetInvoiceTenant, ncListInvStatuses, ncListInvLimit, ncListInvAfter, ncListInvStart, ncListInvEnd, ncListInvTenant])

  const [tlcSettings, setTlcSettings] = useState<TlcMonitorSettings>(() => loadTlcMonitorSettings())
  const [tlcScan, setTlcScan] = useState<TlcMonitorScan | null>(null)
  const [tlcScanState, setTlcScanState] = useState<TlcScanState>({ status: 'idle' })
  const [tlcScanProgress, setTlcScanProgress] = useState<{ completed: number; total: number }>({
    completed: 0,
    total: 0,
  })
  const [tlcChecks, setTlcChecks] = useState<Record<string, OnchainCheck>>({})
  const [tlcBalances, setTlcBalances] = useState<BalanceSample[]>([])
  const observedBalances = useRef<BalanceSample[]>([])
  const [tlcCustomCkbRpcUrl, setTlcCustomCkbRpcUrl] = useState('')
  const [tlcNow, setTlcNow] = useState(0)
  const [tlcCheckingCount, setTlcCheckingCount] = useState(0)
  const tlcInFlightRef = useRef(false)
  const tlcFirstSeenRef = useRef(new Map<string, number>())
  const tlcScanRunningRef = useRef(false)

  const updateTlcSettings = useCallback((patch: Partial<TlcMonitorSettings>) => {
    setTlcSettings((prev) => {
      const next = { ...prev, ...patch }
      saveTlcMonitorSettings(next)
      return next
    })
  }, [])

  const runTlcOnchainChecks = useCallback(async (targets: MonitoredChannel[], fullScan = false) => {
    if (tlcInFlightRef.current) return
    tlcInFlightRef.current = true
    try {
      const { checks } = await checkFunding(targets, {
        endpoint: defaultUrl => {
          const url = defaultUrl || tlcCustomCkbRpcUrl.trim()
          if (!url) throw new Error(t.customNetworkNoRpc)
          return url
        },
        describeError: err => err instanceof Error ? err.message : String(err),
        onRemaining: setTlcCheckingCount,
      })
      setTlcChecks(prev => fullScan ? checks : { ...prev, ...checks })
      if (!fullScan) setTlcScanState(prev => prev.status === 'idle' ? { status: 'done' } : prev)
      setTlcNow(Date.now())
    } finally {
      tlcInFlightRef.current = false
      setTlcCheckingCount(0)
    }
  }, [tlcCustomCkbRpcUrl, t])

  const runTlcScan = useCallback(async (inspection = false) => {
    if (!nodes.length || tlcScanRunningRef.current || tlcInFlightRef.current) return
    tlcScanRunningRef.current = true
    setTlcScanState({ status: 'scanning', inspection })
    setTlcScanProgress({ completed: 0, total: nodes.length })
    try {
      const scan = await scanTlcNodes(nodes, tlcFirstSeenRef.current, () => {
        setTlcScanProgress((prev) => ({
          completed: Math.min(prev.completed + 1, prev.total),
          total: prev.total,
        }))
      })
      await runTlcOnchainChecks(scan.channels, true)
      setTlcBalances(observedBalances.current)
      setTlcScan(scan)
      setTlcScanState({ status: 'done', inspection })
    } catch (err) {
      setTlcScanState({
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      tlcScanRunningRef.current = false
    }
  }, [nodes, runTlcOnchainChecks])

  const runTlcScanRef = useRef(runTlcScan)

  useEffect(() => {
    runTlcScanRef.current = runTlcScan
  }, [runTlcScan])

  const initialScan = viewMode === 'tlcMonitor' && !tlcScan && tlcSettings.autoRescanMinutes === 0
  const hasNodes = nodes.length > 0
  useEffect(() => {
    if (!hasNodes || (!initialScan && tlcSettings.autoRescanMinutes <= 0)) return
    const id = window.setTimeout(() => void runTlcScanRef.current(), 0)
    return () => window.clearTimeout(id)
  }, [hasNodes, initialScan, tlcSettings.autoRescanMinutes])

  useInterval(
    () => void runTlcScan(),
    tlcSettings.autoRescanMinutes > 0 ? tlcSettings.autoRescanMinutes * 60_000 : null,
  )

  useInterval(() => setTlcNow(Date.now()), tlcScan ? 30_000 : null)

  const tlcWindowMs = tlcSettings.safetyWindowMinutes * 60_000
  const tlcData = useMemo(
    () => (tlcScan ? buildTlcMonitorData(tlcScan, tlcChecks, tlcNow, tlcWindowMs, tlcBalances) : null),
    [tlcScan, tlcChecks, tlcNow, tlcWindowMs, tlcBalances],
  )
  const tlcInspection = useMemo(() => {
    if (tlcScanState.status !== 'done' || !tlcScan || !tlcData || tlcCheckingCount) return null
    if (nodes.length !== tlcScan.nodes.length || nodes.some((n, i) => n.id !== tlcScan.nodes[i].nodeId)) return null
    return inspectTlcSafety(tlcScan, tlcChecks, tlcData)
  }, [tlcScanState, tlcScan, tlcData, tlcCheckingCount, nodes, tlcChecks])
  useEffect(() => {
    if (!tlcScan || !tlcData || !tlcInspection?.complete) return
    observedBalances.current = compactBalances([
      ...tlcBalances, ...observeBalances(tlcData.payments, tlcScan.scannedAt),
    ], tlcScan.scannedAt)
  }, [tlcScan, tlcData, tlcInspection, tlcBalances])
  const tlcDangerCount = tlcData?.counts.danger ?? 0

  useEffect(() => {
    document.title = tlcDangerCount > 0 ? `(${tlcDangerCount}) ⚠ ${BASE_DOCUMENT_TITLE}` : BASE_DOCUMENT_TITLE
  }, [tlcDangerCount])

  const resetCtParsed = () => {
    setCtParsedLockArgs(null)
    setCtParsedWitness(null)
    setCtParseError('')
  }

  const resetCtTrace = () => {
    setCtTraceItems([])
    setCtExpandedWitness(new Set())
    setCtManualLockArgs('')
    setCtManualWitness('')
    resetCtParsed()
  }

  const openCommitmentTrace = (channel: MonitoredChannel) => {
    if (!channel.outpoint) return
    const network = detectNetworkByChainHash(channel.chainHash ?? '')
    setCtNetwork(network)
    if (network === 'custom') setCtCustomRpcUrl(tlcCustomCkbRpcUrl)
    setCtTxHash(channel.outpoint.txHash)
    resetCtTrace()
    setCtTraceStepCount(0)
    setCtTraceError('')
    setCtTraceState('idle')
    ctTraceRequestRef.current += 1
    ctRelatedRequestRef.current += 1
    setCtRelatedChannels([])
    setCtTraceAddressMatches([])
    setCtRelatedState('idle')
    setCtRelatedFailedNodes(0)
    setViewMode('commitmentTrace')
  }

  const findRelatedChannels = async (rawHash: string, network: CkbNetwork, trace: TraceItem[] = []) => {
    const hash = rawHash.trim().toLowerCase()
    if (!/^0x[0-9a-f]{64}$/.test(hash) || !nodes.length) return
    const request = ++ctRelatedRequestRef.current
    const evidence = buildTraceEvidence(hash, trace)
    setCtRelatedState('searching')
    setCtRelatedChannels([])
    setCtTraceAddressMatches([])
    setCtRelatedFailedNodes(0)
    const results = await runWithConcurrency(nodes, 10, async (node) => {
      try {
        const [info, channelResult] = await Promise.all([
          callFiberRpc<JsonObj>(node, 'node_info'),
          callFiberRpc<{ channels: unknown[] }>(node, 'list_channels', { include_closed: true }),
        ])
        const nodeNetwork = detectNetworkByChainHash(getString(asObj(info), 'chain_hash') ?? '')
        if (network !== 'custom' && nodeNetwork !== network) return { channels: [] as RelatedChannel[], addressMatch: null, failed: false }
        const fundingLock = fundingLockOf(asObj(info))
        const fundingAddress = fundingLock ? lockScriptToAddress(fundingLock, nodeNetwork) : null
        const presence = fundingLock && trace.length ? addressPresenceInTrace(fundingLock, evidence) : null
        const addressMatch: TraceAddressMatch | null = fundingAddress && presence
          ? { nodeId: node.id, nodeName: node.name, address: fundingAddress, presence }
          : null
        const channels: RelatedChannel[] = []
        for (const raw of Array.isArray(channelResult?.channels) ? channelResult.channels : []) {
          const channel = asObj(raw)
          const outpoint = parseChannelOutpoint(channel.channel_outpoint)
          const knownHashes = [
            getString(channel, 'shutdown_transaction_hash'),
            getString(channel, 'latest_commitment_transaction_hash'),
          ]
          const matchKind = matchChannelToTrace(outpoint, knownHashes, evidence)
          if (!matchKind) continue
          channels.push({
            nodeId: node.id,
            nodeName: node.name,
            record: channel,
            outpoint,
            knownHashes,
            fundingAddress,
            matchKind,
          })
        }
        return { channels, addressMatch, failed: false }
      } catch {
        return { channels: [] as RelatedChannel[], addressMatch: null, failed: true }
      }
    })
    if (request !== ctRelatedRequestRef.current) return
    setCtRelatedChannels(results.flatMap((result) => result.channels))
    setCtTraceAddressMatches(results.flatMap((result) => result.addressMatch ? [result.addressMatch] : []))
    setCtRelatedFailedNodes(results.filter((result) => result.failed).length)
    setCtRelatedState('done')
  }

  return (
    <I18nContext.Provider value={t}>
    <div className={viewMode === 'tlcMonitor' ? 'appShell monitorShell' : 'appShell'}>
      <aside className="side">
        <div className="brand">
          <div className="brandTitle">FIBER MONITOR</div>
          <div className="brandSubtitle">{t.brandSubtitle}</div>
          <button className="btn btnGhost" onClick={toggleLang} style={{ padding: '4px 10px', fontSize: 11, borderRadius: 10 }} aria-label={lang === 'zh' ? 'Switch to English' : '切换到中文'}>
            {lang === 'zh' ? 'EN' : '中文'}
          </button>
        </div>

        <div className="sideActions">
          <button className="btn" onClick={() => setModalOpen(true)}>
            <span>＋</span>
            <span>{t.addNode}</span>
          </button>
          <button
            className="btn btnGhost"
            onClick={() => void pollSummaries()}
            disabled={!nodes.length || overviewRefreshState.status === 'refreshing'}
          >
            {t.refreshOverview}
          </button>
        </div>

        <div className="nodeList">
          {nodes.length === 0 ? (
            <div className="dangerRow">
              <div>
                <div style={{ fontWeight: 600, fontSize: 12 }}>{t.noNodes}</div>
                <div className="smallNote">{t.noNodesHint}</div>
              </div>
              <button className="btn" onClick={() => setModalOpen(true)}>
                {t.add}
              </button>
            </div>
          ) : null}

          {nodes.map((n) => {
            const s = summaries[n.id]
            const active = n.id === selectedNodeId
            return (
              <div
                key={n.id}
                className={`nodeCard ${active ? 'nodeCardActive' : ''}`}
                onClick={() => setSelectedNodeId(n.id)}
                role="button"
                tabIndex={0}
              >
                <div className={`dot ${s?.ok ? 'dotOk' : s ? 'dotBad' : ''}`} />
                <div className="nodeMeta">
                  <div className="nodeNameRow">
                    <div className="nodeName">{n.name}</div>
                    {s ? (
                      <span className={`pill ${s.ok ? 'pillOk' : 'pillBad'}`}>
                        {s.ok ? 'UP' : 'DOWN'}
                      </span>
                    ) : (
                      <span className="pill">…</span>
                    )}
                  </div>
                  <div className="nodeUrl">{n.rpcUrl}</div>
                </div>
                <div style={{ display: 'grid', gap: 8, justifyItems: 'end' }}>
                  <span className="badge">{safeUrlLabel(n.rpcUrl)}</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className="btn btnGhost"
                      onClick={(e) => {
                        e.stopPropagation()
                        const u = new URL(window.location.origin + window.location.pathname)
                        u.searchParams.set('rpcurl', n.rpcUrl)
                        u.searchParams.set('name', n.name)
                        if (n.token) u.searchParams.set('token', n.token)
                        copyToClipboard(u.toString())
                      }}
                      style={{ padding: '6px 10px', borderRadius: 12 }}
                    >
                      {t.copy}
                    </button>
                    <button
                      className="btn btnGhost"
                      onClick={(e) => {
                        e.stopPropagation()
                        removeNode(n.id)
                      }}
                      style={{ padding: '6px 10px', borderRadius: 12 }}
                    >
                      {t.delete}
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </aside>

      <main className="main">
        <div className="topbar">
          <div className="titleBlock">
            <div className="title">{viewMode === 'tlcMonitor' ? 'TLC MONITOR' : 'NODES DASHBOARD'}</div>
            <div className="subtitle">
              {viewMode === 'tlcMonitor' ? t.tlcMonitorTitle : t.subtitle}
            </div>
          </div>
          <div className="mainActions">
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginRight: 12 }}>
              <button
                className={viewMode === 'dashboard' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('dashboard')}
              >
                Dashboard
              </button>
              <button
                className={viewMode === 'paymentSearch' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('paymentSearch')}
              >
                Payment Hash
              </button>
              <button
                className={viewMode === 'channelOutpointSearch' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('channelOutpointSearch')}
              >
                Channel Outpoint
              </button>
              <button
                className={viewMode === 'tlcMonitor' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('tlcMonitor')}
              >
                {t.tlcMonitorTab}
                {tlcData && tlcData.counts.attention > 0 ? (
                  <span
                    className={`pill ${tlcData.counts.danger > 0 ? 'pillBad' : 'pillWarn'}`}
                    style={{ padding: '1px 7px', fontSize: 10 }}
                  >
                    {tlcData.counts.attention}
                  </span>
                ) : null}
              </button>
              <button
                className={viewMode === 'rpcDebug' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('rpcDebug')}
              >
                {t.rpcDebugTab}
              </button>
              <button
                className={viewMode === 'commitmentTrace' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('commitmentTrace')}
              >
                Commitment Lock
              </button>
              <button
                className={viewMode === 'nodeControl' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('nodeControl')}
                style={viewMode === 'nodeControl' ? { borderColor: 'rgba(124,255,214,0.5)', background: 'linear-gradient(135deg, rgba(124,255,214,0.12), rgba(138,125,255,0.12))' } : undefined}
              >
                ⚡ Node Control
              </button>
              <button
                className={viewMode === 'networkTopology' ? 'btn' : 'btn btnGhost'}
                onClick={() => setViewMode('networkTopology')}
              >
                🌐 Topology
              </button>
            </div>
            {viewMode === 'dashboard' ? (
              <button
                className="btn"
                onClick={() => void refreshDetails()}
                disabled={!selectedNode}
              >
                {t.refreshNode}
              </button>
            ) : null}
          </div>
        </div>

        {viewMode === 'dashboard' ? (
          <div className="layout">
          <section className="card">
            <div className="cardHeader" style={{ flexWrap: 'wrap' }}>
              <div className="cardTitle">Overview</div>
              <div className="muted">{overviewRows.length} nodes</div>
              <button className="btn" disabled={!nodes.length || tlcScanState.status === 'scanning' || !!tlcCheckingCount}
                onClick={() => { setViewMode('tlcMonitor'); void runTlcScan(true) }}>
                {t.inspection.run}
              </button>
              <button
                className="btn btnGhost"
                onClick={() => setIsOverviewCollapsed((v) => !v)}
                style={{ padding: '6px 10px', borderRadius: 12 }}
              >
                {isOverviewCollapsed ? t.expand : t.collapse}
              </button>
            </div>
            <div className="cardBody" style={{ padding: 0 }}>
              {overviewRefreshState.status === 'refreshing' ||
              overviewRefreshProgress.completed > 0 ? (
                <div style={{ padding: 12, paddingBottom: 0 }}>
                  <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                    {t.overviewProgress}{overviewRefreshProgress.completed}/
                    {overviewRefreshProgress.total} ({overviewRefreshPercent}%)
                  </div>
                  <div
                    style={{
                      width: '100%',
                      height: 6,
                      borderRadius: 999,
                      background: 'rgba(255,255,255,0.06)',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${overviewRefreshPercent}%`,
                        height: '100%',
                        background:
                          'linear-gradient(90deg, rgba(124,255,214,0.9), rgba(138,125,255,0.9))',
                        transition: 'width 160ms ease',
                      }}
                    />
                  </div>
                </div>
              ) : null}
              {isOverviewCollapsed ? (
                <div className="muted" style={{ padding: 12 }}>
                  {t.overviewCollapsed(isOverviewCollapsed ? t.expand : t.collapse)}
                </div>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Node</th>
                      <th>Status</th>
                      <th>Node ID</th>
                      <th>RPC</th>
                      <th>Peers</th>
                      <th>Channels</th>
                      <th>Addresses</th>
                      <th>Chain Hash</th>
                      <th>Latency</th>
                      <th>Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overviewRows.map(({ node, summary, peersCount, channelsCount }) => {
                      const chainHash = getString(asObj(summary?.nodeInfo), 'chain_hash')
                      const nodeId = getString(asObj(summary?.nodeInfo), 'pubkey')
                      return (
                        <tr key={node.id}>
                          <td>
                            <div style={{ display: 'grid', gap: 4 }}>
                              <span style={{ fontWeight: 600 }}>{node.name}</span>
                              <span className="dim">{shorten(node.id, 8, 6)}</span>
                            </div>
                          </td>
                          <td>
                            {summary ? (
                              <span className={`pill ${summary.ok ? 'pillOk' : 'pillBad'}`}>
                                {summary.ok ? 'UP' : 'DOWN'}
                              </span>
                            ) : (
                              <span className="pill">…</span>
                            )}
                          </td>
                          <td className="monoSmall">
                            {nodeId ? shorten(nodeId, 16, 12) : '—'}
                          </td>
                          <td className="monoSmall">{shorten(node.rpcUrl, 18, 10)}</td>
                          <td>{peersCount ?? '—'}</td>
                          <td>{channelsCount ?? '—'}</td>
                          <td className="monoSmall">
                            {(() => {
                              const addrs = getArray(asObj(summary?.nodeInfo), 'addresses')
                              if (!addrs || !addrs.length) return '—'
                              return (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                  {addrs.map((a, idx) => {
                                    const val = typeof a === 'string' ? a : (asObj(a).address as string) ?? formatJson(a)
                                    return <div key={idx}>{val}</div>
                                  })}
                                </div>
                              )
                            })()}
                          </td>
                          <td className="monoSmall">
                            {typeof chainHash === 'string' ? shorten(chainHash, 14, 10) : '—'}
                          </td>
                          <td>{summary ? `${summary.latencyMs}ms` : '—'}</td>
                          <td className="dim">
                            {summary ? new Date(summary.updatedAt).toLocaleTimeString() : '—'}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="grid2">
            <div className="card">
              <div className="cardHeader">
                <div className="cardTitle">Selected Node</div>
                <div className="muted">
                  {selectedNode ? selectedNode.name : 'None'}
                </div>
              </div>
              <div className="cardBody">
                {!selectedNode ? (
                  <div className="muted">{t.selectNodeDetail}</div>
                ) : (
                  <div className="kvGrid">
                    <div className="k">RPC URL</div>
                    <div className="v">{selectedNode.rpcUrl}</div>
                    <div className="k">Auth</div>
                    <div className="v">
                      {selectedNode.token ? <span className="pill">Bearer token</span> : <span className="dim">None</span>}
                    </div>
                    <div className="k">{t.status}</div>
                    <div className="v">
                      {selectedSummary ? (
                        <span className={`pill ${selectedSummary.ok ? 'pillOk' : 'pillBad'}`}>
                          {selectedSummary.ok ? 'UP' : 'DOWN'}
                        </span>
                      ) : (
                        <span className="pill">…</span>
                      )}
                      {selectedSummary?.error ? (
                        <span className="dim" style={{ marginLeft: 10 }}>
                          {selectedSummary.error}
                        </span>
                      ) : null}
                    </div>
                    <div className="k">{t.lastUpdate}</div>
                    <div className="v">
                      {selectedSummary ? new Date(selectedSummary.updatedAt).toLocaleString() : '—'}
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <div className="cardHeader">
                <div className="cardTitle">Node Info (node_info)</div>
                <div className="muted">
                  {details?.fetchedAt ? new Date(details.fetchedAt).toLocaleTimeString() : '—'}
                </div>
              </div>
              <div className="cardBody">
                {detailsState.status === 'loading' ? (
                  <div className="muted">{t.fetching}</div>
                ) : detailsState.status === 'error' ? (
                  <div className="dangerRow">
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 12 }}>{t.fetchFailed}</div>
                      <div className="smallNote">{detailsState.error}</div>
                    </div>
                    <button className="btn" onClick={() => void refreshDetails()}>
                      {t.retry}
                    </button>
                  </div>
                ) : details ? (
                  <div className="kvGrid">
                    <div className="k">version</div>
                    <div className="v">{getString(details.nodeInfo, 'version') ?? '—'}</div>
                    <div className="k">commit_hash</div>
                    <div className="v">{getString(details.nodeInfo, 'commit_hash') ? shorten(getString(details.nodeInfo, 'commit_hash')!, 16, 10) : '—'}</div>
                    <div className="k">pubkey</div>
                    <div className="v">{getString(details.nodeInfo, 'pubkey') ? shorten(getString(details.nodeInfo, 'pubkey')!, 16, 12) : formatJson(details.nodeInfo['pubkey'] ?? '—')}</div>
                    <div className="k">node_name</div>
                    <div className="v">{getString(details.nodeInfo, 'node_name') ?? '—'}</div>
                    <div className="k">chain_hash</div>
                    <div className="v">{getString(details.nodeInfo, 'chain_hash') ? shorten(getString(details.nodeInfo, 'chain_hash')!, 18, 12) : '—'}</div>
                    <div className="k">peers_count</div>
                    <div className="v">{hexToNumberMaybe(details.nodeInfo['peers_count']) ?? '—'}</div>
                    <div className="k">channel_count</div>
                    <div className="v">{hexToNumberMaybe(details.nodeInfo['channel_count']) ?? '—'}</div>
                    <div className="k">addresses</div>
                    <div className="v">
                      {getArray(details.nodeInfo, 'addresses')
                        ? `${getArray(details.nodeInfo, 'addresses')!.length} addrs`
                        : '—'}
                    </div>
                  </div>
                ) : (
                  <div className="muted">—</div>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <div className="cardHeader">
              <div className="cardTitle">{t.accountBalance}</div>
              <div className="muted">{t.accountBalanceDesc}</div>
              <button
                className="btn btnGhost"
                onClick={() => void refreshAccountBalance()}
                disabled={!selectedNode || !details?.nodeInfo || accountBalanceState === 'loading'}
                style={{ padding: '6px 10px', borderRadius: 12 }}
              >
                {accountBalanceState === 'loading' ? t.loadingBalance : t.refreshBalance}
              </button>
            </div>
            <div className="cardBody">
              {accountBalanceState === 'idle' && !accountBalance ? (
                <div className="muted">
                  {details?.nodeInfo ? (
                    <>
                      {(() => {
                        const ch = getString(details.nodeInfo, 'chain_hash')
                        const net = ch ? detectNetworkByChainHash(ch) : null
                        if (net === 'custom') {
                          return (
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                              <span>{t.customNetworkNoRpc}</span>
                              <input
                                type="text"
                                className="inputField"
                                placeholder={t.ckbRpcUrlPlaceholder}
                                value={accountBalanceCustomRpcUrl}
                                onChange={(e) => setAccountBalanceCustomRpcUrl(e.target.value)}
                                style={{ flex: 1, minWidth: 200 }}
                              />
                            </div>
                          )
                        }
                        return null
                      })()}
                    </>
                  ) : '—'}
                </div>
              ) : accountBalanceState === 'loading' ? (
                <div className="muted">{t.loadingBalance}</div>
              ) : accountBalanceState === 'error' ? (
                <div className="dangerRow">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 12 }}>{t.balanceFetchFailed}</div>
                    <div className="smallNote">{accountBalanceError}</div>
                  </div>
                  <button className="btn" onClick={() => void refreshAccountBalance()}>
                    {t.retry}
                  </button>
                </div>
              ) : accountBalance ? (
                <div>
                  <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', marginBottom: 12 }}>
                    <div className="kvGrid" style={{ flex: 1, minWidth: 200 }}>
                      <div className="k">{t.networkLabel}</div>
                      <div className="v">
                        <span className="pill">{accountBalance.network}</span>
                      </div>
                      {(() => {
                        const ls = details?.nodeInfo?.['default_funding_lock_script']
                        if (!ls || typeof ls !== 'object') return null
                        const lsObj = ls as Record<string, unknown>
                        if (typeof lsObj.code_hash !== 'string' || typeof lsObj.hash_type !== 'string' || typeof lsObj.args !== 'string') return null
                        const addr = lockScriptToAddress({ code_hash: lsObj.code_hash, hash_type: lsObj.hash_type, args: lsObj.args }, accountBalance.network)
                        if (!addr) return null
                        return (
                          <>
                            <div className="k">{t.ckbAddress}</div>
                            <div className="v">
                              <span
                                className="monoSmall ctHashCopy"
                                style={{ wordBreak: 'break-all', fontSize: 11 }}
                                title={addr}
                                onClick={() => copyToClipboard(addr)}
                              >
                                {addr}
                              </span>
                            </div>
                          </>
                        )
                      })()}
                      <div className="k">{t.ckbBalance}</div>
                      <div className="v" style={{ fontWeight: 600, fontSize: 14 }}>
                        {formatCkbBalance(accountBalance.ckbBalance)} CKB
                        <span className="dim" style={{ marginLeft: 8, fontWeight: 400, fontSize: 11 }}>
                          ({accountBalance.ckbCellCount} cells)
                        </span>
                      </div>
                      <div className="k">{t.ckbFreeBalance}</div>
                      <div className="v">
                        {formatCkbBalance(accountBalance.ckbFreeBalance)} CKB
                        <span className="dim" style={{ marginLeft: 8, fontSize: 11 }}>
                          ({accountBalance.ckbFreeCellCount} cells)
                        </span>
                      </div>
                      {accountBalance.ckbInUdtCellCount > 0 ? (
                        <>
                          <div className="k">{t.ckbInUdtBalance}</div>
                          <div className="v">
                            {formatCkbBalance(accountBalance.ckbInUdtBalance)} CKB
                            <span className="dim" style={{ marginLeft: 8, fontSize: 11 }}>
                              ({accountBalance.ckbInUdtCellCount} cells)
                            </span>
                          </div>
                        </>
                      ) : null}
                    </div>
                    {accountBalance.udtBalances.length > 0 ? (
                      <div className="kvGrid" style={{ flex: 1, minWidth: 200 }}>
                        <div className="k">{t.udtBalance}</div>
                        <div className="v">
                          {accountBalance.udtBalances.map((udt, idx) => (
                            <div key={idx} style={{ marginBottom: 4 }}>
                              <span style={{ fontWeight: 600, fontSize: 14 }}>
                                {udt.balance.toString()} 
                              </span>
                              <span className="pill" style={{ marginLeft: 6 }}>{udt.name}</span>
                              <span className="dim" style={{ marginLeft: 8, fontSize: 11 }}>
                                ({udt.cellCount} cells)
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)', paddingTop: 8 }}>
                    <button
                      className="btn btnGhost"
                      onClick={() => setAccountBalanceCellsExpanded((v) => !v)}
                      style={{ padding: '4px 10px', borderRadius: 10, fontSize: 11 }}
                    >
                      {accountBalanceCellsExpanded ? t.hideCells : t.showCells} ({t.cellCount(accountBalance.cells.length)})
                    </button>
                    {accountBalanceCellsExpanded ? (
                      <div style={{ maxHeight: 320, overflow: 'auto', marginTop: 8 }}>
                        {accountBalance.cells.length === 0 ? (
                          <div className="muted">{t.noCells}</div>
                        ) : (
                          <table className="table">
                            <thead>
                              <tr>
                                <th>#</th>
                                <th>OutPoint</th>
                                <th>Capacity (CKB)</th>
                                <th>Type</th>
                                <th>Data</th>
                              </tr>
                            </thead>
                            <tbody>
                              {accountBalance.cells.slice(0, ACCOUNT_BALANCE_CELLS_LIMIT).map((cell, idx) => {
                                const capCkb = formatCkbBalance(BigInt(cell.capacity))
                                const outpointLabel = `${shorten(cell.out_point.tx_hash, 10, 6)}:${parseInt(cell.out_point.index, 16)}`
                                return (
                                  <tr key={idx}>
                                    <td>{idx + 1}</td>
                                    <td className="monoSmall">
                                      <span
                                        style={{ cursor: 'pointer', textDecoration: 'underline dotted' }}
                                        title={cell.out_point.tx_hash}
                                        onClick={() => copyToClipboard(cell.out_point.tx_hash)}
                                      >
                                        {outpointLabel}
                                      </span>
                                    </td>
                                    <td>{capCkb}</td>
                                    <td className="monoSmall">
                                      {cell.type ? shorten(`${cell.type.code_hash}`, 10, 6) : '—'}
                                    </td>
                                    <td className="monoSmall">
                                      {cell.data && cell.data !== '0x' ? shorten(cell.data, 14, 6) : '—'}
                                    </td>
                                  </tr>
                                )
                              })}
                            </tbody>
                          </table>
                        )}
                        {accountBalance.cells.length > ACCOUNT_BALANCE_CELLS_LIMIT ? (
                          <div className="muted" style={{ padding: 8, fontSize: 11 }}>
                            {t.moreCellsHidden(accountBalance.cells.length - ACCOUNT_BALANCE_CELLS_LIMIT)}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          </section>

          <section className="grid2">
            <div className="card">
              <div className="cardHeader">
                <div className="cardTitle">Peers (list_peers)</div>
                <div className="muted">{details ? `${details.peers.length} peers` : '—'}</div>
              </div>
              <div className="cardBody" style={{ padding: 0, maxHeight: 360, overflow: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>pubkey</th>
                      <th>address</th>
                    </tr>
                  </thead>
                  <tbody>
                    {details?.peers?.length ? (
                      details.peers.map((p, idx) => (
                        <tr key={`${p?.pubkey ?? idx}-${idx}`}>
                          <td className="monoSmall">{typeof p?.pubkey === 'string' ? shorten(p.pubkey, 14, 10) : formatJson(p?.pubkey ?? '—')}</td>
                          <td className="monoSmall">{String(p?.address ?? '—')}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={2} className="muted" style={{ padding: 14 }}>
                          {selectedNode ? t.noPeers : '—'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="card">
              <div className="cardHeader" style={{ flexWrap: 'wrap', gap: 12 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div className="cardTitle">Graph Nodes (graph_nodes)</div>
                  <div className="muted">
                    {details
                      ? t.pageInfo(graphNodesPages[graphNodesCurrentPageIndex]?.nodes?.length ?? 0, graphNodesPages.length)
                      : '—'}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {t.pageLabel(graphNodesCurrentPageIndex + 1, graphNodesPages.length)}
                  </span>
                  <button
                    className="btn btnGhost"
                    onClick={loadGraphNodesPrevPage}
                    disabled={graphNodesCurrentPageIndex === 0}
                    style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                  >
                    {t.prevPage}
                  </button>
                  <button
                    className="btn btnGhost"
                    onClick={() => void loadGraphNodesNextPage()}
                    disabled={
                      graphNodesLoading ||
                      !selectedNode ||
                      !graphNodesPages[graphNodesCurrentPageIndex]?.last_cursor
                    }
                    style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                  >
                    {graphNodesLoading ? t.loading : t.nextPage}
                  </button>
                </div>
              </div>
              <div className="cardBody" style={{ padding: 0, maxHeight: 420, overflow: 'auto' }}>
                {details && graphNodesPages.length > 0 ? (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>pubkey</th>
                        <th>node_name</th>
                        <th>version</th>
                        <th>addresses</th>
                        <th>chain_hash</th>
                        <th>timestamp</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(graphNodesPages[graphNodesCurrentPageIndex]?.nodes ?? []).length > 0 ? (
                        (graphNodesPages[graphNodesCurrentPageIndex]?.nodes ?? []).map((n, idx) => {
                          const nodeId = getString(n, 'pubkey')
                          const nodeName = getString(n, 'node_name')
                          const version = getString(n, 'version')
                          const addrs = getArray(n, 'addresses')
                          const chainHash = getString(n, 'chain_hash')
                          const timestampLabel = hexTimestampToLocalTimeLabel(n.timestamp)
                          return (
                            <tr key={nodeId ?? `gn-${graphNodesCurrentPageIndex}-${idx}`}>
                              <td className="monoSmall" title={nodeId ?? ''}>
                                {nodeId ? shorten(nodeId, 14, 10) : '—'}
                              </td>
                              <td className="monoSmall">{nodeName ?? '—'}</td>
                              <td className="monoSmall">{version ?? '—'}</td>
                              <td className="monoSmall">
                                {addrs?.length
                                  ? addrs.map((a, i) => (
                                      <div key={i}>
                                        {typeof a === 'string' ? a : (asObj(a).address as string) ?? formatJson(a)}
                                      </div>
                                    ))
                                  : '—'}
                              </td>
                              <td className="monoSmall">
                                {chainHash ? shorten(chainHash, 12, 8) : '—'}
                              </td>
                              <td className="monoSmall">{timestampLabel}</td>
                            </tr>
                          )
                        })
                      ) : (
                        <tr>
                          <td colSpan={6} className="muted" style={{ padding: 14 }}>
                            {t.noData}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                ) : (
                  <div className="muted" style={{ padding: 14 }}>
                    {details ? t.noGraphNodes : t.selectNodeGraphNodes}
                  </div>
                )}
              </div>
            </div>
          </section>

          <section className="card">
            <div className="cardHeader">
              <div className="cardTitle">Channels (list_channels)</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={channelOnlyPending}
                    onChange={(e) => setChannelOnlyPending(e.target.checked)}
                  />
                  <span>{t.onlyPendingChannels}</span>
                </label>
                <div className="muted">
                  {details
                    ? `${details.channels.length} channels · ${totalPendingTlcs} pending TLCs`
                    : '—'}
                </div>
              </div>
            </div>
            <div className="cardBody" style={{ padding: 0, maxHeight: 600, overflow: 'auto' }}>
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: 20 }}></th>
                    <th>channel_id</th>
                    <th>public</th>
                    <th>pubkey</th>
                    <th>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <span>state</span>
                        <select
                          className="input"
                          value={channelStateFilter}
                          onChange={(e) => setChannelStateFilter(e.target.value)}
                          style={{ padding: '2px 6px', fontSize: 11, height: 'auto' }}
                        >
                          <option value="ALL">ALL</option>
                          {channelStateOptions.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </div>
                    </th>
                    <th>local</th>
                    <th>remote</th>
                    <th>pending</th>
                    <th>created</th>
                    <th>enabled</th>
                  </tr>
                </thead>
                <tbody>
                  {details?.channels?.length ? (
                    details.channels.map((c, idx) => {
                      const info = asObj(c)
                      const cid = String(info.channel_id ?? `idx-${idx}`)
                      const pending = getArray(info, 'pending_tlcs') ?? []
                      const expanded = expandedChannels.has(cid)
                      const isPublic = info.is_public === true
                      const stateLabel = formatJson(info.state ?? '—')
                      if (channelStateFilter !== 'ALL' && stateLabel !== channelStateFilter) {
                        return null
                      }
                      return (
                        <Fragment key={cid}>
                          <tr
                            onClick={() => toggleChannel(cid)}
                            style={{ cursor: 'pointer', background: expanded ? 'var(--bg-sub)' : undefined }}
                          >
                            <td className="muted" style={{ fontSize: 10 }}>{expanded ? '▼' : '▶'}</td>
                            <td className="monoSmall">
                              {typeof info.channel_id === 'string'
                                ? shorten(info.channel_id, 14, 10)
                                : formatJson(info.channel_id ?? '—')}
                            </td>
                            <td className="monoSmall">{isPublic ? 'yes' : 'no'}</td>
                            <td className="monoSmall">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span>{String(info.pubkey ?? '—')}</span>
                                {typeof info.pubkey === 'string' && (
                                  <span
                                    className={`pill ${onlinePubkeys.has(info.pubkey) ? 'pillOk' : 'dim'}`}
                                    style={{ fontSize: 9, padding: '1px 4px', height: 'auto' }}
                                  >
                                    {onlinePubkeys.has(info.pubkey) ? 'Online' : 'Offline'}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="monoSmall">{stateLabel}</td>
                            <td className="monoSmall">{formatAmountWithHex(info.local_balance)}</td>
                            <td className="monoSmall">{formatAmountWithHex(info.remote_balance)}</td>
                            <td>{pending.length ? `${pending.length}` : '0'}</td>
                            <td className="monoSmall">{hexMillisToLocalTimeLabel(info.created_at)}</td>
                            <td>
                              {typeof info.enabled === 'boolean'
                                ? info.enabled
                                  ? 'yes'
                                  : 'no'
                                : '—'}
                            </td>
                          </tr>
                          {expanded && (
                            <tr>
                              <td colSpan={10} style={{ padding: 0, background: 'var(--bg-sub)' }}>
                                <div className="kvGrid" style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
                                  <div className="k">Channel Outpoint</div>
                                  <div className="v monoSmall">{formatJson(info.channel_outpoint ?? '—')}</div>

                                  <div className="k">Funding UDT</div>
                                  <div className="v monoSmall">{formatJson(info.funding_udt_type_script ?? '—')}</div>

                                  <div className="k">Offered TLC Balance</div>
                                  <div className="v monoSmall">{formatAmountWithHex(info.offered_tlc_balance)}</div>

                                  <div className="k">Received TLC Balance</div>
                                  <div className="v monoSmall">{formatAmountWithHex(info.received_tlc_balance)}</div>

                                  <div className="k">Latest Commit Tx</div>
                                  <div className="v monoSmall">{typeof info.latest_commitment_transaction_hash === 'string' ? info.latest_commitment_transaction_hash : '—'}</div>

                                  <div className="k">Shutdown Tx</div>
                                  <div className="v monoSmall">{typeof info.shutdown_transaction_hash === 'string' ? info.shutdown_transaction_hash : '—'}</div>

                                  <div className="k">TLC Expiry Delta</div>
                                  <div className="v monoSmall">{hexToNumberMaybe(info.tlc_expiry_delta) ?? '—'}</div>

                                  <div className="k">Fee Proportional</div>
                                  <div className="v monoSmall">{hexToNumberMaybe(info.tlc_fee_proportional_millionths) ?? '—'} (millionths)</div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      )
                    })
                  ) : (
                    <tr>
                      <td colSpan={10} className="muted" style={{ padding: 14 }}>
                        {selectedNode ? t.noChannels : '—'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {pendingTlcRows.length ? (
              <div
                className="cardBody"
                style={{
                  borderTop: '1px solid var(--line)',
                  maxHeight: '60vh',
                  minHeight: 260,
                  overflow: 'auto',
                  padding: '12px 16px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 10,
                  }}
                >
                  <div className="muted" style={{ fontSize: 11 }}>
                    {t.pendingTlcsFrom}
                  </div>
                  <span className="badge">
                    {pendingTlcRows.length} pending
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                  {Object.entries(groupedPendingTlcs)
                    .sort(([, rowsA], [, rowsB]) => {
                      const expA = rowsA[0]?.expiryVal ?? 0
                      const expB = rowsB[0]?.expiryVal ?? 0
                      return expB - expA
                    })
                    .map(([hash, rows]) => (
                      <div key={hash} style={{ border: '1px solid var(--line)', borderRadius: 6, overflow: 'hidden' }}>
                        <div
                          style={{
                          padding: '8px 12px',
                          background: 'var(--bg-sub)',
                          borderBottom: '1px solid var(--line)',
                          fontSize: 12,
                          fontWeight: 600,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <span className="dim">Payment Hash:</span>
                          <span className="monoSmall" title={hash}>
                            {hash === 'unknown' ? 'Unknown' : shorten(hash, 16, 16)}
                          </span>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="badge">{rows.length} TLCs</span>
                          {hash !== 'unknown' ? (
                            <button
                              className="btn btnGhost"
                              onClick={() => {
                                copyToClipboard(hash)
                              }}
                              style={{ padding: '4px 8px', borderRadius: 12, fontSize: 11 }}
                            >
                              {t.copy}
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <table className="table" style={{ margin: 0 }}>
                        <thead>
                          <tr>
                            <th>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <span>channel</span>
                                <span className="dim" style={{ fontSize: 10 }}>
                                  state
                                </span>
                              </div>
                            </th>
                            <th>tlc_id</th>
                            <th>dir</th>
                            <th>amount</th>
                            <th>expiry</th>
                            <th>{t.tlcStatus}</th>
                            <th>forwarding</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((row, idx) => (
                            <tr key={`${row.channelIdShort}-${row.tlcId}-${idx}`}>
                              <td className="monoSmall">
                                <div style={{ display: 'grid', gap: 2 }}>
                                  <span>{row.channelIdShort}</span>
                                  <span className="dim" style={{ fontSize: 10 }}>
                                    {row.channelStateLabel}
                                  </span>
                                </div>
                              </td>
                              <td className="monoSmall">{row.tlcId}</td>
                              <td>{row.directionLabel}</td>
                              <td className="monoSmall">{row.amountLabel}</td>
                              <td className="monoSmall">
                                {row.expiryLabel}
                                {row.isExpired ? (
                                  <span style={{ color: 'var(--color-danger)', marginLeft: 4, fontSize: 10 }}>
                                    ({t.expired})
                                  </span>
                                ) : null}
                              </td>
                              <td className="monoSmall">{row.statusLabel}</td>
                              <td className="monoSmall">
                                {row.forwardingLabel ?? <span className="dim">—</span>}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </section>

          <section className="card">
            <div className="cardHeader" style={{ flexWrap: 'wrap', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div className="cardTitle">Graph Channels (graph_channels)</div>
                <div className="muted">
                  {details
                    ? t.pageInfo(graphChannelsPages[graphChannelsCurrentPageIndex]?.channels?.length ?? 0, graphChannelsPages.length)
                    : '—'}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="muted" style={{ fontSize: 12 }}>
                  {t.pageLabel(graphChannelsCurrentPageIndex + 1, graphChannelsPages.length)}
                </span>
                <button
                  className="btn btnGhost"
                  onClick={loadGraphChannelsPrevPage}
                  disabled={graphChannelsCurrentPageIndex === 0}
                  style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                >
                  {t.prevPage}
                </button>
                <button
                  className="btn btnGhost"
                  onClick={() => void loadGraphChannelsNextPage()}
                  disabled={
                    graphChannelsLoading ||
                    !selectedNode ||
                    !graphChannelsPages[graphChannelsCurrentPageIndex]?.last_cursor
                  }
                  style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                >
                  {graphChannelsLoading ? t.loading : t.nextPage}
                </button>
              </div>
            </div>
            <div className="cardBody" style={{ padding: 0, maxHeight: 420, overflow: 'auto' }}>
              {details && graphChannelsPages.length > 0 ? (
                <table className="table">
                  <thead>
                    <tr>
                      <th>channel_outpoint</th>
                      <th>node1</th>
                      <th>node2</th>
                      <th>capacity</th>
                      <th>chain_hash</th>
                      <th>created_timestamp</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(graphChannelsPages[graphChannelsCurrentPageIndex]?.channels ?? []).length > 0 ? (
                      (graphChannelsPages[graphChannelsCurrentPageIndex]?.channels ?? []).map((c, idx) => {
                        const outpoint = c.channel_outpoint
                        const outpointStr = typeof outpoint === 'string' ? outpoint : formatJson(outpoint ?? '—')
                        const node1 = getString(c, 'node1')
                        const node2 = getString(c, 'node2')
                        const capacity = formatAmountWithHex(c.capacity)
                        const chainHash = getString(c, 'chain_hash')
                        const createdLabel = hexTimestampToLocalTimeLabel(c.created_timestamp)
                        const rowKey = outpointStr ?? `gc-${graphChannelsCurrentPageIndex}-${idx}`
                        return (
                          <tr key={rowKey}>
                            <td className="monoSmall" title={outpointStr}>
                              {typeof outpointStr === 'string' ? shorten(outpointStr, 18, 10) : outpointStr}
                            </td>
                            <td className="monoSmall" title={node1 ?? ''}>
                              {node1 ? shorten(node1, 12, 8) : '—'}
                            </td>
                            <td className="monoSmall" title={node2 ?? ''}>
                              {node2 ? shorten(node2, 12, 8) : '—'}
                            </td>
                            <td className="monoSmall">{capacity}</td>
                            <td className="monoSmall">
                              {chainHash ? shorten(chainHash, 12, 8) : '—'}
                            </td>
                            <td className="monoSmall">{createdLabel}</td>
                          </tr>
                        )
                      })
                    ) : (
                      <tr>
                        <td colSpan={6} className="muted" style={{ padding: 14 }}>
                          {t.noData}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              ) : (
                <div className="muted" style={{ padding: 14 }}>
                  {details ? t.noGraphChannels : t.selectNodeGraphChannels}
                </div>
              )}
            </div>
          </section>

          <section className="card">
            <div className="cardHeader" style={{ flexWrap: 'wrap', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div className="cardTitle">{t.paymentsTitle}</div>
                <div className="muted">
                  {paymentsPages.length > 0
                    ? t.pageInfo(paymentsPages[paymentsCurrentPageIndex]?.payments?.length ?? 0, paymentsPages.length)
                    : '—'}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <select
                  className="input"
                  value={paymentsStatusFilter}
                  onChange={(e) => setPaymentsStatusFilter(e.target.value)}
                  style={{ padding: '4px 8px', fontSize: 11 }}
                >
                  <option value="ALL">{t.paymentsFilterAll}</option>
                  <option value="Created">Created</option>
                  <option value="Inflight">Inflight</option>
                  <option value="Success">Success</option>
                  <option value="Failed">Failed</option>
                </select>
                <button
                  className="btn btnGhost"
                  onClick={() => void loadPayments(true)}
                  disabled={paymentsLoading || !selectedNode}
                  style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                >
                  {paymentsLoading ? t.paymentsLoading : t.refreshNode}
                </button>
                <span className="muted" style={{ fontSize: 12 }}>
                  {t.pageLabel(paymentsCurrentPageIndex + 1, paymentsPages.length || 1)}
                </span>
                <button
                  className="btn btnGhost"
                  onClick={loadPaymentsPrevPage}
                  disabled={paymentsCurrentPageIndex === 0}
                  style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                >
                  {t.prevPage}
                </button>
                <button
                  className="btn btnGhost"
                  onClick={() => void loadPaymentsNextPage()}
                  disabled={
                    paymentsLoading ||
                    !selectedNode ||
                    (paymentsCurrentPageIndex >= paymentsPages.length - 1 && !paymentsPages[paymentsCurrentPageIndex]?.last_cursor)
                  }
                  style={{ padding: '6px 12px', borderRadius: 10, minWidth: 64 }}
                >
                  {paymentsLoading ? t.paymentsLoading : t.nextPage}
                </button>
              </div>
            </div>
            <div className="cardBody" style={{ padding: 0, maxHeight: 480, overflow: 'auto' }}>
              {selectedNode && paymentsPages.length > 0 ? (
                <table className="table">
                  <thead>
                    <tr>
                      <th>payment_hash</th>
                      <th>status</th>
                      <th>fee</th>
                      <th>created_at</th>
                      <th>last_updated_at</th>
                      <th>error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(paymentsPages[paymentsCurrentPageIndex]?.payments ?? []).length > 0 ? (
                      (paymentsPages[paymentsCurrentPageIndex]?.payments ?? []).map((p, idx) => {
                        const paymentHash = getString(p, 'payment_hash')
                        const status = typeof p.status === 'string' ? p.status : formatJson(p.status ?? '—')
                        const fee = formatAmountWithHex(p.fee)
                        const createdLabel = hexMillisToLocalTimeLabel(p.created_at)
                        const updatedLabel = hexMillisToLocalTimeLabel(p.last_updated_at)
                        const failedError = getString(p, 'failed_error')
                        const statusClass =
                          status === 'Success' ? 'pillOk'
                            : status === 'Failed' ? 'pillBad'
                              : ''
                        return (
                          <tr key={paymentHash ?? `pay-${idx}`}>
                            <td className="monoSmall" title={paymentHash ?? ''}>
                              {paymentHash ? shorten(paymentHash, 18, 10) : '—'}
                            </td>
                            <td>
                              <span className={`pill ${statusClass}`}>{status}</span>
                            </td>
                            <td className="monoSmall">{fee}</td>
                            <td className="monoSmall">{createdLabel}</td>
                            <td className="monoSmall">{updatedLabel}</td>
                            <td className="monoSmall" style={{ maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {failedError ?? '—'}
                            </td>
                          </tr>
                        )
                      })
                    ) : (
                      <tr>
                        <td colSpan={6} className="muted" style={{ padding: 14 }}>
                          {t.paymentsEmpty}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              ) : (
                <div className="muted" style={{ padding: 14 }}>
                  {selectedNode ? t.paymentsEmpty : t.selectNodePayments}
                </div>
              )}
            </div>
          </section>

          <InvoicesCard key={selectedNode?.id ?? 'none'} selectedNode={selectedNode ?? null} />
          </div>
        ) : null}

        {viewMode === 'paymentSearch' ? (
          <div className="layout">
            <section className="card">
              <div className="cardHeader">
                <div className="cardTitle">{t.paymentHashView}</div>
                <div className="muted">
                  {paymentSearchState.status === 'searching'
                    ? t.scanning(paymentSearchProgress.completed, paymentSearchProgress.total)
                    : paymentSearchState.status === 'done'
                    ? t.foundMatches(paymentSearchResults.length)
                    : t.paymentHashHint}
                </div>
              </div>
              <div className="cardBody">
                <div className="field" style={{ marginBottom: 12 }}>
                  <div className="label">Payment Hash</div>
                  <input
                    className="input"
                    value={paymentHashQuery}
                    onChange={(e) => setPaymentHashQuery(e.target.value)}
                    placeholder={t.paymentHashPlaceholder}
                  />
                  <div className="smallNote">
                    {t.paymentHashNote}
                  </div>
                </div>
                <div className="modalActions" style={{ padding: 0, marginBottom: 12 }}>
                  <div className="spacer" />
                  <button
                    className="btn"
                    onClick={() => void runPaymentSearch()}
                    disabled={
                      paymentSearchState.status === 'searching' ||
                      !paymentHashQuery.trim() ||
                      !nodes.length
                    }
                  >
                    {t.scanPendingTlcs}
                  </button>
                </div>
                {paymentSearchState.status === 'searching' ||
                paymentSearchProgress.completed > 0 ? (
                  <div style={{ marginBottom: 12 }}>
                    <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                      {t.scanProgress}{paymentSearchProgress.completed}/{paymentSearchProgress.total} (
                      {progressPercent}%)
                    </div>
                    <div
                      style={{
                        width: '100%',
                        height: 8,
                        borderRadius: 999,
                        background: 'rgba(255,255,255,0.06)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${progressPercent}%`,
                          height: '100%',
                          background:
                            'linear-gradient(90deg, rgba(124,255,214,0.9), rgba(138,125,255,0.9))',
                          transition: 'width 160ms ease',
                        }}
                      />
                    </div>
                  </div>
                ) : null}
                {paymentSearchState.status === 'error' ? (
                  <div className="dangerRow" style={{ marginBottom: 12 }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 12 }}>{t.scanFailed}</div>
                      <div className="smallNote">{paymentSearchState.error}</div>
                    </div>
                  </div>
                ) : null}
                {paymentSearchResults.length ? (
                  <div style={{ maxHeight: 480, overflow: 'auto' }}>
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Node</th>
                          <th>channel</th>
                          <th>tlc_id</th>
                          <th>dir</th>
                          <th>amount</th>
                          <th>expiry</th>
                          <th>{t.tlcStatus}</th>
                          <th>forwarding</th>
                          <th>RPC</th>
                        </tr>
                      </thead>
                      <tbody>
                        {paymentSearchResults.map((row, idx) => (
                          <tr key={`${row.nodeId}-${row.tlcId}-${idx}`}>
                            <td>
                              <div style={{ display: 'grid', gap: 4 }}>
                                <span style={{ fontWeight: 600 }}>{row.nodeName}</span>
                                <span className="monoSmall">{shorten(row.nodeId, 8, 6)}</span>
                              </div>
                            </td>
                            <td className="monoSmall">
                              <div style={{ display: 'grid', gap: 2 }}>
                                <span>{row.channelIdShort}</span>
                                <span className="dim" style={{ fontSize: 10 }}>
                                  {row.channelStateLabel}
                                </span>
                              </div>
                            </td>
                            <td className="monoSmall">{row.tlcId}</td>
                            <td>{row.directionLabel}</td>
                            <td className="monoSmall">{row.amountLabel}</td>
                            <td className="monoSmall">
                              {row.expiryLabel}
                              {row.isExpired ? (
                                <span style={{ color: 'var(--color-danger)', marginLeft: 4, fontSize: 10 }}>
                                  ({t.expired})
                                </span>
                              ) : null}
                            </td>
                            <td className="monoSmall">{row.statusLabel}</td>
                            <td className="monoSmall">
                              {row.forwardingLabel ?? <span className="dim">—</span>}
                            </td>
                            <td className="monoSmall">{shorten(row.rpcUrl, 18, 10)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : paymentSearchState.status === 'done' ? (
                  <div className="muted" style={{ marginTop: 12 }}>
                    {t.noPaymentHashMatch}
                  </div>
                ) : null}
              </div>
            </section>
          </div>
        ) : null}

        {viewMode === 'channelOutpointSearch' ? (
          <div className="layout">
            <section className="card">
              <div className="cardHeader">
                <div className="cardTitle">{t.channelOutpointView}</div>
                <div className="muted">
                  {channelOutpointSearchState.status === 'searching'
                    ? t.scanning(channelOutpointSearchProgress.completed, channelOutpointSearchProgress.total)
                    : channelOutpointSearchState.status === 'done'
                    ? t.foundMatches(channelOutpointSearchResults.length)
                    : t.channelOutpointHint}
                </div>
              </div>
              <div className="cardBody">
                <div className="field" style={{ marginBottom: 12 }}>
                  <div className="label">Channel Outpoint</div>
                  <input
                    className="input"
                    value={channelOutpointQuery}
                    onChange={(e) => setChannelOutpointQuery(e.target.value)}
                    placeholder={t.channelOutpointPlaceholder}
                  />
                  <div className="smallNote">
                    {t.channelOutpointNote}
                  </div>
                </div>
                <div className="modalActions" style={{ padding: 0, marginBottom: 12 }}>
                  <div className="spacer" />
                  <button
                    className="btn"
                    onClick={() => void runChannelOutpointSearch()}
                    disabled={
                      channelOutpointSearchState.status === 'searching' ||
                      !channelOutpointQuery.trim() ||
                      !nodes.length
                    }
                  >
                    {t.scanChannels}
                  </button>
                </div>
                {channelOutpointSearchState.status === 'searching' ||
                channelOutpointSearchProgress.completed > 0 ? (
                  <div style={{ marginBottom: 12 }}>
                    <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                      {t.scanProgress}{channelOutpointSearchProgress.completed}/{channelOutpointSearchProgress.total} (
                      {channelOutpointSearchProgress.total > 0
                        ? Math.round((channelOutpointSearchProgress.completed / channelOutpointSearchProgress.total) * 100)
                        : 0}%)
                    </div>
                    <div
                      style={{
                        width: '100%',
                        height: 8,
                        borderRadius: 999,
                        background: 'rgba(255,255,255,0.06)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${channelOutpointSearchProgress.total > 0
                            ? Math.round((channelOutpointSearchProgress.completed / channelOutpointSearchProgress.total) * 100)
                            : 0}%`,
                          height: '100%',
                          background:
                            'linear-gradient(90deg, rgba(124,255,214,0.9), rgba(138,125,255,0.9))',
                          transition: 'width 160ms ease',
                        }}
                      />
                    </div>
                  </div>
                ) : null}
                {channelOutpointSearchState.status === 'error' ? (
                  <div className="dangerRow" style={{ marginBottom: 12 }}>
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 12 }}>{t.scanFailed}</div>
                      <div className="smallNote">{channelOutpointSearchState.error}</div>
                    </div>
                  </div>
                ) : null}
                {channelOutpointSearchResults.length ? (
                  <div style={{ maxHeight: 480, overflow: 'auto' }}>
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Node</th>
                          <th>Channel ID</th>
                          <th>Channel Outpoint</th>
                          <th>State</th>
                          <th>Pubkey</th>
                          <th>Public</th>
                          <th>Local Balance</th>
                          <th>Remote Balance</th>
                          <th>Enabled</th>
                          <th>Created</th>
                          <th>RPC</th>
                        </tr>
                      </thead>
                      <tbody>
                        {channelOutpointSearchResults.map((row, idx) => (
                          <tr key={`${row.nodeId}-${row.channelId}-${idx}`}>
                            <td>
                              <div style={{ display: 'grid', gap: 4 }}>
                                <span style={{ fontWeight: 600 }}>{row.nodeName}</span>
                                <span className="monoSmall">{shorten(row.nodeId, 8, 6)}</span>
                              </div>
                            </td>
                            <td className="monoSmall">{row.channelIdShort}</td>
                            <td className="monoSmall" title={row.channelOutpoint}>
                              {shorten(row.channelOutpoint, 20, 16)}
                            </td>
                            <td className="monoSmall">{row.channelStateLabel}</td>
                            <td className="monoSmall">{shorten(row.pubkey, 14, 10)}</td>
                            <td>{row.isPublic ? 'yes' : 'no'}</td>
                            <td className="monoSmall">{row.localBalance}</td>
                            <td className="monoSmall">{row.remoteBalance}</td>
                            <td>{row.enabled ? 'yes' : 'no'}</td>
                            <td className="monoSmall">{row.createdAt}</td>
                            <td className="monoSmall">{shorten(row.rpcUrl, 18, 10)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : channelOutpointSearchState.status === 'done' ? (
                  <div className="muted" style={{ marginTop: 12 }}>
                    {t.noChannelOutpointMatch}
                  </div>
                ) : null}
              </div>
            </section>
          </div>
        ) : null}

        {viewMode === 'rpcDebug' ? (
          <div className="layout">
            <section className="card">
              <div className="cardHeader">
                <div className="cardTitle">{t.rpcDebug}</div>
                <div className="muted">
                  {selectedNode ? selectedNode.name : t.selectNodeLeft}
                </div>
              </div>
              <div className="cardBody">
                {!selectedNode ? (
                  <div className="muted">{t.selectNodeFirst}</div>
                ) : (
                  <>
                    {/* 快捷调用：一键填充 Method + Params 模板，便于 send_payment/new_invoice/parse_invoice 等常用 RPC */}
                    <div className="field">
                      <div className="label">{t.quickCall}</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
                        {RPC_QUICK_PRESETS.map((p) => (
                          <button
                            key={p.label}
                            type="button"
                            className="btn btnGhost"
                            style={{ fontSize: 12, padding: '6px 10px' }}
                            onClick={() => {
                              setRpcMethod(p.method)
                              setRpcParams(p.params)
                            }}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="field" style={{ marginTop: 10 }}>
                      <div className="label">Method</div>
                      <input
                        className="input"
                        value={rpcMethod}
                        onChange={(e) => setRpcMethod(e.target.value)}
                        placeholder={t.methodPlaceholder}
                      />
                    </div>
                    <div className="field" style={{ marginTop: 10 }}>
                      <div className="label">Params (JSON)</div>
                      <textarea
                        className="input"
                        style={{
                          minHeight: 120,
                          fontFamily: 'var(--font-mono, monospace)',
                          fontSize: 12,
                        }}
                        value={rpcParams}
                        onChange={(e) => setRpcParams(e.target.value)}
                        placeholder={t.paramsPlaceholder}
                      />
                    </div>
                    <div className="modalActions" style={{ padding: 0, marginTop: 12 }}>
                      <div className="spacer" />
                      <button
                        className="btn"
                        onClick={() => void runRpcCall()}
                        disabled={rpcState === 'pending'}
                      >
                        {t.call}
                      </button>
                    </div>
                    {rpcState === 'pending' ? (
                      <div className="muted" style={{ marginTop: 8 }}>
                        {t.calling}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            </section>
            {/* RPC 响应区域：maxHeight + overflow 限制在卡片内滚动，pre 使用 wordBreak/overflowWrap 防止长行横向溢出 */}
            <section className="card">
              <div className="cardHeader">
                <div className="cardTitle">{t.rpcResponse}</div>
              </div>
              <div
                className="cardBody"
                style={{
                  padding: rpcState !== 'idle' ? 0 : undefined,
                  maxHeight: rpcState !== 'idle' ? 480 : undefined,
                  overflow: rpcState !== 'idle' ? 'auto' : undefined,
                  minHeight: 0,
                }}
              >
                {rpcState === 'idle' ? (
                  <div className="muted">{t.notCalled}</div>
                ) : (
                  <pre
                    style={{
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      overflowWrap: 'break-word',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 12,
                      margin: 0,
                      padding: '12px 14px 14px',
                      maxWidth: '100%',
                      boxSizing: 'border-box',
                    }}
                  >
                    {rpcResponse}
                  </pre>
                )}
              </div>
            </section>
          </div>
        ) : null}

        {viewMode === 'commitmentTrace' ? (
          <CommitmentTraceView
            network={ctNetwork}
            onNetworkChange={(network) => {
              ctTraceRequestRef.current += 1
              ctRelatedRequestRef.current += 1
              setCtNetwork(network)
              resetCtTrace()
              setCtTraceState('idle')
              setCtRelatedChannels([])
              setCtTraceAddressMatches([])
              setCtRelatedState('idle')
              setCtRelatedFailedNodes(0)
            }}
            customRpcUrl={ctCustomRpcUrl}
            onCustomRpcUrlChange={setCtCustomRpcUrl}
            customCodeHash={ctCustomCodeHash}
            onCustomCodeHashChange={setCtCustomCodeHash}
            txHash={ctTxHash}
            onTxHashChange={(value) => {
              ctTraceRequestRef.current += 1
              ctRelatedRequestRef.current += 1
              setCtTxHash(value)
              resetCtTrace()
              setCtTraceState('idle')
              setCtRelatedChannels([])
              setCtTraceAddressMatches([])
              setCtRelatedState('idle')
              setCtRelatedFailedNodes(0)
            }}
            relatedState={ctRelatedState}
            relatedChannels={ctRelatedChannels}
            traceAddressMatches={ctTraceAddressMatches}
            relatedFailedNodes={ctRelatedFailedNodes}
            monitoredNodeCount={nodes.length}
            onFindRelated={() => void findRelatedChannels(ctTxHash, ctNetwork, ctTraceItems)}
            traceState={ctTraceState}
            traceError={ctTraceError}
            traceItems={ctTraceItems}
            traceStepCount={ctTraceStepCount}
            manualVersion={ctManualVersion}
            onManualVersionChange={(value) => {
              setCtManualVersion(value)
              resetCtParsed()
            }}
            manualLockArgs={ctManualLockArgs}
            onManualLockArgsChange={(value) => {
              setCtManualLockArgs(value)
              resetCtParsed()
            }}
            manualWitness={ctManualWitness}
            onManualWitnessChange={(value) => {
              setCtManualWitness(value)
              resetCtParsed()
            }}
            parsedLockArgs={ctParsedLockArgs}
            parsedWitness={ctParsedWitness}
            parseError={ctParseError}
            expandedWitness={ctExpandedWitness}
            onToggleWitness={(idx) => {
              setCtExpandedWitness((prev) => {
                const next = new Set(prev)
                if (next.has(idx)) next.delete(idx)
                else next.add(idx)
                return next
              })
            }}
            onFetchTrace={async () => {
              const hash = ctTxHash.trim()
              if (!hash) return
              const cfg = resolveNetworkConfig(ctNetwork, ctCustomRpcUrl.trim(), ctCustomCodeHash.trim())
              if (!cfg.rpcUrl) return
              const traceRequest = ++ctTraceRequestRef.current
              setCtTraceState('pending')
              setCtTraceError('')
              resetCtTrace()
              setCtTraceStepCount(0)
              try {
                const trace = await getLnTxTrace(cfg.rpcUrl, cfg.commitmentCodeHash, hash, (n) => {
                  if (traceRequest === ctTraceRequestRef.current) setCtTraceStepCount(n)
                })
                if (traceRequest !== ctTraceRequestRef.current) return
                setCtTraceItems(trace)
                const first = trace.find(({ msg }) => msg.commitment_input)?.msg
                if (first?.commitment_input) {
                  setCtManualLockArgs(first.commitment_input.lockArgs)
                  setCtManualWitness(first.commitment_input.witness)
                  setCtManualVersion(first.commitment_input.version)
                  setCtParsedLockArgs(first.parsed_lock_args)
                  if (first.parsed_witness?.error) setCtParseError(first.parsed_witness.error)
                  else setCtParsedWitness(first.parsed_witness)
                }
                setCtTraceState('done')
                void findRelatedChannels(hash, ctNetwork, trace)
              } catch (e) {
                if (traceRequest !== ctTraceRequestRef.current) return
                setCtTraceError(e instanceof Error ? e.message : String(e))
                setCtTraceState('error')
                void findRelatedChannels(hash, ctNetwork)
              }
            }}
            onManualParse={() => {
              resetCtParsed()
              const la = ctManualLockArgs.trim()
              const w = ctManualWitness.trim()
              if (!la || !w) {
                setCtParseError(t.provideLockAndWitness)
                return
              }
              try {
                const parsed = parseCommitmentInput({ version: ctManualVersion, lockArgs: la, witness: w })
                setCtParsedLockArgs(parsed.lockArgs)
                setCtParsedWitness(parsed.witness)
              } catch (e) {
                setCtParseError(e instanceof Error ? e.message : String(e))
              }
            }}
          />
        ) : null}

        {viewMode === 'nodeControl' ? (
          <div className="layout">
            <section className="card" style={{ overflow: 'visible' }}>
              <div className="cardHeader" style={{ borderBottom: 'none', padding: '16px 18px 8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={{ fontSize: 20 }}>⚡</span>
                  <div className="cardTitle" style={{ fontSize: 14 }}>Node Control Panel</div>
                </div>
                <div className="muted">
                  {selectedNode ? selectedNode.name : t.selectNodeControl}
                </div>
              </div>
              <div className="cardBody" style={{ padding: '8px 18px 18px' }}>
                {!selectedNode ? (
                  <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--muted)' }}>
                    <div style={{ fontSize: 40, marginBottom: 12 }}>🔌</div>
                    <div>{t.selectNodeControlHint}</div>
                  </div>
                ) : (
                  <>
                    <div style={{ marginBottom: 12, padding: '8px 0', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{t.nodeInfoLabel}</div>
                      {ncNodeInfoState === 'loading' ? (
                        <div className="muted" style={{ fontSize: 11 }}>{t.nodeInfoLoading}</div>
                      ) : ncNodeInfoState === 'error' ? (
                        <div style={{ fontSize: 11, color: 'var(--bad)' }}>{t.nodeInfoError}: {ncNodeInfoError}</div>
                      ) : ncNodeInfoState === 'ready' && ncNodeInfo ? (
                        <div className="kvGrid" style={{ fontSize: 11 }}>
                          <div className="k">node_name</div>
                          <div className="v">{getString(ncNodeInfo, 'node_name') ?? '—'}</div>
                          <div className="k">pubkey</div>
                          <div className="v" style={{ wordBreak: 'break-all' }}>
                            {(() => {
                              const nid = getString(ncNodeInfo, 'pubkey')
                              if (!nid) return '—'
                              return (
                                <span
                                  className="monoSmall ctHashCopy"
                                  title={nid}
                                  onClick={() => copyToClipboard(nid)}
                                >
                                  {nid}
                                </span>
                              )
                            })()}
                          </div>
                          <div className="k">version</div>
                          <div className="v">{getString(ncNodeInfo, 'version') ?? '—'}</div>
                          <div className="k">chain_hash</div>
                          <div className="v monoSmall">{(() => { const ch = getString(ncNodeInfo, 'chain_hash'); return ch ? shorten(ch, 18, 12) : '—' })()}</div>
                          <div className="k">peers</div>
                          <div className="v">{hexToNumberMaybe(ncNodeInfo['peers_count']) ?? '—'}</div>
                          <div className="k">channels</div>
                          <div className="v">{hexToNumberMaybe(ncNodeInfo['channel_count']) ?? '—'}</div>
                          <div className="k">addresses</div>
                          <div className="v">
                            {(() => {
                              const addrs = getArray(ncNodeInfo, 'addresses')
                              if (!addrs || addrs.length === 0) return '—'
                              return (
                                <div style={{ display: 'grid', gap: 4 }}>
                                  {addrs.map((a, i) => {
                                    const addrStr = typeof a === 'string' ? a : JSON.stringify(a)
                                    return (
                                      <span
                                        key={i}
                                        className="monoSmall ctHashCopy"
                                        style={{ wordBreak: 'break-all' }}
                                        title={addrStr}
                                        onClick={() => copyToClipboard(addrStr)}
                                      >
                                        {addrStr}
                                      </span>
                                    )
                                  })}
                                </div>
                              )
                            })()}
                          </div>
                        </div>
                      ) : null}
                    </div>
                    <div className="ncTabs">
                      {([
                        ['connect_peer', '🔗', 'Connect Peer'],
                        ['open_channel', '📡', 'Open Channel'],
                        ['new_invoice', '🧾', 'New Invoice'],
                        ['send_payment', '💸', 'Send Payment'],
                        ['get_payment', '🔍', 'Get Payment'],
                        ['get_invoice', '📋', 'Get Invoice'],
                        ['list_invoices', '📑', 'List Invoices'],
                        ['shutdown_channel', '🚪', 'Shutdown Channel'],
                      ] as const).map(([op, icon, label]) => (
                        <button
                          key={op}
                          className={`ncTab ${ncActiveOp === op ? 'ncTabActive' : ''}`}
                          onClick={() => { setNcActiveOp(op); setNcState('idle'); setNcResult('') }}
                        >
                          <span className="ncTabIcon">{icon}</span>
                          <span className="ncTabLabel">{label}</span>
                        </button>
                      ))}
                    </div>

                    <div className="ncFormArea">
                      {ncActiveOp === 'connect_peer' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>🔗</span> Connect to Peer
                          </div>
                          <div className="ncFormDesc">{t.connectPeerDesc}</div>
                          <div className="field">
                            <div className="label">Peer Address (MultiAddr)</div>
                            <input
                              className="input"
                              value={ncConnectAddr}
                              onChange={(e) => setNcConnectAddr(e.target.value)}
                              placeholder="/ip4/127.0.0.1/tcp/8228/p2p/..."
                            />
                          </div>
                          <label className="ncCheckLabel">
                            <input type="checkbox" checked={ncConnectSave} onChange={(e) => setNcConnectSave(e.target.checked)} />
                            <span>{t.saveToPeerStore}</span>
                          </label>
                        </div>
                      )}

                      {ncActiveOp === 'open_channel' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>📡</span> Open Channel
                          </div>
                          <div className="ncFormDesc">{t.openChannelDesc}</div>
                          <div className="field">
                            <div className="label">Pubkey</div>
                            <input
                              className="input"
                              value={ncOpenPubkey}
                              onChange={(e) => setNcOpenPubkey(e.target.value)}
                              placeholder="02abc..."
                            />
                          </div>
                          <div className="field">
                            <div className="label">Funding Amount (hex)</div>
                            <input
                              className="input"
                              value={ncOpenAmount}
                              onChange={(e) => setNcOpenAmount(e.target.value)}
                              placeholder="0x2540be400"
                            />
                            <div className="ncHint">
                              {(() => { const n = hexToNumberMaybe(ncOpenAmount); return n != null ? `= ${n} shannons (${(n / 1e8).toFixed(4)} CKB)` : '' })()}
                            </div>
                          </div>
                          <label className="ncCheckLabel">
                            <input type="checkbox" checked={ncOpenPublic} onChange={(e) => setNcOpenPublic(e.target.checked)} />
                            <span>{t.publicChannelLabel}</span>
                          </label>
                        </div>
                      )}

                      {ncActiveOp === 'new_invoice' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>🧾</span> New Invoice
                          </div>
                          <div className="ncFormDesc">{t.newInvoiceDesc}</div>
                          <div className="field">
                            <div className="label">Amount (hex)</div>
                            <input
                              className="input"
                              value={ncInvoiceAmount}
                              onChange={(e) => setNcInvoiceAmount(e.target.value)}
                              placeholder="0x5f5e100"
                            />
                            <div className="ncHint">
                              {(() => { const n = hexToNumberMaybe(ncInvoiceAmount); return n != null ? `= ${n} shannons (${(n / 1e8).toFixed(4)} CKB)` : '' })()}
                            </div>
                          </div>
                          <div className="ncFormRow">
                            <div className="field" style={{ flex: 1 }}>
                              <div className="label">Currency</div>
                              <input
                                className="input"
                                value={ncInvoiceCurrency}
                                onChange={(e) => setNcInvoiceCurrency(e.target.value)}
                                placeholder="Fibt"
                              />
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <div className="label">Hash Algorithm</div>
                              <input
                                className="input"
                                value={ncInvoiceHashAlgo}
                                onChange={(e) => setNcInvoiceHashAlgo(e.target.value)}
                                placeholder="sha256"
                              />
                            </div>
                          </div>
                          <div className="field">
                            <div className="label">Description (optional)</div>
                            <input
                              className="input"
                              value={ncInvoiceDesc}
                              onChange={(e) => setNcInvoiceDesc(e.target.value)}
                              placeholder="Coffee payment ☕"
                            />
                          </div>
                        </div>
                      )}

                      {ncActiveOp === 'send_payment' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>💸</span> Send Payment
                          </div>
                          <div className="ncFormDesc">{t.sendPaymentDesc}</div>
                          <div className="ncToggleRow">
                            <button
                              className={`ncToggleBtn ${!ncPayKeysend ? 'ncToggleBtnActive' : ''}`}
                              onClick={() => setNcPayKeysend(false)}
                            >
                              📄 Invoice
                            </button>
                            <button
                              className={`ncToggleBtn ${ncPayKeysend ? 'ncToggleBtnActive' : ''}`}
                              onClick={() => setNcPayKeysend(true)}
                            >
                              🔑 Keysend
                            </button>
                          </div>
                          {!ncPayKeysend ? (
                            <div className="field">
                              <div className="label">Invoice</div>
                              <textarea
                                className="input"
                                style={{ minHeight: 80, fontSize: 12 }}
                                value={ncPayInvoice}
                                onChange={(e) => setNcPayInvoice(e.target.value)}
                                placeholder="fibt1..."
                              />
                            </div>
                          ) : (
                            <>
                              <div className="field">
                                <div className="label">Target Pubkey</div>
                                <input
                                  className="input"
                                  value={ncPayTarget}
                                  onChange={(e) => setNcPayTarget(e.target.value)}
                                  placeholder="Target node public key"
                                />
                              </div>
                              <div className="field">
                                <div className="label">Amount (hex)</div>
                                <input
                                  className="input"
                                  value={ncPayAmount}
                                  onChange={(e) => setNcPayAmount(e.target.value)}
                                  placeholder="0x5f5e100"
                                />
                                <div className="ncHint">
                                  {(() => { const n = hexToNumberMaybe(ncPayAmount); return n != null ? `= ${n} shannons (${(n / 1e8).toFixed(4)} CKB)` : '' })()}
                                </div>
                              </div>
                            </>
                          )}
                        </div>
                      )}

                      {ncActiveOp === 'get_payment' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>🔍</span> Get Payment
                          </div>
                          <div className="ncFormDesc">{t.getPaymentDesc}</div>
                          <div className="field">
                            <div className="label">Payment Hash</div>
                            <input
                              className="input"
                              value={ncGetPaymentHash}
                              onChange={(e) => setNcGetPaymentHash(e.target.value)}
                              placeholder="0x..."
                            />
                          </div>
                        </div>
                      )}

                      {ncActiveOp === 'get_invoice' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>📋</span> Get Invoice
                          </div>
                          <div className="ncFormDesc">{t.getInvoiceDesc}</div>
                          <div className="field">
                            <div className="label">Payment Hash</div>
                            <input
                              className="input"
                              value={ncGetInvoiceHash}
                              onChange={(e) => setNcGetInvoiceHash(e.target.value)}
                              placeholder="0x..."
                            />
                          </div>
                          <div className="field">
                            <div className="label">{t.ncInvoiceTenantId}</div>
                            <input
                              className="input"
                              value={ncGetInvoiceTenant}
                              onChange={(e) => setNcGetInvoiceTenant(e.target.value)}
                              placeholder={t.invoicesTenantPlaceholder}
                            />
                          </div>
                        </div>
                      )}

                      {ncActiveOp === 'list_invoices' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>📑</span> List Invoices
                          </div>
                          <div className="ncFormDesc">{t.listInvoicesDesc}</div>
                          <div className="field">
                            <div className="label">Statuses</div>
                            <div className="invChipRow">
                              <button
                                type="button"
                                className={`invChip ${ncListInvStatuses.length === 0 ? 'invChipActive' : ''}`}
                                onClick={() => setNcListInvStatuses([])}
                              >
                                {t.invoicesFilterAll}
                              </button>
                              <button
                                type="button"
                                className={`invChip ${
                                  ncListInvStatuses.length === PENDING_INVOICE_STATUSES.length &&
                                  PENDING_INVOICE_STATUSES.every((s) => ncListInvStatuses.includes(s))
                                    ? 'invChipActive'
                                    : ''
                                }`}
                                onClick={() => {
                                  setNcListInvStatuses([...PENDING_INVOICE_STATUSES])
                                  if (!ncListInvLimit.trim() || ncListInvLimit.trim() === '0xf') {
                                    setNcListInvLimit('0x32')
                                  }
                                }}
                              >
                                {t.ncPendingPreset}
                              </button>
                              <span className="invChipDivider" />
                              {INVOICE_STATUSES.map((status) => {
                                const active = ncListInvStatuses.includes(status)
                                return (
                                  <button
                                    key={status}
                                    type="button"
                                    className={`invChip ${active ? 'invChipActive' : ''}`}
                                    onClick={() => {
                                      setNcListInvStatuses((prev) => {
                                        const next = prev.includes(status)
                                          ? prev.filter((s) => s !== status)
                                          : INVOICE_STATUSES.filter((s) => s === status || prev.includes(s))
                                        return next.length === INVOICE_STATUSES.length ? [] : next
                                      })
                                    }}
                                  >
                                    {status}
                                  </button>
                                )
                              })}
                            </div>
                            <div className="smallNote">{t.ncListInvoicesStatusesHint}</div>
                          </div>
                          <div className="ncFormRow">
                            <div className="field" style={{ flex: 1 }}>
                              <div className="label">Limit (hex or decimal)</div>
                              <input
                                className="input"
                                value={ncListInvLimit}
                                onChange={(e) => setNcListInvLimit(e.target.value)}
                                placeholder="0xf"
                              />
                              <div className="smallNote">{t.ncListInvoicesLimitHint}</div>
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <div className="label">Tenant ID (optional)</div>
                              <input
                                className="input"
                                value={ncListInvTenant}
                                onChange={(e) => setNcListInvTenant(e.target.value)}
                                placeholder={t.invoicesTenantPlaceholder}
                              />
                              <div className="smallNote">{t.ncListInvoicesTenantHint}</div>
                            </div>
                          </div>
                          <div className="field">
                            <div className="label">After (Payment Hash Cursor)</div>
                            <div style={{ display: 'flex', gap: 8 }}>
                              <input
                                className="input"
                                value={ncListInvAfter}
                                onChange={(e) => setNcListInvAfter(e.target.value)}
                                placeholder="0x..."
                              />
                              {ncListInvAfter ? (
                                <button
                                  type="button"
                                  className="btn btnGhost"
                                  style={{ padding: '6px 10px', fontSize: 11, flexShrink: 0 }}
                                  onClick={() => setNcListInvAfter('')}
                                >
                                  {t.ncClear}
                                </button>
                              ) : null}
                            </div>
                            <div className="smallNote">{t.ncListInvoicesAfterHint}</div>
                          </div>
                          <div className="ncFormRow">
                            <div className="field" style={{ flex: 1 }}>
                              <div className="label">created_at_start (optional)</div>
                              <input
                                className="input"
                                value={ncListInvStart}
                                onChange={(e) => setNcListInvStart(e.target.value)}
                                placeholder="0x... / ms / ISO"
                              />
                            </div>
                            <div className="field" style={{ flex: 1 }}>
                              <div className="label">created_at_end (optional)</div>
                              <input
                                className="input"
                                value={ncListInvEnd}
                                onChange={(e) => setNcListInvEnd(e.target.value)}
                                placeholder="0x... / ms / ISO"
                              />
                            </div>
                          </div>
                          <div className="smallNote">{t.ncListInvoicesTimeHint}</div>
                        </div>
                      )}

                      {ncActiveOp === 'shutdown_channel' && (
                        <div className="ncForm">
                          <div className="ncFormTitle">
                            <span style={{ fontSize: 18 }}>🚪</span> Shutdown Channel
                          </div>
                          <div className="ncFormDesc">{t.shutdownChannelDesc}</div>
                          <div className="field">
                            <div className="label">Channel ID</div>
                            <input
                              className="input"
                              value={ncShutdownChannelId}
                              onChange={(e) => setNcShutdownChannelId(e.target.value)}
                              placeholder="0x..."
                            />
                          </div>
                          <label className="ncCheckLabel">
                            <input type="checkbox" checked={ncShutdownForce} onChange={(e) => setNcShutdownForce(e.target.checked)} />
                            <span>{t.forceCloseLabel}</span>
                          </label>
                          {ncShutdownForce && (
                            <div className="ncWarn">{t.forceCloseWarn}</div>
                          )}
                        </div>
                      )}

                      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 16 }}>
                        <button
                          className="btn ncExecBtn"
                          onClick={() => void runNodeControl()}
                          disabled={ncState === 'pending'}
                        >
                          {ncState === 'pending' ? (
                            <span className="ncSpinner" />
                          ) : (
                            <span style={{ fontSize: 16 }}>▶</span>
                          )}
                          {ncState === 'pending' ? t.executing : t.execute}
                        </button>
                        {ncState === 'success' && (
                          <span className="ncStatusBadge ncStatusOk">{t.success}</span>
                        )}
                        {ncState === 'error' && (
                          <span className="ncStatusBadge ncStatusBad">{t.failed}</span>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </section>

            {ncState !== 'idle' && (
              <section className="card">
                <div className="cardHeader">
                  <div className="cardTitle">
                    {ncState === 'success' ? t.execResult : ncState === 'error' ? t.execError : t.response}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {ncState !== 'pending' && ncResult && (
                      <button
                        className="btn btnGhost"
                        style={{ fontSize: 11, padding: '4px 10px' }}
                        onClick={() => { void navigator.clipboard.writeText(ncResult) }}
                      >
                        {t.copyBtn}
                      </button>
                    )}
                  </div>
                </div>
                <div
                  className="cardBody"
                  style={{
                    padding: 0,
                    maxHeight: 480,
                    overflow: 'auto',
                  }}
                >
                  {ncState === 'pending' ? (
                    <div style={{ padding: '14px 16px' }} className="muted">{t.requesting}</div>
                  ) : ncState === 'error' ? (
                    <pre
                      className="ncResultPre ncResultError"
                      style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 12, margin: 0, padding: '14px 16px' }}
                    >
                      {ncResult}
                    </pre>
                  ) : ncState === 'success' && ncResultObj != null ? (
                    <NcFormattedResult
                      op={ncResultOp}
                      result={ncResultObj}
                      rawJson={ncResult}
                      onUseLastCursor={(cursor) => {
                        setNcActiveOp('list_invoices')
                        setNcListInvAfter(cursor)
                      }}
                    />
                  ) : (
                    <div style={{ padding: '14px 16px' }} className="muted">{t.emptyResponse}</div>
                  )}
                </div>
              </section>
            )}
          </div>
        ) : null}

        {viewMode === 'networkTopology' ? (
          <NetworkTopology selectedNode={selectedNode ?? null} lang={lang} />
        ) : null}

        {viewMode === 'tlcMonitor' ? (
          <TlcMonitorView
            nodesCount={nodes.length}
            onImportBalances={samples => {
              const merged = compactBalances([...observedBalances.current, ...samples], Date.now())
              observedBalances.current = merged
              setTlcBalances(merged)
            }}
            scan={tlcScan}
            data={tlcData}
            inspection={tlcInspection}
            now={tlcNow}
            scanState={tlcScanState}
            scanProgress={tlcScanProgress}
            checkingCount={tlcCheckingCount}
            settings={tlcSettings}
            onSettingsChange={updateTlcSettings}
            customCkbRpcUrl={tlcCustomCkbRpcUrl}
            onCustomCkbRpcUrlChange={value => {
              setTlcCustomCkbRpcUrl(value)
              setTlcScanState({ status: 'idle' })
              setTlcChecks({})
            }}
            onScan={() => void runTlcScan()}
            onInspect={() => void runTlcScan(true)}
            onCheck={channels => {
              if (!tlcScanRunningRef.current) void runTlcOnchainChecks(channels)
            }}
            onTrace={openCommitmentTrace}
          />
        ) : null}

        {modalOpen ? (
          <AddNodeModal
            onClose={() => setModalOpen(false)}
            onAdd={(n) => {
              addNode(n)
              setModalOpen(false)
            }}
            onAddBulk={(list) => {
              addNodesBulk(list)
              setModalOpen(false)
            }}
          />
        ) : null}
      </main>
    </div>
    </I18nContext.Provider>
  )
}

function NcResultKV({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="ncKvRow">
      <div className="ncKvLabel">{label}</div>
      <div className={mono ? 'ncKvValue ncKvMono' : 'ncKvValue'}>{value}</div>
    </div>
  )
}

function NcFormattedResult({
  op,
  result,
  rawJson,
  onUseLastCursor,
}: {
  op: string
  result: unknown
  rawJson: string
  onUseLastCursor?: (cursor: string) => void
}) {
  const t = useT()
  const [showRaw, setShowRaw] = useState(false)
  const obj = asObj(result)

  const formatStatus = (raw: unknown): string => typeof raw === 'string' ? raw : JSON.stringify(raw)
  const statusPillClass = (s: string) =>
    s === 'Success' || s === 'Paid' ? 'pillOk'
      : s === 'Received' ? 'pillWarn'
        : s === 'Failed' || s === 'Cancelled' || s === 'Expired' ? 'pillBad'
          : ''

  const renderPaymentResult = () => {
    const paymentHash = getString(obj, 'payment_hash')
    const status = formatStatus(obj.status)
    const createdAt = obj.created_at
    const updatedAt = obj.last_updated_at
    const fee = obj.fee
    const failedError = getString(obj, 'failed_error')
    const routers = getArray(obj, 'routers')

    return (
      <>
        {paymentHash && <NcResultKV label="Payment Hash" value={paymentHash} mono />}
        {status && (
          <NcResultKV
            label={t.statusLabel}
            value={<span className={`pill ${statusPillClass(status)}`}>{status}</span>}
          />
        )}
        {createdAt && <NcResultKV label={t.createdAt} value={hexMillisToLocalTimeLabel(createdAt)} />}
        {updatedAt && <NcResultKV label={t.lastUpdated} value={hexMillisToLocalTimeLabel(updatedAt)} />}
        {fee != null && <NcResultKV label={t.feeLabel} value={formatAmountWithHex(fee)} />}
        {failedError && <NcResultKV label={t.errorLabel} value={<span style={{ color: 'var(--bad)' }}>{failedError}</span>} />}
        {routers && routers.length > 0 && (
          <NcResultKV
            label={t.routeLabel(routers.length)}
            value={
              <div style={{ display: 'grid', gap: 6 }}>
                {routers.map((r, i) => {
                  const route = asObj(r)
                  const nodes = getArray(route, 'nodes') || getArray(route, 'hops')
                  const amt = route.amount
                  return (
                    <div key={i} className="ncRouteItem">
                      {amt != null && <span className="dim" style={{ fontSize: 11 }}>amount: {formatAmountWithHex(amt)}</span>}
                      {nodes && nodes.length > 0 && (
                        <div style={{ fontSize: 11, wordBreak: 'break-all' }}>
                          {nodes.map((n, j) => {
                            const hop = asObj(n)
                            const pubkey = getString(hop, 'pubkey') || getString(hop, 'target')
                            return (
                              <span key={j}>
                                {j > 0 && <span className="dim"> → </span>}
                                <span title={pubkey || ''}>{pubkey ? shorten(pubkey, 8, 6) : JSON.stringify(n)}</span>
                              </span>
                            )
                          })}
                        </div>
                      )}
                      {!nodes && <span style={{ fontSize: 11 }}>{JSON.stringify(r)}</span>}
                    </div>
                  )
                })}
              </div>
            }
          />
        )}
      </>
    )
  }

  const renderInvoiceResult = () => {
    const parsed = parseInvoiceItem(result)

    return (
      <>
        {parsed.invoiceAddress && (
          <NcResultKV
            label="Invoice Address"
            value={
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="ncKvMono" style={{ wordBreak: 'break-all', fontSize: 11 }}>{parsed.invoiceAddress}</span>
                <button
                  className="btn btnGhost"
                  style={{ fontSize: 10, padding: '2px 8px', flexShrink: 0 }}
                  onClick={() => { void copyToClipboard(parsed.invoiceAddress) }}
                >
                  📋
                </button>
              </div>
            }
          />
        )}
        {parsed.status && (
          <NcResultKV
            label={t.statusLabel}
            value={<span className={`pill ${invoiceStatusPillClass(parsed.status)}`}>{parsed.status}</span>}
          />
        )}
        {parsed.paymentHash && <NcResultKV label="Payment Hash" value={parsed.paymentHash} mono />}
        {parsed.amountDecimal != null && (
          <NcResultKV label={t.amountLabel} value={formatInvoiceAmountDisplay(parsed)} mono />
        )}
        {parsed.currency && <NcResultKV label={t.currencyLabel} value={parsed.currency} />}
        {parsed.timestampMs != null && (
          <NcResultKV label={t.ncInvoiceCreatedAt} value={new Date(parsed.timestampMs).toLocaleString()} />
        )}
        {parsed.expirySeconds != null && (
          <NcResultKV
            label={t.ncInvoiceExpiry}
            value={`${formatDurationSeconds(parsed.expirySeconds)}${parsed.expiresAtMs != null ? ` (${new Date(parsed.expiresAtMs).toLocaleString()})` : ''}`}
          />
        )}
        {parsed.description && <NcResultKV label={t.descLabel} value={parsed.description} />}
        {parsed.hashAlgorithm && <NcResultKV label={t.ncInvoiceHashAlgo} value={parsed.hashAlgorithm} mono />}
        {parsed.payeePublicKey && <NcResultKV label={t.ncInvoicePayee} value={parsed.payeePublicKey} mono />}
      </>
    )
  }

  const renderListInvoicesResult = () => {
    let page
    try {
      page = parseListInvoicesResult(result)
    } catch {
      return null
    }
    return (
      <>
        <NcResultKV label={t.statusLabel} value={t.ncListInvoicesCount(page.invoices.length)} />
        <NcResultKV
          label={t.invoicesLastCursor}
          value={
            page.lastCursor ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="ncKvMono" style={{ fontSize: 11 }}>{page.lastCursor}</span>
                <button
                  type="button"
                  className="btn btnGhost"
                  style={{ fontSize: 10, padding: '2px 8px' }}
                  onClick={() => { void copyToClipboard(page.lastCursor!) }}
                >
                  {t.copy}
                </button>
                {onUseLastCursor ? (
                  <button
                    type="button"
                    className="btn btnGhost"
                    style={{ fontSize: 10, padding: '2px 8px' }}
                    onClick={() => onUseLastCursor(page.lastCursor!)}
                  >
                    {t.ncUseLastCursor}
                  </button>
                ) : null}
              </div>
            ) : (
              <span className="pill pillOk">{t.invoicesCursorDone}</span>
            )
          }
        />
        {page.invoices.length === 0 && page.lastCursor !== null ? (
          <div className="ncWarn">{t.ncListInvoicesEmptyCursorHint}</div>
        ) : null}
        {page.invoices.length > 0 ? (
          <div style={{ overflow: 'auto', border: '1px solid var(--line)', borderRadius: 10 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>payment_hash</th>
                  <th>status</th>
                  <th>amount</th>
                  <th>currency</th>
                  <th>created_at</th>
                  <th>description</th>
                  <th>invoice_address</th>
                </tr>
              </thead>
              <tbody>
                {page.invoices.map((inv, idx) => (
                  <tr key={inv.paymentHash ?? `nc-inv-${idx}`}>
                    <td className="monoSmall" title={inv.paymentHash ?? ''}>
                      {inv.paymentHash ? shorten(inv.paymentHash, 12, 8) : '—'}
                    </td>
                    <td>
                      <span className={`pill ${invoiceStatusPillClass(inv.status)}`}>{inv.status || '—'}</span>
                    </td>
                    <td className="monoSmall">{formatInvoiceAmountDisplay(inv)}</td>
                    <td className="monoSmall">{inv.currency ?? '—'}</td>
                    <td className="monoSmall">
                      {inv.timestampMs != null ? new Date(inv.timestampMs).toLocaleString() : '—'}
                    </td>
                    <td style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={inv.description ?? ''}>
                      {inv.description ?? '—'}
                    </td>
                    <td className="monoSmall">
                      {inv.invoiceAddress ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span>{shorten(inv.invoiceAddress, 10, 8)}</span>
                          <button
                            type="button"
                            className="btn btnGhost"
                            style={{ padding: '2px 6px', fontSize: 10 }}
                            onClick={() => { void copyToClipboard(inv.invoiceAddress) }}
                          >
                            {t.copy}
                          </button>
                        </div>
                      ) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </>
    )
  }

  const renderOpenChannelResult = () => {
    const tempId = getString(obj, 'temporary_channel_id')
    return tempId ? <NcResultKV label="Temporary Channel ID" value={tempId} mono /> : null
  }

  const renderGenericSuccess = () => {
    if (result == null) {
      return <div style={{ padding: '4px 0', color: 'var(--accent)' }}>{t.operationSuccess}</div>
    }
    return null
  }

  let formatted: React.ReactNode = null
  switch (op) {
    case 'send_payment':
    case 'get_payment':
      formatted = renderPaymentResult()
      break
    case 'new_invoice':
    case 'get_invoice':
      formatted = renderInvoiceResult()
      break
    case 'list_invoices':
      formatted = renderListInvoicesResult()
      break
    case 'open_channel':
      formatted = renderOpenChannelResult()
      break
    case 'connect_peer':
    case 'shutdown_channel':
      formatted = renderGenericSuccess()
      break
  }

  return (
    <div style={{ padding: '14px 16px' }}>
      {formatted && <div className="ncKvGrid">{formatted}</div>}
      <div style={{ marginTop: formatted ? 12 : 0 }}>
        <button
          className="btn btnGhost"
          style={{ fontSize: 11, padding: '4px 10px' }}
          onClick={() => setShowRaw(!showRaw)}
        >
          {showRaw ? t.collapseRaw : t.viewRawJson}
        </button>
        {showRaw && (
          <pre
            className="ncResultPre ncResultOk"
            style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 11, margin: '8px 0 0', padding: '10px 12px', borderRadius: 10, background: 'rgba(6,8,14,0.4)', border: '1px solid var(--line)' }}
          >
            {rawJson}
          </pre>
        )}
      </div>
    </div>
  )
}

function AddNodeModal({
  onClose,
  onAdd,
  onAddBulk,
}: {
  onClose: () => void
  onAdd: (node: Omit<MonitoredNode, 'id' | 'createdAt'>) => void
  onAddBulk: (nodes: Omit<MonitoredNode, 'id' | 'createdAt'>[]) => void
}) {
  const t = useT()
  const [name, setName] = useState('')
  const [rpcUrl, setRpcUrl] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<'single' | 'bulk'>('single')
  const [bulkText, setBulkText] = useState('')

  const submitSingle = () => {
    const n = name.trim()
    const u = rpcUrl.trim()
    if (!u) {
      setError(t.rpcUrlEmpty)
      return
    }
    if (!isHttpUrl(u)) {
      setError(t.rpcUrlInvalid)
      return
    }
    const finalName = n || safeUrlLabel(u)
    onAdd({
      name: finalName,
      rpcUrl: u,
      token: token.trim() || undefined,
    })
  }

  const submitBulk = () => {
    const raw = bulkText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
    if (!raw.length) {
      setError(t.bulkInputRequired)
      return
    }
    const nodes: Omit<MonitoredNode, 'id' | 'createdAt'>[] = []
    for (const line of raw) {
      const parts = line.split(',').map((p) => p.trim()).filter((p) => p.length > 0)
      let namePart: string | undefined
      let urlPart: string | undefined
      let tokenPart: string | undefined
      if (parts.length === 1) {
        urlPart = parts[0]
      } else if (parts.length === 2) {
        namePart = parts[0]
        urlPart = parts[1]
      } else if (parts.length >= 3) {
        namePart = parts[0]
        urlPart = parts[1]
        tokenPart = parts.slice(2).join(',').trim()
      }
      const u = (urlPart ?? '').trim()
      if (!u) {
        setError(t.emptyRpcUrlLine(line))
        return
      }
      if (!isHttpUrl(u)) {
        setError(t.invalidRpcUrl(u))
        return
      }
      const finalName = (namePart ?? '').trim() || safeUrlLabel(u)
      nodes.push({
        name: finalName,
        rpcUrl: u,
        token: tokenPart?.trim() || undefined,
      })
    }
    if (!nodes.length) {
      setError(t.noParsedNodes)
      return
    }
    onAddBulk(nodes)
  }

  return (
    <div className="modalOverlay" onMouseDown={onClose} role="presentation">
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modalHeader">
          <div className="modalTitle">ADD NODE</div>
          <button className="btn btnGhost" onClick={onClose} style={{ padding: '8px 10px', borderRadius: 14 }}>
            {t.close}
          </button>
        </div>
        <div className="modalBody">
          <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
            <button
              className={mode === 'single' ? 'btn' : 'btn btnGhost'}
              onClick={() => {
                setMode('single')
                setError(null)
              }}
              style={{ padding: '6px 10px', borderRadius: 12 }}
            >
              {t.singleAdd}
            </button>
            <button
              className={mode === 'bulk' ? 'btn' : 'btn btnGhost'}
              onClick={() => {
                setMode('bulk')
                setError(null)
              }}
              style={{ padding: '6px 10px', borderRadius: 12 }}
            >
              {t.bulkAdd}
            </button>
          </div>

          {mode === 'single' ? (
            <>
              <div className="field">
                <div className="label">Node Name</div>
                <input
                  className="input"
                  value={name}
                  placeholder={t.nodeNamePlaceholder}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="label">RPC URL</div>
                <input
                  className="input"
                  value={rpcUrl}
                  placeholder={t.rpcUrlPlaceholder}
                  onChange={(e) => setRpcUrl(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="label">Authorization (Optional)</div>
                <input
                  className="input"
                  value={token}
                  placeholder={t.tokenPlaceholder}
                  onChange={(e) => setToken(e.target.value)}
                />
                <div className="smallNote">
                  {t.tokenNote('{token}')}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="field">
                <div className="label">{t.bulkNodeList}</div>
                <textarea
                  className="input"
                  value={bulkText}
                  onChange={(e) => setBulkText(e.target.value)}
                  placeholder={[
                    t.bulkPlaceholder,
                    '1) http://127.0.0.1:8227',
                    '2) my-node,http://127.0.0.1:8227',
                    '3) my-node,http://127.0.0.1:8227,my-token',
                  ].join('\n')}
                  style={{ minHeight: 200, fontSize: 12, fontFamily: 'var(--font-mono, monospace)' }}
                />
              </div>
              <div className="smallNote">
                {t.bulkNote}
              </div>
            </>
          )}
          {error ? <div className="dangerRow">{error}</div> : null}
        </div>
        <div className="modalActions">
          <button className="btn btnGhost" onClick={onClose}>
            {t.cancel}
          </button>
          <div className="spacer" />
          <button
            className="btn"
            onClick={mode === 'single' ? submitSingle : submitBulk}
          >
            {mode === 'single' ? t.addAndMonitor : t.bulkAddNodes}
          </button>
        </div>
      </div>
    </div>
  )
}

function truncateHash(hash: string, left = 10, right = 10): string {
  if (hash.length <= left + right + 3) return hash
  return `${hash.substring(0, left)}…${hash.substring(hash.length - right)}`
}

function formatCkb(shannon: string): string {
  const n = Number(BigInt(shannon))
  return (n / SHANNON_PER_CKB).toFixed(8).replace(/\.?0+$/, '')
}

function CommitmentTraceView({
  network, onNetworkChange,
  customRpcUrl, onCustomRpcUrlChange,
  customCodeHash, onCustomCodeHashChange,
  txHash, onTxHashChange,
  relatedState, relatedChannels, traceAddressMatches, relatedFailedNodes, monitoredNodeCount, onFindRelated,
  traceState, traceError, traceItems, traceStepCount,
  manualVersion, onManualVersionChange,
  manualLockArgs, onManualLockArgsChange,
  manualWitness, onManualWitnessChange,
  parsedLockArgs, parsedWitness, parseError,
  expandedWitness, onToggleWitness,
  onFetchTrace, onManualParse,
}: {
  network: CkbNetwork
  onNetworkChange: (n: CkbNetwork) => void
  customRpcUrl: string
  onCustomRpcUrlChange: (v: string) => void
  customCodeHash: string
  onCustomCodeHashChange: (v: string) => void
  txHash: string
  onTxHashChange: (v: string) => void
  relatedState: 'idle' | 'searching' | 'done'
  relatedChannels: RelatedChannel[]
  traceAddressMatches: TraceAddressMatch[]
  relatedFailedNodes: number
  monitoredNodeCount: number
  onFindRelated: () => void
  traceState: 'idle' | 'pending' | 'done' | 'error'
  traceError: string
  traceItems: TraceItem[]
  traceStepCount: number
  manualVersion: '1' | '2'
  onManualVersionChange: (v: '1' | '2') => void
  manualLockArgs: string
  onManualLockArgsChange: (v: string) => void
  manualWitness: string
  onManualWitnessChange: (v: string) => void
  parsedLockArgs: ParsedLockArgs | null
  parsedWitness: ParsedWitness | null
  parseError: string
  expandedWitness: Set<number>
  onToggleWitness: (idx: number) => void
  onFetchTrace: () => void
  onManualParse: () => void
}) {
  const t = useT()
  const sourceIndex = traceItems.findIndex(({ msg }) => {
    const input = msg.commitment_input
    return input && input.version === manualVersion && input.lockArgs === manualLockArgs && input.witness === manualWitness
  })
  const source = traceItems[sourceIndex]?.msg
  return (
    <div className="layout">
      <section className="card">
        <div className="cardHeader">
          <div className="cardTitle">Transaction Trace</div>
          <div className="muted">{t.traceSubtitle}</div>
        </div>
        <div className="cardBody">
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="field">
              <div className="label">Network</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className={network === 'testnet' ? 'btn' : 'btn btnGhost'}
                  style={{ fontSize: 12, padding: '6px 14px' }}
                  onClick={() => onNetworkChange('testnet')}
                >
                  Testnet
                </button>
                <button
                  className={network === 'mainnet' ? 'btn' : 'btn btnGhost'}
                  style={{ fontSize: 12, padding: '6px 14px' }}
                  onClick={() => onNetworkChange('mainnet')}
                >
                  Mainnet
                </button>
                <button
                  className={network === 'custom' ? 'btn' : 'btn btnGhost'}
                  style={{ fontSize: 12, padding: '6px 14px' }}
                  onClick={() => onNetworkChange('custom')}
                >
                  Custom
                </button>
              </div>
            </div>
            {network === 'custom' ? (
              <>
                <div className="field">
                  <div className="label">CKB RPC URL</div>
                  <input
                    className="input"
                    value={customRpcUrl}
                    onChange={(e) => onCustomRpcUrlChange(e.target.value)}
                    placeholder="http://127.0.0.1:8114/"
                  />
                </div>
                <div className="field">
                  <div className="label">{t.codeHashLabel}</div>
                  <input
                    className="input"
                    value={customCodeHash}
                    onChange={(e) => onCustomCodeHashChange(e.target.value)}
                    placeholder="0x..."
                  />
                </div>
              </>
            ) : null}
            <div className="field">
              <div className="label">Transaction Hash (hex)</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  value={txHash}
                  onChange={(e) => onTxHashChange(e.target.value)}
                  placeholder={t.txHashPlaceholder}
                  style={{ flex: 1 }}
                />
                <button
                  className="btn"
                  onClick={onFetchTrace}
                  disabled={traceState === 'pending' || !txHash.trim()}
                >
                  {traceState === 'pending' ? t.tracing(traceStepCount) : 'Fetch & Trace'}
                </button>
              </div>
              <div className="smallNote">{t.relatedChannelHint}</div>
              <button
                className="btn btnGhost"
                onClick={onFindRelated}
                disabled={relatedState === 'searching' || monitoredNodeCount === 0 || !/^0x[0-9a-fA-F]{64}$/.test(txHash.trim())}
                style={{ marginTop: 8 }}
              >
                {relatedState === 'searching' ? t.relatedChannelSearching : t.findRelatedChannels}
              </button>
            </div>
          </div>
        </div>
      </section>

      {relatedState !== 'idle' ? (
        <section className="card">
          <div className="cardHeader">
            <div className="cardTitle">{t.relatedChannelsTitle}</div>
            <div className="muted">{relatedState === 'searching' ? t.relatedChannelSearching : t.foundMatches(relatedChannels.length)}</div>
          </div>
          <div className="cardBody">
            {relatedFailedNodes > 0 ? <div className="smallNote">{t.relatedChannelFailures(relatedFailedNodes)}</div> : null}
            {relatedChannels.length > 0 ? (
              <RelatedChannelRecords channels={relatedChannels} traceItems={traceItems} />
            ) : relatedState === 'done' ? <div className="muted">{t.noRelatedChannels}</div> : null}
            {traceAddressMatches.length > 0 ? (
              <div style={{ marginTop: 14 }}>
                <div style={{ fontWeight: 600, marginBottom: 8 }}>{t.relatedAddressHintsTitle}</div>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table">
                    <thead><tr><th>{t.relatedNode}</th><th>{t.relatedFundingAddress}</th><th>{t.relatedTracePosition}</th></tr></thead>
                    <tbody>
                      {traceAddressMatches.map((match) => (
                        <tr key={match.nodeId}>
                          <td>{match.nodeName}</td>
                          <td><span className="monoSmall ctHashCopy" title={match.address} onClick={() => copyToClipboard(match.address)}>{match.address}</span></td>
                          <td>{match.presence === 'both' ? t.relatedTraceBoth : match.presence === 'input' ? t.relatedTraceInput : t.relatedTraceOutput}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="smallNote">{t.relatedAddressHintCaveat}</div>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {traceState === 'error' ? (
        <section className="card">
          <div className="cardBody">
            <div className="pillBad" style={{ padding: '8px 12px', borderRadius: 8 }}>
              Error: {traceError}
            </div>
          </div>
        </section>
      ) : null}

      {traceItems.length > 0 ? (
        <section className="card">
          <div className="cardHeader">
            <div className="cardTitle">Transaction Trace ({traceItems.length} transactions)</div>
            {traceState === 'pending' ? (
              <div className="muted">{t.tracingProgress(traceStepCount)}</div>
            ) : null}
          </div>
          <div className="cardBody" style={{ display: 'grid', gap: 16 }}>
            {traceItems.map((item, index) => (
              <TraceItemCard
                key={item.tx_hash}
                item={item}
                index={index}
                network={network}
                isWitnessExpanded={expandedWitness.has(index)}
                onToggleWitness={() => onToggleWitness(index)}
              />
            ))}
          </div>
        </section>
      ) : null}

      <section className="card">
        <div className="cardHeader">
          <div className="cardTitle">Manual Parsing</div>
          <div className="muted">
            {source?.commitment_input ? t.ctWitnessSource(sourceIndex + 1, source.commitment_input.index) : t.manualParseSubtitle}
          </div>
        </div>
        <div className="cardBody">
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="field">
              <div className="label">{t.ctWitnessFormat}</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className={manualVersion === '1' ? 'btn' : 'btn btnGhost'}
                  style={{ fontSize: 12, padding: '6px 14px' }}
                  onClick={() => onManualVersionChange('1')}
                >
                  V1
                </button>
                <button
                  className={manualVersion === '2' ? 'btn' : 'btn btnGhost'}
                  style={{ fontSize: 12, padding: '6px 14px' }}
                  onClick={() => onManualVersionChange('2')}
                >
                  V2
                </button>
              </div>
            </div>
            <div className="field">
              <div className="label">Lock Script Args (hex)</div>
              <textarea
                className="input"
                rows={3}
                value={manualLockArgs}
                onChange={(e) => onManualLockArgsChange(e.target.value)}
                placeholder={t.lockArgsPlaceholder}
                style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}
              />
            </div>
            <div className="field">
              <div className="label">Witness (hex)</div>
              <textarea
                className="input"
                rows={6}
                value={manualWitness}
                onChange={(e) => onManualWitnessChange(e.target.value)}
                placeholder={t.witnessPlaceholder}
                style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button className="btn" onClick={onManualParse}>
                Parse
              </button>
            </div>
          </div>
        </div>
      </section>

      {parseError ? (
        <section className="card">
          <div className="cardBody">
            <div className="pillBad" style={{ padding: '8px 12px', borderRadius: 8 }}>
              {parseError}
            </div>
          </div>
        </section>
      ) : null}

      {parsedLockArgs || parsedWitness ? (
        <section className="card">
          <div className="cardHeader">
            <div className="cardTitle">Parsed Data</div>
          </div>
          <div className="cardBody" style={{ display: 'grid', gap: 16 }}>
            {parsedLockArgs ? (
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'rgba(244,247,255,0.78)', marginBottom: 10, paddingBottom: 6, borderBottom: '2px solid var(--accent2)' }}>
                  Lock Script Arguments
                </div>
                <div style={{ overflowX: 'auto' }}><ParsedDataTable data={parsedLockArgs} /></div>
              </div>
            ) : null}
            {parsedWitness ? (
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'rgba(244,247,255,0.78)', marginBottom: 10, paddingBottom: 6, borderBottom: '2px solid var(--accent2)' }}>
                  Witness Data
                </div>
                <DecodedWitnessData witness={parsedWitness} source={source} />
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  )
}

function TraceItemCard({
  item, index, network, isWitnessExpanded, onToggleWitness,
}: {
  item: TraceItem
  index: number
  network: CkbNetwork
  isWitnessExpanded: boolean
  onToggleWitness: () => void
}) {
  const { msg } = item
  return (
    <div className="ctTraceItem" id={`ct-tx-${item.tx_hash.toLowerCase()}`} tabIndex={-1}>
      <div className="ctTraceHeader">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="ctTraceIndex">#{index + 1}</span>
          <span
            className="monoSmall ctHashCopy"
            title={item.tx_hash}
            onClick={() => void navigator.clipboard.writeText(item.tx_hash)}
          >
            {truncateHash(item.tx_hash, 12, 8)}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 11, color: 'var(--muted)' }}>
          {msg.block_number !== 'Pending' ? <span>Block {msg.block_number}</span> : <span className="pill">Pending</span>}
          {msg.block_timestamp ? <span>{msg.block_timestamp}</span> : null}
        </div>
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 12, padding: '8px 0' }}>
        <span>
          <strong style={{ color: 'var(--muted)' }}>Fee:</strong>{' '}
          {formatCkb(msg.fee)} CKB
        </span>
        {msg.udt_fee !== '0' ? (
          <span>
            <strong style={{ color: 'var(--muted)' }}>UDT Fee:</strong> {msg.udt_fee}
          </span>
        ) : null}
      </div>

      {Object.keys(msg.balance_changes).length > 0 ? (
        <div className="ctBalanceBox">
          <div style={{ fontWeight: 600, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'rgba(244,247,255,0.72)', marginBottom: 8, paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
            Net Balance Changes
          </div>
          {Object.entries(msg.balance_changes).map(([args, change]) => {
            const ckbVal = BigInt(change.ckb)
            const udtVal = BigInt(change.udt)
            const ckbFormatted = formatCkb(change.ckb)
            const isPositiveCkb = ckbVal > 0n
            const isNegativeCkb = ckbVal < 0n
            return (
              <div key={args} className="ctBalanceRow">
                <span className="monoSmall" title={args}>{truncateHash(args, 10, 10)}</span>
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <span style={{ fontWeight: 500, color: isPositiveCkb ? 'var(--accent)' : isNegativeCkb ? 'var(--bad)' : 'var(--muted)' }}>
                    CKB: {ckbVal > 0n ? '+' : ''}{ckbFormatted}
                  </span>
                  {udtVal !== 0n ? (
                    <span style={{ fontWeight: 500, color: udtVal > 0n ? 'var(--accent)' : 'var(--bad)' }}>
                      UDT: {udtVal > 0n ? '+' : ''}{udtVal.toString()}
                    </span>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}

      <div className="ctCellsGrid">
        <div>
          <div style={{ fontWeight: 600, fontSize: 11, textTransform: 'uppercase', color: 'rgba(244,247,255,0.72)', marginBottom: 6 }}>
            Inputs ({msg.input_cells.length})
          </div>
          {msg.input_cells.map((c, i) => (
            <div key={i} className="ctCellCard">
              <div style={{ fontSize: 12 }}>
                {(Number(c.capacity) / SHANNON_PER_CKB).toFixed(2)} CKB
              </div>
              {c.udt_capacity ? (
                <div style={{ fontSize: 11, color: 'var(--accent)' }}>UDT: {c.udt_capacity.toString()}</div>
              ) : null}
              <div className="monoSmall dim" title={c.args} style={{ fontSize: 10 }}>
                {truncateHash(c.args, 10, 10)}
              </div>
              <CellLockAddress lock={c.lock} network={network} />
            </div>
          ))}
        </div>
        <div>
          <div style={{ fontWeight: 600, fontSize: 11, textTransform: 'uppercase', color: 'rgba(244,247,255,0.72)', marginBottom: 6 }}>
            Outputs ({msg.output_cells.length})
          </div>
          {msg.output_cells.map((c, i) => (
            <div key={i} className="ctCellCard">
              <div style={{ fontSize: 12 }}>
                {(Number(c.capacity) / SHANNON_PER_CKB).toFixed(2)} CKB
              </div>
              {c.udt_capacity ? (
                <div style={{ fontSize: 11, color: 'var(--accent)' }}>UDT: {c.udt_capacity.toString()}</div>
              ) : null}
              <div className="monoSmall dim" title={c.args} style={{ fontSize: 10 }}>
                {truncateHash(c.args, 10, 10)}
              </div>
              <CellLockAddress lock={c.lock} network={network} />
            </div>
          ))}
        </div>
      </div>

      {msg.parsed_witness ? (
        <div style={{ marginTop: 10 }}>
          <button
            className="btn btnGhost"
            style={{ fontSize: 11, padding: '5px 10px', width: '100%', justifyContent: 'space-between' }}
            onClick={onToggleWitness}
            aria-expanded={isWitnessExpanded}
          >
            <span>Decoded Witness Data</span>
            <span style={{ transform: isWitnessExpanded ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 200ms' }}>▼</span>
          </button>
          {isWitnessExpanded ? (
            <div style={{ marginTop: 8, padding: 10, border: '1px solid var(--line)', borderRadius: 12, background: 'rgba(6,8,14,0.4)' }}>
              <DecodedWitnessData witness={msg.parsed_witness} source={msg} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function CellLockAddress({
  lock, network,
}: {
  lock?: { code_hash: string; hash_type: string; args: string }
  network: CkbNetwork
}) {
  const t = useT()
  const address = lock ? lockScriptToAddress(lock, network) : null
  if (!address) return null
  return (
    <div className="monoSmall ctHashCopy" title={address} style={{ fontSize: 10 }} onClick={() => copyToClipboard(address)}>
      {t.cellLockAddress}: {truncateHash(address, 14, 10)}
    </div>
  )
}

function DecodedWitnessData({ witness, source }: { witness: ParsedWitness; source?: TraceItem['msg'] }) {
  const t = useT()
  if (witness.error) return <div className="pillBad" role="alert">{t.fcStepUnparsed} · {witness.error}</div>
  if (!witness.settlement?.htlcs.length) {
    return <div style={{ overflowX: 'auto' }}><ParsedDataTable data={witness} /></div>
  }
  const { htlcs, ...settlement } = witness.settlement
  const cell = source?.commitment_input ? source.input_cells[source.commitment_input.index] : undefined
  const isUdt = cell ? cell.udt_args != null : undefined
  const fullHash = htlcs[0].payment_hash.length === 66
  const unlocks = new Map(settlement.unlocks.map((unlock) => [unlock.unlock_type, unlock]))
  return (
    <div className="ctWitness">
      <div className="ctWitnessInfo">
        <strong>{htlcs.length} HTLC</strong>
        <span>{fullHash ? t.ctFullPaymentHash : t.ctPaymentHashPrefix}</span>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="table ctHtlcs">
          <thead>
            <tr>
              <th>#</th>
              <th>{t.tlcColPaymentHash}</th>
              <th>{t.ctUnlock}</th>
              <th>{isUdt == null ? t.ctRawAmount : t.tlcColAmount}</th>
              <th>{t.tlcColExpiry}</th>
              <th>{t.ctHtlcType}</th>
              <th>{t.ctHtlcPubkeys}</th>
            </tr>
          </thead>
          <tbody>
            {htlcs.map((htlc, i) => {
              const unlock = unlocks.get(i)
              const kind = unlock?.with_preimage === 1 ? 'htlcPreimage' : 'htlcTimeout'
              return (
                <tr key={i} className={unlock ? 'ctUnlocked' : undefined}>
                  <td>#{i}</td>
                  <td><CopyHash value={htlc.payment_hash} left={12} right={10} /></td>
                  <td data-label={t.ctUnlock}>{unlock ? t.fcUnlockLabels[kind] : <span className="muted">{t.ctNoUnlock}</span>}</td>
                  <td data-label={isUdt == null ? t.ctRawAmount : t.tlcColAmount}>
                    {isUdt == null ? htlc.payment_amount : formatChannelAmount(htlc.payment_amount, isUdt)}
                    {isUdt === false ? <div className="muted">{htlc.payment_amount} shannons</div> : null}
                  </td>
                  <td data-label={t.tlcColExpiry}>
                    {htlc.htlc_expiry}
                    <div className="muted">{htlc.htlc_expiry_timestamp}</div>
                  </td>
                  <td data-label={t.ctHtlcType}>{htlc.htlc_type}</td>
                  <td data-label={t.ctHtlcPubkeys}>
                    <div><CopyHash value={htlc.remote_htlc_pubkey_hash} /></div>
                    <div><CopyHash value={htlc.local_htlc_pubkey_hash} /></div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <details>
        <summary>{t.ctWitnessDetails}</summary>
        <div style={{ overflowX: 'auto' }}><ParsedDataTable data={{ ...witness, settlement }} /></div>
      </details>
    </div>
  )
}

function ParsedDataTable({ data }: { data: Record<string, unknown> }) {
  const t = useT()
  return (
    <table className="table" style={{ fontSize: 11 }}>
      <tbody>
        {Object.entries(data).map(([key, value]) => (
          <tr key={key}>
            <td style={{ fontWeight: 600, whiteSpace: 'nowrap', width: '1%', color: 'rgba(244,247,255,0.72)' }}>
              {key === 'version' ? t.ctCommitmentNumber : key.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())}
            </td>
            <td>
              <ParsedDataValue value={value} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function ParsedDataValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="dim">—</span>

  if (typeof value === 'string') {
    if (value.startsWith('0x') && value.length > 24) {
      return (
        <span
          className="monoSmall ctHashCopy"
          title={value}
          onClick={() => void navigator.clipboard.writeText(value)}
        >
          {truncateHash(value, 10, 10)}
        </span>
      )
    }
    return <span className="monoSmall">{value}</span>
  }

  if (typeof value === 'number' || typeof value === 'bigint') {
    return <span className="monoSmall">{value.toString()}</span>
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="dim">Empty List</span>
    const isArrayOfObjects = value.every((item) => typeof item === 'object' && item !== null && !Array.isArray(item))
    if (isArrayOfObjects) {
      const keys = Object.keys(value[0] as Record<string, unknown>)
      return (
        <div style={{ overflowX: 'auto' }}>
          <table className="table" style={{ fontSize: 11 }}>
            <thead>
              <tr>
                {keys.map((k) => (
                  <th key={k} style={{ whiteSpace: 'nowrap' }}>
                    {k.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase())}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {value.map((item, i) => {
                const obj = item as Record<string, unknown>
                return (
                  <tr key={i}>
                    {keys.map((k) => (
                      <td key={k}>
                        <ParsedDataValue value={obj[k]} />
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )
    }
    return (
      <div style={{ display: 'grid', gap: 8 }}>
        {value.map((item, i) => (
          <div key={i} style={{ padding: 8, border: '1px solid var(--line)', borderRadius: 10, background: 'rgba(6,8,14,0.3)' }}>
            <div style={{ fontWeight: 600, fontSize: 10, color: 'var(--accent2)', marginBottom: 4 }}>Item #{i + 1}</div>
            {typeof item === 'object' && item !== null ? (
              <ParsedDataTable data={item as Record<string, unknown>} />
            ) : (
              <ParsedDataValue value={item} />
            )}
          </div>
        ))}
      </div>
    )
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    if (obj.number !== undefined && obj.index !== undefined && obj.length !== undefined) {
      return <span className="monoSmall">Number: {String(obj.number)}, Index: {String(obj.index)}, Length: {String(obj.length)}</span>
    }
    return <ParsedDataTable data={obj} />
  }

  return <span className="monoSmall">{String(value)}</span>
}

type TlcRowFilter = 'attention' | 'open' | 'offchain' | 'onchain' | 'all'
type ForceCloseRowFilter = 'open' | 'all'

const TLC_ROW_FILTERS: TlcRowFilter[] = ['attention', 'open', 'offchain', 'onchain', 'all']
const FORCE_CLOSE_ROW_FILTERS: ForceCloseRowFilter[] = ['open', 'all']
const TLC_ROWS_LIMIT = 500
const FORCE_CLOSE_ROWS_LIMIT = 300
const SMALL_BUTTON_STYLE: React.CSSProperties = { padding: '4px 10px', fontSize: 11, borderRadius: 10 }

function filterTlcRows(rows: TlcRow[], filter: TlcRowFilter): TlcRow[] {
  switch (filter) {
    case 'attention':
      return rows.filter((r) => isAttention(r.assessment.severity))
    case 'open':
      return rows.filter((r) => !r.assessment.resolved)
    case 'offchain':
      return rows.filter((r) => !r.assessment.resolved && !isOnchainTlcPhase(r.assessment.phase))
    case 'onchain':
      return rows.filter((r) => !r.assessment.resolved && isOnchainTlcPhase(r.assessment.phase))
    default:
      return rows
  }
}

function severityPillClass(severity: TlcSeverity): string {
  if (severity === 'danger') return 'pill pillBad'
  if (severity === 'warning') return 'pill pillWarn'
  if (severity === 'ok') return 'pill pillOk'
  return 'pill'
}

function severityColor(severity?: TlcSeverity): string | undefined {
  if (severity === 'danger') return 'var(--bad)'
  if (severity === 'warning') return 'var(--warn)'
  if (severity === 'ok') return 'var(--accent)'
  return undefined
}

function severityRowStyle(severity: TlcSeverity): React.CSSProperties | undefined {
  if (severity === 'danger') return { background: 'rgba(255,77,109,0.06)' }
  if (severity === 'warning') return { background: 'rgba(255,209,102,0.05)' }
  return undefined
}

function unlockLabel(kind: CommitmentUnlockKind, initiator: ForceCloseInitiator, t: Translations): string {
  const ourKind = ourWitnessBalanceKind(initiator)
  if ((kind === 'localBalance' || kind === 'remoteBalance') && ourKind) {
    return kind === ourKind ? t.fcUnlockLabels.ownBalance : t.fcUnlockLabels.peerBalance
  }
  return t.fcUnlockLabels[kind]
}

function relativeExpiry(t: Translations, timeLeftMs: number): string {
  return timeLeftMs > 0 ? t.tlcTimeLeft(formatDurationShort(timeLeftMs)) : t.tlcExpiredAgo(formatDurationShort(timeLeftMs))
}

function relativeClaimable(t: Translations, claimableAt: number, now: number): string {
  return claimableAt > now
    ? t.tlcClaimableIn(formatDurationShort(claimableAt - now))
    : t.tlcClaimableSince(formatDurationShort(now - claimableAt))
}

function CopyHash({ value, left = 10, right = 8 }: { value: string; left?: number; right?: number }) {
  return (
    <span className="monoSmall ctHashCopy" title={value} onClick={() => copyToClipboard(value)}>
      {shorten(value, left, right)}
    </span>
  )
}

function TlcMonitorTlcRow({ row, now }: { row: TlcRow; now: number }) {
  const t = useT()
  const { channel, tlc, assessment } = row
  const status = parseTlcStatus(tlc.status, t)
  return (
    <tr style={severityRowStyle(assessment.severity)}>
      <td>
        <span className={severityPillClass(assessment.severity)}>{t.tlcSeverityLabels[assessment.severity]}</span>
      </td>
      <td style={{ fontWeight: 600 }}>{channel.nodeName}</td>
      <td>
        <div style={{ display: 'grid', gap: 2 }}>
          <CopyHash value={channel.channelId} />
          <span className="dim" style={{ fontSize: 10 }}>{channel.stateName}</span>
        </div>
      </td>
      <td>
        <div style={{ display: 'grid', gap: 2 }}>
          <span className="monoSmall">
            #{hexToNumberMaybe(tlc.id) ?? tlc.id} · {status.direction}
          </span>
          <span className="dim" style={{ fontSize: 10 }}>{status.label}</span>
        </div>
      </td>
      <td className="monoSmall">{formatChannelAmount(tlc.amount, channel.isUdt)}</td>
      <td>
        <div style={{ display: 'grid', gap: 2 }}>
          <span className="monoSmall">{tlc.expiryMs != null ? new Date(tlc.expiryMs).toLocaleString() : '—'}</span>
          {assessment.timeLeftMs != null && !assessment.resolved ? (
            <span style={{ fontSize: 10, color: severityColor(assessment.severity) }}>
              {relativeExpiry(t, assessment.timeLeftMs)}
            </span>
          ) : null}
        </div>
      </td>
      <td className="monoSmall">{t.tlcPhaseLabels[assessment.phase]}</td>
      <td>
        <div style={{ display: 'grid', gap: 2 }}>
          <span style={{ fontSize: 12, color: severityColor(assessment.severity) }}>
            {assessment.reasons.map((r) => t.tlcReasonLabels[r]).join(' · ')}
          </span>
          {assessment.settledTxHash ? <CopyHash value={assessment.settledTxHash} /> : null}
          {assessment.forwarding ? (
            <div className="smallNote">
              {t.tlcForwardingResults[assessment.forwarding.outcome]}
              {'txHash' in assessment.forwarding ? (
                <> · {formatChannelAmount(assessment.forwarding.amount, assessment.forwarding.isUdt)} · <CopyHash value={assessment.forwarding.txHash} /></>
              ) : null}
            </div>
          ) : null}
          {!assessment.resolved && assessment.phase === 'onchainSettling' && assessment.claimableAt != null ? (
            <span className="dim" style={{ fontSize: 10 }}>{relativeClaimable(t, assessment.claimableAt, now)}</span>
          ) : null}
        </div>
      </td>
      <td>
        <div style={{ display: 'grid', gap: 2 }}>
          {tlc.paymentHash ? <CopyHash value={tlc.paymentHash} left={12} right={10} /> : <span className="dim">—</span>}
          {tlc.forwardingChannelId || tlc.forwardingTlcId ? (
            <span className="dim" style={{ fontSize: 10 }}>
              {t.tlcForwarding} {tlc.forwardingChannelId ? shorten(tlc.forwardingChannelId, 10, 8) : ''}
              {tlc.forwardingTlcId ? ` #${hexToNumberMaybe(tlc.forwardingTlcId) ?? tlc.forwardingTlcId}` : ''}
            </span>
          ) : null}
        </div>
      </td>
    </tr>
  )
}

function ForceCloseRemaining({ row }: { row: ForceCloseRow }) {
  const t = useT()
  const { channel, assessment } = row
  const report = row.check?.report
  if (report?.status !== 'settling') return <span className="dim">—</span>
  const remaining = report.remaining
  return (
    <div className="monoSmall" style={{ display: 'grid', gap: 2 }}>
      {remaining && channel.initiator ? (
        <>
          <span style={{ color: assessment.result === 'ownBalanceUnclaimed' ? 'var(--warn)' : undefined }}>
            {t.fcOurBalance(formatChannelAmount(assessment.ourAmount, channel.isUdt))}
            {assessment.ourBalanceClaimed ? ` · ${t.fcBalanceClaimed}` : ''}
          </span>
          <span>
            {t.fcTheirBalance(formatChannelAmount(assessment.theirAmount, channel.isUdt))}
            {assessment.theirBalanceClaimed ? ` · ${t.fcBalanceClaimed}` : ''}
          </span>
        </>
      ) : remaining ? (
        <>
          <span>{t.fcLocalBalance(formatChannelAmount(remaining.localAmount, channel.isUdt))}</span>
          <span>{t.fcRemoteBalance(formatChannelAmount(remaining.remoteAmount, channel.isUdt))}</span>
        </>
      ) : null}
      {assessment.pendingHtlcs ? <span>{t.fcPendingHtlcs(assessment.pendingHtlcs)}</span> : null}
      {report.liveCell ? (
        <span className="dim" style={{ fontSize: 10 }}>
          {t.fcLockedCapacity(formatChannelAmount(report.liveCell.capacity, false))}
        </span>
      ) : null}
    </div>
  )
}

function ForceCloseSteps({ channel, report }: { channel: MonitoredChannel; report: CommitmentSettlementReport }) {
  const t = useT()
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      {report.steps.map((step, index) => (
        <div key={step.txHash} className="ctBalanceBox" style={{ marginTop: 0 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline' }}>
            <span style={{ fontWeight: 600, fontSize: 12 }}>{t.fcStepLabel(index + 1)}</span>
            <CopyHash value={step.txHash} left={12} right={10} />
            {step.timestamp != null ? (
              <span className="dim" style={{ fontSize: 11 }}>{new Date(step.timestamp).toLocaleString()}</span>
            ) : null}
          </div>
          <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
            {step.revocation ? (
              <span className="monoSmall" style={{ color: 'var(--warn)' }}>{t.fcStepRevocation}</span>
            ) : !step.parsed ? (
              <span className="dim" style={{ fontSize: 11 }}>{t.fcStepUnparsed}</span>
            ) : (
              step.unlocks.map((unlock, i) => (
                <span key={i} className="monoSmall">
                  {unlockLabel(unlock.kind, channel.initiator, t)}
                  {unlock.amount != null ? ` · ${formatChannelAmount(unlock.amount, channel.isUdt)}` : ''}
                  {unlock.htlc ? ` · ${shorten(unlock.htlc.paymentHash, 10, 6)}` : ''}
                </span>
              ))
            )}
          </div>
        </div>
      ))}
      {report.liveCell ? (
        <div className="smallNote">
          {t.fcLiveCell}: <CopyHash value={report.liveCell.txHash} left={12} right={10} />:{report.liveCell.index}
          {' · '}
          {formatChannelAmount(report.liveCell.capacity, false)}
        </div>
      ) : null}
    </div>
  )
}

function ForceCloseMonitorRow({
  row,
  now,
  busy,
  expanded,
  onToggle,
  onCheck,
  onTrace,
}: {
  row: ForceCloseRow
  now: number
  busy: boolean
  expanded: boolean
  onToggle: () => void
  onCheck: () => void
  onTrace: () => void
}) {
  const t = useT()
  const { channel, check, assessment } = row
  const report = check?.report ?? null
  const hasDetails = report != null && (report.steps.length > 0 || report.liveCell != null)
  return (
    <>
      <tr style={severityRowStyle(assessment.severity)}>
        <td>
          <span className={severityPillClass(assessment.severity)}>{t.tlcSeverityLabels[assessment.severity]}</span>
        </td>
        <td style={{ fontWeight: 600 }}>{channel.nodeName}</td>
        <td>
          <div style={{ display: 'grid', gap: 2 }}>
            <CopyHash value={channel.channelId} />
            <span className="dim" style={{ fontSize: 10 }}>
              {channel.stateName}
              {channel.stateFlags.length ? ` · ${channel.stateFlags.join('|')}` : ''}
            </span>
          </div>
        </td>
        <td>{t.fcInitiatorLabels[channel.initiator ?? 'unknown']}</td>
        <td>
          <div style={{ display: 'grid', gap: 4 }}>
            <span style={{ fontWeight: 600, color: severityColor(assessment.ownSeverity) }}>
              {t.fcResultLabels[assessment.result]}
            </span>
            {assessment.notes.length ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {assessment.notes.map((note) => (
                  <span
                    key={note}
                    className={note === 'tlcDanger' ? 'pill pillBad' : note === 'flagLagging' ? 'pill' : 'pill pillWarn'}
                    style={{ padding: '1px 6px', fontSize: 10 }}
                  >
                    {t.fcNoteLabels[note]}
                  </span>
                ))}
              </div>
            ) : null}
            {check?.error ? (
              <span className="smallNote" style={{ color: 'var(--bad)' }}>{check.error}</span>
            ) : null}
            {check && check.checkedAt > 0 ? (
              <span className="dim" style={{ fontSize: 10 }}>{t.fcCheckedAt(new Date(check.checkedAt).toLocaleString())}</span>
            ) : null}
          </div>
        </td>
        <td>
          {report?.commitmentTxHash ? (
            <div style={{ display: 'grid', gap: 2 }}>
              <CopyHash value={report.commitmentTxHash} />
              <span className="dim" style={{ fontSize: 10 }}>
                {report.commitmentTimestamp != null
                  ? new Date(report.commitmentTimestamp).toLocaleString()
                  : t.fcTxStatus(report.commitmentTxStatus ?? '—')}
              </span>
            </div>
          ) : channel.knownCommitmentTxHash ? (
            <CopyHash value={channel.knownCommitmentTxHash} />
          ) : (
            <span className="dim">—</span>
          )}
        </td>
        <td>
          {assessment.claimableAt != null ? (
            <div style={{ display: 'grid', gap: 2 }}>
              <span className="monoSmall">{new Date(assessment.claimableAt).toLocaleString()}</span>
              {report?.status === 'settling' ? (
                <span className="dim" style={{ fontSize: 10 }}>{relativeClaimable(t, assessment.claimableAt, now)}</span>
              ) : null}
            </div>
          ) : (
            <span className="dim">—</span>
          )}
        </td>
        <td>
          <ForceCloseRemaining row={row} />
        </td>
        <td>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              className="btn btnGhost"
              style={SMALL_BUTTON_STYLE}
              onClick={onCheck}
              disabled={busy || !channel.outpoint || !channel.chainHash}
            >
              {check ? t.fcRecheck : t.fcCheck}
            </button>
            <button className="btn btnGhost" style={SMALL_BUTTON_STYLE} onClick={onTrace} disabled={!channel.outpoint}>
              {t.fcTrace}
            </button>
            {hasDetails ? (
              <button className="btn btnGhost" style={SMALL_BUTTON_STYLE} onClick={onToggle}>
                {expanded ? t.fcHideSteps : t.fcShowSteps(report.steps.length)}
              </button>
            ) : null}
          </div>
        </td>
      </tr>
      {expanded && hasDetails ? (
        <tr>
          <td colSpan={9} style={{ background: 'rgba(6,8,14,0.3)' }}>
            <ForceCloseSteps channel={channel} report={report} />
          </td>
        </tr>
      ) : null}
    </>
  )
}

function TlcMonitorView({
  nodesCount,
  onImportBalances,
  scan,
  data,
  inspection,
  now,
  scanState,
  scanProgress,
  checkingCount,
  settings,
  onSettingsChange,
  customCkbRpcUrl,
  onCustomCkbRpcUrlChange,
  onScan,
  onInspect,
  onCheck,
  onTrace,
}: {
  nodesCount: number
  onImportBalances: (samples: BalanceSample[]) => void
  scan: TlcMonitorScan | null
  data: TlcMonitorData | null
  inspection: TlcInspection | null
  now: number
  scanState: TlcScanState
  scanProgress: { completed: number; total: number }
  checkingCount: number
  settings: TlcMonitorSettings
  onSettingsChange: (patch: Partial<TlcMonitorSettings>) => void
  customCkbRpcUrl: string
  onCustomCkbRpcUrlChange: (value: string) => void
  onScan: () => void
  onInspect: () => void
  onCheck: (channels: MonitoredChannel[]) => void
  onTrace: (channel: MonitoredChannel) => void
}) {
  const t = useT()
  const [panel, setPanel] = useState<'payments' | 'raw' | 'closes'>('payments')
  const [tlcFilter, setTlcFilter] = useState<TlcRowFilter>('open')
  const [fcFilter, setFcFilter] = useState<ForceCloseRowFilter>('open')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [windowDraft, setWindowDraft] = useState(() => String(settings.safetyWindowMinutes))
  const [importCount, setImportCount] = useState<number | null>(null)
  const balanceFile = useRef<HTMLInputElement>(null)

  const tlcRows = useMemo(() => filterTlcRows(data?.tlcRows ?? [], tlcFilter), [data, tlcFilter])
  const fcRows = useMemo(
    () => (data?.forceCloseRows ?? []).filter((r) => fcFilter === 'all' || r.assessment.severity !== 'ok'),
    [data, fcFilter],
  )
  const checkableChannels = useMemo(() => scan?.channels.filter(c => checkKeyOf(c)) ?? [], [scan])
  const counts = data?.counts ?? null
  const failedNodes = scan?.nodes.filter((n) => !n.ok) ?? []
  const peerErrors = scan?.nodes.filter(n => n.peerError) ?? []
  const hasCustomChain =
    scan?.nodes.some((n) => n.chainHash != null && detectNetworkByChainHash(n.chainHash) === 'custom') ?? false
  const tlcFilterCounts: Record<TlcRowFilter, number> = {
    attention: (counts?.tlcDanger ?? 0) + (counts?.tlcWarning ?? 0),
    open: counts?.tlcOpen ?? 0,
    offchain: counts?.tlcOffchain ?? 0,
    onchain: counts?.tlcOnchain ?? 0,
    all: data?.tlcRows.length ?? 0,
  }
  const panelCounts = {
    payments: data?.payments.length ?? 0,
    raw: data?.tlcRows.length ?? 0,
    closes: counts?.forceCloseTotal ?? 0,
  }
  const fcFilterCounts: Record<ForceCloseRowFilter, number> = {
    open: counts?.forceCloseOpen ?? 0,
    all: counts?.forceCloseTotal ?? 0,
  }
  const scanPercent = scanProgress.total ? Math.round((scanProgress.completed / scanProgress.total) * 100) : 0
  const scanning = scanState.status === 'scanning'
  const inspecting = scanning && scanState.inspection

  const toggleExpanded = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const changeWindowDraft = (value: string) => {
    setWindowDraft(value)
    const minutes = Number(value)
    if (Number.isFinite(minutes) && minutes > 0) onSettingsChange({ safetyWindowMinutes: minutes })
  }

  return (
    <div className="layout flowMonitor">
      <section className="card flowControls">
        <div className="cardBody">
          <div className="flowControlsRow">
            <div className="flowScanTime" role="status">
              <b>{t.tlcStatNodes} {scan ? scan.nodes.length - failedNodes.length : '—'} / {scan?.nodes.length ?? nodesCount}</b>
              <span>{scanState.status === 'scanning' ? t.tlcScanning(scanProgress.completed, scanProgress.total)
                : scan ? t.tlcLastScan(new Date(scan.scannedAt).toLocaleString()) : t.tlcNotScanned}</span>
            </div>
            <label className="field">
              <span className="label">{t.tlcAutoRescan}</span>
              <select
                className="input"
                value={settings.autoRescanMinutes}
                onChange={(e) => onSettingsChange({ autoRescanMinutes: Number(e.target.value) })}
                style={{ padding: '6px 10px', fontSize: 12, width: 'auto' }}
              >
                {AUTO_RESCAN_OPTIONS.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes > 0 ? t.tlcAutoRescanEvery(minutes) : t.tlcAutoRescanOff}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="label">{t.tlcSafetyWindow}</span>
              <input
                className="input"
                type="number"
                min={1}
                value={windowDraft}
                onChange={(e) => changeWindowDraft(e.target.value)}
                onBlur={() => setWindowDraft(String(settings.safetyWindowMinutes))}
                style={{ padding: '6px 10px', fontSize: 12, width: 120 }}
              />
            </label>
            {hasCustomChain ? (
              <label className="field" style={{ flex: '1 1 280px' }}>
                <span className="label">{t.tlcCustomCkbRpc}</span>
                <input
                  className="input"
                  value={customCkbRpcUrl}
                  disabled={scanning || !!checkingCount}
                  onChange={(e) => onCustomCkbRpcUrlChange(e.target.value)}
                  placeholder={t.ckbRpcUrlPlaceholder}
                  style={{ padding: '6px 10px', fontSize: 12 }}
                />
              </label>
            ) : null}
            <div className="spacer" />
            <button
              className="btn btnGhost"
              onClick={() => onCheck(checkableChannels)}
              disabled={!checkableChannels.length || scanning || !!checkingCount}
            >
              {t.tlcCheckOnchainAll}
            </button>
            <button className="btn btnGhost" onClick={onScan} disabled={!nodesCount || scanning || !!checkingCount}>
              {t.tlcScanAll}
            </button>
            <button className="btn" disabled={!nodesCount || scanning || !!checkingCount} title={t.inspection.hint}
              onClick={() => { setPanel('payments'); onInspect() }}>
              {inspecting ? t.inspection.running : t.inspection.run}
            </button>
          </div>
          <details className="flowRules">
            <summary>{t.flow.settings}</summary>
            <div>{t.inspection.hint}</div>
            <div>{t.tlcMonitorHint} {t.flow.explanation}</div>
            <div>{t.tlcThresholdNote(settings.safetyWindowMinutes, WARNING_LEAD_MS / 60_000, CLAIM_GRACE_MS / 60_000)}</div>
            <div>{t.flow.balanceImportHint}</div>
            <div>
              <input ref={balanceFile} hidden type="file" accept=".json,application/json" onChange={async e => {
                const file = e.target.files?.[0]
                if (!file) return
                e.target.value = ''
                try {
                  const samples = parseBalanceCache(await file.text(), Date.now())
                  onImportBalances(samples)
                  setImportCount(samples.length)
                } catch {
                  setImportCount(-1)
                }
              }} />
              <button className="btn btnGhost" style={SMALL_BUTTON_STYLE} disabled={scanning || !!checkingCount}
                onClick={() => balanceFile.current?.click()}>{t.flow.importBalances}</button>
              <span role="status">{importCount == null ? '' : ' ' + t.flow.balanceImportResult(importCount)}</span>
            </div>
          </details>
          {scanning && !checkingCount ? (
            <div>
              <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
                {t.scanProgress}{scanProgress.completed}/{scanProgress.total} ({scanPercent}%)
              </div>
              <div
                style={{
                  width: '100%',
                  height: 8,
                  borderRadius: 999,
                  background: 'rgba(255,255,255,0.06)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${scanPercent}%`,
                    height: '100%',
                    background: 'linear-gradient(90deg, rgba(124,255,214,0.9), rgba(138,125,255,0.9))',
                    transition: 'width 160ms ease',
                  }}
                />
              </div>
            </div>
          ) : null}
          {checkingCount > 0 ? (
            <div className="muted" style={{ fontSize: 11 }}>{t.tlcCheckingOnchain(checkingCount)}</div>
          ) : null}
          {scanState.status === 'error' ? (
            <div className="dangerRow">
              <div>
                <div style={{ fontWeight: 600, fontSize: 12 }}>{t.scanFailed}</div>
                <div className="smallNote">{scanState.error}</div>
              </div>
            </div>
          ) : null}
          {peerErrors.length > 0 && (
            <div className="smallNote" role="status">{t.flow.peerError} · {peerErrors.map(n => n.nodeName).join(', ')}</div>
          )}
          {failedNodes.length ? (
            <div className="dangerRow">
              <div style={{ display: 'grid', gap: 4 }}>
                <div style={{ fontWeight: 600, fontSize: 12 }}>{t.tlcNodeFailed}</div>
                {failedNodes.map((n) => (
                  <div key={n.nodeId} className="smallNote">
                    {n.nodeName}: {n.error}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </section>
      <div className="flowPanels">
        {(['payments', 'raw', 'closes'] as const).map(name => (
          <button key={name} aria-pressed={panel === name} onClick={() => setPanel(name)}>
            {t.flow[name]}
            <b>{panelCounts[name]}</b>
            {name === 'closes' && !!counts?.forceCloseAttention && <span className="pill pillWarn">{t.tlcStatAttention} {counts.forceCloseAttention}</span>}
          </button>
        ))}
        {!!counts?.unclaimedChannels && <span className="flowUnclaimed">
          {t.tlcStatUnclaimed} {formatCkbBalance(counts.unclaimedShannons)} CKB · {t.tlcStatUnclaimedSplit(counts.unclaimedChannels)}
        </span>}
      </div>
      <div hidden={panel !== 'payments'}>
        {data ? (
          <PaymentFlows payments={data.payments} onCheck={onCheck} onTrace={onTrace} inspection={inspection}
            showInspection={!!scanState.inspection} checking={scanning || !!checkingCount}
            onCloses={() => { setFcFilter('all'); setPanel('closes') }} />
        ) : (
          <div className="flowEmpty">
            {!nodesCount ? t.noNodesHint : scanState.status === 'scanning'
              ? t.tlcScanning(scanProgress.completed, scanProgress.total) : t.tlcNotScanned}
          </div>
        )}
      </div>

      {panel === 'raw' && (
        <section className="card">
          <div className="cardHeader">
            <div className="cardTitle">{t.tlcTableTitle}</div>
            {counts && <span className="smallNote">{t.tlcStatDanger} {counts.tlcDanger} · {t.tlcStatOpenTlcs} {counts.tlcOpen} · {t.tlcStatOpenSplit(counts.tlcOffchain, counts.tlcOnchain)}</span>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {TLC_ROW_FILTERS.map((filter) => (
                <button
                  key={filter}
                  className={tlcFilter === filter ? 'btn' : 'btn btnGhost'}
                  style={SMALL_BUTTON_STYLE}
                  onClick={() => setTlcFilter(filter)}
                >
                  {t.tlcFilterLabels[filter]} ({tlcFilterCounts[filter]})
                </button>
              ))}
            </div>
          </div>
          <div className="cardBody">
            {tlcRows.length ? (
              <div style={{ maxHeight: 560, overflow: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t.tlcColLevel}</th>
                      <th>{t.tlcColNode}</th>
                      <th>{t.tlcColChannel}</th>
                      <th>{t.tlcColTlc}</th>
                      <th>{t.tlcColAmount}</th>
                      <th>{t.tlcColExpiry}</th>
                      <th>{t.tlcColLocation}</th>
                      <th>{t.tlcColAssessment}</th>
                      <th>{t.tlcColPaymentHash}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tlcRows.slice(0, TLC_ROWS_LIMIT).map((row) => (
                      <TlcMonitorTlcRow key={row.tlc.key} row={row} now={now} />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="muted">{data ? t.tlcEmpty : t.tlcNotScanned}</div>
            )}
            {tlcRows.length > TLC_ROWS_LIMIT ? (
              <div className="smallNote" style={{ marginTop: 8 }}>
                {t.tlcRowsTruncated(TLC_ROWS_LIMIT, tlcRows.length)}
              </div>
            ) : null}
          </div>
        </section>
      )}

      {panel === 'closes' && (
        <section className="card">
          <div className="cardHeader">
            <div className="cardTitle">{t.fcTableTitle}</div>
            {counts && <span className="smallNote">{t.tlcStatUnclaimed} {formatCkbBalance(counts.unclaimedShannons)} CKB · {t.tlcStatUnclaimedSplit(counts.unclaimedChannels)}</span>}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {FORCE_CLOSE_ROW_FILTERS.map((filter) => (
                <button
                  key={filter}
                  className={fcFilter === filter ? 'btn' : 'btn btnGhost'}
                  style={SMALL_BUTTON_STYLE}
                  onClick={() => setFcFilter(filter)}
                >
                  {t.fcFilterLabels[filter]} ({fcFilterCounts[filter]})
                </button>
              ))}
            </div>
          </div>
          <div className="cardBody">
            {fcRows.length ? (
              <div style={{ maxHeight: 640, overflow: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t.tlcColLevel}</th>
                      <th>{t.tlcColNode}</th>
                      <th>{t.tlcColChannel}</th>
                      <th>{t.fcColInitiator}</th>
                      <th>{t.fcColResult}</th>
                      <th>{t.fcColCommitment}</th>
                      <th>{t.fcColClaimable}</th>
                      <th>{t.fcColRemaining}</th>
                      <th>{t.fcColActions}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fcRows.slice(0, FORCE_CLOSE_ROWS_LIMIT).map((row) => (
                      <ForceCloseMonitorRow
                        key={row.channel.key}
                        row={row}
                        now={now}
                        busy={scanning || !!checkingCount}
                        expanded={expanded.has(row.channel.key)}
                        onToggle={() => toggleExpanded(row.channel.key)}
                        onCheck={() => onCheck([row.channel])}
                        onTrace={() => onTrace(row.channel)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="muted">{data ? t.fcEmpty : t.tlcNotScanned}</div>
            )}
            {fcRows.length > FORCE_CLOSE_ROWS_LIMIT ? (
              <div className="smallNote" style={{ marginTop: 8 }}>
                {t.tlcRowsTruncated(FORCE_CLOSE_ROWS_LIMIT, fcRows.length)}
              </div>
            ) : null}
          </div>
        </section>
      )}
    </div>
  )
}

export default App
