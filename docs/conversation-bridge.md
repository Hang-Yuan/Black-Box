---
title: 双向会话通道
version: 10
updated: 2026-12-06
---

# 双向会话通道

在「设置 → 通用 → Codex 双向会话通道」连接。Black Box 会用本机 Codex CLI 注册 `blackbox_bridge` MCP；已有配置先备份，其他 MCP 配置保持原值。当前 Codex 对话需刷新 MCP 工具。Black Box 和 Codex 桌面均需运行。

| 发起方 | 选择和读取 | 发送 | 返回结果 |
|---|---|---|---|
| Black Box | `blackbox_host.list_codex_conversations`、`read_codex_conversation` | `send_codex_message` | `reply_message` |
| Codex | `blackbox_bridge.list_conversations`、`read_conversation` | `send_message` | `reply_message` |

复制列表返回的完整会话 ID。Codex ID 带 `codex:` 前缀。每次新请求使用新的 `client_key`；重试同一次发送复用原 key 和原参数。回信必须提供原始 `message_id`，由回执限定收件方和任务归属。投递完成表示对方已接受输入，工作完成需看关联回信。

设置页的「发往 Codex 的新消息」提供两种接收方式。「自动引导当前回合」由用户固定接收行为，发送方请求 `queue` 的新消息也以 `steer` 投递；「遵循发送方安排」保留发送方指定的 `steer` / `queue`，未指定时使用 `steer`。已有安装升级后沿用发送方安排，用户选择保存在本机 `desktop-bridge/settings.json` 的 `codexDeliveryPolicy` 中，断开、重新连接和重启均保留。

每条回执的 `requestedDeliveryMode` 记录发送方请求，`deliveryMode` 记录实际采用的方式。原始请求参数与 `client_key` 绑定，设置改变后用原参数重试仍返回同一回执；历史消息的实际方式和终态保留。设置只作用于新建的 Codex 来信，不更改已有队列或 Black Box 内部会话。

有效方式为 `steer` 时按运行中 Codex 的连接能力投递：共享本机 app-server 支持直接送入当前回合；仍提供兼容即时引导接口的旧版桌面沿原接口投递。未启用共享连接的新版桌面使用原生持久队列，卡片显示“已进入 Codex 队列”，由桌面在空闲后接收。审批、压缩或状态不明确时保留消息，等待目标恢复可接收状态。

共享连接由 Codex 桌面经 `CODEX_CLI_PATH` 启动 Black Box 的 `--codex-desktop-relay` 入口。入口读取本机私有配置，以 exec 将自身替换为原厂签名 CLI，保持原生宿主直接拥有执行器。CLI 继续使用标准输入输出模式，原始 MCP 父进程绑定、桌面当次参数、登录环境和工具连接全部继承。一个执行器子进程逐字节转发桌面协议，并通过 Black Box 自有的私有 `blackbox-control.sock` 接收消息引导；仅转发投递所需 RPC，隔离请求 ID，将工具请求、审批和原生事件交回桌面。配置必须绑定已核验的 CLI 完整哈希、桌面可执行路径、Codex home，以及使用 CLI 覆盖入口时需要补回的工具工作目录和 Git 运行参数。桌面本次生成的 `CODEX_APP_TOOLS_PIPE_PATH` 必须继承，禁止保存旧值。

CLI 更新导致哈希变化时，启动入口和后台维护均自动核验同一授权 App 内的路径、OpenAI 签名、所需 RPC 请求格式及 Unix socket 初始化。探针使用空白临时 HOME、清空继承环境，不访问生产凭据或启动模型。核验成功后备份并原子更新 CLI 哈希，保留模型、工具和运行参数；并发核验由锁串行化。验证失败或更新尚未完成时保留原配置与具体原因，启动入口继续运行原 CLI。旧版本已经绕过转接器启动的进程需正常重启一次。

已存在有效配置且通道启用时，Black Box 在启动和每分钟核验自动连接。`local.blackbox.codex-desktop-relay` 登录服务调用 `--codex-relay-maintain`，在 GUI 关闭期间维护后续启动环境；服务缺失、禁用或环境丢失时自动恢复。替换配置前保留原文件，外部 CLI 覆盖保持原值。断开通道会撤销本产品的启动覆盖并禁用服务，保留配置供再次连接。维护过程不重启 Codex。已经绕过转接器启动的桌面需正常重启一次，后续普通重启沿固定入口自动连接。

