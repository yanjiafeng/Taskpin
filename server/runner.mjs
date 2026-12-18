// Agent 执行器：以子进程拉起 codex / kimi / reasonix / dsh（DeepSeek Harness）完成指定任务。
// 运行状态在内存中（服务重启即丢失跟踪，子进程随服务退出）。
// 打回重做/续跑时会用任务保存的 thread_id 恢复原 CLI 会话。
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTask, updateTask, claimTask, addComment, setTaskThread, setTaskLastRun, setTaskUsage, setTaskExecOpts, listTasks, defaultDbPath, resolveMainDir, getSettings, confirmMerge, AGENT_NAMES, DbError } from './db.mjs';
import { buildMemorySection, renderMemoryCheckProtocol } from './memory.mjs';
import { notifyTaskFinished } from './notify.mjs';

export { AGENT_NAMES };
export { buildMemorySection } from './memory.mjs';

const TASKCTL = fileURLToPath(new URL('../cli/taskctl.mjs', import.meta.url));

// 运行输出在内存中保留的尾部大小：抽屉里的终端式实时视图直接读这段缓冲
const OUTPUT_CAP = 65536;

// kimi 上下文压缩护栏默认值（设置页 compaction_guard 可覆盖）：压缩 warn 次写预警评论、
// stop 次自动停止并置 blocked。压缩是「摘要的摘要」，次数越多编码质量越容易漂移（#263 实测
// 2.4h 压了 6 次后回合中止）。检测通道：kimi -p 的 stdout 不打压缩事件，读会话日志
// ~/.kimi-code/sessions/<工作区hash>/session_*/logs/kimi-code.log 里的 full_compaction 请求行
export const COMPACTION_GUARD_DEFAULT = { enabled: true, warn: 2, stop: 3 };

// 定位本次 kimi 执行对应的会话目录：续跑（-S）直接按会话 id 找；新会话按 state.json 的
// cwd + createdAt 匹配（kimi 在进程启动时创建会话目录，首轮轮询可能还没出现，返回 null 下轮再试）
function findKimiSessionDir(kimiHome, { cwd, sinceMs, resumeId }) {
  const root = join(kimiHome, 'sessions');
  if (resumeId) {
    let ws;
    try { ws = readdirSync(root); } catch { return null; }
    for (const w of ws) {
      const dir = join(root, w, resumeId);
      if (existsSync(dir)) return dir;
    }
    return null;
  }
  let best = null;
  let bestAt = 0;
  let ws;
  try { ws = readdirSync(root); } catch { return null; }
  for (const w of ws) {
    let sessions;
    try { sessions = readdirSync(join(root, w)); } catch { continue; }
    for (const s of sessions) {
      if (!s.startsWith('session_')) continue;
      const dir = join(root, w, s);
      try {
        const st = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
        if (st.cwd === cwd && st.createdAt >= sinceMs - 5000 && st.createdAt > bestAt) {
          best = dir;
          bestAt = st.createdAt;
        }
      } catch { /* state.json 尚未写完或损坏，跳过 */ }
    }
  }
  return best;
}

// 数会话日志里发生过几次全量压缩（每次压缩一行 llm request + 一行 response，只数 request 行）
function countKimiCompactions(logPath) {
  let text;
  try { text = readFileSync(logPath, 'utf8'); } catch { return 0; } // 日志尚未创建
  let n = 0;
  for (const line of text.split('\n')) {
    if (line.includes('llm request') && line.includes('requestKind=full_compaction')) n++;
  }
  return n;
}

export const EFFORTS = ['low', 'medium', 'high']; // 思考强度（reasonix 生效）
// codex 的思考档位多一个 xhigh（codex 0.177 实测接受 model_reasoning_effort="xhigh"；reasonix 未验证，不跟着加）
export const CODEX_EFFORTS = [...EFFORTS, 'xhigh'];
export const CODEX_SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'];
// codex 实际可执行权限档：不含 read-only——看板执行协议要求 agent 写回（评论/流转/登记文档），
// 只读沙箱下 taskctl 写 SQLite 必然失败，执行注定「正常退出但什么都没干成」（#350 实测踩坑）
export const CODEX_PERMISSIONS = ['workspace-write', 'danger-full-access', 'approve-for-me', 'yolo'];
// reasonix 的权限模式（run --permission-mode）；看板的 codex 沙箱名会映射过去
export const REASONIX_MODES = ['manual', 'ask', 'auto', 'acceptEdits', 'dontAsk', 'plan', 'bypassPermissions'];
const REASONIX_MODE_MAP = { 'read-only': 'plan', 'workspace-write': 'auto', 'danger-full-access': 'bypassPermissions', yolo: 'bypassPermissions' };

// 各 agent 在执行弹框里可选的思考/权限档位（GET /api/agent-options 下发给前端）。
// yolo = 全自动跳过审批（codex：--dangerously-bypass-approvals-and-sandbox；reasonix：bypassPermissions；
// kimi 不支持：-p 与 -y/--auto 互斥，0.36.0 / 2.7.1 实测）。
// 模型清单是动态的，由 getAgentOptions() 读各家 CLI 本地配置补齐，这里只列档位。
export const AGENT_OPTIONS = {
  codex: { efforts: CODEX_EFFORTS, permissions: CODEX_PERMISSIONS },
  // kimi 的 -p 不能与 --auto/-y 组合，思考/权限不生效
  kimi: { efforts: [], permissions: [] },
  reasonix: { efforts: EFFORTS, permissions: [...REASONIX_MODES, 'yolo'] },
  // dsh（DeepSeek Harness）：headless 无 model/effort 参数（模型在 dsh 设置里配）；
  // 权限名与 codex 沙箱同名，经 DSH_PERMISSION_MODE 环境变量按次下发（yolo → danger-full-access）
  dsh: { efforts: [], permissions: [...CODEX_SANDBOXES, 'yolo'] },
};

// 从各家 CLI 的本地配置文件读可选模型清单（只读模型名/显示名，不碰凭证；文件不存在/解析失败则空数组）。
// codex：~/.codex/config.toml 的 model（CLI 无枚举能力，只能给到当前配置值）
// kimi：~/.kimi-code/config.toml 的 [models."<别名>"] 表（-m 接受模型别名）+ default_model
// reasonix：~/.reasonix/config.toml 的 [[providers]]（--model 接受 provider 名，label 带实际模型名）+ default_model
export function getAgentOptions() {
  const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };
  const opt = (agent, models, defaultModel) => ({ ...AGENT_OPTIONS[agent], models, defaultModel });

  let codexModels = [];
  let codexDefault = null;
  const codexToml = read(join(homedir(), '.codex', 'config.toml'));
  if (codexToml) {
    codexDefault = /^model\s*=\s*"([^"]+)"/m.exec(codexToml)?.[1] ?? null;
    if (codexDefault) codexModels = [{ id: codexDefault, label: `${codexDefault}（当前配置）` }];
  }

  const kimiModels = [];
  let kimiDefault = null;
  const kimiToml = read(join(homedir(), '.kimi-code', 'config.toml'));
  if (kimiToml) {
    kimiDefault = /^default_model\s*=\s*"([^"]+)"/m.exec(kimiToml)?.[1] ?? null;
    const re = /\[models\."([^"]+)"\]\n([\s\S]*?)(?=\n\[|$)/g;
    let m;
    while ((m = re.exec(kimiToml))) {
      const name = /display_name\s*=\s*"([^"]+)"/.exec(m[2])?.[1];
      kimiModels.push({ id: m[1], label: name ? `${name}（${m[1]}）` : m[1] });
    }
  }

  const reasonixModels = [];
  let reasonixDefault = null;
  const reasonixToml = read(join(homedir(), '.reasonix', 'config.toml'));
  if (reasonixToml) {
    reasonixDefault = /^default_model\s*=\s*"([^"]+)"/m.exec(reasonixToml)?.[1] ?? null;
    const re = /\[\[providers\]\]\n([\s\S]*?)(?=\n\[|$)/g;
    let m;
    while ((m = re.exec(reasonixToml))) {
      const name = /^name\s*=\s*"([^"]+)"/m.exec(m[1])?.[1];
      const model = /^model\s*=\s*"([^"]+)"/m.exec(m[1])?.[1];
      if (name) reasonixModels.push({ id: name, label: model ? `${name}（${model}）` : name });
    }
  }

  return {
    codex: opt('codex', codexModels, codexDefault),
    kimi: opt('kimi', kimiModels, kimiDefault),
    reasonix: opt('reasonix', reasonixModels, reasonixDefault),
    // dsh 的模型在 Web 设置页 / Cordis patch 层配置，没有可读的本地模型清单文件
    dsh: opt('dsh', [], null),
  };
}

