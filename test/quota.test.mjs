// quota.mjs 单元测试：重点是 kimi 凭证过期自动刷新（createQuota 支持 home/fetchImpl 注入）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQuota } from '../server/quota.mjs';

function makeHome(cred) {
  const home = mkdtempSync(join(tmpdir(), 'quota-test-'));
  const dir = join(home, '.kimi-code', 'credentials');
  mkdirSync(dir, { recursive: true });
  if (cred) writeFileSync(join(dir, 'kimi-code.json'), JSON.stringify(cred));
  return home;
}

const future = () => Math.floor(Date.now() / 1000) + 3600;
const past = () => Math.floor(Date.now() / 1000) - 3600;

const USAGE_JSON = { user: { membership: { level: 'pro' } }, usage: { limit: 100, used: 5, remaining: 95, resetTime: 'x' } };

// 记录调用并按 URL 分发响应的假 fetch
function fakeFetch(handlers) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    const h = handlers.find((x) => url.startsWith(x.url));
    if (!h) throw new Error(`unexpected fetch: ${url}`);
    return {
      ok: h.ok ?? true,
      status: h.status ?? 200,
      json: async () => h.json,
    };
  };
  fn.calls = calls;
  return fn;
}

const CRED = { access_token: 'old-access', refresh_token: 'old-refresh', expires_in: 900, scope: 'kimi-code', token_type: 'Bearer' };

test('kimi 未过期：直接查用量，不发刷新请求', async () => {
  const home = makeHome({ ...CRED, expires_at: future() });
  const fetchImpl = fakeFetch([{ url: 'https://api.kimi.com/coding/v1/usages', json: USAGE_JSON }]);
  const q = createQuota({ home, fetchImpl });
  const r = await q.get();
  assert.equal(r.kimi.ok, true);
  assert.equal(r.kimi.plan, 'pro');
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('auth.kimi.com')).length, 0);
  rmSync(home, { recursive: true, force: true });
});

test('kimi 过期：自动用 refresh_token 换新、回写凭证文件、用新 token 查询', async () => {
  const home = makeHome({ ...CRED, expires_at: past() });
  const fetchImpl = fakeFetch([
    { url: 'https://auth.kimi.com/api/oauth/token', json: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 900, token_type: 'Bearer' } },
    { url: 'https://api.kimi.com/coding/v1/usages', json: USAGE_JSON },
  ]);
  const q = createQuota({ home, fetchImpl });
  const r = await q.get();
  assert.equal(r.kimi.ok, true);
  // 刷新请求：form 编码、grant_type/client_id/旧 refresh_token 正确
  const refresh = fetchImpl.calls.find((c) => c.url.includes('auth.kimi.com'));
  assert.equal(refresh.opts.method, 'POST');
  const body = new URLSearchParams(refresh.opts.body);
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'old-refresh');
  assert.ok(body.get('client_id'));
  // 用量查询带新 access_token
  const usage = fetchImpl.calls.find((c) => c.url.includes('usages'));
  assert.equal(usage.opts.headers.authorization, 'Bearer new-access');
  // 凭证文件已回写：新 token、refresh_token 轮换、expires_at 在未来
  const saved = JSON.parse(readFileSync(join(home, '.kimi-code', 'credentials', 'kimi-code.json'), 'utf8'));
  assert.equal(saved.access_token, 'new-access');
  assert.equal(saved.refresh_token, 'new-refresh');
  assert.ok(saved.expires_at * 1000 > Date.now());
  assert.equal(saved.scope, 'kimi-code'); // 原有字段保留
  rmSync(home, { recursive: true, force: true });
});

test('kimi 过期 + refresh 响应缺 refresh_token：保留旧 refresh_token', async () => {
  const home = makeHome({ ...CRED, expires_at: past() });
  const fetchImpl = fakeFetch([
    { url: 'https://auth.kimi.com/api/oauth/token', json: { access_token: 'new-access', expires_in: 900 } },
    { url: 'https://api.kimi.com/coding/v1/usages', json: USAGE_JSON },
  ]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.kimi.ok, true);
  const saved = JSON.parse(readFileSync(join(home, '.kimi-code', 'credentials', 'kimi-code.json'), 'utf8'));
  assert.equal(saved.refresh_token, 'old-refresh');
  rmSync(home, { recursive: true, force: true });
});

test('kimi 过期 + 刷新被拒（401）：报过期错误，不查用量，不泄漏 token', async () => {
  const home = makeHome({ ...CRED, expires_at: past() });
  const fetchImpl = fakeFetch([{ url: 'https://auth.kimi.com/api/oauth/token', ok: false, status: 401 }]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.kimi.ok, false);
  assert.match(r.kimi.error, /已过期/);
  assert.ok(!r.kimi.error.includes('old-refresh'));
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('usages')).length, 0);
  rmSync(home, { recursive: true, force: true });
});

test('kimi 过期 + 无 refresh_token：直接报过期，不发任何请求', async () => {
  const home = makeHome({ access_token: 'old-access', expires_at: past() });
  const fetchImpl = fakeFetch([]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.kimi.ok, false);
  assert.match(r.kimi.error, /已过期/);
  assert.equal(fetchImpl.calls.length, 0);
  rmSync(home, { recursive: true, force: true });
});

