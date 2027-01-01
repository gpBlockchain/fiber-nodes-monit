# fiber-nodes-monits

基于 React + TypeScript + Vite 的 Fiber 多节点监控面板，用于同时观察多个 Fiber 节点的 JSON-RPC
状态。通过本地 Node.js 代理统一转发到各个节点的 RPC 接口，并展示关键指标与拓扑信息。

命令行巡检可直接使用 [Agent 只读 CLI](#agent-只读-cli)。

## 功能概览

- 界面语言：左侧边栏可切换**中文 / English**，偏好保存在浏览器 `localStorage`（键名 `fiber-nodes-monits:lang`）。
- 节点管理：
  - 单个添加 / 删除监控节点：为每个节点配置 RPC URL 与可选 Bearer token
  - 支持批量导入节点列表（适配约 300 个节点场景）
- 多节点概览（Overview）：
  - 手动点击「刷新概览」按节点发起并发 RPC 请求（默认并发数 10）
  - 展示节点在线状态（UP/DOWN）、peers 数量、channels 数量、chain_hash、延迟、最后刷新时间
  - 刷新时在卡片顶部展示总体进度条（已完成 / 总节点数）
  - 支持折叠 / 展开 Overview 区域，避免占用过多空间
- 单节点详情：
  - node_info：核心字段（version、node_id、node_name、chain_hash 等）
  - list_peers：按表格列出 peer_id / pubkey / address
  - list_channels：按表格展示 channel_id / peer_id / 状态 / 余额 / enabled
  - Pending TLCs 视图：按 channel 分组展示 pending_tlcs，包含方向、状态、金额、过期时间、转发信息等，并支持直接复制 Payment Hash
  - graph_nodes：统计节点数量、last_cursor、示例节点数据
  - graph_channels：统计通道数量、last_cursor、示例通道数据
  - list_payments：按状态筛选与游标分页展示支付记录
  - list_invoices：按 `payment_hash` 升序分页展示本地签发的 Invoice（含无活跃 TLC 的 Hold Invoice）；支持多选 `statuses`（含 `Open + Received` 挂起恢复预设）、`created_at_start` / `created_at_end`、`limit`（1–500）、`tenant_id`、`last_cursor` 游标续扫（含空页继续扫描与自动查找下一批匹配），以及行展开查看完整属性与原始 JSON
- Payment Hash 视图：
  - 输入 Payment Hash 后，自动对所有节点的 list_channels.pending_tlcs 进行扫描
  - 使用并发（默认 10）逐节点拉取 channels，展示扫描进度条
  - 表格中展示匹配 TLC 所在节点、channel、方向、金额、过期时间、TLC 状态、转发信息等
- Channel Outpoint 视图：
  - 输入 Channel Outpoint（_tx_hash:index_ 形式或片段），对所有节点执行 `list_channels`（`include_closed: true`）并匹配 `channel_outpoint`（**支持部分匹配**）
  - 并发与进度条行为与 Payment Hash 扫描一致（默认并发 10）
- TLC 监控视图（🛡 TLC 监控）：
  - 首次进入 TLC 监控、扫描全部节点、自动重扫和 **一键巡检 TLC** 都按 CI 的范围重新检查链上状态。顶部摘要显示节点、通道、未结 TLC、Payment Hash、已付未收风险和疑似亏损数。点「展开巡检明细」可查看每个节点的结论，点「定位支付」可查看上下游通道和凭据。一键巡检会直接展开明细
  - 对所有节点并发（默认 10）调用 `node_info` 和 `list_channels`（`include_closed: true`），保留有 TLC、被转发记录引用或处于强制关闭阶段的通道（`ShuttingDown` + `WAITING_COMMITMENT_CONFIRMATION`，或 `Closed` + `UNCOOPERATIVE_*`）
  - 默认打开 **Payment Hash** 面板，也可访问 [本地 TLC 监控](http://127.0.0.1:4173/?view=tlcMonitor)。按完整哈希聚合，支持搜索支付哈希、通道 ID、节点名或对端公钥片段。每条转发从左到右显示「从上游收款 → 本节点 → 向下游付款」，同时列出两侧金额、链下进度、链上结果和剩余时间。到期间隔是上游到期时间减去下游到期时间
  - 两侧常显可复制的通道 ID、Fiber 状态、对端连接情况。就绪通道另列启用配置，强关通道标出发起方。对端连接按 `list_peers` 核对，查询失败时标为未知。即使对端在线、配置启用，`Closed` 通道也已经关闭。若一侧 TLC 消失，按同一节点、同一链上的 `forwarding_channel_id` 查找该通道，保留缺失提示。展开凭据可以核对状态标志、余额、出站和入站 TLC 锁定金额以及 funding outpoint
  - **已付未收风险** 优先列出下游已凭原像领取的转发。若上游已超时取回，标为「疑似亏损」。若上游收款没有凭据，标为警告，入站仍未结且已过期时升为危险。显示金额为这条转发的出站金额，实际损益仍需核对。点击「查看凭据」可复制完整哈希、查看两侧 TLC 与交易、跳到链上追踪。「核对本笔链上状态」会检查本笔两侧通道的 funding cell，若已花费则追踪链上结算。「检查全部链上状态」覆盖扫描保留的所有可追踪通道
  - 相同哈希下的不同节点、分片或重试分行展示。仅在同一节点、同一链上通过转发字段唯一对应时连接两端。未匹配、移除、缺少交易凭据和查询失败均不推断收付成功。页面展示本次扫描返回的 TLC，节点已清理的记录可能缺失。筛选按整组保留上下游，混合结算的支付可以同时出现在链上和链下筛选中
  - TLC 明细表：逐条列出 TLC 所在节点、channel、方向、状态、金额、过期时间，标出它当前在链下还是链上（链下 · 通道正常 / 协商关闭中 / Stale，链上 · 等待 commitment 上链 / 结算中 / 已结算）以及判断原因；按「危险 / 警告 / 提示 / 正常」排序，可按需关注 / 未结 / 链下 / 链上 / 全部筛选
  - 节点已处理移除的 TLC（如出站 `RemoteRemoved`）可在「全部」查看，不因过期计入「未结」或「需关注」。通道仍在链上结算不等于这笔 TLC 待退款；若链上仍锁有匹配的 HTLC 或已有领取交易，则按链上记录判断
  - 强制关闭表：通过 CKB RPC 从 funding outpoint 开始追踪 commitment 交易和之后的每一笔结算交易，展示发起方、commitment 交易与上链时间、可领取时间（commitment 上链时间 + delay）、每一步解锁了什么（HTLC preimage 领取 / 超时退回、本方 / 对方余额），以及仍锁在链上的余额、HTLC 和 capacity
  - 每轮扫描都会重新核对全部强关通道、TLC 所在通道和转发引用的通道。同一条链上的相同 funding outpoint 每轮只追踪一次。点「核对本笔链上状态」或「检查全部链上状态」可基于当前节点快照重新查询链上凭据。「追踪」会跳转到 Commitment Lock 视图并预填 funding 交易
  - 告警按当前节点判断。出站 TLC 由本方出资，链下已过期或进入安全窗口（默认 160 分钟）为危险，提前 60 分钟预警；链上已过期且经过 delay 仍未结算为警告，超过窗口为危险。入站由对方出资，仅因临期或过期显示提示，不等于已解决；涉及转发时，按本节点的转发通道、TLC 编号和支付哈希自动核对出站记录。能唯一匹配链上原像领取或超时退回时直接显示结论、出站金额和交易；仅标记移除、记录缺失或归属有歧义时标明结果未知。出站退款不等于入站已结。方向未知保留原告警等级，commitment 丢失、通道 Stale 等告警独立判断
  - 强关余额按实际广播方区分：对方强关时，witness 的 `0xFF` 领取本方余额、`0xFE` 领取对方余额；本方强关时相反。超过领取宽限期（60 分钟）后，仅对方余额尚存不计入「本方余额超时未领取」。只有解析到相应余额的领取记录才标注「已领取」，余额为零本身不是领取证明
  - 安全窗口可调；自动重扫默认关闭，可选每 1 / 5 / 15 分钟。两项设置保存在 `localStorage`（键名 `fiber-nodes-monits:tlcMonitor`）
  - 存在危险项时，浏览器标签页标题前会加上 `(N) ⚠`，顶部导航按钮显示需关注的 Payment Hash 组数、独立强关告警数及扫描失败节点数之和
  - testnet / mainnet 节点使用内置的公共 CKB RPC；节点在自定义链上时，需要在页面上填写 CKB RPC URL 才能做链上检查
- RPC 调试视图：
  - 选择一个节点后，可手动输入任意 Fiber JSON-RPC 方法名与 JSON 形式的 params，通过统一代理直接发起调用
  - **快捷调用**：提供常用方法的一键模板填充，包括：
    - `send_payment`（按 invoice 支付）、`send_payment (keysend)`（按目标公钥 + 金额 keysend 支付）
    - `new_invoice`、`parse_invoice`（解析编码后的 invoice 字符串）、`list_invoices`、`list_invoices (pending)`
    - `get_payment`、`list_payments`、`open_channel`、`shutdown_channel`
  - 点击快捷按钮会填充对应 Method 与 Params 模板，用户可在 Params 中补全或修改字段后点击「调用」
  - RPC 响应区域对长 JSON 做高度与横向溢出控制：在卡片内滚动、长行自动换行，避免撑破页面
- 网络拓扑视图：
  - 以左侧选中节点为数据源，分页拉取 `graph_nodes` / `graph_channels`（直至游标结束），用 D3 力导向图展示节点与通道边
  - 支持按全部 / 仅 CKB / 仅 UDT 筛选通道；可搜索节点、查找两节点间路径
  - **点击节点**：右侧打开节点详情（公钥、别名、地址、容量与费率统计等）
  - **点击两节点之间的连线**：右侧打开**通道详情**；边上若合并了多条通道（虚线），会逐条列出 `channel_outpoint`、容量、费率（含 graph 中的节点1/节点2 费率）、UDT type script 等，并支持复制 outpoint 与端点公钥
- Commitment Lock（链上 commitment 追踪）：
  - 面向 CKB 链上 Fiber **LN commitment** 相关交易：可选择 testnet / mainnet / 自定义 RPC 与 commitment **code hash**，输入交易哈希后拉取并解析 lock / witness，并展示链上步骤追踪（实现见 `src/lib/ckb.ts`）
  - 展开 **Decoded Witness Data**，按 Payment Hash 查看本笔交易的 HTLC 金额、到期时间和解锁方式。高亮行表示本笔交易解锁的 HTLC。“本笔未解锁”只描述这个步骤，后续交易可能已处理。点击哈希可复制链上记录的全部字节。
  - 追踪、手动解析和 TLC 巡检共用解码规则。旧版锁只保存 20 字节哈希前缀，新版支持 32 字节完整哈希。手动解析请使用**被花费的输出**的锁参数和对应输入的 witness。追踪完成后自动填入第一笔花费 Commitment Lock 的数据，并标出来源交易和输入索引。
  - 输入 funding 或节点已知的 commitment 交易哈希时，可扫描监控节点的 `node_info` + `list_channels`（含关闭通道），关联 channel ID、funding outpoint、对端公钥与节点当前默认出资地址。Transaction Trace 完成后，还会用追踪交易的哈希、输入所花费的完整 outpoint 和已知 commitment 交易的花费关系再次匹配；也可单独点击「查找关联通道」
  - 若追踪交易输入/输出的锁脚本与节点当前默认出资锁脚本一致，会单列地址线索；地址相同不等于通道归属或收款权证明
  - 每个命中节点的通道记录默认展开，显示本次 `list_channels` 返回的全部字段（包括完整哈希、双方余额、每条 pending TLC 和版本新增字段），支持复制完整通道 JSON。点击「对照下方交易」的序号可直接跳到对应的 Transaction Trace 步骤
  - 交易明细的输入/输出单元格显示可复制的锁脚本地址（testnet / mainnet）。节点当前默认出资地址不等于历史出资或结算收款地址；后续结算交易哈希、已清理通道或不可达节点可能找不到关联
  - 请求经同一 `/api/rpc` 代理发往 **CKB JSON-RPC** 端点（与 Fiber 节点 URL 无关）
- Node Control（节点控制台）：
  - 需在左侧选中一个监控节点；提供分标签页的快捷表单，覆盖常见操作：`connect_peer`、`open_channel`、`new_invoice`、`send_payment`、`get_payment`、`get_invoice`、`list_invoices`、`shutdown_channel` 等（底层仍为 Fiber JSON-RPC）；`list_invoices` 结果支持一键将 `last_cursor` 填回 `after` 继续翻页
- 自动刷新与手动刷新：
  - 当前选中节点详情每 15 秒自动刷新
  - 顶部工具栏提供「刷新当前节点」按钮，随时强制拉取最新详情

所有节点配置（名称 / RPC URL / token）保存在浏览器 localStorage 中，刷新页面后依旧生效。

## 技术栈

- React 19 + TypeScript
- Vite（使用 rolldown-vite 作为打包器）
- Node.js + tsx 自定义开发 / 生产服务器
  - `server/dev.ts`：本地开发服务器，整合静态资源与 `/api/rpc` 代理
  - `server/prod.ts`：生产环境静态文件与代理服务

## 目录结构

```text
fiber-nodes-monit/   （npm package 名：fiber-nodes-monits）
├─ .github/workflows/fiber-tlc-inspection.yml  # 每 4 小时巡检并通知 Discord
├─ fiber-monitor          # Agent CLI 入口
├─ cli/                   # 参数、只读 RPC、JSON 报告和 Discord 通知
├─ server/
│  ├─ dev.ts          # 开发环境入口（npm run dev）
│  ├─ prod.ts         # 生产环境入口（npm start）
│  └─ rpcProxy.ts     # JSON-RPC 代理：/api/rpc → 任意 HTTP(S) JSON-RPC（Fiber 或 CKB）
├─ src/
│  ├─ App.tsx         # 主页面和 UI 逻辑（含 CommitmentTraceView、TlcMonitorView 等内联组件）
│  ├─ App.css         # 页面样式
│  ├─ index.css       # 全局样式与变量
│  ├─ components/
│  │  ├─ InvoicesCard.tsx      # 单节点 Invoices (list_invoices) 分页与筛选卡片
│  │  ├─ PaymentFlows.tsx      # TLC 监控的 Payment Hash 收付对照视图
│  │  ├─ NetworkTopology.tsx   # 网络拓扑（D3 + graph_*）
│  │  └─ NetworkTopology.css
│  ├─ lib/
│  │  ├─ invoices.ts       # list_invoices 参数构建、解析与跨空页游标扫描
│  │  ├─ monitorScan.ts    # CLI 和网页共用的概览、扫描与并发控制
│  │  ├─ tlcInspection.ts  # 一键巡检的覆盖检查和逐节点判定
│  │  ├─ rpc.ts       # 前端调用 /api/rpc 的封装
│  │  ├─ storage.ts   # 节点列表的本地存储
│  │  ├─ format.ts    # 展示相关的格式化工具
│  │  ├─ clipboard.ts # 剪贴板写入封装
│  │  ├─ i18n.ts      # 界面语言
│  │  ├─ ckb.ts       # CKB 相关辅助（Commitment Lock 追踪、强制关闭结算追踪）
│  │  └─ tlcMonitor.ts # TLC 监控：channel / TLC 状态归类、风险判定与统计
│  └─ main.tsx        # React 入口
└─ package.json
```

## GitHub Actions 巡检与 Discord 通知

[Fiber TLC 巡检](.github/workflows/fiber-tlc-inspection.yml) 每 4 小时运行一次 `./fiber-monitor check`。北京时间计划在 00:17、04:17、08:17、12:17、16:17、20:17 启动，每次发一份摘要，明细较多时分页。工作流进入默认分支后，[GitHub Actions 定时触发](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)才会生效。队列繁忙时可能延迟。

1. 进入 **Settings → Secrets and variables → Actions → New repository secret**，添加 `DISCORD_WEBHOOK_URL`，值为目标频道的完整 Discord Webhook URL。
2. 将每组只读令牌单独存入 `FIBER_NODE_TOKEN_1`、`FIBER_NODE_TOKEN_2`、`FIBER_NODE_TOKEN_3`，只需添加实际使用的 Secret。再将以下格式的节点清单存入 `FIBER_NODES_JSON`。同组节点可引用相同的 `tokenEnv`，免认证节点可省略该字段。节点名会出现在 Discord 中，请使用方便辨认的别名。

```json
[
  { "name": "relay-a", "rpcUrl": "https://relay-a.example.org", "tokenEnv": "FIBER_NODE_TOKEN_1" },
  { "name": "relay-b", "rpcUrl": "https://relay-b.example.org", "tokenEnv": "FIBER_NODE_TOKEN_2" }
]
```

3. 单节点也可改用 `FIBER_RPC_URL` 和可选的 `FIBER_RPC_TOKEN`，与 `FIBER_NODES_JSON` 二选一。主网和测试网默认使用公共 CKB RPC。自定义链可加 `FIBER_CKB_RPC_URL`，此时所有待核对通道须属于同一条链。
4. 首次部署时，在可信机器上用下面的命令生成独立的归档密钥并写入 Actions Secret `FIBER_HISTORY_KEY`。请在仓库目录运行，妥善备份密钥。轮换前保留旧密钥以读取旧记录。

```bash
(
  set -eu
  umask 077
  mkdir -p "$HOME/.config/fiber-monitor"
  key="$HOME/.config/fiber-monitor/history.key"
  set -C
  openssl rand -hex 32 > "$key"
  gh secret set FIBER_HISTORY_KEY < "$key"
)
```

5. 在 **Actions → Fiber TLC 巡检 → Run workflow** 选择默认分支，手动运行一次，核对 Discord 消息。GitHub 托管 runner 的 `127.0.0.1` 指向 runner 自身。内网节点需要让 runner 能访问其 RPC。

工作流通过步骤级 `env` 注入 [Actions Secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)。请使用 HTTPS 或受保护的内网连接。不要将令牌或 Webhook 写入仓库。`FIBER_NODES_JSON` 只允许引用 `FIBER_NODE_TOKEN_数字` 形式的环境变量。新增令牌组时也要在巡检步骤的 `env` 中加入对应映射。环境变量 JSON 兼容直接填写 `token`，建议使用独立 Secret 以便轮换与日志脱敏。本地 `--config` 文件仍使用 `tokenEnv`。

| Discord 消息 | 触发条件 | 提醒指定用户 | CI |
|---|---|---|---|
| 🔴 疑似亏损 | 同一次转发中，下游凭原像领取且上游已超时退款 | 是 | 失败 |
| 🟠 资金风险 | 已付未核实、出站临期或超时、本方余额逾期未领等 | 每轮 | 失败 |
| 🟠 巡检异常 | 巡检不完整、配置、执行或归档失败 | 每轮 | 失败 |
| 🟠 节点状态异常 | 新增、复发、升级或无法与上轮可靠比对 | 是 | 失败 |
| 🔵 节点状态摘要 | 仅有持续的节点状态异常，可同时有待核实项 | 否 | 通过 |
| 🟡 待核实摘要 | 巡检完整，仅有转发不匹配、收付结果未知等待核实记录 | 否 | 通过 |
| 🟢 巡检正常 | 巡检完整且未发现风险，含默认按已处理展示的空查询及正常等待 HTLC 的强关通道 | 否 | 通过 |

**哪些异常只提醒一次？** 仅限以下两类节点状态。网页和 CLI 保留本轮警告。Discord 按每条通道或每笔 TLC 与上一轮已送达的完整巡检比较。原样持续的异常保留明细。恢复后复发、出现新的异常 TLC、进入更紧急的到期阶段都会重新提醒。无法确认上一轮送达或缺少可信记录时也提醒。资金风险和巡检失败不受此规则影响。

- Fiber 还在 `ShuttingDown` 等待关闭交易确认，但链上已确认协商关闭，通道无 TLC、无转发引用、双向 TLC 锁定余额均为零。
- 已确认 funding 存活的就绪通道有未结 TLC 且对端断连。只有该 TLC 不符合下方普通提示条件、没有独立的资金预警，且同节点同链同一支付未见下游付款凭据时，断连才单列为节点状态。

**入站断连，临期或已过期，仅见对方资金锁定**。通道已启用、本轮确认 funding 存活、收发锁定余额都能和活动 TLC 对上时，巡检会检查同节点同链的同一 Payment Hash。没有出站记录和转发引用，或出站已证实超时退款时，入站断连只作提示。没有转发引用但有同哈希的强关出站时，还可通过结算凭据确认本方余额已领取、该笔未进入承诺交易。仅凭 `RemoteRemoved` 或查询为空无法确认历史收付。

此提示按 TLC 计入 `counts.peerFundedInboundDisconnects`，保留未结状态、到期时间和支付明细。进入安全窗口或过期不单独触发 @。下游付款、仍有出站锁定、转发关系不明、余额不符或证据不完整时保留原有检查。其他资金风险、巡检失败仍每轮提醒。

以下两种情况在距到期超过预警窗口时仅作提示，计入未结 TLC，单独出现时不触发 @。默认窗口为 220 分钟（安全窗口 160 分钟加提前预警 60 分钟）。每轮巡检重新判断，CI 每 4 小时运行，可能在到期后才观察到变化。

- 入站 TLC 的对端断连，通道已启用且本轮确认 funding 仍存活。同一节点、同一链、同一 Payment Hash 已有下游付款凭据时保留警告。出站断连照常警告。
- 强关已过领取宽限期，原始 commitment cell 仍存活，链上尚无结算记录，Fiber 返回的未移除 TLC 全部活跃且远未到期。显示「疑似等待 TLC 到期」，与链上已确认有未到期 HTLC 的通道分别统计。本方余额超时未领取、已付未收等风险仍独立告警。

「上游已退款，下游链下已移除」为蓝色提示，单独出现时不触发 @。上游须有已确认的链上超时退款交易，可见下游各跳须确认移除，且该方向的锁定金额能全部归到其他支付。若已监控的下一跳缺少对应入站记录、证据冲突或仍有无法解释的锁定，保留警告。链下历史收付结果仍未知。

最后一个中转节点已确认移除入站 TLC，且所引用的出站 TLC 查询为空时，巡检会继续核对末端通道。若通道就绪、链上 funding 存活、出站锁定金额全部可核对，且没有后续受监控的节点，保留上述蓝色提示。展开凭据仍可见空查询的 TLC 编号。该路径只计入退款提示，不重复计入空查询摘要。

**下游后来强关并完成结算**时，巡检会核对上游退款凭据、出站 TLC 移除前后的历史余额和最终结算。只有锁定完整释放、双方余额未变、链上双方各自领回相符的余额且没有 HTLC 付款证据时，才计入 `counts.upstreamRefundSettledPayments`，仅作提示。链下收付结果仍未知。缺少历史、结算未完成或余额不符时仍保留警告。

运行 `./fiber-monitor check --evidence` 可查看各跳的 `verdict` 和凭据。`counts.upstreamRefundRemovedPayments` 统计这类提示，另有 `counts.endsRefundedPayments`、`counts.offchainCompletedPayments` 和 `counts.emptyTlcPayments`。网页和 Discord 每类按 Payment Hash 去重，同一笔支付的其他风险仍单独上报。

读取不完整、配置错误、执行或归档失败会单独报告巡检异常，提醒用户 `802020984097734656` 并使工作流失败。投递失败也会使工作流失败。

Discord 优先展示紧急支付，按完整 Payment Hash 展开告警和待核实项。每笔分别列出链路、通道状态、金额、TLC 编号、各端链下状态、到期时间、链上结果和可用的交易链接。时间采用北京时间。通道异常单列，未见关联 TLC 时会明确说明。长消息自动分条，只有首条可提醒指定用户。

转发引用的 TLC 已查空时，工作流用 GitHub Actions 的只读权限查找此前的加密归档。能核实的历史状态、金额和到期时间标为“历史”。匹配不到时保留未知，不根据首尾退款推断中间是否付款。查空后的历史状态补充只用于通知，与强关结算时的余额核对分开处理。

### 查询加密巡检历史

每次生成有效报告后，CI 将本次快照加密保存为 Actions Artifact，保留 30 天。收付证据包括当时仍可见的 TLC、上下游通道状态、强关和链上结算交易。核对跨节点退款时，`route.nextHopRefund` 保留下一跳的实际退款交易。中间 TLC 的链下收付结果仍为 `unknown`。

在有密钥的机器上，将 Discord 运行链接末尾的数字作为 `RUN_ID`，`HASH` 使用完整的 32 字节 Payment Hash。可将多次运行下载到同一目录，查询结果按时间排序。

```bash
gh run download "$RUN_ID" --name fiber-tlc-history-1 --dir history.local
./fiber-monitor history history.local --hash "$HASH" --pretty
./fiber-monitor history history.local --pretty
```

重跑时把制品名末尾的 `1` 改为对应的尝试次数。查询离线运行，优先读取 `FIBER_HISTORY_KEY`，其次读取 `~/.config/fiber-monitor/history.key`。解密输出包含支付和通道信息，请勿公开。某次快照的 `found=false` 仅表示当时没有看到该笔记录。

### 用同一份余额记录复查强关

CI 自动从加密归档恢复最近 30 天的余额样本。网页会积累本页完整巡检的样本，刷新页面后清除。需要核对打开页面前发生的移除时，可在「TLC 监控 → 判定规则 → 导入历史余额」选择下面导出的 `balances.json`。只导入可信记录，文件含通道和支付信息，请在本地保管。CLI 使用同一文件，节点名称需与原巡检一致。

```bash
umask 077
./fiber-monitor history history.local --balances > history.local/balances.json
FIBER_BALANCE_CACHE=history.local/balances.json ./fiber-monitor check --evidence --pretty
```

早期报告未携带历史余额时，将出站 TLC 从 `Committed` 到 `RemoveAckConfirmed` 前后的两轮加密归档放进同一目录再导出。未提供可用样本时，单凭通道已结算无法确认这笔转发没有损失。

巡检仅覆盖本次能读取的记录。4 小时的间隔长于默认 160 分钟安全窗口，短时 TLC 可能在两次巡检之间完成或过期。

## Agent 只读 CLI

在仓库根目录安装依赖（`npm ci`）后运行 `./fiber-monitor --help`。也可用 `npm run -s cli --` 代替 `./fiber-monitor`。CLI 直连 RPC，无需启动网页，不读取浏览器节点列表。每次执行只扫描一次。

```bash
./fiber-monitor check --config nodes.local --pretty
./fiber-monitor overview --node relay=http://127.0.0.1:8227
./fiber-monitor tlc --node relay=http://127.0.0.1:8227 --summary --fail-on risk
./fiber-monitor tlc --node relay=http://127.0.0.1:8227 --filter risk --pretty
./fiber-monitor payment "$HASH" --node relay=http://127.0.0.1:8227
./fiber-monitor force-close --node relay=http://127.0.0.1:8227 --onchain all
./fiber-monitor invoices --node relay=http://127.0.0.1:8227 --status Open,Received --all --pretty
```

### 节点与认证

- 单节点可以在运行环境中提供 `FIBER_RPC_URL` 和可选的 `FIBER_RPC_TOKEN`。多节点也可用上面的 `FIBER_NODES_JSON`。显式传入 `--node` 或 `--config` 会替代环境中的节点列表，避免将令牌发到其他地址。
- 无需认证时可重复指定 `--node [名称=]URL`。多个节点也可以用 `--config nodes.local` 读取 JSON 数组，或用 `--config -` 从标准输入读取。名称和地址各自唯一，省略名称时按顺序生成 `node-1` 等。
- 仅使用受信任的配置。认证字段 `tokenEnv` 填令牌对应的环境变量名，令牌本身由运行环境提供。CLI 不保存配置，不输出节点地址、请求头或 RPC 原始错误正文。

```json
[
  { "name": "relay-a", "rpcUrl": "http://127.0.0.1:8227", "tokenEnv": "FIBER_RELAY_A_TOKEN" },
  { "name": "relay-b", "rpcUrl": "http://127.0.0.1:8228" }
]
```

### 一键巡检

配置好 `FIBER_RPC_URL` 和可选的 `FIBER_RPC_TOKEN` 后，运行 `./fiber-monitor check`。多节点用 `./fiber-monitor check --config nodes.local`。巡检只读，覆盖有 TLC 的通道、转发引用的通道和全部强关通道。主网及测试网默认通过公共 CKB RPC 核对链上记录。

Agent 先读 `status` 判断本次数据是否完整，再读 `verdict` 和 `nodes[].findings`。如有风险和数据缺失并存，保留较高风险结论，同时返回 `partial` 和退出码 3。`--summary` 保留每个节点的结论和问题数量，省略问题明细。

| `verdict` | 本次检查结论 |
|---|---|
| `danger` | 出站临期或过期、下游已领且上游已退回等危险项 |
| `warning` | 需关注，可能涉及已付未核实、对端断连、到期顺序异常、出站 CKB 高于入站或强关告警 |
| `incomplete` | 节点、对端、关键字段或链上结果不完整 |
| `review` | 有待核实记录，如转发未匹配且没有出站退款凭据、仍有未匹配的链上 HTLC，或未结 TLC 通道已停用 |
| `clear` | 本次可见的 TLC 与强关记录未触发以上条件。节点已清理的记录无法据此核实 |

默认只有 `status=complete` 且 `verdict=clear` 时 `check` 返回 0。CI 使用 `./fiber-monitor check --fail-on warning --evidence`，完整且仅有待核实项时也返回 0，同时保留 `verdict=review`。可单独用 `--evidence` 附带完整支付和强关明细，与 `--summary` 互斥。巡检始终核对全部相关通道。如需复查当前状态，运行 `./fiber-monitor payment "$HASH" --config nodes.local`。

网页与 CI 共用巡检规则和统计。网页读取浏览器中配置的节点，CI 读取 GitHub Actions 配置。对照时请使用相同的节点列表和安全窗口（默认 160 分钟）。两次扫描之间的节点变化、链上确认和 RPC 可用性也会影响结果。

### 巡检与单笔核对

1. 运行 `./fiber-monitor tlc --config nodes.local --summary`，先检查 `status`、`nodeErrors`、`peerErrors` 和 `onchain.issues`。汇总中 `counts.paidAtRisk` 是已付未收风险组数，其中 `counts.possibleLoss` 是发现两端收付不一致的组数。
2. 运行 `./fiber-monitor tlc --config nodes.local --filter risk`。筛选可选 `all`、`risk`、`attention`、`forwarding`、`open`、`onchain`、`offchain`。筛选保留整个 Payment Hash 组，`matchedPayments` 为筛选后的组数，其余计数和 `--fail-on` 按筛选前的范围计算。
3. 将完整的 `0x` 加 64 位十六进制支付哈希赋给 `HASH`，执行 `./fiber-monitor payment "$HASH" --config nodes.local`。等价的筛选入口为 `tlc --hash "$HASH"`。单笔查询会核对两侧通道，含只在转发字段中出现的通道。`found` 为 `false` 表示成功扫描的节点本次都没有返回该记录，若没找到且有节点扫描失败则为 `null`。
4. 查看 `payments[].routes[]` 中每个中转节点的 `inbound` 和 `outbound`。两端各有 `amount`（RPC 原始整数字符串）、`displayAmount`、`offchain.status`、`onchain.outcome` 和 `onchain.settlementTxHash`。时间戳和时间差使用毫秒。缺失的一端为 `null`，方向不明的 TLC 放在 `unknown` 中。

5. 单独读取 `routes[].upstreamChannel` 和 `routes[].downstreamChannel`。两者提供 `channelId`、`stateName`、`stateFlags`、`phase`、`initiator`、`enabled`、`peerConnected`、通道级余额及 `onchain.channelStatus`。余额使用 RPC 原始整数，关闭通道的余额是节点留存值。通道结算结果与单笔 TLC 的 `onchain.outcome` 分开判断。
   - `source: "tlc"` 表示直接观测到该侧 TLC，`"forwarding"` 表示来自另一侧的转发引用。仅有引用时对侧 TLC 保持 `null`。通道未找到或不唯一时 `found` 为 `false`，没有通道 ID 时整个通道字段为 `null`。
   - `peerConnected` 为 `true` 表示对端在连接列表中，为 `false` 表示可以核对且不在列表中，未知时为 `null`。`list_peers` 调用失败时保留付款记录和通道状态，通过 `peerErrors` 及退出码 3 报告。

只输出本笔支付的通道和 TLC 对照可运行以下命令。

```bash
./fiber-monitor payment "$HASH" --config nodes.local | jq '.payments[].routes[] | {
  node, verdict,
  upstream: (.upstreamChannel | {channelId, stateName, enabled, peerConnected, source, chain: .onchain.channelStatus}),
  inbound: .inbound.offchain.status,
  downstream: (.downstreamChannel | {channelId, stateName, enabled, peerConnected, source, chain: .onchain.channelStatus}),
  outbound: .outbound.offchain.status
}'
```

| `routes[].verdict` | 含义 |
|---|---|
| `mismatch` | 下游已凭原像领取，上游已超时取回。优先核对两笔交易 |
| `paidUnverified` | 下游已领取，尚无唯一的上游收款凭据 |
| `bothClaimed` / `bothRefunded` | 两端均已领取或均已超时退回 |
| `outboundRefund` | 出站款项已退回本方 |
| `forwardingEnded` | 下游已退款，转发已结束。相邻节点唯一指向同一条已清理的中间 TLC，入站已确认移除，上游和中间通道均无锁定余额，末端链上超时退款已确认。该项不进入待核实列表 |
| `tlcLookupEmpty` | TLC 查询为空，默认已处理。可见一侧已确认移除，另一侧通道查询成功但未返回对应 TLC，链上未发现相反证据。仅作正常标记，不推断历史付款成功、失败或退款 |
| `endsRefunded` | 两端已退款，中间 TLC 已移除。上游与末端均已链上超时退款，中间通道双方确认移除且该方向锁定余额为零或可由其他支付完全解释。该项正常，历史收付结果未知 |
| `upstreamRefundRemoved` / `downstreamRemoved` | 上游已退款，下游链下已移除。首个中转节点保留上游链上退款凭据，后续中转节点通过 `refundOrigin` 引用该交易。链下各跳的 `onchain.outcome` 保留 `unknown` |
| `offchainCompleted` | 链下处理完成。两侧 TLC 已确认移除，两条通道均为 `ChannelReady`、Funding 存活且双向锁定余额均为零。该项正常，历史收付结果未知 |
| `upstreamRefundSettled` | 上游已退款，下游 TLC 链下已移除，强关结算与移除前后余额一致。提示级，`settledBalance` 保存两次采样时间、余额和本方领取交易，单笔收付保留 `unknown` |
| `nextHopRefund` | 上游和下一跳均有退款凭据，但中间通道余额或其他转发证据不足，仍待核实 |
| `cooperativeClosed` | 已处理完成。唯一配对的两侧 TLC 均为 `RemoveAckConfirmed`，两条通道的收发 TLC 锁定余额均为零，且 Fiber 和本次链上查询均确认协商关闭。该项不进入待核实列表 |
| `unverified` / `unmatched` / `outboundRemoved` | 缺少收付凭据、无法唯一配对或出站已移除而入站未结 |

“下游已退款，转发已结束”适用于 CKB 转发。点「查看凭据」可核对中间通道的 TLC 编号及下一跳退款交易。退款凭据仅覆盖末端，中间通道的实际收付仍未知。

“已处理完成”仅描述 TLC 处理进度。缺少原像领取或超时退款凭据时，单侧 `onchain.outcome` 仍为 `unknown`，无法据此判断支付成功、失败或实际损益。每次 CLI 调用独立，无法从一次扫描判断某条 TLC 已经挂起多久。

### 链上检查与退出码

`--onchain auto` 默认检查进行中的强关通道、存在活动入站 TLC 且对端断连的就绪通道、唯一配对转发中已结算的强关通道、已确认移除的链下 TLC 所在通道、满足移除确认和零锁定余额条件的协商关闭通道，以及两端唯一指向已清理中间 TLC 的候选转发路径。精确哈希查询或一侧确认移除且关联 TLC 查询为空时，均检查两端的 funding cell。`tlc --onchain all` 覆盖全部强关通道、所有 TLC 所在通道以及它们引用的转发通道。`force-close --onchain all` 仅核对强关通道。`--onchain off` 只读取 Fiber，此时已付未收风险为零也无法排除链上风险。主网和测试网默认使用内置公共 CKB RPC，会发送追踪所需的交易哈希、outpoint 和锁脚本。自定义链或需要指定单链 RPC 时传入 `--ckb-rpc URL`。默认每个 RPC 10 秒超时，可用 `--timeout-ms` 调整。安全窗口默认为 160 分钟，可用 `--window-minutes` 调整。

除帮助外，正常执行向标准输出写入一份 `schemaVersion: 1` 的 JSON。默认单行，`--pretty` 可缩进。参数或配置错误向标准错误输出 JSON。Agent 应同时读取退出码和输出，部分失败时仍有可用数据。

| 退出码 | 含义 |
|---|---|
| 0 | 本次请求执行完成，默认不因告警退出 |
| 1 | 所有节点均失败或工具运行失败 |
| 2 | 参数或配置错误 |
| 3 | 部分节点、对端连接列表或链上核对失败，优先于告警退出码 |
| 4 | `check` 巡检完整且风险达到阈值（默认包含待核实，`--fail-on warning` 仅警告及以上），或其他命令达到指定告警级别 |

## 本地开发

前置要求：

- Node.js ≥ 18（保证原生 fetch 支持）
- 已安装 npm

克隆本仓库后，在**仓库根目录**执行：

```bash
cd fiber-nodes-monit
npm install
npm run dev
```

默认会在本地启动开发服务，并监听 HTTP 端口（例如 `http://127.0.0.1:5173`）。如果需要从局域网访问，
可以自行添加 `--host 0.0.0.0 --port 5173` 等参数。

## 生产构建与启动

构建静态资源和 TypeScript：

```bash
npm run build
```

使用内置的生产服务器启动：

```bash
npm start
```

如需仅预览构建后的静态资源（使用 Vite 内置 preview）：

```bash
npm run preview
```

## Docker 一键启动

本机装好 Docker（需带 Compose）后，在**仓库根目录**执行：

```bash
docker compose up -d --build
```

完成后浏览器打开 `http://127.0.0.1:4173` 即可。加 `--build` 是为了按当前仓库里的 Dockerfile 重新构建，避免误用本机已有的同名镜像。节点 RPC URL 和 token 仍然只保存在浏览器 localStorage 里，不进镜像，也不用单独准备配置文件。

如果之前启动失败、容器在反复重启，先停掉再重新构建：

```bash
docker compose down
docker compose up -d --build
```

监控本机上的 Fiber 节点时，RPC URL 不要填 `http://127.0.0.1:8227`（在容器里会指向容器自己）。请改成 `http://host.docker.internal:8227`。公网或局域网里的节点，直接填原来的 http(s) 地址即可。

停止服务：

```bash
docker compose down
```

## 如何添加监控节点

1. 打开应用页面，左侧点击「添加监控节点」
2. 在弹窗中填写：
   - **Node Name**：节点名称，可不填，留空时会根据 URL 自动生成一个短标签
   - **RPC URL**：节点 JSON-RPC 地址，例如 `http://127.0.0.1:8227`
   - **Authorization (Optional)**：可选的 Bearer token，仅填写 token 本体
3. 点击「添加并开始监控」，节点会出现在左侧列表，并自动开始拉取数据。

节点信息会保存在浏览器 localStorage 中，关闭 / 打开浏览器后仍会保留，可随时在侧边栏删除。

## 与 Fiber 节点的交互

前端通过 `/api/rpc` 调用后端代理，代理再以 JSON-RPC 2.0 请求转发到请求体里指定的 `url`（通常为 Fiber 节点；Commitment Lock 视图中为 CKB 节点）。
当前与 Fiber 监控相关的方法主要包括：

- `node_info`
- `list_peers`
- `list_channels`（参数：`{ include_closed: true }`，用于概览统计、单节点 Channels 视图、Payment Hash / Channel Outpoint 扫描以及 TLC 监控）
- `graph_nodes` / `graph_channels`：
  - 单节点详情中的概览区块：通常 `limit: 0x14`（20 条）
  - **网络拓扑**视图：对二者分页拉取（例如每批 `0x64`），直到 `last_cursor` 为空，以绘制全图

Node Control 等视图还会按需调用其他 Fiber JSON-RPC（如 `connect_peer`、`open_channel`、`send_payment` 等）。

Commitment Lock 会通过 `src/lib/ckb.ts` 调用 CKB 链 RPC（如 `get_transaction` 及追踪所需的辅助调用），具体方法以实现为准。

TLC 监控通过只读的 `node_info`、`list_channels` 和 `list_peers` 核对节点、通道和对端。链上检查经 `src/lib/ckb.ts` 调用 `get_live_cell`、`get_transaction`、`get_header` 和 indexer 的 `get_transactions`，并发为 4。

代理会根据前端传入的配置构造请求：

- HTTP Header 中自动加上 `Authorization: Bearer {token}`（如果配置了 token）
- 请求体为标准 JSON-RPC 包装（`jsonrpc: "2.0"`, `id`, `method`, `params`）

## 安全注意事项

- 节点 RPC URL 与 token 仅保存在本地浏览器和本地 Node.js 代理中，请避免在不可信机器上保存生产环境密钥
- 如需在公网使用该面板，建议：
  - 将代理服务放置在内网或受保护的环境中
  - 使用反向代理 / API 网关增加额外的认证层
  - 为不同环境使用不同的 token，方便随时吊销

## 常见问题

- 看不到任何数据：
  - 确认 RPC URL 可在本机 curl 访问
  - 如节点有鉴权，确认已正确配置 token
  - 打开浏览器控制台，查看是否有 `RPC响应不是JSON` 或其他错误信息
- 某个节点一直处于 DOWN 状态：
  - 检查节点本身是否存活
  - 检查网络连通性（本机到节点端口是否可达）
  - 检查是否有防火墙 / 安全组阻断请求
- TLC 监控里强制关闭 channel 显示「未检查链上」或「链上检查失败」：
  - 确认本轮扫描已结束，并检查节点是否返回有效的链标识和 funding outpoint。点击「重新检查」获取最新链上凭据
  - 检查失败时，确认本机能访问对应的 CKB RPC；自定义链需先在页面上填写 CKB RPC URL
