# fiber-nodes-monits 技术文档

本文面向开发者，介绍 Fiber 多节点监控面板的整体架构、主要数据流与关键实现点，便于二次开发和排查问题。

## 架构总览

- 前端：React + TypeScript 单页应用
  - 入口：`src/main.tsx`
  - 主界面与逻辑：`src/App.tsx`
  - 工具库：`src/lib/*.ts`
- 后端代理：Node.js + tsx
  - 开发环境入口：`server/dev.ts`
  - 生产环境入口：`server/prod.ts`
  - JSON-RPC 代理：`server/rpcProxy.ts`
- 构建工具：Vite（使用 rolldown-vite 作为打包器）

运行时数据流（简化）：

1. 用户在前端配置多个 Fiber 节点（名称、RPC URL、可选 token）
2. 节点信息持久化在浏览器 `localStorage`
3. 前端通过 `callFiberRpc`（封装在 `src/lib/rpc.ts`）对 `/api/rpc` 发起 HTTP 请求
4. Node 端 `rpcProxy.ts` 接收请求，将其转换为 JSON-RPC 2.0 请求转发到真正的 Fiber 节点
5. Fiber 节点返回 JSON-RPC 响应，经代理透传给前端
6. 前端渲染多节点概览、单节点详情、Payment Hash 视图、TLC 监控、RPC 调试结果等

## 主要模块

### src/App.tsx

单页应用的核心组件，包含：

- 节点管理：左侧节点列表、添加 / 删除 / 批量导入
- 顶部导航：Dashboard、Payment Hash、Channel Outpoint、**TLC 监控**、RPC 调试、**Commitment Lock**（链上 commitment）、**Node Control**、网络拓扑（Topology）等视图切换
- Dashboard：
  - 概览（Overview）表格
  - 选中节点详情（Node Details，含 `Payments (list_payments)` 与 `src/components/InvoicesCard.tsx` 提供的 `Invoices (list_invoices)`）
- Payment Hash 视图：跨节点扫描 `list_channels.pending_tlcs`
- Channel Outpoint 视图：跨节点扫描 `list_channels`，按 `channel_outpoint` 匹配（可部分匹配）
- TLC 监控：模块级组件 `TlcMonitorView`（默认支付视图 `src/components/PaymentFlows.tsx`，明细行组件 `TlcMonitorTlcRow`、`ForceCloseMonitorRow`），跨节点扫描未结 TLC 与强制关闭 channel；数据模型与判定在 `src/lib/tlcMonitor.ts`，链上追踪在 `src/lib/ckb.ts` 的 `traceCommitmentSettlement`
- RPC 调试视图：手动调用任意 Fiber JSON-RPC 方法
- Commitment Lock：`App.tsx` 内的 `CommitmentTraceView`，依赖 `src/lib/ckb.ts` 调 CKB RPC 与本地解析 / 追踪逻辑
- Node Control：选中节点后的分标签快捷 RPC 表单（`connect_peer`、`open_channel` 等）
- 网络拓扑：`src/components/NetworkTopology.tsx`（见下节）
- 国际化：`src/lib/i18n.ts`（`zh` / `en`，`I18nContext` + `useT`）

关键状态（部分）：

- `nodes: MonitoredNode[]`：当前配置的监控节点
- `summaries: Record<string, NodeSummary>`：每个节点的概览信息
- `details: NodeDetails | null`：当前选中节点的详情（node_info / peers / channels / graph_*）
- `viewMode`：当前界面模式（含 `dashboard`、`paymentSearch`、`channelOutpointSearch`、`tlcMonitor`、`rpcDebug`、`commitmentTrace`、`nodeControl`、`networkTopology` 等）
- `autoRefresh`：节点详情自动刷新标志（当前为常量 `true`，无可切换 UI）
- `paymentSearch*` 系列 state：Payment Hash 扫描的查询、进度与结果
- `overviewRefresh*` 系列 state：点击「刷新概览」时的进度与状态
- `channelOutpointSearch*`：Channel Outpoint 跨节点扫描的查询、进度与结果
- TLC 监控：`tlcScan` / `tlcScanState` / `tlcScanProgress`（节点扫描结果与进度）、`tlcChecks`（链上检查结果，键为 `chain_hash|funding outpoint`）、`tlcSettings`（安全窗口、自动重扫）、`tlcNow`（判定所用的当前时间，每 30 秒更新）、`tlcCustomCkbRpcUrl`；`tlcFirstSeenRef` 记录每个 TLC 首次被扫描到的时间（仅内存，刷新页面后重置）
- Commitment Lock：`ctNetwork` / `ctTxHash` / `ctTraceState` / `ctTraceItems` 等与 CKB 追踪相关的 state
- Node Control：`ncNodeInfo*` 及分标签表单 state（随选中节点拉取 `node_info` 等）

### src/lib/i18n.ts

- `Lang = 'zh' | 'en'`，默认 `zh`；持久化键 `fiber-nodes-monits:lang`
- `translations` 对象、`I18nContext`、`useT()`：组件内取文案
- 侧边栏按钮切换语言并 `saveLang`

### src/lib/rpc.ts

封装前端调用代理 `/api/rpc` 的逻辑：

- 接口：`callFiberRpc<T>(node: MonitoredNode, method: string, params?: unknown): Promise<T>`
- 主要职责：
  - 根据节点配置构造请求体（url / token）
  - 标准 JSON-RPC 2.0 请求包装（`jsonrpc` / `id` / `method` / `params`）
  - 处理 HTTP 错误、JSON 解析错误以及 JSON-RPC `error` 字段
  - 返回强类型 `result` 数据

前端所有与 Fiber 节点的交互，最终都通过此函数完成。

