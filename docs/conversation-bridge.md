---
title: 双向会话通道
version: 3
---

# 双向会话通道

在「设置 → 通用 → Codex 双向会话通道」连接。Black Box 会用本机 Codex CLI 注册 `blackbox_bridge` MCP；已有配置先备份，其他 MCP 配置保持原值。当前 Codex 对话需刷新 MCP 工具。Black Box 和 Codex 桌面均需运行。

| 发起方 | 选择和读取 | 发送 | 返回结果 |
|---|---|---|---|
| Black Box | `blackbox_host.list_codex_conversations`、`read_codex_conversation` | `send_codex_message` | `reply_message` |
| Codex | `blackbox_bridge.list_conversations`、`read_conversation` | `send_message` | `reply_message` |

复制列表返回的完整会话 ID。Codex ID 带 `codex:` 前缀。每次新请求使用新的 `client_key`；重试同一次发送复用原 key 和原参数。回信必须提供原始 `message_id`，由回执限定收件方和任务归属。投递完成表示对方已接受输入，工作完成需看关联回信。

默认 `steer`：运行中的会话接收引导，已加载的空闲会话启动下一轮。审批、压缩或状态不明确时保留排队状态。Codex 尚未加载的历史对话通过原生持久队列与后台唤醒入口恢复，无需切换窗口打开对话；桌面离线时保留消息，连接恢复后继续。当前适配器使用 macOS 本机 Codex 桌面 IPC，只读读取 `state_5.sqlite` 的会话目录。未知协议或目录版本会保留待投递状态并显示原因。

未加载会话的交接过程：私有 IPC 明确返回没有已加载的 owner 后，使用该 socket 所属 App 随附的 CLI，短暂启动仅处理队列元数据的 stdio worker，通过 `thread/queue/add` 保存输入；worker 关闭后向同一 App 发送 `codex://threads/wake/<UUID>` 后台入口。原桌面负责恢复会话、消费队列与执行模型，沿用原会话的模型和权限。队列 worker 禁止恢复会话或执行模型，也不修改配置、会话文件或原生数据库。此入口依据 Codex 26.1021.31345 / CLI 0.164.0-alpha.11.1 的原生队列协议；实际桌面须支持并启用原生队列消费。

Black Box 在写入前持久记录唯一回执 ID；已交接的消息始终由该回执跟踪，重启后不再通过 IPC 或队列重复发送。只读检查 `queue_1.sqlite` 和 `thread_history_1.sqlite` 的必要元数据：原生队列中的输入显示「正在后台投递」，目标会话 `userMessage.clientId` 与原回执匹配后才显示「已投递」。队列条目消失、短暂无响应或唤醒命令成功都不能独自证明送达。无法确认的交接保留「投递结果待核实」并继续核对；后台唤醒失败会保留原队列并限频重试。

历史索引滞后的旧会话可从原生转写确认接收：目录与转写头必须指向同一目标会话，原生回合须由队列触发，输入时间不得早于原请求，且该回合的用户输入必须与原始发送封装全文一致。仅提到回执、助手回复、引用文本或不完整记录均不计送达。读取限于转写头和末尾 16 MiB；越界路径与缺失证据继续保留待核实状态。确认后沿用原回执开放关联回信，不重发消息。

长会话状态包按 Codex 原生 IPC 的 256 MiB 上限接收，只保留身份、工作目录、运行态和是否存在待处理交互；会话历史、思考和工具正文在解析时跳过。待投递卡片会区分后台投递、唤醒重试、等待对方接收、连接离线、版本不兼容和投递受阻，详细原因可悬停查看。排队期间没有被目标接受，可通过原回执查询原因；重复发送新请求会形成新的待发消息。

消息明确标识 peer-agent 来源，继承目标会话当前模型及权限。源会话由传输层绑定；工具参数不能指定发送者。回信关联原请求，不要求再次确认收悉。重复请求由持久化回执去重；写入后连接丢失会标记「投递待核实」，不会自动重发。

两端还可用 `list_groups`、`create_group`、`rename_group`、`move_conversation_to_group` 管理 Black Box 侧边栏分组。创建时用新 UUID 作为 `group_id`，同一次重试复用该 UUID；workspace 从列表结果复制。会话只可移入同工作区的组，`ungrouped` 表示移出当前分组。原会话内容保留。

本机 HTTP 通道只绑定回环地址，使用每次启动生成的令牌；描述文件与目录分别为 0600 / 0700，并拒绝浏览器 Origin 请求。断开通道会等待正在投递的请求记录结果，随后停止收发，保留配置备份和消息回执。

验收入口：`bash scripts/run-isolated.sh cargo test --manifest-path src-tauri/Cargo.toml --lib`；原生通道测试通过 `BLACKBOX_BRIDGE_REPORT_DIR=<报告目录> bash scripts/run-isolated.sh python3 scripts/conversation-bridge-smoke.py` 运行。原生测试使用隔离 HOME、模拟 Codex IPC 和捕获的 Black Box stdin，不调用付费模型。生产环境真实模型双向回信另行验收。

大状态包回归由 Rust Unix socket 测试覆盖 64 MiB 分片传输、帧边界、状态提取和超限拒绝；原生通道测试可加 `BLACKBOX_BRIDGE_SNAPSHOT_PADDING_BYTES=67108864` 使用同等大小的模拟历史。显式指定 `BLACKBOX_CODEX_READONLY_PROBE_THREAD=<会话 UUID>` 后，可运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib codex_bridge::tests::live_read_only_snapshot -- --ignored --nocapture` 核对实际桌面状态，输出仅含状态元数据，不启动或引导会话。

后台队列协议通过 `bash scripts/run-isolated.sh python3 scripts/native-codex-queue-smoke.py` 检查。该测试使用本机随 App 安装的 Codex CLI、独立 HOME 子目录和禁用的本机模型端口，调用实际 Rust 队列写入器；再模拟桌面协调器调用原生 resume / queue-start，核对原回执 ID 与已保存模型。它不向生产桌面发送 wake URL；真实桌面的后台唤醒与业务双向回信保持独立验收项。
