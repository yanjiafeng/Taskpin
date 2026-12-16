// API 测试：真实 HTTP 请求走完整流程。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/index.mjs';

let server;
let base;
let documentsRoot;

before(async () => {
  documentsRoot = mkdtempSync(join(tmpdir(), 'tb-api-docs-'));
  const app = createApp({ dbPath: ':memory:', documentsDir: documentsRoot });
  server = app.server;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  rmSync(documentsRoot, { recursive: true, force: true });
});

async function req(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('完整任务流：建任务 → 认领 → 交付 → 验收', async () => {
  const { data: projects } = await req('GET', '/api/projects');
  assert.equal(projects.length, 1);

  // 验收（done）不再自动写记忆；主目录隔离到临时目录
  const tmpMain = mkdtempSync(join(tmpdir(), 'tb-flow-'));
  await req('PATCH', `/api/projects/${projects[0].id}`, { main_dir: tmpMain });

  const created = await req('POST', '/api/tasks', { project_id: projects[0].id, title: 'API 任务' });
  assert.equal(created.status, 201);
  const task = created.data;
  assert.equal(task.status, 'todo');
  assert.equal(task.version, 1);

  // 并发认领：只有一个能成功
  const [c1, c2] = await Promise.all([
    req('POST', `/api/tasks/${task.id}/claim`, { thread_id: 't-1' }),
    req('POST', `/api/tasks/${task.id}/claim`, { thread_id: 't-2' }),
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const winner = c1.status === 200 ? c1 : c2;
  assert.equal(winner.data.status, 'in_progress');
  assert.equal(winner.data.version, 2);

  // 过期 version 更新 → 409 并附 current
  const stale = await req('PATCH', `/api/tasks/${task.id}`, { version: 1, status: 'in_review' });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'VERSION_CONFLICT');
  assert.equal(stale.data.error.current.version, 2);

  // Agent 不能置 done
  const agentDone = await req('PATCH', `/api/tasks/${task.id}`, { version: 2, status: 'in_review' });
  assert.equal(agentDone.status, 200);
  const forbidden = await req('PATCH', `/api/tasks/${task.id}`, { version: 3, status: 'done' });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.error.code, 'DONE_REQUIRES_USER');

  // 用户验收
  const accepted = await req('PATCH', `/api/tasks/${task.id}`, { version: 3, status: 'done', by: 'user' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.data.status, 'done');

  // 评论与详情
  await req('POST', `/api/tasks/${task.id}/comments`, { author: 'user', body: '验收通过' });
  const detail = await req('GET', `/api/tasks/${task.id}`);
  assert.equal(detail.data.comments.length, 1);
  assert.equal(detail.data.comments[0].body, '验收通过');

  // 验收本身不再自动写记忆；必须从“整理记忆”审核后纳入。
  const memories = await req('GET', `/api/projects/${projects[0].id}/memories`);
  assert.equal(memories.status, 200);
  assert.deepEqual(memories.data.memories, []);
  rmSync(tmpMain, { recursive: true, force: true });
});

test('任务标签：PATCH tags 数组生效，非法 tags 400', async () => {
  const { data: projects } = await req('GET', '/api/projects');
  const created = await req('POST', '/api/tasks', { project_id: projects[0].id, title: '标签任务' });
  const task = created.data;
  assert.equal(task.tags, '[]');

  const patched = await req('PATCH', `/api/tasks/${task.id}`, { version: 1, tags: ['前端', '紧急', '前端'] });
  assert.equal(patched.status, 200);
  assert.deepEqual(JSON.parse(patched.data.tags), ['前端', '紧急']);
  const detail = await req('GET', `/api/tasks/${task.id}`);
  assert.deepEqual(JSON.parse(detail.data.tags), ['前端', '紧急']);

  // 清空
  const cleared = await req('PATCH', `/api/tasks/${task.id}`, { version: patched.data.version, tags: [] });
  assert.equal(cleared.data.tags, '[]');

  // 非法：非数组 / 超 8 个 / 单条超长 → 400 VALIDATION
  const notArr = await req('PATCH', `/api/tasks/${task.id}`, { version: cleared.data.version, tags: 'a,b' });
  assert.equal(notArr.status, 400);
  assert.equal(notArr.data.error.code, 'VALIDATION');
  const tooMany = await req('PATCH', `/api/tasks/${task.id}`, { version: cleared.data.version, tags: ['1', '2', '3', '4', '5', '6', '7', '8', '9'] });
  assert.equal(tooMany.status, 400);
  const tooLong = await req('PATCH', `/api/tasks/${task.id}`, { version: cleared.data.version, tags: ['x'.repeat(21)] });
  assert.equal(tooLong.status, 400);
});

test('输入校验与 404', async () => {
  const bad = await req('POST', '/api/tasks', { project_id: 1, title: '' });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'VALIDATION');

  const missing = await req('GET', '/api/tasks/424242');
  assert.equal(missing.status, 404);

  const noRoute = await req('GET', '/api/nope');
  assert.equal(noRoute.status, 404);
});

test('评论接口 author 夹紧：外部不可伪造 system，只放行 user/agent', async () => {
  const t = (await req('POST', '/api/tasks', { project_id: 1, title: 'author 夹紧' })).data;
  const sys = await req('POST', `/api/tasks/${t.id}/comments`, { author: 'system', body: '伪造系统通知' });
  assert.equal(sys.status, 201);
  assert.equal(sys.data.author, 'user'); // 降级为 user
  const agent = await req('POST', `/api/tasks/${t.id}/comments`, { author: 'agent', body: '正常 agent 评论' });
  assert.equal(agent.data.author, 'agent');
  const dft = await req('POST', `/api/tasks/${t.id}/comments`, { body: '默认 author' });
  assert.equal(dft.data.author, 'user');
});

test('任务详情 ?compact=1：折叠评论（与 taskctl show --compact 同逻辑），缺省全量', async () => {
  const t = (await req('POST', '/api/tasks', { project_id: 1, title: 'compact 详情' })).data;
  await req('POST', `/api/tasks/${t.id}/comments`, { author: 'user', body: '用户需求' });
  await req('POST', `/api/tasks/${t.id}/comments`, { author: 'agent', body: `[runner] codex 正常结束，用时 3s` });
  await req('POST', `/api/tasks/${t.id}/comments`, { author: 'agent', body: '早期交付'.repeat(100) });
  await req('POST', `/api/tasks/${t.id}/comments`, { author: 'user', body: '打回重做' });
  await req('POST', `/api/tasks/${t.id}/comments`, { author: 'agent', body: '最新交付' });
  const full = await req('GET', `/api/tasks/${t.id}`);
  assert.equal(full.data.comments.length, 5); // 缺省全量
  const compact = await req('GET', `/api/tasks/${t.id}?compact=1`);
  const bodies = compact.data.comments.map((c) => c.body);
  assert.equal(bodies.length, 4); // [runner] 评论被剔除
  assert.ok(!bodies.some((b) => b.startsWith('[runner]')));
  assert.ok(bodies[1].includes('早期评论已折叠')); // 最新一轮之前的早期评论折叠
  assert.equal(bodies[2], '打回重做'); // 最新一轮完整保留
  assert.equal(bodies[3], '最新交付');
});

test('列表过滤', async () => {
  const { data: projects } = await req('GET', '/api/projects');
  const pid = projects[0].id;
  const all = await req('GET', `/api/tasks?project_id=${pid}`);
  assert.ok(all.data.length >= 1);
  const doneOnly = await req('GET', `/api/tasks?project_id=${pid}&status=done`);
  assert.ok(doneOnly.data.every((t) => t.status === 'done'));
});

test('列表过滤：project_id 逗号分隔多选', async () => {
  const p2 = (await req('POST', '/api/projects', { name: '多选测试项目' })).data;
  await req('POST', '/api/tasks', { project_id: p2.id, title: '多选项目任务' });
  const { data: projects } = await req('GET', '/api/projects');
  const ids = projects.map((p) => p.id);
  const multi = await req('GET', `/api/tasks?project_id=${ids.join(',')}`);
  assert.equal(multi.status, 200);
  const all = await req('GET', '/api/tasks?include_canceled=1');
  assert.equal(multi.data.length, all.data.length); // 选中全部项目 = 不过滤
  assert.ok(multi.data.some((t) => t.title === '多选项目任务'));
  const single = await req('GET', `/api/tasks?project_id=${p2.id}`);
  assert.ok(single.data.length >= 1);
  assert.ok(single.data.every((t) => t.project_id === p2.id));
});

test('TASKBOARD_TOKEN 认证（本机 Host 免认证）', async (t) => {
  process.env.TASKBOARD_TOKEN = 'test-secret';
  t.after(() => delete process.env.TASKBOARD_TOKEN);

  // 本机 Host（127.0.0.1）免 token
  const local = await req('GET', '/api/projects');
  assert.equal(local.status, 200);

  // 非本机 Host（模拟隧道域名）才校验 token
  const { get } = await import('node:http');
  const viaHost = (path, headers) => new Promise((resolve, reject) => {
    const r = get(base + path, { headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
  });
  const extHost = { host: 'xxx.trycloudflare.com' };
  assert.equal(await viaHost('/api/projects', extHost), 401);
  assert.equal(await viaHost('/api/projects', { ...extHost, authorization: 'Bearer test-secret' }), 200);
  assert.equal(await viaHost('/api/projects', { ...extHost, authorization: 'Bearer wrong' }), 401);
  assert.equal(await viaHost('/api/projects?token=test-secret', extHost), 200); // SSE 只能走 query
});

test('设置页保存的 access_token 参与认证（无需环境变量/重启）', async (t) => {
  t.after(async () => { await req('PATCH', '/api/settings', { access_token: null }); }); // 清理，别影响后续测试

  // 保存即生效
  const saved = await req('PATCH', '/api/settings', { access_token: 'settings-secret' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.access_token, 'settings-secret');

  const { get } = await import('node:http');
  const viaHost = (path, headers) => new Promise((resolve, reject) => {
    const r = get(base + path, { headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
  });
  const extHost = { host: 'xxx.trycloudflare.com' };
  assert.equal(await viaHost('/api/projects', extHost), 401);
  assert.equal(await viaHost('/api/projects', { ...extHost, authorization: 'Bearer settings-secret' }), 200);
  assert.equal(await viaHost('/api/projects?token=settings-secret', extHost), 200);

  // 空白字符串 → 400；null → 清除（外部 Host 恢复免认证）
  const bad = await req('PATCH', '/api/settings', { access_token: '   ' });
  assert.equal(bad.status, 400);
  const cleared = await req('PATCH', '/api/settings', { access_token: null });
  assert.equal(cleared.data.access_token, null);
  assert.equal(await viaHost('/api/projects', extHost), 200);
});

test('静态页面与 SSE 端点', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Taskpin/);

  const controller = new AbortController();
  const sse = await fetch(base + '/api/events', { signal: controller.signal });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type'), /text\/event-stream/);
  controller.abort();
});

test('项目编辑与任务详情中的项目信息', async () => {
  const { data: projects } = await req('GET', '/api/projects');
  const pid = projects[0].id;

  const updated = await req('PATCH', `/api/projects/${pid}`, { name: '主项目', paths: ['/tmp/a', '/tmp/b'] });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.data.paths, ['/tmp/a', '/tmp/b']);

  // 兼容旧的单 path 字段
  const compat = await req('PATCH', `/api/projects/${pid}`, { path: '/tmp/repo' });
  assert.deepEqual(compat.data.paths, ['/tmp/repo']);

  const cleared = await req('PATCH', `/api/projects/${pid}`, { path: null });
  assert.deepEqual(cleared.data.paths, []);

  const missing = await req('PATCH', '/api/projects/999', { name: 'x' });
  assert.equal(missing.status, 404);

  const created = await req('POST', '/api/tasks', { project_id: pid, title: '详情带项目' });
  const detail = await req('GET', `/api/tasks/${created.data.id}`);
  assert.equal(detail.data.project_name, '主项目');
  assert.deepEqual(detail.data.project_paths, []);
});

test('删除项目：仅限没有任何任务（含回收站），任务与评论级联删除', async () => {
  const p = (await req('POST', '/api/projects', { name: '待删项目' })).data;
  const t = (await req('POST', '/api/tasks', { project_id: p.id, title: '占用任务' })).data;
  await req('POST', `/api/tasks/${t.id}/comments`, { author: 'user', body: '评论' });

  const busy = await req('DELETE', `/api/projects/${p.id}`);
  assert.equal(busy.status, 422);
  assert.equal(busy.data.error.code, 'INVALID_TRANSITION');

  // 回收站中的任务也仍占项目，彻底删除后才能删项目
  await req('DELETE', `/api/tasks/${t.id}`);
  assert.equal((await req('DELETE', `/api/projects/${p.id}`)).status, 422);
  await req('DELETE', `/api/tasks/${t.id}/permanent`);
  const ok = await req('DELETE', `/api/projects/${p.id}`);
  assert.equal(ok.status, 200);
  const projects = await req('GET', '/api/projects');
  assert.ok(!projects.data.some((x) => x.id === p.id));
  const taskGone = await req('GET', `/api/tasks/${t.id}`);
  assert.equal(taskGone.status, 404);

  // 不存在 -> 404
  const missing = await req('DELETE', `/api/projects/${p.id}`);
  assert.equal(missing.status, 404);
});

test('settings：读取默认、局部更新、至少启用一个 Agent', async () => {
  // 默认全部启用
  const def = await req('GET', '/api/settings');
  assert.deepEqual(def.data.agents, ['codex', 'kimi', 'reasonix', 'dsh']);

  // 局部更新并持久化
  const patched = await req('PATCH', '/api/settings', { agents: ['kimi'] });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.data.agents, ['kimi']);
  const reread = await req('GET', '/api/settings');
  assert.deepEqual(reread.data.agents, ['kimi']);

  // 全停用 -> 400；未知 agent -> 400；未知 key -> 400
  const empty = await req('PATCH', '/api/settings', { agents: [] });
  assert.equal(empty.status, 400);
  const badAgent = await req('PATCH', '/api/settings', { agents: ['gpt'] });
  assert.equal(badAgent.status, 400);
  const badKey = await req('PATCH', '/api/settings', { theme: 'dark' });
  assert.equal(badKey.status, 400);

  // 非法请求不破坏已存配置
  const after = await req('GET', '/api/settings');
  assert.deepEqual(after.data.agents, ['kimi']);
  await req('PATCH', '/api/settings', { agents: ['codex', 'kimi', 'reasonix', 'dsh'] }); // 恢复默认

  // genispace_key：平台 key 校验（30-40 位字母数字）+ 存取 + 清空恢复自动发现
  const gk = await req('PATCH', '/api/settings', { genispace_key: 'A'.repeat(32) });
  assert.equal(gk.status, 200);
  assert.equal(gk.data.genispace_key, 'A'.repeat(32));
  assert.equal((await req('GET', '/api/settings')).data.genispace_key, 'A'.repeat(32));
  const badGk = await req('PATCH', '/api/settings', { genispace_key: 'bad-key!' });
  assert.equal(badGk.status, 400);
  const clearedGk = await req('PATCH', '/api/settings', { genispace_key: null });
  assert.equal(clearedGk.status, 200);
  assert.equal(clearedGk.data.genispace_key, null);

  // 执行 prompt 模板：内置默认值端点 + 覆盖/校验/恢复
  const defs = await req('GET', '/api/prompt-defaults');
  assert.ok(defs.data.new.includes('{{task_id}}') && defs.data.resume.includes('{{tctl}}'));
  // 开工确认铁律：开发类任务需用户明确说「开工」才动工（new/resume 模板都带）
  assert.ok(defs.data.new.includes('开工') && defs.data.resume.includes('开工'));
  assert.ok(defs.data.auto_claim.includes('taskctl list --status todo')); // 自动认领提示词
  assert.ok(defs.data.auto_claim.includes('HTML') && defs.data.auto_claim.includes('preview_url'));
  const badTpl = await req('PATCH', '/api/settings', { prompt_new: '没有占位符的模板' });
  assert.equal(badTpl.status, 400);
  const okTpl = await req('PATCH', '/api/settings', { prompt_new: '自定义 {{task_id}} 用 {{tctl}} 完成' });
  assert.equal(okTpl.status, 200);
  assert.equal(okTpl.data.prompt_new, '自定义 {{task_id}} 用 {{tctl}} 完成');
  const clearedTpl = await req('PATCH', '/api/settings', { prompt_new: null });
  assert.equal(clearedTpl.data.prompt_new, null); // 恢复内置默认

  // 完成通知 webhook：默认 null；非法 URL -> 400；合法保存；null 清除
  const defHook = await req('GET', '/api/settings');
  assert.equal(defHook.data.notify_webhook, null);
  const badHook = await req('PATCH', '/api/settings', { notify_webhook: 'not-a-url' });
  assert.equal(badHook.status, 400);
  const okHook = await req('PATCH', '/api/settings', { notify_webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc' });
  assert.equal(okHook.status, 200);
  assert.equal(okHook.data.notify_webhook, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc');
  const clearedHook = await req('PATCH', '/api/settings', { notify_webhook: null });
  assert.equal(clearedHook.data.notify_webhook, null);
});

test('执行完成通知：进程退出后向配置的 webhook POST 文本消息', async () => {
  const { EventEmitter } = await import('node:events');
  const { createServer } = await import('node:http');
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 50000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  // 本地 webhook 接收端，记录收到的消息体
  const received = [];
  const hookSrv = createServer((rq2, rs) => {
    let body = '';
    rq2.on('data', (c) => { body += c; });
    rq2.on('end', () => { received.push(JSON.parse(body)); rs.end('{"errcode":0}'); });
  });
  await new Promise((r) => hookSrv.listen(0, '127.0.0.1', r));
  const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/webhook`;

  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    const tmpMain = mkdtempSync(join(tmpdir(), 'tb-notify-'));
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });

    // 未配置 webhook：执行完成不发送任何通知
    const t1 = await rq('POST', '/api/tasks', { project_id: 1, title: '无通知任务' });
    await rq('POST', `/api/tasks/${t1.data.id}/execute`, { agent: 'codex' });
    procs[0].proc.emit('exit', 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(received.length, 0);

    // 配置 webhook：执行完成后收到企业微信格式的文本消息
    await rq('PATCH', '/api/settings', { notify_webhook: hookUrl });
    const t2 = await rq('POST', '/api/tasks', { project_id: 1, title: '有通知任务' });
    await rq('POST', `/api/tasks/${t2.data.id}/execute`, { agent: 'codex' });
    procs[1].proc.stdout.emit('data', '做完了，结果一切正常');
    procs[1].proc.emit('exit', 0);
    for (let i = 0; i < 50 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(received.length, 1);
    assert.equal(received[0].msgtype, 'text');
    assert.ok(received[0].text.content.includes(`#${t2.data.id}`));
    assert.ok(received[0].text.content.includes('有通知任务'));
    assert.ok(received[0].text.content.includes('正常结束'));
    assert.ok(received[0].text.content.includes('做完了，结果一切正常'));

    // 异常退出同样通知，状态文案带退出码
    const t3 = await rq('POST', '/api/tasks', { project_id: 1, title: '失败任务' });
    await rq('POST', `/api/tasks/${t3.data.id}/execute`, { agent: 'codex' });
    procs[2].proc.emit('exit', 2);
    for (let i = 0; i < 50 && received.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(received.length, 2);
    assert.ok(received[1].text.content.includes('异常退出（码 2）'));
  } finally {
    srv.close();
    hookSrv.close();
  }
});

test('agent-options：各 agent 的模型/思考/权限由后端下发（模型读各家 CLI 本地配置）', async () => {
  const r = await req('GET', '/api/agent-options');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.codex.efforts, ['low', 'medium', 'high', 'xhigh']); // codex 多一个 xhigh（0.177 实测生效）
  assert.deepEqual(r.data.codex.permissions, ['workspace-write', 'danger-full-access', 'approve-for-me', 'yolo']); // read-only 不可用：只读沙箱无法写回看板
  assert.deepEqual(r.data.kimi.efforts, []); // kimi 思考/权限不生效
  assert.deepEqual(r.data.kimi.permissions, []);
  assert.deepEqual(r.data.reasonix.efforts, ['low', 'medium', 'high']);
  assert.ok(r.data.reasonix.permissions.includes('bypassPermissions'));
  assert.ok(r.data.reasonix.permissions.includes('yolo')); // YOLO = bypassPermissions 的显式别名
  assert.deepEqual(r.data.dsh.efforts, []); // dsh headless 无 model/effort 参数（模型在 dsh 设置里配）
  assert.deepEqual(r.data.dsh.permissions, ['read-only', 'workspace-write', 'danger-full-access', 'yolo']); // 经 DSH_PERMISSION_MODE 下发
  // 模型清单读本机 CLI 配置（测试环境可能没有这些文件，只断言结构）：{id,label} 数组 + defaultModel
  for (const agent of ['codex', 'kimi', 'reasonix', 'dsh']) {
    assert.ok(Array.isArray(r.data[agent].models));
    for (const mo of r.data[agent].models) {
      assert.equal(typeof mo.id, 'string');
      assert.equal(typeof mo.label, 'string');
    }
    assert.ok(r.data[agent].defaultModel === null || typeof r.data[agent].defaultModel === 'string');
  }
});

test('回收站 API：任意非执行中状态移入、恢复、批量彻底删除与清空', async () => {
  const mk = async (title) => (await req('POST', '/api/tasks', { project_id: 1, title })).data;
  const t1 = await mk('待删1');
  const t2 = await mk('待删2');
  const t3 = await mk('待删3');
  await req('POST', `/api/tasks/${t1.id}/comments`, { body: '回收站里保留这条评论' });

  const del = await req('DELETE', `/api/tasks/${t1.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.data.trashed, 1);
  const trashedDetail = await req('GET', `/api/tasks/${t1.id}`);
  assert.equal(trashedDetail.status, 200);
  assert.equal(trashedDetail.data.status, 'todo');
  assert.ok(trashedDetail.data.deleted_at);
  assert.equal(trashedDetail.data.comments.at(-1).body, '回收站里保留这条评论');
  assert.ok(!(await req('GET', '/api/tasks')).data.some((t) => t.id === t1.id));
  assert.ok((await req('GET', '/api/tasks/trash')).data.some((t) => t.id === t1.id));

  const locked = await req('PATCH', `/api/tasks/${t1.id}`, { version: trashedDetail.data.version, title: '禁止修改' });
  assert.equal(locked.status, 409);
  assert.equal(locked.data.error.code, 'TASK_DELETED');
  assert.equal((await req('DELETE', `/api/tasks/${t1.id}/permanent`)).status, 200);
  assert.equal((await req('GET', `/api/tasks/${t1.id}`)).status, 404);

  const restoredFirst = await req('DELETE', `/api/tasks/${t2.id}`);
  assert.equal(restoredFirst.data.trashed, 1);
  const restored = await req('POST', `/api/tasks/${t2.id}/restore`);
  assert.equal(restored.status, 200);
  assert.equal(restored.data.restored, 1);
  assert.equal((await req('GET', `/api/tasks/${t2.id}`)).data.status, 'todo');
  assert.equal((await req('DELETE', `/api/tasks/${t2.id}/permanent`)).status, 422); // 正常任务不能绕过回收站硬删

  const batch = await req('POST', '/api/tasks/batch-delete', { ids: [t2.id, t3.id] });
  assert.equal(batch.data.trashed, 2);
  const batchRestore = await req('POST', '/api/tasks/batch-restore', { ids: [t2.id, t3.id] });
  assert.equal(batchRestore.data.restored, 2);
  await req('POST', '/api/tasks/batch-delete', { ids: [t2.id, t3.id] });
  const purged = await req('POST', '/api/tasks/batch-purge', { ids: [t2.id] });
  assert.equal(purged.data.deleted, 1);
  assert.equal((await req('GET', `/api/tasks/${t2.id}`)).status, 404);
  assert.equal((await req('GET', `/api/tasks/${t3.id}`)).status, 200);
  const bad = await req('POST', '/api/tasks/batch-delete', { ids: [] });
  assert.equal(bad.status, 400);

  const t4 = await mk('待删4');
  const t5 = await mk('待删5');
  await req('POST', '/api/tasks/batch-delete', { ids: [t4.id, t5.id] });
  const empty = await req('POST', '/api/tasks/trash-empty');
  assert.equal(empty.data.deleted, 3); // t3、t4、t5
  assert.deepEqual((await req('GET', '/api/tasks/trash')).data, []);
  assert.deepEqual((await req('POST', '/api/tasks/trash-empty')).data, { deleted: 0 });
});

test('归档 API：仅完成可归档、批量原子回滚、默认隐藏、恢复与回收站独立', async () => {
  const { EventEmitter } = await import('node:events');
  const root = mkdtempSync(join(tmpdir(), 'tb-api-archive-'));
  const attachmentsRoot = join(root, 'attachments');
  const docsRoot = join(root, 'documents');
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 76000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const app = createApp({
    dbPath: ':memory:',
    attachmentsDir: attachmentsRoot,
    documentsDir: docsRoot,
    spawnFn: fakeSpawn,
  });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const complete = async (title) => {
    const task = (await rq('POST', '/api/tasks', { project_id: 1, title })).data;
    const claimed = (await rq('POST', `/api/tasks/${task.id}/claim`)).data;
    const review = (await rq('PATCH', `/api/tasks/${task.id}`, { version: claimed.version, status: 'in_review' })).data;
    return (await rq('PATCH', `/api/tasks/${task.id}`, { version: review.version, status: 'done', by: 'user' })).data;
  };
  try {
    await rq('PATCH', '/api/projects/1', { main_dir: root });
    const done1 = await complete('归档任务一');
    const done2 = await complete('归档任务二');
    const pending = (await rq('POST', '/api/tasks', { project_id: 1, title: '未完成任务' })).data;

    writeFileSync(join(root, 'archive-report.md'), '# 历史交付\n');
    const doc = (await rq('POST', `/api/tasks/${done1.id}/documents`, {
      path: join(root, 'archive-report.md'),
      title: '归档交付',
    })).data;

    // 批量中混入未完成任务：整批失败，前面已处理的完成任务也必须回滚
    const rejected = await rq('POST', '/api/tasks/batch-archive', { ids: [done1.id, pending.id] });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.data.error.code, 'INVALID_TRANSITION');
    assert.equal((await rq('GET', `/api/tasks/${done1.id}`)).data.archived_at, null);

    const archived = await rq('POST', '/api/tasks/batch-archive', { ids: [done1.id, done2.id] });
    assert.equal(archived.status, 200);
    assert.deepEqual(archived.data, { archived: 2 });
    const archiveList = (await rq('GET', '/api/tasks/archive')).data;
    assert.deepEqual(archiveList.map((t) => t.id).sort((a, b) => a - b), [done1.id, done2.id].sort((a, b) => a - b));
    const visible = (await rq('GET', '/api/tasks?include_canceled=1')).data;
    assert.ok(!visible.some((t) => t.id === done1.id || t.id === done2.id));

    // 归档任务的详情、评论、附件、文档快照仍可查看；全局文档库默认隐藏
    const detail = (await rq('GET', `/api/tasks/${done1.id}`)).data;
    assert.equal(detail.status, 'done');
    assert.ok(detail.archived_at);
    assert.equal(detail.documents[0].id, doc.id);
    assert.equal((await rq('GET', '/api/documents?project_id=1')).data.some((d) => d.id === doc.id), false);

    // 业务写入口一律拒绝；执行在认领/流转/spawn 之前拦截
    const update = await rq('PATCH', `/api/tasks/${done1.id}`, { version: detail.version, title: '禁止修改' });
    assert.equal(update.status, 409);
    assert.equal(update.data.error.code, 'TASK_ARCHIVED');
    const claim = await rq('POST', `/api/tasks/${done1.id}/claim`);
    assert.equal(claim.status, 409);
    assert.equal(claim.data.error.code, 'TASK_ARCHIVED');
    const execute = await rq('POST', `/api/tasks/${done1.id}/execute`, { agent: 'codex' });
    assert.equal(execute.status, 409);
    assert.equal(execute.data.error.code, 'TASK_ARCHIVED');
    assert.equal(procs.length, 0);

    // 评论附件在写盘前拒绝，不能留下没有评论引用的孤儿文件
    const comment = await rq('POST', `/api/tasks/${done1.id}/comments`, {
      body: '归档后不能评论',
      images: [{ name: 'pixel.png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
    });
    assert.equal(comment.status, 409);
    assert.equal(comment.data.error.code, 'TASK_ARCHIVED');
    assert.equal(existsSync(join(attachmentsRoot, String(done1.id))), false);

    writeFileSync(join(root, 'archive-report.md'), '# 禁止新增版本\n');
    const register = await rq('POST', `/api/tasks/${done1.id}/documents`, { path: join(root, 'archive-report.md') });
    assert.equal(register.status, 409);
    assert.equal(register.data.error.code, 'TASK_ARCHIVED');
    assert.equal((await rq('GET', `/api/tasks/${done1.id}`)).data.documents[0].versions.length, 1);

    // 单个恢复；批量恢复。恢复后仍是已完成，并回到主看板
    const unarchiveOne = await rq('POST', `/api/tasks/${done1.id}/unarchive`);
    assert.equal(unarchiveOne.status, 200);
    assert.deepEqual(unarchiveOne.data, { unarchived: 1 });
    const restoredOne = (await rq('GET', `/api/tasks/${done1.id}`)).data;
    assert.equal(restoredOne.archived_at, null);
    assert.equal(restoredOne.status, 'done');
    assert.ok((await rq('GET', '/api/tasks?include_canceled=1')).data.some((t) => t.id === done1.id));
    const unarchiveMany = await rq('POST', '/api/tasks/batch-unarchive', { ids: [done2.id] });
    assert.deepEqual(unarchiveMany.data, { unarchived: 1 });

    // 归档与回收站独立：归档任务可移入回收站，恢复后仍归档，再取消归档回主看板
    await rq('POST', `/api/tasks/${done1.id}/archive`);
    const trashed = await rq('DELETE', `/api/tasks/${done1.id}`);
    assert.equal(trashed.status, 200);
    assert.equal((await rq('GET', '/api/tasks/archive')).data.some((t) => t.id === done1.id), false);
    assert.ok((await rq('GET', '/api/tasks/trash')).data.some((t) => t.id === done1.id));
    await rq('POST', `/api/tasks/${done1.id}/restore`);
    assert.ok((await rq('GET', `/api/tasks/${done1.id}`)).data.archived_at);
    await rq('POST', `/api/tasks/${done1.id}/unarchive`);
    const final = (await rq('GET', `/api/tasks/${done1.id}`)).data;
    assert.equal(final.archived_at, null);
    assert.equal(final.status, 'done');
  } finally {
    srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('彻底删除：回收站保留附件与文档快照，永久删除后清理文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tb-purge-files-'));
  const attachmentsRoot = join(root, 'attachments');
  const docsRoot = join(root, 'documents');
  const app = createApp({ dbPath: join(root, 'taskboard.sqlite'), attachmentsDir: attachmentsRoot, documentsDir: docsRoot });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    await rq('PATCH', '/api/projects/1', { main_dir: root });
    const task = (await rq('POST', '/api/tasks', { project_id: 1, title: '清理快照与附件' })).data;
    writeFileSync(join(root, 'delivery.md'), '# 交付\n');
    const doc = (await rq('POST', `/api/tasks/${task.id}/documents`, { path: join(root, 'delivery.md') })).data;
    await rq('POST', `/api/tasks/${task.id}/comments`, {
      body: '附图',
      images: [{ name: 'pixel.png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
    });
    const snapshotDir = join(docsRoot, String(task.id));
    const attachmentDir = join(attachmentsRoot, String(task.id));
    assert.ok(existsSync(join(snapshotDir, String(doc.id), 'v1.md')));
    assert.ok(existsSync(attachmentDir));

    await rq('DELETE', `/api/tasks/${task.id}`);
    assert.ok(existsSync(snapshotDir));
    assert.ok(existsSync(attachmentDir));
    await rq('DELETE', `/api/tasks/${task.id}/permanent`);
    assert.ok(!existsSync(snapshotDir));
    assert.ok(!existsSync(attachmentDir));
  } finally {
    srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('execute：启动、查重、停止、退出写评论', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 40000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const kimiHome = mkdtempSync(join(tmpdir(), 'tb-exec-kimi-'));
  let tmpMain;
  const mockKimiSession = (id, createdAt = Date.now()) => {
    const dir = join(kimiHome, 'sessions', 'wd_test', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ cwd: tmpMain, createdAt }));
  };
  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn, kimiHome });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    // 主目录隔离到临时目录，避免测试在用户目录下建文件夹
    tmpMain = mkdtempSync(join(tmpdir(), 'tb-exec-'));
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });

    const created = await rq('POST', '/api/tasks', { project_id: 1, title: '执行任务' });
    const tid = created.data.id;

    // 未知 agent -> 400
    const bad = await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'gpt' });
    assert.equal(bad.status, 400);

    // codex read-only 沙箱无法写回看板 -> 400 拒绝（在认领/流转前拦截，不留残留）
    const ro = await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'codex', permission: 'read-only' });
    assert.equal(ro.status, 400);
    assert.equal(ro.data.error.code, 'VALIDATION');

    // 启动 codex -> 202，默认工作区可写沙箱
    const started = await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'codex' });
    assert.equal(started.status, 202);
    assert.equal(started.data.agent, 'codex');
    assert.equal(procs[0].cmd, 'codex');
    assert.ok(procs[0].args.includes('exec'));
    assert.equal(procs[0].args[procs[0].args.indexOf('-s') + 1], 'workspace-write');
    assert.equal(procs[0].opts.cwd, tmpMain); // 工作目录 = 项目主目录

    // prompt：规则/记忆路径指向 .taskpin/，且注入了「项目记忆」节（最近全文 + 检索命中，替代全量读文件）
    const prompt0 = procs[0].args[procs[0].args.length - 1];
    assert.ok(prompt0.includes('.taskpin/TASKBOARD_RULES.md'));
    assert.ok(prompt0.includes('项目记忆'));
    assert.ok(prompt0.includes('memory search'));
    assert.ok(prompt0.includes('HTML') && prompt0.includes('preview_url')); // HTML 产物必须登记并附直链

    // 执行即流转：任务自动进「进行中」（自动认领），卡片位置反映后台执行
    const afterExec = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(afterExec.data.status, 'in_progress');

    // 活跃执行不能移入回收站（包括状态尚未流转时也不能靠状态绕过）
    const deleteRunning = await rq('DELETE', `/api/tasks/${tid}`);
    assert.equal(deleteRunning.status, 409);
    assert.equal(deleteRunning.data.error.code, 'RUN_IN_PROGRESS');

    // runs 列表 + 重复启动 -> 409
    const runs = await rq('GET', '/api/runs');
    assert.equal(runs.data.length, 1);
    assert.equal(runs.data[0].task_id, tid);
    const dup = await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.error.code, 'RUN_IN_PROGRESS');

    // 进程退出 -> 自动写评论并清空 runs；任务仍停在「进行中」则放回「待规划」
    procs[0].proc.emit('exit', 0);
    const detail = await rq('GET', `/api/tasks/${tid}`);
    assert.ok(detail.data.comments.some((c) => c.body.includes('[runner] codex 正常结束')));
    assert.equal(detail.data.status, 'backlog'); // 进程退出但未流转 -> 回待规划
    assert.ok(detail.data.comments.some((c) => c.body.includes('执行进程已退出')));
    assert.equal((await rq('GET', '/api/runs')).data.length, 0);

    // 停止运行中的 agent：任务回到「待规划」
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    // Windows 下 runner 会用 ~/.kimi-code/bin/kimi.exe 兜底
    assert.ok(procs[1].cmd === 'kimi' || /[\\/]kimi\.exe$/.test(procs[1].cmd), `unexpected kimi cmd: ${procs[1].cmd}`);
    const stop = await rq('DELETE', `/api/tasks/${tid}/run`);
    assert.equal(stop.status, 200);
    assert.ok(procs[1].proc.killed);
    assert.equal((await rq('GET', '/api/runs')).data.length, 0);
    const afterStop = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(afterStop.data.status, 'backlog'); // 暂停执行 -> 回待规划
    assert.ok(afterStop.data.comments.some((c) => c.body.includes('已停止执行')));
    assert.equal(afterStop.data.comments.find((c) => c.body.includes('已停止执行')).author, 'system');
    const stopAgain = await rq('DELETE', `/api/tasks/${tid}/run`);
    assert.equal(stopAgain.status, 404);

    // 指定模型/思考/权限参数（codex）
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'codex', model: 'gpt-x', effort: 'high', permission: 'danger-full-access' });
    const cargs = procs[2].args;
    assert.ok(cargs.includes('-m') && cargs.includes('gpt-x'));
    assert.ok(cargs.includes('model_reasoning_effort=high'));
    assert.equal(cargs[cargs.indexOf('-s') + 1], 'danger-full-access');
    procs[2].proc.emit('exit', 0);

    // 按任务记忆本次执行选项：exec_opts 落库（执行弹框回填 + 卡片展示）
    const afterOpts = await rq('GET', `/api/tasks/${tid}`);
    const execOpts = JSON.parse(afterOpts.data.exec_opts);
    assert.equal(execOpts.agent, 'codex');
    assert.equal(execOpts.model, 'gpt-x');
    assert.equal(execOpts.effort, 'high');
    assert.equal(execOpts.permission, 'danger-full-access');

    // kimi：此版本 -p 不能与 --auto/-y 组合，固定为 kimi -p（permission 仅 codex 生效）
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi', permission: 'yolo' });
    assert.ok(procs[3].args.includes('-p'));
    assert.ok(!procs[3].args.includes('--auto') && !procs[3].args.includes('-y'));
    procs[3].proc.emit('exit', 0);

    // 会话续跑：捕获 codex 会话 id 存库（--json 事件流首行 thread.started），非 todo 状态再执行时用 resume 恢复原会话
    const t3 = await rq('POST', '/api/tasks', { project_id: 1, title: '续跑任务' });
    const t3id = t3.data.id;
    const sid = '019fcf7b-f714-7aa1-b271-d4925b680615';
    await rq('POST', `/api/tasks/${t3id}/execute`, { agent: 'codex' });
    procs[4].proc.stdout.emit('data', Buffer.from(`{"type":"thread.started","thread_id":"${sid}"}\n`));
    procs[4].proc.emit('exit', 0);
    const afterCap = await rq('GET', `/api/tasks/${t3id}`);
    assert.equal(afterCap.data.thread_id, `codex:${sid}`); // thread_id 带 agent 前缀

    // 同 agent 再次执行 → resume 原会话（执行已自动把任务认领进 in_progress）
    await rq('PATCH', `/api/tasks/${t3id}`, { version: afterCap.data.version, status: 'in_progress' });
    await rq('POST', `/api/tasks/${t3id}/execute`, { agent: 'codex' });
    const rargs = procs[5].args;
    assert.ok(rargs.includes('resume') && rargs.includes(sid));
    assert.ok(!rargs.includes('-s')); // resume 子命令无沙箱参数
    procs[5].proc.emit('exit', 0);

    // 跨 agent：上次是 codex，这次 kimi → 无法续跑，开新会话（靠评论继承记忆）
    const ksid = 'session_3e124846-d732-43c4-9ff5-f9c835778467';
    const oldKsid = 'session_deadc0de-0000-0000-0000-00000000ffff';
    await rq('POST', `/api/tasks/${t3id}/execute`, { agent: 'kimi' });
    assert.ok(!procs[6].args.includes('-S')); // kimi 不续 codex 的会话
    mockKimiSession(oldKsid, Date.now() - 100_000);
    mockKimiSession(ksid);
    // 工具输出里的旧 resume 行不参与会话识别；真实会话由本轮 state.json 定位
    procs[6].proc.stdout.emit('data', Buffer.from(`To resume this session: kimi -r ${oldKsid}\n`));
    procs[6].proc.stdout.emit('data', Buffer.from(`To resume this session: kimi -r ${ksid}\n`));
    procs[6].proc.emit('exit', 0);
    const afterK = await rq('GET', `/api/tasks/${t3id}`);
    assert.equal(afterK.data.thread_id, `kimi:${ksid}`);

    // 同 agent（kimi）→ 续跑 -S
    await rq('POST', `/api/tasks/${t3id}/execute`, { agent: 'kimi' });
    assert.ok(procs[7].args.includes('-S') && procs[7].args.includes(ksid));
    procs[7].proc.emit('exit', 0);

    // 跨 agent（codex 接 kimi）→ 新会话，不带 resume
    await rq('POST', `/api/tasks/${t3id}/execute`, { agent: 'codex' });
    assert.ok(!procs[8].args.includes('resume'));
    procs[8].proc.emit('exit', 0);

    // reasonix：run 子命令 + 沙箱名映射到 permission-mode + stream-json 事件流输出
    const rxHome = mkdtempSync(join(tmpdir(), 'tb-rxhome-'));
    process.env.REASONIX_HOME = rxHome; // 隔离会话文件查找，不碰真实 Reasonix home
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'reasonix', model: 'deepseek-pro', effort: 'high', permission: 'danger-full-access' });
    assert.equal(procs[9].cmd, 'reasonix');
    const xargs = procs[9].args;
    assert.ok(xargs.includes('run'));
    assert.equal(xargs[xargs.indexOf('--permission-mode') + 1], 'bypassPermissions'); // danger-full-access 映射
    assert.equal(xargs[xargs.indexOf('--model') + 1], 'deepseek-pro');
    assert.equal(xargs[xargs.indexOf('--effort') + 1], 'high');
    assert.ok(xargs.includes('--output-format') && xargs.includes('stream-json')); // 事件流：执行过程可见
    assert.ok(!xargs.includes('--resume')); // todo 状态开新会话
    // 模拟 stream-json 输出：过程事件行（message/tool_dispatch/tool_result）+ 末尾结果行。
    // 捕获 session_id，定位会话文件后写 thread_id，评论提取 result 文本。
    // 附带真实事故场景：结果行 subtype:success 但进程退出码为 1（reasonix 误报），
    // 应以结果行为准记「正常结束」，不打 last_run 异常标记
    const rsid = '20260805-120000.000000000-deepseek-v4-flash';
    const rsessDir = join(rxHome, 'projects', '-x', 'sessions');
    mkdirSync(rsessDir, { recursive: true });
    const rsessFile = join(rsessDir, `${rsid}.jsonl`);
    writeFileSync(rsessFile, '{}\n');
    procs[9].proc.stdout.emit('data', Buffer.from(
      '{"kind":"turn_started"}\n'
      + '{"kind":"tool_dispatch","tool":{"id":"c1","name":"bash","args":"{\\"command\\": \\"echo hi\\"}","readOnly":false}}\n'
      + '{"kind":"tool_result","tool":{"id":"c1","name":"bash","output":"hi\\n","durationMs":40}}\n'
      + '{"kind":"message","text":"执行完成"}\n'
      + `{"type":"result","subtype":"success","is_error":false,"result":"搞定了","session_id":"${rsid}"}\n`,
    ));
    procs[9].proc.emit('exit', 1);
    const afterRx = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(afterRx.data.thread_id, `reasonix:${rsessFile}`); // 存的是会话文件完整路径
    assert.ok(afterRx.data.comments.some((c) => c.body.includes('搞定了') && !c.body.includes('"session_id"')));
    assert.ok(afterRx.data.comments.some((c) => c.body.includes('正常结束') && c.body.includes('忽略进程退出码 1')));
    assert.equal(afterRx.data.last_run, null); // 成功不打异常退出标记

    // 同 agent 续跑：--resume 传会话文件完整路径；权限默认映射 auto
    await rq('PATCH', `/api/tasks/${tid}`, { version: afterRx.data.version, status: 'in_progress' });
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'reasonix' });
    const xargs2 = procs[10].args;
    assert.equal(xargs2[xargs2.indexOf('--resume') + 1], rsessFile);
    assert.equal(xargs2[xargs2.indexOf('--permission-mode') + 1], 'auto');
    procs[10].proc.emit('exit', 0);
    delete process.env.REASONIX_HOME;
    rmSync(rxHome, { recursive: true, force: true });

    // dsh（DeepSeek Harness）：headless 一次性执行；权限经 DSH_PERMISSION_MODE 环境变量下发
    // （yolo → danger-full-access）；prompt 末尾带 taskboard 工具提示；headless 不输出会话 id
    // → 不更新 thread_id（保持上一家 reasonix 的），再执行开新会话
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'dsh', permission: 'yolo' });
    assert.equal(procs[11].cmd, 'dsh');
    assert.deepEqual(procs[11].args.slice(0, 2), ['--profile', 'headless']);
    assert.equal(procs[11].opts.env.DSH_PERMISSION_MODE, 'danger-full-access');
    assert.ok(procs[11].args[2].includes('taskboard_show'));
    assert.ok(procs[11].args[2].includes('taskboard_memory_search'));
    assert.ok(procs[11].args[2].includes('[memory-check]'));
    assert.ok(!procs[11].args[2].includes('taskctl memory search')); // dsh 沙箱改走插件工具
    assert.ok(procs[11].args[2].includes('taskboard_update')); // qa/merge 写回描述靠它
    assert.ok(!procs[11].args.includes('--resume'));
    procs[11].proc.stdout.emit('data', Buffer.from('完成了\n'));
    procs[11].proc.emit('exit', 0);
    const afterDsh = await rq('GET', `/api/tasks/${tid}`);
    assert.ok(afterDsh.data.comments.some((c) => c.body.includes('[runner] dsh 正常结束')));
    assert.ok(afterDsh.data.thread_id.startsWith('reasonix:')); // dsh 无会话 id 可存，不覆盖

    // dsh 权限默认值与映射：workspace-write 默认；codex 沙箱名原样透传
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'dsh' });
    assert.equal(procs[12].opts.env.DSH_PERMISSION_MODE, 'workspace-write');
    procs[12].proc.emit('exit', 0);

    rmSync(tmpMain, { recursive: true, force: true });
    rmSync(kimiHome, { recursive: true, force: true });

    // 新建不能落在 done（必须走验收流程）
    const asDone = await rq('POST', '/api/tasks', { project_id: 1, title: 'x', status: 'done' });
    assert.equal(asDone.status, 400);

    // 终态任务不可执行 -> 422
    const t2 = await rq('POST', '/api/tasks', { project_id: 1, title: '取消任务' });
    await rq('PATCH', `/api/tasks/${t2.data.id}`, { version: 1, status: 'canceled' });
    const execCanceled = await rq('POST', `/api/tasks/${t2.data.id}/execute`, { agent: 'codex' });
    assert.equal(execCanceled.status, 422);

    // 设置页停用 kimi 后，执行被拒 -> 403 AGENT_DISABLED
    const disabled = await rq('PATCH', '/api/settings', { agents: ['codex', 'reasonix'] });
    assert.equal(disabled.status, 200);
    assert.deepEqual(disabled.data.agents, ['codex', 'reasonix']);
    const execDisabled = await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    assert.equal(execDisabled.status, 403);
    assert.equal(execDisabled.data.error.code, 'AGENT_DISABLED');
    await rq('PATCH', '/api/settings', { agents: ['codex', 'kimi', 'reasonix', 'dsh'] }); // 恢复

    // prompt 模板覆盖：spawn 的 prompt 使用自定义模板并渲染占位符
    await rq('PATCH', '/api/settings', { prompt_new: 'CUSTOM-TPL 任务#{{task_id}} CLI={{tctl}} 范围：{{scope}}' });
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    const kprompt = procs[13].args[procs[13].args.indexOf('-p') + 1];
    assert.ok(kprompt.startsWith('CUSTOM-TPL'));
    assert.ok(kprompt.includes(`任务#${tid}`) && !kprompt.includes('{{task_id}}'));
    procs[13].proc.emit('exit', 0);
    await rq('PATCH', '/api/settings', { prompt_new: null }); // 恢复默认

    // 问答模式：状态不动、用 qa 模板；仅 待规划/待办/阻塞 可发起
    const qa1 = await rq('POST', '/api/tasks', { project_id: 1, title: '问答任务', status: 'backlog' });
    const qid = qa1.data.id;
    const qaStart = await rq('POST', `/api/tasks/${qid}/execute`, { agent: 'kimi', mode: 'qa' });
    assert.equal(qaStart.status, 202);
    assert.ok(qaStart.data.mode.includes('问答'));
    const qprompt = procs[14].args[procs[14].args.indexOf('-p') + 1];
    assert.ok(qprompt.includes('只讨论不实现'));
    procs[14].proc.emit('exit', 0);
    const qaAfter = await rq('GET', `/api/tasks/${qid}`);
    assert.equal(qaAfter.data.status, 'backlog'); // 问答不自动流转状态

    // 问答模板覆盖 + 占位符校验
    const badTpl = await rq('PATCH', '/api/settings', { prompt_qa: '没有占位符的模板' });
    assert.equal(badTpl.status, 400);
    await rq('PATCH', '/api/settings', { prompt_qa: 'QA-TPL #{{task_id}} {{tctl}}' });
    await rq('POST', `/api/tasks/${qid}/execute`, { agent: 'kimi', mode: 'qa' });
    assert.ok(procs[15].args[procs[15].args.indexOf('-p') + 1].startsWith('QA-TPL'));
    procs[15].proc.emit('exit', 0);
    await rq('PATCH', '/api/settings', { prompt_qa: null });

    // 进行中不能发起问答 -> 422（手动 PATCH 到 in_progress，无活动 run）；未知 mode -> 400
    let tidNow = await rq('GET', `/api/tasks/${tid}`);
    await rq('PATCH', `/api/tasks/${tid}`, { version: tidNow.data.version, status: 'todo' });
    tidNow = await rq('GET', `/api/tasks/${tid}`);
    await rq('PATCH', `/api/tasks/${tid}`, { version: tidNow.data.version, status: 'in_progress' });
    const qaBadStatus = await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi', mode: 'qa' });
    assert.equal(qaBadStatus.status, 422);
    tidNow = await rq('GET', `/api/tasks/${tid}`);
    await rq('PATCH', `/api/tasks/${tid}`, { version: tidNow.data.version, status: 'backlog' }); // 还原
    const badMode = await rq('POST', `/api/tasks/${qid}/execute`, { agent: 'kimi', mode: 'chat' });
    assert.equal(badMode.status, 400);

    // prompt-defaults 暴露 qa 模板
    const defs = await rq('GET', '/api/prompt-defaults');
    assert.ok(defs.data.qa.includes('只讨论不实现'));

    // YOLO 模式：codex 跳过审批+无沙箱（与 -s/--add-dir 互斥）；reasonix 映射 bypassPermissions
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'codex', permission: 'yolo' });
    const yargs = procs[16].args;
    assert.ok(yargs.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(!yargs.includes('-s') && !yargs.includes('--add-dir'));
    procs[16].proc.emit('exit', 0);
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'reasonix', permission: 'yolo' });
    const ryargs = procs[17].args;
    assert.equal(ryargs[ryargs.indexOf('--permission-mode') + 1], 'bypassPermissions');
    procs[17].proc.emit('exit', 0);

    // #315 回归：新 Kimi 会话的工具输出带出 #306 的旧 resume 行，手动停止没有自己的最终横幅；
    // 必须按本轮 state.json 保存 b774 会话，不能把 6db 旧会话串到本任务
    const stopped = await rq('POST', '/api/tasks', { project_id: 1, title: '停止时不串会话' });
    const stoppedId = stopped.data.id;
    await rq('POST', `/api/tasks/${stoppedId}/execute`, { agent: 'kimi' });
    const stoppedSid = 'session_b77480ea-ec8c-4a1e-a00b-664830ad15fb';
    const otherTaskSid = 'session_6db167b9-54fb-4aaf-8972-0c1e5130f4bf';
    mockKimiSession(otherTaskSid, Date.now() - 100_000);
    mockKimiSession(stoppedSid);
    procs[18].proc.stdout.emit('data', Buffer.from(`To resume this session: kimi -r ${otherTaskSid}\n`));
    await rq('DELETE', `/api/tasks/${stoppedId}/run`);
    const stoppedDetail = await rq('GET', `/api/tasks/${stoppedId}`);
    assert.equal(stoppedDetail.data.thread_id, `kimi:${stoppedSid}`);
    assert.notEqual(stoppedDetail.data.thread_id, `kimi:${otherTaskSid}`);

    // approve-for-me：codex 自动评审档（内部 workspace-write 沙箱，可与 --add-dir 组合）；xhigh 思考档经 -c 下发并记忆
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'codex', permission: 'approve-for-me', effort: 'xhigh' });
    const aargs = procs[19].args;
    assert.ok(aargs.includes('--approve-for-me'));
    assert.ok(!aargs.includes('-s') && !aargs.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(aargs.includes('--add-dir'));
    assert.ok(aargs.includes('model_reasoning_effort=xhigh'));
    procs[19].proc.emit('exit', 0);
    const afmOpts = JSON.parse((await rq('GET', `/api/tasks/${tid}`)).data.exec_opts);
    assert.equal(afmOpts.permission, 'approve-for-me');
    assert.equal(afmOpts.effort, 'xhigh');

    // 问答不进入 in_progress，但活跃 run 同样阻止移入回收站
    const qaTask = await rq('POST', '/api/tasks', { project_id: 1, title: '问答执行中不可删除' });
    await rq('POST', `/api/tasks/${qaTask.data.id}/execute`, { agent: 'kimi', mode: 'qa' });
    assert.equal((await rq('GET', `/api/tasks/${qaTask.data.id}`)).data.status, 'todo');
    const qaDelete = await rq('DELETE', `/api/tasks/${qaTask.data.id}`);
    assert.equal(qaDelete.status, 409);
    assert.equal(qaDelete.data.error.code, 'RUN_IN_PROGRESS');
    procs.at(-1).proc.emit('exit', 0);
  } finally {
    srv.close();
  }
});