### src/lib/storage.ts

封装节点列表在浏览器 `localStorage` 中的持久化逻辑：

- `loadNodes(): MonitoredNode[]`：应用启动时读取历史配置
- `saveNodes(nodes: MonitoredNode[])`：节点列表变更时写回

通过统一封装，避免在组件内直接操作 `localStorage`。

### src/components/NetworkTopology.tsx

基于 **当前侧边栏选中的监控节点** 作为 RPC 数据源，分页调用 `graph_nodes` / `graph_channels`（`limit` 如 `0x64`，用 `after`/`last_cursor` 翻页直至结束），在 SVG 上用 D3 力导向布局绘制拓扑。

要点：

- 同一对节点间的多条通道在图上可**合并为一条边**（虚线表示多条）；内部结构体 `MergedLink` 保留 `underlying: TopoLink[]`，用于详情展示
- **可见边**使用较细描边且 `pointer-events: none`；在**节点图层下方**增加透明宽线作为点击命中区，避免遮挡节点拖拽与点击
- **点击节点**：设置 `selectedTopoNode`，右侧展示节点详情面板
- **点击边**：清空节点选中，设置 `selectedChannelEdge`（含两端 `node_id` 与 `underlying` 通道列表）；右侧面板按条展示 `channel_outpoint`、容量、CKB/UDT、费率，并从原始 `graph_channels` 映射中补充 `fee_rate_of_node1` / `fee_rate_of_node2`、UDT type script 等
- 节点详情与通道详情互斥；切换 CKB/UDT 筛选时会清空通道选中状态

样式见 `NetworkTopology.css`（含 `.topoChannelBlock` 等）。

### src/lib/invoices.ts 与 src/components/InvoicesCard.tsx

- `src/lib/invoices.ts` 封装 Fiber `list_invoices` RPC 的参数构造（`buildListInvoicesParams`：十六进制 `u64`/`u128` 编码、状态去重且禁止空数组、时间区间校验、`limit` 1–500 校验、32 字节 `after` 校验与可选 `tenant_id`）、`GetInvoiceResult` / `CkbInvoice` / `Attribute` 解析（使用 `BigInt` 保留 `u128` 金额精度）以及遵循规范的跨空页游标续扫（`scanInvoices`：即使过滤导致某页返回空数组，只要 `last_cursor` 非空仍沿用相同筛选继续传 `after` 直至 `last_cursor` 为 `null`）。
- `src/components/InvoicesCard.tsx` 在 Dashboard 单节点详情中展示 `Invoices (list_invoices)` 卡片，支持状态多选与 `Open + Received` 挂起预设、高级筛选（创建时间起止与 `tenant_id`）、行展开查看全部属性、空页续扫与自动查找下一批匹配。
- `src/App.tsx` 的 RPC 调试预设、Node Control（`list_invoices` 表单与结果页一键回填 `last_cursor`）以及只读 CLI `./fiber-monitor invoices` 均复用 `src/lib/invoices.ts`。

### src/lib/format.ts

展示层相关的格式化工具函数，例如：

- 将十六进制数量转换为可读金额
- 将毫秒时间戳转换为本地时间字符串
- 将长字符串（node_id / channel_id / hash 等）压缩为短标签

这些函数仅负责“如何展示”，不修改业务数据。

### src/lib/ckb.ts

CKB 链交互与 **LN commitment** 解析 / 追踪：

