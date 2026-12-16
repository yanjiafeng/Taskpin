// 数据层测试：schema、状态机、乐观锁、原子认领。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openDb, ensureDefaultProject, listProjects, createProject, updateProject, resolveMainDir,
  listTasks, getTask, getTaskWithComments, createTask, claimTask, updateTask, addComment, trashTasks, restoreTasks, deleteTasks, setTaskLastRun, setTaskUsage, setTaskExecOpts,
  normalizeTags, recentMemories, searchMemories, archiveProjectMemories, rebuildProjectMemoryFiles,
  mergeTasks, confirmMerge, cancelMerge, compactComments, DbError, saveAttachments,
  archiveTasks, unarchiveTasks, assertTaskWritable,
  registerDocument, listDocuments, getDocumentContent,
} from '../server/db.mjs';
import { parseUsage } from '../server/runner.mjs';

function freshDb() {
  return openDb(':memory:');
}

test('ensureDefaultProject 幂等', () => {
  const db = freshDb();
  const p1 = ensureDefaultProject(db);
  const p2 = ensureDefaultProject(db);
  assert.equal(p1.id, p2.id);
  assert.equal(listProjects(db).length, 1);
});

test('createTask 校验标题、状态、优先级', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  assert.throws(() => createTask(db, { projectId: p.id, title: '' }), (e) => e instanceof DbError && e.code === 'VALIDATION');
  assert.throws(() => createTask(db, { projectId: p.id, title: 'x', status: 'nope' }), (e) => e.code === 'VALIDATION');
  assert.throws(() => createTask(db, { projectId: p.id, title: 'x', priority: 'urgent' }), (e) => e.code === 'VALIDATION');
  assert.throws(() => createTask(db, { projectId: 999, title: 'x' }), (e) => e.code === 'NOT_FOUND');
  const t = createTask(db, { projectId: p.id, title: 'ok' });
  assert.equal(t.status, 'todo');
  assert.equal(t.version, 1);
});

test('claim 原子认领，二次认领冲突', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  const claimed = claimTask(db, t.id, { threadId: 'thread-1' });
  assert.equal(claimed.status, 'in_progress');
  assert.equal(claimed.version, 2);
  assert.equal(claimed.thread_id, 'thread-1');
  assert.throws(() => claimTask(db, t.id), (e) => e.code === 'CLAIM_CONFLICT' && e.current.status === 'in_progress');
  assert.throws(() => claimTask(db, 999), (e) => e.code === 'NOT_FOUND');
});

test('updateTask 乐观锁：版本不符即冲突', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  assert.throws(() => updateTask(db, t.id, { version: 99, title: 'new' }),
    (e) => e.code === 'VERSION_CONFLICT' && e.current.version === 1);
  assert.throws(() => updateTask(db, t.id, { title: 'new' }), (e) => e.code === 'VALIDATION');
  const updated = updateTask(db, t.id, { version: 1, title: 'new' });
  assert.equal(updated.title, 'new');
  assert.equal(updated.version, 2);
});

test('状态机：非法跳转被拒绝', () => {
  const db = freshDb();
  // done 会写项目记忆，主目录隔离到临时目录
  const dir = mkdtempSync(join(tmpdir(), 'tb-mem-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const t1 = createTask(db, { projectId: p.id, title: 'a', status: 'backlog' });
    assert.throws(() => updateTask(db, t1.id, { version: 1, status: 'done' }), (e) => e.code === 'INVALID_TRANSITION');
    assert.throws(() => updateTask(db, t1.id, { version: 1, status: 'in_progress' }), (e) => e.code === 'INVALID_TRANSITION');
    const t2 = updateTask(db, t1.id, { version: 1, status: 'todo' });
    assert.equal(t2.status, 'todo');
    // done 可回退到待办/待规划，其余跳转仍非法
    let cur = claimTask(db, t2.id);
    cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'done' }, { by: 'user' });
    assert.throws(() => updateTask(db, cur.id, { version: cur.version, status: 'in_progress' }), (e) => e.code === 'INVALID_TRANSITION');
    cur = updateTask(db, cur.id, { version: cur.version, status: 'todo' });
    assert.equal(cur.status, 'todo');
    // 再次走到 done，验证 done → backlog
    cur = claimTask(db, cur.id);
    cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'done' }, { by: 'user' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'backlog' });
    assert.equal(cur.status, 'backlog');
    // 第三次走到 done，验证 done → canceled（已完成也可取消）
    cur = updateTask(db, cur.id, { version: cur.version, status: 'todo' });
    cur = claimTask(db, cur.id);
    cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'done' }, { by: 'user' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'canceled' });
    assert.equal(cur.status, 'canceled');
    // canceled 仍为终态
    assert.throws(() => updateTask(db, cur.id, { version: cur.version, status: 'todo' }), (e) => e.code === 'INVALID_TRANSITION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态机：待验收可回退到待办/待规划', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'r', status: 'todo' });
  let cur = claimTask(db, t.id);
  cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
  cur = updateTask(db, cur.id, { version: cur.version, status: 'todo' });
  assert.equal(cur.status, 'todo');
  cur = claimTask(db, cur.id);
  cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
  cur = updateTask(db, cur.id, { version: cur.version, status: 'backlog' });
  assert.equal(cur.status, 'backlog');
});

