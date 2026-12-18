# 项目记忆 · Taskpin

> 由 Taskpin 维护：用户在已完成任务中整理并审核后纳入；主文件保留最近 50 条全文，更早的折叠进 TASKBOARD_MEMORY.archive.md。

## Taskpin 外网访问与分享安全
- 外网访问优先零成本方案：Cloudflare Named Tunnel + 免费域名，其次 Tailscale；邮件/安卓壳链路只作备选。
- 分享 Token 放在 URL hash（`#token=`），不要放 query，避免通过 Referer、访问日志或 HTML 自身读取泄漏。
- 服务 Token 来自 `TASKBOARD_TOKEN` 或 `settings.access_token`；本机 localhost 免认证，公网访问必须校验 Token。
- 更换 Token 立即生效，旧分享链接应视为失效；不要把含 Token 的链接写入日志或公开文档。

> 来源：Taskpin 项目历史记忆压缩 · 2026-12-16

## Taskpin 界面与交互约定
- 视觉沿用软木板、纸张、便利贴风格；移动端使用纵向手风琴和按钮操作，不依赖 hover、拖拽或横向滑动。
- 界面设计统一使用 `anthropics/skills@frontend-design` 与 `vercel-labs/agent-skills@web-design-guidelines`，不再使用 ui-ux-pro-max。
- 顶栏项目筛选是多选 checkbox 面板：空数组代表全部项目，选中态存 `localStorage.taskboard_projects`；新建任务只有一个项目时可默认选中它。
- 任务详情评论支持 Markdown 表格；默认显示最新一轮，早期评论折叠；执行入口使用 split button，运行状态轮询只更新用时，避免整板重渲打断动画。
- 语音播报优先浏览器 Web Speech API，服务端 TTS 只作后备；所有核心操作在手机上必须可点按完成。

> 来源：Taskpin 项目历史记忆压缩 · 2026-12-16

## 评论附件规范
- 图片支持 png/jpg/gif/webp，单图 ≤8MB；文件支持 pdf/doc/docx/xls/xlsx/ppt/pptx/md/txt/csv/zip，单文件 ≤15MB；合计最多 6 个。
- 不接受 html/svg 等可内联执行类型。附件条目统一存 `{path,name,size,mime}`；历史纯路径字符串读取侧仍需兼容。
- 图片内联显示并可打开灯箱；普通文件渲染文件卡并强制下载，下载名回显原始文件名。
- 上传失败不能丢评论草稿或待发送附件；执行任务前若评论框有内容，先落评论再启动 Agent。
- `taskctl show` 必须把附件转换成绝对路径输出，方便 Agent 读取；docx/xlsx 等二进制文件由 Agent 自行转换。

> 来源：Taskpin 项目历史记忆压缩 · 2026-12-16

## 顶栏额度显示约定
- DeepSeek 余额、Kimi 5H/7D 用量和 Genispace 算力统一收在顶栏常驻胶囊中，不再使用可折叠的大额度面板。
- 悬浮/点按展开明细；用量 ≥80% 用琥珀色、≥95% 用红色；单个数据源失败显示 `--`，不阻塞整个顶栏。
- 页面启动自动拉取，之后每 30 分钟刷新；支持手动强制刷新。移动端压缩标签但保留关键数字，操作不依赖 hover。

> 来源：Taskpin 项目历史记忆压缩 · 2026-12-16

## Agent 执行、续跑与输出
- 同一任务再次执行时，同 Agent 优先续跑原会话；跨 Agent 或 DSH headless 只能新会话并依赖评论继承上下文。
- Reasonix 使用 `--output-format stream-json` 展示过程，同时保留末尾结果行用于成功判定和 usage 解析；同一会话续跑可充分利用 DeepSeek prefix cache。
- Codex 使用 `--json` 事件流读取会话 id、过程事件和用量；Kimi 的 `-p` 不能与 `--auto`/`-y` 组合，权限由 Kimi 自己的配置控制。
- 服务端代码改动必须重启服务才生效；重启前要确认正在运行的 Agent 不会被意外终止。

> 来源：Taskpin 项目历史记忆压缩 · 2026-12-16

## Taskpin 架构与工程原则
- 保持零 npm 依赖、无构建步骤、单进程 SQLite；不要整体改造成插件平台，当前体量的抽象税高于收益。
- 数据层集中在 `server/db.mjs`；状态机、业务规则、schema 不在路由和 CLI 重复实现。
- 只吸收插件架构中确实有价值的思想：配置数据化、事件广播、适配器注册；在没有明确规模需求前不提前抽象。
- 用户可见名称是 Taskpin；`~/.codex-task-dashiboard`、仓库路径和 `TASKBOARD_*` 环境变量属于兼容性技术路径，不随品牌改名。
- 每次功能交付都要运行相关测试并做移动端可用性检查；优先保持简单、可审计、可回滚。

> 来源：Taskpin 项目历史记忆压缩 · 2026-12-16
