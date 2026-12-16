# Taskpin

个人本地 AI 任务看板：把任务丢上看板，Agent 认领执行，你只管验收。

浏览器看板 UI + REST API + SQLite + `taskctl` CLI + Agent Skill 协议。**零 npm 依赖**，只用 Node 内置模块（`node:http` / `node:sqlite` / `node:test`），Node.js ≥ 22.5 即可运行，无构建步骤。

<p>
  <img src="docs/screenshot-desktop.png" width="60%" alt="桌面端看板">
  <img src="docs/screenshot-mobile-board.png" width="18%" alt="手机端看板">
  <img src="docs/screenshot-mobile.png" width="18%" alt="手机端任务详情">
</p>

```
你（浏览器/手机看板）                       Agent（Codex / Kimi / Reasonix / DSH）
      |                                       |
      | 建任务、排进 todo                      | taskctl list --status todo
      v                                       v
   SQLite  ←——————— taskctl claim <id>（原子认领）
      ^                                       |
      |                                       | 实现 + 自验证
      | 验收 → done                            | comment + 置 in_review
      └──────── SSE 实时刷新 ←—————————————————┘
```

## 特性

- **多 Agent 执行**：从看板一键拉起 Codex / Kimi / Reasonix / DSH（DeepSeek Harness）执行任务，可指定模型、思考强度、权限；不需要的 Agent 可在设置页停用
- **实时输出**：执行中卡片上的 agent 名/用时可点开输出弹框，实时滚动显示思考/输出流（3s 轮询，自动滚底）
- **异常退出告警**：Agent 进程非零退出的任务卡片标红（⚠ 异常退出角标），下次执行或正常结束自动消除
- **额度一览**：顶栏常驻 💰 余额胶囊（`¥余额 · 5H xx% · 7D yy% · ⚡算力`，DeepSeek 钱包余额 + Kimi 5h 窗口/周额度百分比 + Genispace 算力余额 tokens，用量 ≥80% 变琥珀、≥95% 变红），hover/点按展开明细浮层（余额、用量条、重置时间、刷新按钮）；启动自动拉取 + 每 30 分钟自动刷新。全部走元数据接口、不消耗模型 token，60s 缓存。Genispace 的平台 API key 在设置页「Genispace API Key」配置（留空则自动从 `~/.cc-switch/cc-switch.db` 的 codex provider 配置发现）。接口回传的是 UTC 时间（`reset_time`/`fetched_at`），前端按本机时区渲染（`public/timefmt.js`，自动 +8），不再原样截 UTC 串
- **问答模式**：执行前的需求澄清——Agent 只讨论不实现，通过评论来回问答，把需求/规则/验收标准写回任务描述；待规划/待办/阻塞可发起
- **合并融合**：顶栏 ☑ 进入多选，勾选 2~5 个任务（已取消/进行中除外）点「合并融合」——Agent 把多个相关任务融合成一个新需求（统一表述 + 融合说明 + 逐条保留的验收标准），草案随融合执行进入「进行中」，融合结果交付待验收；验收后直接「▶ 执行」即确认合并（源任务自动取消），觉得融合的不行就取消草案（源任务自动保留），草案详情也保留「确认合并/放弃合并」按钮兜底
- **验收标准前置**：开发类任务没有「验收标准」时 Agent 不动手，给草案并进阻塞问你；交付时对照标准逐条自验证
- **开工确认**：开发类任务只有用户明确说了「开工」（描述或评论）才开始实现；没说时 Agent 给实现计划发 `[提问]` 并置「阻塞」，答复「开工」自动续跑动工
- **会话续跑**：打回重做时恢复原 CLI 会话（`codex exec resume` / `kimi -S` / `reasonix run --resume`），Agent 记得上轮细节；DSH 的 headless 模式不支持续跑（每次新会话），跨 Agent 同样靠评论继承记忆
- **执行中提问**：Agent 遇到需要你决策的事会发 `[提问]` 评论并把任务置「阻塞」；抽屉底部评论框自动进入「答复模式」（高亮 + 「答复并继续」），提交即答复并自动续跑会话——评论与答复共用一个输入框
- **快捷执行**：任务执行过后，详情里的执行入口变成拆分按钮——主区「▶ 执行 · agent」用上次的模型/思考/权限一键再跑，不再弹选择面板；▾ 下拉里有「💬 问答 · agent」和「⚙ 更换工具/参数…」（打开面板改工具或参数）
- **评论折叠**：任务详情默认只显示「最新一轮」对话，更早评论收进「▸ 查看更早评论」折叠条，点击展开按原顺序查看
- **语音播报**：任务详情「最新一轮」旁 🔊 一键朗读 Agent 回答——免费、不烧 token；优先用浏览器内置 Web Speech API（手机端本机发声），浏览器不支持时自动走服务端 Windows SAPI 离线合成兜底；自动剥离 markdown、按句分段朗读，再点一次中断
- **项目记忆与规则**：任务验收进 `done` 后不再自动写记忆；详情里的「🧠 整理记忆」由用户选择 Agent/模型并手动开始分析。分析只读完整描述、全部评论、附件和交付文档，同时对照本项目已有记忆生成 `new / duplicate / update / conflict` 候选；用户逐条勾选后才写入，补充/冲突覆盖还有二次确认和 revision 并发保护。项目之间的记忆强制隔离；已有记忆可在审核弹窗中全文查看。执行 prompt 自动注入「最近 N 条全文 + BM25 检索命中（含时间衰减）」，并要求 Agent 每次执行（含续跑、跨 Agent、问答和融合）先核对、再写 `[memory-check]` 评论说明采用/无关/冲突项。普通 Agent 用 `taskctl memory search`，DSH 用 `taskboard_memory_search` 插件工具；`claim` 同时返回可直接阅读的 `memory_brief`。超出最近 50 条的旧记忆折叠归档到 `.taskpin/TASKBOARD_MEMORY.archive.md`。跨任务规则可沉淀到 `.taskpin/TASKBOARD_RULES.md`，执行和问答都会先读
- **归档库**：已完成任务可按需归档，归档后从主看板和全局文档库隐藏，只出现在顶栏「📦 归档库」；归档任务保持只读且完整保留评论、附件与交付文档快照。待验收详情支持「✓ 仅验收」和「📦 验收并归档」，已完成详情支持「📦 仅归档」；归档库可搜索、按项目筛选、批量恢复，或移入回收站。归档与回收站生命周期独立，回收站恢复后任务仍保持归档
- **任务交付文档与 HTML 页面**：Agent 生成的 Markdown / HTML 可登记为任务产物，交付评论与任务详情立即出现可点击的卡片；HTML 卡片一键新标签打开，也可在看板内沙箱预览、查看源码、下载、复制带版本链接。Markdown 支持渲染阅读；同一文件重复登记保留历史版本。顶栏 📄 文档库支持跨任务搜索、项目筛选与最新版/全部版本切换，手机端全屏阅读
- **任务标签**：任务可挂多个标签（明细抽屉维护，≤8 个/单个 ≤20 字符），卡片标题下方以胶带风胶囊展示
- **待验收未查看标记**：「待验收」列新交付、还没打开看过的卡片带金色标记（绿底泛金渐变 + 金图钉 + 「● 待查看」胶囊），打开详情即恢复纯绿；任务再有更新（如打回重做后重新交付）会重新亮起。已查看状态存服务端，手机/PC 各端一致、实时同步
- **多项目**：每个项目可配多个仓库路径（查找范围）和一个主目录（工作目录）；顶栏项目筛选支持多选（checkbox 面板，选中态本地持久化），「全部项目」总览视图
- **手机可用**：移动端纵向手风琴布局 + 按钮操作，不依赖拖拽；内置 cloudflared 隧道管理，一键把看板暴露到公网
- **自定义提示词**：执行（新会话/续跑）、问答、融合四个模板都可在设置页查看、修改、恢复默认
- **亮暗双主题**，SSE 实时刷新（`taskctl` CLI 直写 SQLite 也会经数据库文件监听触发广播），乐观锁防并发冲突，原子认领防重复执行；对话框点外部不关闭，操作按钮带 loading 防重复点击

