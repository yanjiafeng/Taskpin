import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openDb, ensureDefaultProject, createProject, updateProject, createTask, claimTask,
  updateTask, addComment, getTaskWithComments, getTask, saveAttachments,
  registerDocument, createMemoryAnalysis, completeMemoryAnalysis, getMemoryReview,
  applyMemoryReview, skipAllMemoryCandidates, recoverInterruptedMemoryAnalyses,
} from '../server/db.mjs';
import {
  buildMemoryAnalysisPrompt, createMemoryAnalysisService, parseMemoryAnalysisOutput,
} from '../server/memory-analysis.mjs';
import { buildMemoryAnalysisCommand } from '../server/runner.mjs';

function doneTask(db, projectId, title, description = '') {
  const task = createTask(db, { projectId, title, description });
  let current = claimTask(db, task.id);
  current = updateTask(db, current.id, { version: current.version, status: 'in_review' });
  return updateTask(db, current.id, { version: current.version, status: 'done' }, { by: 'user' });
}

function station(root) {
  const attachmentsDir = join(root, 'attachments');
  const documentsDir = join(root, 'documents');
  mkdirSync(attachmentsDir, { recursive: true });
  mkdirSync(documentsDir, { recursive: true });
  return { attachmentsDir, documentsDir };
}

function fakeSpawn({ stdout = '', stderr = '', code = 0, close = true } = {}) {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const proc = new EventEmitter();
    proc.pid = 81000 + calls.length;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      setTimeout(() => proc.emit('close', 143, 'SIGTERM'), 0);
    };
    calls.push({ cmd, args, opts, proc });
    if (close) {
      setTimeout(() => {
        if (stdout) proc.stdout.emit('data', Buffer.from(stdout));
        if (stderr) proc.stderr.emit('data', Buffer.from(stderr));
        proc.emit('close', code, null);
      }, 0);
    }
    return proc;
  };
  return { spawnFn, calls };
}

