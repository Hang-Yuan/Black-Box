---
title: 双向会话通道
version: 2
---

# 双向会话通道

在「设置 → 通用 → Codex 双向会话通道」连接。Black Box 会用本机 Codex CLI 注册 `blackbox_bridge` MCP；已有配置先备份，其他 MCP 配置保持原值。当前 Codex 对话需刷新 MCP 工具。Black Box 和 Codex 桌面均需运行。

| 发起方 | 选择和读取 | 发送 | 返回结果 |
|---|---|---|---|
| Black Box | `blackbox_host.list_codex_conversations`、`read_codex_conversation` | `send_codex_message` | `reply_message` |
| Codex | `blackbox_bridge.list_conversations`、`read_conversation` | `send_message` | `reply_message` |

复制列表返回的完整会话 ID。Codex ID 带 `codex:` 前缀。每次新请求使用新的 `client_key`；重试同一次发送复用原 key 和原参数。回信必须提供原始 `message_id`，由回执限定收件方和任务归属。投递完成表示对方已接受输入，工作完成需看关联回信。

默认 `steer`：运行中的会话接收引导，已加载的空闲会话启动下一轮。审批、压缩或状态不明确时保留排队状态。Codex 尚未加载的历史对话需要先在桌面打开一次；桌面离线时也保留消息。当前适配器使用 macOS 本机 Codex 桌面 IPC，只读读取 `state_5.sqlite` 的会话目录。未知协议或目录版本会保留待投递状态并显示原因。

长会话状态包按 Codex 原生 IPC 的 256 MiB 上限接收，只保留身份、工作目录、运行态和是否存在待处理交互；会话历史、思考和工具正文在解析时跳过。待投递卡片会区分等待打开会话、等待对方接收、连接离线、版本不兼容和投递受阻，详细原因可悬停查看。排队期间没有被目标接受，可通过原回执查询原因；重复发送新请求会形成新的待发消息。

消息明确标识 peer-agent 来源，继承目标会话当前模型及权限。源会话由传输层绑定；工具参数不能指定发送者。回信关联原请求，不要求再次确认收悉。重复请求由持久化回执去重；写入后连接丢失会标记「投递待核实」，不会自动重发。

两端还可用 `list_groups`、`create_group`、`rename_group`、`move_conversation_to_group` 管理 Black Box 侧边栏分组。创建时用新 UUID 作为 `group_id`，同一次重试复用该 UUID；workspace 从列表结果复制。会话只可移入同工作区的组，`ungrouped` 表示移出当前分组。原会话内容保留。

本机 HTTP 通道只绑定回环地址，使用每次启动生成的令牌；描述文件与目录分别为 0600 / 0700，并拒绝浏览器 Origin 请求。断开通道会等待正在投递的请求记录结果，随后停止收发，保留配置备份和消息回执。

验收入口：`bash scripts/run-isolated.sh cargo test --manifest-path src-tauri/Cargo.toml --lib`；原生通道测试通过 `BLACKBOX_BRIDGE_REPORT_DIR=<报告目录> bash scripts/run-isolated.sh python3 scripts/conversation-bridge-smoke.py` 运行。原生测试使用隔离 HOME、模拟 Codex IPC 和捕获的 Black Box stdin，不调用付费模型。生产环境真实模型双向回信另行验收。

大状态包回归由 Rust Unix socket 测试覆盖 64 MiB 分片传输、帧边界、状态提取和超限拒绝；原生通道测试可加 `BLACKBOX_BRIDGE_SNAPSHOT_PADDING_BYTES=67108864` 使用同等大小的模拟历史。显式指定 `BLACKBOX_CODEX_READONLY_PROBE_THREAD=<会话 UUID>` 后，可运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib codex_bridge::tests::live_read_only_snapshot -- --ignored --nocapture` 核对实际桌面状态，输出仅含状态元数据，不启动或引导会话。