<img src="docs/screenshot-settings.png" width="60%" alt="设置页：项目、Agent 开关、提示词模板">

## 快速开始

```bash
npm start            # 或 node server/index.mjs
npm run dev          # 开发模式：node --watch，改动服务端代码自动重启（前端是静态文件，刷新页面即可）
# 打开 http://127.0.0.1:47824
```

- 看板列：`待规划 / 待办 / 进行中 / 阻塞 / 待验收 / 已完成`，`已取消` 默认隐藏（设置页可开启显示）。
- 桌面端可直接拖拽卡片改状态；手机端点卡片进详情，用状态按钮操作。
- **回收站与批量清理**：待规划/待办/阻塞/待验收/已完成/已取消都可在详情直接「移入回收站」，无需先取消；活跃执行（含问答）须先停止。顶栏 ☑ 多选后可批量移入；顶栏 🗑 回收站支持按关键词/项目/原状态筛选，单个或批量恢复、彻底删除，以及「清空回收站」。移入保留原状态、评论、附件和交付快照，恢复后回到原状态；彻底删除不可恢复并清理这些关联数据，但项目记忆和源文件保留。回收站无定时自动清空。
- **归档与回收站分离**：只有「已完成」任务可以归档；归档后默认从主看板与全局文档库隐藏，在顶栏 📦 归档库查看。归档任务只读，评论、附件与交付快照仍可查看；恢复后回到「已完成」。归档任务也可移入回收站，之后从回收站恢复时仍保持归档。
- 状态机：`待规划 → 待办 → 进行中 → 待验收 → 已完成`；「进行中」可进「阻塞」（答复后回「待办」继续），各活动状态可进「已取消」（终态）。进「已完成」必须由用户验收，Agent 无法自判完成；「待验收」可回退「进行中」（打回重做）或「待办」「待规划」（重新规划）；「已完成」允许回退到「待办」「待规划」或取消。
- 数据默认在 `~/.codex-task-dashiboard/taskboard.sqlite`（`TASKBOARD_DB` 可覆盖）。
- **评论可附图片/文件**：在评论框直接粘贴截图，或点 📎 选择图片/文件（合计 ≤6 个；图片 png/jpg/gif/webp ≤8MB，文件 pdf/doc/docx/xls/xlsx/ppt/pptx/md/txt/csv/zip ≤15MB）。附件存数据库同目录的 `attachments/`；图片在评论里显示缩略图（点击看原图），文件显示为文件卡（文件名/大小/类型，点击下载、下载文件名 = 原始文件名）；提交带附件的评论有实时上传进度条。Agent 执行时会从 `taskctl show` 拿到附件的本地绝对路径，可直接读图/读文本类文件。
- **Markdown / HTML 交付产物**：Agent 用 `taskctl doc add <任务id> --path <文件路径> [--title <标题>]` 登记任务生成的 `.md` / `.markdown` / `.html` / `.htm` 文件（DSH 用 `taskboard_document` 工具）。仅限项目主目录内、≤2MB 的 UTF-8 文本；看板把当时内容保存为 `<db 目录>/documents/` 下的不可变快照，同一任务的同一源文件重复登记生成新版本（不传标题时保留原展示标题），索引与快照不会改动源文件。登记自动产生带卡片的 Agent 评论，任务详情和顶栏 📄 文档库也可打开。Markdown 阅读器支持渲染/原文、历史版本、下载、复制源路径与 `#document=<id>&v=<版本>` 同域链接。HTML 卡片直接打开 `/html-preview.html?id=<id>&v=<版本>`（不带 v 为最新版），返回的 `preview_url` 可附在交付评论里；阅读器另有沙箱预览、源码、下载和复制链接。HTML 须为自包含单文件（CSS/JS/图片内联或用 data URL；可引外部 http(s) 资源，但网络 fetch 被禁），本地相对资源不会进入快照；预览与看板登录态隔离，隧道链接的 Token 只放在预览外壳的 `#token=` 中，不暴露给 HTML。对应 API：`POST /api/tasks/:id/documents {path,title?}`、`GET /api/documents`、`GET /api/documents/:id?version=N`、`GET /api/documents/:id/preview?version=N`（HTML 原始快照）。