设置页定期显示即时引导是否可用、自动连接是否就绪、是否需要首次重启及连接错误；`--codex-bridge-status` 提供只读诊断。开发隔离配置不会注册生产登录服务。没有已核验转接器配置的安装继续使用原生队列。

Black Box 核验私有目录和记录权限、实时桌面 → 原厂 CLI → 转发子进程的父子进程链、转发子进程的文件身份、socket 对端 PID、CLI 的 OpenAI 签名与 Codex home。Codex 发布原生 socket 软链接时，同时核验链接所属用户、入口目录、解析后的目标目录和 socket 权限，再连接已核验的目标并检查对端身份。共享模式不凭环境变量或 socket 存在判定。桌面退出后转发子进程只请求仍为其直接父进程的原厂 CLI 正常退出，并等待其结束；锁阻止重复执行器接管。桌面重启和本机配置启用需安排在当前任务允许的时机。安装 App 本身不代表桌面已经使用新连接。旧 WebSocket 转接器不再被标记为即时引导已就绪，首次切换需正常重启 Codex；后续重启沿持久入口恢复。

自动引导先读取实时状态与当前回合 ID，再用 `turn/steer` 的 `expectedTurnId` 条件提交。已保存的 v103 原生队列项须通过原生 `thread/queue/delete` 确认移除后才转入当前回合。每次提交前持久记录阶段；失去回执时保留待核实状态，不重新提交。完整接收回执确认后释放下一条消息，连续来信可以进入同一回合。模型与权限沿用目标会话。

确认当前回合可接收后，即时引导可通过已经持久交接的显式 `queue` 消息；等待消息保持原队列和回执。其他正在投递的引导及待核实控制交接继续阻止冲突投递。

原生队列路径独立发现正在运行的本用户 Codex App，核验 OpenAI 签名，并使用该 App 随附的 CLI；无须旧版私有 IPC 存在，也不访问受限的 app-tools 内部管道。仅启动处理元数据的 stdio worker，通过 `thread/queue/add` 保存带原回执 ID 的输入；worker 关闭后向同一 App 发送 `codex://threads/wake/<UUID>` 后台入口。原桌面负责恢复会话、消费队列与执行模型，沿用原会话模型及权限。worker 禁止恢复会话或执行模型，不直接改写 Codex 配置、会话文件或原生数据库。发送前重新核对 App 仍在运行；发现多份运行实例、签名不符或不支持的队列版本时保留消息并报告原因。

原生队列适配已覆盖 Codex 26.1120.50957 / CLI 0.171.0-alpha.13.2。旧版仍可通过本用户私有 IPC 的 v11/v13 状态快照执行即时引导，未知状态协议不进行该类发送；本机目录通过只读 `state_5.sqlite` 查询。

Black Box 在写入前持久记录唯一回执 ID；已交接的消息始终由该回执跟踪，重启后不再通过 IPC 或队列重复发送。只读检查 `queue_1.sqlite` 和 `thread_history_1.sqlite` 的必要元数据：原生队列中的输入显示「已进入 Codex 队列」，目标会话 `userMessage.clientId` 与原回执匹配后才显示「已投递」。队列条目消失、短暂无响应或唤醒命令成功都不能独自证明送达。无法确认的交接保留「投递结果待核实」并继续核对；后台唤醒失败会保留原队列并限频重试。

历史索引滞后的旧会话可从原生转写确认接收：目录与转写头必须指向同一目标会话，输入时间不得早于原请求，且用户输入必须与原始发送封装全文一致。队列触发回合按原生回合归属验证；当前回合的引导输入须额外匹配原生 `user_message.client_id`。仅提到回执、助手回复、引用文本或不完整记录均不计送达。读取限于转写头和末尾 16 MiB；越界路径与缺失证据继续保留待核实状态。确认后沿用原回执开放关联回信，不重发消息。

长会话状态包按 Codex 原生 IPC 的 256 MiB 上限接收，只保留身份、工作目录、运行态和是否存在待处理交互；会话历史、思考和工具正文在解析时跳过。待投递卡片会区分后台投递、唤醒重试、等待对方接收、连接离线、版本不兼容和投递受阻，详细原因可悬停查看。排队期间没有被目标接受，可通过原回执查询原因；重复发送新请求会形成新的待发消息。

消息明确标识 peer-agent 来源，继承目标会话当前模型及权限。源会话由传输层绑定；工具参数不能指定发送者。回信关联原请求，不要求再次确认收悉。重复请求由持久化回执去重；写入后连接丢失会标记「投递待核实」，不会自动重发。