test('回收站：各非执行中状态可移入、恢复原状态、彻底删除且保留项目记忆', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-trash-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const backlog = createTask(db, { projectId: p.id, title: '待规划', status: 'backlog' });
    const todo = createTask(db, { projectId: p.id, title: '待办' });
    let blocked = claimTask(db, createTask(db, { projectId: p.id, title: '阻塞' }).id);
    blocked = updateTask(db, blocked.id, { version: blocked.version, status: 'blocked' });
    let review = claimTask(db, createTask(db, { projectId: p.id, title: '待验收' }).id);
    review = updateTask(db, review.id, { version: review.version, status: 'in_review' });
    let done = claimTask(db, createTask(db, { projectId: p.id, title: '已完成' }).id);
    done = updateTask(db, done.id, { version: done.version, status: 'in_review' });
    done = updateTask(db, done.id, { version: done.version, status: 'done' }, { by: 'user' });
    const canceled = createTask(db, { projectId: p.id, title: '已取消' });
    updateTask(db, canceled.id, { version: canceled.version, status: 'canceled' });
    const active = claimTask(db, createTask(db, { projectId: p.id, title: '进行中' }).id);
    const cleanable = [backlog, todo, blocked, review, done, canceled];

    assert.throws(() => trashTasks(db, [todo.id, active.id]), (e) => e.code === 'INVALID_TRANSITION');
    assert.equal(getTask(db, todo.id).deleted_at, null); // 批量任一失败，整体回滚
    assert.throws(() => deleteTasks(db, [todo.id]), (e) => e.code === 'INVALID_TRANSITION');

    assert.deepEqual(trashTasks(db, cleanable.map((t) => t.id)), { trashed: cleanable.length });
    assert.equal(listTasks(db).length, 1); // 只剩进行中
    assert.deepEqual(listTasks(db, { deletedOnly: true }).map((t) => t.id).sort((a, b) => a - b), cleanable.map((t) => t.id));
    for (const t of cleanable) assert.ok(getTask(db, t.id).deleted_at);
    assert.equal(getTask(db, done.id).status, 'done');
    assert.equal(getTask(db, blocked.id).status, 'blocked');
    assert.throws(() => updateTask(db, todo.id, { version: 2, title: '禁止修改' }), (e) => e.code === 'TASK_DELETED');
    assert.throws(() => addComment(db, todo.id, { body: '禁止评论' }), (e) => e.code === 'TASK_DELETED');
    assert.throws(() => claimTask(db, todo.id), (e) => e.code === 'TASK_DELETED');

    assert.deepEqual(restoreTasks(db, cleanable.map((t) => t.id)), { restored: cleanable.length });
    assert.equal(getTask(db, review.id).status, 'in_review');
    assert.equal(getTask(db, done.id).status, 'done');
    assert.equal(listTasks(db).length, 7);
    assert.equal(listTasks(db, { deletedOnly: true }).length, 0);

    db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p.id, done.id, '## 已审核项目记忆\n永久删除任务后仍保留', new Date().toISOString());
    trashTasks(db, [done.id]);
    assert.equal(recentMemories(db, p.id).length, 1);
    assert.deepEqual(deleteTasks(db, [done.id]), { deleted: 1 });
    assert.throws(() => getTask(db, done.id), (e) => e.code === 'NOT_FOUND');
    assert.equal(recentMemories(db, p.id).length, 1); // 永久删除任务不清除项目记忆
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧库自动迁移 tasks.archived_at，已有任务默认不归档', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-archive-mig-'));
  const dbPath = join(dir, 'old.sqlite');
  try {
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        paths TEXT NOT NULL DEFAULT '[]',
        main_dir TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'normal',
        version INTEGER NOT NULL DEFAULT 1,
        thread_id TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO projects (name, created_at) VALUES ('旧项目', '2026-01-01T00:00:00.000Z');
      INSERT INTO tasks (project_id, title, status, created_at, updated_at)
        VALUES (1, '旧任务', 'done', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    old.close();

    const db = openDb(dbPath);
    const cols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    assert.ok(cols.includes('archived_at'));
    assert.equal(getTask(db, 1).archived_at, null);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档：仅已完成可归档、批量原子回滚、默认隐藏且业务写入口只读', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-archive-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const complete = (title) => {
      const t = createTask(db, { projectId: p.id, title });
      let cur = claimTask(db, t.id);
      cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
      return updateTask(db, cur.id, { version: cur.version, status: 'done' }, { by: 'user' });
    };
    const done = complete('已验收任务');
    const todo = createTask(db, { projectId: p.id, title: '未完成任务' });

    assert.throws(() => archiveTasks(db, [done.id, todo.id]), (e) => e.code === 'INVALID_TRANSITION');
    assert.equal(getTask(db, done.id).archived_at, null); // 第一条已更新也必须整体回滚
    assert.equal(getTask(db, todo.id).archived_at, null);

    assert.deepEqual(archiveTasks(db, [done.id]), { archived: 1 });
    let archived = getTask(db, done.id);
    assert.ok(archived.archived_at);
    assert.equal(archived.status, 'done');
    assert.equal(listTasks(db, { projectId: p.id }).some((t) => t.id === done.id), false);
    assert.deepEqual(listTasks(db, { archivedOnly: true }).map((t) => t.id), [done.id]);

    assert.throws(() => assertTaskWritable(archived), (e) => e.code === 'TASK_ARCHIVED');
    assert.throws(() => updateTask(db, done.id, { version: archived.version, title: '禁止修改' }), (e) => e.code === 'TASK_ARCHIVED');
    assert.throws(() => claimTask(db, done.id), (e) => e.code === 'TASK_ARCHIVED');
    assert.throws(() => addComment(db, done.id, { body: '禁止评论' }), (e) => e.code === 'TASK_ARCHIVED');
    assert.throws(() => mergeTasks(db, [done.id, todo.id]), (e) => e.code === 'TASK_ARCHIVED');

    assert.deepEqual(unarchiveTasks(db, [done.id]), { unarchived: 1 });
    assert.equal(getTask(db, done.id).status, 'done');
    assert.equal(getTask(db, done.id).archived_at, null);
    assert.ok(listTasks(db, { projectId: p.id }).some((t) => t.id === done.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档与回收站独立：移入回收站、恢复后仍归档，再恢复归档仍为已完成', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-archive-trash-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const t = createTask(db, { projectId: p.id, title: '归档后回收' });
    let cur = claimTask(db, t.id);
    cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'done' }, { by: 'user' });
    archiveTasks(db, [cur.id]);

    assert.deepEqual(trashTasks(db, [cur.id]), { trashed: 1 });
    assert.ok(getTask(db, cur.id).archived_at);
    assert.ok(getTask(db, cur.id).deleted_at);
    assert.equal(listTasks(db, { archivedOnly: true }).length, 0);
    assert.deepEqual(listTasks(db, { deletedOnly: true }).map((x) => x.id), [cur.id]);
    assert.throws(() => unarchiveTasks(db, [cur.id]), (e) => e.code === 'TASK_DELETED');

    assert.deepEqual(restoreTasks(db, [cur.id]), { restored: 1 });
    assert.ok(getTask(db, cur.id).archived_at);
    assert.equal(getTask(db, cur.id).deleted_at, null);
    assert.equal(listTasks(db, { projectId: p.id }).length, 0);
    assert.deepEqual(listTasks(db, { archivedOnly: true }).map((x) => x.id), [cur.id]);

    unarchiveTasks(db, [cur.id]);
    assert.equal(getTask(db, cur.id).status, 'done');
    assert.equal(listTasks(db, { projectId: p.id }).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('归档任务文档：全局交付库隐藏，任务详情与指定 taskId 查询仍保留历史', () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-archive-doc-'));
  try {
    const db = freshDb();
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: root });
    writeFileSync(join(root, 'archive-report.md'), '# 历史交付\n');
    const t = createTask(db, { projectId: p.id, title: '有文档的任务' });
    let cur = claimTask(db, t.id);
    cur = updateTask(db, cur.id, { version: cur.version, status: 'in_review' });
    cur = updateTask(db, cur.id, { version: cur.version, status: 'done' }, { by: 'user' });
    const doc = registerDocument(db, cur.id, { sourcePath: 'archive-report.md', title: '归档报告' }, join(root, 'snapshots'));
    assert.equal(listDocuments(db, { projectIds: [p.id] }).length, 1);

    archiveTasks(db, [cur.id]);
    assert.equal(listDocuments(db, { projectIds: [p.id] }).length, 0);
    assert.equal(listDocuments(db, { taskId: cur.id }).length, 1);
    assert.equal(getTaskWithComments(db, cur.id).documents[0].id, doc.id);
    writeFileSync(join(root, 'archive-report.md'), '# 第二版\n');
    assert.throws(
      () => registerDocument(db, cur.id, { sourcePath: 'archive-report.md' }, join(root, 'snapshots')),
      (e) => e.code === 'TASK_ARCHIVED',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('进入 done 必须由用户验收，但验收本身不自动写项目记忆', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-mem-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const t = createTask(db, { projectId: p.id, title: 'task', description: '需求A' });
    addComment(db, t.id, { author: 'agent', body: '结果摘要B' });
    const claimed = claimTask(db, t.id);
    const review = updateTask(db, claimed.id, { version: claimed.version, status: 'in_review' });
    assert.throws(() => updateTask(db, review.id, { version: review.version, status: 'done' }),
      (e) => e.code === 'DONE_REQUIRES_USER');
    const done = updateTask(db, review.id, { version: review.version, status: 'done' }, { by: 'user' });
    assert.equal(done.status, 'done');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE project_id = ?').get(p.id).n, 0);
    assert.ok(!existsSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.md')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.taskpin 重建：迁移旧规则文件，并按数据库记忆重建主记忆文件', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-mig-'));
  try {
    // 旧布局：根目录放 TASKBOARD_MEMORY.md / TASKBOARD_RULES.md
    writeFileSync(join(dir, 'TASKBOARD_MEMORY.md'), '# 项目记忆 · default\n\n## #1 旧任务\n- 验收时间：2026-01-01 10:00\n');
    writeFileSync(join(dir, 'TASKBOARD_RULES.md'), '# 规则\n- 老规矩\n');
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const t = createTask(db, { projectId: p.id, title: '新任务' });
    db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p.id, t.id, '## 审核后的新记忆\n只保留用户确认过的内容', new Date().toISOString());
    rebuildProjectMemoryFiles(db, p.id);

    // 两个旧文件都移入 .taskpin/，根目录不再保留
    assert.ok(!existsSync(join(dir, 'TASKBOARD_MEMORY.md')));
    assert.ok(!existsSync(join(dir, 'TASKBOARD_RULES.md')));
    const mem = readFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.md'), 'utf8');
    assert.match(mem, /审核后的新记忆/);
    assert.doesNotMatch(mem, /旧任务/); // 数据库是事实源，旧文件不能把未审核内容重新带回来
    assert.equal(readFileSync(join(dir, '.taskpin', 'TASKBOARD_RULES.md'), 'utf8'), '# 规则\n- 老规矩\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.taskpin 迁移：新旧文件同时存在时不动旧文件，镜像按数据库重建', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-mig-'));
  try {
    mkdirSync(join(dir, '.taskpin'));
    writeFileSync(join(dir, 'TASKBOARD_MEMORY.md'), '旧根文件\n');
    writeFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.md'), '# 项目记忆 · default\n\n新文件内容\n');
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const t = createTask(db, { projectId: p.id, title: '任务' });
    db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p.id, t.id, '## 数据库记忆\n审核后内容', new Date().toISOString());
    rebuildProjectMemoryFiles(db, p.id);

    // 旧文件原地保留，新摘要写进 .taskpin/ 里已有的文件
    assert.equal(readFileSync(join(dir, 'TASKBOARD_MEMORY.md'), 'utf8'), '旧根文件\n');
    const mem = readFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.md'), 'utf8');
    assert.match(mem, /数据库记忆/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重建项目记忆镜像：生效与归档条目都从 memories 索引输出', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-mem-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const t = createTask(db, { projectId: p.id, title: '索引任务', description: '需求X' });
    const ts = new Date().toISOString();
    db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p.id, t.id, '## 索引任务\n当前生效', ts);
    db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 1)')
      .run(p.id, t.id, '## 更早记忆\n已经归档', ts);
    rebuildProjectMemoryFiles(db, p.id);
    assert.match(readFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.md'), 'utf8'), /当前生效/);
    assert.match(readFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.archive.md'), 'utf8'), /已经归档/);
    assert.equal(recentMemories(db, p.id).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('记忆遗忘：超出 keep 的旧记忆折叠归档，主文件重写为最近 keep 条全文', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-mem-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const ins = db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)');
    const accept = (title) => {
      const t = createTask(db, { projectId: p.id, title });
      ins.run(p.id, t.id, `## ${title}\n审核通过的记忆`, new Date().toISOString());
    };
    accept('任务一');
    accept('任务二');
    accept('任务三');
    // 默认 keep=50 不触发；显式 keep=2 归档最旧一条
    assert.equal(archiveProjectMemories(db, p.id, 2), 1);

    const archived = db.prepare('SELECT * FROM memories WHERE project_id = ? AND archived = 1').all(p.id);
    assert.equal(archived.length, 1);
    assert.match(archived[0].summary, /任务一/);
    // 主文件只剩最近 2 条全文
    const mem = readFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.md'), 'utf8');
    assert.ok(!mem.includes('任务一'));
    assert.match(mem, /任务二/);
    assert.match(mem, /任务三/);
    // 归档文件有一行摘要
    const arch = readFileSync(join(dir, '.taskpin', 'TASKBOARD_MEMORY.archive.md'), 'utf8');
    assert.match(arch, /任务一/);
    // 检索仍覆盖归档条目
    assert.ok(searchMemories(db, p.id, '任务一').length >= 1);
    // 不超额时幂等返回 0（归档后非归档正好 2 条 = keep）
    assert.equal(archiveProjectMemories(db, p.id, 2), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('searchMemories：BM25 排序 + 时间衰减 + 项目隔离', () => {
  const db = freshDb();
  const dir = mkdtempSync(join(tmpdir(), 'tb-mem-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: dir });
    const ins = db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)');
    const day = 86400000;
    const nowMs = Date.now();
    ins.run(p.id, 1, '## #1 修复登录超时\n- 结果：调整了 timeout 配置', new Date(nowMs - 60 * day).toISOString()); // 旧
    ins.run(p.id, 2, '## #2 修复登录超时\n- 结果：调整了 timeout 配置', new Date(nowMs - 1 * day).toISOString()); // 新（同文）
    ins.run(p.id, 3, '## #3 看板样式调整\n- 结果：改了卡片颜色', new Date(nowMs).toISOString());
    const p2 = createProject(db, { name: 'other' });
    ins.run(p2.id, 9, '## #9 登录 timeout', new Date(nowMs).toISOString());

    const hits = searchMemories(db, p.id, '登录 timeout', { now: nowMs });
    assert.ok(hits.length >= 2);
    // 同文下新的排前面（时间衰减）
    assert.equal(hits[0].task_id, 2);
    assert.ok(hits.every((h) => h.score > 0));
    // 不命中返回空；项目隔离：p2 的记忆不会出现在 p 的结果里
    assert.ok(hits.every((h) => h.project_id === p.id));
    assert.equal(searchMemories(db, p.id, '完全无关词zzz').length, 0);
    assert.equal(searchMemories(db, p2.id, '登录').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('评论落库并计入 comment_count', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  addComment(db, t.id, { author: 'agent', body: '进展 1' });
  addComment(db, t.id, { author: 'user', body: '收到' });
  const detail = getTaskWithComments(db, t.id);
  assert.equal(detail.comments.length, 2);
  assert.equal(detail.comments[0].author, 'agent');
  const listed = listTasks(db, { projectId: p.id });
  assert.equal(listed[0].comment_count, 2);
  assert.throws(() => addComment(db, t.id, { body: '' }), (e) => e.code === 'VALIDATION');
});

test('addComment author：放行 user/agent/system，其余拒绝', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  const sys = addComment(db, t.id, { author: 'system', body: '超时自动回收' });
  assert.equal(sys.author, 'system');
  const detail = getTaskWithComments(db, t.id);
  assert.equal(detail.comments[0].author, 'system');
  assert.throws(() => addComment(db, t.id, { author: 'root', body: 'x' }), (e) => e.code === 'VALIDATION');
});

test('listTasks 过滤与取消任务可见性', () => {
  const db = freshDb();
  const p1 = ensureDefaultProject(db);
  const p2 = createProject(db, { name: 'second' });
  const a = createTask(db, { projectId: p1.id, title: 'a' });
  createTask(db, { projectId: p2.id, title: 'b' });
  updateTask(db, a.id, { version: 1, status: 'canceled' });
  assert.equal(listTasks(db, { projectId: p1.id }).length, 1);
  assert.equal(listTasks(db, { projectId: p1.id, includeCanceled: false }).length, 0);
  assert.equal(listTasks(db, {}).length, 2);
  assert.equal(listTasks(db, { status: 'canceled' }).length, 1);
  // 多项目筛选（主界面项目多选）：IN 查询；空数组 = 不过滤
  assert.equal(listTasks(db, { projectIds: [p1.id, p2.id] }).length, 2);
  assert.equal(listTasks(db, { projectIds: [p2.id] }).length, 1);
  assert.equal(listTasks(db, { projectIds: [] }).length, 2);
});

test('updateProject 改名、改路径列表、清空', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const renamed = updateProject(db, p.id, { name: '主项目', paths: ['/tmp/repo', '/tmp/lib'] });
  assert.equal(renamed.name, '主项目');
  assert.deepEqual(renamed.paths, ['/tmp/repo', '/tmp/lib']);
  const cleared = updateProject(db, p.id, { paths: [] });
  assert.deepEqual(cleared.paths, []);
  assert.equal(cleared.name, '主项目');
  const kept = updateProject(db, p.id, { name: '再改' });
  assert.deepEqual(kept.paths, []);
  assert.throws(() => updateProject(db, 999, { name: 'x' }), (e) => e.code === 'NOT_FOUND');
  assert.throws(() => updateProject(db, p.id, { name: '  ' }), (e) => e.code === 'VALIDATION');
  assert.throws(() => createProject(db, { name: 'x', paths: ['/ok', 1] }), (e) => e.code === 'VALIDATION');
});

test('任务详情包含项目名与路径列表', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  updateProject(db, p.id, { name: '主项目', paths: ['/tmp/repo'] });
  const t = createTask(db, { projectId: p.id, title: 'task' });
  const detail = getTaskWithComments(db, t.id);
  assert.equal(detail.project_name, '主项目');
  assert.deepEqual(detail.project_paths, ['/tmp/repo']);
  assert.equal(detail.project_path, '/tmp/repo');
});

test('旧库单 path 字段自动迁移为 paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'taskboard-mig-'));
  try {
    const file = join(dir, 'old.sqlite');
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, path TEXT, created_at TEXT NOT NULL)');
    old.exec("INSERT INTO projects (name, path, created_at) VALUES ('legacy', '/tmp/legacy', '2026-01-01')");
    old.exec("INSERT INTO projects (name, path, created_at) VALUES ('nopath', NULL, '2026-01-01')");
    old.close();
    const db = openDb(file);
    const rows = listProjects(db);
    assert.deepEqual(rows.find((r) => r.name === 'legacy').paths, ['/tmp/legacy']);
    assert.deepEqual(rows.find((r) => r.name === 'nopath').paths, []);
    const cols = db.prepare('PRAGMA table_info(projects)').all().map((c) => c.name);
    assert.ok(cols.includes('paths'));
    assert.ok(cols.includes('main_dir'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('项目主目录：设置、保持不变、清空恢复默认、自动创建', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'dirproj', mainDir: '/tmp/main-a' });
  assert.equal(p.main_dir, '/tmp/main-a');

  // 不传 mainDir 保持不变
  const kept = updateProject(db, p.id, { name: 'dirproj2' });
  assert.equal(kept.main_dir, '/tmp/main-a');
  // 空串清空 -> null（恢复默认 ~/项目名）
  const cleared = updateProject(db, p.id, { mainDir: '' });
  assert.equal(cleared.main_dir, null);

  // resolveMainDir：用配置的目录并按需创建
  const tmp = mkdtempSync(join(tmpdir(), 'tb-main-'));
  try {
    const dir = resolveMainDir({ name: 'x', main_dir: join(tmp, 'sub/dir') });
    assert.equal(dir, join(tmp, 'sub/dir'));
    assert.ok(statSync(dir).isDirectory());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('last_run 异常退出标记：写入/清除，不 bump version', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  assert.equal(t.last_run, null);

  const mark = JSON.stringify({ agent: 'kimi', code: 1, error: null, at: new Date().toISOString() });
  setTaskLastRun(db, t.id, mark);
  const after = getTask(db, t.id);
  assert.equal(after.last_run, mark);
  assert.equal(after.version, t.version); // 元数据不 bump version

  setTaskLastRun(db, t.id, null);
  assert.equal(getTask(db, t.id).last_run, null);
});

test('usage 上下文用量：写入/清除，不 bump version', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  assert.equal(t.usage, null);

  const usage = JSON.stringify({ agent: 'codex', tokens: 10850, at: new Date().toISOString() });
  setTaskUsage(db, t.id, usage);
  const after = getTask(db, t.id);
  assert.equal(after.usage, usage);
  assert.equal(after.version, t.version); // 元数据不 bump version

  setTaskUsage(db, t.id, null);
  assert.equal(getTask(db, t.id).usage, null);
});

test('exec_opts 执行选项记忆：写入/清除，不 bump version', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  assert.equal(t.exec_opts, null);

  const opts = JSON.stringify({ agent: 'codex', model: 'gpt-x', effort: 'high', permission: 'read-only', at: new Date().toISOString() });
  setTaskExecOpts(db, t.id, opts);
  const after = getTask(db, t.id);
  assert.equal(after.exec_opts, opts);
  assert.equal(after.version, t.version); // 元数据不 bump version

  setTaskExecOpts(db, t.id, null);
  assert.equal(getTask(db, t.id).exec_opts, null);
});

test('任务标签：tags 列默认 []，updateTask 写入/校验/清空', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const t = createTask(db, { projectId: p.id, title: 'task' });
  assert.equal(t.tags, '[]'); // 迁移列默认值

  // roundtrip：自动去重去空
  const updated = updateTask(db, t.id, { version: 1, tags: ['前端', ' 紧急 ', '前端', ''] });
  assert.equal(JSON.parse(updated.tags).join(','), '前端,紧急');

  // 清空
  const cleared = updateTask(db, t.id, { version: updated.version, tags: [] });
  assert.equal(cleared.tags, '[]');

  // 校验：非数组 / 超 8 个 / 单条超长
  assert.throws(() => updateTask(db, t.id, { version: cleared.version, tags: 'a,b' }), (e) => e.code === 'VALIDATION');
  assert.throws(() => updateTask(db, t.id, { version: cleared.version, tags: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] }), (e) => e.code === 'VALIDATION');
  assert.throws(() => updateTask(db, t.id, { version: cleared.version, tags: ['x'.repeat(21)] }), (e) => e.code === 'VALIDATION');
  assert.throws(() => normalizeTags(null), (e) => e.code === 'VALIDATION');
});

test('parseUsage：codex / reasonix / dsh 输出解析，kimi 与无用量输出返回 null', () => {
  // codex --json：turn.completed 的 usage 字段（input + output）
  const cxLine = '{"type":"turn.completed","usage":{"input_tokens":9734,"cached_input_tokens":4096,"output_tokens":2}}';
  assert.deepEqual(parseUsage('codex', `噪音\n${cxLine}`), { input_tokens: 9734, output_tokens: 2, tokens: 9736 });
  // codex 旧文本输出：尾部 "tokens used\n10,850"
  assert.deepEqual(parseUsage('codex', '好了\ntokens used\n10,850\n好了'), { tokens: 10850 });
  assert.equal(parseUsage('codex', '没有用量行'), null);
  // reasonix：结果 JSON 行的 usage 字段（input + output）
  const line = '{"type":"result","result":"好了","usage":{"input_tokens":5722,"output_tokens":18}}';
  assert.deepEqual(parseUsage('reasonix', `warning: xxx\n${line}`), { input_tokens: 5722, output_tokens: 18, tokens: 5740 });
  assert.equal(parseUsage('reasonix', '{"type":"result","result":"好了"}'), null);
  // kimi -p 不输出用量
  assert.equal(parseUsage('kimi', '好了\n\nTo resume this session: kimi -r session_x'), null);
  assert.equal(parseUsage('kimi', ''), null);
  // dsh：插件退出时打的 `dsh-usage: {...}` 行（input + output）
  assert.deepEqual(parseUsage('dsh', '最终答复\ndsh-usage: {"input_tokens":1200,"output_tokens":300}'), { input_tokens: 1200, output_tokens: 300, tokens: 1500 });
  assert.equal(parseUsage('dsh', '没有用量行'), null);
  assert.equal(parseUsage('dsh', 'dsh-usage: 坏JSON'), null);
});

test('mergeTasks：校验（数量/状态）+ 建 backlog 草案（merged_from 记录 version，优先级取最高、标签取并集；允许跨项目）', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  // done 会写项目记忆，主目录隔离到临时目录
  updateProject(db, p.id, { mainDir: mkdtempSync(join(tmpdir(), 'tb-merge-')) });
  const p2 = createProject(db, { name: 'other' });
  const mk = (opts = {}) => createTask(db, { projectId: p.id, title: 't', ...opts });
  const a = updateTask(db, mk({ title: 'A', priority: 'high' }).id, { version: 1, tags: ['前端'] });
  const b = updateTask(db, mk({ title: 'B' }).id, { version: 1, tags: ['前端', '紧急'] });

  // 数量：1 个 / 6 个都拒绝
  assert.throws(() => mergeTasks(db, [a.id]), (e) => e.code === 'VALIDATION');
  assert.throws(() => mergeTasks(db, [1, 2, 3, 4, 5, 6].map(() => mk().id)), (e) => e.code === 'VALIDATION');
  // 非整数 / 不存在
  assert.throws(() => mergeTasks(db, [a.id, 'x']), (e) => e.code === 'VALIDATION');
  assert.throws(() => mergeTasks(db, [a.id, 999]), (e) => e.code === 'NOT_FOUND');
  // 跨项目允许合并：草案落第一个源任务的项目
  const other = createTask(db, { projectId: p2.id, title: 'X' });
  const crossDraft = mergeTasks(db, [a.id, other.id]);
  assert.equal(crossDraft.project_id, p.id);
  cancelMerge(db, crossDraft.id);
  // 已取消 / 进行中拒绝
  const canceled = updateTask(db, mk().id, { version: 1, status: 'canceled' });
  assert.throws(() => mergeTasks(db, [a.id, canceled.id]), (e) => e.code === 'INVALID_TRANSITION');
  const running = claimTask(db, mk().id);
  assert.throws(() => mergeTasks(db, [a.id, running.id]), (e) => e.code === 'INVALID_TRANSITION');
  // 校验失败整体回滚：不产生草案
  assert.equal(listTasks(db).filter((t) => t.merged_from).length, 0);

  // done / in_review / blocked / backlog 也可参与
  let doneT = mk();
  claimTask(db, doneT.id);
  doneT = getTask(db, doneT.id);
  updateTask(db, doneT.id, { version: doneT.version, status: 'in_review' });
  doneT = getTask(db, doneT.id);
  const done = updateTask(db, doneT.id, { version: doneT.version, status: 'done' }, { by: 'user' });
  const draft = mergeTasks(db, [a.id, b.id, done.id]);
  assert.equal(draft.status, 'backlog');
  assert.equal(draft.priority, 'high'); // 取最高
  assert.deepEqual(JSON.parse(draft.tags), ['前端', '紧急']); // 并集去重
  const mf = JSON.parse(draft.merged_from);
  assert.deepEqual(mf, [{ id: a.id, version: a.version }, { id: b.id, version: b.version }, { id: done.id, version: done.version }]);
  // 源任务保持原状 + 互链评论；草案有来源评论
  assert.equal(getTask(db, a.id).status, a.status);
  assert.ok(getTaskWithComments(db, a.id).comments.some((c) => c.body.includes(`融合草案 #${draft.id}`)));
  assert.ok(getTaskWithComments(db, draft.id).comments.some((c) => c.body.includes(`#${a.id}`)));
});

test('confirmMerge：生效置源任务已取消并互链；源任务 version 变了报 409 过期', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const a = createTask(db, { projectId: p.id, title: 'A' });
  const b = createTask(db, { projectId: p.id, title: 'B' });
  const draft = mergeTasks(db, [a.id, b.id]);

  // 非草案 / 不存在
  assert.throws(() => confirmMerge(db, a.id), (e) => e.code === 'VALIDATION');
  assert.throws(() => confirmMerge(db, 999), (e) => e.code === 'NOT_FOUND');

  // 源任务被改动 → 草案过期 409，且不产生任何取消
  updateTask(db, a.id, { version: a.version, title: 'A2' });
  assert.throws(() => confirmMerge(db, draft.id), (e) => e.code === 'VERSION_CONFLICT');
  assert.equal(getTask(db, b.id).status, 'todo');

  // 重新合并（version 刷新）后确认生效
  const draft2 = mergeTasks(db, [a.id, b.id]);
  const after = confirmMerge(db, draft2.id);
  assert.equal(getTask(db, a.id).status, 'canceled');
  assert.equal(getTask(db, b.id).status, 'canceled');
  assert.ok(getTaskWithComments(db, a.id).comments.some((c) => c.body.includes(`已合并进 #${draft2.id}`)));
  assert.ok(after.merged_from == null); // 生效后清掉，确认按钮据此消失
  // 二次确认拒绝
  assert.throws(() => confirmMerge(db, draft2.id), (e) => e.code === 'VALIDATION');
});

test('cancelMerge：放弃——草案取消、merged_from 清除、源任务不受影响', () => {
  const db = freshDb();
  const p = ensureDefaultProject(db);
  const a = createTask(db, { projectId: p.id, title: 'A' });
  const b = createTask(db, { projectId: p.id, title: 'B' });
  const draft = mergeTasks(db, [a.id, b.id]);
  const after = cancelMerge(db, draft.id);
  assert.equal(after.status, 'canceled');
  assert.ok(after.merged_from == null);
  assert.equal(getTask(db, a.id).status, 'todo');
  assert.equal(getTask(db, b.id).status, 'todo');
  assert.ok(getTaskWithComments(db, a.id).comments.some((c) => c.body.includes('已放弃')));
  // 已取消的草案不能再次放弃
  assert.throws(() => cancelMerge(db, draft.id), (e) => e.code === 'VALIDATION');
  // 非草案拒绝
  assert.throws(() => cancelMerge(db, a.id), (e) => e.code === 'VALIDATION');
});

test('compactComments：剔除 [runner]、折叠最新一轮之前的早期评论、最新一轮完整保留', () => {
  const comments = [
    { id: 1, author: 'user', body: '需求：' + '长'.repeat(300) },
    { id: 2, author: 'agent', body: '[runner] kimi 正常结束，输出尾部：xxx' },
    { id: 3, author: 'agent', body: '早期交付摘要：' + '长'.repeat(300) },
    { id: 4, author: 'user', body: '验收意见：改这里' },
    { id: 5, author: 'agent', body: '本轮修改完成：' + '长'.repeat(300) },
  ];
  const out = compactComments(comments);
  // [runner] 被剔除
  assert.ok(!out.some((c) => c.body.startsWith('[runner]')));
  // 最新一轮（最后一次 user 评论到末尾）完整保留
  assert.equal(out.find((c) => c.id === 4).body, '验收意见：改这里');
  assert.equal(out.find((c) => c.id === 5).body, comments[4].body);
  // 早期评论折叠为 200 字符 + 折叠标记
  const early = out.find((c) => c.id === 3);
  assert.ok(early.body.length < 260 && early.body.includes('早期评论已折叠'));
  // 短评论不足 200 字符不折叠
  const short = compactComments([{ id: 1, author: 'agent', body: '短' }]);
  assert.equal(short[0].body, '短');
  // 无用户评论时保底最后一条完整
  const noUser = compactComments([
    { id: 1, author: 'agent', body: 'a'.repeat(300) },
    { id: 2, author: 'agent', body: 'b'.repeat(300) },
  ]);
  assert.ok(noUser[0].body.includes('早期评论已折叠'));
  assert.equal(noUser[1].body, 'b'.repeat(300));
});

test('saveAttachments：图片/文件白名单、大小上限、原始文件名消毒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-att-db-'));
  try {
    const png = { name: 'a.png', data: `data:image/png;base64,${Buffer.from('x').toString('base64')}` };
    const pdf = { name: '../../恶意 名.pdf', data: `data:application/pdf;base64,${Buffer.from('y').toString('base64')}` };
    const out = saveAttachments(dir, 7, [png, pdf]);
    assert.equal(out.length, 2);
    assert.equal(out[0].mime, 'image/png');
    assert.equal(out[1].mime, 'application/pdf');
    assert.equal(out[1].name, '恶意 名.pdf'); // 路径分隔被剥掉，原始名保留
    assert.ok(existsSync(join(dir, out[0].path)));
    // 白名单：可内联执行的 html/svg 不放行；md/txt/csv/zip 放行
    assert.throws(() => saveAttachments(dir, 7, [{ data: 'data:text/html;base64,PGI+' }]), (e) => e.code === 'VALIDATION');
    assert.throws(() => saveAttachments(dir, 7, [{ data: 'data:image/svg+xml;base64,PHN2Zz4=' }]), (e) => e.code === 'VALIDATION');
    const md = saveAttachments(dir, 7, [{ name: 'n.md', data: 'data:text/markdown;base64,I2hp' }]);
    assert.equal(md[0].mime, 'text/markdown');
    // 数量上限 6
    assert.throws(() => saveAttachments(dir, 7, Array(7).fill(png)), (e) => e.code === 'VALIDATION');
    // 文件大小上限 15MB
    const big = Buffer.alloc(15 * 1024 * 1024 + 1).toString('base64');
    assert.throws(() => saveAttachments(dir, 7, [{ name: 'b.pdf', data: `data:application/pdf;base64,${big}` }]), (e) => e.code === 'VALIDATION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('任务交付文档：项目内登记、快照版本、评论关联与路径边界', () => {
  const mainDir = mkdtempSync(join(tmpdir(), 'tb-doc-main-'));
  const snapshots = mkdtempSync(join(tmpdir(), 'tb-doc-store-'));
  const db = freshDb();
  try {
    const project = ensureDefaultProject(db);
    updateProject(db, project.id, { mainDir });
    const task = createTask(db, { projectId: project.id, title: '文档任务' });
    mkdirSync(join(mainDir, 'docs'));
    const source = join(mainDir, 'docs', 'report.md');
    writeFileSync(source, '# 第一版\n');

    const v1 = registerDocument(db, task.id, { sourcePath: source, title: '调研报告' }, snapshots);
    assert.equal(v1.latest_version, 1);
    assert.equal(v1.title, '调研报告');
    assert.equal(listDocuments(db, { taskId: task.id }).length, 1);
    assert.equal(getTask(db, task.id).version, 1); // 文档登记不是任务字段编辑，不消耗乐观锁版本
    const detail = getTaskWithComments(db, task.id);
    assert.equal(detail.documents.length, 1);
    assert.equal(detail.comments.at(-1).document_id, v1.id);
    assert.equal(detail.comments.at(-1).author, 'agent');

    writeFileSync(source, '# 第二版\n新增内容\n');
    const v2 = registerDocument(db, task.id, { sourcePath: 'docs/report.md' }, snapshots);
    assert.equal(v2.id, v1.id);
    assert.equal(v2.latest_version, 2);
    assert.equal(v2.title, '调研报告'); // 重复登记未传 title 时保留已有展示标题
    assert.match(getTaskWithComments(db, task.id).comments.at(-1).body, /《调研报告》v2/);
    assert.equal(getDocumentContent(db, snapshots, v1.id, 1).content, '# 第一版\n');
    assert.equal(getDocumentContent(db, snapshots, v1.id, 2).content, '# 第二版\n新增内容\n');
    assert.throws(() => getDocumentContent(db, snapshots, v1.id, 3), (e) => e.code === 'NOT_FOUND');

    writeFileSync(join(mainDir, 'notes.txt'), 'not markdown');
    assert.throws(() => registerDocument(db, task.id, { sourcePath: 'notes.txt' }, snapshots), (e) => e.code === 'VALIDATION');
    const outside = `${mainDir}-outside.md`;
    writeFileSync(outside, '# outside');
    assert.throws(() => registerDocument(db, task.id, { sourcePath: outside }, snapshots), (e) => e.code === 'VALIDATION');
    rmSync(outside, { force: true });
    assert.equal(listDocuments(db, { projectIds: [project.id] }).length, 1);
    assert.equal(listTasks(db)[0].document_count, 1);
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
    rmSync(snapshots, { recursive: true, force: true });
  }
});

test('HTML 交付页面：登记后返回直链，快照扩展名与版本正确，旧版内容不变', () => {
  const mainDir = mkdtempSync(join(tmpdir(), 'tb-html-main-'));
  const snapshots = mkdtempSync(join(tmpdir(), 'tb-html-store-'));
  const db = freshDb();
  try {
    const project = ensureDefaultProject(db);
    updateProject(db, project.id, { mainDir });
    const task = createTask(db, { projectId: project.id, title: 'HTML 产物任务' });
    mkdirSync(join(mainDir, 'demos'));
    const source = join(mainDir, 'demos', 'report.html');
    writeFileSync(source, '<!doctype html><button>第一版</button>');

    const v1 = registerDocument(db, task.id, { sourcePath: source, title: '交互报告' }, snapshots);
    assert.equal(v1.kind, 'html');
    assert.equal(v1.preview_url, `/html-preview.html?id=${v1.id}`);
    assert.ok(existsSync(join(snapshots, String(task.id), String(v1.id), 'v1.html')));
    assert.equal(getTask(db, task.id).version, 1);
    const deliveryComment = getTaskWithComments(db, task.id).comments.at(-1).body;
    assert.match(deliveryComment, /HTML 页面《交互报告》v1/);
    assert.ok(deliveryComment.includes(`[打开 HTML 页面](/html-preview.html?id=${v1.id}&v=1)`));

    writeFileSync(source, '<!doctype html><button>第二版</button>');
    const v2 = registerDocument(db, task.id, { sourcePath: 'demos/report.html' }, snapshots);
    assert.equal(v2.id, v1.id);
    assert.equal(v2.latest_version, 2);
    assert.equal(v2.title, '交互报告');
    assert.equal(getDocumentContent(db, snapshots, v1.id, 1).content, '<!doctype html><button>第一版</button>');
    assert.equal(getDocumentContent(db, snapshots, v1.id, 2).content, '<!doctype html><button>第二版</button>');
    assert.ok(listDocuments(db, { taskId: task.id }).every((d) => d.kind === 'html' && d.preview_url));

    const htm = join(mainDir, 'demos', 'legacy.htm');
    writeFileSync(htm, '<p>htm 也可登记</p>');
    const htmDoc = registerDocument(db, task.id, { sourcePath: htm }, snapshots);
    assert.equal(htmDoc.kind, 'html');
    assert.ok(existsSync(join(snapshots, String(task.id), String(htmDoc.id), 'v1.html')));
    assert.equal(listTasks(db)[0].document_count, 2);

    const outside = `${mainDir}-outside.html`;
    writeFileSync(outside, '<p>outside</p>');
    assert.throws(() => registerDocument(db, task.id, { sourcePath: outside }, snapshots), (e) => e.code === 'VALIDATION');
    rmSync(outside, { force: true });
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
    rmSync(snapshots, { recursive: true, force: true });
  }
});