- `callCkbRpc`：通过 **`POST /api/rpc`** 将请求转到 body 中的 CKB `url`（与 Fiber 共用同一代理，不依赖 Fiber token）
- `parseCommitmentInput` 是 Commitment Lock 追踪、手动解析和 TLC 结算巡检共用的解码入口。页面上的 V1、V2 表示 Witness 格式，锁参数里的 commitment 编号按大端读取。
  - [旧版 V1](https://github.com/nervosnetwork/fiber-scripts/blob/ba2c0e3d80c26a5b986977ec05ee06942e4682b7/contracts/commitment-lock/src/main.rs#L142-L157) 的锁参数为 36 或 56 字节，Witness 只有一个 unlock type。V2 使用 unlock count，按[合约的 HTLC 布局](https://github.com/nervosnetwork/fiber-scripts/blob/7d112d9c51e047a7e5bbaa7ea7f7fec3c28bae71/contracts/commitment-lock/src/main.rs#L83-L113)从被花费的锁参数选择哈希长度，显式传给 `parseWitnessV2`。
  - 57 字节锁参数对应 85 字节 HTLC，Payment Hash 仅含前 20 字节。58 字节锁参数且 `args[57] == 0x01` 对应 97 字节 HTLC，含完整 32 字节 Payment Hash。`args[56]` 是独立的结算标记，`args[28..36]` 是大端 commitment 编号。
  - 未知功能字节、数据截断、字段越界和多余字节都会导致解析失败。追踪展示错误，TLC 巡检将该步骤标为 `parsed: false`。测试网区块 23285381 的回归样本位于 `tests/fixtures/commitment-lock-testnet.json`。
- `traceCommitmentSettlement(rpcUrl, commitmentCodeHash, fundingOutPoint, knownCommitmentTxHash, previous?)`：供 TLC 监控使用，返回 `CommitmentSettlementReport`
  - funding cell 仍未花费 → `fundingLive`（同时查询已知 commitment 交易的状态，`unknown` / `rejected` 视为丢失）；找不到已确认的 funding 交易 → `fundingUnknown`
  - 花费 funding 的交易没有 commitment lock 输出 → `cooperative`
  - 否则从 commitment cell 开始逐步查找花费交易并解析 witness，记录每一步的解锁内容（HTLC preimage / 超时、local / remote 余额）、区块时间和剩余未领取部分；commitment cell 仍为 live → `settling`，链上不再有 commitment lock 输出 → `settled`，遇到 revocation → `revoked`，找不到花费交易 → `untraceable`，最多追 32 步（超出时 `truncated`）
  - `delayMs` 由 commitment lock args 中的 delay epoch 换算（1 epoch 按 4 小时计）；可领取时间 = commitment 区块时间 + `delayMs`
  - witness 字段是槽位，不是监控节点身份：第一项 `settlement_remote_amount`（`0xFE`）属广播方，第二项 `settlement_local_amount`（`0xFF`）属另一方。[Fiber v0.10.1 写入顺序](https://github.com/nervosnetwork/fiber/blob/d9b6bbd74faf5b168244e3ddea5b6762a04e0a71/crates/fiber-types/src/watchtower.rs#L99-L107)与[领取本方余额时的类型选择](https://github.com/nervosnetwork/fiber/blob/d9b6bbd74faf5b168244e3ddea5b6762a04e0a71/crates/fiber-lib/src/watchtower/actor.rs#L1563-L1572)相互印证。缓存的链上报告保留槽位原值，不存节点视角。commitment code hash 传空字符串时按 lock args 长度（57 / 58 字节）识别 commitment 输出
  - 传入上次的 `settling` 报告时，若其 live cell 仍未花费，只用 1 次 `get_live_cell` 就直接返回旧报告
- `resolveNetworkConfig`：内置 testnet / mainnet 默认 RPC 与默认 commitment code hash；支持 custom RPC + 自定义 code hash

### 只读 CLI 和共享扫描

`./fiber-monitor check` 和网页的每轮扫描共用 `checkFunding`、`buildTlcMonitorData` 和 `inspectTlcSafety`。链上请求完成后，`inspectTlcSafety` 统一计算节点结论、覆盖范围、支付风险和待核实项。网页按完整 Payment Hash 取本次巡检中最高的发现级别，未发现问题的支付沿用自身状态。数据完整性独立计算，节点失败不会掩盖另一节点的风险。

巡检在现有支付和强关判定上检查未结 TLC 的对端连接、通道启用配置、转发到期顺序、CKB 出入金额和链上未匹配的 HTLC。转发未匹配但已有出站退款凭据时，保留原始支付记录，不重复提示疑似亏损。节点未返回的历史支付不在巡检范围内。

- `fiber-monitor` 使用项目的 tsx 加载 `cli/main.ts`。`cli/options.ts` 解析节点、筛选和阈值，`cli/rpc.ts` 直连 Fiber 与 CKB，`cli/report.ts` 生成版本化 JSON。参见 [命令示例和退出码](README.md#agent-只读-cli)。
- `src/lib/monitorScan.ts` 包含 `runWithConcurrency`、`fetchNodeSummary` 和 `scanTlcNodes`。网页默认通过 `callFiberRpc` 调用代理，CLI 注入有超时的直接传输函数。两者复用节点归一化和同链对端名称匹配。节点并发为 10，链上追踪并发为 4。
- `traceCommitmentSettlement` 既接受网页 RPC URL，也接受 CLI 注入的 CKB 调用函数。CLI 对同链同一 funding outpoint 仅追踪一次。精确支付查询保留命中通道及其引用通道的全部 TLC 用于检查唯一性，报告只输出指定支付组。判定和筛选共用 `buildTlcMonitorData`、`matchesPaymentFilter` 和 `settlementOutcome`。
- `npm test` 同时运行风险判定单元测试和本地模拟 RPC 的 CLI 子进程测试。

### GitHub Actions 与 Discord

[巡检工作流](.github/workflows/fiber-tlc-inspection.yml) 每 4 小时运行一次，也可手动触发。[配置方法](README.md#github-actions-巡检与-discord-通知)中列出各个 Secret 名称。安装依赖时不注入这些值。巡检步骤接收节点、CKB 配置和私有余额缓存路径，运行 `check --fail-on warning --evidence`，将 JSON 写到 `RUNNER_TEMP` 下的私有临时文件。

归档步骤先用 gzip 压缩每次快照，再用独立的 32 字节密钥进行 AES-256-GCM 加密。文件依次包含版本头、随机 12 字节 nonce、16 字节认证标签和密文。仅上传本次加密文件，保留 30 天。离线 `history` 命令在认证通过后才解压。

在 main 上，`cli/restoreBalances.ts` 在节点巡检前用 Actions 只读权限和归档密钥恢复上一份完整报告的余额样本。对仍未核实、出站通道已结算的退款，额外按出站到期时间前后 16 小时选取最多 12 个归档，限时 60 秒。只读取最近 30 天的归档。余额缓存写入权限 0600 的临时文件，巡检退出时删除。节点步骤不接收归档密钥。恢复失败时继续检查并保留未核实退款的告警。

通知步骤使用 `!cancelled()`，巡检返回非零退出码后仍执行。Node.js 24 直接运行 `cli/discord.ts`，读取并删除临时报告。消息按完整 Payment Hash 合并问题，使用 `cli/discordPayments.ts` 显示两端 TLC 状态及链上结果。跨节点连线要求双方互指、链与通道一致、资金来源 outpoint 和 TLC 编号一致，且前后关系唯一。无法唯一拼接时分别展示。仅待核实不提醒用户。收付不一致优先展示，资金风险、巡检不完整、执行或归档异常每轮均提醒指定用户。每条最多 2,000 字符，在明细之间分页，仅首条允许提醒。

`inspectTlcSafety` 在警告中标记两类 `nodeStatus`。确认协商关闭、等待确认状态滞后、无 TLC 或转发引用且双向锁定为零时标记 `closingLag`。就绪通道 funding 存活、对端断连且该活动 TLC 无独立预警、同节点同链同支付无已付凭据时标记 `peerOffline`。网页与 Discord 通过 `summarizeInspection` 区分节点状态和资金风险，CLI 的本轮 `warning` 和退出码 4 保持不变。

仅对上述节点状态，`cli/discordHistory.ts` 核对 main 上最近一轮结束的巡检、该次尝试的「发送 Discord 巡检结果」步骤和对应加密归档。上一轮未送达、报告不完整或无法比对时保留提醒。按节点、链、通道和 funding outpoint 匹配，另核对关闭交易或完整支付哈希、方向、TLC 编号、金额、到期和转发引用。进入提前预警窗口、安全窗口或到期时视为升级。只有持续异常且无其他需提醒事项时才取消本轮提醒，恢复后复发会重新提醒。比较结果仅写入本轮通知，历史数据不改变本轮资金判定。

工作流记录 CLI 原始退出码。退出码 4 由通知步骤比对历史后决定是否让工作流失败，其他非零码直接失败。Discord 全部分页投递完成才写出 `alert`。需要提醒或缺少投递结果时工作流失败。

归档步骤先加密本轮快照，再用 `cli/discordHistory.ts` 补充通知。脚本通过 `actions: read` 和 GitHub CLI 从新到旧查看最近两页归档，每页 100 项，仅使用 main 的加密巡检文件，查找时间预算为 75 秒。按完整 Payment Hash、节点、链、方向、通道、funding outpoint、TLC 编号与反向转发引用核实历史记录。匹配结果仅写入临时报告，查空后的展示字段不进入新归档，不参与风险判定。历史不可用时仍发送本轮结果。通知步骤不接收归档密钥或节点令牌。

配对转发仅在两端都满足以下条件时判定为 `cooperativeClosed`。两个独立通道均为 `Closed` 且仅带 `COOPERATIVE` 标志，两侧 TLC 均确认移除且两条通道的收发 TLC 锁定余额均为零。本次扫描还须确认两笔 funding 均已由协商关闭交易花费。该结论不推断收款或退款，单侧收付结果仍保留 `unknown`。

`forwardingCandidates` 在同一链上按引用通道的 funding outpoint 和规范化 TLC ID 汇总转发引用。

单侧引用对应的 TLC 查询为空时，`tlcLookupEmpty` 表示默认已处理。节点必须成功返回完整通道列表，引用唯一，可见侧已确认移除。目标通道可包含其他支付，但不能有相同 TLC ID、同一 Payment Hash 或指回原记录的 TLC。两端须有本轮有效的链上检查，匹配该哈希的 HTLC、解锁凭据或无法解释的同方向链下锁定余额都阻止这一判定。保留缺失侧为 `null` 和实际收付结果 `unknown`。`counts.emptyTlcPayments` 按 Payment Hash 去重，网页及 Discord 单独展示，巡检不因此新增发现。

两个节点同时引用同一条已清理的中间 TLC 时，仅接受唯一的入站和出站引用，完整支付哈希及中间通道 ID 必须一致。三条通道必须是不同的 CKB 通道，入站金额不得小于出站且到期更晚。入站须确认移除，上游和中间通道均为 `ChannelReady` 且双向锁定余额为零，中间双方均未返回任何 TLC。

两个节点须互认公钥且通道数据完整。`confirmClearedForward` 要求本轮上游和中间 funding 均存活，末端强关已结算且有唯一的超时退款凭据。上一跳标为 `forwardingEnded`，通过 `nextHopRefund` 引用末端交易。末端标为 `outboundRefund`。保留原始 TLC 和单侧收付结果，其他转发及独立告警仍单独判定。

对唯一配对的转发，两条独立通道均为 `ChannelReady`、本轮 funding 检查均为 `fundingLive`、双向 TLC 锁定余额均为零且两侧都已 `RemoveAckConfirmed` 时，标为 `offchainCompleted`。两侧收付结果仍为 `unknown`。这条规则和下方的 `endsRefunded` 都要求资产类别一致、入站金额不小于出站金额且到期更晚。

上游已退款且中间 TLC 仍可见时，`correlateRefunds` 按跨节点凭据关联下一跳。相邻节点须互认公钥，共享同一链、funding outpoint、通道 ID，且双方已确认移除的 TLC 的 ID、完整支付哈希、金额、资产类别和到期时间一致。中间通道本轮 funding 必须存活。过期或冲突证据不能降低风险级别。

`removedDownstreamPath` 从已确认链上超时退款的入站开始，逐跳核对本次扫描可见的下游转发。每跳的入站金额不得低于出站，入站到期更晚，资产类别一致。下游 TLC 必须处于 `RemoveAckConfirmed`，通道为 `ChannelReady`，本轮确认 funding 存活。各方向相关的锁定余额须与其他支付的活动 TLC 金额之和相等，共享通道两侧须一致。已监控对端缺少对应记录、重复路径、数据不完整或同链同哈希已有出站付款凭据时，不应用该提示。

整条可见路径通过后，首跳标为 `upstreamRefundRemoved`，后续跳标为 `downstreamRemoved`，级别均为 `info`。后续跳的 `refundOrigin` 指向首跳的上游退款交易。保留每笔链下 TLC 的实际收付结果为 `unknown`。网页和 Discord 通过 `counts.upstreamRefundRemovedPayments` 按 Payment Hash 计一次提示，不加入 `findings`。此判定使用当前快照和链上凭据，不依赖历史通道余额变化。

当下游已强关，`upstreamRefundSettled` 单独核对直接出站 CKB。使用节点名称、链、funding outpoint、通道 ID、完整 Payment Hash、出站 TLC ID、金额、到期时间和反向引用匹配同一笔转发。`balanceHistory` 在 30 天内保留最后一次 `Committed` 与第一次 `RemoveAckConfirmed` 的就绪通道快照，两次 funding 均须存活。要求出站锁定从整笔金额降至零、入站锁定为零、双方余额与当前记录一致，并且移除早于强关。

`balanceClaims` 要求完整结算路径无 HTLC、无撤销、无剩余 Cell。根据强关发起方映射双方余额，逐步核对 Witness 中余额和领取金额，双方各领取一次。按 shannon 精确比较，双方领取额与各自通道余额的差额须为相同的正整数 CKB 预留额。该检查使用扣除交易费前的名义余额。额外同链同哈希 TLC、未结锁定、原像领取或证据冲突均阻止降级。核对通过后 `settledBalance` 记录两次快照时间、双方余额、领取金额和本方领取交易，不生成单笔 TLC 的退款凭据。

若末端出站记录被清理，`buildPaymentGroups` 会先判定单侧的 `tlcLookupEmpty`，再关联跨节点退款。末端中转节点须仍有唯一匹配、已确认移除的入站 TLC。所引用的出站通道须独立、就绪且 funding 存活，不能有其他节点视图或受监控对端。出站锁定余额必须存在，并与其他支付的活动 TLC 之和一致。通过时首跳保留 `upstreamRefundRemoved`，末端保留 `tlcLookupEmpty` 和 `outbound: null`，并通过 `refundOrigin` 引用首跳退款。此类末端不重复计入 `counts.emptyTlcPayments`。未查询到通道、RPC 失败、余额不符和付款凭据仍按原规则处理。

两端强关交易均已确认，且中间通道出站与对端入站锁定余额相同、双方均能用其他支付的活动 TLC 完全解释该余额时，上一跳标为 `endsRefunded`，下一跳保留 `outboundRefund`。中间 TLC 没有本地退款凭据，历史收付结果仍为 `unknown`。余额缺失或无法核实时保留 `nextHopRefund` 待核实。网页、CLI 与 CI 均按 Payment Hash 分别统计正常标记，同一哈希下的其他转发仍独立判定。

普通提示使用本轮有效的链上检查和可配置的到期预警窗口（安全窗口加 `WARNING_LEAD_MS`）。提示保留在 `check --evidence` 数据中，独立于 `findings`，不影响其他告警或巡检完整性。

窗口内或已过期的活动入站 TLC 对端断连时，`peerFundedInbound` 要求节点通道数据完整、通道已启用且 `ChannelReady`、本轮确认 `fundingLive`。两个方向的锁定余额必须可用、与活动 TLC 之和相符，本方出站锁定只能来自其他支付。同节点同链如有同一支付哈希的 HTLC 仍锁定或已凭原像领取，即使 Fiber 已清理对应出站记录也不应用提示。链上匹配同时检查 20 字节哈希前缀和完整哈希。

入站有转发关联时，只有已证实下游超时退款才应用此提示。没有转发关联时，逐条核对同节点同链同哈希的其他记录。可接受金额、到期顺序和资产类别相符的已退款出站，或强关后已进入移除流程的出站。后者必须有完整的已确认结算记录、已领取本方余额且结算过程中未见该笔 HTLC。此判定保留原始链下状态，不通过同哈希推断两条 TLC 存在转发关系。按入站 TLC 计入 `counts.peerFundedInboundDisconnects`，与远未到期的提示互斥。

仅当剩余时间严格大于预警窗口且同节点同链同一支付未见下游原像领取时，适用以下规则。

- `inboundPeerOffline` 对应对端断连、已启用、`ChannelReady` 且 `fundingLive` 的活动入站 TLC，按 TLC 计入 `counts.distantInboundDisconnects`。
- `possibleTlcWait` 仅用于原本会判定为 `settlementNotStarted` 的强关通道。Fiber 与链上均为 `settling`，原始 commitment 已确认且 cell 仍存活，没有第一步结算或剩余余额记录。至少有一笔未移除 TLC，所有未移除项均须活跃、数据有效且尚未进入预警窗口。按通道计入 `counts.possibleTlcWaits`，不推断链上 HTLC 数量及到期时间。

强关结算时，双方余额仍在且存在未到期 HTLC 时显示 `awaitingHtlcs`，已到期出站风险和通道状态冲突独立检查。

消息使用网页的中文判定文本。发送前过滤节点名、校验哈希和通道 ID，只引用允许的 RPC 错误类别。[Discord Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook) 使用 `wait=true` 等待确认，正常摘要禁用所有提醒，异常时通过 [allowed_mentions](https://docs.discord.com/developers/resources/message#allowed-mentions-object) 只允许目标用户。遇到 HTTP 429 且服务端要求等待不超过 30 秒时重试一次。

### src/lib/tlcMonitor.ts

TLC 监控的数据模型与判定逻辑（纯函数，无 React 依赖）：

- `buildMonitoredChannel`：归一化 `list_channels` 的通道状态、对端、启用配置、余额和 TLC。由 `selectTlcChannels` 按节点、链和通道 ID 保留有 TLC 和被转发记录引用的通道，全量扫描另保留所有强关通道
  - Fiber 状态到阶段：`ChannelReady` → `offchain`；`Stale` → `stale`；`ShuttingDown` + `WAITING_COMMITMENT_CONFIRMATION` → `forceClosing`（本方已广播 commitment），否则 `closing`；`Closed` + `UNCOOPERATIVE_*` + `WAITING_ONCHAIN_SETTLEMENT` → `settling`，只有 `UNCOOPERATIVE_*` → `settled`，其他 `Closed` → `closed`
  - 发起方：`UNCOOPERATIVE_REMOTE` → 对方，`UNCOOPERATIVE_LOCAL` 或 `forceClosing` → 本方
  - `channel_outpoint` 兼容对象、`0x…:index` 和 72 位十六进制（index 小端）三种形式
  - 已知 commitment 交易取 `shutdown_transaction_hash`，没有时取 `latest_commitment_transaction_hash`
- `assessTlc`：给每个 TLC 定位置（`TlcPhase`）、级别和原因
  - `settlementOf` 分别核对两端的 witness。按广播方和入站或出站方向确定 offered 位，匹配哈希（20 字节前缀或 32 字节完整值）、金额、到期时间。首步 HTLC、节点记录及解锁交易必须唯一。匹配到链上解锁优先显示领取方式和交易哈希。若匹配的 HTLC 仍在链上剩余列表，则继续监控，不以 RPC 的移除状态判断它已退款
  - 出站 `RemoteRemoved` / `RemoveWaitPrevAck` / `RemoveWaitAck`、入站 `LocalRemoved` 表示节点已处理移除，但未记录最终 ACK；`RemoveAckConfirmed` 才是链下移除已确认。没有相反的链上证据时，移除记录不触发过期告警或计入未结；这不是链上领取凭据，也不改变强关通道的结算阶段
  - 出站或方向未知：链下已过期或进入安全窗口为危险，提前 `WARNING_LEAD_MS`（1h）预警；等待 commitment 确认时过期为危险；链上结算超过 max(过期时间, 可领取时间) 后为警告，再超过安全窗口为危险
  - 入站：同一时间条件仅作提示（出资方是对端），转发关联会按同一节点、链、出站通道、TLC 编号、完整支付哈希核对；存在反向引用时也须一致。用出站金额（不含转发费）、秒级到期时间、广播方对应的方向和 witness 哈希比对。如果能唯一匹配，分别标出下游原像领取或本方超时退款和交易哈希；仅出站退款解除转发警告，入站状态不随之改变。缺失或模糊证据不推断付款结果。过期不标记已解决。commitment 丢失、Stale 和已观察到的移除或链上领取按原规则独立判断
- `assessForceClose`：余额列和领取明细使用同一个节点到 witness 槽位的映射。不明确是哪方强关时仅展示原始槽位。超过 `CLAIM_GRACE_MS`（1h）本方余额仍大于零才计入本方告警与金额；本方为零且对方仍有余额则标为 `peerBalanceUnclaimed`，继续追踪。余额为零且有对应正金额解锁步骤时才标「已领取」
- `pairForwardingLegs` 在同一监控节点、同一链内按通道、标准化后的 TLC 编号和完整支付哈希建立一对一关系。允许任一端提供完整转发引用，对端反向字段如存在必须吻合。缺失、冲突或多义时保留单侧行
- `PaymentRoute.upstreamChannel` 和 `downstreamChannel` 独立于 `inbound` 和 `outbound`。缺少唯一匹配的 TLC 时，可按同一节点、链和转发通道 ID 查找通道，来源为 `forwarding`。通道级状态不能构造收付凭据，通道 ID 不唯一时保留引用并将通道置空
- `buildPaymentGroups` 从全部 TLC 行生成按完整哈希（忽略大小写）聚合的支付视图。缺失或无效的哈希各自单列。同一哈希的重试、分片和不同节点独立判定，组内保留最高告警级别。已付款但上游超时退款排最前，随后是已付款但缺少收款凭据的记录。后者至少为警告，未结入站已过期时为危险。移除与通道结束只说明处理阶段，无法确定付款。金额按各自通道的 CKB 或 UDT 显示，不汇总为实际损失
- `buildTlcMonitorData`：生成排好序的支付组、TLC 行、强制关闭行和统计（危险数、需关注数、链下 / 链上未结 TLC、超时未领取的 CKB 等，UDT channel 不计入 CKB 合计）
- `pruneTlcFirstSeen`：扫描成功的节点上已经消失的 TLC 会从首次出现时间表中删除
- `loadTlcMonitorSettings` / `saveTlcMonitorSettings`：设置持久化在 `localStorage` 的 `fiber-nodes-monits:tlcMonitor`

### server/rpcProxy.ts

Node 端的 Fiber JSON-RPC 代理：

- 暴露 HTTP 接口：`POST /api/rpc`
- 从请求体中读取：
  - `url`：目标 Fiber 节点 RPC 地址
  - `token`：可选 Bearer token
  - `method`：JSON-RPC 方法名
  - `params`：参数
- 构造并转发 JSON-RPC 2.0 请求到目标节点
- 将远端 JSON-RPC 返回的响应作为 HTTP 响应体透传给前端（不区分 Fiber 与 CKB，由 `url` 决定目标）

安全要点：

- 不在服务器端持久化任何节点配置
- token 只在当前请求的 `Authorization` 头中使用

## 关键数据流

### 1. 节点管理

1. 应用初始化时：
   - `nodes` 初始值来自 `loadNodes()`（localStorage）
2. 用户通过「添加监控节点」弹窗新增节点：
   - 生成带 `id` / `createdAt` 的 `MonitoredNode`
   - 插入到 `nodes` state 的头部
   - 同步更新 `selectedNodeId`
3. 批量导入：
   - 将待导入节点映射为 `MonitoredNode`，一次性写入 `nodes`
   - 默认选中新添加的第一个节点
4. `useEffect` 监听 `nodes` 变化：
   - 调用 `saveNodes(nodes)` 写入 localStorage

### 2. 概览刷新（Overview）

入口：左侧侧边栏的「刷新概览」按钮。

1. 点击按钮调用 `pollSummaries`
2. `pollSummaries` 使用 `runWithConcurrency(nodes, 10, fetchNodeSummary)`：
   - 控制同时对最多 10 个节点发起 `node_info` / `list_peers` / `list_channels` 调用
   - 每完成一个节点，更新 `overviewRefreshProgress.completed`
3. 所有节点完成后：
   - 将结果合并进 `summaries`，键为节点 id
   - 将 `overviewRefreshState` 置为 `idle`
4. UI 层：
   - 概览卡片顶部展示进度条（completed / total + 百分比）
   - 表格中按节点展示状态、peers / channels 数量、chain_hash、延迟、更新时间

并发控制目的：

- 避免一次性对所有节点同时发起请求造成网络 / 节点压力
- 在节点数量较多（数百）时保持前端可用性

### 3. 单节点详情刷新

入口：

- 选中左侧某个节点（点击节点卡片）
- 顶部「刷新当前节点」按钮
- 定时器（每 15 秒自动刷新）

流程：

1. 根据 `selectedNodeId` 找到当前选中节点
2. 调用 `fetchNodeDetails(node)`：
   - 并行发起：
     - `node_info`
     - `list_peers`
     - `list_channels`（`include_closed: true`）
     - `graph_nodes`（`limit: 0x14`）
     - `graph_channels`（`limit: 0x14`）
   - 将返回值规范化为 `NodeDetails`：
     - `peers` / `channels` 统一映射为对象数组
3. 将结果写入 `details`，并更新 `detailsState`
4. `useMemo` 基于 `details` 计算各种派生视图：
   - Channels 表格
   - Pending TLCs 视图
   - 可选的 channel 状态过滤项等

自动刷新：

- 使用自定义 Hook `useInterval`，当存在 `selectedNode` 时每 15 秒调用一次 `refreshDetails`

### 4. Pending TLCs 视图

依赖：`details.channels`

1. 从 `details.channels` 中取出每个 channel
2. 解析：
   - `channel_id` → 短 ID
   - `state` → 文本标签
   - `pending_tlcs` → 遍历每个 TLC
3. 对每个 TLC 提取：
   - `id` / amount / expiry / status / direction
   - `payment_hash`
   - `forwarding_channel_id` / `forwarding_tlc_id`
4. 生成行数据，用于表格展示：
   - 每行包含 channel 信息 + TLC 信息
   - Payment Hash 字段可一键复制

### 5. Payment Hash 视图（跨节点扫描）

入口：顶部导航切换到「Payment Hash」视图。

1. 用户输入 Payment Hash 并点击「扫描 pending_tlcs」
2. 前端调用 `runPaymentSearch`：
   - 使用 `runWithConcurrency(nodes, 10, fn)` 控制并发
   - `fn` 对每个节点执行：
     - 调用 `list_channels`（`include_closed: true`）
     - 遍历所有 channel 的 `pending_tlcs`
     - 按 `payment_hash` 精确匹配
     - 生成 `PaymentSearchMatch` 结果
   - 每完成一个节点，更新 `paymentSearchProgress.completed`
3. 将所有节点结果合并为一个扁平数组，写入 `paymentSearchResults`
4. UI 层：
   - 顶部展示扫描进度条（已完成节点 / 总节点数）
   - 表格展示匹配结果，按节点、channel、方向、金额、过期时间等字段排列

### 6. Channel Outpoint 视图（跨节点扫描）

与 Payment Hash 模式相同：

1. 用户输入 outpoint 字符串并触发扫描
2. `runChannelOutpointSearch`（逻辑在 `App.tsx`）使用 `runWithConcurrency(nodes, 10, fn)`
3. 每个节点调用 `list_channels`（`include_closed: true`），将 `channel_outpoint` 规范为字符串后与查询做**子串 / 部分匹配**
4. 进度条与结果表结构与 Payment Hash 扫描对称

### 7. RPC 调试视图

入口：顶部导航切换到「RPC 调试」，并在左侧选中一个节点。

1. 用户输入：
   - `Method`：JSON-RPC 方法名（例如 `node_info`）
   - `Params (JSON)`：JSON 字符串，解析为 `params`
2. 点击「调用」后：
   - 验证 params 是否为合法 JSON
   - 调用 `callFiberRpc(selectedNode, method, parsedParams)`
3. 使用统一的 `rpcState` / `rpcResponse` 控制加载中、成功、失败状态
4. 将结果以格式化 JSON 字符串展示在文本区域中，方便复制 / 调试

### 8. Commitment Lock 视图

1. 用户选择 CKB 网络（testnet / mainnet / custom）并可选自定义 RPC、commitment code hash
2. 输入链上交易哈希后触发 `onFetchTrace`：
   - `getLnTxTrace` 通过 `callCkbRpc` 查询交易。每步由 commitment code hash 定位输出，`findSpendingTx` 校验后续交易花费的 tx hash 与输出索引。解码时使用 `inputs[i].previous_output` 所指的锁参数和 `witnesses[i]`，并复用前一步已拿到的输出。
   - 追踪结果更新 `ctTraceItems` / `ctTraceState`。结算表按 witness 内的零基索引将 unlock 对应到 HTLC，保留原始金额和毫秒时间戳。交易追踪有资产类型时额外显示 CKB 或 UDT 单位。
3. 手动解析区预填首个匹配的 Commitment Lock 输入并标注交易序号。也可以直接粘贴 lock args 和 witness 做本地解析（V1 / V2）。
4. 「查找关联通道」扫描监控节点的 `node_info` 和 `list_channels(include_closed: true)`。仅按输入哈希查找时，匹配 `channel_outpoint` 的 funding 交易哈希，或通道记录中的 `shutdown_transaction_hash` / `latest_commitment_transaction_hash`。Transaction Trace 完成后还将每笔 trace 交易哈希和输入花费的完整 outpoint 纳入匹配：完整 funding outpoint 优先；若 trace 花费某 funding 交易的一个输出，不把同笔交易的其他 channel 输出误判为命中；已知 commitment 哈希也可通过 trace 输入的前序交易哈希命中。并发上限 10，单节点失败不影响其他节点；testnet/mainnet 只展示同网络节点。关联结果展示 channel ID、outpoint、状态、对端公钥和当前 `default_funding_lock_script` 地址；同一锁脚本若出现在 trace 输入/输出，单列地址线索。地址线索不推断通道归属或收款权。

5. 关联结果保留命中节点本次返回的完整 channel 对象。展示层遍历实际字段，金额换算、规范化 outpoint 和节点地址作为附加信息，不覆盖 RPC 原值。交易序号链接复用第 4 步的匹配规则逐笔计算，不再请求节点。

### 9. Node Control 视图

1. 依赖 `selectedNode`；进入视图或切换节点时拉取 `node_info` 展示概要
2. 各标签页组装参数并调用 `callFiberRpc(selectedNode, method, params)`
3. 操作结果在面板内展示（成功 / 错误信息），具体字段与各 RPC 方法一致

### 10. TLC 监控视图

入口：顶部导航「🛡 TLC 监控」或 `/?view=tlcMonitor`。首次进入时自动扫描一次，之后点「扫描全部节点」手动扫描，或开启自动重扫。

首次扫描、手动扫描、自动重扫和一键巡检均执行相同的全量检查。Dashboard 和 TLC 监控页的「一键巡检 TLC」调用 `runTlcScan(true)`，完成后默认展开逐节点明细。

1. `runTlcScan` 使用 `runWithConcurrency(nodes, 10, …)`，每个节点由 `scanNodeForTlcMonitor` 并行调用 `node_info` 和 `list_channels`（`include_closed: true`），失败的节点单独记录、不影响其他节点
2. 每个 channel 经 `buildMonitoredChannel` 归类。存在关联对端时，每节点调用一次 `list_peers`，公钥忽略十六进制大小写和前缀，旧版 `peer_id` 精确匹配。连接列表不全或失败时，无法核实的对端保留 `null` 并记录 `peerError`。扫描节点后调用 `pruneTlcFirstSeen`。
3. `runTlcOnchainChecks` 通过 `src/lib/monitorScan.ts` 的 `checkFunding` 核对扫描选中的所有强关、TLC 及转发关联通道。
   - 按 `chain_hash` 判断网络（`detectNetworkByChainHash` + `resolveNetworkConfig`），自定义链使用页面上填写的 CKB RPC URL
   - `runWithConcurrency(jobs, 4, …)` 调用 `traceCommitmentSettlement`，按链和 funding outpoint 去重。每轮从头查询，失败时记录本次错误，整批完成后更新 `tlcScan` 和 `tlcChecks`。
   - 「检查全部链上状态」和单笔、单通道重查会使用当前 Fiber 快照，替换所选通道的链上结果。普通通道的 funding 仍存活时不查询未广播的 commitment 哈希。
   - `tlcScanRunningRef` 和 `tlcInFlightRef` 防止检查批次重叠，`tlcCheckingCount` 显示剩余的链上查询数量。
4. `tlcData = buildTlcMonitorData(tlcScan, tlcChecks, tlcNow, 安全窗口)`；`tlcNow` 在扫描、检查完成时以及每 30 秒更新，渲染期间不直接调用 `Date.now()`
5. 告警：`counts.danger > 0` 时 `document.title` 前加 `(N) ⚠`；导航按钮显示 `counts.attention`（按 Payment Hash 去重的危险和警告组、独立告警的强制关闭 channel、扫描失败的节点）。TLC 明细的级别和数量仍按单条 TLC 计算
6. 自动重扫：`tlcSettings.autoRescanMinutes` 大于 0 时立即扫描一次，然后用 `useInterval` 定时扫描；默认关闭
7. 「追踪」按钮调用 `openCommitmentTrace`：切到 Commitment Lock 视图，按 `chain_hash` 设置网络并预填 funding 交易哈希，不自动开始追踪

## 扩展与修改建议

1. 新增 RPC 视图或统计指标时：
   - 优先在现有 `callFiberRpc` 基础上扩展
   - 将纯展示逻辑放在 `App.tsx` 或拆分出的组件中
2. 调整并发策略：
   - 如需提高 / 降低并发，只需修改 `runWithConcurrency` 的第二个参数
   - 也可以引入配置项，从 UI 或环境变量中读取
3. 安全强化：
   - 如需接入生产环境，可在 `rpcProxy.ts` 之前增加反向代理层做额外认证
   - 建议在代理层限制可调用的 JSON-RPC 方法名单
4. 调整 TLC 监控判定：
   - 阈值常量集中在 `src/lib/tlcMonitor.ts` 顶部（`DEFAULT_SAFETY_WINDOW_MINUTES`、`WARNING_LEAD_MS`、`LONG_PENDING_MS`、`CLAIM_GRACE_MS`、`AUTO_RESCAN_OPTIONS`）
   - 默认安全窗口 160 分钟来自 Fiber v0.10.1：出站 TLC 在 `expiry < now + tlc_expiry_delay` 时触发强制关闭，`tlc_expiry_delay` 为 commitment delay 的 2/3（默认 delay 1 epoch ≈ 4h）。`list_channels` 不返回 commitment delay，如节点改过该配置需要同步调整安全窗口
   - Fiber 升级后如状态名或 flag 有变化，需同步修改 `getChannelPhase` / `getForceCloseInitiator`

如需针对某一处逻辑进行更细粒度的说明，可以在本文件中根据模块继续拆分小节。

