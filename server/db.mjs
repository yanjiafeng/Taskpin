// 数据层：schema、状态机、乐观并发控制。server 与 CLI 共用。
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked', 'canceled'];
export const PRIORITIES = ['low', 'normal', 'high'];

// 允许的状态跳转。canceled 为终态；done 可回退到 todo / backlog（重新规划），也可取消。
const TRANSITIONS = {
  backlog: ['todo', 'canceled'],
  todo: ['in_progress', 'backlog', 'canceled'],
  in_progress: ['in_review', 'blocked', 'todo', 'backlog', 'canceled'],
  blocked: ['in_progress', 'todo', 'canceled'],
  in_review: ['done', 'in_progress', 'todo', 'backlog', 'canceled'],
  done: ['todo', 'backlog', 'canceled'],
  canceled: [],
};

export class DbError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const now = () => new Date().toISOString();

export function defaultDbPath() {
  return process.env.TASKBOARD_DB || join(homedir(), '.codex-task-dashiboard', 'taskboard.sqlite');
}

export function openDb(dbPath = defaultDbPath()) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      paths TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'normal',
      version INTEGER NOT NULL DEFAULT 1,
      thread_id TEXT,
      deleted_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      author TEXT NOT NULL DEFAULT 'user',
      body TEXT NOT NULL,
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, status);
    CREATE INDEX IF NOT EXISTS idx_comments_task ON comments(task_id);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER NOT NULL,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT,
      source_analysis_id INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id, archived);
    CREATE TABLE IF NOT EXISTS memory_analyses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'running',
      agent TEXT NOT NULL,
      model TEXT,
      options TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      context_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_analyses_task ON memory_analyses(task_id, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_analyses_running_task
      ON memory_analyses(task_id) WHERE status = 'running';
    CREATE TABLE IF NOT EXISTS memory_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      analysis_id INTEGER NOT NULL REFERENCES memory_analyses(id) ON DELETE CASCADE,
      project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      relation TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '',
      target_memory_id INTEGER REFERENCES memories(id) ON DELETE SET NULL,
      target_revision INTEGER,
      target_summary_snapshot TEXT,
      decision TEXT NOT NULL DEFAULT 'pending',
      resolved_memory_id INTEGER REFERENCES memories(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memory_candidates_analysis ON memory_candidates(analysis_id, decision);
    CREATE INDEX IF NOT EXISTS idx_memory_candidates_project ON memory_candidates(project_id, task_id);
    CREATE TABLE IF NOT EXISTS review_seen (
      task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      source_path TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'markdown',
      latest_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(task_id, source_path)
    );
    CREATE INDEX IF NOT EXISTS idx_documents_task ON documents(task_id);
    CREATE TABLE IF NOT EXISTS document_versions (
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(document_id, version)
    );
  `);
  // 迁移：旧库的单 path 字段 -> paths JSON 数组
  const cols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
  if (!cols.includes('paths')) {
    db.exec("ALTER TABLE projects ADD COLUMN paths TEXT NOT NULL DEFAULT '[]'");
    if (cols.includes('path')) {
      db.exec("UPDATE projects SET paths = json_array(path) WHERE path IS NOT NULL AND path != ''");
      try { db.exec('ALTER TABLE projects DROP COLUMN path'); } catch { /* 旧 SQLite 不支持 DROP COLUMN 则保留 */ }
    }
  }
  // 迁移：项目主目录（Agent 执行的工作目录）
  if (!cols.includes('main_dir')) {
    db.exec('ALTER TABLE projects ADD COLUMN main_dir TEXT');
  }
  // 迁移：评论图片附件（JSON 数组，存附件相对路径 <taskId>/<文件>）
  const commentCols = db.prepare('PRAGMA table_info(comments)').all().map((c) => c.name);
  if (!commentCols.includes('images')) {
    db.exec("ALTER TABLE comments ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
  }
  if (!commentCols.includes('document_id')) {
    db.exec('ALTER TABLE comments ADD COLUMN document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL');
  }
  // 迁移：交付文档类型（markdown / html）；旧记录全是 Markdown
  const documentCols = db.prepare('PRAGMA table_info(documents)').all().map((c) => c.name);
  if (!documentCols.includes('kind')) {
    db.exec("ALTER TABLE documents ADD COLUMN kind TEXT NOT NULL DEFAULT 'markdown'");
  }
  // 迁移：最近一次执行结果标记（异常退出时写 JSON {agent, code, error, at}；NULL = 正常/无）
  const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
  if (!taskCols.includes('last_run')) {
    db.exec('ALTER TABLE tasks ADD COLUMN last_run TEXT');
  }
  // 迁移：最近一次执行从 agent 输出解析到的上下文用量（JSON {agent, tokens?|input_tokens?, output_tokens?, at}；NULL = 未解析到）
  if (!taskCols.includes('usage')) {
    db.exec('ALTER TABLE tasks ADD COLUMN usage TEXT');
  }
  // 迁移：最近一次执行选用的模型/思考/权限（JSON {agent, model?, effort?, permission?, at}；NULL = 未执行过）
  if (!taskCols.includes('exec_opts')) {
    db.exec('ALTER TABLE tasks ADD COLUMN exec_opts TEXT');
  }
  // 迁移：任务标签（JSON 数组字符串，明细抽屉维护，卡片标题下方胶带风胶囊展示）
  if (!taskCols.includes('tags')) {
    db.exec("ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  }
  // 迁移：融合草案的源任务清单（JSON [{id, version}]；NULL = 非融合草案；确认/放弃后清回 NULL）
  if (!taskCols.includes('merged_from')) {
    db.exec('ALTER TABLE tasks ADD COLUMN merged_from TEXT');
  }
  // 回收站：NULL = 正常任务；时间戳 = 已移入回收站，原状态保留供恢复
  if (!taskCols.includes('deleted_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN deleted_at TEXT');
  }
  // 归档：NULL = 看板可见；时间戳 = 已完成任务已归档，只在归档库显示且只读
  if (!taskCols.includes('archived_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT');
  }
  // 迁移：项目记忆从「验收自动追加」升级为可审核、可覆盖的知识条目。
  const memoryCols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name);
  if (!memoryCols.includes('revision')) {
    db.exec('ALTER TABLE memories ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  }
  if (!memoryCols.includes('updated_at')) {
    db.exec('ALTER TABLE memories ADD COLUMN updated_at TEXT');
    db.exec('UPDATE memories SET updated_at = created_at WHERE updated_at IS NULL');
  }
  if (!memoryCols.includes('source_analysis_id')) {
    db.exec('ALTER TABLE memories ADD COLUMN source_analysis_id INTEGER');
  }
  return db;
}

// 数据库里 paths 存 JSON 字符串，对外一律是数组
function parseProject(row) {
  if (!row) return row;
  return { ...row, paths: JSON.parse(row.paths || '[]') };
}

// ---------- projects ----------

export function listProjects(db) {
  return db.prepare('SELECT * FROM projects ORDER BY id').all().map(parseProject);
}

function cleanPaths(paths) {
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string')) {
    throw new DbError('VALIDATION', 'paths must be an array of strings');
  }
  return [...new Set(paths.map((p) => p.trim()).filter(Boolean))];
}

export function createProject(db, { name, paths = [], mainDir = null }) {
  if (!name || !name.trim()) throw new DbError('VALIDATION', 'project name is required');
  const ts = now();
  const r = db.prepare('INSERT INTO projects (name, paths, main_dir, created_at) VALUES (?, ?, ?, ?)')
    .run(name.trim(), JSON.stringify(cleanPaths(paths)), mainDir?.trim() || null, ts);
  return parseProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(r.lastInsertRowid));
}

// 修改项目名/路径列表/主目录。paths、mainDir 传 undefined 保持不变，paths 传 [] 清空，mainDir 传空串清空（恢复默认）。
export function updateProject(db, id, { name, paths, mainDir } = {}) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) throw new DbError('NOT_FOUND', `project ${id} not found`);
  if (name != null && !name.trim()) throw new DbError('VALIDATION', 'project name cannot be empty');
  db.prepare('UPDATE projects SET name = ?, paths = ?, main_dir = ? WHERE id = ?').run(
    name != null ? name.trim() : project.name,
    paths === undefined ? project.paths : JSON.stringify(cleanPaths(paths)),
    mainDir === undefined ? project.main_dir : (mainDir?.trim() || null),
    id
  );
  return parseProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(id));
}

// 删除项目：只允许没有任何任务（含回收站）的项目，避免绕过回收站级联永久删除
export function deleteProject(db, id) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) throw new DbError('NOT_FOUND', `project ${id} not found`);
  const active = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(id).n;
  if (active > 0) {
    throw new DbError('INVALID_TRANSITION', `项目「${project.name}」下还有 ${active} 个任务（含回收站），请先彻底清理`);
  }
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  return { deleted: 1 };
}

// 项目主目录：未配置时回退到 ~/<项目名>；不存在则创建。作为 Agent 执行的工作目录。
export function resolveMainDir(project) {
  const fallback = (project?.name || 'taskboard').replace(/[\/\\:*?"<>|]/g, '_').trim() || 'taskboard';
  const dir = project?.main_dir?.trim() || join(homedir(), fallback);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------- 项目记忆（.taskpin/ 目录 + memories 索引表 + 检索 + 遗忘） ----------

// 项目主目录下的 .taskpin/ 子目录：收纳 TASKBOARD_RULES.md / TASKBOARD_MEMORY.md / 记忆归档文件
export function taskpinDir(mainDir) {
  const dir = join(mainDir, '.taskpin');
  mkdirSync(dir, { recursive: true });
  return dir;
}

const MEMORY_FILE = 'TASKBOARD_MEMORY.md';
const RULES_FILE = 'TASKBOARD_RULES.md';
const ARCHIVE_FILE = 'TASKBOARD_MEMORY.archive.md';
// 主文件只保留最近 N 条全文，超出的折叠为一行摘要进归档文件（遗忘，防无限膨胀）
export const MEMORY_KEEP_FULL = 50;
// 执行 prompt 注入：最近 N 条全文 + 检索命中条数
export const MEMORY_RECENT_FULL = 10;
export const MEMORY_SEARCH_TOP = 5;
// 检索时间衰减：score = bm25 × 0.5^(ageDays/半衰期)
export const MEMORY_DECAY_HALFLIFE_DAYS = 30;

// 一次性迁移：主目录根的旧 TASKBOARD_MEMORY.md / TASKBOARD_RULES.md 移入 .taskpin/。
// 两边都存在时不动旧文件（避免覆盖新内容），打印提示由人工合并。失败只打印错误，不阻断验收。
function migrateTaskpinFiles(mainDir) {
  for (const name of [MEMORY_FILE, RULES_FILE]) {
    const oldFile = join(mainDir, name);
    const newFile = join(mainDir, '.taskpin', name);
    try {
      if (!existsSync(oldFile)) continue;
      if (existsSync(newFile)) {
        console.error(`[taskboard] 提示：${oldFile} 与 ${newFile} 同时存在，未自动合并，请人工处理后删除旧文件`);
        continue;
      }
      mkdirSync(join(mainDir, '.taskpin'), { recursive: true });
      renameSync(oldFile, newFile);
      console.error(`[taskboard] 已迁移 ${oldFile} -> ${newFile}`);
    } catch (e) {
      console.error(`[taskboard] 迁移 ${oldFile} 失败: ${e.message}`);
    }
  }
}

const oneLine = (s) => s.trim().replace(/\s*\n\s*/g, ' ⏎ ');

const memoryHeader = (name, keep = MEMORY_KEEP_FULL) =>
  `# 项目记忆 · ${name}\n\n> 由 Taskpin 维护：用户在已完成任务中整理并审核后纳入；主文件保留最近 ${keep} 条全文，更早的折叠进 ${ARCHIVE_FILE}。\n`;

function projectForMemory(db, projectId) {
  const project = db.prepare('SELECT name, main_dir FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new DbError('NOT_FOUND', `project ${projectId} not found`);
  return project;
}

// 按 memories 索引重建主记忆文件。数据库是事实源；文件写入失败只影响人读镜像，不回滚已审核记忆。
export function rebuildProjectMemoryFiles(db, projectId, keep = MEMORY_KEEP_FULL) {
  const project = projectForMemory(db, projectId);
  const dir = resolveMainDir(project);
  migrateTaskpinFiles(dir);
  const tp = taskpinDir(dir);
  const rows = db.prepare('SELECT * FROM memories WHERE project_id = ? ORDER BY id').all(projectId);
  const current = rows.filter((row) => !row.archived);
  const archived = rows.filter((row) => row.archived);
  const kept = current.slice(-keep);
  writeFileSync(join(tp, MEMORY_FILE), memoryHeader(project.name, keep));
  for (const row of kept) appendFileSync(join(tp, MEMORY_FILE), `\n${row.summary.trim()}\n`);
  writeFileSync(join(tp, ARCHIVE_FILE), `# 项目记忆归档 · ${project.name}\n\n> 超出最近 ${keep} 条的旧记忆与历史归档记录；taskctl memory search 的全文检索仍覆盖这些条目。\n`);
  for (const row of archived) appendFileSync(join(tp, ARCHIVE_FILE), `- ${oneLine(row.summary)}\n`);
  return { file: join(tp, MEMORY_FILE), archive_file: join(tp, ARCHIVE_FILE), count: kept.length, archived: archived.length };
}

// 遗忘：非归档记忆超过 keep 条时，最旧的折叠为一行摘要追加到 .taskpin/TASKBOARD_MEMORY.archive.md，
// 索引表标 archived=1，主文件按索引表重写为最近 keep 条全文。返回本次归档条数。
export function archiveProjectMemories(db, projectId, keep = MEMORY_KEEP_FULL) {
  const rows = db.prepare('SELECT * FROM memories WHERE project_id = ? AND archived = 0 ORDER BY id').all(projectId);
  if (rows.length <= keep) return 0;
  const excess = rows.slice(0, rows.length - keep);
  const mark = db.prepare('UPDATE memories SET archived = 1, updated_at = ? WHERE id = ?');
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of excess) mark.run(ts, row.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  try {
    rebuildProjectMemoryFiles(db, projectId, keep);
  } catch (err) {
    // 数据库已提交，文件只是可读镜像；调用方可另行重试重建并返回 warning。
    console.error(`[taskboard] 重建项目记忆文件失败: ${err.message}`);
  }
  return excess.length;
}

// 执行 prompt 注入用：最近 N 条未归档记忆全文（按时间正序返回）
export function recentMemories(db, projectId, limit = MEMORY_RECENT_FULL) {
  return db.prepare('SELECT * FROM memories WHERE project_id = ? AND archived = 0 ORDER BY id DESC LIMIT ?')
    .all(projectId, limit)
    .reverse();
}

// BM25 检索（JS 全量打分，语料 KB~MB 级足够；内置 SQLite 无 FTS5）。
// 分词：拉丁/数字词 + CJK 单字。评分乘时间衰减：score = bm25 × 0.5^(ageDays/半衰期)。
// 项目隔离：强制 WHERE project_id = ?，scope 由服务端从任务记录解析。
function tokenize(text) {
  const s = String(text || '').toLowerCase();
  return (s.match(/[a-z0-9_]+/g) || []).concat(s.match(/[㐀-鿿豈-﫿]/g) || []);
}

export function searchMemories(db, projectId, query, { limit = MEMORY_SEARCH_TOP, now: nowMs = Date.now() } = {}) {
  const rows = db.prepare('SELECT * FROM memories WHERE project_id = ? ORDER BY id').all(projectId);
  const qTokens = [...new Set(tokenize(query))];
  if (!rows.length || !qTokens.length) return [];
  const docs = rows.map((r) => tokenize(r.summary));
  const avgdl = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const k1 = 1.5;
  const b = 0.75;
  const out = [];
  rows.forEach((r, i) => {
    const d = docs[i];
    const tf = new Map();
    for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
    let bm25 = 0;
    for (const q of qTokens) {
      const f = tf.get(q) || 0;
      if (!f) continue;
      const idf = Math.log(1 + (rows.length - df.get(q) + 0.5) / (df.get(q) + 0.5));
      bm25 += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avgdl));
    }
    if (bm25 <= 0) return;
    const ageDays = Math.max(0, (nowMs - new Date(r.created_at).getTime()) / 86400000);
    const score = bm25 * Math.pow(0.5, ageDays / MEMORY_DECAY_HALFLIFE_DAYS);
    out.push({ ...r, score });
  });
  out.sort((x, y) => y.score - x.score);
  return out.slice(0, limit);
}

// ---------- 已完成任务 → 记忆整理与人工审核 ----------

export const MEMORY_CANDIDATE_RELATIONS = ['new', 'duplicate', 'update', 'conflict'];
const MEMORY_ANALYSIS_STATUSES = ['running', 'completed', 'failed', 'interrupted', 'cancelled'];

function memoryAnalysisRow(db, id) {
  const row = db.prepare('SELECT * FROM memory_analyses WHERE id = ?').get(id);
  if (!row) return null;
  let options = {};
  try { options = JSON.parse(row.options || '{}'); } catch { options = {}; }
  return { ...row, options };
}

function assertMemoryAnalysisReady(task) {
  if (task.deleted_at) throw new DbError('TASK_DELETED', `任务 #${task.id} 已在回收站`, { current: task });
  if (task.archived_at) throw new DbError('TASK_ARCHIVED', `任务 #${task.id} 已归档，请先恢复到已完成`, { current: task });
  if (task.status !== 'done') {
    throw new DbError('INVALID_TRANSITION', `只有已完成任务能整理记忆；任务 #${task.id} 当前是「${task.status}」`, { current: task });
  }
}

export function memoryContextHash(db, taskId) {
  const task = getTask(db, taskId);
  const maxCommentId = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM comments WHERE task_id = ?').get(taskId).id;
  return createHash('sha256').update(JSON.stringify({
    id: task.id,
    project_id: task.project_id,
    version: task.version,
    status: task.status,
    title: task.title,
    description: task.description,
    max_comment_id: maxCommentId,
  })).digest('hex').slice(0, 24);
}

export function listProjectMemories(db, projectId) {
  projectForMemory(db, projectId);
  return db.prepare(`SELECT id, project_id, task_id, summary, created_at, archived, revision, updated_at, source_analysis_id
    FROM memories WHERE project_id = ? ORDER BY archived ASC, id DESC`).all(projectId);
}

export function recoverInterruptedMemoryAnalyses(db, message = '服务重启，分析进程已中断，可重新整理') {
  const ts = now();
  const rows = db.prepare("SELECT id FROM memory_analyses WHERE status = 'running'").all();
  const update = db.prepare("UPDATE memory_analyses SET status = 'interrupted', error = ?, finished_at = ? WHERE id = ?");
  for (const row of rows) update.run(message, ts, row.id);
  return rows.length;
}

export function getMemoryReview(db, taskId) {
  const task = getTask(db, taskId);
  const analysisRow = db.prepare('SELECT * FROM memory_analyses WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId);
  const analysis = analysisRow ? memoryAnalysisRow(db, analysisRow.id) : null;
  const candidates = analysis
    ? db.prepare('SELECT * FROM memory_candidates WHERE analysis_id = ? ORDER BY id').all(analysis.id)
    : [];
  return {
    task: { id: task.id, project_id: task.project_id, title: task.title, status: task.status, version: task.version, archived_at: task.archived_at, deleted_at: task.deleted_at },
    analysis,
    candidates,
    memories: listProjectMemories(db, task.project_id),
    context_current: analysis ? analysis.context_hash === memoryContextHash(db, task.id) : false,
  };
}

export function createMemoryAnalysis(db, taskId, { agent, model = null, options = {} } = {}) {
  const task = getTask(db, taskId);
  assertMemoryAnalysisReady(task);
  if (!AGENT_NAMES.includes(agent)) {
    throw new DbError('VALIDATION', `unknown agent: ${agent} (${AGENT_NAMES.join('|')})`);
  }
  const running = db.prepare("SELECT id FROM memory_analyses WHERE task_id = ? AND status = 'running' LIMIT 1").get(taskId);
  if (running) {
    throw new DbError('MEMORY_ANALYSIS_IN_PROGRESS', `任务 #${taskId} 已有正在进行的记忆整理`, { analysis_id: running.id });
  }
  const ts = now();
  let r;
  try {
    r = db.prepare(`INSERT INTO memory_analyses
      (project_id, task_id, status, agent, model, options, created_at, context_hash)
      VALUES (?, ?, 'running', ?, ?, ?, ?, ?)`).run(
      task.project_id,
      task.id,
      agent,
      model?.trim() || null,
      JSON.stringify(options || {}),
      ts,
      memoryContextHash(db, task.id),
    );
  } catch (err) {
    if (String(err.message || '').includes('memory_analyses.task_id')) {
      throw new DbError('MEMORY_ANALYSIS_IN_PROGRESS', `任务 #${taskId} 已有正在进行的记忆整理`);
    }
    throw err;
  }
  return memoryAnalysisRow(db, Number(r.lastInsertRowid));
}

function normalizeMemoryCandidate(db, analysis, item, seenTargets) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new DbError('VALIDATION', '记忆候选必须是对象');
  }
  const relation = String(item.relation || '').trim().toLowerCase();
  if (!MEMORY_CANDIDATE_RELATIONS.includes(relation)) {
    throw new DbError('VALIDATION', `未知记忆关系：${relation || '（空）'}`);
  }
  const title = String(item.title || '').trim();
  const content = String(item.content || '').trim();
  const reason = String(item.reason || '').trim();
  const evidence = String(item.evidence || '').trim();
  if (!title || title.length > 120) throw new DbError('VALIDATION', '记忆候选标题必填且不超过 120 字');
  if (!content || content.length > 5000) throw new DbError('VALIDATION', '记忆候选正文必填且不超过 5000 字');
  if (reason.length > 500) throw new DbError('VALIDATION', '记忆候选理由不超过 500 字');
  if (evidence.length > 1000) throw new DbError('VALIDATION', '记忆候选证据不超过 1000 字');

  let target = null;
  if (relation !== 'new') {
    const targetId = Number(item.target_memory_id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      throw new DbError('VALIDATION', `${relation} 候选必须引用已有记忆 target_memory_id`);
    }
    target = db.prepare('SELECT id, project_id, summary, revision FROM memories WHERE id = ?').get(targetId);
    if (!target) throw new DbError('VALIDATION', `候选引用的记忆 #${targetId} 不存在`);
    if (target.project_id !== analysis.project_id) {
      throw new DbError('MEMORY_PROJECT_MISMATCH', `候选跨项目引用了记忆 #${targetId}`);
    }
    if (seenTargets.has(targetId)) {
      throw new DbError('VALIDATION', `多个候选同时引用记忆 #${targetId}，请合并后再提交`);
    }
    seenTargets.add(targetId);
  }
  return {
    relation,
    title,
    content,
    reason,
    evidence,
    target_memory_id: target?.id ?? null,
    target_revision: target?.revision ?? null,
    target_summary_snapshot: target?.summary ?? null,
  };
}