Black Box 的来信展示按来源拆分。原生 CLI 将人类输入和来信合并为同一条 user 记录时，人类文字保留普通气泡，每封来信单独显示来源和可展开正文；内部回执与回复说明不作为正文展示。展示投影保留原记录 UUID、检查点和完整传输文本，不改写历史记录。各卡片独立展开，附件仍属于人类输入。

来信临时卡片以消息回执绑定迟到的原生记录；原生输入回显清除待落盘标记、附件 UUID 与回显 UUID 不同或延迟超过 30 秒时，仍只投影一张卡片。绑定同时核验来源、回执和正文；不同回执、混合人类输入及已确认的第二条原生记录分别保留。

发往 Black Box 的封装在说明行后记录 `Body length (UTF-16)`，正文后附带与回执 ID 对应的结束标记。长度按 JavaScript 字符串的 UTF-16 单元计算，解析时同时校验长度和结束标记，因此正文引用另一封来信也不会改变边界。后续人类输入仍显示为普通气泡。历史无边界封装按下一个完整来信头或记录末尾识别；旧格式无法仅凭文本区分追加在正文末尾的人类续写，尾部原文完整保留在卡片内。代码块中的封装示例、残缺头部和未通过边界校验的文本保留原样。

两端还可用 `list_groups`、`create_group`、`rename_group`、`move_conversation_to_group` 管理 Black Box 侧边栏分组。创建时用新 UUID 作为 `group_id`，同一次重试复用该 UUID；workspace 从列表结果复制。会话只可移入同工作区的组，`ungrouped` 表示移出当前分组。原会话内容保留。

## 创建并整理 Black Box 对话

`blackbox_host.create_conversation` 接受可选的 `group_id`。先用 `list_groups` 获取已有组，或用 `create_group` 建组，再把返回的组 ID 传入创建请求：

```json
{
  "title": "本周项目复核",
  "message": "检查本周项目的交付清单，并返回缺项。",
  "client_key": "weekly-review-creation-1",
  "group_id": "<同一工作区中已返回的组 UUID>"
}
```

新对话沿用发起方的项目和模型偏好；省略 `group_id` 时保持未分组。指定组必须存在且属于同一工作区，校验失败时不创建对话。分组落盘后才放行首条任务；中途重启会恢复尚未完成的分组操作，期间回执显示「正在整理任务组」。重试复用原 `client_key` 和全部参数，后续的人为移动或移出分组会保留。已有对话仍通过 `move_conversation_to_group` 整理，组名通过 `rename_group` 调整。

## 选择项目、模型和强度创建 Codex 对话

Black Box 侧提供两个 MCP 工具：

| 工具 | 用途 |
|---|---|
| `list_codex_creation_options` | 读取本机 Codex 已保存项目、模型及各模型支持的推理强度；传 `project_id` 可读取该项目的默认模型和强度。 |
| `create_codex_conversation` | 在选定项目中创建有标题的新对话，并通过持久消息通道投递首条任务。 |

先查询选项，再使用返回的实际值创建：

```json
{
  "title": "项目实现检查",
  "message": "检查当前项目的实现并汇报结果。",
  "client_key": "implementation-review-creation-1",
  "project_id": "<返回的项目 ID>",
  "model": "<返回的 model 值>",
  "reasoning_effort": "<该模型支持的 reasoningEffort 值>"
}
```

`title`、`message`、`client_key`、`project_id` 必填。省略 `model` 或 `reasoning_effort` 时沿用所选项目的配置；显式指定时校验模型及强度组合。项目有多个根目录时，可用 `project_path` 选择其中一个返回的路径，默认使用第一个。此接口支持本机已有项目；不创建项目、worktree 或云端环境。Codex 桌面与已连接的双向通道需可用。

创建使用与实际桌面匹配的 CLI，仅调用原生元数据接口，保存标题、项目和有效模型偏好。创建 worker 退出后，首条任务才交给现有持久投递器，模型执行归桌面负责。返回的 `targetId` 和消息回执可用于打开对话、查询投递及关联回信；收到创建回执尚不代表任务已经执行完毕。

同一 `client_key` 只绑定一组创建参数。请求中断后必须复用原 key；已完成创建直接返回原回执，原生创建响应丢失时按专属创建标记查回同一对话。身份无法确认或参数保存不完整时返回具体错误并保留记录，不盲建第二个对话；需核对现有对话后再继续。已被使用的未完成创建不会被重命名或改动项目。