test('残留「进行中」回收：启动时无活跃 run 的 in_progress 自动回待规划，正在跑的不打扰', async () => {
  const { EventEmitter } = await import('node:events');
  const { openDb, createProject, createTask, updateTask } = await import('../server/db.mjs');
  const tmpDir = mkdtempSync(join(tmpdir(), 'tb-stale-'));
  const dbPath = join(tmpDir, 't.sqlite');

  // 预置：模拟上次会话服务重启后留下的残留 in_progress 任务（无任何 run 跟踪、无完成评论）
  let db = openDb(dbPath);
  createProject(db, { name: '残留项目' });
  const stale = createTask(db, { projectId: 1, title: '残留任务' });
  updateTask(db, stale.id, { version: stale.version, status: 'in_progress' });
  db.close();

  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 60000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const app = createApp({ dbPath, spawnFn: fakeSpawn });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    // 启动即回收：预置的残留任务回到「待规划」并写说明评论
    const recovered = await rq('GET', `/api/tasks/${stale.id}`);
    assert.equal(recovered.data.status, 'backlog');
    assert.ok(recovered.data.comments.some((c) => c.body.includes('执行进程已中断')));

    // 主目录隔离到临时目录（执行需要可写工作目录）
    const tmpMain = mkdtempSync(join(tmpdir(), 'tb-stale-main-'));
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });

    // 正在跑的任务不受回收影响；新的残留（手动 PATCH，模拟外部认领后 agent 失联）显式回收
    const running = await rq('POST', '/api/tasks', { project_id: 1, title: '正在跑' });
    const rid = running.data.id;
    await rq('POST', `/api/tasks/${rid}/execute`, { agent: 'kimi' });
    const orphan = await rq('POST', '/api/tasks', { project_id: 1, title: '失联任务' });
    const oid = orphan.data.id;
    const oNow = await rq('GET', `/api/tasks/${oid}`);
    await rq('PATCH', `/api/tasks/${oid}`, { version: oNow.data.version, status: 'in_progress' });

    assert.equal(app.runner.recoverStale(), 1); // 只回收失联任务
    const runDetail = await rq('GET', `/api/tasks/${rid}`);
    assert.equal(runDetail.data.status, 'in_progress'); // 正在跑的保留
    const orphDetail = await rq('GET', `/api/tasks/${oid}`);
    assert.equal(orphDetail.data.status, 'backlog'); // 失联的回收
    assert.ok(orphDetail.data.comments.some((c) => c.body.includes('执行进程已中断')));

    procs[0].proc.emit('exit', 0); // 收尾：跑完假进程，finish 正常清理
    rmSync(tmpMain, { recursive: true, force: true });
  } finally {
    srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('execute：续跑会话被另一任务的活跃执行占用时 409（不流转、不留残留）', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 70000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const kimiHome = mkdtempSync(join(tmpdir(), 'tb-lock-kimi-'));
  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn, kimiHome });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    const tmpMain = mkdtempSync(join(tmpdir(), 'tb-lock-'));
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });
    const ksid = 'session_83a90dc3-0735-42d3-8eaf-f93770db7bc9';

    // 两个任务都指向同一 kimi 会话（复刻 #231/#232 共享 thread_id 的场景）
    const mkLocked = async (title) => {
      const t = await rq('POST', '/api/tasks', { project_id: 1, title });
      const id = t.data.id;
      await rq('POST', `/api/tasks/${id}/execute`, { agent: 'kimi' });
      const p = procs[procs.length - 1];
      const sessionDir = join(kimiHome, 'sessions', 'wd_test', ksid);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'state.json'), JSON.stringify({ cwd: tmpMain, createdAt: Date.now() }));
      p.proc.stdout.emit('data', Buffer.from(`To resume this session: kimi -r ${ksid}\n`));
      p.proc.emit('exit', 0);
      return id;
    };
    const aid = await mkLocked('任务A');
    const bid = await mkLocked('任务B');
    assert.equal((await rq('GET', `/api/tasks/${bid}`)).data.thread_id, `kimi:${ksid}`);

    // A 发起续跑并保持运行（占用会话）
    await rq('POST', `/api/tasks/${aid}/execute`, { agent: 'kimi' });
    const aResume = procs[procs.length - 1];
    assert.ok(aResume.args.includes('-S') && aResume.args.includes(ksid));

    // B 此时执行 → 409 指明占用方；预检在认领/流转之前，任务状态不动、不留残留
    const conflict = await rq('POST', `/api/tasks/${bid}/execute`, { agent: 'kimi' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.error.code, 'RUN_IN_PROGRESS');
    assert.ok(conflict.data.error.message.includes(`#${aid}`));
    assert.equal((await rq('GET', `/api/tasks/${bid}`)).data.status, 'backlog');
    assert.equal((await rq('GET', '/api/runs')).data.length, 1); // 只有 A 的 run

    // A 退出释放会话后，B 可以正常续跑
    aResume.proc.emit('exit', 0);
    const ok = await rq('POST', `/api/tasks/${bid}/execute`, { agent: 'kimi' });
    assert.equal(ok.status, 202);
    procs[procs.length - 1].proc.emit('exit', 0);
    rmSync(tmpMain, { recursive: true, force: true });
    rmSync(kimiHome, { recursive: true, force: true });
  } finally {
    srv.close();
  }
});