export function completeMemoryAnalysis(db, analysisId, items) {
  if (!Array.isArray(items)) throw new DbError('VALIDATION', '记忆整理结果必须是数组');
  if (items.length > 20) throw new DbError('VALIDATION', '单次最多收录 20 条候选记忆');
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const analysis = memoryAnalysisRow(db, analysisId);
    if (!analysis) throw new DbError('NOT_FOUND', `memory analysis ${analysisId} not found`);
    if (analysis.status !== 'running') {
      throw new DbError('MEMORY_ANALYSIS_NOT_RUNNING', `记忆整理 #${analysisId} 当前是「${analysis.status}」`);
    }
    const task = getTask(db, analysis.task_id);
    assertMemoryAnalysisReady(task);
    if (analysis.project_id !== task.project_id) {
      throw new DbError('MEMORY_PROJECT_MISMATCH', '分析记录与任务项目不一致');
    }
    if (analysis.context_hash !== memoryContextHash(db, task.id)) {
      throw new DbError('CONTEXT_CHANGED', '任务描述或评论在分析期间发生了变化，请重新整理记忆');
    }
    const seenTargets = new Set();
    const normalized = items.map((item) => normalizeMemoryCandidate(db, analysis, item, seenTargets));
    const insert = db.prepare(`INSERT INTO memory_candidates
      (analysis_id, project_id, task_id, relation, title, content, reason, evidence,
       target_memory_id, target_revision, target_summary_snapshot, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const item of normalized) {
      insert.run(
        analysis.id, analysis.project_id, analysis.task_id, item.relation,
        item.title, item.content, item.reason, item.evidence,
        item.target_memory_id, item.target_revision, item.target_summary_snapshot, ts,
      );
    }
    const completed = db.prepare("UPDATE memory_analyses SET status = 'completed', finished_at = ?, error = NULL WHERE id = ? AND status = 'running'")
      .run(ts, analysis.id);
    if (completed.changes !== 1) {
      throw new DbError('MEMORY_ANALYSIS_NOT_RUNNING', `记忆整理 #${analysisId} 已结束`);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getMemoryReview(db, db.prepare('SELECT task_id FROM memory_analyses WHERE id = ?').get(analysisId).task_id);
}

export function failMemoryAnalysis(db, analysisId, error, status = 'failed') {
  if (!MEMORY_ANALYSIS_STATUSES.includes(status) || !['failed', 'interrupted', 'cancelled'].includes(status)) {
    throw new DbError('VALIDATION', `invalid terminal analysis status: ${status}`);
  }
  const message = String(error || '记忆整理失败').trim().slice(0, 2000);
  db.prepare("UPDATE memory_analyses SET status = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'")
    .run(status, message, now(), analysisId);
  return memoryAnalysisRow(db, analysisId);
}

export function skipAllMemoryCandidates(db, taskId, analysisId = null) {
  const ts = now();
  let skipped = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const task = getTask(db, taskId);
    assertMemoryAnalysisReady(task);
    const analysis = analysisId
      ? memoryAnalysisRow(db, analysisId)
      : memoryAnalysisRow(db, db.prepare('SELECT id FROM memory_analyses WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId)?.id);
    if (!analysis || analysis.task_id !== taskId) throw new DbError('NOT_FOUND', `任务 #${taskId} 没有记忆整理记录`);
    if (analysis.project_id !== task.project_id) throw new DbError('MEMORY_PROJECT_MISMATCH', '分析记录与任务项目不一致');
    if (analysis.status !== 'completed') {
      throw new DbError('MEMORY_ANALYSIS_NOT_COMPLETE', `记忆整理当前是「${analysis.status}」，不能审核`);
    }
    if (analysis.context_hash !== memoryContextHash(db, taskId)) {
      throw new DbError('CONTEXT_CHANGED', '任务描述或评论在整理后发生了变化，请重新整理记忆');
    }
    const r = db.prepare("UPDATE memory_candidates SET decision = 'skipped', decided_at = ? WHERE analysis_id = ? AND decision = 'pending'")
      .run(ts, analysis.id);
    skipped = r.changes;
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { skipped, review: getMemoryReview(db, taskId) };
}

function memorySummaryForCandidate(candidate, task) {
  return [
    `## ${candidate.title}`,
    candidate.content,
    '',
    `> 来源：任务 #${task.id} ${task.title} · 审核纳入于 ${now().slice(0, 10)}`,
  ].join('\n');
}

export function applyMemoryReview(db, taskId, { analysisId = null, selectedIds = [], confirmedIds = [] } = {}) {
  if (!Array.isArray(selectedIds) || !selectedIds.length || !selectedIds.every((id) => Number.isInteger(id) && id > 0)) {
    throw new DbError('VALIDATION', 'selectedIds 必须是非空整数数组');
  }
  const selected = [...new Set(selectedIds)];
  const confirmed = new Set(Array.isArray(confirmedIds) ? confirmedIds.filter(Number.isInteger) : []);
  const ts = now();
  const resolutions = new Map();
  let analysis;
  let task;
  let pending;
  db.exec('BEGIN IMMEDIATE');
  try {
    task = getTask(db, taskId);
    assertMemoryAnalysisReady(task);
    analysis = analysisId
      ? memoryAnalysisRow(db, analysisId)
      : memoryAnalysisRow(db, db.prepare('SELECT id FROM memory_analyses WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId)?.id);
    if (!analysis || analysis.task_id !== taskId) throw new DbError('NOT_FOUND', `任务 #${taskId} 没有记忆整理记录`);
    if (analysis.project_id !== task.project_id) throw new DbError('MEMORY_PROJECT_MISMATCH', '分析记录与任务项目不一致');
    if (analysis.status !== 'completed') {
      throw new DbError('MEMORY_ANALYSIS_NOT_COMPLETE', `记忆整理当前是「${analysis.status}」，不能纳入`);
    }
    if (analysis.context_hash !== memoryContextHash(db, taskId)) {
      throw new DbError('CONTEXT_CHANGED', '任务描述或评论在整理后发生了变化，请重新整理记忆', { current: task });
    }
    pending = db.prepare("SELECT * FROM memory_candidates WHERE analysis_id = ? AND decision = 'pending' ORDER BY id").all(analysis.id);
    const byId = new Map(pending.map((c) => [c.id, c]));
    for (const id of selected) {
      const candidate = byId.get(id);
      if (!candidate) throw new DbError('MEMORY_CANDIDATE_RESOLVED', `候选 #${id} 不存在或已处理`);
      if (candidate.project_id !== task.project_id || candidate.task_id !== taskId) {
        throw new DbError('MEMORY_PROJECT_MISMATCH', `候选 #${id} 不属于当前任务项目`);
      }
      if (candidate.relation === 'duplicate') {
        throw new DbError('VALIDATION', `候选 #${id} 判定为已有记忆重复，不能再次收录`);
      }
      if (['update', 'conflict'].includes(candidate.relation) && !confirmed.has(id)) {
        throw new DbError('OVERWRITE_CONFIRM_REQUIRED', `候选 #${id} 将覆盖已有记忆，必须明确确认`);
      }
    }
    for (const id of selected) {
      const candidate = pending.find((c) => c.id === id);
      const summary = memorySummaryForCandidate(candidate, task);
      if (candidate.relation === 'new') {
        const r = db.prepare(`INSERT INTO memories
          (project_id, task_id, summary, created_at, archived, revision, updated_at, source_analysis_id)
          VALUES (?, ?, ?, ?, 0, 1, ?, ?)`).run(task.project_id, taskId, summary, ts, ts, analysis.id);
        resolutions.set(id, Number(r.lastInsertRowid));
        continue;
      }
      const target = db.prepare('SELECT id, project_id, revision FROM memories WHERE id = ?').get(candidate.target_memory_id);
      if (!target || target.project_id !== task.project_id) {
        throw new DbError('MEMORY_PROJECT_MISMATCH', `候选 #${id} 的目标记忆不存在或不属于本项目`);
      }
      if (target.revision !== candidate.target_revision) {
        throw new DbError('MEMORY_VERSION_CONFLICT', `候选 #${id} 的目标记忆已从 r${candidate.target_revision} 更新到 r${target.revision}，请重新整理`);
      }
      const r = db.prepare(`UPDATE memories SET task_id = ?, summary = ?, revision = revision + 1,
        updated_at = ?, source_analysis_id = ? WHERE id = ? AND project_id = ? AND revision = ?`)
        .run(taskId, summary, ts, analysis.id, target.id, task.project_id, candidate.target_revision);
      if (r.changes !== 1) throw new DbError('MEMORY_VERSION_CONFLICT', `候选 #${id} 覆盖时发生并发冲突`);
      resolutions.set(id, target.id);
    }
    const decide = db.prepare("UPDATE memory_candidates SET decision = ?, resolved_memory_id = ?, decided_at = ? WHERE id = ? AND decision = 'pending'");
    for (const candidate of pending) {
      const accepted = resolutions.has(candidate.id);
      const decided = decide.run(accepted ? 'accepted' : 'skipped', resolutions.get(candidate.id) ?? null, ts, candidate.id);
      if (decided.changes !== 1) {
        throw new DbError('MEMORY_CANDIDATE_RESOLVED', `候选 #${candidate.id} 已被其他操作处理`);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  let mirrorWarning = null;
  try {
    archiveProjectMemories(db, task.project_id);
    rebuildProjectMemoryFiles(db, task.project_id);
  } catch (err) {
    mirrorWarning = `记忆已保存到数据库，但项目记忆文件重建失败：${err.message}`;
    console.error(`[taskboard] ${mirrorWarning}`);
  }
  return {
    project_id: task.project_id,
    applied: selected.length,
    skipped: pending.length - selected.length,
    mirror_warning: mirrorWarning,
    review: getMemoryReview(db, taskId),
  };
}

export function ensureDefaultProject(db) {
  const first = db.prepare('SELECT * FROM projects ORDER BY id LIMIT 1').get();
  if (first) return parseProject(first);
  return createProject(db, { name: 'default' });
}

// ---------- settings ----------

export const AGENT_NAMES = ['codex', 'kimi', 'reasonix', 'dsh'];
// prompt_new/prompt_resume/prompt_qa：执行/问答 prompt 模板覆盖（null = 用 runner.mjs 的 PROMPT_DEFAULTS）
// tunnel_url：最近一次 cloudflared 隧道域名（隧道断开后展示用，由 tunnel.mjs 写入）
// access_token：访问 Token（null = 未设置；设置页可随机生成，改完即时生效；TASKBOARD_TOKEN 环境变量优先于它）
// compaction_guard：kimi 会话上下文压缩护栏（null = runner.mjs 的 COMPACTION_GUARD_DEFAULT）：
//   { enabled, warn, stop }——压缩 warn 次写预警评论、stop 次自动停止并把任务置 blocked（防摘要套摘要的质量漂移）
// notify_webhook：任务执行完成通知的 Webhook 地址（企业微信群机器人，null = 不通知；runner 收尾时 POST 一条文本消息）
// genispace_key：Genispace（codex 上游中转平台）平台 API key（null = 由 quota.mjs 从 CC Switch 配置
//   ~/.cc-switch/cc-switch.db 自动发现；设置页可手动覆盖，30-40 位字母数字的平台 key）
const SETTING_DEFAULTS = () => ({ agents: [...AGENT_NAMES], prompt_new: null, prompt_resume: null, prompt_qa: null, prompt_merge: null, tunnel_url: null, access_token: null, compaction_guard: null, notify_webhook: null, genispace_key: null });
const SETTING_KEYS = Object.keys(SETTING_DEFAULTS());
const PROMPT_KEYS = ['prompt_new', 'prompt_resume', 'prompt_qa', 'prompt_merge'];

// 全局设置（key-value，value 存 JSON）：agents = 启用的执行 Agent；prompt_* = 执行 prompt 模板覆盖
export function getSettings(db) {
  const out = SETTING_DEFAULTS();
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    if (!(row.key in out)) continue;
    try { out[row.key] = JSON.parse(row.value); } catch { /* 坏值回退默认 */ }
  }
  return out;
}

export function updateSettings(db, patch = {}) {
  const cur = getSettings(db);
  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const del = db.prepare('DELETE FROM settings WHERE key = ?');
  for (const [key, rawValue] of Object.entries(patch)) {
    let value = rawValue;
    if (!SETTING_KEYS.includes(key)) throw new DbError('VALIDATION', `unknown setting: ${key}`);
    // null / 空串 = 清除覆盖，恢复默认
    if (value === null || value === '') {
      del.run(key);
      cur[key] = SETTING_DEFAULTS()[key];
      continue;
    }
    if (key === 'agents') {
      if (!Array.isArray(value) || value.some((a) => !AGENT_NAMES.includes(a))) {
        throw new DbError('VALIDATION', `agents 必须是以下值的数组：${AGENT_NAMES.join('|')}`);
      }
      if (value.length === 0) throw new DbError('VALIDATION', '至少需要启用一个 Agent');
    }
    if (PROMPT_KEYS.includes(key)) {
      if (typeof value !== 'string') throw new DbError('VALIDATION', `${key} 必须是字符串或 null`);
      for (const ph of ['{{task_id}}', '{{tctl}}']) {
        if (!value.includes(ph)) throw new DbError('VALIDATION', `${key} 缺少必需占位符 ${ph}`);
      }
    }
    if (key === 'access_token') {
      if (typeof value !== 'string' || !value.trim()) {
        throw new DbError('VALIDATION', 'access_token 必须是非空字符串（传 null 清除）');
      }
      value = value.trim();
    }
    if (key === 'compaction_guard') {
      if (typeof value !== 'object' || Array.isArray(value)) {
        throw new DbError('VALIDATION', 'compaction_guard 必须是对象 {enabled, warn, stop}（传 null 恢复默认）');
      }
      const g = { enabled: value.enabled ?? true, warn: value.warn ?? 2, stop: value.stop ?? 3 };
      if (typeof g.enabled !== 'boolean' || !Number.isInteger(g.warn) || !Number.isInteger(g.stop) || g.warn < 1 || g.stop < 1) {
        throw new DbError('VALIDATION', 'compaction_guard.enabled 必须是布尔值，warn/stop 必须是 ≥1 的整数');
      }
      if (g.warn >= g.stop) throw new DbError('VALIDATION', 'compaction_guard 要求 warn < stop');
      value = g;
    }
    if (key === 'notify_webhook') {
      if (typeof value !== 'string' || !/^https?:\/\/\S+$/.test(value.trim())) {
        throw new DbError('VALIDATION', 'notify_webhook 必须是 http(s) URL（传 null 或空串清除）');
      }
      value = value.trim();
    }
    if (key === 'genispace_key') {
      if (typeof value !== 'string' || !/^[A-Za-z0-9]{30,40}$/.test(value.trim())) {
        throw new DbError('VALIDATION', 'genispace_key 必须是 30-40 位字母数字的平台 API key（传 null 或空串清除、恢复自动发现）');
      }
      value = value.trim();
    }
    upsert.run(key, JSON.stringify(value));
    cur[key] = value;
  }
  return cur;
}

// ---------- 待验收「未查看」标记（review_seen 表） ----------
// 已查看状态存服务端（task_id → 打开查看时刻 seen_at），所有设备共享一份、随 SSE 实时同步；
// 任务 updated_at 晚于 seen_at（重新交付/有更新）即重新视为未查看

export function listReviewSeen(db) {
  return Object.fromEntries(
    db.prepare('SELECT task_id, seen_at FROM review_seen').all().map((r) => [r.task_id, r.seen_at]),
  );
}

export function markReviewSeen(db, taskId) {
  const t = db.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId);
  if (!t) throw new DbError('NOT_FOUND', `task ${taskId} not found`);
  const seenAt = now();
  db.prepare(
    'INSERT INTO review_seen (task_id, seen_at) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET seen_at = excluded.seen_at',
  ).run(taskId, seenAt);
  return { task_id: taskId, seen_at: seenAt };
}

// ---------- tasks ----------

export function listTasks(db, {
  projectId, projectIds, status, includeCanceled = true,
  deletedOnly = false, archivedOnly = false, includeArchived = false,
} = {}) {
  const where = [];
  const args = [];
  if (deletedOnly) {
    where.push('tasks.deleted_at IS NOT NULL');
  } else {
    where.push('tasks.deleted_at IS NULL');
    if (archivedOnly) where.push('tasks.archived_at IS NOT NULL');
    else if (!includeArchived) where.push('tasks.archived_at IS NULL');
  }
  // projectIds（多选筛选，主界面项目多选用）优先于 projectId；空数组 = 不过滤
  if (projectIds != null) {
    if (projectIds.length) { where.push(`tasks.project_id IN (${projectIds.map(() => '?').join(',')})`); args.push(...projectIds); }
  } else if (projectId != null) { where.push('tasks.project_id = ?'); args.push(projectId); }
  if (status) { where.push('tasks.status = ?'); args.push(status); }
  if (!includeCanceled) { where.push("tasks.status != 'canceled'"); }
  const order = deletedOnly ? 'tasks.deleted_at DESC, tasks.id DESC' : 'tasks.id';
  const sql = `SELECT tasks.*, (SELECT COUNT(*) FROM comments WHERE comments.task_id = tasks.id) AS comment_count, (SELECT COUNT(*) FROM documents WHERE documents.task_id = tasks.id) AS document_count FROM tasks${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY ${order}`;
  return db.prepare(sql).all(...args);
}

export function getTask(db, id) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!task) throw new DbError('NOT_FOUND', `task ${id} not found`);
  return task;
}

export function assertNoMemoryAnalysisRunning(db, taskIds, action = '修改任务') {
  const ids = Array.isArray(taskIds) ? [...new Set(taskIds.filter(Number.isInteger))] : [];
  if (!ids.length) return;
  const row = db.prepare(`SELECT task_id, id FROM memory_analyses
    WHERE status = 'running' AND task_id IN (${ids.map(() => '?').join(',')})
    ORDER BY id LIMIT 1`).get(...ids);
  if (row) {
    throw new DbError(
      'MEMORY_ANALYSIS_IN_PROGRESS',
      `任务 #${row.task_id} 正在整理记忆，完成或取消前不能${action}`,
      { analysis_id: row.id, task_id: row.task_id },
    );
  }
}

// 归档与回收站是两条独立生命周期；归档任务保留完整历史，但业务写入口一律只读。
export function assertTaskWritable(task, action = '修改') {
  if (task.deleted_at) {
    throw new DbError('TASK_DELETED', `任务 #${task.id} 已在回收站，请先恢复`, { current: task });
  }
  if (task.archived_at) {
    throw new DbError('TASK_ARCHIVED', `任务 #${task.id} 已归档，归档任务只读；如需${action}请先恢复`, { current: task });
  }
  return task;
}

export function getTaskWithComments(db, id) {
  const task = db.prepare(
    'SELECT tasks.*, projects.name AS project_name, projects.paths AS project_paths, projects.main_dir AS project_main_dir FROM tasks JOIN projects ON projects.id = tasks.project_id WHERE tasks.id = ?'
  ).get(id);
  if (!task) throw new DbError('NOT_FOUND', `task ${id} not found`);
  const paths = JSON.parse(task.project_paths || '[]');
  const comments = db.prepare('SELECT * FROM comments WHERE task_id = ? ORDER BY id').all(id)
    .map((c) => ({ ...c, images: JSON.parse(c.images || '[]') }));
  return { ...task, project_paths: paths, project_path: paths[0] ?? null, comments, documents: listDocuments(db, { taskId: id, includeDeleted: true }) };
}

export function createTask(db, { projectId, title, description = '', status = 'todo', priority = 'normal' }) {
  if (!title || !title.trim()) throw new DbError('VALIDATION', 'task title is required');
  // 新建只能落在 backlog/todo，其余状态必须走状态机流转（尤其 done 必须验收）
  if (!['backlog', 'todo'].includes(status)) {
    throw new DbError('VALIDATION', `invalid initial status: ${status} (backlog|todo)`);
  }
  if (!PRIORITIES.includes(priority)) throw new DbError('VALIDATION', `invalid priority: ${priority}`);
  db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
    || (() => { throw new DbError('NOT_FOUND', `project ${projectId} not found`); })();
  const ts = now();
  const r = db.prepare(
    'INSERT INTO tasks (project_id, title, description, status, priority, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
  ).run(projectId, title.trim(), description, status, priority, ts, ts);
  return getTask(db, r.lastInsertRowid);
}

// 任务标签校验：必须是数组；元素 trim、去空、去重（大小写敏感）；单个 ≤20 字符，总数 ≤8 个。
// 返回 JSON 字符串（updateTask 的 fields 直写落库）。
export function normalizeTags(v) {
  if (!Array.isArray(v)) throw new DbError('VALIDATION', 'tags 必须是数组');
  const tags = [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
  if (tags.length > 8) throw new DbError('VALIDATION', '标签最多 8 个');
  for (const t of tags) {
    if (t.length > 20) throw new DbError('VALIDATION', `标签「${t}」超长（单个最多 20 字符）`);
  }
  return JSON.stringify(tags);
}

// 通用更新：必须携带当前 version，冲突抛 VERSION_CONFLICT。
// 状态跳转校验状态机；进入 done 必须 by === 'user'（人工验收）。
export function updateTask(db, id, patch, { by = 'agent' } = {}) {
  const task = getTask(db, id);
  assertNoMemoryAnalysisRunning(db, [id], '修改任务');
  assertTaskWritable(task);
  if (patch.version == null) throw new DbError('VALIDATION', 'version is required (optimistic concurrency)');
  if (patch.version !== task.version) {
    throw new DbError('VERSION_CONFLICT', `task ${id} version conflict: expected ${task.version}, got ${patch.version}`, { current: task });
  }
  if (patch.status != null && patch.status !== task.status) {
    if (!STATUSES.includes(patch.status)) throw new DbError('VALIDATION', `invalid status: ${patch.status}`);
    const allowed = TRANSITIONS[task.status] || [];
    if (!allowed.includes(patch.status)) {
      throw new DbError('INVALID_TRANSITION', `cannot move task ${id} from ${task.status} to ${patch.status}`, { current: task });
    }
    if (patch.status === 'done' && by !== 'user') {
      throw new DbError('DONE_REQUIRES_USER', 'only the user can accept a task into done', { current: task });
    }
  }
  const fields = {};
  for (const k of ['title', 'description', 'status', 'priority', 'thread_id']) {
    if (patch[k] != null) fields[k] = patch[k];
  }
  if (patch.tags != null) fields.tags = normalizeTags(patch.tags);
  if (fields.priority && !PRIORITIES.includes(fields.priority)) {
    throw new DbError('VALIDATION', `invalid priority: ${fields.priority}`);
  }
  // 取消融合草案 = 放弃合并（隐式信号）：merged_from 非空的任务被取消时，清 merged_from 并互链评论，
  // 源任务保持原状。用 SAVEPOINT 保证这组写入同生共死（SAVEPOINT 可嵌套，confirmMerge 的事务里调 updateTask 也安全）。
  const abandonMerge = fields.status === 'canceled' && task.status !== 'canceled' ? parseMergedFrom(task) : null;
  if (abandonMerge) db.exec('SAVEPOINT merge_abandon');
  try {
    const sets = ['version = version + 1', 'updated_at = ?'];
    const args = [now()];
    for (const [k, v] of Object.entries(fields)) {
      sets.push(`${k} = ?`);
      args.push(v);
    }
    args.push(id, task.version);
    const r = db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND version = ?`).run(...args);
    if (r.changes === 0) throw new DbError('VERSION_CONFLICT', `task ${id} version conflict`, { current: getTask(db, id) });
    if (abandonMerge) {
      db.prepare('UPDATE tasks SET merged_from = NULL WHERE id = ?').run(id);
      addComment(db, id, { author: 'system', body: '合并已放弃：本草案取消，源任务不受影响' });
      for (const { id: srcId } of abandonMerge) {
        try { addComment(db, srcId, { author: 'system', body: `融合草案 #${id} 已放弃，本任务保持原状` }); } catch { /* 源任务可能已被删除 */ }
      }
      db.exec('RELEASE merge_abandon');
    }
  } catch (err) {
    if (abandonMerge) { try { db.exec('ROLLBACK TO merge_abandon'); db.exec('RELEASE merge_abandon'); } catch { /* 回滚失败则原样抛错 */ } }
    throw err;
  }
  return getTask(db, id);
}

// 原子认领：单条条件 UPDATE，todo -> in_progress。不需要预先读 version。
export function claimTask(db, id, { threadId = null } = {}) {
  assertNoMemoryAnalysisRunning(db, [id], '认领任务');
  const ts = now();
  const r = db.prepare(
    "UPDATE tasks SET status = 'in_progress', version = version + 1, updated_at = ?, thread_id = COALESCE(?, thread_id) WHERE id = ? AND status = 'todo' AND deleted_at IS NULL AND archived_at IS NULL"
  ).run(ts, threadId, id);
  if (r.changes > 0) return getTask(db, id);
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!task) throw new DbError('NOT_FOUND', `task ${id} not found`);
  assertTaskWritable(task);
  throw new DbError('CLAIM_CONFLICT', `task ${id} is not in todo (current: ${task.status})`, { current: task });
}

// 记录任务的 Agent CLI 会话 id（runner 执行结束后写，用于打回重做时续跑原会话）
export function setTaskThread(db, id, threadId) {
  db.prepare('UPDATE tasks SET thread_id = ? WHERE id = ?').run(threadId, id);
}

// 记录最近一次执行结果：异常退出写 JSON {agent, code, error, at}，正常结束/新执行开始传 null 清除。
// 元数据，不 bump version（同 thread_id）。卡片据此渲染红色告警。
export function setTaskLastRun(db, id, lastRun) {
  db.prepare('UPDATE tasks SET last_run = ? WHERE id = ?').run(lastRun, id);
}

// 记录最近一次执行解析到的上下文用量（JSON；kimi 等 CLI 不输出用量时保持 NULL）。
// 元数据，不 bump version（同 last_run）。详情抽屉据此展示「上下文大小（来源：agent 会话输出）」。
export function setTaskUsage(db, id, usage) {
  db.prepare('UPDATE tasks SET usage = ? WHERE id = ?').run(usage, id);
}

// 记录最近一次执行选用的 agent + 模型/思考/权限（JSON {agent, model?, effort?, permission?, at}）。
// 元数据，不 bump version（同 usage）。执行弹框据此回填上一次的选择，卡片据此展示摘要。
export function setTaskExecOpts(db, id, execOpts) {
  db.prepare('UPDATE tasks SET exec_opts = ? WHERE id = ?').run(execOpts, id);
}

function normalizeTaskIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(Number.isInteger)) {
    throw new DbError('VALIDATION', 'ids 必须是非空整数数组');
  }
  return [...new Set(ids)];
}

