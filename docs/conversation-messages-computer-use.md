---
title: 会话互发消息与 Computer Use
status: local-release
updated: 2026-10-20
---

# 会话互发消息与 Computer Use

会话消息与电脑工具从 0.14.85 起纳入本地版本；下述内部消息免二次确认行为纳入 0.14.89 候选。当前覆盖 Black Box 内交互会话；发布包与安装状态由独立发布回执记录。Claude CLI 继续负责会话推理和执行，Black Box 通过会话绑定的 `blackbox_host` MCP 服务提供消息与电脑工具。

## 入口与使用

开始会话后，顶栏提供“会话互发消息”和“电脑控制”两个入口。

### 会话消息

- 在消息面板选择目标会话、输入内容并发送，目标空闲时接收。
- 也可要求 Agent 查找会话并发送。内部会话的查找、近期正文读取、发送与回执查询直接执行，消息进入投递队列，无需再次确认。
- 目标忙碌或等待人工输入时继续排队。已关闭的会话使用原 UUID、原工作目录和该会话保存的 Provider/模型续接；接收过程不切换当前前台会话。
- 消息保留来源，聊天中的来源入口可返回发送会话。消息面板显示排队、投递中、已投递及失败状态。
- 升级时原“待授权”消息按原回执进入队列；已拒绝、已投递及结果待核实的消息保持原状态。
- “已投递”表示输入交给目标 CLI。完成与回复需要读取目标会话确认。
- 重复使用同一发送键不会重复投递。断管或应用退出导致的投递结果不确定会保留待核实状态，不自动重发。

### Computer Use

- 在当前会话的电脑面板启用浏览器或 macOS 桌面，再要求 Agent 操作具体页面/应用。
- 浏览器使用每个会话独立的 Chrome profile。首次连接下载工具，需要 Node.js 22+ 和 Chrome。
- 桌面需要 macOS 15+、屏幕录制和辅助功能权限，调用 Peekaboo 的截图、Accessibility、点击、输入和窗口工具。使用已经运行的明确目标应用；上游默认采用后台操作，部分前台操作不在本版本能力内。
- 检查连接只验证工具服务与工具列表。具体应用动作还受系统权限和控件支持影响。
- “停止全部电脑控制”在连接期间也可点击，撤销授权并终止适配器。授权在应用退出或对应 Claude 进程结束后失效。桌面同时只允许一个会话持有控制权。
- 操作结果不确定时，必须重新观察同一窗口再决定后续动作。宿主保留上游回执，并把“已派发、先观察、勿重复”的要求放入模型可见正文。

## Codex 参照与开源选择

| 对象 | 可复用机制 | 本次处理 |
|---|---|---|
| Codex App Server | thread 身份、start/resume、turn/start、steer/interrupt 与完成事件 | 借鉴目标身份和轮次投递，调用 Black Box 现有 Claude 输入通道 |
| Codex 开源 multi-agent send_input | Agent ID、投递回执、可选中断 | 参考其收件人与回执语义；独立持久会话继续采用 Black Box session UUID |
| Codex Desktop Computer Use | 工具发现、应用授权、观察后操作、停止/接管 | 参考产品流程；桌面插件实现不等于开源 CLI 本身 |
| Playwright MCP，Apache-2.0 | 浏览器页面与元素工具、图片结果、独立 profile | 接入固定版本 `@playwright/mcp@0.0.83` |
| Peekaboo，MIT | macOS 截图、AX 元素与后台操作 | 接入固定版本 `@steipete/peekaboo@4.9.4` |
| Cua | 跨平台 driver 与可选视觉组件 | 后续跨平台候选；组件许可证分别核对，不将整个生态统称为 MIT |
| browser-use，MIT | 自有模型循环驱动浏览任务 | 保留为参考，本次继续由当前 Claude 会话推理 |

Claude 官方 Computer Use 当前有交互模式与账号/Provider 限制。Black Box 使用 `--print` 和可选第三方 Provider，因此采用独立宿主 MCP 适配器。它们按需启动，不增加另一个 LLM Agent。

官方证据：