test('tunnel：启动、域名持久化、重生成、停止', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd, args) => {
    const p = new EventEmitter();
    p.pid = 50000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { setTimeout(() => p.emit('exit', 0), 0); return true; };
    procs.push({ proc: p, cmd, args });
    return p;
  };
  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path) => {
    const res = await fetch(b + path, { method });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const tick = () => new Promise((r) => setTimeout(r, 10));
  try {
    // 初始：停止，无域名
    let s = (await rq('GET', '/api/tunnel')).data;
    assert.equal(s.state, 'stopped');
    assert.equal(s.url, null);

    // 启动 → starting；cloudflared 输出域名 → running 并持久化
    await rq('POST', '/api/tunnel/start');
    // Windows 下若 ~/.local/bin/cloudflared.exe 存在会解析成绝对路径
    assert.ok(procs[0].cmd === 'cloudflared' || /[\\/]cloudflared\.exe$/.test(procs[0].cmd), `unexpected cloudflared cmd: ${procs[0].cmd}`);
    assert.ok(procs[0].args.includes('tunnel'));
    assert.equal((await rq('GET', '/api/tunnel')).data.state, 'starting');
    procs[0].proc.stderr.emit('data', Buffer.from('INF | https://aaa-bbb-ccc.trycloudflare.com |\n'));
    s = (await rq('GET', '/api/tunnel')).data;
    assert.equal(s.state, 'running');
    assert.equal(s.url, 'https://aaa-bbb-ccc.trycloudflare.com');
    assert.equal(s.live, true);
    // 首次启动隧道自动生成访问 Token
    assert.ok(s.token, '启动隧道应自动生成 Token');
    const token1 = s.token;

    // 进程退出 → stopped，仍显示上次域名（live=false）
    procs[0].proc.emit('exit', 0);
    s = (await rq('GET', '/api/tunnel')).data;
    assert.equal(s.state, 'stopped');
    assert.equal(s.url, 'https://aaa-bbb-ccc.trycloudflare.com');
    assert.equal(s.live, false);

    // 重新生成（已停止时 = 直接启动新进程）；同时换新 Token，响应立即进入 starting
    const r1 = await rq('POST', '/api/tunnel/restart');
    assert.equal(r1.data.state, 'starting');
    assert.ok(r1.data.token && r1.data.token !== token1, '重新生成应换新 Token');
    assert.equal(procs.length, 2);
    procs[1].proc.stderr.emit('data', Buffer.from('https://ddd-eee-fff.trycloudflare.com\n'));
    s = (await rq('GET', '/api/tunnel')).data;
    assert.equal(s.url, 'https://ddd-eee-fff.trycloudflare.com');
    const token2 = s.token;

    // 运行中 restart → 响应立即进入 starting；杀旧进程，其退出后自动起新进程
    const r2 = await rq('POST', '/api/tunnel/restart');
    assert.equal(r2.data.state, 'starting');
    await tick(); // 等 kill 触发的 exit 回调
    assert.equal(procs.length, 3);
    procs[2].proc.stderr.emit('data', Buffer.from('https://ggg-hhh-iii.trycloudflare.com\n'));
    s = (await rq('GET', '/api/tunnel')).data;
    assert.equal(s.state, 'running');
    assert.equal(s.url, 'https://ggg-hhh-iii.trycloudflare.com');
    assert.ok(s.token && s.token !== token2, '运行中重新生成也应换新 Token');

    // 停止
    await rq('POST', '/api/tunnel/stop');
    await tick();
    s = (await rq('GET', '/api/tunnel')).data;
    assert.equal(s.state, 'stopped');
    assert.equal(s.url, 'https://ggg-hhh-iii.trycloudflare.com'); // 保留上次域名
  } finally {
    srv.close();
  }
});


