// 额度查询：DeepSeek（Reasonix）钱包余额 / Kimi 订阅用量 / Codex（OpenAI 兼容）计费 / Genispace（codex 上游中转平台）账户余额。
// 全部是元数据/钱包接口，不消耗模型 token。凭证只在本机读取，结果不含任何密钥。
// 结果缓存（默认 60s），前端展开额度区时调用。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 从 .env 风格文件里取某个 KEY（容忍引号/注释）
function readEnvValue(file, key) {
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const m = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.+?)\\s*$`).exec(line);
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* 文件不存在 */ }
  return null;
}

// config.toml 里 model_provider = "X" 指向的 [model_providers.X] 段的 base_url（朴素解析，够用即可）
function readCodexProvider(configToml) {
  let text;
  try { text = readFileSync(configToml, 'utf8'); } catch { return null; }
  const strip = (l) => l.replace(/#.*$/, '');
  const pm = /^\s*model_provider\s*=\s*"([^"]+)"/m.exec(text.split('\n').map(strip).join('\n'));
  if (!pm) return null;
  const section = new RegExp(`^\\s*\\[model_providers\\.${pm[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*$`, 'm');
  const sm = section.exec(text);
  if (!sm) return null;
  const rest = text.slice(sm.index + sm[0].length);
  const end = rest.search(/^\s*\[/m);
  const body = end === -1 ? rest : rest.slice(0, end);
  const bm = /^\s*base_url\s*=\s*"([^"]+)"/m.exec(body);
  return bm ? { name: pm[1], baseUrl: bm[1].replace(/\/+$/, '') } : null;
}

async function qDeepseek({ home, fetchImpl }) {
  const envFile = join(home, '.reasonix', '.env');
  const key = readEnvValue(envFile, 'DEEPSEEK_API_KEY');
  if (!key) return { ok: false, error: '未找到 ~/.reasonix/.env 的 DEEPSEEK_API_KEY' };
  const res = await fetchImpl('https://api.deepseek.com/user/balance', {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return { ok: false, error: `deepseek 余额接口 HTTP ${res.status}` };
  const j = await res.json();
  const b = j.balance_infos?.find((x) => x.currency === 'CNY') || j.balance_infos?.[0];
  if (!b) return { ok: false, error: '余额接口返回异常' };
  return { ok: true, balance: b.total_balance, currency: b.currency };
}

// Kimi Code OAuth 自动刷新：access_token 有效期只有 900s（15 分钟），过期时用
// refresh_token 走官方端点换新（与 kimi CLI 同一套，client_id 是 Kimi Code 公共
// OAuth 客户端），成功后回写凭证文件（refresh_token 会轮换，必须回写）；
// 刷新失败才报「已过期」。
const KIMI_OAUTH_URL = 'https://auth.kimi.com/api/oauth/token';
const KIMI_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';

async function refreshKimiToken(credFile, cred, fetchImpl) {
  const res = await fetchImpl(KIMI_OAUTH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      client_id: KIMI_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: cred.refresh_token,
    }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const j = await res.json().catch(() => null);
  if (!j?.access_token) return null;
  const next = {
    ...cred,
    access_token: j.access_token,
    // 响应没带新 refresh_token 时保留旧的；带了必须换掉（旧的可能随即作废）
    refresh_token: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : cred.refresh_token,
    expires_in: j.expires_in ?? cred.expires_in,
    expires_at: Math.floor(Date.now() / 1000) + Number(j.expires_in ?? 900),
  };
  let writeError = null;
  try { writeFileSync(credFile, JSON.stringify(next)); } catch (err) { writeError = err.message; }
  return { cred: next, writeError };
}

async function qKimi({ home, fetchImpl }) {
  const credFile = join(home, '.kimi-code', 'credentials', 'kimi-code.json');
  if (!existsSync(credFile)) return { ok: false, error: '未找到 kimi 登录凭证（~/.kimi-code）' };
  let cred;
  try { cred = JSON.parse(readFileSync(credFile, 'utf8')); } catch { return { ok: false, error: 'kimi 凭证文件损坏' }; }
  if (!cred.access_token) return { ok: false, error: 'kimi 凭证缺少 access_token' };
  let note = null;
  if (cred.expires_at && cred.expires_at * 1000 <= Date.now()) {
    if (!cred.refresh_token) return { ok: false, error: 'kimi 凭证已过期，请在本机运行一次 kimi 刷新' };
    const r = await refreshKimiToken(credFile, cred, fetchImpl);
    if (!r) return { ok: false, error: 'kimi 凭证已过期且自动刷新失败，请在本机运行一次 kimi 重新登录' };
    cred = r.cred;
    if (r.writeError) note = `已自动刷新，但新凭证回写失败（${r.writeError}），下次可能需再次刷新`;
  }
  const res = await fetchImpl('https://api.kimi.com/coding/v1/usages', {
    headers: { authorization: `Bearer ${cred.access_token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return { ok: false, error: `kimi 用量接口 HTTP ${res.status}` };
  const j = await res.json();
  const win = j.limits?.[0]?.detail;
  const wallet = j.boosterWallet?.balance;
  return {
    ok: true,
    plan: j.user?.membership?.level ?? null,
    weekly: j.usage ? {
      limit: Number(j.usage.limit), used: Number(j.usage.used),
      remaining: Number(j.usage.remaining), reset_time: j.usage.resetTime,
    } : null,
    window: win ? {
      minutes: (j.limits[0].window?.duration ?? 300),
      limit: Number(win.limit), used: Number(win.used), remaining: Number(win.remaining),
      reset_time: win.resetTime ?? null,
    } : null,
    // boosterWallet 金额单位是纳元（1e9 = ¥1）
    extra_balance: wallet?.amountLeft != null ? Math.round(Number(wallet.amountLeft) / 1e7) / 100 : null,
    ...(note ? { note } : {}),
  };
}

async function qCodex({ home, fetchImpl }) {
  const provider = readCodexProvider(join(home, '.codex', 'config.toml'));
  let key = null;
  try { key = JSON.parse(readFileSync(join(home, '.codex', 'auth.json'), 'utf8')).OPENAI_API_KEY; } catch { /* 无 auth.json */ }
  if (!key) return { ok: false, error: 'codex 未使用 API key 登录（ChatGPT 登录暂无额度接口）' };
  if (!provider) return { ok: false, error: '未在 ~/.codex/config.toml 找到 provider base_url' };
  // OpenAI 标准计费端点；第三方中转站大多没有，404 就报不支持
  for (const p of ['/v1/dashboard/billing/subscription', '/v1/dashboard/billing/credit_grants']) {
    const res = await fetchImpl(`${provider.baseUrl}${p}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 404) continue;
    if (!res.ok) return { ok: false, error: `codex 计费接口 HTTP ${res.status}` };
    const j = await res.json();
    if (j.total_available != null) return { ok: true, balance: String(j.total_available), currency: 'USD', provider: provider.name };
    if (j.hard_limit_usd != null) return { ok: true, balance: String(j.hard_limit_usd), currency: 'USD（限额）', provider: provider.name };
    return { ok: false, error: '计费接口返回无法解析' };
  }
  return { ok: false, error: `provider「${provider.name}」未提供标准余额接口` };
}

const safe = (fn) => async (ctx) => {
  try { return await fn(ctx); } catch (err) { return { ok: false, error: err.message }; }
};

// Genispace（codex 的上游中转平台）账户余额。settings.genispace_key（设置页手动配置的平台 key）优先；
// 否则从 CC Switch 自动发现：codex 的 config.toml 只指向 CC Switch 本机代理
// （127.0.0.1:15721，bearer 为 PROXY_MANAGED 由代理注入真 key），真实 provider 配置存
// ~/.cc-switch/cc-switch.db 的 providers 表（settings_config JSON：auth.OPENAI_API_KEY + config TOML 里的 base_url）。
// 凭证是平台 API key（30-40 位字母数字）时：可直接作 Bearer 调 genispace 平台接口
// GET https://api.genispace.cn/api/billing/account（实测返回 tokenBalance / totalTokensUsed）；
// 网关 relay key（sk- 前缀）时回落到网关的 /v1/dashboard/billing/usage——但 subscription 对
// UnlimitedQuota token 返回伪造的 100000000，只有累计用量可信，无法给出余额。
function readCcSwitchGenispaceProvider(home) {
  let db = null;
  try {
    db = new DatabaseSync(join(home, '.cc-switch', 'cc-switch.db'), { readOnly: true });
    const rows = db.prepare("SELECT settings_config FROM providers WHERE app_type = 'codex'").all();
    for (const row of rows) {
      let cfg = null;
      try { cfg = JSON.parse(row.settings_config); } catch { continue; }
      const key = cfg?.auth?.OPENAI_API_KEY;
      const baseUrl = (/base_url\s*=\s*"([^"]+)"/.exec(cfg?.config || '')?.[1] ?? '').replace(/\/+$/, '');
      if (key && baseUrl.includes('genispace')) return { key, baseUrl };
    }
  } catch { /* 无 cc-switch.db 或读失败 */ } finally {
    try { db?.close(); } catch { /* 忽略 */ }
  }
  return null;
}

async function qGenispace({ home, fetchImpl, getGenispaceKey }) {
  const signal = AbortSignal.timeout(8000);
  // settings.genispace_key 手动配置优先（不依赖 CC Switch 配置文件）
  const storedKey = getGenispaceKey?.() || null;
  if (storedKey) {
    if (!/^[A-Za-z0-9]{30,40}$/.test(storedKey)) return { ok: false, error: 'settings.genispace_key 不是平台 API key 格式（30-40 位字母数字）' };
    const res = await fetchImpl('https://api.genispace.cn/api/billing/account', { headers: { authorization: `Bearer ${storedKey}` }, signal });
    if (!res.ok) return { ok: false, error: `genispace 账户接口 HTTP ${res.status}` };
    const j = await res.json();
    if (j?.success !== true || j.data?.tokenBalance == null) return { ok: false, error: 'genispace 账户接口返回异常' };
    return { ok: true, tokens: Number(j.data.tokenBalance), tokens_used: Number(j.data.totalTokensUsed ?? 0) };
  }
  const p = readCcSwitchGenispaceProvider(home);
  if (!p) return { ok: false, error: '未在 CC Switch 配置中找到 Genispace provider（~/.cc-switch/cc-switch.db）；也可在设置页手动配置 Genispace API Key' };
  const headers = { authorization: `Bearer ${p.key}` };
  // 平台 API key（30-40 位字母数字）：调平台账户接口
  if (/^[A-Za-z0-9]{30,40}$/.test(p.key)) {
    // 网关地址 https://models.genispace.cn/v1 → 平台接口 https://api.genispace.cn（缺 baseUrl 时用默认域名）
    const apiBase = p.baseUrl ? p.baseUrl.replace(/^(https?:\/\/)models\./, '$1api.').replace(/\/v1$/, '') : 'https://api.genispace.cn';
    const res = await fetchImpl(`${apiBase}/api/billing/account`, { headers, signal });
    if (!res.ok) return { ok: false, error: `genispace 账户接口 HTTP ${res.status}` };
    const j = await res.json();
    if (j?.success !== true || j.data?.tokenBalance == null) return { ok: false, error: 'genispace 账户接口返回异常' };
    return { ok: true, tokens: Number(j.data.tokenBalance), tokens_used: Number(j.data.totalTokensUsed ?? 0) };
  }
  // 网关 relay key：只有累计用量可信（subscription 对 UnlimitedQuota token 是伪造的 100000000）
  const res = await fetchImpl(`${p.baseUrl}/dashboard/billing/usage`, { headers, signal });
  if (!res.ok) return { ok: false, error: `genispace 网关用量接口 HTTP ${res.status}` };
  const j = await res.json();
  if (j?.total_usage == null) return { ok: false, error: 'genispace 网关用量接口返回异常' };
  return { ok: true, tokens: null, tokens_used: null, usage_total: Number(j.total_usage) };
}

export function createQuota({ fetchImpl = fetch, home = homedir(), cacheMs = 60_000, getGenispaceKey = null } = {}) {
  const ctx = { home, fetchImpl, getGenispaceKey };
  const query = { deepseek: safe(qDeepseek), kimi: safe(qKimi), codex: safe(qCodex), genispace: safe(qGenispace) };
  let cache = null;
  let cacheAt = 0;
  async function get({ refresh = false } = {}) {
    if (!refresh && cache && Date.now() - cacheAt < cacheMs) return cache;
    const [deepseek, kimi, codex, genispace] = await Promise.all([
      query.deepseek(ctx), query.kimi(ctx), query.codex(ctx), query.genispace(ctx),
    ]);
    cache = { fetched_at: new Date().toISOString(), deepseek, kimi, codex, genispace };
    cacheAt = Date.now();
    return cache;
  }
  return { get };
}