## 手机访问（内网穿透）

顶栏 🌐 按钮（仅本机访问时显示）→「开始分享」即可：服务端拉起 `cloudflared` 快速隧道，弹框显示外网域名和 Token，「复制完整链接」得到带 `#token=` 的地址（hash 形式，token 不出现在服务器日志里）发给手机。「重新生成」换新域名，「停止」关隧道。隧道关闭后弹框仍显示上次使用的域名（标注已失效）。前提：主机已安装 `cloudflared`。对应 API：`GET /api/tunnel`、`POST /api/tunnel/start|stop|restart`。

<img src="docs/screenshot-share.png" width="60%" alt="公网分享对话框">

也可以用任意隧道工具手动转发本机端口：

```bash
cloudflared tunnel --url http://127.0.0.1:47824
# 或 frpc 配置 local_port = 47824
```

**暴露公网前务必有访问 Token**，否则任何拿到链接的人都能操作看板。看板会自动管理：「开始分享」时若还没有 Token 会自动生成一个，「重新生成」会同时换新域名和新 Token（旧链接立即失效，等于吊销）。也可以用环境变量指定固定 Token（优先级高于自动生成的值，设了之后「重新生成」不再换 Token）：

```bash
TASKBOARD_TOKEN=你的随机长字符串 npm start
```

本机浏览器用 `localhost` / `127.0.0.1` 打开时**免 Token**（按 HTTP Host 判断，隧道流量的 Host 是公网域名，照常校验）。手机经隧道访问时输入一次 Token 即可（存在 localStorage，或用 `#token=` 链接直接登录，旧 `?token=` 链接也兼容）。若想让局域网设备直连（不走隧道），用 `HOST=0.0.0.0 npm start`，仅在可信网络下这样做——同网段主机可伪造 `Host: localhost` 绕过 Token 校验。

## 立即执行（从看板拉起 Agent）

任务卡片右下角有 ▶ 按钮，点击后**先选择工具**（**Codex**、**Kimi**、**Reasonix** 或 **DSH**；设置页可停用某个 Agent，停用后按钮隐藏且 API 拒绝执行，至少启用一个），面板随即联动出该工具可用的**模型、思考强度、权限**下拉选项（清单由后端 `GET /api/agent-options` 统一下发：思考/权限是固定档位，模型读各家 CLI 本地配置——codex 取 `~/.codex/config.toml` 当前值、kimi 取 `~/.kimi-code/config.toml` 的 `[models.*]` 别名、reasonix 取 `~/.reasonix/config.toml` 的 `[[providers]]`；Kimi 的思考/权限不生效、DSH 的模型/思考不生效（模型在 dsh 自己的设置里配），对应行整行隐藏），选好后点「开始执行」，服务端在本机拉起对应 CLI 执行该任务。**每次执行选用的 agent + 模型/思考/权限会按任务记住**（`tasks.exec_opts`），下次打开执行面板自动回填上一次的选择；任务卡片显示「⚙ agent · 模型 · 思考 · 权限」摘要标签，任务明细属性栏显示「最近执行」一行（含时间）：

<img src="docs/screenshot-run.png" width="60%" alt="立即执行面板">

