// 已完成任务的记忆整理执行器：只读分析任务完整上下文，输出候选记忆供用户审核。
// 与 runner 隔离：不认领任务、不写任务评论、不改变任务状态。
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  DbError, getTaskWithComments, getSettings, resolveMainDir, listProjectMemories,
  createMemoryAnalysis, completeMemoryAnalysis, failMemoryAnalysis, getMemoryReview,
  recoverInterruptedMemoryAnalyses,
} from './db.mjs';
import { buildMemoryAnalysisCommand, parseCodexLastMessage } from './runner.mjs';

const OUTPUT_CAP = 1024 * 1024;
const ATTACHMENT_INLINE_MAX = 64 * 1024;
const ATTACHMENT_INLINE_TOTAL = 120 * 1024;
const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.csv', '.json', '.log', '.yaml', '.yml']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function safePath(root, rel) {
  if (!root || !rel) return null;
  const base = resolve(root);
  const target = resolve(base, rel);
  const r = relative(base, target);
  if (!r || r.startsWith('..') || isAbsolute(r)) return null;
  return target;
}

function extractReasonixText(stdout) {
  for (const line of stdout.trim().split('\n').reverse()) {
    if (!line.startsWith('{"type":"result"')) continue;
    try {
      const result = JSON.parse(line);
      for (const key of ['result', 'message', 'content', 'text']) {
        if (typeof result[key] === 'string' && result[key].trim()) return result[key].trim();
      }
    } catch { /* 截断的事件行忽略 */ }
  }
  return '';
}

function extractJsonValue(source) {
  const raw = text(source).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!raw) throw new DbError('VALIDATION', 'Agent 没有返回记忆候选');
  try { return JSON.parse(raw); } catch { /* 可能带前后说明，继续扫描 */ }
  const starts = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '{' || raw[i] === '[') starts.push(i);
  }
  for (const start of starts) {
    const open = raw[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < raw.length; i++) {
      const ch = raw[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(raw.slice(start, i + 1)); } catch { break; }
        }
      }
    }
  }
  throw new DbError('VALIDATION', 'Agent 未返回可解析的 JSON 记忆候选');
}

export function parseMemoryAnalysisOutput(agent, stdout) {
  let finalText = stdout;
  if (agent === 'codex') finalText = parseCodexLastMessage(stdout) || stdout;
  if (agent === 'reasonix') finalText = extractReasonixText(stdout) || stdout;
  const parsed = extractJsonValue(finalText);
  const items = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(items)) throw new DbError('VALIDATION', '记忆候选 JSON 必须包含 items 数组');
  return items;
}

function attachmentContext(task, attachmentsDir) {
  const blocks = [];
  let inlineBudget = ATTACHMENT_INLINE_TOTAL;
  for (const comment of task.comments) {
    for (const raw of comment.images || []) {
      const item = typeof raw === 'string' ? { path: raw, name: raw.split('/').pop() } : raw;
      const absolute = safePath(attachmentsDir, item?.path);
      const meta = [
        item?.name ? `原名：${item.name}` : null,
        item?.mime ? `类型：${item.mime}` : null,
        item?.size != null ? `大小：${item.size} bytes` : null,
        absolute ? `路径：${absolute}` : '路径：不可用',
      ].filter(Boolean).join('；');
      const block = [`- 评论 #${comment.id} 附件 · ${meta}`];
      const ext = extname(item?.name || item?.path || '').toLowerCase();
      if (absolute && inlineBudget > 0 && ((item?.mime || '').startsWith('text/') || TEXT_EXTENSIONS.has(ext))) {
        try {
          const body = readFileSync(absolute, 'utf8');
          if (body.length <= ATTACHMENT_INLINE_MAX && !body.includes('\0')) {
            const clipped = body.slice(0, Math.min(body.length, inlineBudget));
            block.push('```text', clipped, body.length > clipped.length ? '…（附件内容已截断）' : '', '```');
            inlineBudget -= clipped.length;
          }
        } catch { /* 文件可能已丢失，路径仍交给 Agent */ }
      }
      blocks.push(block.filter(Boolean).join('\n'));
    }
  }
  return blocks;
}