- [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- [Codex Computer Use](https://developers.openai.com/codex/computer-use)
- [Codex open-source multi-agent handler](https://github.com/openai/codex/tree/536f86e5cc9ec1ff38457d099bf320b9d08eeeba/codex-rs/core/src/tools/handlers/multi_agents)
- [Claude Code Computer Use](https://code.claude.com/docs/en/computer-use)
- [Playwright MCP](https://github.com/microsoft/playwright-mcp)
- [Peekaboo MCP](https://github.com/openclaw/Peekaboo/blob/main/docs/MCP.md)
- [Cua driver](https://github.com/trycua/cua/blob/main/libs/cua-driver/README.md)
- [browser-use](https://github.com/browser-use/browser-use)
- [OpenClaw session tools](https://github.com/openclaw/openclaw/blob/main/docs/concepts/session-tool.md)

## 实现位置

| 文件 | 职责 |
|---|---|
| `src-tauri/src/conversation_messages.rs` | SQLite 持久回执、旧待授权队列迁移、幂等、排队、投递领取与中断状态 |
| `src-tauri/src/host_tools.rs` | 会话绑定的 loopback MCP、来源身份、可见历史读取、原生工具结果转发 |
| `src-tauri/src/computer_use.rs` | 按需 MCP 子进程、授权、桌面单会话占用、停止与超时 |
| `src/lib/conversation-message-delivery.ts` | 后台会话投递、原配置恢复、人机输入竞争处理 |
| `src/components/chat/ConversationTools.tsx` | 消息和电脑面板 |

消息数据库位于 Black Box 用户目录的 `conversation-messages.sqlite`。电脑 profile 位于 `computer/<session UUID>/`。消息数据库不会重写 Claude transcript。宿主端点只监听 loopback、使用短期随机 token、拒绝浏览器 Origin；MCP scratch 文件在 Unix 上为 0600。

每个会话只获得自己的宿主端点。发送方身份由宿主绑定，目标限于 Black Box 跟踪且未归档的会话；读取历史仅返回近期可见正文，排除 thinking、tool result 和 sidechain。消息投递保持幂等、按目标排队与发送限流。收到一条消息不自动授权无限互相回复。电脑工具继续使用独立的会话授权。

适配器使用 Black Box 的代理解析，支持 GUI 应用继承 macOS 系统代理。首次下载期限为 300 秒；已连接操作期限为 120 秒。参数错误可在原连接中纠正，传输中断和操作超时要求观察并重新连接。

## 已验收与开放边界

验收使用隔离用户目录、隔离工作区、真实 Claude CLI 和本地模拟模型响应服务。浏览器与桌面操作使用真实上游工具；不将模拟响应测试等同于真实模型的自主任务成功率。

| 验收 | 结果 |
|---|---|
| 完整前端回归 | 130 文件、1005 项通过 |
| TypeScript、Vite production build | 通过 |
| Rust 完整库测试 | 423 项通过，1 项原有忽略 |
| 原生 CLI 发现宿主工具 | 六个工具均进入真实 CLI 的请求工具表 |
| 0.14.85 消息投递、后台接收、重复请求、忙碌排队 | 通过；0.14.89 免二次确认改动单独验收 |
| 应用重启后恢复目标原 UUID、工作目录、Provider/模型 | 通过 |
| Playwright 页面打开、元素读取、填写、点击、图片回传 | 通过；24 个开放工具 |
| Peekaboo 指定窗口截图、AX 读取、后台点击、键盘输入、窗口调整 | 通过；18 个开放工具 |
| 桌面结果不确定 | 原回执保留；重新观察验证点击生效；AXSetValue 未确认时，经观察后采用明确替换输入验证 |
| 900×600 / 1280×800 面板 | 原生窗口截图与边界通过 |
| 停止电脑控制 | 授权清除、后续调用拒绝，隔离 Chrome 子进程退出 |

0.14.89 免二次确认改动于 2026-10-20 单独验收：451 项 Rust 测试通过（1 项原有忽略），44 项相关前端测试、TypeScript 与 production build 通过。隔离原生应用使用 Claude CLI 2.1.303 与本地模拟响应，Manual 模式下实际调用 `send_message` 后目标收到消息，授权卡数量为 0；同键重试未重复投递，双向可见历史读取、目标忙时排队并在空闲后接收均通过。电脑授权关闭时调用仍被拒绝。旧“待授权”回执迁移由数据库重开测试覆盖。该候选尚未安装，真实业务会话与配置未改动。

尚未覆盖：Windows/Linux 实机、每个第三方应用的所有控件、真实模型自主执行长任务、按应用/动作细分的桌面权限策略、Scheduled 使用这些宿主工具、发布包与升级安装。原有大版本 E01/E02 全量验收仍保持开放。

上游页面内容和其他会话文本均作为任务数据处理。用户应通过现有 Claude 权限模式审阅需要批准的工具调用；会话级电脑授权与高影响动作的人工批准具有不同粒度。