本机 HTTP 通道只绑定回环地址，使用每次启动生成的令牌；描述文件与目录分别为 0600 / 0700，并拒绝浏览器 Origin 请求。断开通道会等待正在投递的请求记录结果，随后停止收发，保留配置备份和消息回执。

验收入口：`bash scripts/run-isolated.sh cargo test --manifest-path src-tauri/Cargo.toml --lib`；原生通道测试通过 `BLACKBOX_BRIDGE_REPORT_DIR=<报告目录> bash scripts/run-isolated.sh python3 scripts/conversation-bridge-smoke.py` 运行。原生测试使用隔离 HOME、模拟 Codex IPC 和捕获的 Black Box stdin，不调用付费模型。生产环境真实模型双向回信另行验收。

大状态包回归由 Rust Unix socket 测试覆盖 64 MiB 分片传输、帧边界、状态提取和超限拒绝；原生通道测试可加 `BLACKBOX_BRIDGE_SNAPSHOT_PADDING_BYTES=67108864` 使用同等大小的模拟历史。显式指定 `BLACKBOX_CODEX_READONLY_PROBE_THREAD=<会话 UUID>` 后，可运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib codex_bridge::tests::live_read_only_snapshot -- --ignored --nocapture` 核对实际桌面状态，输出仅含状态元数据，不启动或引导会话。

后台队列协议通过 `bash scripts/run-isolated.sh python3 scripts/native-codex-queue-smoke.py` 检查。该测试使用本机随 App 安装的 Codex CLI、独立 HOME 子目录和禁用的本机模型端口，调用实际 Rust 队列写入器；再模拟桌面协调器调用原生 resume / queue-start，核对原回执 ID 与已保存模型。它不向生产桌面发送 wake URL；真实桌面的后台唤醒与业务双向回信保持独立验收项。

共享执行器引导协议通过 `scripts/native-codex-steer-smoke.py` 检查，要求隔离 HOME 与开发标记，并使用足够短的临时路径容纳 Unix socket。它用 App 随附 CLI 和纯本机模拟模型响应，调用实际 Rust 引导适配器；分别在 paginated / legacy 会话连续投递三条消息、转入一条旧队列消息，核对八条原生输入各出现一次、归属原运行回合且没有残留队列，并复验适配器的接收识别。该测试不启动生产桌面，不读取生产凭据，不调用付费模型。桌面共享连接身份绑定与真实界面行为仍需切换后独立验证。

原生创建协议通过 `bash scripts/run-isolated.sh python3 scripts/native-codex-creation-smoke.py` 检查。使用隔离项目与禁用的本机模型端口，调用实际 Rust 创建适配器，核对进程退出后标题、项目、模型和强度仍保留，重复请求返回同一对话、首条任务只入队一次，以及原生执行器接受原回执 ID。已在 CLI `0.166.0-alpha.5.1` 验证；测试不向生产桌面发送 wake URL，不调用付费模型，生产桌面展示与业务回信另行验收。

独立桌面发现的只读探针：显式设置 `BLACKBOX_CODEX_READONLY_PROBE_THREAD=<现有会话 UUID>` 后运行 `codex_queue::tests::live_read_only_native_desktop` 忽略测试。它核验正在运行的 App 和 CLI 签名，并读取该会话队列；不写入输入、不调用 wake、不执行模型。开发隔离环境禁止向生产桌面发送 wake URL。

桌面转接器验收入口为 `scripts/native-codex-relay-smoke.py`：隔离 HOME 中启动 App 随附的实际 CLI，经转接器标准输入输出模拟桌面，核验原启动 PID 被原厂 CLI 继承、原生宿主仍为直接父进程、CLI 保持 stdio、原始 MCP parent PID 未变，以及启动参数、连续引导、旧队列转入和重启后的回执。覆盖连续两次重启，每次启动后重新投递，并核对显式等待消息在即时引导期间仍保留。投递前经过生产使用的 socket 路径校验，记录原生地址是否为软链接及其解析目标。模型由本机确定性响应服务模拟，不读取生产凭据。生产桌面的原生工具实际调用、真实进程归属和界面行为须在启用并重启后独立核对。

转接器在启动记录中固定自身文件的设备号、inode 和完整哈希。应用更新保留原执行文件时，可据此继续验证正在运行的旧转接器；副本、字节改变或父子进程关系改变均不能继承该身份。旧版记录缺少文件身份时，安装器只可在替换前确认该进程仍运行当前已核验安装体后补齐，保留原记录作为回退证据。