- Codex：`codex exec -s <权限> -C <项目主目录> --add-dir <看板数据库目录> --json`（沙箱内可写工作区和看板库；权限可选工作区可写/完全开放/自动评审（`--approve-for-me`，approval 走自动 review，内部工作区可写沙箱）/YOLO（`--dangerously-bypass-approvals-and-sandbox`，跳过审批且无沙箱，与 `-s`/`--add-dir` 互斥）——**没有只读档**：只读沙箱下 agent 无法写回看板，发起执行直接 400；思考强度 `-c model_reasoning_effort=low|medium|high|xhigh`；`--json` 输出 JSONL 事件流——`thread.started` 会话 id、`item.completed` 过程事件（发言/命令/文件变更）、`turn.completed` 用量，看板据此解析会话续跑 id、实时输出渲染和「上下文」用量）
- Kimi：`kimi -p <prompt>`（kimi 的 `-p` 不能与 `--auto`/`-y` 组合——0.36.0 实测报错；自动审批由 `~/.kimi-code/config.toml` 的 `default_permission_mode` 控制，看板侧不提供思考/权限选项）
- Reasonix：`reasonix run --dir <项目主目录> --permission-mode <模式> --add-dir <看板数据库目录> --output-format stream-json`（stream-json 事件流让执行过程在输出弹框中可见：agent 发言 + 工具调用/结果逐条渲染，末尾同样带 `{"type":"result"}` 结果行用于成功判定与用量解析；权限选项映射：只读→plan、工作区可写→auto、完全开放→bypassPermissions，YOLO→bypassPermissions，也可直接传 reasonix 的模式名；模型是 provider 名如 `deepseek-flash`/`deepseek-pro`）
- DSH（DeepSeek Harness）：`dsh --profile headless <prompt>`（一次性执行：新建会话、跑完把最终答复打 stdout，completed 退出码 0 否则 1。权限经 `DSH_PERMISSION_MODE` 环境变量下发，取值与 codex 沙箱同名，YOLO→danger-full-access，默认工作区可写；模型/思考在看板侧不生效——在 dsh 自己的设置里配；headless 不输出会话 id，**不支持续跑**，再执行自动新会话、靠评论继承记忆。执行过程输出由 `dsh-taskpin` 插件补齐：插件订阅 dsh 的 session 事件流，把 agent 发言、工具调用（▸）、工具结果（✓）实时写到 stderr，实时输出弹框即可看到过程（dsh headless 自身的 stdout 只在结束时有内容）。**回写看板优先用 `dsh-taskpin` 插件提供的 taskboard_show / taskboard_memory_search / taskboard_comment / taskboard_update / taskboard_transition / taskboard_document 六个原生工具**（show 默认 compact 折叠早期评论省 token，传 `compact=false` 读全文；memory_search 强制按项目隔离；update 改标题/描述/标签，带 version 乐观锁）——沙箱内 taskctl 直写看板数据库会被权限拦截；插件在仓库 `dsh-taskpin/` 目录，用 `dsh plugin --profile headless add <路径>` 安装，看板地址默认 `http://127.0.0.1:47824`，可用 `TASKBOARD_API` 环境变量覆盖；插件还会累计事件流里的 token 用量，进程退出时打 `dsh-usage: {...}` 行供看板解析「上下文」用量）
- 工作目录 = 项目主目录；项目未配置主目录时自动创建 `~/<项目名>` 并使用
- **执行即进「进行中」**：点击执行后任务自动流转到 `进行中`（待规划先经待办，阻塞/待验收直接流转；认领由看板自动完成，Agent 无需再 claim），卡片位置实时反映后台执行状态
- 执行 prompt 内置了 manage-taskboard 协议（实现 → 自验证 → 交付待验收），且会注入项目记忆（最近 N 条全文 + 按任务检索的命中条）。每次执行都要求 Agent 补充检索并写 `[memory-check]` 评论，说明采用、无关和冲突的记忆；普通 Agent 用 `taskctl memory search`，DSH 用 `taskboard_memory_search`，新会话、续跑、跨 Agent、问答和融合均不例外。执行前还会先读主目录 `.taskpin/TASKBOARD_RULES.md`（项目规则）
- **会话续跑**：执行结束自动把 CLI 会话 id 记入任务 `thread_id`；再次执行时若上次是同 agent 则恢复原会话（`codex exec resume <id>` / `kimi -S <id>` / `reasonix run --resume <会话文件>`），Agent 记得上轮改过的细节。续跑仍会重新注入项目记忆并强制提交 `[memory-check]`，避免旧会话上下文漂移；跨 agent 执行无法续跑，自动开新会话并同样重新核对记忆
- **执行中提问**：Agent 需要用户决策时会发 `[提问]` 评论并把任务置为「阻塞」（抽屉里该评论带"等你答复"徽章）；底部评论框自动进入「答复模式」（琥珀高亮，按钮变「答复并继续」），提交 = 发评论 + 自动同 agent 续跑（阻塞续跑执行，待规划/待办续跑问答），也可以手动评论后重新执行
- **问答模式**：执行面板切到「问答」（仅待规划/待办/阻塞可发起，API `mode: 'qa'`），Agent 只讨论不实现、不自动流转状态；讨论结论由它结构化写回任务描述（需求/目标/规则约束/验收标准），跨任务规则可追加到主目录 `.taskpin/TASKBOARD_RULES.md`
- **验收标准前置**：开发类任务描述中没有「验收标准」时，Agent 不动手实现——给 2-4 条标准草案发 `[提问]` 并置「阻塞」，问答补齐后放回待办再执行；交付时对照标准逐条验证。点执行时若描述缺标准，面板会提示建议先问答（不拦截）
- **开工确认**：开发类任务只有任务描述或用户评论中明确出现「开工」二字，Agent 才开始实现；没说时会概述实现计划发 `[提问]` 并置「阻塞」等确认，答复「开工」自动续跑动工（纯调研/问答类不受此限）
- **提示词模板可自定义**：设置页 →「执行提示词模板」可查看/修改新会话、续跑、问答三个模板（占位符 `{{task_id}}` `{{tctl}}` `{{project_name}}` `{{scope}}` `{{claim_step}}`），留空或点「恢复默认」回到内置版本
- **自动认领提示词**：设置页 →「自动认领提示词」一键复制，贴给终端里常驻的 Agent 会话，它会循环认领「待办」任务逐个执行（每 5 分钟空转检查一次）
- 同一任务同时只允许一个执行（重复点击返回 409）；执行中的卡片显示 ■ 按钮可停止（SIGTERM）。**停止执行、或进程退出时任务仍停在「进行中」的，都会自动放回「待规划」**并写评论说明（Agent 已自行交付/提问流转的不打扰）。**残留「进行中」自动回收**：运行跟踪在内存，服务重启/进程失联/启动失败会让任务停在「进行中」却没有活跃 run（卡片无执行中样式），看板启动时与每 30s 自动把它们放回「待规划」并写说明评论（正在跑的不打扰）；手动把卡片拖进「进行中」列会被拦截并提示走「执行」。**反向残留也自动回收**：任务已离开「进行中」（交付/提问进阻塞）但 agent 进程迟迟不退的，宽限 10 秒后自动 SIGTERM（按手动停止处理，不打异常标记，写评论说明）；仅问答模式不适用（融合模式与执行同款，适用）
- 进程结束时自动在任务评论里追加一条 `[runner]` 记录（退出码、用时、输出尾部）；**非零退出的任务卡片会标红**（`tasks.last_run` 字段，新执行开始或正常结束时清除）
- **上下文大小**：任务详情属性栏显示「上下文」一行——优先用最近一次执行从 agent 输出解析到的会话用量（`tasks.usage`：codex 的 `turn.completed` 事件 usage（input+output 细分）、reasonix 结果行的 `usage`、dsh 插件的 `dsh-usage` 行；kimi 无用量输出），没有则用任务描述+全部评论粗估；两种都标注统计来源
- 执行中点击卡片上的 agent 名/用时：弹框实时滚动显示 Agent 输出（3s 轮询 `run/output` 接口，保留 64KB 尾部缓冲）；任务详情（左侧双栏抽屉）里也可直接发起执行/停止
- 前提：主机已安装并登录 `codex` / `kimi` / `reasonix` / `dsh` CLI（dsh 即 `npm i -g @deepseek-ai/dsh`，凭据为 `~/.dsh/.env` 的 `DEEPSEEK_API_KEY`）。运行状态在内存中，重启看板服务即丢失跟踪（残留任务由上面的自动回收兜底）

