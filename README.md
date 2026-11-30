# fiber-nodes-monits

基于 React + TypeScript + Vite 的 Fiber 多节点监控面板，用于同时观察多个 Fiber 节点的 JSON-RPC
状态。通过本地 Node.js 代理统一转发到各个节点的 RPC 接口，并展示关键指标与拓扑信息。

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
- Payment Hash 视图：
  - 输入 Payment Hash 后，自动对所有节点的 list_channels.pending_tlcs 进行扫描
  - 使用并发（默认 10）逐节点拉取 channels，展示扫描进度条
  - 表格中展示匹配 TLC 所在节点、channel、方向、金额、过期时间、TLC 状态、转发信息等
- Channel Outpoint 视图：
  - 输入 Channel Outpoint（_tx_hash:index_ 形式或片段），对所有节点执行 `list_channels`（`include_closed: true`）并匹配 `channel_outpoint`（**支持部分匹配**）
  - 并发与进度条行为与 Payment Hash 扫描一致（默认并发 10）
- TLC 监控视图（🛡 TLC 监控）：
  - 对所有节点并发（默认 10）调用 `node_info` + `list_channels`（`include_closed: true`），找出仍有 `pending_tlcs` 的 channel，以及处于强制关闭阶段的 channel（`ShuttingDown` + `WAITING_COMMITMENT_CONFIRMATION`，或 `Closed` + `UNCOOPERATIVE_*`）
  - TLC 表：逐条列出 TLC 所在节点、channel、方向、状态、金额、过期时间，标出它当前在链下还是链上（链下 · 通道正常 / 协商关闭中 / Stale，链上 · 等待 commitment 上链 / 结算中 / 已结算）以及判断原因；按「危险 / 警告 / 提示 / 正常」排序，可按需关注 / 未结 / 链下 / 链上 / 全部筛选
  - 节点已处理移除的 TLC（如出站 `RemoteRemoved`）可在「全部」查看，不因过期计入「未结」或「需关注」。通道仍在链上结算不等于这笔 TLC 待退款；若链上仍锁有匹配的 HTLC 或已有领取交易，则按链上记录判断
  - 强制关闭表：通过 CKB RPC 从 funding outpoint 开始追踪 commitment 交易和之后的每一笔结算交易，展示发起方、commitment 交易与上链时间、可领取时间（commitment 上链时间 + delay）、每一步解锁了什么（HTLC preimage 领取 / 超时退回、本方 / 对方余额），以及仍锁在链上的余额、HTLC 和 capacity
  - 扫描完成后自动检查仍在进行中的强关通道，以及转发记录指向、已被节点标为结算完毕的强关出站通道（同一 channel 5 分钟内不重复检查，已有最终结果的不再检查）；也可以单条「检查 / 重新检查」或「检查全部链上状态」。「追踪」会跳转到 Commitment Lock 视图并预填 funding 交易
  - 告警按当前节点判断。出站 TLC 由本方出资，链下已过期或进入安全窗口（默认 160 分钟）为危险，提前 60 分钟预警；链上已过期且经过 delay 仍未结算为警告，超过窗口为危险。入站由对方出资，仅因临期或过期显示提示，不等于已解决；涉及转发时，按本节点的转发通道、TLC 编号和支付哈希自动核对出站记录。能唯一匹配链上原像领取或超时退回时直接显示结论、出站金额和交易；仅标记移除、记录缺失或归属有歧义时标明结果未知。出站退款不等于入站已结。方向未知保留原告警等级，commitment 丢失、通道 Stale 等告警独立判断
  - 强关余额按实际广播方区分：对方强关时，witness 的 `0xFF` 领取本方余额、`0xFE` 领取对方余额；本方强关时相反。超过领取宽限期（60 分钟）后，仅对方余额尚存不计入「本方余额超时未领取」。只有解析到相应余额的领取记录才标注「已领取」，余额为零本身不是领取证明
  - 安全窗口可调；自动重扫默认关闭，可选每 1 / 5 / 15 分钟。两项设置保存在 `localStorage`（键名 `fiber-nodes-monits:tlcMonitor`）
  - 存在危险项时，浏览器标签页标题前会加上 `(N) ⚠`，顶部导航按钮显示需关注的数量
  - testnet / mainnet 节点使用内置的公共 CKB RPC；节点在自定义链上时，需要在页面上填写 CKB RPC URL 才能做链上检查
