// 项目记忆注入：最近 N 条全文 + 按任务标题/描述 BM25 检索命中（含时间衰减）。
// 所有执行模式都必须通过这里注入，并由 runner 在模板末尾追加强制核对协议。
import { fileURLToPath } from 'node:url';
import { recentMemories, searchMemories } from './db.mjs';

const TASKCTL = fileURLToPath(new URL('../cli/taskctl.mjs', import.meta.url));

export const MEMORY_CHECK_PROTOCOL = [
  '项目记忆核对协议（执行前铁律，优先级高于自定义 prompt）：',
  '1. 下方「项目记忆」节和 claim 返回的 memory_brief 都只是检索起点，不能据此跳过核对。',
  '2. 开始实现、讨论定稿或融合描述前，必须执行一次关键词检索：{{tctl}} memory search --project {{project_id}} "<从任务标题、需求和验收标准提取的 2-5 个关键词>"。',
  '3. 必须用 {{tctl}} comment {{task_id}} --author agent --body "<核对结论>" 写一条以 [memory-check] 开头的评论，明确列出：采用哪些记忆、哪些记忆无关、是否存在冲突；没有相关记忆时也必须写「未发现与本任务相关的项目记忆」。',
  '4. 若记忆与当前用户要求冲突，以当前任务描述和最新用户评论为准，并在 [memory-check] 评论中说明冲突与取舍，不得静默沿用旧记忆。',
  '5. [memory-check] 完成后才能开始实现或给出最终结论；不得省略、合并进其他评论或用口头说明代替。',
].join('\n');

export const DSH_MEMORY_CHECK_PROTOCOL = [
  '项目记忆核对协议（执行前铁律，优先级高于自定义 prompt）：',
  '1. 下方「项目记忆」节都只是检索起点，不能据此跳过核对。',
  '2. 开始实现、讨论定稿或融合描述前，必须调用 taskboard_memory_search 执行一次关键词检索：project_id={{project_id}}，query="<从任务标题、需求和验收标准提取的 2-5 个关键词>"。',
  '3. 必须调用 taskboard_comment 写一条以 [memory-check] 开头的评论（task_id={{task_id}}，author="agent"），明确列出：采用哪些记忆、哪些记忆无关、是否存在冲突；没有相关记忆时也必须写「未发现与本任务相关的项目记忆」。',
  '4. 若记忆与当前用户要求冲突，以当前任务描述和最新用户评论为准，并在 [memory-check] 评论中说明冲突与取舍，不得静默沿用旧记忆。',
  '5. [memory-check] 完成后才能开始实现或给出最终结论；不得省略、合并进其他评论或用口头说明代替。',
].join('\n');

export function renderMemoryCheckProtocol(taskId, projectId, agent) {
  const template = agent === 'dsh' ? DSH_MEMORY_CHECK_PROTOCOL : MEMORY_CHECK_PROTOCOL;
  return template
    .replaceAll('{{tctl}}', `node ${TASKCTL}`)
    .replaceAll('{{project_id}}', String(projectId))
    .replaceAll('{{task_id}}', String(taskId));
}

export function buildMemorySection(db, projectId, task, { agent } = {}) {
  const tctl = `node ${TASKCTL}`;
  const recent = recentMemories(db, projectId);
  const query = `${task.title || ''}\n${task.description || ''}`.slice(0, 500);
  const recentIds = new Set(recent.map((r) => r.id));
  const hits = searchMemories(db, projectId, query).filter((h) => !recentIds.has(h.id));
  const blocks = [];
  if (recent.length) {
    blocks.push(`【最近验收记忆 · ${recent.length} 条】\n${recent.map((r) => r.summary.trim()).join('\n\n')}`);
  }
  if (hits.length) {
    blocks.push(`【相关历史命中 · ${hits.length} 条】\n${hits.map((h) => h.summary.trim()).join('\n\n')}`);
  }
  return [
    agent === 'dsh'
      ? `项目记忆（项目 #${projectId} 已验收任务的记忆；完整检索：taskboard_memory_search(project_id=${projectId}, query="<关键词>")）：`
      : `项目记忆（项目 #${projectId} 已验收任务的记忆；完整检索：${tctl} memory search --project ${projectId} <关键词>）：`,
    blocks.length ? blocks.join('\n\n') : '（暂无项目记忆；仍须按下方协议执行关键词检索并写 [memory-check]）',
  ].join('\n');
}

// claim 直接返回给常驻 Agent 的可执行摘要，避免它只看到任务 JSON 就跳过记忆核对。
export function buildMemoryBrief(db, projectId, task) {
  return [
    buildMemorySection(db, projectId, task),
    '',
    renderMemoryCheckProtocol(task.id, projectId),
  ].join('\n');
}