对应 API：`POST /api/tasks/:id/execute {agent, model?, effort?, permission?}`、`GET /api/runs`、`GET /api/tasks/:id/run/output`、`DELETE /api/tasks/:id/run`、`GET /api/agent-options`（各 Agent 可选的思考/权限档位）。

## taskctl CLI

CLI 直接读写同一个 SQLite，看板服务不在线也能用。默认输出 JSON，`--pretty` 人性化输出。

```bash
alias taskctl="node $PWD/cli/taskctl.mjs"   # 或加到你的 shell 配置

taskctl projects                            # 项目列表
taskctl project-create --name demo --path ~/code/demo,~/code/lib   # 路径可多个，逗号分隔
taskctl project-update 1 --path ~/code/demo # 重置路径列表（--path "" 清空）
taskctl project-delete 1                    # 删除项目（仅限没有任何任务，含回收站）
taskctl create --title "修 bug" --desc "..." --priority high
taskctl list --status todo
taskctl list --archived                      # 归档库列表
taskctl delete 3 4                          # 批量移入回收站（保留原状态，可恢复）
taskctl trash                               # 回收站列表
taskctl restore 3 4                         # 批量恢复到原状态
taskctl purge 3 4                           # 彻底删除回收站任务（不可恢复）
taskctl empty-trash                         # 清空回收站（不可恢复）
taskctl archive 3 4                         # 批量归档已完成任务（归档后只读）
taskctl unarchive 3 4                       # 批量恢复到主看板「已完成」
taskctl show 3                              # 详情 + 全部评论（--compact：剔除 [runner] 评论、折叠早期评论，续跑省 token）
taskctl claim 3                             # 原子认领 todo -> in_progress；返回 memory_brief
taskctl comment 3 --body "完成，测试通过" --author agent
taskctl comment 3 --body "看截图" --image a.png --image b.jpg   # --image/--file 可多次（图片/文件均可）
taskctl doc add 3 --path docs/report.md --title "调研报告"  # 登记 Markdown / HTML 交付产物（限项目主目录内）
taskctl doc add 3 --path demos/report.html --title "交互报告"  # HTML 返回 preview_url，可直接打开
taskctl doc list 3                              # 当前任务的文档；doc list --project 1 按项目列出
taskctl update 3 --status in_review --if-version 2
taskctl update 3 --tags "前端,紧急" --if-version 2    # 标签（逗号分隔；--tags "" 清空）
taskctl done 3 --if-version 3               # 仅用户：验收
taskctl merge --ids 3,4,5                   # 合并融合第一步：建融合草案并自动发起融合执行（草案进「进行中」）
taskctl merge-confirm 6                     # 显式确认生效（源任务 version 变了会报 409 过期）；对草案发起执行也会隐式确认
taskctl merge-cancel 6                      # 显式放弃（草案取消，源任务不动）；任意方式取消草案效果相同
taskctl memory search 登录 --project 1      # 检索项目记忆（BM25 + 时间衰减；--project 不传搜全部）
taskctl serve                               # 等同于 npm start
```

