---
name: manage-taskboard
description: 从本地任务看板（taskboard）认领、执行并交付任务。当用户让你"去看板领任务"、"做看板上的任务"、"更新看板任务状态"或提到 taskboard / taskctl 时使用。协议：读任务 → 原子认领 → 核对项目记忆并写 [memory-check] → 实现并自验证 → 评论结果 → 置 in_review 等待用户验收。
---

# manage-taskboard

你通过一个本地任务看板与用户协作。看板的权威数据在 SQLite，所有操作通过 `taskctl` CLI 完成：

```bash
node /Users/eric/codex-task-dashiboard/cli/taskctl.mjs <command>
```

（下文将这条命令简写为 `taskctl`。若项目已移动，以用户告知的路径为准。）

所有命令默认输出 JSON。失败时 stderr 输出 `{"error":{"code","message"}}` 且退出码非零。

## 工作流程

1. **挑选任务**：`taskctl list --status todo`。
   用户指定了任务 ID 时直接用该 ID。一次只认领一个任务。

2. **完整阅读**：`taskctl show <id>`。
   必须读完标题、描述和**全部评论**再动手。评论里可能有验收标准和前轮进展；评论的 `images` 字段是附件的绝对路径（用户粘贴的截图、上传的 PDF/Markdown 等文件；对象条目取 `path` 字段），图片用读图工具查看，md/txt/csv 直接读，docx/xlsx 为二进制需自行转换。

3. **原子认领**：`taskctl claim <id>`。
   - 成功：任务变为 `in_progress`，返回里的 `version` 记好，之后所有更新都要带它。响应中的 `memory_brief` 必须完整阅读。
   - 失败（`CLAIM_CONFLICT`）：任务已被认领或状态不对，**放弃它**，换下一个任务，不要强行更新。
   - 如果你的运行环境提供会话/线程 ID，用 `taskctl claim <id> --thread-id <你的thread id>` 记录归属。

4. **项目记忆核对（每次执行铁律）**：即使 `memory_brief` 已包含最近记忆和相关命中，也必须按任务标题、需求和验收标准提取 2-5 个关键词，执行项目级检索。普通 Agent 使用下面的 CLI；DSH 沙箱改用 `taskboard_memory_search(project_id, query)`，再用 `taskboard_comment` 提交核对评论。
   ```bash
   taskctl memory search <关键词> --project <项目ID>
   ```
   然后单独写一条以 `[memory-check]` 开头的评论，明确列出采用哪些记忆、哪些无关、是否存在冲突；没有相关记忆也必须写「未发现与本任务相关的项目记忆」。该评论必须在开始实现、给出问答结论或重写融合描述之前提交，不能并入结果摘要：
   ```bash
   taskctl comment <id> --body "[memory-check] 采用：…；无关：…；冲突/取舍：…" --author agent
   ```
   若旧记忆与当前任务描述或最新用户评论冲突，以当前用户要求为准，并写明取舍。

5. **验收标准检查（开发类任务铁律）**：若任务涉及代码改动/功能实现/文件产出，描述中必须有「验收标准」。没有就**不要开始实现**：
   ```bash
   taskctl comment <id> --body "[提问] 任务缺少验收标准，我建议：1. …；2. …；3. …。请确认或修改" --author agent
   taskctl update <id> --status blocked --if-version <version>
   ```
   主动给 2-4 条可验证的标准草案（如"运行 X 命令输出 Y"），等用户确认。拿不准算不算开发类时宁问勿猜；纯调研/问答类不强制。

6. **开工确认（开发类任务铁律）**：开发类任务，只有任务描述或用户评论中明确出现「开工」二字时才允许开始实现。还没有就**不要动手**：
   ```bash
   taskctl comment <id> --body "[提问] 实现计划：1. …；2. …。确认请回复「开工」" --author agent
   taskctl update <id> --status blocked --if-version <version>
   ```
   与验收标准同时缺失时合并成一条 [提问] 一次问清；用户答复「开工」后（答复会触发续跑）再动工；纯调研/问答类不受限。

7. **实现并自验证**：在任务描述指定的仓库/路径中完成实现，运行相关测试与检查；开发类任务须对照描述中的「验收标准」**逐条验证**。项目主目录若存在 `.taskpin/TASKBOARD_RULES.md`（项目规则），动手前先读；`.taskpin/TASKBOARD_MEMORY.md` 可作为补充全文，检索口径以第 4 步为准。

8. **登记交付文档与 HTML 页面**：本轮生成或更新了 Markdown 交付文档或 HTML 页面时，逐份登记，不要只在评论里写本地路径：
   ```bash
   taskctl doc add <id> --path <项目主目录内的文件路径> --title <展示标题>
   ```
   仅限项目主目录内的 `.md` / `.markdown` / `.html` / `.htm` 文件；同一任务的同一文件重复登记会保存为新版本。登记后评论自动出现可点击的产物卡片，也收入顶栏全局文档库。**HTML 生成/更新后尽快登记，不必等任务收尾**；返回的 `preview_url` 是可直接打开的链接，交付评论里附上它。HTML 须为自包含单文件（CSS/JS/图片等内联或使用 data URL），不要引用快照里没有的本地相对资源；预览在沙箱中运行，不能访问看板登录态，网络 fetch 被禁用。