test('评论附件：粘贴上传、读取、校验（图片 + 文件）', async () => {
  const attDir = mkdtempSync(join(tmpdir(), 'tb-att-'));
  const app = createApp({ dbPath: ':memory:', attachmentsDir: attDir });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null), res };
  };
  // 1x1 透明 PNG
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const PDF = `data:application/pdf;base64,${Buffer.from('%PDF-1.4 fake').toString('base64')}`;
  try {
    const created = await rq('POST', '/api/tasks', { project_id: 1, title: '带图评论' });
    const tid = created.data.id;

    // 一次评论多张图片（粘贴场景）；附件条目为 {path, name, size, mime}
    const c = await rq('POST', `/api/tasks/${tid}/comments`, { author: 'user', body: '看这两张图', images: [{ data: PNG }, { data: PNG }] });
    assert.equal(c.status, 201);
    assert.equal(c.data.images.length, 2);
    assert.ok(c.data.images[0].path.startsWith(`${tid}/`));
    assert.equal(c.data.images[0].mime, 'image/png');
    assert.ok(c.data.images[0].size > 0);

    // 空 body + 纯图片也可以
    const imgOnly = await rq('POST', `/api/tasks/${tid}/comments`, { author: 'user', images: [{ data: PNG }] });
    assert.equal(imgOnly.status, 201);

    // 详情里评论带 images，图片附件可按路径取回且 content-type 正确（inline，无下载头）
    const detail = await rq('GET', `/api/tasks/${tid}`);
    const withImgs = detail.data.comments.filter((x) => x.images.length);
    assert.equal(withImgs.length, 2);
    const att = await fetch(`${b}/api/attachments/${withImgs[0].images[0].path}`);
    assert.equal(att.status, 200);
    assert.equal(att.headers.get('content-type'), 'image/png');
    assert.equal(att.headers.get('content-disposition'), null);
    assert.ok((await att.arrayBuffer()).byteLength > 0);

    // 文件附件（pdf）：携带原始文件名；取回时 content-type 正确且强制下载、回显原始文件名
    const fc = await rq('POST', `/api/tasks/${tid}/comments`, { author: 'user', body: '需求文档', images: [{ name: '需求说明 v2.pdf', data: PDF }] });
    assert.equal(fc.status, 201);
    assert.equal(fc.data.images[0].mime, 'application/pdf');
    assert.equal(fc.data.images[0].name, '需求说明 v2.pdf');
    const fatt = await fetch(`${b}/api/attachments/${fc.data.images[0].path}`);
    assert.equal(fatt.status, 200);
    assert.equal(fatt.headers.get('content-type'), 'application/pdf');
    const cd = fatt.headers.get('content-disposition');
    assert.ok(cd.startsWith('attachment;'));
    assert.ok(decodeURIComponent(cd).includes('需求说明 v2.pdf'));

    // 路径穿越被拒
    const traversal = await fetch(`${b}/api/attachments/${tid}/..%2F..%2Ftaskboard.sqlite`);
    assert.equal(traversal.status, 404);

    // 可内联执行的类型（html）-> 400；空评论（无文无附件）-> 400
    const bad = await rq('POST', `/api/tasks/${tid}/comments`, { author: 'user', body: 'x', images: [{ data: 'data:text/html;base64,PGI+eDwvYj4=' }] });
    assert.equal(bad.status, 400);
    const empty = await rq('POST', `/api/tasks/${tid}/comments`, { author: 'user', body: '' });
    assert.equal(empty.status, 400);

    // 超过 6 个 -> 400
    const tooMany = await rq('POST', `/api/tasks/${tid}/comments`, { author: 'user', body: 'x', images: Array(7).fill({ data: PNG }) });
    assert.equal(tooMany.status, 400);
  } finally {
    srv.close();
    rmSync(attDir, { recursive: true, force: true });
  }
});