- RPC 调试视图：
  - 选择一个节点后，可手动输入任意 Fiber JSON-RPC 方法名与 JSON 形式的 params，通过统一代理直接发起调用
  - **快捷调用**：提供常用方法的一键模板填充，包括：
    - `send_payment`（按 invoice 支付）、`send_payment (keysend)`（按目标公钥 + 金额 keysend 支付）
    - `new_invoice`、`parse_invoice`（解析编码后的 invoice 字符串）
    - `get_payment`、`open_channel`、`shutdown_channel`
  - 点击快捷按钮会填充对应 Method 与 Params 模板，用户可在 Params 中补全或修改字段后点击「调用」
  - RPC 响应区域对长 JSON 做高度与横向溢出控制：在卡片内滚动、长行自动换行，避免撑破页面
- 网络拓扑视图：
  - 以左侧选中节点为数据源，分页拉取 `graph_nodes` / `graph_channels`（直至游标结束），用 D3 力导向图展示节点与通道边
  - 支持按全部 / 仅 CKB / 仅 UDT 筛选通道；可搜索节点、查找两节点间路径
  - **点击节点**：右侧打开节点详情（公钥、别名、地址、容量与费率统计等）
  - **点击两节点之间的连线**：右侧打开**通道详情**；边上若合并了多条通道（虚线），会逐条列出 `channel_outpoint`、容量、费率（含 graph 中的节点1/节点2 费率）、UDT type script 等，并支持复制 outpoint 与端点公钥
- Commitment Lock（链上 commitment 追踪）：
  - 面向 CKB 链上 Fiber **LN commitment** 相关交易：可选择 testnet / mainnet / 自定义 RPC 与 commitment **code hash**，输入交易哈希后拉取并解析 lock / witness，并展示链上步骤追踪（实现见 `src/lib/ckb.ts`）
  - 输入 funding 或节点已知的 commitment 交易哈希时，可扫描监控节点的 `node_info` + `list_channels`（含关闭通道），关联 channel ID、funding outpoint、对端公钥与节点当前默认出资地址。Transaction Trace 完成后，还会用追踪交易的哈希、输入所花费的完整 outpoint 和已知 commitment 交易的花费关系再次匹配；也可单独点击「查找关联通道」
  - 若追踪交易输入/输出的锁脚本与节点当前默认出资锁脚本一致，会单列地址线索；地址相同不等于通道归属或收款权证明
  - 每个命中节点的通道记录默认展开，显示本次 `list_channels` 返回的全部字段（包括完整哈希、双方余额、每条 pending TLC 和版本新增字段），支持复制完整通道 JSON。点击「对照下方交易」的序号可直接跳到对应的 Transaction Trace 步骤
  - 交易明细的输入/输出单元格显示可复制的锁脚本地址（testnet / mainnet）。节点当前默认出资地址不等于历史出资或结算收款地址；后续结算交易哈希、已清理通道或不可达节点可能找不到关联
  - 请求经同一 `/api/rpc` 代理发往 **CKB JSON-RPC** 端点（与 Fiber 节点 URL 无关）
- Node Control（节点控制台）：
  - 需在左侧选中一个监控节点；提供分标签页的快捷表单，覆盖常见操作：`connect_peer`、`open_channel`、`new_invoice`、`send_payment`、`get_payment`、`get_invoice`、`shutdown_channel` 等（底层仍为 Fiber JSON-RPC）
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
├─ server/
│  ├─ dev.ts          # 开发环境入口（npm run dev）
│  ├─ prod.ts         # 生产环境入口（npm start）
│  └─ rpcProxy.ts     # JSON-RPC 代理：/api/rpc → 任意 HTTP(S) JSON-RPC（Fiber 或 CKB）
├─ src/
│  ├─ App.tsx         # 主页面和 UI 逻辑（含 CommitmentTraceView、TlcMonitorView 等内联组件）
│  ├─ App.css         # 页面样式
│  ├─ index.css       # 全局样式与变量
│  ├─ components/
│  │  ├─ NetworkTopology.tsx   # 网络拓扑（D3 + graph_*）
│  │  └─ NetworkTopology.css
│  ├─ lib/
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

TLC 监控视图对每个节点只调用只读的 `node_info`（取 `chain_hash` 判断网络）和 `list_channels`。强制关闭 channel 的链上检查同样经 `src/lib/ckb.ts` 调用 CKB RPC：`get_live_cell`、`get_transaction`、`get_header`，以及 indexer 的 `get_transactions`（按 lock script 查找花费交易），并发为 4。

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
  - Fiber 状态为 `Closed` + `UNCOOPERATIVE_*`（没有 `WAITING_ONCHAIN_SETTLEMENT`）的 channel 不会自动检查，可点该行的「检查」
  - 检查失败时，确认本机能访问对应的 CKB RPC；自定义链需先在页面上填写 CKB RPC URL