function documentContext(db, task, documentsDir) {
  const blocks = [];
  let inlineBudget = 120 * 1024;
  for (const doc of task.documents || []) {
    const versionRow = db.prepare(`SELECT version, file_path, size, created_at
      FROM document_versions WHERE document_id = ? AND version = ?`).get(doc.id, doc.latest_version);
    const absolute = versionRow ? safePath(documentsDir, versionRow.file_path) : null;
    const versions = (doc.versions || []).map((v) => `v${v.version} · ${v.size} bytes · ${v.created_at}`).join('；');
    const block = [
      `### 交付文档 #${doc.id}《${doc.title}》`,
      `类型：${doc.kind}；最新版：v${doc.latest_version}；源路径：${doc.source_path}`,
      versions ? `版本历史：${versions}` : '',
      absolute ? `快照路径：${absolute}` : '快照路径：不可用',
    ].filter(Boolean);
    if (absolute && inlineBudget > 0) {
      try {
        const body = readFileSync(absolute, 'utf8');
        if (!body.includes('\0')) {
          const clipped = body.slice(0, Math.min(body.length, inlineBudget));
          block.push('```text', clipped, body.length > clipped.length ? '…（文档内容已截断）' : '', '```');
          inlineBudget -= clipped.length;
        }
      } catch { /* 快照可能丢失，元数据仍保留 */ }
    }
    blocks.push(block.join('\n'));
  }
  return blocks;
}

export function buildMemoryAnalysisPrompt(task, memories, {
  attachmentsDir, documentsDir, db,
} = {}) {
  const comments = task.comments.map((comment) => {
    return [
      `### 评论 #${comment.id} · ${comment.author} · ${comment.created_at}`,
      comment.body || '（无正文）',
    ].join('\n');
  }).join('\n\n');
  const attachments = attachmentContext(task, attachmentsDir);
  const documents = documentContext(db, task, documentsDir);
  const memoryBlocks = memories.length
    ? memories.map((memory) =>
      `### 记忆 #${memory.id} · r${memory.revision} · ${memory.archived ? '已归档' : '当前生效'}\n${memory.summary}`).join('\n\n')
    : '（本项目当前没有已有记忆）';

  return [
    '你是 Taskpin 的项目记忆整理 Agent。只分析材料并输出候选记忆，不修改任务、文件、数据库或看板。',
    '本任务已经完成并由用户验收；现在需要从完整执行上下文中提炼可跨任务复用的项目知识。',
    '',
    `项目：#${task.project_id} ${task.project_name}`,
    `任务：#${task.id} ${task.title}`,
    `任务状态：${task.status}；任务 version：${task.version}`,
    '',
    '## 完整任务描述',
    task.description?.trim() || '（无描述）',
    '',
    '## 全部评论时间线',
    comments || '（无评论）',
    '',
    '## 评论附件',
    attachments.length ? attachments.join('\n\n') : '（无附件）',
    '',
    '## 交付文档与快照',
    documents.length ? documents.join('\n\n') : '（无交付文档）',
    '',
    '## 本项目已有记忆（项目隔离硬边界）',
    memoryBlocks,
    '',
    '## 整理规则',
    '1. 从任务描述、全部评论、附件和交付文档中提炼可跨任务复用的项目知识，例如业务规则、架构约束、稳定偏好、易错点和验证方法。',
    '2. 不收录一次性进度、临时命令输出、仅对当前任务有意义的细节；合并同一知识点，避免换句话重复。',
    '3. 后续用户纠正和最终验收意见优先于早期失败尝试；不要把已被推翻的中间方案写成结论。',
    '4. 不编造材料中没有的事实。证据不足时宁可不收录；没有可复用知识时返回空数组。',
    '5. 对照已有记忆判定关系：',
    '   - new：已有记忆中不存在该知识；target_memory_id 留空。',
    '   - duplicate：已有记忆已完整表达同一知识，不需要新增。',
    '   - update：已有记忆仍适用，但需要补充或改写得更准确。',
    '   - conflict：新结论与已有记忆矛盾，需要用户决定覆盖。',
    '6. duplicate/update/conflict 必须填写列表里存在的 target_memory_id，禁止引用其他项目或列表外的记忆。',
    '7. evidence 必须写明依据，如“用户评论 #34；最终验收 #38”，不能只写“任务上下文”。',
    '8. 最多 20 条。最终只输出一个 JSON 对象，不要代码围栏或解释文字。',
    '',
    '输出格式：',
    '{"items":[{"title":"不超过 120 字的记忆标题","content":"可直接复用的完整知识正文","reason":"为什么值得跨任务复用","relation":"new|duplicate|update|conflict","target_memory_id":12,"evidence":"用户评论 #34；最终验收 #38"}]}',
  ].join('\n');
}