async function waitFor(fn, timeoutMs = 1000) {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('记忆整理：只读完整上下文、项目隔离、候选审核与覆盖', async () => {
  const db = openDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'tb-memory-review-'));
  try {
    const { attachmentsDir, documentsDir } = station(root);
    const p1 = ensureDefaultProject(db);
    updateProject(db, p1.id, { mainDir: join(root, 'project-a') });
    const p2 = createProject(db, { name: 'other', mainDir: join(root, 'project-b') });
    const task = createTask(db, {
      projectId: p1.id,
      title: '支付重试规则',
      description: '## 需求\n支付失败后最多重试 3 次，必须保留最终错误。',
    });
    let current = claimTask(db, task.id);
    current = updateTask(db, current.id, { version: current.version, status: 'in_review' });
    mkdirSync(join(root, 'project-a'), { recursive: true });
    writeFileSync(join(root, 'project-a', 'result.md'), '# 交付说明\n验证命令 npm test 通过。');
    registerDocument(db, task.id, { sourcePath: 'result.md', title: '验收说明' }, documentsDir);
    const attachments = saveAttachments(attachmentsDir, task.id, [{
      name: 'notes.md',
      data: `data:text/markdown;base64,${Buffer.from('附件补充：最终错误必须写入日志。').toString('base64')}`,
    }]);
    addComment(db, task.id, { author: 'user', body: '验收通过：错误日志必须保留。', images: attachments });
    current = getTask(db, task.id);
    const done = updateTask(db, current.id, { version: current.version, status: 'done' }, { by: 'user' });

    const ts = new Date().toISOString();
    const insertMemory = db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)');
    const updateTarget = Number(insertMemory.run(p1.id, task.id, '## 支付重试\n支付失败后重试。', ts).lastInsertRowid);
    const duplicateTarget = Number(insertMemory.run(p1.id, task.id, '## 日志规则\n错误必须记录。', ts).lastInsertRowid);
    insertMemory.run(p2.id, task.id, '## 其他项目秘密\n不应进入项目 A 的分析。', ts);

    const items = [
      {
        title: '支付重试上限', content: '支付失败最多重试 3 次，结束后保留最后一次原始错误。',
        reason: '该规则会影响所有支付任务', relation: 'new',
        evidence: '任务描述；用户评论 #3',
      },
      {
        title: '支付重试说明', content: '支付失败最多重试 3 次；每次失败记录原因，最终错误必须写入日志。',
        reason: '补充已有规则中的日志要求', relation: 'update', target_memory_id: updateTarget,
        evidence: '用户验收评论；交付文档《验收说明》',
      },
      {
        title: '错误日志规则', content: '错误必须记录。',
        reason: '已有记忆已完整表达', relation: 'duplicate', target_memory_id: duplicateTarget,
        evidence: '已有记忆',
      },
    ];
    const codexOutput = `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ items }) } })}\n`;
    const fake = fakeSpawn({ stdout: codexOutput });
    const service = createMemoryAnalysisService({ db, spawnFn: fake.spawnFn, attachmentsDir, documentsDir });
    service.start(done.id, { agent: 'codex', model: 'gpt-test' });
    const completed = await waitFor(() => {
      const review = getMemoryReview(db, done.id);
      return review.analysis?.status === 'completed' ? review : null;
    });

    assert.equal(completed.analysis.status, 'completed');
    assert.equal(completed.candidates.length, 3);
    assert.equal(completed.context_current, true);
    const prompt = fake.calls[0].args.at(-1);
    assert.match(prompt, /支付失败后最多重试 3 次/);
    assert.match(prompt, /验收通过：错误日志必须保留/);
    assert.match(prompt, /notes\.md/);
    assert.match(prompt, /最终错误必须写入日志/);
    assert.match(prompt, /《验收说明》/);
    assert.match(prompt, /验证命令 npm test 通过/);
    assert.match(prompt, /支付失败后重试/);
    assert.doesNotMatch(prompt, /其他项目秘密/);
    assert.ok(fake.calls[0].args.includes('read-only'));
    assert.ok(fake.calls[0].args.includes(attachmentsDir));
    assert.ok(fake.calls[0].args.includes(documentsDir));

    const beforeComments = getTaskWithComments(db, done.id).comments.length;
    const result = applyMemoryReview(db, done.id, {
      analysisId: completed.analysis.id,
      selectedIds: [completed.candidates[0].id, completed.candidates[1].id],
      confirmedIds: [completed.candidates[1].id],
    });
    assert.equal(result.applied, 2);
    assert.equal(result.skipped, 1);
    assert.equal(getTaskWithComments(db, done.id).comments.length, beforeComments);
    assert.equal(getTask(db, done.id).status, 'done');
    const memories = db.prepare('SELECT * FROM memories WHERE project_id = ? ORDER BY id').all(p1.id);
    assert.equal(memories.length, 3);
    const updated = memories.find((memory) => memory.id === updateTarget);
    assert.equal(updated.revision, 2);
    assert.match(updated.summary, /最终错误必须写入日志/);
    service.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆审核：缺覆盖确认、revision 冲突、上下文变化和重复处理都会被拒绝', () => {
  const db = openDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'tb-memory-conflict-'));
  try {
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: join(root, 'project') });
    const task = doneTask(db, p.id, '规则任务', '原始描述');
    const ts = new Date().toISOString();
    const targetId = Number(db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p.id, task.id, '## 旧规则\n旧内容', ts).lastInsertRowid);

    const analysis = createMemoryAnalysis(db, task.id, { agent: 'codex' });
    completeMemoryAnalysis(db, analysis.id, [{
      title: '规则更新', content: '新内容', reason: '更准确', relation: 'update',
      target_memory_id: targetId, evidence: '用户评论',
    }]);
    let review = getMemoryReview(db, task.id);
    const candidateId = review.candidates[0].id;
    assert.throws(
      () => applyMemoryReview(db, task.id, {
        analysisId: analysis.id, selectedIds: [candidateId], confirmedIds: [],
      }),
      (err) => err.code === 'OVERWRITE_CONFIRM_REQUIRED',
    );

    db.prepare('UPDATE memories SET revision = revision + 1 WHERE id = ?').run(targetId);
    assert.throws(
      () => applyMemoryReview(db, task.id, {
        analysisId: analysis.id, selectedIds: [candidateId], confirmedIds: [candidateId],
      }),
      (err) => err.code === 'MEMORY_VERSION_CONFLICT',
    );

    const analysis2 = createMemoryAnalysis(db, task.id, { agent: 'codex' });
    completeMemoryAnalysis(db, analysis2.id, [{
      title: '新增知识', content: '可复用知识', reason: '稳定规则', relation: 'new', evidence: '验收评论',
    }]);
    addComment(db, task.id, { author: 'user', body: '验收后补充说明' });
    review = getMemoryReview(db, task.id);
    assert.equal(review.context_current, false);
    assert.throws(
      () => applyMemoryReview(db, task.id, {
        analysisId: analysis2.id, selectedIds: [review.candidates[0].id],
      }),
      (err) => err.code === 'CONTEXT_CHANGED',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆整理进程：运行期间锁任务、支持取消，并处理空输出和失败退出', async () => {
  const db = openDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'tb-memory-process-'));
  try {
    const { attachmentsDir, documentsDir } = station(root);
    const p = ensureDefaultProject(db);
    updateProject(db, p.id, { mainDir: join(root, 'project') });
    const task = doneTask(db, p.id, '锁任务');

    const hanging = fakeSpawn({ close: false });
    const service = createMemoryAnalysisService({ db, spawnFn: hanging.spawnFn, attachmentsDir, documentsDir });
    const running = service.start(task.id, { agent: 'codex' });
    assert.equal(running.analysis.status, 'running');
    assert.throws(
      () => updateTask(db, task.id, { version: getTask(db, task.id).version, title: '不能改' }),
      (err) => err.code === 'MEMORY_ANALYSIS_IN_PROGRESS',
    );
    assert.throws(
      () => addComment(db, task.id, { author: 'user', body: '不能评论' }),
      (err) => err.code === 'MEMORY_ANALYSIS_IN_PROGRESS',
    );
    const cancelled = service.cancel(task.id);
    assert.equal(cancelled.analysis.status, 'cancelled');
    assert.equal(hanging.calls[0].proc.killed, true);
    assert.equal(getTask(db, task.id).title, '锁任务');
    service.close();

    const empty = fakeSpawn({ stdout: '' });
    const emptyService = createMemoryAnalysisService({ db, spawnFn: empty.spawnFn, attachmentsDir, documentsDir });
    emptyService.start(task.id, { agent: 'codex' });
    const emptyReview = await waitFor(() => {
      const review = getMemoryReview(db, task.id);
      return review.analysis?.status === 'failed' ? review : null;
    });
    assert.match(emptyReview.analysis.error, /没有返回记忆候选/);
    emptyService.close();

    const failed = fakeSpawn({ stdout: '', stderr: 'boom', code: 1 });
    const failedService = createMemoryAnalysisService({ db, spawnFn: failed.spawnFn, attachmentsDir, documentsDir });
    failedService.start(task.id, { agent: 'codex' });
    const failedReview = await waitFor(() => {
      const review = getMemoryReview(db, task.id);
      return review.analysis?.status === 'failed' ? review : null;
    });
    assert.match(failedReview.analysis.error, /退出码 1/);
    assert.match(failedReview.analysis.error, /boom/);
    failedService.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆整理辅助：输出解析、跨项目候选拒绝、跳过全部和重启中断恢复', () => {
  const db = openDb(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'tb-memory-helper-'));
  try {
    const p1 = ensureDefaultProject(db);
    updateProject(db, p1.id, { mainDir: join(root, 'a') });
    const p2 = createProject(db, { name: 'b', mainDir: join(root, 'b') });
    const task1 = doneTask(db, p1.id, 'A');
    const task2 = doneTask(db, p2.id, 'B');
    const ts = new Date().toISOString();
    const foreignMemory = Number(db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p2.id, task2.id, '## 项目 B 记忆\n不能跨项目覆盖', ts).lastInsertRowid);

    assert.deepEqual(parseMemoryAnalysisOutput('kimi', '{"items":[]}'), []);
    assert.equal(parseMemoryAnalysisOutput('reasonix', `${JSON.stringify({ type: 'result', result: '{"items":[]}' })}\n`).length, 0);

    const bad = createMemoryAnalysis(db, task1.id, { agent: 'codex' });
    assert.throws(
      () => completeMemoryAnalysis(db, bad.id, [{
        title: '跨项目', content: '不应该允许', reason: '', relation: 'update',
        target_memory_id: foreignMemory, evidence: '无',
      }]),
      (err) => err.code === 'MEMORY_PROJECT_MISMATCH',
    );
    recoverInterruptedMemoryAnalyses(db);
    assert.equal(getMemoryReview(db, task1.id).analysis.status, 'interrupted');

    const skip = createMemoryAnalysis(db, task1.id, { agent: 'codex' });
    completeMemoryAnalysis(db, skip.id, [{
      title: '候选一', content: '内容', reason: '', relation: 'new', evidence: '验收',
    }]);
    const result = skipAllMemoryCandidates(db, task1.id, skip.id);
    assert.equal(result.skipped, 1);
    assert.equal(result.review.candidates[0].decision, 'skipped');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE project_id = ?').get(p1.id).n, 0);

    const command = buildMemoryAnalysisCommand('codex', 'prompt', root, {
      model: 'm', readDirs: ['/tmp/a', '/tmp/a', '/tmp/b'],
    });
    assert.deepEqual(command.args.slice(command.args.indexOf('--add-dir'), command.args.indexOf('--json')), ['--add-dir', '/tmp/a', '--add-dir', '/tmp/b']);
    assert.ok(command.args.includes('read-only'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
