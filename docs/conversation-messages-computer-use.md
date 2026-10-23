---
title: 会话互发消息与 Computer Use
status: development
updated: 2026-10-22
---

# 会话互发消息与 Computer Use

会话消息与电脑工具从 0.14.85 起纳入本地版本；内部消息免二次确认从 0.14.89 起提供，新建会话、默认引导和关联卡片纳入 0.14.93，关联任务回信纳入 0.14.94。Black Box 与 Codex 的双向会话通道和分组工具见 [双向会话通道](conversation-bridge.md)，纳入 0.14.96；发布包与安装状态由独立发布回执记录。Claude CLI 继续负责会话推理和执行，Black Box 通过会话绑定的 `blackbox_host` MCP 服务提供消息与电脑工具。

## 入口与使用

开始会话后，顶栏提供“会话互发消息”和“电脑控制”两个入口。

### 会话消息

- 在消息面板选择目标会话、输入内容并发送，默认“引导”。目标正在运行且输入通道就绪时，消息进入当前任务的输入通道；目标空闲时启动下一轮。需要等待当前轮结束时可明确选择“排队”。
- 已选择工作目录的空白新会话也能被查找到、接收首条任务，无需先手动发消息。消息面板可选择“新建并启动会话”，填写标题和首条任务；Agent 同样可调用 `create_conversation`。
- 内部会话的查找、近期正文读取、发送、新建与回执查询直接执行，无需再次确认。待审批、压缩中、启动尚未就绪、恢复历史或停止中的目标会暂存消息，待输入通道可用后投递。
- 新建会话继承发起会话的工作目录与已保存的运行配置。已关闭的会话使用原 UUID、原工作目录和该会话保存的 Provider/模型续接；接收过程不切换当前前台会话。
- 消息保留来源，聊天中的来源入口可返回发送会话。关联会话卡片附在实际发送消息的那条助手回复下方，可点击打开；默认最多显示四个，可展开其余会话。同一回复内合并相同目标，不同回复各自保留本次发送的回执与回信状态。
- 卡片通过发送工具的结构化回执定位，继续聊天、收到新消息或重载历史时保持原回复归属。发送后尚无正式答复时显示在该次工具调用旁；中断后也保留在那里。查询回执、阅读其他会话或普通正文不会生成新卡片。消息面板手动发送且没有对应助手回复的记录继续在消息面板中查看。
- 接到任务后，Agent 使用 `reply_message(message_id, message, client_key)` 回传进度、阻碍或结果，无需人类再次批准。宿主核对收件人身份，将回信关联原消息并按引导方式送回来源会话；收件人不能改成其他会话。此授权仅覆盖原任务的回报，任务执行权限保持原样。回信不要求继续互相确认。
- 卡片始终显示状态标签与可选预览。关联回信按各自回执区分已收到、待投递、失败或结果待核实；历史未关联消息注明“未关联此任务”；对方仅在本地回答时注明“暂无回信记录”。本地回答与卡片预览不会自动发回来源会话。
- 回执区分“排队中”“投递中”“已引导”“已启动”“已续接”“已投递”及失败状态。历史回执没有投递方式证据时保持“已投递”。
- 升级时原“待授权”消息按原回执进入队列；已拒绝、已投递及结果待核实的消息保持原状态。
- 成功回执表示输入交给目标 CLI，任务完成仍由目标回复确认。“已引导”不会中断或重置原任务；等待人工处理的交互框也不会被消息当作答案填入。
- 重复使用同一发送键不会重复投递；新建会话与首条任务在同一事务中登记，同键重试返回原会话和原回执。断管或应用退出导致的投递结果不确定会保留待核实状态，不自动重发。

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
| `src-tauri/src/conversation_messages.rs` | SQLite 持久回执、原任务与回信关联、旧待授权队列迁移、幂等、排队、投递领取与中断状态 |
| `src-tauri/src/conversation_drafts.rs` | 空白会话身份登记、新建会话与首条任务的原子写入、移除标记 |
| `src-tauri/src/host_tools.rs` | 会话绑定的 loopback MCP、来源身份、可见历史读取、原生工具结果转发 |
| `src-tauri/src/computer_use.rs` | 按需 MCP 子进程、授权、桌面单会话占用、停止与超时 |
| `src/lib/conversation-message-delivery.ts` | 后台会话投递、原配置恢复、人机输入竞争处理 |
| `src/components/chat/ConversationTools.tsx` | 消息和电脑面板 |
| `src/components/chat/ConversationLinks.tsx` | 可点击的关联会话卡片、回信投递状态与本地动态区分 |
| `src/lib/conversation-link-anchors.ts` | 按原生发送回执将卡片绑定到当次答复，跨轮次与历史重载保持归属 |