错误以 JSON 打到 stderr 且退出码非零：`CLAIM_CONFLICT`（认领冲突）、`VERSION_CONFLICT`（版本过期）、`INVALID_TRANSITION`（非法状态跳转）。

项目可配置多个本地仓库路径（看板 ⚙ 设置页 → 项目 → 编辑，或 `project-update`，逗号分隔），这些路径合起来是 Agent 的默认查找范围（提示性质，不作沙箱限制）。每个项目还有一个**主目录**（可配置，默认自动创建 `~/<项目名>`），是 Agent 执行时的工作目录。任务验收进 `done` 后，可在详情里点「🧠 整理记忆」：选择 Agent/模型并点「开始分析」才会启动；Agent 读取完整任务上下文并通过 `memories` 表比对本项目已有记忆，生成候选供逐条审核。只有用户选中并确认的候选才写入数据库与 `.taskpin/TASKBOARD_MEMORY.md`；`update/conflict` 覆盖前二次确认，目标 revision 变化会拒绝写入。数据库是事实源，Markdown 是审计镜像；超出最近 50 条的旧记忆折叠归档到 `.taskpin/TASKBOARD_MEMORY.archive.md`。runner 每次启动执行都会注入最近记忆和相关命中，并在 prompt 末尾追加强制核对协议：Agent 必须按项目补充检索并先写 `[memory-check]` 评论，才能开始实现或给出结论。看板顶栏的项目筛选是多选面板（checkbox 多选，「全部项目」为默认空选择），任务卡片以徽章标注所属项目；新建任务时可在弹窗中选择项目。

## 接入 Agent（Codex / Kimi / Reasonix / DSH）

把 Skill 安装到 Agent 的 skill 目录：

```bash
# Kimi Code / Claude Code 风格
cp -r skills/manage-taskboard ~/.agents/skills/

# Codex：按你的 skills 目录放置，例如
cp -r skills/manage-taskboard ~/.codex/skills/
```

然后在对话里说"去看板领一个任务做"，Agent 会按协议执行：读任务与评论 → 原子认领 → 实现并自验证 → 评论结果 → 置 `待验收`。**只有你能把任务拖进 `已完成`**。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `47824` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址（`0.0.0.0` 可局域网直连，注意 Token 绕过风险） |
| `TASKBOARD_DB` | `~/.codex-task-dashiboard/taskboard.sqlite` | SQLite 数据文件 |
| `TASKBOARD_TOKEN` | （空） | 访问 Token；不设则由隧道自动生成（「重新生成」时换新），设了则优先且不再自动轮换，本机 Host 访问免校验 |
| `REASONIX_HOME` | `~/.reasonix` | Reasonix 会话文件定位（续跑用） |

## Windows 常见问题

在 Windows（尤其通过非 Bash 终端启动服务）容易遇到下面几个坑：

### 1. Kimi 执行报 `spawn kimi ENOENT`

**现象**：点任务卡片上的 ▶ 执行 Kimi，评论里出现 `[runner] kimi 启动失败：spawn kimi ENOENT`。  
**原因**：看板服务进程继承到的 `PATH` 里没有 `~/.kimi-code/bin`。当前终端能跑 `kimi --version`，不代表服务进程也能。  
**解决**：
- 代码已在 `server/runner.mjs` 里兜底：Windows 下会优先尝试 `~/.kimi-code/bin/kimi.exe`，一般重启服务即可生效。
- 若仍失败，把 `C:\Users\<你的用户名>\.kimi-code\bin` 加到**系统 PATH**（不是用户 PATH），然后重启服务。
- 如果之前用脚本修复 PATH 时留下了一条乱码条目（如 `C:Usersyan.kimi-codein`），请去「系统环境变量 → Path」里删掉。

### 2. 点击「开始分享」报 `spawn cloudflared ENOENT`

**现象**：顶栏 🌐 →「开始分享」直接报错，提示找不到 cloudflared。  
**原因**：cloudflared 官方发布包在 GitHub Release，部分网络环境下本机无法直接下载。  
**解决**：
- 从 SourceForge 镜像下载对应版本的 `cloudflared-windows-amd64.exe`：
  ```
  https://sourceforge.net/projects/cloudflare-tunnel.mirror/files/<版本>/cloudflared-windows-amd64.exe/download
  ```
  例如 `2026.8.2` 版本：
  ```
  https://sourceforge.net/projects/cloudflare-tunnel.mirror/files/2026.8.2/cloudflared-windows-amd64.exe/download
  ```