test('kimi 过期 + 刷新成功但凭证回写失败：本次查询仍成功并带 note', async () => {
  const home = makeHome({ ...CRED, expires_at: past() });
  const credFile = join(home, '.kimi-code', 'credentials', 'kimi-code.json');
  chmodSync(credFile, 0o444); // 只读 → 回写失败
  const fetchImpl = fakeFetch([
    { url: 'https://auth.kimi.com/api/oauth/token', json: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 900 } },
    { url: 'https://api.kimi.com/coding/v1/usages', json: USAGE_JSON },
  ]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.kimi.ok, true);
  assert.match(r.kimi.note ?? '', /回写失败/);
  chmodSync(credFile, 0o600);
  rmSync(home, { recursive: true, force: true });
});

test('kimi 无凭证文件 / 凭证损坏 / 缺 access_token 的报错保持原样', async () => {
  const r1 = await createQuota({ home: makeHome(null), fetchImpl: fakeFetch([]) }).get();
  assert.match(r1.kimi.error, /未找到/);
  const home2 = mkdtempSync(join(tmpdir(), 'quota-test-'));
  mkdirSync(join(home2, '.kimi-code', 'credentials'), { recursive: true });
  writeFileSync(join(home2, '.kimi-code', 'credentials', 'kimi-code.json'), '{bad json');
  const r2 = await createQuota({ home: home2, fetchImpl: fakeFetch([]) }).get();
  assert.match(r2.kimi.error, /损坏/);
  const r3 = await createQuota({ home: makeHome({ refresh_token: 'x' }), fetchImpl: fakeFetch([]) }).get();
  assert.match(r3.kimi.error, /缺少 access_token/);
  rmSync(home2, { recursive: true, force: true });
});

// ---------- genispace（codex 上游中转平台）余额 ----------

import { DatabaseSync } from 'node:sqlite';

// 造一个带 Genispace provider 的假 CC Switch 配置库
function makeCcSwitchHome({ key, baseUrl }) {
  const home = mkdtempSync(join(tmpdir(), 'quota-test-'));
  const dir = join(home, '.cc-switch');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'cc-switch.db'));
  db.exec('CREATE TABLE providers (id TEXT PRIMARY KEY, app_type TEXT NOT NULL, settings_config TEXT NOT NULL)');
  db.prepare("INSERT INTO providers (id, app_type, settings_config) VALUES ('geni1', 'codex', ?)")
    .run(JSON.stringify({ auth: { OPENAI_API_KEY: key }, config: `base_url = "${baseUrl}"` }));
  db.close();
  return home;
}

test('genispace：平台 API key 走 /api/billing/account，返回算力余额与累计用量', async () => {
  const key = 'A'.repeat(32); // 平台 key 格式：30-40 位字母数字
  const home = makeCcSwitchHome({ key, baseUrl: 'https://models.genispace.cn/v1' });
  const fetchImpl = fakeFetch([
    { url: 'https://api.genispace.cn/api/billing/account', json: { success: true, data: { tokenBalance: 96818, totalTokensUsed: 5374 } } },
  ]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.genispace.ok, true);
  assert.equal(r.genispace.tokens, 96818);
  assert.equal(r.genispace.tokens_used, 5374);
  // 网关域名 models.genispace.cn 推导为平台域名 api.genispace.cn；凭证只进请求头
  const call = fetchImpl.calls.find((c) => c.url.includes('genispace'));
  assert.equal(call.url, 'https://api.genispace.cn/api/billing/account');
  assert.equal(call.opts.headers.authorization, `Bearer ${key}`);
  rmSync(home, { recursive: true, force: true });
});

test('genispace：网关 relay key 回落 /v1/dashboard/billing/usage（subscription 是伪造值，只信累计用量）', async () => {
  const home = makeCcSwitchHome({ key: 'sk-relay', baseUrl: 'https://models.genispace.cn/v1' });
  const fetchImpl = fakeFetch([
    { url: 'https://models.genispace.cn/v1/dashboard/billing/usage', json: { object: 'list', total_usage: 506.7 } },
  ]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.genispace.ok, true);
  assert.equal(r.genispace.tokens, null); // relay key 查不到余额
  assert.equal(r.genispace.usage_total, 506.7);
  rmSync(home, { recursive: true, force: true });
});

test('genispace：无 CC Switch 配置时报错，不发任何请求', async () => {
  const home = mkdtempSync(join(tmpdir(), 'quota-test-'));
  const fetchImpl = fakeFetch([]);
  const r = await createQuota({ home, fetchImpl }).get();
  assert.equal(r.genispace.ok, false);
  assert.match(r.genispace.error, /CC Switch/);
  assert.equal(fetchImpl.calls.length, 0);
  rmSync(home, { recursive: true, force: true });
});

test('genispace：settings.genispace_key 手动配置优先于 CC Switch 自动发现', async () => {
  const storedKey = 'B'.repeat(32);
  const fetchImpl = fakeFetch([
    { url: 'https://api.genispace.cn/api/billing/account', json: { success: true, data: { tokenBalance: 50000, totalTokensUsed: 100 } } },
  ]);
  const r = await createQuota({ home: mkdtempSync(join(tmpdir(), 'quota-test-')), fetchImpl, getGenispaceKey: () => storedKey }).get();
  assert.equal(r.genispace.ok, true);
  assert.equal(r.genispace.tokens, 50000);
  const call = fetchImpl.calls.find((c) => c.url.includes('genispace'));
  assert.equal(call.opts.headers.authorization, `Bearer ${storedKey}`);
  // 手动 key 坏了时报错，不回落自动发现（避免配置错误静默绕过）
  const bad = await createQuota({ home: mkdtempSync(join(tmpdir(), 'quota-test-')), fetchImpl: fakeFetch([]), getGenispaceKey: () => 'bad!' }).get();
  assert.equal(bad.genispace.ok, false);
  assert.match(bad.genispace.error, /格式/);
});