test('执行异常退出标记（last_run）与实时输出接口', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd) => {
    const p = new EventEmitter();
    p.pid = 60000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', null); };
    procs.push({ proc: p, cmd });
    return p;
  };
  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    const tmpMain = mkdtempSync(join(tmpdir(), 'tb-lastrun-'));
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });
    const created = await rq('POST', '/api/tasks', { project_id: 1, title: '失败任务' });
    const tid = created.data.id;
    assert.equal(created.data.last_run, null);

    // 未在运行：run/output 404
    const noRun = await rq('GET', `/api/tasks/${tid}/run/output`);
    assert.equal(noRun.status, 404);

    // 启动后：run/output 返回实时输出
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'codex' });
    procs[0].proc.stdout.emit('data', Buffer.from('thinking: 第一步先读文件\n做了些事\n'));
    const live = await rq('GET', `/api/tasks/${tid}/run/output`);
    assert.equal(live.status, 200);
    assert.equal(live.data.agent, 'codex');
    assert.ok(live.data.output.includes('thinking: 第一步先读文件'));

    // 非零退出 → last_run 打标
    procs[0].proc.emit('exit', 3);
    let detail = await rq('GET', `/api/tasks/${tid}`);
    const lr = JSON.parse(detail.data.last_run);
    assert.equal(lr.agent, 'codex');
    assert.equal(lr.code, 3);

    // 列表也带 last_run（卡片渲染用）
    const list = await rq('GET', '/api/tasks');
    assert.equal(JSON.parse(list.data.find((t) => t.id === tid).last_run).code, 3);

    // 进程已退出：run/output 回到 404
    assert.equal((await rq('GET', `/api/tasks/${tid}/run/output`)).status, 404);

    // 新执行开始即清除标记；正常结束保持清除
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    detail = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(detail.data.last_run, null);
    procs[1].proc.emit('exit', 0);
    detail = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(detail.data.last_run, null);

    // 用户主动停止（信号杀死，code 为 null）不打标
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    await rq('DELETE', `/api/tasks/${tid}/run`);
    detail = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(detail.data.last_run, null);

    rmSync(tmpMain, { recursive: true, force: true });
  } finally {
    srv.close();
  }
});