export function createMemoryAnalysisService({
  db, broadcast = () => {}, spawnFn = spawn, attachmentsDir, documentsDir,
} = {}) {
  const active = new Map(); // analysisId -> { taskId, child, stdout, stderr, cancelled, finalized }
  let closed = false;
  recoverInterruptedMemoryAnalyses(db);

  function activeForTask(taskId) {
    for (const entry of active.values()) {
      if (entry.taskId === taskId) return entry;
    }
    return null;
  }

  function append(entry, key, chunk) {
    entry[key] = (entry[key] + chunk.toString()).slice(-OUTPUT_CAP);
  }

  function start(taskId, { agent, model } = {}) {
    if (closed) throw new DbError('VALIDATION', '服务正在关闭，不能开始记忆整理');
    const settings = getSettings(db);
    if (!settings.agents.includes(agent)) {
      throw new DbError('AGENT_DISABLED', `agent ${agent} 已在设置页停用`);
    }
    const task = getTaskWithComments(db, taskId);
    if (task.deleted_at) throw new DbError('TASK_DELETED', `任务 #${taskId} 已在回收站`, { current: task });
    if (task.archived_at) throw new DbError('TASK_ARCHIVED', `任务 #${taskId} 已归档，请先恢复到已完成`, { current: task });
    if (task.status !== 'done') {
      throw new DbError('INVALID_TRANSITION', `只有已完成任务能整理记忆；任务 #${taskId} 当前是「${task.status}」`, { current: task });
    }
    if (activeForTask(taskId)) {
      throw new DbError('MEMORY_ANALYSIS_IN_PROGRESS', `任务 #${taskId} 已有正在进行的记忆整理`);
    }
    const memories = listProjectMemories(db, task.project_id);
    const prompt = buildMemoryAnalysisPrompt(task, memories, { attachmentsDir, documentsDir, db });
    const cwd = resolveMainDir({ name: task.project_name, main_dir: task.project_main_dir });
    const command = buildMemoryAnalysisCommand(agent, prompt, cwd, {
      model: model?.trim() || undefined,
      readDirs: [attachmentsDir, documentsDir].filter(Boolean),
    });
    const analysis = createMemoryAnalysis(db, taskId, {
      agent,
      model: model?.trim() || null,
      options: {
        purpose: 'memory-review',
        read_only: agent !== 'kimi',
        kimi_read_only_prompt_only: agent === 'kimi',
      },
    });
    const entry = { taskId, child: null, stdout: '', stderr: '', cancelled: false, finalized: false };
    active.set(analysis.id, entry);

    let child;
    try {
      child = spawnFn(command.cmd, command.args, {
        cwd: command.cwd,
        env: { ...process.env, ...(command.env || {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      active.delete(analysis.id);
      failMemoryAnalysis(db, analysis.id, `启动记忆整理失败：${err.message}`);
      broadcast();
      throw err;
    }
    entry.child = child;
    child.stdout?.on('data', (chunk) => append(entry, 'stdout', chunk));
    child.stderr?.on('data', (chunk) => append(entry, 'stderr', chunk));
    child.on('error', (err) => {
      if (entry.finalized || entry.cancelled) return;
      entry.finalized = true;
      active.delete(analysis.id);
      failMemoryAnalysis(db, analysis.id, `记忆整理进程错误：${err.message}`);
      broadcast();
    });
    child.on('close', (code, signal) => {
      if (entry.finalized) return;
      entry.finalized = true;
      active.delete(analysis.id);
      if (entry.cancelled) return;
      try {
        if (code !== 0) {
          const detail = text(entry.stderr).split('\n').slice(-6).join('\n');
          throw new DbError('VALIDATION', `Agent 分析失败（退出码 ${code ?? signal}）${detail ? `：${detail}` : ''}`);
        }
        const items = parseMemoryAnalysisOutput(agent, entry.stdout);
        completeMemoryAnalysis(db, analysis.id, items);
      } catch (err) {
        failMemoryAnalysis(db, analysis.id, err.message);
      }
      broadcast();
    });
    return getMemoryReview(db, taskId);
  }

  function cancel(taskId) {
    const review = getMemoryReview(db, taskId);
    if (!review.analysis || review.analysis.status !== 'running') {
      throw new DbError('MEMORY_ANALYSIS_NOT_RUNNING', `任务 #${taskId} 没有正在进行的记忆整理`);
    }
    const entry = active.get(review.analysis.id);
    if (entry) {
      entry.cancelled = true;
      entry.finalized = true;
      try { entry.child?.kill('SIGTERM'); } catch { /* 进程可能已退出 */ }
      active.delete(review.analysis.id);
    }
    failMemoryAnalysis(db, review.analysis.id, '用户取消记忆整理', 'cancelled');
    broadcast();
    return getMemoryReview(db, taskId);
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const [id, entry] of active) {
      entry.cancelled = true;
      entry.finalized = true;
      try { entry.child?.kill('SIGTERM'); } catch { /* 已退出 */ }
      try { failMemoryAnalysis(db, id, '服务关闭，记忆整理已取消', 'cancelled'); } catch { /* 已结束 */ }
    }
    active.clear();
  }

  return { start, cancel, close, activeForTask };
}