// 回收站只改变数据生命周期，不改变任务状态；进行中任务须先停止执行
export function trashTasks(db, ids) {
  const uniq = normalizeTaskIds(ids);
  const get = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const trash = db.prepare('UPDATE tasks SET deleted_at = ?, version = version + 1, updated_at = ? WHERE id = ?');
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    assertNoMemoryAnalysisRunning(db, uniq, '移入回收站');
    for (const id of uniq) {
      const t = get.get(id);
      if (!t) throw new DbError('NOT_FOUND', `task ${id} not found`);
      if (t.deleted_at) throw new DbError('TASK_DELETED', `任务 #${id} 已在回收站`, { current: t });
      if (t.status === 'in_progress') throw new DbError('INVALID_TRANSITION', `任务 #${id} 正在执行，请先停止再移入回收站`, { current: t });
      trash.run(ts, ts, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { trashed: uniq.length };
}

export function restoreTasks(db, ids) {
  const uniq = normalizeTaskIds(ids);
  const get = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const restore = db.prepare('UPDATE tasks SET deleted_at = NULL, version = version + 1, updated_at = ? WHERE id = ?');
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    assertNoMemoryAnalysisRunning(db, uniq, '恢复任务');
    for (const id of uniq) {
      const t = get.get(id);
      if (!t) throw new DbError('NOT_FOUND', `task ${id} not found`);
      if (!t.deleted_at) throw new DbError('INVALID_TRANSITION', `任务 #${id} 不在回收站`, { current: t });
      restore.run(ts, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { restored: uniq.length };
}

// 归档只接受已完成任务；与回收站互斥，批量操作任一失败则整体回滚。
export function archiveTasks(db, ids) {
  const uniq = normalizeTaskIds(ids);
  const get = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const archive = db.prepare('UPDATE tasks SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?');
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    assertNoMemoryAnalysisRunning(db, uniq, '归档任务');
    for (const id of uniq) {
      const t = get.get(id);
      if (!t) throw new DbError('NOT_FOUND', `task ${id} not found`);
      if (t.deleted_at) throw new DbError('TASK_DELETED', `任务 #${id} 已在回收站，不能归档`, { current: t });
      if (t.archived_at) throw new DbError('INVALID_TRANSITION', `任务 #${id} 已归档`, { current: t });
      if (t.status !== 'done') {
        throw new DbError('INVALID_TRANSITION', `只有已完成任务才能归档；任务 #${id} 当前是「${t.status}」`, { current: t });
      }
      archive.run(ts, ts, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { archived: uniq.length };
}

export function unarchiveTasks(db, ids) {
  const uniq = normalizeTaskIds(ids);
  const get = db.prepare('SELECT * FROM tasks WHERE id = ?');
  const unarchive = db.prepare('UPDATE tasks SET archived_at = NULL, version = version + 1, updated_at = ? WHERE id = ?');
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    assertNoMemoryAnalysisRunning(db, uniq, '取消归档');
    for (const id of uniq) {
      const t = get.get(id);
      if (!t) throw new DbError('NOT_FOUND', `task ${id} not found`);
      if (t.deleted_at) throw new DbError('TASK_DELETED', `任务 #${id} 已在回收站，不能恢复归档`, { current: t });
      if (!t.archived_at) throw new DbError('INVALID_TRANSITION', `任务 #${id} 未归档`, { current: t });
      unarchive.run(ts, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { unarchived: uniq.length };
}

// 彻底删除仅限回收站；评论、交付索引与未查看标记随外键级联，项目记忆保留
export function deleteTasks(db, ids) {
  const uniq = normalizeTaskIds(ids);
  const get = db.prepare('SELECT id, deleted_at FROM tasks WHERE id = ?');
  const del = db.prepare('DELETE FROM tasks WHERE id = ?');
  db.exec('BEGIN IMMEDIATE');
  try {
    assertNoMemoryAnalysisRunning(db, uniq, '彻底删除');
    for (const id of uniq) {
      const t = get.get(id);
      if (!t) throw new DbError('NOT_FOUND', `task ${id} not found`);
      if (!t.deleted_at) throw new DbError('INVALID_TRANSITION', `任务 #${id} 不在回收站，不能彻底删除`);
      del.run(id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { deleted: uniq.length };
}

// ---------- 任务合并融合（两段式：草案 → 确认/放弃） ----------

// 合并数量限制与可参与状态：除已取消（终态）与进行中（有活跃执行进程）外都可以
export const MERGE_MIN = 2;
export const MERGE_MAX = 5;
export const MERGEABLE_STATUSES = ['backlog', 'todo', 'blocked', 'in_review', 'done'];

function parseMergedFrom(task) {
  try { return task.merged_from ? JSON.parse(task.merged_from) : null; } catch { return null; }
}

// 第一步（出草案）：校验源任务（2~5 个、状态可合并；允许跨项目，草案落第一个源任务的项目），创建 backlog 状态的融合草案任务。
// 草案的 merged_from 记录各源任务当时的 version（确认时据此检测草案过期）；优先级取最高、标签取并集（≤8）。
// 源任务在确认前保持原状，各写一条互链评论。
export function mergeTasks(db, ids) {
  if (!Array.isArray(ids) || !ids.every(Number.isInteger)) {
    throw new DbError('VALIDATION', 'ids 必须是整数数组');
  }
  const uniq = [...new Set(ids)];
  if (uniq.length < MERGE_MIN || uniq.length > MERGE_MAX) {
    throw new DbError('VALIDATION', `合并任务数为 ${MERGE_MIN}~${MERGE_MAX} 个（收到 ${uniq.length} 个）`);
  }
  db.exec('BEGIN');
  try {
    assertNoMemoryAnalysisRunning(db, uniq, '合并任务');
    const sources = uniq.map((id) => getTask(db, id));
    const pid = sources[0].project_id; // 草案落第一个源任务的项目（允许跨项目合并）
    for (const t of sources) {
      assertTaskWritable(t);
      if (!MERGEABLE_STATUSES.includes(t.status)) {
        throw new DbError('INVALID_TRANSITION', `任务 #${t.id} 是「${t.status}」，已取消/进行中的任务不能参与合并`, { current: t });
      }
    }
    const priority = PRIORITIES[Math.max(...sources.map((t) => PRIORITIES.indexOf(t.priority)))];
    const tags = [...new Set(sources.flatMap((t) => { try { return JSON.parse(t.tags || '[]'); } catch { return []; } }))].slice(0, 8);
    const title = `融合：${sources.map((t) => `#${t.id}`).join('、')} 的需求`;
    const description = [
      '（融合草案：等待融合执行把来源任务融合重写本描述；确认合并后来源任务才会取消）',
      '',
      '## 来源任务',
      ...sources.map((t) => `- #${t.id} ${t.title}（${t.status}）`),
    ].join('\n');
    const mergedFrom = JSON.stringify(sources.map((t) => ({ id: t.id, version: t.version })));
    const ts = now();
    const r = db.prepare(
      "INSERT INTO tasks (project_id, title, description, status, priority, version, tags, merged_from, created_at, updated_at) VALUES (?, ?, ?, 'backlog', ?, 1, ?, ?, ?, ?)"
    ).run(pid, title, description, priority, JSON.stringify(tags), mergedFrom, ts, ts);
    const draftId = Number(r.lastInsertRowid);
    for (const t of sources) {
      addComment(db, t.id, { author: 'system', body: `已创建融合草案 #${draftId}（与本任务一同合并融合）；你确认草案后本任务才会取消，此前保持原状` });
    }
    addComment(db, draftId, {
      author: 'system',
      body: `由 ${sources.map((t) => `#${t.id}`).join(' ')} 合并而来。确认合并后源任务将全部取消；放弃则删除本草稿，源任务不受影响。`,
    });
    db.exec('COMMIT');
    return getTask(db, draftId);
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// 第二步（确认生效）：校验各源任务 version 未变（变了 = 草案过期，409 提示重新融合），
// 同事务把源任务全部置已取消并互链评论，草案的 merged_from 清回 NULL（溯源留在评论与描述里）。
export function confirmMerge(db, draftId) {
  const draft = getTask(db, draftId);
  assertTaskWritable(draft);
  const mf = parseMergedFrom(draft);
  if (!mf) throw new DbError('VALIDATION', `任务 #${draftId} 不是待确认的融合草案`);
  db.exec('BEGIN');
  try {
    assertNoMemoryAnalysisRunning(db, [draftId, ...mf.map((s) => s.id)], '确认合并');
    for (const { id, version } of mf) {
      const t = getTask(db, id);
      assertTaskWritable(t);
      if (t.version !== version) {
        throw new DbError('VERSION_CONFLICT', `任务 #${id} 在草案生成后又有改动，草案已过期，请重新融合`, { current: t });
      }
      if (!MERGEABLE_STATUSES.includes(t.status)) {
        throw new DbError('INVALID_TRANSITION', `任务 #${id} 当前是「${t.status}」，不能取消并入合并`, { current: t });
      }
    }
    for (const { id } of mf) {
      const t = getTask(db, id);
      updateTask(db, id, { version: t.version, status: 'canceled' });
      addComment(db, id, { author: 'system', body: `已合并进 #${draftId}（融合草案确认生效）` });
    }
    db.prepare('UPDATE tasks SET merged_from = NULL WHERE id = ?').run(draftId);
    addComment(db, draftId, { author: 'system', body: `合并已生效：源任务 ${mf.map((s) => `#${s.id}`).join(' ')} 已取消` });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getTask(db, draftId);
}

// 第二步（放弃，显式快捷操作）：草案置已取消。清 merged_from、互链评论、源任务保持原状
// 由 updateTask 的「取消草案 = 放弃合并」钩子完成；任意入口取消草案（抽屉/拖拽/CLI）都会触发。
export function cancelMerge(db, draftId) {
  const draft = getTask(db, draftId);
  if (!parseMergedFrom(draft)) throw new DbError('VALIDATION', `任务 #${draftId} 不是待确认的融合草案`);
  if (draft.status === 'canceled') {
    throw new DbError('INVALID_TRANSITION', `任务 #${draftId} 已是已取消状态`, { current: draft });
  }
  updateTask(db, draftId, { version: draft.version, status: 'canceled' });
  return getTask(db, draftId);
}

// ---------- 任务交付产物（项目主目录内的 Markdown / HTML → 看板快照 + 版本索引） ----------

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

export function documentsDir(dbPath) {
  return join(dirname(dbPath), 'documents');
}

function documentVersions(db, documentId) {
  return db.prepare('SELECT version, size, created_at FROM document_versions WHERE document_id = ? ORDER BY version DESC').all(documentId);
}

function withDocumentVersions(db, row) {
  if (!row) return row;
  const kind = row.kind === 'html' ? 'html' : 'markdown';
  return {
    ...row,
    kind,
    preview_url: kind === 'html' ? `/html-preview.html?id=${row.id}` : null,
    versions: documentVersions(db, row.id),
  };
}

export function listDocuments(db, { taskId, projectIds, includeDeleted = false, includeArchived = false } = {}) {
  const where = [];
  const args = [];
  if (!includeDeleted) where.push('tasks.deleted_at IS NULL');
  // 全局文档库默认隐藏归档任务；任务详情传 taskId 时仍展示该任务的历史交付
  if (!includeArchived && taskId == null) where.push('tasks.archived_at IS NULL');
  if (taskId != null) { where.push('d.task_id = ?'); args.push(taskId); }
  if (projectIds?.length) {
    where.push(`tasks.project_id IN (${projectIds.map(() => '?').join(',')})`);
    args.push(...projectIds);
  }
  const rows = db.prepare(`SELECT d.*, tasks.project_id, projects.name AS project_name, tasks.title AS task_title
    FROM documents d JOIN tasks ON tasks.id = d.task_id JOIN projects ON projects.id = tasks.project_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY d.updated_at DESC, d.id DESC`).all(...args);
  return rows.map((row) => withDocumentVersions(db, row));
}

export function getDocument(db, id) {
  const row = db.prepare(`SELECT d.*, tasks.project_id, projects.name AS project_name, tasks.title AS task_title
    FROM documents d JOIN tasks ON tasks.id = d.task_id JOIN projects ON projects.id = tasks.project_id WHERE d.id = ?`).get(id);
  if (!row) throw new DbError('NOT_FOUND', `document ${id} not found`);
  return withDocumentVersions(db, row);
}

export function getDocumentContent(db, documentsRoot, id, version) {
  const doc = getDocument(db, id);
  const selected = version ?? doc.latest_version;
  if (!Number.isInteger(selected) || selected < 1 || selected > doc.latest_version) {
    throw new DbError('NOT_FOUND', `document ${id} version ${selected} not found`);
  }
  const row = db.prepare('SELECT version, size, file_path, created_at FROM document_versions WHERE document_id = ? AND version = ?').get(id, selected);
  if (!row) throw new DbError('NOT_FOUND', `document ${id} version ${selected} not found`);
  const filePath = resolve(documentsRoot, row.file_path);
  if (relative(documentsRoot, filePath).startsWith('..') || isAbsolute(relative(documentsRoot, filePath))) {
    throw new DbError('NOT_FOUND', `document ${id} version ${selected} not found`);
  }
  let content;
  try { content = readFileSync(filePath, 'utf8'); }
  catch { throw new DbError('NOT_FOUND', `document ${id} version ${selected} snapshot not found`); }
  return { ...doc, selected_version: { version: row.version, size: row.size, created_at: row.created_at }, content };
}

function readDocumentSource(db, taskId, sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) throw new DbError('VALIDATION', 'path is required');
  const ext = extname(sourcePath).toLowerCase();
  if (!['.md', '.markdown', '.html', '.htm'].includes(ext)) {
    throw new DbError('VALIDATION', '只支持登记 .md / .markdown / .html / .htm 文件');
  }
  const kind = ['.html', '.htm'].includes(ext) ? 'html' : 'markdown';
  const task = db.prepare('SELECT tasks.*, projects.name AS project_name, projects.main_dir FROM tasks JOIN projects ON projects.id = tasks.project_id WHERE tasks.id = ?').get(taskId);
  if (!task) throw new DbError('NOT_FOUND', `task ${taskId} not found`);
  assertTaskWritable(task, '登记交付文档');
  const mainDir = realpathSync(resolveMainDir(task));
  let filePath;
  try { filePath = realpathSync(resolve(mainDir, sourcePath.trim())); }
  catch { throw new DbError('NOT_FOUND', `文件不存在：${sourcePath}`); }
  const rel = relative(mainDir, filePath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new DbError('VALIDATION', '只能登记项目主目录内的 Markdown / HTML 文件');
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new DbError('VALIDATION', '路径必须是文件');
  if (stat.size === 0 || stat.size > MAX_DOCUMENT_BYTES) {
    throw new DbError('VALIDATION', `文件大小须为 1 字节～${MAX_DOCUMENT_BYTES / 1024 / 1024}MB`);
  }
  const content = readFileSync(filePath, 'utf8');
  if (content.includes('\0')) throw new DbError('VALIDATION', '文件必须是 UTF-8 文本');
  return { filePath, content, size: stat.size, kind, snapshotExt: kind === 'html' ? 'html' : 'md' };
}

// 同一任务的同一源文件重复登记 = 新版本。快照落盘与索引/文档评论在同一事务收尾，
// 失败时回滚索引并删除本次新快照；源文件永不修改。
export function registerDocument(db, taskId, { sourcePath, title } = {}, documentsRoot) {
  if (!documentsRoot) throw new DbError('VALIDATION', 'documentsRoot is required');
  const source = readDocumentSource(db, taskId, sourcePath);
  const cleanTitle = String(title || basename(source.filePath, extname(source.filePath))).trim();
  if (!cleanTitle) throw new DbError('VALIDATION', '文档标题不能为空');
  if (cleanTitle.length > 200) throw new DbError('VALIDATION', '文档标题最多 200 字符');
  let snapshotPath = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    assertNoMemoryAnalysisRunning(db, [taskId], '登记交付文档');
    const ts = now();
    let doc = db.prepare('SELECT * FROM documents WHERE task_id = ? AND source_path = ?').get(taskId, source.filePath);
    if (doc) {
      const nextTitle = String(title || doc.title).trim();
      db.prepare('UPDATE documents SET title = ?, latest_version = latest_version + 1, updated_at = ? WHERE id = ?').run(nextTitle, ts, doc.id);
      doc = { ...doc, title: nextTitle, latest_version: doc.latest_version + 1 };
    } else {
      const r = db.prepare('INSERT INTO documents (task_id, title, source_path, kind, latest_version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
        .run(taskId, cleanTitle, source.filePath, source.kind, ts, ts);
      doc = { id: Number(r.lastInsertRowid), title: cleanTitle, latest_version: 1 };
    }
    const rel = `${taskId}/${doc.id}/v${doc.latest_version}.${source.snapshotExt}`;
    snapshotPath = join(documentsRoot, rel);
    mkdirSync(dirname(snapshotPath), { recursive: true });
    writeFileSync(snapshotPath, source.content, { encoding: 'utf8', flag: 'wx' });
    db.prepare('INSERT INTO document_versions (document_id, version, file_path, size, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(doc.id, doc.latest_version, rel, source.size, ts);
    const comment = addComment(db, taskId, {
      author: 'agent',
      body: source.kind === 'html'
        ? `HTML 页面《${doc.title}》v${doc.latest_version} 已登记：[打开 HTML 页面](/html-preview.html?id=${doc.id}&v=${doc.latest_version})，或点击下方卡片。`
        : `交付文档《${doc.title}》v${doc.latest_version} 已登记，点击下方卡片阅读。`,
      documentId: doc.id,
    });
    db.exec('COMMIT');
    return { ...getDocument(db, doc.id), comment_id: comment.id };
  } catch (err) {
    db.exec('ROLLBACK');
    if (snapshotPath) { try { unlinkSync(snapshotPath); } catch { /* 快照可能尚未创建 */ } }
    throw err;
  }
}

// ---------- comments ----------

// show --compact：给续跑的 agent 省 token——[runner] 进程记录不进入上下文；「最新一轮」（最后一次
// 用户评论到末尾，与前端同逻辑）之前的早期评论折叠为前 keepTail 字符（需要全文时去掉 --compact 重读）
export function compactComments(comments, { keepTail = 200 } = {}) {
  const filtered = comments.filter((c) => !c.body.startsWith('[runner]'));
  const lastUserIdx = filtered.reduce((acc, c, i) => (c.author === 'user' ? i : acc), -1);
  const roundStart = lastUserIdx >= 0 ? lastUserIdx : Math.max(0, filtered.length - 1);
  return filtered.map((c, i) => {
    if (i >= roundStart || c.body.length <= keepTail) return c;
    return { ...c, body: `${c.body.slice(0, keepTail)}…（早期评论已折叠，全文：show 不带 --compact）` };
  });
}

// 评论附件：存 <db 同目录>/attachments/<taskId>/<文件>，comments.images 存附件条目 JSON
// （{path, name, size, mime}；历史数据为纯路径字符串，读取侧两种都要兼容）。
// agent 与看板同机运行，taskctl show 打印绝对路径，agent 可直接读图/读文本类文件。
export function attachmentsDir(dbPath) {
  return join(dirname(dbPath), 'attachments');
}

const IMAGE_MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const FILE_MIME_EXT = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/zip': 'zip',
};
// 白名单不放行 html/svg 等可内联执行的类型；api.mjs 的附件路由据此反推 ext→mime
export const ATTACHMENT_MIME_EXT = { ...IMAGE_MIME_EXT, ...FILE_MIME_EXT };
const MAX_ATTACHMENTS = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

// files: [{ name?, data }] —— data 为 dataURL。返回附件条目数组 {path, name, size, mime}。
export function saveAttachments(dir, taskId, files) {
  if (!Array.isArray(files) || files.length === 0) return [];
  if (files.length > MAX_ATTACHMENTS) throw new DbError('VALIDATION', `最多 ${MAX_ATTACHMENTS} 个附件`);
  mkdirSync(join(dir, String(taskId)), { recursive: true });
  return files.map((f, i) => {
    const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,(.+)$/is.exec(f?.data || '');
    const mime = m?.[1]?.toLowerCase();
    if (!mime || !ATTACHMENT_MIME_EXT[mime]) {
      throw new DbError('VALIDATION', `第 ${i + 1} 个附件格式不支持（图片 png/jpg/gif/webp；文件 pdf/doc/docx/xls/xlsx/ppt/pptx/md/txt/csv/zip）`);
    }
    const buf = Buffer.from(m[2], 'base64');
    const isImage = mime.startsWith('image/');
    const limit = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (buf.length === 0 || buf.length > limit) {
      throw new DbError('VALIDATION', `第 ${i + 1} 个附件大小超限（${isImage ? '图片' : '文件'}最大 ${limit / 1024 / 1024}MB）`);
    }
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ATTACHMENT_MIME_EXT[mime]}`;
    writeFileSync(join(dir, String(taskId), name), buf);
    // 原始文件名仅用于展示/下载回显，落盘仍用随机名；剥路径防注入，限长
    const origName = String(f.name || '').split(/[\\/]/).pop().trim().slice(0, 120) || name;
    return { path: `${taskId}/${name}`, name: origName, size: buf.length, mime };
  });
}

// images 为 saveAttachments 返回的相对路径数组；有图时 body 可为空
// author 三种：user / agent / system。system 是服务端内部通知（自动回收、状态回退、合并互链等），
// 外部入口（API/CLI）不允许伪造，只收 user/agent；「最新一轮」/答复模式/验收意见提取都以
// author==='user' 为界，system 评论不会顶歪这些边界（这正是引入 system 的原因）
export function addComment(db, taskId, { author = 'user', body, images = [], documentId = null }) {
  if ((!body || !body.trim()) && images.length === 0) throw new DbError('VALIDATION', 'comment body is required');
  if (!['user', 'agent', 'system'].includes(author)) throw new DbError('VALIDATION', `invalid author: ${author}`);
  const task = getTask(db, taskId);
  assertNoMemoryAnalysisRunning(db, [taskId], '写评论');
  assertTaskWritable(task, '评论');
  const ts = now();
  const r = db.prepare('INSERT INTO comments (task_id, author, body, images, document_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(taskId, author, (body || '').trim(), JSON.stringify(images), documentId, ts);
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(ts, taskId);
  const row = db.prepare('SELECT * FROM comments WHERE id = ?').get(r.lastInsertRowid);
  return { ...row, images: JSON.parse(row.images || '[]') };
}

export { TRANSITIONS };