test('quota 端点：返回各家额度结构', async () => {
  const stubQuota = {
    calls: [],
    async get(opts = {}) {
      this.calls.push(opts);
      return {
        fetched_at: '2026-08-10T09:00:00.000Z',
        deepseek: { ok: true, balance: '18.08', currency: 'CNY' },
        kimi: { ok: true, weekly: { limit: 100, used: 82, remaining: 18 } },
        codex: { ok: false, error: 'provider 未提供标准余额接口' },
        genispace: { ok: true, tokens: 96818, tokens_used: 5374 },
      };
    },
  };
  const app = createApp({ dbPath: ':memory:', quota: stubQuota });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  try {
    const res = await fetch(`${b}/api/quota`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.deepseek.balance, '18.08');
    assert.equal(data.kimi.weekly.remaining, 18);
    assert.equal(data.codex.ok, false);
    assert.equal(data.genispace.tokens, 96818);
    // ?refresh=1 透传强制刷新
    await fetch(`${b}/api/quota?refresh=1`);
    assert.deepEqual(stubQuota.calls[1], { refresh: true });
  } finally {
    srv.close();
  }
});

test('TTS 后备端点：能力探测、参数校验、Windows 上真实合成 wav', async () => {
  const cap = await req('GET', '/api/tts');
  assert.equal(cap.status, 200);
  assert.equal(typeof cap.data.available, 'boolean');

  const empty = await req('POST', '/api/tts', { text: '   ' });
  assert.equal(empty.status, 400);
  assert.equal(empty.data.error.code, 'VALIDATION');
  const tooLong = await req('POST', '/api/tts', { text: '长'.repeat(501) });
  assert.equal(tooLong.status, 400);

  if (process.platform !== 'win32') {
    assert.equal(cap.data.available, false); // 非 Windows 服务端不可用，前端走提示
    return;
  }
  assert.equal(cap.data.available, true);
  const res = await fetch(`${base}/api/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '测试' }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /audio\/wav/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF'); // 合法 wav 头
  // 命中缓存的第二次请求应明显更快且内容一致
  const t0 = Date.now();
  const res2 = await fetch(`${base}/api/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '测试' }),
  });
  const buf2 = Buffer.from(await res2.arrayBuffer());
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(buf2, buf);
});

test('评论顺序：问答多轮交错，详情接口严格按提交先后返回（agent 读评论的顺序保证）', async () => {
  const { data: projects } = await req('GET', '/api/projects');
  const created = await req('POST', '/api/tasks', { project_id: projects[0].id, title: '顺序任务' });
  assert.equal(created.status, 201);
  const id = created.data.id;

  // 模拟问答环节：user 补充 → agent [提问] → user 答复 → agent 再问 → user 再答 → agent 收尾
  const rounds = [
    ['user', '需求补充 1'],
    ['agent', '[提问] 验收标准是什么？'],
    ['user', '答复：运行 X 输出 Y'],
    ['agent', '[提问] 还有一个问题'],
    ['user', '答复 2'],
    ['agent', '问答结论摘要'],
  ];
  for (const [author, body] of rounds) {
    const r = await req('POST', `/api/tasks/${id}/comments`, { author, body });
    assert.equal(r.status, 201);
  }

  const detail = await req('GET', `/api/tasks/${id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.data.comments.map((c) => [c.author, c.body]), rounds);
  // id 单调递增：taskctl show / dsh 插件 / 详情接口都靠 ORDER BY id 给 agent 供稿
  const ids = detail.data.comments.map((c) => c.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
});

test('合并融合：merge 出草案 + 自动发起融合执行，merge-confirm / merge-cancel 生效', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 50000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    // 主目录隔离到临时目录（融合执行会 resolveMainDir）
    await rq('PATCH', '/api/projects/1', { main_dir: mkdtempSync(join(tmpdir(), 'tb-merge-')) });
    const t1 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并A', priority: 'high' })).data;
    const t2 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并B' })).data;
    const t3 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并C' })).data;

    // 校验分支：1 个任务 / 已取消 / 进行中 → 400/422；草案未产生
    assert.equal((await rq('POST', '/api/tasks/merge', { ids: [t1.id] })).status, 400);
    const canceled = (await rq('POST', '/api/tasks', { project_id: 1, title: 'X' })).data;
    await rq('PATCH', `/api/tasks/${canceled.id}`, { version: 1, status: 'canceled' });
    assert.equal((await rq('POST', '/api/tasks/merge', { ids: [t1.id, canceled.id] })).status, 422);
    await rq('POST', `/api/tasks/${t3.id}/claim`, {});
    assert.equal((await rq('POST', '/api/tasks/merge', { ids: [t1.id, t3.id] })).status, 422);

    // 正常合并：201，草案 merged_from 记录 version、优先级取最高，自动发起 merge 模式融合执行并认领进「进行中」
    const merged = await rq('POST', '/api/tasks/merge', { ids: [t1.id, t2.id], agent: 'kimi' });
    assert.equal(merged.status, 201);
    const draft = merged.data.task;
    assert.equal(draft.status, 'in_progress'); // 融合执行即进进行中（同 execute 自动认领）
    assert.equal(draft.priority, 'high');
    assert.deepEqual(JSON.parse(draft.merged_from), [{ id: t1.id, version: 1 }, { id: t2.id, version: 1 }]);
    assert.equal(merged.data.run.agent, 'kimi');
    assert.ok(merged.data.run.mode.includes('融合'));
    // 融合 prompt：merge 模板 + 源任务列表注入
    const prompt = procs[0].args[procs[0].args.length - 1];
    assert.ok(prompt.includes('融合'));
    assert.ok(prompt.includes(`#${t1.id}`) && prompt.includes(`#${t2.id}`));
    assert.ok(prompt.includes('不要修改任何源任务'));
    // 源任务保持原状 + 互链评论
    const d1 = (await rq('GET', `/api/tasks/${t1.id}`)).data;
    assert.equal(d1.status, 'todo');
    assert.ok(d1.comments.some((c) => c.body.includes(`融合草案 #${draft.id}`)));

    // 融合执行结束（agent 重写描述并交付 in_review，模拟：先流转再进程退出——
    // 顺序不能反，finish 会把仍停在「进行中」的任务放回待规划）
    await rq('PATCH', `/api/tasks/${draft.id}`, { version: draft.version, status: 'in_review' });
    procs[0].proc.emit('exit', 0);

    // 隐式确认：对草案发起 execute 执行 = 确认合并——源任务置已取消 + 互链，草案 merged_from 清空
    const exec = await rq('POST', `/api/tasks/${draft.id}/execute`, { agent: 'kimi', mode: 'execute' });
    assert.equal(exec.status, 202);
    assert.equal((await rq('GET', `/api/tasks/${t1.id}`)).data.status, 'canceled');
    const d2 = (await rq('GET', `/api/tasks/${t2.id}`)).data;
    assert.equal(d2.status, 'canceled');
    assert.ok(d2.comments.some((c) => c.body.includes(`已合并进 #${draft.id}`)));
    const draftAfter = (await rq('GET', `/api/tasks/${draft.id}`)).data;
    assert.equal(draftAfter.merged_from, null);
    assert.equal(draftAfter.status, 'in_progress'); // 新执行已认领
    procs[1].proc.emit('exit', 0); // 清理执行进程
    // 显式 merge-confirm 保留为快捷操作；已隐式确认的草案再确认 → 400
    assert.equal((await rq('POST', `/api/tasks/${draft.id}/merge-confirm`)).status, 400);

    // 第二轮：隐式放弃——草案直接取消（任意入口的 canceled 都触发），源任务保持原状各留说明评论
    const t4 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并D' })).data;
    const t5 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并E' })).data;
    const merged2 = await rq('POST', '/api/tasks/merge', { ids: [t4.id, t5.id], agent: 'kimi' });
    assert.equal(merged2.status, 201);
    const draft2 = merged2.data.task;
    const cancel = await rq('PATCH', `/api/tasks/${draft2.id}`, { version: draft2.version, status: 'canceled' });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.data.merged_from, null);
    procs[2].proc.emit('exit', 0); // 清理融合进程
    const d4 = (await rq('GET', `/api/tasks/${t4.id}`)).data;
    assert.equal(d4.status, 'todo');
    assert.ok(d4.comments.some((c) => c.body.includes('本任务保持原状')));
    assert.equal((await rq('GET', `/api/tasks/${t5.id}`)).data.status, 'todo');
    // 显式 merge-cancel 端点保留：已放弃的草案（merged_from 已清）→ 400
    assert.equal((await rq('POST', `/api/tasks/${draft2.id}/merge-cancel`)).status, 400);

    // 草案过期检测：草案生成后源任务被改动，显式确认与隐式确认（execute）都 → 409
    const t6 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并F' })).data;
    const t7 = (await rq('POST', '/api/tasks', { project_id: 1, title: '合并G' })).data;
    const merged3 = await rq('POST', '/api/tasks/merge', { ids: [t6.id, t7.id], agent: 'kimi' });
    procs[3].proc.emit('exit', 0); // 融合执行结束（未流转，finish 放回待规划）
    await rq('PATCH', `/api/tasks/${t6.id}`, { version: 1, title: '合并F改' });
    const staleExec = await rq('POST', `/api/tasks/${merged3.data.task.id}/execute`, { agent: 'kimi', mode: 'execute' });
    assert.equal(staleExec.status, 409);
    assert.equal(staleExec.data.error.code, 'VERSION_CONFLICT');
    const stale = await rq('POST', `/api/tasks/${merged3.data.task.id}/merge-confirm`);
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.code, 'VERSION_CONFLICT');
    assert.equal((await rq('GET', `/api/tasks/${t7.id}`)).data.status, 'todo'); // 整体回滚
    assert.equal(procs.length, 4); // 冲突未启动新执行
  } finally {
    srv.close();
  }
});

test('残留进程超时自动回收：交付后进程不退 → 宽限期后 SIGTERM；进行中与 qa 不误杀', async () => {
  const { EventEmitter } = await import('node:events');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 60000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn, reapGraceMs: 300, reapPollMs: 50 });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    await rq('PATCH', '/api/projects/1', { main_dir: mkdtempSync(join(tmpdir(), 'tb-reap-')) });

    // execute 模式：任务仍在「进行中」→ 超过宽限期也不杀
    const t1 = (await rq('POST', '/api/tasks', { project_id: 1, title: '回收A' })).data;
    await rq('POST', `/api/tasks/${t1.id}/execute`, { agent: 'kimi' });
    await sleep(500); // > 宽限期 300ms
    assert.ok(!procs[0].proc.killed, '进行中的任务不应被回收');

    // 交付进「待验收」→ 宽限期后自动 SIGTERM，状态不动、无异常标记、有回收评论
    const cur = (await rq('GET', `/api/tasks/${t1.id}`)).data;
    await rq('PATCH', `/api/tasks/${t1.id}`, { version: cur.version, status: 'in_review' });
    await sleep(800);
    assert.ok(procs[0].proc.killed, '交付后超时未退出的进程应被自动回收');
    const d1 = (await rq('GET', `/api/tasks/${t1.id}`)).data;
    assert.equal(d1.status, 'in_review'); // 回收不改动已交付状态
    const reclaimC = d1.comments.find((c) => c.body.includes('超时自动回收'));
    assert.ok(reclaimC);
    assert.equal(reclaimC.author, 'system'); // 系统通知独立 author，不顶歪「最新一轮」边界
    const finishC = d1.comments.find((c) => c.body.includes('[runner] kimi'));
    assert.ok(finishC); // finish 正常清理（与用户手动停止同语义）
    assert.ok(finishC.body.includes('已停止（SIGTERM）')); // 回收/停止的退出不再写「异常退出（码 143）」
    assert.equal(d1.last_run, null); // 不打「异常退出」红标
    assert.equal((await rq('GET', '/api/runs')).data.length, 0);

    // qa 模式：任务停在 backlog（不进进行中）→ 运行超过宽限期也不杀
    const t2 = (await rq('POST', '/api/tasks', { project_id: 1, title: '回收B', status: 'backlog' })).data;
    await rq('POST', `/api/tasks/${t2.id}/execute`, { agent: 'kimi', mode: 'qa' });
    await sleep(600);
    assert.ok(!procs[1].proc.killed, 'qa 模式不应套用自动回收');
    procs[1].proc.emit('exit', 0);
  } finally {
    srv.close();
  }
});