// 各 agent 从 CLI 输出识别会话 id（输出滚动截断，必须边收边解析，取最后一处匹配）。
// codex 用 --json 事件流：首行 {"type":"thread.started","thread_id":"uuid"}；
// reasonix 是 stream-json 结果行的 session_id。
// Kimi 的工具输出可能原样带出其他任务的 resume 行，不能据此认领会话；统一按 state.json
// 定位本进程的新会话，续跑则直接使用 resumeId。
const SESSION_PATTERNS = {
  codex: /"thread_id":"([0-9a-f-]{36})"/g,
  reasonix: /"session_id":"([^"]+)"/g, // stream-json 事件流末尾的 {"type":"result"} 结果行
  // dsh headless 只在结束时打印最终 assistant 文本，无会话 id 可解析 → 不支持续跑
};

// 从 CLI 输出解析上下文/token 用量（详情抽屉「上下文大小」的数据源）。
// codex 用 --json：{"type":"turn.completed","usage":{input_tokens,cached_input_tokens,output_tokens,...}}；
// reasonix 结果行带 usage 字段；kimi 无输出 → null。
export function parseUsage(agent, output) {
  if (!output) return null;
  if (agent === 'codex') {
    const line = output.trim().split('\n').reverse().find((l) => l.startsWith('{"type":"turn.completed"'));
    if (line) {
      try {
        const u = JSON.parse(line).usage;
        if (u) {
          const input = u.input_tokens ?? 0;
          const outputTokens = u.output_tokens ?? 0;
          return { input_tokens: input, output_tokens: outputTokens, tokens: input + outputTokens };
        }
      } catch { /* 截断的半行 JSON，回落旧格式 */ }
    }
    // 旧版 codex 文本输出：尾部 "tokens used\n12,345"（会话累计）
    const m = /tokens used\s*\n\s*([\d,]+)/.exec(output);
    return m ? { tokens: Number(m[1].replace(/,/g, '')) } : null;
  }
  if (agent === 'reasonix') {
    const line = output.trim().split('\n').reverse().find((l) => l.startsWith('{"type":"result"'));
    if (!line) return null;
    try {
      const u = JSON.parse(line).usage;
      if (!u) return null;
      const input = u.input_tokens ?? 0;
      const outputTokens = u.output_tokens ?? 0;
      return { input_tokens: input, output_tokens: outputTokens, tokens: input + outputTokens };
    } catch { return null; }
  }
  if (agent === 'dsh') {
    // dsh headless 自身不打用量；dsh-taskpin 插件累计 assistant/message 事件的 usage，
    // 进程退出时打一行 `dsh-usage: {"input_tokens":N,"output_tokens":M}` 到 stderr
    const line = output.trim().split('\n').reverse().find((l) => l.startsWith('dsh-usage: '));
    if (!line) return null;
    try {
      const u = JSON.parse(line.slice('dsh-usage: '.length));
      const input = u.input_tokens ?? 0;
      const outputTokens = u.output_tokens ?? 0;
      return { input_tokens: input, output_tokens: outputTokens, tokens: input + outputTokens };
    } catch { return null; }
  }
  return null; // kimi -p 不输出用量
}

// reasonix 的权威成功信号是 JSON 结果行（subtype:"success" 且 is_error:false）。
// 实测存在任务成功完成但进程退出码为 1 的误报（其 changelog 也记载过 "-p 文本输出可能以码 1 退出且 stderr 为空"
// 的同类问题），所以 finish 先信结果行；无结果行或字段缺失时回退到退出码语义。
export function parseReasonixResult(output) {
  if (!output) return null;
  const line = output.trim().split('\n').reverse().find((l) => l.startsWith('{"type":"result"'));
  if (!line) return null;
  try { return JSON.parse(line); } catch { return null; }
}

// codex --json 事件流里提取最后一条 agent 发言（item.completed / agent_message），
// 替代原始 JSON 行作收尾评论尾部；找不到返回 null（回落原始尾部）
export function parseCodexLastMessage(output) {
  if (!output) return null;
  let last = null;
  for (const line of output.split('\n')) {
    if (!line.startsWith('{"type":"item.completed"')) continue;
    try {
      const item = JSON.parse(line).item;
      if (item?.type === 'agent_message' && typeof item.text === 'string' && item.text) last = item.text;
    } catch { /* 截断的半行 JSON，跳过 */ }
  }
  return last;
}

// reasonix 的 --resume 需要会话文件完整路径；按 session_id 在 Reasonix home 下定位
function findReasonixSessionFile(sessionId) {
  const projectsDir = join(process.env.REASONIX_HOME || join(homedir(), '.reasonix'), 'projects');
  try {
    for (const proj of readdirSync(projectsDir)) {
      const f = join(projectsDir, proj, 'sessions', `${sessionId}.jsonl`);
      if (existsSync(f)) return f;
    }
  } catch { /* Reasonix home 不存在 */ }
  return null;
}

// Windows 下服务进程若未继承用户 PATH，spawn('kimi') 会 ENOENT。
// 对常用安装位置做兜底：PATH 能找到就用 PATH，找不到时尝试各 agent 的默认绝对路径。
function resolveAgentBinary(agent) {
  if (process.platform !== 'win32') return agent;
  const home = homedir();
  const candidates = {
    codex: [join(home, '.codex', 'bin', 'codex.exe'), join(home, 'AppData', 'Roaming', 'npm', 'codex.cmd')],
    kimi: [join(home, '.kimi-code', 'bin', 'kimi.exe')],
    reasonix: [join(home, '.reasonix', 'bin', 'reasonix.exe')],
    dsh: [join(home, '.local', 'bin', 'dsh.exe'), join(home, 'AppData', 'Local', 'dsh', 'dsh.exe')],
  }[agent];
  if (!candidates) return agent;
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return agent;
}