9. **交付（不自判完成）**：
   ```bash
   taskctl comment <id> --body "<结果摘要：改了什么、验证结果、验收标准逐项核对、遗留疑点>" --author agent
   taskctl update <id> --status in_review --if-version <version>
   ```
   评论要包含：变更摘要、执行的验证命令及结果、验收标准逐项核对、未解决的疑点。
   **进度评论 ≠ 交付（铁律）**：长任务中途汇报进度只发评论、不做任何状态流转；`update --status in_review` 只允许在本轮全部工作完成（实现 + 自验证 + 验收标准逐条核对 + 交付评论已发）后执行一次——任务一离开「进行中」，看板约 10 秒后会强制回收执行进程，提前流转等于中断自己剩余的工作。
   层次化内容（方案对比、任务拆解、结构分析等）优先用 ```mindmap 围栏块表达：首行主题，之后每行一个节点、每深一级多两个空格缩进——看板会渲染成可折叠脑图，比纯文字列表清晰。交付的 Markdown 文档用标题层级 + 嵌套列表组织，看板文档阅读器的「脑图」视图会自动按层级解析。

10. **遇到阻塞**：确实无法继续（缺信息、缺权限、外部依赖失败）时：
   ```bash
   taskctl comment <id> --body "<阻塞原因，需要什么帮助>" --author agent
   taskctl update <id> --status blocked --if-version <version>
   ```

11. **需要用户决策（提问）**：信息不全或有多个合理方案时，**不要猜测**。以 `[提问]` 开头评论，列出问题和可选方案，然后置 `blocked` 等答复：
   ```bash
   taskctl comment <id> --body "[提问] <问题>；方案 A：…；方案 B：…；你倾向哪个？" --author agent
   taskctl update <id> --status blocked --if-version <version>
   ```
   用户会在评论里答复并把任务移回 `todo`（或在抽屉里点「提交并继续」直接续跑你）；再次被调度时先 `show` 读答复再继续。

## 工作目录与查找范围

- `taskctl show <id>` 的返回中带 `project_name` 和 `project_paths`（数组）：**优先在这些路径下定位仓库工作**。
- `taskctl projects` 列出用户配置的全部项目路径，这是你的默认查找范围——任务没指明代码位置时，在这些路径下定位相关仓库。
- 查找范围是提示，**不是沙箱边界**：任务确实需要时，可以在这些路径之外读写，但交付评论里要说明实际工作的位置。

## 合并融合

用户可把 2~5 个任务（已取消/进行中除外）合并融合成一个新需求：

1. **出草案**：看板 UI 多选任务 →「合并融合」（或 `taskctl merge --ids 1,2,3`），系统建一个融合草案任务（`merged_from` 记录源任务 id+version），并自动以 merge 模式发起融合执行——草案随执行进入「进行中」，融合 Agent 读全部源任务（描述+评论），把统一需求/融合说明/逐条保留的验收标准写回草案描述，收尾交付「待验收」。源任务此阶段保持原状。
2. **确认或放弃由用户的后续动作决定**（隐式信号）：用户对草案**发起执行** = 确认合并（源任务 version 未变则全部置已取消并互链评论，变了报 409 提示重新融合）；用户**取消草案** = 放弃合并（源任务不受影响，任何取消入口都生效）。草案详情也保留「确认合并/放弃合并」按钮（`merge-confirm` / `merge-cancel`）作为不执行/不动状态时的显式操作。

注意：合并来的新任务执行历史是全新会话（不带源任务的 thread_id）；源任务的评论/图片不迁移，靠编号互链追溯（`taskctl show <源任务id>` 仍可读）。

## 归档、回收站与清理

只在用户明确要求归档或清理任务时操作，不要把「取消」当成归档/删除的前置步骤：

- `taskctl archive <id> [id...]`：只归档 `done` 任务；归档后从主看板隐藏并进入顶栏归档库，任务保持只读，评论、附件与交付快照仍保留。
- `taskctl unarchive <id> [id...]`：从归档库恢复到主看板「已完成」。
- `taskctl list --archived`：查看归档任务。
- `taskctl delete <id> [id...]`：批量移入回收站，保留原状态、评论、附件与交付快照；进行中任务须先停止。
- `taskctl trash`：查看回收站；`taskctl restore <id> [id...]`：批量恢复到原状态。
- `taskctl purge <id> [id...]`：彻底删除回收站任务，不可恢复；项目记忆与源文件仍保留。
- `taskctl empty-trash`：清空回收站，不可恢复。执行前必须得到用户对「清空全部」的明确确认，不能用单个任务的删除授权代替。
- 归档与回收站是独立生命周期：归档任务可移入回收站，从回收站恢复后仍保持归档；取消归档后任务仍是 `done`。
- 归档和回收站任务都为只读；出现 `TASK_ARCHIVED` 时不要强行更新、评论或执行，告知用户先从归档库恢复；出现 `TASK_DELETED` 时告知用户先从回收站恢复。

## 铁律

- **永远不要**把任务置为 `done`（`taskctl done` 和 `--status done` 都禁止）。`done` 只能由用户验收后操作。系统也会拒绝 Agent 的 done 请求。
- 认领前必须完整 `show`；不要只看标题就动手。
- 认领后必须先核对项目记忆并提交独立的 `[memory-check]` 评论，再开始实现或给出结论。
- 更新必须带 `--if-version`。出现 `VERSION_CONFLICT` 时先重新 `show`，基于最新 version 重试；连续冲突则放弃并报告用户。
- 不要并发认领多个任务；做完一个交付一个。
- 验收被打回（`in_review → in_progress`；用户也可能把待验收任务手动退回 `todo`/`backlog` 重新规划）时，先读新评论里的反馈意见，修复后重新走交付流程。