test('项目记忆强制核对：新会话、续跑、跨 Agent、问答、融合和自定义模板都注入', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const p = new EventEmitter();
    p.pid = 70000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args, opts });
    return p;
  };
  const app = createApp({
    dbPath: ':memory:',
    spawnFn: fakeSpawn,
    reapGraceMs: 60_000,
  });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const lastPrompt = () => procs.at(-1).args.at(-1);
  const assertMemoryPrompt = (prompt, label) => {
    assert.ok(prompt.includes('项目记忆'), `${label} 应注入项目记忆节`);
    assert.ok(prompt.includes('[memory-check]'), `${label} 应注入核对协议`);
    assert.ok(prompt.includes('memory search --project'), `${label} 应要求执行项目级记忆检索`);
    assert.ok(prompt.includes('记忆种子：蓝图约束'), `${label} 应包含已验收任务的实际记忆`);
  };
  const finishLast = () => procs.at(-1).proc.emit('exit', 0);
  const tmpMain = mkdtempSync(join(tmpdir(), 'tb-memory-prompt-'));
  try {
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });

    // 先验收一条种子任务，再经审核写入一条真实项目记忆（done 本身不自动写）
    const seed = (await rq('POST', '/api/tasks', { project_id: 1, title: '记忆种子：蓝图约束' })).data;
    const seedClaim = (await rq('POST', `/api/tasks/${seed.id}/claim`)).data;
    const seedReview = (await rq('PATCH', `/api/tasks/${seed.id}`, {
      version: seedClaim.version,
      status: 'in_review',
    })).data;
    const seedDone = await rq('PATCH', `/api/tasks/${seed.id}`, {
      version: seedReview.version,
      status: 'done',
      by: 'user',
    });
    assert.equal(seedDone.status, 200);
    app.db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(1, seed.id, '## 记忆种子：蓝图约束\n项目使用蓝图约束。', new Date().toISOString());

    // 只读检索 API 与 DSH 插件共用；项目 ID 是强制隔离边界
    const memorySearch = await rq('GET', `/api/memories/search?project_id=1&q=${encodeURIComponent('蓝图 约束')}&limit=3`);
    assert.equal(memorySearch.status, 200);
    assert.equal(memorySearch.data.project_id, 1);
    assert.equal(memorySearch.data.memories.length, 1);
    assert.ok(memorySearch.data.memories[0].summary.includes('记忆种子：蓝图约束'));
    assert.ok(memorySearch.data.memories[0].score > 0);
    const isolatedProject = await rq('POST', '/api/projects', { name: '记忆隔离项目' });
    const isolatedSearch = await rq('GET', `/api/memories/search?project_id=${isolatedProject.data.id}&q=${encodeURIComponent('蓝图约束')}`);
    assert.equal(isolatedSearch.status, 200);
    assert.deepEqual(isolatedSearch.data.memories, []);
    assert.equal((await rq('GET', '/api/memories/search?project_id=0&q=x')).status, 400);
    assert.equal((await rq('GET', '/api/memories/search?project_id=1&q=')).status, 400);
    assert.equal((await rq('GET', '/api/memories/search?project_id=1&q=x&limit=21')).status, 400);

    // DSH 不能执行 taskctl：协议必须改用插件检索和评论工具
    const dshTask = (await rq('POST', '/api/tasks', { project_id: 1, title: 'DSH 记忆核对' })).data;
    const dshRun = await rq('POST', `/api/tasks/${dshTask.id}/execute`, { agent: 'dsh' });
    assert.equal(dshRun.status, 202);
    assert.ok(lastPrompt().includes('taskboard_memory_search'));
    assert.ok(lastPrompt().includes('taskboard_comment'));
    assert.ok(lastPrompt().includes('未发现与本任务相关的项目记忆'));
    assert.ok(!lastPrompt().includes('taskctl memory search'));
    finishLast();

    // 同 Agent 续跑：继续要求重新检索并核对项目记忆
    const resumeTask = (await rq('POST', '/api/tasks', { project_id: 1, title: '续跑核对' })).data;
    await rq('PATCH', `/api/tasks/${resumeTask.id}`, { version: 1, thread_id: 'kimi:session_memory_check' });
    const resume = await rq('POST', `/api/tasks/${resumeTask.id}/execute`, { agent: 'kimi' });
    assert.equal(resume.status, 202);
    assert.ok(lastPrompt().includes('继续看板任务'));
    assertMemoryPrompt(lastPrompt(), '同 Agent 续跑');
    finishLast();

    // 跨 Agent 无法续跑，新会话同样注入
    const crossTask = (await rq('POST', '/api/tasks', { project_id: 1, title: '跨 Agent 核对' })).data;
    await rq('PATCH', `/api/tasks/${crossTask.id}`, { version: 1, thread_id: 'kimi:session_cross_agent' });
    const cross = await rq('POST', `/api/tasks/${crossTask.id}/execute`, { agent: 'codex' });
    assert.equal(cross.status, 202);
    assertMemoryPrompt(lastPrompt(), '跨 Agent');
    finishLast();

    // 问答模式也必须先核对记忆
    const qaTask = (await rq('POST', '/api/tasks', { project_id: 1, title: '问答核对' })).data;
    const qa = await rq('POST', `/api/tasks/${qaTask.id}/execute`, { agent: 'codex', mode: 'qa' });
    assert.equal(qa.status, 202);
    assert.ok(lastPrompt().includes('只讨论不实现'));
    assertMemoryPrompt(lastPrompt(), '问答模式');
    finishLast();

    // 融合模式由 /api/tasks/merge 自动拉起，同样注入
    const mergeA = (await rq('POST', '/api/tasks', { project_id: 1, title: '融合来源 A' })).data;
    const mergeB = (await rq('POST', '/api/tasks', { project_id: 1, title: '融合来源 B' })).data;
    const merged = await rq('POST', '/api/tasks/merge', { ids: [mergeA.id, mergeB.id], agent: 'codex' });
    assert.equal(merged.status, 201);
    assert.ok(merged.data.run);
    assertMemoryPrompt(lastPrompt(), '融合模式');
    finishLast();

    // 设置页覆盖的自定义模板也必须自动追加记忆与协议
    const custom = await rq('PATCH', '/api/settings', {
      prompt_new: '自定义执行模板 {{task_id}}，CLI={{tctl}}',
    });
    assert.equal(custom.status, 200);
    const customTask = (await rq('POST', '/api/tasks', { project_id: 1, title: '自定义模板核对' })).data;
    const customRun = await rq('POST', `/api/tasks/${customTask.id}/execute`, { agent: 'codex' });
    assert.equal(customRun.status, 202);
    assert.ok(lastPrompt().includes('自定义执行模板'));
    assertMemoryPrompt(lastPrompt(), '自定义模板');
    finishLast();

    // claim 返回可直接消费的 memory_brief，常驻 Agent 不必再猜项目 ID
    const claimTask = (await rq('POST', '/api/tasks', { project_id: 1, title: '认领摘要核对' })).data;
    const claimed = await rq('POST', `/api/tasks/${claimTask.id}/claim`);
    assert.equal(claimed.status, 200);
    assert.ok(claimed.data.memory_brief.includes('项目记忆'));
    assert.ok(claimed.data.memory_brief.includes('[memory-check]'));
    assert.ok(claimed.data.memory_brief.includes('记忆种子：蓝图约束'));
  } finally {
    srv.close();
    rmSync(tmpMain, { recursive: true, force: true });
  }
});

test('待验收未查看标记：review-seen 服务端共享状态', async () => {
  const { data: projects } = await req('GET', '/api/projects');
  const created = await req('POST', '/api/tasks', { project_id: projects[0].id, title: '未查看标记' });
  assert.equal(created.status, 201);
  const task = created.data;

  // 初始为空
  const before = await req('GET', '/api/review-seen');
  assert.equal(before.status, 200);
  assert.equal(before.data[String(task.id)], undefined);

  // 不存在的任务 → 404
  const missing = await req('POST', '/api/tasks/999999/review-seen');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'NOT_FOUND');

  // 标记后可读到 seen_at，重复标记刷新时间
  const mark1 = await req('POST', `/api/tasks/${task.id}/review-seen`);
  assert.equal(mark1.status, 200);
  assert.equal(mark1.data.task_id, task.id);
  assert.ok(mark1.data.seen_at);
  const after1 = await req('GET', '/api/review-seen');
  assert.equal(after1.data[String(task.id)], mark1.data.seen_at);
  const mark2 = await req('POST', `/api/tasks/${task.id}/review-seen`);
  assert.equal(mark2.status, 200);
  assert.ok(Date.parse(mark2.data.seen_at) >= Date.parse(mark1.data.seen_at));
});

test('SSE /api/events 支持 POST 且即时下发（cloudflared 快速隧道会缓冲 GET 的 SSE，前端改走 POST）', async () => {
  const ac = new AbortController();
  const res = await fetch(base + '/api/events', { method: 'POST', signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  const reader = res.body.getReader();
  const first = await Promise.race([
    reader.read(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('首帧 3s 内未到达')), 3000)),
  ]);
  assert.ok(new TextDecoder().decode(first.value).includes('retry:'));
  ac.abort();
});

test('execute：kimi 上下文压缩护栏——警告阈值写评论、停止阈值自动停止置 blocked、设置页可关', async () => {
  const { EventEmitter } = await import('node:events');
  const procs = [];
  const fakeSpawn = (cmd, args) => {
    const p = new EventEmitter();
    p.pid = 70000 + procs.length;
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; p.emit('exit', 143); };
    procs.push({ proc: p, cmd, args });
    return p;
  };
  // 伪造 kimi home：会话目录 state.json（cwd=主目录、createdAt=现在）+ logs/kimi-code.log
  const tmpMain = mkdtempSync(join(tmpdir(), 'tb-cg-main-'));
  const kimiHome = mkdtempSync(join(tmpdir(), 'tb-cg-kimi-'));
  const sessionDir = join(kimiHome, 'sessions', 'wd_test_1', 'session_aaa');
  mkdirSync(join(sessionDir, 'logs'), { recursive: true });
  writeFileSync(join(sessionDir, 'state.json'), JSON.stringify({ cwd: tmpMain, createdAt: Date.now() }));
  const logPath = join(sessionDir, 'logs', 'kimi-code.log');
  writeFileSync(logPath, '');
  let compactionCount = 0;
  const addCompaction = () => {
    compactionCount++;
    appendFileSync(logPath, `2026-11-06T00:00:0${compactionCount}.000Z INFO  llm request  droppedCount=0 requestKind=full_compaction\n`);
  };

  const app = createApp({ dbPath: ':memory:', spawnFn: fakeSpawn, compactionPollMs: 20, kimiHome });
  const srv = app.server;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const waitFor = async (fn, ms = 3000) => {
    const t0 = Date.now();
    for (;;) {
      if (await fn()) return;
      if (Date.now() - t0 > ms) throw new Error('waitFor 超时');
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  try {
    await rq('PATCH', '/api/projects/1', { main_dir: tmpMain });
    const created = await rq('POST', '/api/tasks', { project_id: 1, title: '压缩护栏' });
    const tid = created.data.id;
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });

    // 1 次压缩（低于警告阈值 2）：无评论、不停止
    addCompaction();
    await new Promise((r) => setTimeout(r, 150));
    let detail = await rq('GET', `/api/tasks/${tid}`);
    assert.ok(!detail.data.comments.some((c) => c.body.includes('自动压缩')), '未达警告阈值不应写评论');
    assert.ok(!procs[0].proc.killed);

    // 第 2 次（警告阈值）：写 system 预警评论，进程继续跑
    addCompaction();
    await waitFor(async () => (await rq('GET', `/api/tasks/${tid}`)).data.comments.some((c) => c.body.includes('已自动压缩 2 次')));
    assert.ok(!procs[0].proc.killed);
    detail = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(detail.data.status, 'in_progress');
    assert.equal(detail.data.comments.find((c) => c.body.includes('已自动压缩 2 次')).author, 'system');

    // 第 3 次（停止阈值）：SIGTERM + 任务置 blocked + 系统评论；自动停止不打「异常退出」标记
    addCompaction();
    await waitFor(() => procs[0].proc.killed);
    detail = await rq('GET', `/api/tasks/${tid}`);
    assert.equal(detail.data.status, 'blocked');
    assert.ok(detail.data.comments.some((c) => c.author === 'system' && c.body.includes('达到停止阈值')));
    assert.ok(detail.data.comments.some((c) => c.body.includes('[runner] kimi 已停止（SIGTERM）')));
    assert.equal(detail.data.last_run, null);

    // 设置页关闭护栏：继续压缩也不停
    const off = await rq('PATCH', '/api/settings', { compaction_guard: { enabled: false } });
    assert.equal(off.status, 200);
    await rq('PATCH', `/api/tasks/${tid}`, { version: detail.data.version, status: 'todo' });
    await rq('POST', `/api/tasks/${tid}/execute`, { agent: 'kimi' });
    addCompaction();
    addCompaction();
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!procs[1].proc.killed, '护栏关闭后不应停止');
    procs[1].proc.emit('exit', 0);

    // 非法配置 400；传 null 恢复默认
    const bad = await rq('PATCH', '/api/settings', { compaction_guard: { warn: 5, stop: 3 } });
    assert.equal(bad.status, 400);
    const reset = await rq('PATCH', '/api/settings', { compaction_guard: null });
    assert.equal(reset.status, 200);
    assert.equal(reset.data.compaction_guard, null);

    // 续跑场景：会话日志已带 5 次历史压缩（上面两轮攒下的旧账）——历史不计入本轮，
    // 历史超停止阈值只写一次性提示、不秒杀；本轮新增到 3 次才停
    const t2 = await rq('POST', '/api/tasks', { project_id: 1, title: '续跑护栏' });
    const t2id = t2.data.id;
    await rq('PATCH', `/api/tasks/${t2id}`, { version: t2.data.version, thread_id: 'kimi:session_aaa' });
    const ex2 = await rq('POST', `/api/tasks/${t2id}/execute`, { agent: 'kimi' });
    assert.equal(ex2.status, 202);
    assert.ok(procs[2].args.includes('-S') && procs[2].args.includes('session_aaa'), '应走 -S 续跑');
    await waitFor(async () => (await rq('GET', `/api/tasks/${t2id}`)).data.comments.some((c) => c.body.includes('历史已累计压缩 5 次')));
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!procs[2].proc.killed, '历史压缩不应触发停止');
    addCompaction();
    addCompaction();
    addCompaction();
    await waitFor(() => procs[2].proc.killed);
    const d2 = await rq('GET', `/api/tasks/${t2id}`);
    assert.equal(d2.data.status, 'blocked');
    assert.ok(d2.data.comments.some((c) => c.author === 'system' && c.body.includes('达到停止阈值')));

    rmSync(tmpMain, { recursive: true, force: true });
    rmSync(kimiHome, { recursive: true, force: true });
  } finally {
    srv.close();
  }
});