消息数据库位于 Black Box 用户目录的 `conversation-messages.sqlite`，空白会话身份也保存在其中。首次启动使用预分配 UUID，出现原生 transcript 后沿用同一身份；只有 CLI 写入 transcript。电脑 profile 位于 `computer/<session UUID>/`。宿主端点只监听 loopback、使用短期随机 token、拒绝浏览器 Origin；MCP scratch 文件在 Unix 上为 0600。

每个会话只获得自己的宿主端点。发送方身份由宿主绑定，目标限于 Black Box 跟踪且未归档的会话；读取历史仅返回近期可见正文，排除 thinking、tool result 和 sidechain。消息投递保持幂等、每个目标仅一个领取者与发送限流。引导可越过明确要求稍后处理的排队消息，引导之间保持先后顺序；用户已排队的输入保持原样。`reply_message` 只接受已投递或正在完成投递结算的原任务；拒绝第三方、尚未投递的任务及针对回信再次自动回信。`message_status` 返回原消息及显式关联回信，各自保留实际投递状态。电脑工具继续使用独立的会话授权。

适配器使用 Black Box 的代理解析，支持 GUI 应用继承 macOS 系统代理。首次下载期限为 300 秒；已连接操作期限为 120 秒。参数错误可在原连接中纠正，传输中断和操作超时要求观察并重新连接。

## 已验收与开放边界

2026-10-22 卡片归属补充验收：1146 项前端测试通过，覆盖新轮次不继承卡片、相同目标多次发送、流式发送到答复完成、中断、幂等重试及原生 JSONL 重载。实际 `ChatPanel` 在独立浏览器中用合成数据验证原回复归属、新发送归属、回信状态更新与点击导航五项行为。外部模型调用为 0。证据入口为本机运行记录 `blackbox-message-anchors-20261022`；与关联回信修复一起纳入 0.14.94 待安装包，安装结果由独立回执确认。

2026-10-22 关联回信修复验收：1135 项前端测试、465 项 Rust 库测试通过（1 项原有忽略），TypeScript 与 production build 通过。数据库实测覆盖双向持久回执、来源绑定、重开与幂等、投递结算竞争及拒绝回信循环；实际卡片组件在隔离浏览器中验证状态标签、点击导航及待投递转已送达。外部模型调用为 0。尚未验证真实模型使用新工具完成两会话任务往返；模型服务端拒绝属于独立故障，不能以消息回执推定模型成功。证据入口为本机运行记录 `blackbox-peer-replies-20261022`，安装由 `blackbox-install-20261022-v94` 单独记录。

以下时间段为当时的验收记录，安装与发布以对应版本的独立回执为准。

2026-10-21 新建会话与默认引导开发验收：1124 项前端测试、459 项 Rust 库测试通过（1 项原有忽略），TypeScript 与 production build 通过。数据库实测覆盖空白身份持久化、首次任务原子写入、重复创建、旧回执迁移、移除后不复活及实际投递方式保留；前端状态测试覆盖运行中引导、显式排队、待审批与压缩阻塞、原配置续接和输入竞争。隔离 Chrome 使用实际组件、合成会话与模拟 bridge，完成卡片打开、空白目标、默认引导、显式排队、新建首条任务、回复预览及 620px 面板边界七项点击验证。此次没有外部模型调用；新路径的原生应用实测、构建安装与线上生效仍待后续验证。

以下为既有版本的验收记录：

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