export function buildCommand(agent, prompt, cwd, dbDir, { model, effort, permission, resumeId } = {}) {
  const cmd = resolveAgentBinary(agent);
  if (agent === 'codex') {
    const args = ['exec'];
    const yolo = permission === 'yolo'; // YOLO：跳过所有审批且无沙箱（--dangerously-bypass-approvals-and-sandbox）
    const afm = permission === 'approve-for-me'; // 自动评审档：approval 请求走自动 review（内部 workspace-write 沙箱）
    // --json：JSONL 事件流（thread.started 会话 id / item.completed 过程事件 / turn.completed 用量），
    // 替代易碎的文本横幅解析；reasonix 的 stream-json 是同款思路
    if (resumeId) {
      // resume 子命令没有 -s/--add-dir/--approve-for-me：沙箱用 -c 覆盖（自动评审档降级为 workspace-write），
      // 工作区可写根沿用原会话
      args.push('resume', '--skip-git-repo-check', '--json');
      if (yolo) args.push('--dangerously-bypass-approvals-and-sandbox');
      else if (afm) args.push('-c', 'sandbox_mode=workspace-write');
      else if (CODEX_SANDBOXES.includes(permission)) args.push('-c', `sandbox_mode=${permission}`);
    } else if (yolo) {
      // YOLO 与 -s/--add-dir 互斥（无沙箱即全机可写，无需放行看板库目录）
      args.push('--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '-C', cwd, '--json');
    } else if (afm) {
      // 自动评审档：内部 workspace-write 沙箱 + 额外放行看板数据库目录（0.177 实测可与 --add-dir 组合）
      args.push('--approve-for-me', '--skip-git-repo-check', '-C', cwd, '--add-dir', dbDir, '--json');
    } else {
      // workspace-write 沙箱 + 额外放行看板数据库目录（taskctl 要直写 SQLite）
      const sandbox = CODEX_SANDBOXES.includes(permission) ? permission : 'workspace-write';
      args.push('-s', sandbox, '--skip-git-repo-check', '-C', cwd, '--add-dir', dbDir, '--json');
    }
    if (model) args.push('-m', model);
    if (CODEX_EFFORTS.includes(effort)) args.push('-c', `model_reasoning_effort=${effort}`);
    if (resumeId) args.push(resumeId);
    args.push(prompt);
    return { cmd, args, cwd };
  }
  if (agent === 'kimi') {
    // 注意：kimi 的 -p 不能与 --auto/-y 组合（0.36.0 / 2.7.1 实测报错 Cannot combine --prompt with --yolo）；
    // kimi 的自动审批由 ~/.kimi-code/config.toml 的 default_permission_mode 控制，看板侧无法按次指定
    const args = [];
    if (resumeId) args.push('-S', resumeId);
    if (model) args.push('-m', model);
    args.push('-p', prompt);
    return { cmd, args, cwd };
  }
  if (agent === 'reasonix') {
    // reasonix run 是非交互模式；--resume 要会话文件完整路径（finish 时按 session_id 定位存库）。
    // stream-json：过程中持续输出 message/tool_dispatch/tool_result 等事件行（执行过程可见，
    // json 模式只在结束时输出一行结果）；末尾同样带 {"type":"result"} 结果行，usage/成功判定逻辑不变
    const perm = REASONIX_MODES.includes(permission) ? permission : REASONIX_MODE_MAP[permission] || 'auto';
    const args = ['run', '--dir', cwd, '--permission-mode', perm, '--add-dir', dbDir, '--output-format', 'stream-json'];
    if (resumeId) args.push('--resume', resumeId);
    if (model) args.push('--model', model);
    if (EFFORTS.includes(effort)) args.push('--effort', effort);
    args.push(prompt);
    return { cmd, args, cwd };
  }
  if (agent === 'dsh') {
    // DeepSeek Harness（dsh）：headless 一次性执行——新建会话、跑完、最终文本打 stdout，
    // completed 退出码 0 否则 1（契约与看板 finish 的退出码语义一致）。无 model/effort/resume
    // 参数（模型在 dsh 设置里配；会话 id 不输出 → 无法续跑，再执行自动新会话、靠评论继承记忆）。
    // 权限经 DSH_PERMISSION_MODE 下发（取值与 codex 沙箱同名；yolo → danger-full-access），
    // 默认 workspace-write：bash/写文件限工作区+临时目录，看板回写走 dsh-taskpin 插件工具（HTTP）。
    // headless 自身过程零输出：过程进度（发言/工具调用/结果）由 dsh-taskpin 插件订阅
    // session/event 实时写 stderr，与本捕获合并后在输出弹框可见。
    const perm = permission === 'yolo' ? 'danger-full-access'
      : CODEX_SANDBOXES.includes(permission) ? permission : 'workspace-write';
    return { cmd, args: ['--profile', 'headless', prompt], cwd, env: { DSH_PERMISSION_MODE: perm } };
  }
  throw new DbError('VALIDATION', `unknown agent: ${agent} (${AGENT_NAMES.join('|')})`);
}

// 记忆整理专用命令：只读取项目主目录，以及明确传入的附件/交付快照目录；
// 不传看板数据库目录，避免分析进程获得写入任务库的能力。
export function buildMemoryAnalysisCommand(agent, prompt, cwd, { model, readDirs = [] } = {}) {
  const cmd = resolveAgentBinary(agent);
  if (agent === 'codex') {
    const args = ['exec', '-s', 'read-only', '--skip-git-repo-check', '-C', cwd];
    for (const dir of [...new Set(readDirs.filter(Boolean))]) args.push('--add-dir', dir);
    args.push('--json');
    if (model) args.push('-m', model);
    args.push(prompt);
    return { cmd, args, cwd };
  }
  if (agent === 'kimi') {
    const args = [];
    if (model) args.push('-m', model);
    args.push('-p', prompt);
    return { cmd, args, cwd };
  }
  if (agent === 'reasonix') {
    const args = ['run', '--dir', cwd, '--permission-mode', 'plan', '--output-format', 'stream-json'];
    if (model) args.push('--model', model);
    args.push(prompt);
    return { cmd, args, cwd };
  }
  if (agent === 'dsh') {
    return { cmd, args: ['--profile', 'headless', prompt], cwd, env: { DSH_PERMISSION_MODE: 'read-only' } };
  }
  throw new DbError('VALIDATION', `unknown agent: ${agent} (${AGENT_NAMES.join('|')})`);
}

// 执行 prompt 模板（内置默认）。占位符：{{task_id}} {{tctl}} {{project_name}} {{scope}} {{claim_step}}
// （续跑/问答模板只用 {{task_id}} {{tctl}}）。用户可在设置页覆盖，存 settings 表 prompt_new/prompt_resume/prompt_qa。
export const PROMPT_DEFAULTS = {
  new: [
    '你是看板任务执行 Agent，负责完成任务 #{{task_id}}。看板 CLI：{{tctl}}',
    '',
    '项目「{{project_name}}」配置的查找范围（优先在这些路径下定位仓库，但不限于这些路径）：',
    '{{scope}}',
    '',
    '严格按以下流程执行：',
    '1. 若当前工作目录（项目主目录）存在 .taskpin/TASKBOARD_RULES.md，先通读它——那是本项目的规则；阅读下方「项目记忆」节，并执行关键词 memory search、写 [memory-check] 评论（详见末尾协议）',
    '2. {{tctl}} show {{task_id}} —— 完整阅读任务描述与全部评论（评论的 images 字段是图片绝对路径，需要时用读图工具查看）',
    '{{claim_step}}',
    '4. 验收标准检查（铁律）：若任务涉及代码改动/功能实现/文件产出（开发类），描述中必须有「验收标准」。没有 → 不要开始实现：comment（body 以 [提问] 开头，主动给出 2-4 条可验证的验收标准草案，如"运行 X 命令输出 Y"、"页面 Z 出现 W"）后 update --status blocked，等用户确认。拿不准算不算开发类时宁问勿猜；纯调研/问答类不强制',
    '5. 开工确认（铁律）：开发类任务，只有任务描述或用户评论中明确出现「开工」二字时才允许开始实现。还没有 → 不要动手：comment（body 以 [提问] 开头，概述你的实现计划/方案要点，请用户确认后回复「开工」）后 update --status blocked，等用户确认（答复会触发续跑，届时再动工）。与第 4 步的验收标准同时缺失时，合并成一条 [提问] 一次问清；纯调研/问答类不受限',
    '6. 在上述路径下定位对应仓库，完成实现，并运行相关测试自验证；开发类任务须对照描述中的「验收标准」逐条验证',
    '7. 若本轮生成或更新了 Markdown 交付文档或 HTML 页面，必须逐份登记：{{tctl}} doc add {{task_id}} --path <项目主目录内的文件路径> --title <展示标题>（DSH 改用 dsh-taskpin 的 taskboard_document 工具）。HTML 生成/更新后尽快登记，不必等收尾；登记返回 preview_url，交付评论附这个可点击链接。不要只写本地路径；同一文件重复登记会生成新版本。HTML 须为自包含单文件（内联 CSS/JS/资源），不要引用未登记的本地相对资源',
    "8. {{tctl}} comment {{task_id}} --author agent --body '<结果摘要：变更内容、验证命令与结果、验收标准逐项核对、遗留疑点>'",
    '9. {{tctl}} update {{task_id}} --status in_review --if-version <当前 version>',
    '',
    '需要用户决策或信息不全时，不要猜测：comment（body 以 [提问] 开头，列出问题和可选方案）后 update --status blocked，等用户答复并重新执行你（会续跑本会话）。无法解决的硬阻塞同样 comment 说明后置 blocked。',
    '里程碑落盘（铁律）：长任务每完成一个可独立验证的里程碑就 git commit 一次，并用 {{tctl}} comment {{task_id}} --author agent 写一条进度评论（已完成什么/下一步是什么）——执行可能被中断、或因上下文压缩超阈值被看板自动停止，未落盘的进度会丢失。',
    '进度评论 ≠ 交付（铁律）：进度评论只是里程碑汇报，发评论时不做任何状态流转；update --status in_review 只允许在本轮全部工作完成（实现完毕 + 自验证通过 + 验收标准逐条核对 + 交付评论已发）后执行一次。任务一离开「进行中」，看板约 10 秒后会强制回收本执行进程——提前流转等于中断自己剩余的工作。',
    '禁止将任务置为 done（done 只能由用户验收）。',
    '层次化内容用脑图：方案、分析、计划等多层结构，在评论中用 ```mindmap 围栏块表达（首行主题，之后每行一个节点、每深一级多两个空格缩进），看板会渲染成可折叠脑图；交付的 MD 文档用标题层级 + 嵌套列表组织，文档阅读器的「脑图」视图会按层级自动解析。',
    '沟通语言：所有写回看板的内容（评论、描述重写、[提问]）一律使用中文（代码、命令、标识符除外）。',
  ].join('\n'),
  resume: [
    '继续看板任务 #{{task_id}}（你之前执行过，本会话是续跑）。看板 CLI：{{tctl}}',
    '严格按以下流程执行：',
    '1. {{tctl}} show --compact {{task_id}} —— 重点阅读你上次交付/提问后用户新写的评论（答复或验收意见；images 字段是图片绝对路径，用读图工具查看）。--compact 会折叠早期评论并剔除 [runner] 进程记录以节省上下文；确需全文时去掉 --compact 重读',
    '2. 若主目录存在 .taskpin/TASKBOARD_RULES.md，按需参考；重新阅读下方「项目记忆」节，并执行关键词 memory search、写 [memory-check] 评论（详见末尾协议；续跑也必须重新核对）',
    '3. 按答复/意见继续修改，并运行相关测试自验证；开发类任务对照描述中的「验收标准」逐条验证；标准仍缺失时不要猜：comment（body 以 [提问] 开头，给出验收标准草案）后 update --status blocked 等用户确认；开工确认同样适用：用户尚未明确说过「开工」（描述或任一用户评论含「开工」二字）时不要实现，comment（body 以 [提问] 开头，概述实现计划请用户回复「开工」）后 update --status blocked 等确认',
    '4. 若本轮生成或更新了 Markdown 交付文档或 HTML 页面，必须逐份登记：{{tctl}} doc add {{task_id}} --path <项目主目录内的文件路径> --title <展示标题>（DSH 改用 taskboard_document 工具）。HTML 生成/更新后尽快登记，不必等收尾；登记返回 preview_url，交付评论附这个可点击链接。同一文件重复登记会生成新版本。HTML 须为自包含单文件（内联 CSS/JS/资源），不要引用未登记的本地相对资源',
    "5. {{tctl}} comment {{task_id}} --author agent --body '<本轮变更摘要、验证结果、验收标准逐项核对、遗留疑点>'",
    '6. {{tctl}} update {{task_id}} --status in_review --if-version <当前 version>',
    '',
    '仍有需要用户决策的问题：comment（body 以 [提问] 开头，列出问题和可选方案）后 update --status blocked 等待答复，不要猜测。',
    '里程碑落盘（铁律）：长任务每完成一个可独立验证的里程碑就 git commit 一次，并用 {{tctl}} comment {{task_id}} --author agent 写一条进度评论——执行可能被中断、或因上下文压缩超阈值被看板自动停止，未落盘的进度会丢失。',
    '进度评论 ≠ 交付（铁律）：进度评论只是里程碑汇报，发评论时不做任何状态流转；update --status in_review 只允许在本轮全部工作完成（实现完毕 + 自验证通过 + 验收标准逐条核对 + 交付评论已发）后执行一次。任务一离开「进行中」，看板约 10 秒后会强制回收本执行进程——提前流转等于中断自己剩余的工作。',
    '禁止将任务置为 done（done 只能由用户验收）。',
    '层次化内容用脑图：方案、分析、计划等多层结构，在评论中用 ```mindmap 围栏块表达（首行主题，之后每行一个节点、每深一级多两个空格缩进），看板会渲染成可折叠脑图；交付的 MD 文档用标题层级 + 嵌套列表组织，文档阅读器的「脑图」视图会按层级自动解析。',
    '沟通语言：所有写回看板的内容（评论、描述重写、[提问]）一律使用中文（代码、命令、标识符除外）。',
  ].join('\n'),
  qa: [
    '你是看板任务 #{{task_id}} 的问答 Agent：只讨论不实现（不改代码、不跑测试、不动项目文件，唯一允许的写操作见第 4 步）。看板 CLI：{{tctl}}',
    '',
    '严格按以下流程执行：',
    '1. 若当前工作目录（项目主目录）存在 .taskpin/TASKBOARD_RULES.md，先通读；阅读下方「项目记忆」节，并执行关键词 memory search、写 [memory-check] 评论（详见末尾协议）',
    '2. {{tctl}} show {{task_id}} —— 完整阅读任务描述与全部评论；若最近有你的 [提问]，重点读用户之后的答复',
    '3. 与用户讨论：澄清需求、目标、规则与约束、验收标准，或继续讨论你之前提出的问题。还需要用户补充时：comment（body 以 [提问] 开头，一次别问太多，给建议选项或草案），然后结束本轮等用户答复（会续跑本会话），不要修改任务状态',
    "4. 讨论充分后收尾：把结论结构化写回任务描述——{{tctl}} update {{task_id}} --if-version <当前 version> --desc '<重写后的描述，含 ## 需求 / ## 目标 / ## 规则与约束 / ## 验收标准（开发类任务必须有；给不出就先回第 3 步给草案问用户）>'；用户定下的跨任务规则可追加到主目录 .taskpin/TASKBOARD_RULES.md；收尾时提示用户：回复「开工」即启动实现（开发类任务未明确说「开工」不会动工）",
    "5. {{tctl}} comment {{task_id}} --author agent --body '<问答结论摘要>'",
    '6. 流转任务：未成熟回 backlog，已就绪进 todo，阻塞已解进 todo（{{tctl}} update --status backlog|todo --if-version <当前 version>）。禁止置 in_progress / in_review / done',
    '层次化内容用脑图：方案、分析、计划等多层结构，在评论中用 ```mindmap 围栏块表达（首行主题，之后每行一个节点、每深一级多两个空格缩进），看板会渲染成可折叠脑图；交付的 MD 文档用标题层级 + 嵌套列表组织，文档阅读器的「脑图」视图会按层级自动解析。',
    '沟通语言：所有写回看板的内容（评论、描述重写、[提问]）一律使用中文（代码、命令、标识符除外）。',
  ].join('\n'),
  // 融合模式（merge）：把多个源任务「合并+融合」成草案任务 #{{task_id}}。
  // 执行即进「进行中」（同 execute 自动认领），只产出融合后的描述，收尾交付待验收；
  // 确认/放弃是用户的隐式信号：对草案发起执行=确认（源任务自动取消），取消草案=放弃（源任务保留）。
  merge: [
    '你是看板任务融合 Agent，负责把多个源任务「合并+融合」成草案任务 #{{task_id}}。看板 CLI：{{tctl}}',
    '',
    '项目「{{project_name}}」配置的查找范围（优先在这些路径下定位仓库，但不限于这些路径）：',
    '{{scope}}',
    '',
    '源任务：{{sources}}',
    '',
    '严格按以下流程执行：',
    '1. 若当前工作目录存在 .taskpin/TASKBOARD_RULES.md，先通读它；阅读下方「项目记忆」节，并执行关键词 memory search、写 [memory-check] 评论（详见末尾协议）',
    '2. {{tctl}} show {{task_id}} 读草案，再逐个 {{tctl}} show <源任务id> 完整阅读描述与全部评论（含调研结论与验收标准；images 字段是图片绝对路径，需要时用读图工具查看）',
    '3. 融合（不是拼接）：识别源任务间相同的部分、或都涉及修改同一功能的部分，统一成一个大需求；进一步融合它们的修改方案——去重、统一口径、发现方案矛盾并给出取舍（取舍必须写理由）',
    '4. 无法融合（诉求互相冲突且无取舍依据）时：不要强行合并——comment（body 以 [提问] 开头，列出冲突点与可选方案）后 update --status blocked，等用户裁决',
    "5. 融合成功：{{tctl}} update {{task_id}} --if-version <当前 version> --desc '<重写后的描述>'，结构必须包含：",
    '   ## 需求 / ## 目标 —— 融合后的统一表述，不是源任务的罗列',
    '   ## 来源任务 —— 列出全部源任务编号与各自一句话核心诉求（保留溯源）',
    '   ## 融合说明 —— 哪些部分被合并去重、哪些方案有矛盾、取了哪个舍了哪个、理由（用户据此验收融合质量）',
    '   ## 验收标准 —— 各源任务的验收标准逐条保留（标注来自哪个任务），外加融合后的整体标准；一条都不许丢',
    "6. {{tctl}} comment {{task_id}} --author agent --body '<融合摘要：融合思路、主要取舍、遗留疑点>'",
    '7. {{tctl}} update {{task_id}} --status in_review --if-version <当前 version>（交付融合结果，等用户验收）',
    '',
    '不要修改任何源任务。不要实现需求本身——你只负责融合出方案描述。',
    '用户接下来的动作语义：对草案发起执行 = 确认合并（源任务自动取消，无需你操作）；取消草案 = 放弃合并（源任务保留）。',
    '禁止将任务置为 done（done 只能由用户验收）。',
    '层次化内容用脑图：方案、分析、计划等多层结构，在评论中用 ```mindmap 围栏块表达（首行主题，之后每行一个节点、每深一级多两个空格缩进），看板会渲染成可折叠脑图；交付的 MD 文档用标题层级 + 嵌套列表组织，文档阅读器的「脑图」视图会按层级自动解析。',
    '沟通语言：所有写回看板的内容（评论、描述重写、[提问]）一律使用中文（代码、命令、标识符除外）。',
  ].join('\n'),
};

// 自动认领提示词：复制贴给常驻 Agent 会话（终端里的 codex/kimi/reasonix），
// 让它循环认领 todo 任务执行。经 GET /api/prompt-defaults 暴露给设置页。
export const AUTO_CLAIM_PROMPT = [
  `你是看板任务认领循环 Agent。看板 CLI：node ${TASKCTL}（下文简称 taskctl，所有命令默认输出 JSON）。`,
  '',
  '循环执行：',
  '1. taskctl list --status todo —— 查看待办任务',
  '2. 有待办：选优先级最高（high > normal > low）、同优先级取 id 最小的任务，走下面的认领流程，做完继续下一轮',
  '3. 没有待办：sleep 300 后再查，不要空转',
  '',
  '认领流程（每个任务）：',
  '1. taskctl show <id> —— 完整阅读任务描述与全部评论（评论里可能有验收标准和前轮进展；images 字段是图片绝对路径，用读图工具查看）',
  '2. taskctl claim <id> —— 原子认领；返回 CLAIM_CONFLICT 说明已被抢走，放弃它换下一个。成功的返回里必须阅读 memory_brief',
  '3. 从任务标题、需求和验收标准提取 2-5 个关键词，执行 taskctl memory search --project <项目ID> "<关键词>"；核对返回结果与 memory_brief',
  '4. 开始实现前必须写一条以 [memory-check] 开头的评论，明确列出采用哪些记忆、哪些无关、是否存在冲突；没有相关记忆也必须写「未发现与本任务相关的项目记忆」',
  '5. 在任务描述指定的仓库完成实现（show 返回的 project_paths 是查找范围提示，不限于此），运行相关测试自验证',
  '6. 若生成或更新了 Markdown 交付文档或 HTML 页面，逐份执行 taskctl doc add <id> --path <项目主目录内的文件路径> --title <展示标题> 登记；HTML 生成/更新后尽快登记，不必等收尾，并把返回的 preview_url 附到评论。不要只写本地路径；同一文件重复登记会生成新版本。HTML 须为自包含单文件（内联 CSS/JS/资源），不要引用未登记的本地相对资源',
  "7. taskctl comment <id> --author agent --body '<结果摘要：变更内容、验证命令与结果、遗留疑点>'",
  '8. taskctl update <id> --status in_review --if-version <当前 version> —— 交付待验收',
  '9. 需要用户决策或信息不全：comment（body 以 [提问] 开头，列出问题和可选方案）后 update --status blocked；硬阻塞同样 comment 说明后置 blocked',
  '',
  '铁律：',
  '- 进度评论 ≠ 交付：里程碑汇报只发评论、不流转状态；只有本轮全部工作完成（实现 + 自验证 + 验收标准逐条核对 + 交付评论已发）后才 update --status in_review——任务一离开「进行中」，看板约 10 秒后会强制回收本进程，提前流转等于中断自己剩余的工作',
  '- 一次只认领一个任务；永远不要置 done（done 只能由用户验收，系统也会拒绝）',
  '- [memory-check] 是执行前硬门槛；不得省略，也不得把核对结论和结果摘要合并成一条评论',
  '- 更新必须带 --if-version；VERSION_CONFLICT 时重新 show 取最新 version 再重试，连续冲突则放弃并 comment 说明',
  '- 沟通语言：所有写回看板的内容（评论、描述重写、[提问]）一律使用中文（代码、命令、标识符除外）',
].join('\n');

// 模板里必须保留的占位符（否则 agent 拿不到任务 id 和 CLI 路径）
export const PROMPT_REQUIRED_PLACEHOLDERS = ['{{task_id}}', '{{tctl}}'];

function renderTemplate(tpl, vars) {
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function buildPrompt(task, projectPaths, { resume, mode, templates, agent, memorySection } = {}) {
  const tctl = `node ${TASKCTL}`;
  const kind = mode === 'qa' ? 'qa' : mode === 'merge' ? 'merge' : resume ? 'resume' : 'new';
  const tpl = templates?.[kind]?.trim() ? templates[kind] : PROMPT_DEFAULTS[kind];
  // 执行开始时看板已把任务流转到「进行中」（自动认领），无需 agent 再 claim
  const claimStep = `3. 任务已由看板自动认领进「进行中」，无需执行 claim，直接开始实现；若是打回重做，重点按最新评论中的验收意见修改`;
  const scope = projectPaths.length
    ? projectPaths.map((p) => `  - ${p}`).join('\n')
    : '  （未配置，先自行定位代码仓库）';
  // 融合模式：从草案的 merged_from（JSON [{id, version}]）取源任务 id 列表
  let sourceIds = [];
  try { sourceIds = (JSON.parse(task.merged_from || 'null') || []).map((s) => s.id); } catch { /* 非融合草案 */ }
  const prompt = renderTemplate(tpl, {
    task_id: String(task.id),
    tctl,
    project_name: task.project_name ?? '',
    scope,
    claim_step: claimStep,
    sources: sourceIds.length ? sourceIds.map((id) => `#${id}`).join(' ') : '（未记录，读草案描述里的「来源任务」）',
  });
  const memoryProtocol = renderMemoryCheckProtocol(task.id, task.project_id, agent);
  const withMemory = [prompt, memorySection, memoryProtocol].filter(Boolean).join('\n\n');
  // dsh 沙箱内 taskctl 直写看板数据库会被权限拦截；dsh-taskpin 插件工具走 HTTP 不受限
  if (agent === 'dsh') {
    return `${withMemory}\n\n环境提示：你运行在 DeepSeek Harness 中，已内置 taskboard_show / taskboard_memory_search / taskboard_comment / taskboard_update / taskboard_transition / taskboard_document 六个原生工具——回写看板和检索项目记忆优先用工具而不是 taskctl CLI。taskboard_show 默认 compact 折叠早期评论省 token，确需全文再传 compact=false。`;
  }
  return withMemory;
}

export function createRunner({ db, broadcast, dbPath, spawnFn = spawn, reapGraceMs = 10_000, reapPollMs = 2_000, compactionPollMs = 30_000, kimiHome = join(homedir(), '.kimi-code') } = {}) {
  const runs = new Map(); // taskId -> {task_id, agent, pid, started_at, proc, output}

  function publicRun({ proc, output, watcher, compactionWatcher, runCwd, spawnedAt, ...pub }) {
    return { ...pub, output_tail: output.trim().split('\n').slice(-5).join('\n') };
  }

  function list() {
    return [...runs.values()].map(publicRun);
  }

  // 运行中任务的实时输出（终端式视图用）；未在运行返回 null
  function output(taskId) {
    const run = runs.get(taskId);
    if (!run) return null;
    const { proc, watcher, compactionWatcher, runCwd, spawnedAt, ...pub } = run;
    return { ...pub };
  }

  function start(taskId, agent, options = {}) {
    if (!AGENT_NAMES.includes(agent)) {
      throw new DbError('VALIDATION', `unknown agent: ${agent} (${AGENT_NAMES.join('|')})`);
    }
    // execMode：execute=实现任务（执行即进进行中）；merge=融合（同样进进行中，只重写草案描述）；qa=问答（只讨论，不自动流转状态）
    const execMode = options.mode ?? 'execute';
    if (!['execute', 'qa', 'merge'].includes(execMode)) {
      throw new DbError('VALIDATION', `unknown mode: ${execMode} (execute|qa|merge)`);
    }
    const settings = getSettings(db);
    if (!settings.agents.includes(agent)) {
      throw new DbError('AGENT_DISABLED', `agent ${agent} 已在设置页停用`);
    }
    // codex 的 read-only 沙箱下 agent 无法写回看板（taskctl 写 SQLite 被拦），执行协议不可行（#350 实测），
    // 在认领/流转之前拦截，不留残留；旧 exec_opts 记忆里残留的 read-only 会在此报清晰错误
    if (agent === 'codex' && options.permission && !CODEX_PERMISSIONS.includes(options.permission)) {
      throw new DbError('VALIDATION', `codex 不支持以 ${options.permission} 沙箱执行：只读沙箱下 agent 无法写回看板（评论/流转/登记文档），执行注定失败。可用档位：${CODEX_PERMISSIONS.join(' / ')}`);
    }
    let task = getTask(db, taskId); // 不存在则抛 NOT_FOUND
    if (task.deleted_at) throw new DbError('TASK_DELETED', `任务 #${taskId} 已在回收站，请先恢复`, { current: task });
    if (task.archived_at) throw new DbError('TASK_ARCHIVED', `任务 #${taskId} 已归档，归档任务只读；如需执行请先恢复`, { current: task });
    if (runs.has(taskId)) {
      throw new DbError('RUN_IN_PROGRESS', `task ${taskId} already has a running ${runs.get(taskId).agent}`);
    }
    if (task.status === 'done' || task.status === 'canceled') {
      throw new DbError('INVALID_TRANSITION', `task ${taskId} is ${task.status}`);
    }
    // thread_id 存 "<agent>:<sessionId>"；同 agent 再执行续跑原会话，跨 agent 开新会话、靠评论继承任务记忆
    const [threadAgent, ...threadRest] = (task.thread_id || '').split(':');
    const resumeId = threadAgent === agent && threadRest.length
      ? threadRest.join(':')
      : null;
    // 同一 CLI 会话同一时刻只能一个进程占用（kimi 锁冲突会秒退码 4）：续跑目标若正被本 runner
    // 另一个活跃执行持有（r.resumeId 是其续跑目标，r.sessionId 是已解析出的会话），
    // 直接 409 指明占用方，不要拉起进程白死一轮（须在下面认领/流转之前拦截，避免留下残留）
    if (resumeId) {
      for (const r of runs.values()) {
        if (r.agent === agent && (r.resumeId === resumeId || r.sessionId === resumeId)) {
          throw new DbError('RUN_IN_PROGRESS', `task ${taskId} 的续跑会话正被任务 #${r.task_id} 的 ${agent} 执行占用（${resumeId}），等其结束或先停止任务 #${r.task_id}`);
        }
      }
    }
    if (execMode === 'qa') {
      // 问答只允许在 待规划/待办/阻塞 发起；状态保持不动（不占「进行中」）
      if (!['backlog', 'todo', 'blocked'].includes(task.status)) {
        throw new DbError('INVALID_TRANSITION', `task ${taskId} is ${task.status}；问答仅支持待规划/待办/阻塞`, { current: task });
      }
    } else {
      if (execMode === 'merge') {
        // 融合模式校验草案身份：必须有 merged_from 源任务清单
        if (!task.merged_from) {
          throw new DbError('VALIDATION', `task ${taskId} 不是融合草案（无 merged_from）`, { current: task });
        }
      } else if (task.merged_from) {
        // 对融合草案发起执行 = 隐式确认合并：先取消源任务、清 merged_from（version 变了抛 409 草案过期，不启动执行）
        confirmMerge(db, taskId);
        task = getTask(db, taskId);
      }
      // 执行/融合即进「进行中」：卡片位置同步反映后台执行。backlog 先排进 todo，todo 原子认领，
      // blocked（已答复直接执行）/ in_review（打回重做/验收融合结果后继续）直接流转
      if (task.status === 'backlog') {
        updateTask(db, taskId, { version: task.version, status: 'todo' });
        task = getTask(db, taskId);
      }
      if (task.status === 'todo') {
        claimTask(db, taskId);
        task = getTask(db, taskId);
      } else if (task.status === 'blocked' || task.status === 'in_review') {
        updateTask(db, taskId, { version: task.version, status: 'in_progress' });
        task = getTask(db, taskId);
      }
    }
    // 上面的认领/流转已把任务置「进行中」：此处再构造命令/建主目录/spawn，若同步失败
    // （如主目录创建被拒、命令构造异常），回滚认领——否则会留下「进行中」但无活跃 run 的
    // 残留任务（卡片无执行中样式却停在进行中列）
    let proc;
    let runCwd = null;
    let spawnedAt = 0;
    try {
      const project = db.prepare('SELECT name, paths, main_dir FROM projects WHERE id = ?').get(task.project_id);
      const projectPaths = JSON.parse(project?.paths || '[]');
      const cwd = resolveMainDir(project); // 主目录作为工作目录；paths 仅作查找范围提示
      runCwd = cwd;
      const dbDir = dirname(dbPath ?? defaultDbPath());
      const prompt = buildPrompt({ ...task, project_name: project?.name }, projectPaths, {
        resume: Boolean(resumeId),
        mode: execMode,
        agent,
        templates: { new: settings.prompt_new, resume: settings.prompt_resume, qa: settings.prompt_qa, merge: settings.prompt_merge }, // 设置页的覆盖模板
        // 续跑、跨 agent、问答、融合一律重新注入；项目记忆是当前事实，不能假设旧会话上下文仍然可靠
        memorySection: buildMemorySection(db, task.project_id, task, { agent }),
      });
      const { cmd, args, env } = buildCommand(agent, prompt, cwd, dbDir, { ...options, resumeId });

      spawnedAt = Date.now();
      proc = spawnFn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      try {
        const cur = getTask(db, taskId);
        if (cur.status === 'in_progress') {
          updateTask(db, taskId, { version: cur.version, status: 'backlog' });
          addComment(db, taskId, { author: 'system', body: `执行启动失败，任务回到「待规划」（可重新执行）：${err.message}` });
        }
      } catch { /* 任务可能已被删除 */ }
      throw err;
    }
    const mode = [execMode === 'qa' ? '问答' : execMode === 'merge' ? '融合' : null, options.model, options.effort, options.permission, resumeId ? '续跑' : null].filter(Boolean).join(' · ');
    const run = { task_id: taskId, agent, mode, pid: proc.pid, started_at: new Date().toISOString(), proc, output: '', sessionId: agent === 'kimi' ? resumeId : null, resumeId, runCwd, spawnedAt, stopping: false };
    runs.set(taskId, run);
    // kimi 上下文压缩护栏：会话日志里 full_compaction 每出现一次 = 上下文被「摘要的摘要」替换一轮，
    // 编码质量随次数漂移。计数口径是**本轮执行的增量**——发现会话日志时先记基线（续跑会继承会话的
    // 历史压缩记录，旧账不算进本轮，否则续跑上一轮压过头的会话会在首个轮询周期被秒杀）；历史已超
    // 停止阈值的会话写一次性提示（摘要质量已有损耗，建议新会话）。warn 次写预警评论（不打扰执行），
    // stop 次按手动停止同等语义 SIGTERM 并把任务置 blocked 等用户处置（不放回 backlog——自动认领
    // 循环会原地打转）。其余 agent 的压缩信号各异，暂只覆盖 kimi
    const guard = { ...COMPACTION_GUARD_DEFAULT, ...(settings.compaction_guard || {}) };
    if (agent === 'kimi' && guard.enabled) {
      let warned = false;
      let historyNoted = false;
      let sessionLog = null;
      let baseline = 0;
      const compactionWatcher = setInterval(() => {
        if (run.stopping) return;
        try {
          if (!sessionLog) {
            const dir = findKimiSessionDir(kimiHome, { cwd: runCwd, sinceMs: spawnedAt, resumeId });
            if (!dir) return; // 会话目录尚未创建，下轮再试
            run.sessionId = basename(dir);
            sessionLog = join(dir, 'logs', 'kimi-code.log');
            // 基线口径：续跑（resumeId）继承会话历史，以发现时的累计数为基线，旧账不算本轮；
            // 新会话目录就是本进程创建的，里面的压缩必然全是本轮的，基线固定 0
            // （不能按发现时的读数当基线——首轮轮询可能跑在第一次压缩之后，会把本轮压缩误当旧账）
            baseline = resumeId ? countKimiCompactions(sessionLog) : 0;
            if (resumeId && baseline >= guard.stop && !historyNoted) {
              historyNoted = true;
              try {
                addComment(db, taskId, { author: 'system', body: `提示：本会话历史已累计压缩 ${baseline} 次（摘要质量已有损耗），本轮起重新计数、再压缩 ${guard.stop} 次将自动停止。若本轮仍跑不完，建议清掉 thread_id 开新会话执行，靠评论继承任务记忆` });
              } catch { /* 任务可能已被删除 */ }
              broadcast();
            }
          }
          const n = Math.max(0, countKimiCompactions(sessionLog) - baseline); // 日志轮转会丢行，不为负
          if (n >= guard.stop) {
            run.stopping = true; // 自动停止等同手动停止：finish 不打「异常退出」标记
            try {
              const cur = getTask(db, taskId);
              if (cur.status === 'in_progress') {
                updateTask(db, taskId, { version: cur.version, status: 'blocked' });
              }
              addComment(db, taskId, { author: 'system', body: `本会话上下文已自动压缩 ${n} 次，达到停止阈值（${guard.stop} 次），已自动停止执行：压缩是「摘要的摘要」，继续跑编码质量会持续漂移。已完成的改动留在工作区（未提交部分请先检查）。建议把任务拆小后重新执行；或答复本评论触发续跑——续跑继承压缩摘要、上下文预算重置` });
            } catch { /* 任务可能已被删除 */ }
            run.proc.kill('SIGTERM'); // exit 事件触发 finish 清理
            broadcast();
            return;
          }
          if (n >= guard.warn && !warned) {
            warned = true;
            try {
              addComment(db, taskId, { author: 'system', body: `本会话上下文已自动压缩 ${n} 次（警告阈值 ${guard.warn}，达到 ${guard.stop} 次将自动停止）：压缩是「摘要的摘要」，次数越多编码质量越容易漂移，建议尽快落盘当前里程碑并收尾交付` });
            } catch { /* 任务可能已被删除 */ }
            broadcast();
          }
        } catch { /* 单次轮询失败不影响执行 */ }
      }, compactionPollMs);
      compactionWatcher.unref?.();
      run.compactionWatcher = compactionWatcher;
    }
    // 残留进程超时自动回收（execute/merge 模式）：任务已离开「进行中」（交付待验收/提问进阻塞等）
    // 但进程迟迟不退（kimi 长会话挂死实测 22h，#83）——宽限 reapGraceMs 后按用户手动停止同等
    // 语义 SIGTERM（stopping=true，finish 不打「异常退出」标记）。qa 模式任务本就不进
    // 「进行中」，不能套用此判定（否则会把整个问答执行误杀）
    if (execMode !== 'qa') {
      const watcher = setInterval(() => {
        let cur;
        try { cur = getTask(db, taskId); } catch { return; } // 任务被删则等进程自己退
        if (cur.status === 'in_progress') { run.reapSince = null; return; } // 仍在执行，不打扰
        if (!run.reapSince) { run.reapSince = Date.now(); return; } // 刚离开进行中，开始计宽限
        if (run.stopping || Date.now() - run.reapSince < reapGraceMs) return;
        run.stopping = true; // 自动回收等同手动停止：不打失败标记
        try {
          addComment(db, taskId, { author: 'system', body: `任务已是「${cur.status}」，但执行进程（${agent} pid ${proc.pid}）超过 ${Math.round(reapGraceMs / 1000)}s 宽限期仍未退出，已超时自动回收（SIGTERM，按手动停止处理）` });
        } catch { /* 任务可能已被删除 */ }
        run.proc.kill('SIGTERM'); // exit 事件触发 finish 清理
        broadcast();
      }, reapPollMs);
      watcher.unref?.();
      run.watcher = watcher;
    }
    // 新执行开始：清除上一次的异常退出标记
    try { setTaskLastRun(db, taskId, null); } catch { /* 任务可能已被删除 */ }
    // 记录本次选用的模型/思考/权限（按任务记忆：执行弹框回填 + 卡片展示「上一次」）
    try {
      setTaskExecOpts(db, taskId, JSON.stringify({
        agent,
        ...(options.model ? { model: options.model } : {}),
        ...(CODEX_EFFORTS.includes(options.effort) ? { effort: options.effort } : {}),
        ...(options.permission ? { permission: options.permission } : {}),
        at: new Date().toISOString(),
      }));
    } catch { /* 任务可能已被删除 */ }
    const onData = (d) => {
      run.output = (run.output + d).slice(-OUTPUT_CAP);
      // 每块都重扫并取最后一处匹配，避免 64KB 滚动截断后丢失已经出现的会话 ID
      const re = SESSION_PATTERNS[agent];
      if (!re) return;
      re.lastIndex = 0;
      let m, last = null;
      while ((m = re.exec(run.output))) last = m;
      if (last) run.sessionId = last[1];
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('error', (err) => finish(taskId, null, err));
    proc.on('exit', (code) => finish(taskId, code, null));
    broadcast();
    return publicRun(run);
  }

  function finish(taskId, code, err) {
    const run = runs.get(taskId);
    if (!run) return;
    runs.delete(taskId);
    clearInterval(run.watcher); // 自动回收的轮询随 run 一并清理
    clearInterval(run.compactionWatcher); // 压缩护栏的轮询一并清理
    // Kimi 被停止时不会打印自己的 resume 横幅；从会话目录取回本进程实际使用的 id。
    if (run.agent === 'kimi' && !run.sessionId) {
      const dir = findKimiSessionDir(kimiHome, { cwd: run.runCwd, sinceMs: run.spawnedAt, resumeId: run.resumeId });
      if (dir) run.sessionId = basename(dir);
    }
    // 记录 CLI 会话 id（带 agent 前缀），同 agent 打回重做时续跑
    if (run.sessionId) {
      // reasonix 的 --resume 要会话文件完整路径，按 session_id 定位；找不到就不存（靠评论继承）
      const thread = run.agent === 'reasonix' ? findReasonixSessionFile(run.sessionId) : run.sessionId;
      if (thread) {
        try { setTaskThread(db, taskId, `${run.agent}:${thread}`); } catch { /* 任务可能已被删除 */ }
      }
    }
    const secs = Math.round((Date.now() - new Date(run.started_at).getTime()) / 1000);
    // reasonix 兼容：结果行（subtype:success + is_error:false）说成功就按成功算，忽略误报的非零退出码
    const rxResult = run.agent === 'reasonix' ? parseReasonixResult(run.output) : null;
    const okByResult = Boolean(rxResult) && rxResult.subtype === 'success' && rxResult.is_error === false;
    const ok = !err && (okByResult || code === 0);
    const status = err
      ? `启动失败：${err.message}`
      : run.stopping
        ? '已停止（SIGTERM）'
        : ok
          ? `正常结束${okByResult && code !== 0 ? `（结果行 success，忽略进程退出码 ${code}）` : ''}`
          : `异常退出（码 ${code}）`;
    // 解析本次输出的上下文用量，存 tasks.usage（kimi 无用量输出则保持不变）
    const usage = parseUsage(run.agent, run.output);
    if (usage) {
      try {
        setTaskUsage(db, taskId, JSON.stringify({ agent: run.agent, ...usage, at: new Date().toISOString() }));
      } catch { /* 任务可能已被删除 */ }
    }
    let tail = run.output.trim().split('\n')
      .filter((l) => !l.startsWith('dsh-usage: ')) // 插件的用量汇报行进 tasks.usage，不进评论尾部
      .slice(-3).join('\n');
    if (rxResult && typeof rxResult.result === 'string' && rxResult.result) {
      // reasonix 输出是 JSON 结果行，提取 result 文本避免评论里糊一整行 JSON
      tail = rxResult.result;
    }
    if (run.agent === 'codex') {
      // codex 是 --json 事件流：提取最后一条 agent 发言，避免评论里糊原始 JSON 行
      const cxMsg = parseCodexLastMessage(run.output);
      if (cxMsg) tail = cxMsg;
    }
    try {
      addComment(db, taskId, {
        author: 'agent',
        body: `[runner] ${run.agent} ${status}，用时 ${secs}s${tail ? `\n输出尾部：\n${tail}` : ''}`,
      });
      // 异常退出（非零码/启动失败）打标：卡片渲染红色告警，直到下次执行或正常结束清除。
      // 用户主动停止（stop 先置 stopping）不算异常；信号杀死 code 为 null 也不打标；
      // reasonix 结果行判定成功（okByResult）同样不打标
      const failed = !run.stopping && (Boolean(err) || (!okByResult && code !== null && code !== 0));
      setTaskLastRun(db, taskId, failed
        ? JSON.stringify({ agent: run.agent, code, error: err?.message ?? null, at: new Date().toISOString() })
        : null);
      // 进程退出时任务仍停在「进行中」（agent 什么都没流转就死了）：放回待规划，
      // 否则卡片会永久滞留进行中列。agent 已交付/提问/用户已手动流转的都不打扰
      const task = getTask(db, taskId);
      if (task.status === 'in_progress') {
        updateTask(db, taskId, { version: task.version, status: 'backlog' });
        addComment(db, taskId, { author: 'system', body: '执行进程已退出，任务回到「待规划」（可重新执行）' });
      }
      // 执行完成通知（设置页 notify_webhook，企业微信机器人；发送失败只打日志不阻断收尾）
      const { notify_webhook } = getSettings(db);
      if (notify_webhook) notifyTaskFinished(notify_webhook, { task, agent: run.agent, status, secs, tail });
    } catch { /* 任务可能已被删除 */ }
    broadcast();
  }

  function stop(taskId) {
    const run = runs.get(taskId);
    if (!run) return false;
    run.stopping = true; // 用户停止不是异常退出，finish 不打失败标记
    // 用户停止 = 暂停执行：先流转回待规划再 kill，finish 清理时看到已不是 in_progress 就不会重复放回
    // （agent 若已自行流转到别的状态则不打扰）
    try {
      const task = getTask(db, taskId);
      if (task.status === 'in_progress') {
        updateTask(db, taskId, { version: task.version, status: 'backlog' });
        addComment(db, taskId, { author: 'system', body: '已停止执行，任务回到「待规划」' });
      }
    } catch { /* 任务可能已被删除 */ }
    run.proc.kill('SIGTERM'); // exit 事件触发 finish 清理
    broadcast();
    return true;
  }

  // 回收「残留进行中」：运行跟踪在内存，服务重启即全部丢失——上次会话已流转到「进行中」
  // 的任务若没有活跃 run（进程随重启中断/失联、外部认领后 agent 失联、手动拖入等），会永久
  // 滞留「进行中」列且没有任何执行中样式（无吊牌/缝线/停止入口）。与 finish 的兜底一致：
  // 放回待规划并写一条说明评论；当前正在跑的任务不打扰。返回本次回收的任务数。
  function recoverStale() {
    const runningIds = new Set(runs.keys());
    const stale = listTasks(db).filter((t) => t.status === 'in_progress' && !runningIds.has(t.id));
    for (const t of stale) {
      try {
        updateTask(db, t.id, { version: t.version, status: 'backlog' });
        addComment(db, t.id, { author: 'system', body: '执行进程已中断（服务重启或进程失联），任务从「进行中」回到「待规划」，可重新执行' });
      } catch (err) {
        console.error(`[runner] 回收残留任务 #${t.id} 失败: ${err.message}`);
      }
    }
    if (stale.length) broadcast();
    return stale.length;
  }

  return { list, start, stop, output, recoverStale };
}