test('交付文档 API：登记快照、版本读取、任务关联、全局列表与安全校验', async () => {
  const mainDir = mkdtempSync(join(tmpdir(), 'tb-api-doc-main-'));
  try {
    const created = await req('POST', '/api/tasks', { project_id: 1, title: 'API 文档任务' });
    const task = created.data;
    await req('PATCH', '/api/projects/1', { main_dir: mainDir });
    mkdirSync(join(mainDir, 'docs'));
    const source = join(mainDir, 'docs', 'api-report.md');
    writeFileSync(source, '# API 第一版\n');

    const first = await req('POST', `/api/tasks/${task.id}/documents`, { path: source, title: 'API 调研报告' });
    assert.equal(first.status, 201);
    assert.equal(first.data.latest_version, 1);
    assert.ok(first.data.comment_id);

    writeFileSync(source, '# API 第二版\n');
    const second = await req('POST', `/api/tasks/${task.id}/documents`, { path: 'docs/api-report.md' });
    assert.equal(second.status, 201);
    assert.equal(second.data.id, first.data.id);
    assert.equal(second.data.latest_version, 2);
    assert.equal(second.data.title, 'API 调研报告');

    const latest = await req('GET', `/api/documents/${first.data.id}`);
    assert.equal(latest.status, 200);
    assert.equal(latest.data.selected_version.version, 2);
    assert.equal(latest.data.content, '# API 第二版\n');
    const old = await req('GET', `/api/documents/${first.data.id}?version=1`);
    assert.equal(old.data.content, '# API 第一版\n');
    assert.equal((await req('GET', `/api/documents/${first.data.id}?version=99`)).status, 404);

    const detail = await req('GET', `/api/tasks/${task.id}`);
    assert.equal(detail.data.documents.length, 1);
    assert.equal(detail.data.comments.filter((c) => c.document_id === first.data.id).length, 2);
    const tasks = await req('GET', '/api/tasks');
    assert.equal(tasks.data.find((t) => t.id === task.id).document_count, 1);
    const library = await req('GET', '/api/documents?project_id=1');
    assert.ok(library.data.some((d) => d.id === first.data.id && d.versions.length === 2));

    const outside = `${mainDir}-outside.md`;
    writeFileSync(outside, '# outside');
    const forbidden = await req('POST', `/api/tasks/${task.id}/documents`, { path: outside });
    assert.equal(forbidden.status, 400);
    rmSync(outside, { force: true });
    writeFileSync(join(mainDir, 'plain.txt'), 'text');
    const wrongType = await req('POST', `/api/tasks/${task.id}/documents`, { path: 'plain.txt' });
    assert.equal(wrongType.status, 400);
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});


test('HTML 交付页面 API：直链外壳、不可变版本、原始快照与安全响应头', async () => {
  const mainDir = mkdtempSync(join(tmpdir(), 'tb-api-html-main-'));
  try {
    await req('PATCH', '/api/projects/1', { main_dir: mainDir });
    const task = (await req('POST', '/api/tasks', { project_id: 1, title: 'HTML API 任务' })).data;
    mkdirSync(join(mainDir, 'demos'));
    const source = join(mainDir, 'demos', 'interactive.html');
    const firstHtml = '<!doctype html><html><body><button id="go">第一版</button><script>document.querySelector("#go").onclick=()=>document.body.dataset.clicked="1"</script></body></html>';
    writeFileSync(source, firstHtml);

    const first = await req('POST', `/api/tasks/${task.id}/documents`, { path: source, title: '交互报告' });
    assert.equal(first.status, 201);
    assert.equal(first.data.kind, 'html');
    assert.equal(first.data.preview_url, `/html-preview.html?id=${first.data.id}`);
    const detail = await req('GET', `/api/tasks/${task.id}`);
    assert.ok(detail.data.comments.at(-1).body.includes(`[打开 HTML 页面](/html-preview.html?id=${first.data.id}&v=1)`));

    // 用户拿到的是独立预览外壳；HTML 原始快照带沙箱 CSP，脚本可用但无同源权限
    const shell = await fetch(`${base}${first.data.preview_url}`);
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /sandbox="allow-scripts allow-modals allow-popups allow-downloads"/);
    assert.match(shell.headers.get('content-type') || '', /text\/html/);
    const raw = await fetch(`${base}/api/documents/${first.data.id}/preview`);
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get('content-type') || '', /text\/html/);
    assert.equal(await raw.text(), firstHtml);
    const csp = raw.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('sandbox allow-scripts'));
    assert.ok(!csp.includes('allow-same-origin'));
    assert.ok(csp.includes("connect-src 'none'"));
    assert.equal(raw.headers.get('x-content-type-options'), 'nosniff');

    // 重登记后默认链接到新版；带 version 的旧链接仍读旧快照
    writeFileSync(source, '<!doctype html><p>第二版</p>');
    const second = await req('POST', `/api/tasks/${task.id}/documents`, { path: 'demos/interactive.html' });
    assert.equal(second.data.latest_version, 2);
    const latest = await fetch(`${base}/api/documents/${first.data.id}/preview`);
    assert.equal(await latest.text(), '<!doctype html><p>第二版</p>');
    const old = await fetch(`${base}/api/documents/${first.data.id}/preview?version=1`);
    assert.equal(await old.text(), firstHtml);
    assert.equal((await fetch(`${base}/api/documents/${first.data.id}/preview?version=99`)).status, 404);

    // Markdown 不能误走 HTML 原始预览；全局库保留类型与直链字段
    writeFileSync(join(mainDir, 'note.md'), '# 普通文档');
    const markdown = await req('POST', `/api/tasks/${task.id}/documents`, { path: 'note.md' });
    assert.equal(markdown.data.kind, 'markdown');
    assert.equal(markdown.data.preview_url, null);
    assert.equal((await fetch(`${base}/api/documents/${markdown.data.id}/preview`)).status, 400);
    const library = await req('GET', '/api/documents?project_id=1');
    assert.ok(library.data.some((d) => d.id === first.data.id && d.kind === 'html' && d.preview_url));
  } finally {
    rmSync(mainDir, { recursive: true, force: true });
  }
});

test('记忆审核 API：手动开始、运行锁、项目记忆列表、纳入候选与取消', async () => {
  const { EventEmitter } = await import('node:events');
  const root = mkdtempSync(join(tmpdir(), 'tb-memory-api-'));
  const attachmentsDir = join(root, 'attachments');
  const documentsDir = join(root, 'documents');
  mkdirSync(attachmentsDir, { recursive: true });
  mkdirSync(documentsDir, { recursive: true });
  const procs = [];
  const fakeSpawn = (cmd, args, opts) => {
    const proc = new EventEmitter();
    proc.pid = 92000 + procs.length;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      setTimeout(() => proc.emit('close', 143, 'SIGTERM'), 0);
    };
    procs.push({ cmd, args, opts, proc });
    return proc;
  };
  const app = createApp({
    dbPath: ':memory:',
    spawnFn: fakeSpawn,
    attachmentsDir,
    documentsDir,
  });
  const srv = app.server;
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const b = `http://127.0.0.1:${srv.address().port}`;
  const rq = async (method, path, body) => {
    const res = await fetch(b + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const promptOfLast = () => procs.at(-1).args.at(-1);
  try {
    const main = join(root, 'main');
    await rq('PATCH', '/api/projects/1', { main_dir: main });
    const task = (await rq('POST', '/api/tasks', {
      project_id: 1,
      title: '记忆审核 API 任务',
      description: '验收标准：保留稳定的重试规则。',
    })).data;
    let current = (await rq('POST', `/api/tasks/${task.id}/claim`)).data;
    current = (await rq('PATCH', `/api/tasks/${task.id}`, {
      version: current.version,
      status: 'in_review',
    })).data;
    current = (await rq('PATCH', `/api/tasks/${task.id}`, {
      version: current.version,
      status: 'done',
      by: 'user',
    })).data;

    const p2 = (await rq('POST', '/api/projects', { name: '隔离项目' })).data;
    const ts = new Date().toISOString();
    app.db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(1, task.id, '## 现有重试规则\n失败最多重试两次。', ts);
    app.db.prepare('INSERT INTO memories (project_id, task_id, summary, created_at, archived) VALUES (?, ?, ?, ?, 0)')
      .run(p2.id, task.id, '## 其他项目秘密\n不得进入项目 1。', ts);

    const notDone = (await rq('POST', '/api/tasks', { project_id: 1, title: '未完成' })).data;
    const invalid = await rq('POST', `/api/tasks/${notDone.id}/memory-review/start`, { agent: 'codex' });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.data.error.code, 'INVALID_TRANSITION');
    assert.equal((await rq('POST', `/api/tasks/${task.id}/memory-review/start`, {})).status, 400);

    const started = await rq('POST', `/api/tasks/${task.id}/memory-review/start`, { agent: 'codex', model: 'gpt-test' });
    assert.equal(started.status, 202);
    assert.equal(started.data.analysis.status, 'running');
    assert.match(promptOfLast(), /现有重试规则/);
    assert.match(promptOfLast(), /验收标准：保留稳定的重试规则/);
    assert.doesNotMatch(promptOfLast(), /其他项目秘密/);
    const locked = await rq('POST', `/api/tasks/${task.id}/comments`, { author: 'user', body: '运行中不能写' });
    assert.equal(locked.status, 409);
    assert.equal(locked.data.error.code, 'MEMORY_ANALYSIS_IN_PROGRESS');

    const items = [{
      title: '失败重试上限',
      content: '失败最多重试两次，并保留最后一次错误。',
      reason: '稳定业务规则',
      relation: 'new',
      evidence: '任务描述；用户验收',
    }];
    const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ items }) } });
    procs[0].proc.stdout.emit('data', Buffer.from(`${message}\n`));
    procs[0].proc.emit('close', 0, null);
    let review;
    for (let i = 0; i < 50; i += 1) {
      review = (await rq('GET', `/api/tasks/${task.id}/memory-review`)).data;
      if (review.analysis?.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(review.analysis.status, 'completed');
    assert.equal(review.memories.length, 1);
    assert.equal(review.candidates.length, 1);
    assert.deepEqual((await rq('GET', '/api/projects/1/memories')).data.memories.map((memory) => memory.summary), ['## 现有重试规则\n失败最多重试两次。']);

    const applied = await rq('POST', `/api/tasks/${task.id}/memory-review/apply`, {
      analysis_id: review.analysis.id,
      selected_ids: [review.candidates[0].id],
      confirmed_ids: [],
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.data.applied, 1);
    assert.equal(applied.data.review.memories.length, 2);
    assert.equal((await rq('GET', `/api/tasks/${task.id}`)).data.status, 'done');

    const second = await rq('POST', `/api/tasks/${task.id}/memory-review/start`, { agent: 'codex' });
    assert.equal(second.status, 202);
    assert.equal(second.data.analysis.status, 'running');
    const cancelled = await rq('POST', `/api/tasks/${task.id}/memory-review/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.data.analysis.status, 'cancelled');
    assert.equal(procs[1].proc.killed, true);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