- 下载后重命名为 `cloudflared.exe`，放到 `C:\Users\<你的用户名>\.local\bin\cloudflared.exe`。
- 代码会自动查找这个路径；也可以显式设置环境变量：
  ```powershell
  $env:CLOUDFLARED_PATH="C:\Users\<你的用户名>\.local\bin\cloudflared.exe"
  ```
- 重启看板服务。

### 3. 分享弹窗 Token 显示「（未设置）」

**现象**：公网分享弹窗里「访问 Token」为空。  
**原因**：隧道尚未启动（Token 在「开始分享」时自动生成），或设置了空的 `TASKBOARD_TOKEN` 环境变量。  
**解决**：点「开始分享」即可自动生成；想换 Token 点「重新生成」（旧链接立即失效）。也可以用环境变量指定固定 Token（优先级更高，设了之后「重新生成」不再换 Token）：

```bash
# Git Bash
TASKBOARD_TOKEN=你的随机长字符串 node server/index.mjs
```

```powershell
# PowerShell
$env:TASKBOARD_TOKEN="你的随机长字符串"
node server/index.mjs
```

本机 `localhost` / `127.0.0.1` 访问仍免 Token；手机/公网经隧道访问时必须带 Token。

### 4. 局域网直连

分享弹窗除了公网地址，还会显示一个「局域网地址」（如 `http://192.168.1.xxx:47824`）。同一 Wi-Fi 下的设备可以直接用这个地址访问，不需要 cloudflared。

## API 一览

统一 JSON；错误格式 `{error:{code,message}}`（409 冲突附带 `current` 任务快照）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/projects` / POST 同路径 | 项目列表 / 新建项目 |
| PATCH/DELETE | `/api/projects/:id` | 编辑项目（名称、路径列表、主目录）/ 删除项目（仅限没有任何任务，含回收站） |
| GET | `/api/tasks?project_id=&status=&include_canceled=1` | 正常任务列表（不含回收站与归档；`project_id` 支持逗号分隔多选，如 `1,2,3`） |
| POST | `/api/tasks` | 新建任务（只能落 `backlog`/`todo`） |
| GET/PATCH/DELETE | `/api/tasks/:id` | 详情（含评论；`?compact=1` 折叠评论省 token，同 `taskctl show --compact`）/ 更新（乐观锁 `version`；回收站只读）/ 移入回收站（活跃执行返回 409） |
| GET | `/api/tasks/trash` | 回收站列表（保留原状态与 `deleted_at`） |
| GET | `/api/tasks/archive` | 归档库列表（仅已归档任务，保留 `archived_at`） |
| POST | `/api/tasks/batch-delete {ids}` | 批量移入回收站（事务，任一失败整体回滚） |
| POST | `/api/tasks/:id/restore`、`/api/tasks/batch-restore {ids}` | 单个 / 批量恢复到原状态 |
| POST | `/api/tasks/:id/archive`、`/api/tasks/batch-archive {ids}` | 单个 / 批量归档已完成任务（仅 `done`；事务，任一失败整体回滚） |
| POST | `/api/tasks/:id/unarchive`、`/api/tasks/batch-unarchive {ids}` | 单个 / 批量从归档库恢复（回到主看板「已完成」） |
| DELETE | `/api/tasks/:id/permanent` | 彻底删除回收站任务（不可恢复；清理评论、附件和交付快照，项目记忆保留） |
| POST | `/api/tasks/batch-purge {ids}` | 批量彻底删除回收站任务（事务） |
| POST | `/api/tasks/trash-empty` | 清空回收站（不可恢复；空回收站返回 `{deleted:0}`） |
| POST | `/api/tasks/merge {ids, agent?}` | 合并融合第一步：校验（2~5 个、非已取消/进行中；允许跨项目，草案落第一个源任务的项目）建 backlog 融合草案（`merged_from` 记录源任务 id+version），自动以 merge 模式发起融合执行并把草案认领进「进行中」（启动失败不阻断，响应带 `run_error`） |
| POST | `/api/tasks/:id/merge-confirm` | 显式确认生效：源任务 version 未变（变了 409 过期）→ 同事务全部置已取消 + 互链评论，草案 `merged_from` 清空；对草案发起 execute 执行时也会隐式确认 |
| POST | `/api/tasks/:id/merge-cancel` | 显式放弃：草案置已取消，源任务不受影响；任意入口把草案置 `canceled` 都会触发同样的放弃语义 |
| POST | `/api/tasks/:id/claim` | 原子认领；响应附 `memory_brief`（最近记忆、相关命中与强制核对协议） |
| GET | `/api/memories/search?project_id=&q=&limit=` | 项目隔离的只读记忆检索（BM25 + 时间衰减；`limit` 1~20，默认 5），供 DSH 插件等沙箱执行器使用 |
| GET | `/api/projects/:id/memories` | 项目记忆列表（生效 + 已归档；强制项目隔离） |
| GET | `/api/tasks/:id/memory-review` | 最近一次记忆整理状态、候选、已有记忆和上下文是否仍一致 |
| POST | `/api/tasks/:id/memory-review/start {agent,model?}` | 手动启动已完成任务的只读记忆分析（必须显式点击；运行期间锁定任务写操作） |
| POST | `/api/tasks/:id/memory-review/apply {analysis_id,selected_ids,confirmed_ids}` | 纳入用户选中的候选；`update/conflict` 必须在 `confirmed_ids` 明确确认，revision 变化返回 409 |
| POST | `/api/tasks/:id/memory-review/skip-all {analysis_id?}` | 本次候选全部标为不纳入 |
| POST | `/api/tasks/:id/memory-review/cancel` | 取消正在运行的记忆分析并解锁任务 |
| POST | `/api/tasks/:id/comments` | 评论（`author: user\|agent`，`images` 可附附件 dataURL 数组 `{name?, data}`：图片 png/jpg/gif/webp ≤8MB，文件 pdf/doc/docx/xls/xlsx/ppt/pptx/md/txt/csv/zip ≤15MB，合计 ≤6 个） |
| GET | `/api/attachments/:taskId/:file` | 评论附件（图片 inline；文件强制下载并回显原始文件名） |
| GET/POST | `/api/documents` · `/api/tasks/:id/documents` | 交付产物库 / 登记 Markdown / HTML 快照（`{path,title?}`，同源文件重复登记生成新版本） |
| GET | `/api/documents/:id?version=N` · `/api/documents/:id/preview?version=N` | 指定版本内容 JSON / HTML 原始快照（带 CSP 沙箱；正式打开用 `/html-preview.html?id=ID&v=N`） |
| POST | `/api/tasks/:id/execute` | 拉起 Agent（`agent, mode?: execute\|qa\|merge, model?, effort?, permission?`；qa 仅待规划/待办/阻塞，merge 仅融合草案、与 execute 同流转进「进行中」；execute 打在融合草案上 = 隐式确认合并） |
| GET | `/api/runs` · DELETE `/api/tasks/:id/run` | 运行列表 / 停止执行 |
| GET | `/api/review-seen` · POST `/api/tasks/:id/review-seen` | 「待验收」已查看状态（`{taskId: seen_at}`，服务端共享、所有设备一致）/ 打开查看后标记（任务再有更新即重新视为未查看） |
| GET | `/api/tasks/:id/run/output` | 运行中任务的实时输出（未在运行返回 404） |
| GET | `/api/agent-options` | 各 Agent 可选的模型/思考/权限（执行面板联动选项；模型读各家 CLI 本地配置） |
| GET | `/api/quota?refresh=1` | 各家额度/余额（DeepSeek 钱包、Kimi 订阅用量、Codex 计费端点、Genispace 算力余额；60s 缓存，`refresh=1` 强制刷新） |
| GET/PATCH | `/api/settings` | 全局设置（启用的 Agent、prompt 模板覆盖、`compaction_guard` kimi 上下文压缩护栏阈值、`notify_webhook` 执行完成通知地址） |
| GET | `/api/prompt-defaults` | 内置 prompt 模板 + 自动认领提示词 |
| GET | `/api/tunnel` · POST `/api/tunnel/start\|stop\|restart` | 公网隧道状态与管理 |
| GET/POST | `/api/events` | SSE（只有 `{"type":"change"}` 和心跳 ping 两种事件；**前端走 POST**——cloudflared 快速隧道会缓冲 GET 的 SSE 到连接关闭才下发，POST 实时流式不受影响） |

## 开发

```bash
npm test             # node --test test/
```

结构：`server/db.mjs`（schema + 状态机 + 乐观锁，server 与 CLI 共用）、`server/memory.mjs`（项目记忆注入与强制核对协议）、`server/api.mjs` + `server/index.mjs`（REST + 静态 + SSE + Token 认证 + 数据库文件监听广播）、`server/runner.mjs`（Agent 执行器）、`server/quota.mjs`（各家额度查询）、`server/tunnel.mjs`（cloudflared 隧道管理）、`cli/taskctl.mjs`、`public/`（无构建前端）、`skills/manage-taskboard/`（Agent 协议）、`dsh-taskpin/`（DSH 看板对接插件）。更多约定见 [AGENTS.md](AGENTS.md)。

## 灵感来源

- **[dashi-taskboard](https://github.com/chuspeeism/dashi-taskboard)** —— 看板界面和「用任务状态驱动 Agent」的工作方式，最初的灵感就来自它。借鉴点：taskctl 稳定写入接口、乐观锁版本控制、Codex thread 归属、`in_review` 必须用户验收的状态协议、本地能力与云端数据分离。状态机 `backlog → todo → in_progress → in_review → done`（分支 `blocked` / `canceled`）完整沿用。
- **[openai/symphony](https://github.com/openai/symphony)** —— OpenAI 官方的 Codex 编排器（Elixir，Apache 2.0）。借鉴点：规范优先，以及「Agent 需要用户输入时进 blocked，而不是循环重试」——本项目的 `[提问]` 评论 + 阻塞交互即源于这条思路。

本项目是参考两者思想的**零依赖自研实现**（dashi-taskboard 为 React 19 + TS + Vite 构建、未附 License；本项目为无构建 vanilla 前端 + Node 内置模块）。开发前的详细对比调研见 [RESEARCH.md](RESEARCH.md)。
