// 脑图（零依赖 SVG 渲染）：缩进大纲 / Markdown 标题+列表 → 树 → 可折叠、可拖动的脑图。
// 入口两个：
//   parseMindmapOutline(text) —— 评论里 ```mindmap 围栏块的缩进大纲（每行一个节点，两格缩进一级）
//   mdToMindmap(md, {title})  —— 整份 Markdown 文档按标题层级 + 嵌套列表解析（文档阅读器「脑图」视图）
// mountMindmap(container, root) 把树渲染成交互 SVG：点节点折叠/展开，拖动平移，滚轮/按钮缩放。

// 节点文本去掉行内 markdown 记号（加粗/斜体/行内代码/链接/删除线）
function cleanLabel(s) {
  return String(s ?? '')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .trim();
}

function prune(node) {
  node.children = node.children.filter((c) => c.text);
  for (const c of node.children) prune(c);
}

// 缩进大纲 → 树。支持行首列表记号（-/*/+、1.），tab 按两格算；
// 只有一个顶层节点时以它为根，否则包一层「脑图」合成根
export function parseMindmapOutline(src) {
  const root = { text: '脑图', children: [] };
  const stack = [{ indent: -1, node: root }];
  for (const raw of String(src ?? '').split('\n')) {
    const line = raw.replace(/\t/g, '  ');
    if (!line.trim()) continue;
    const m = line.match(/^(\s*)(?:[-*+]\s+|\d+[.)]\s+)?(.*)$/);
    const text = cleanLabel(m[2]);
    if (!text) continue;
    const indent = m[1].length;
    const node = { text, children: [] };
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  if (!root.children.length) return null;
  return root.children.length === 1 ? root.children[0] : root;
}

// Markdown → 树：标题按 # 层级嵌套，列表项按缩进嵌套，挂到最近的标题下；
// 围栏代码块与正文段落不进脑图。没有任何标题/列表结构时返回 null（调用方隐藏脑图入口）
export function mdToMindmap(src, { title = '文档' } = {}) {
  const root = { text: cleanLabel(title) || '文档', children: [] };
  const headings = []; // [{level, node}]
  let listStack = []; // [{indent, node}]
  let inFence = false;
  for (const raw of String(src ?? '').split('\n')) {
    if (/^\s*```/.test(raw)) { inFence = !inFence; listStack = []; continue; }
    if (inFence) continue;
    const h = raw.match(/^(#{1,6})\s+(.+)/);
    if (h) {
      const level = h[1].length;
      const node = { text: cleanLabel(h[2]), children: [] };
      if (!node.text) continue;
      while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
      (headings.length ? headings[headings.length - 1].node : root).children.push(node);
      headings.push({ level, node });
      listStack = [];
      continue;
    }
    const li = raw.match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.+)/);
    if (li) {
      const text = cleanLabel(li[2]);
      if (!text) continue;
      const indent = li[1].replace(/\t/g, '  ').length;
      const node = { text, children: [] };
      while (listStack.length && listStack[listStack.length - 1].indent >= indent) listStack.pop();
      const parent = listStack.length ? listStack[listStack.length - 1].node
        : headings.length ? headings[headings.length - 1].node : root;
      parent.children.push(node);
      listStack.push({ indent, node });
      continue;
    }
    if (raw.trim()) listStack = []; // 正文段落打断列表缩进上下文
  }
  prune(root);
  if (!root.children.length) return null;
  // 文档 H1 常与文档标题同名：唯一顶层节点且与根同名时直接以它为根，避免两层重复
  if (root.children.length === 1 && root.children[0].text === root.text) return root.children[0];
  return root;
}

// ---------- 布局（纯函数，可测试） ----------
const NODE_H = 30;
const SLOT = 44; // 叶子行高
const H_GAP = 58; // 层间距
const PAD = 16;
const MAX_W = 260;

function textWidth(text) {
  let w = 0;
  for (const ch of String(text)) w += (ch.codePointAt(0) >= 0x2e80 ? 15 : 8);
  return w;
}

function nodeWidth(text) {
  return Math.max(48, Math.min(MAX_W, textWidth(text) + 28));
}

// 节点文本超出节点宽度时截断加省略号（全文在 SVG <title> 里）
function truncateLabel(text) {
  let w = 0;
  let out = '';
  for (const ch of String(text)) {
    const cw = ch.codePointAt(0) >= 0x2e80 ? 15 : 8;
    if (w + cw > MAX_W - 42) return `${out}…`;
    w += cw;
    out += ch;
  }
  return out;
}

// 给（未折叠的）可见节点赋 x/y/w/h，返回 {nodes, links, width, height}
export function layoutMindmap(root) {
  const visible = (n) => (n.collapsed ? [] : n.children);
  const colW = [];
  (function measure(n, d) {
    n.depth = d;
    n.w = nodeWidth(n.text);
    colW[d] = Math.max(colW[d] || 0, n.w);
    for (const c of visible(n)) measure(c, d + 1);
  })(root, 0);
  const colX = [PAD];
  for (let d = 1; d < colW.length; d++) colX[d] = colX[d - 1] + colW[d - 1] + H_GAP;
  const nodes = [];
  const links = [];
  let maxX = 0;
  const height = (function place(n, top) {
    n.x = colX[n.depth];
    const kids = visible(n);
    let bottom;
    if (!kids.length) {
      n.y = top + SLOT / 2;
      bottom = top + SLOT;
    } else {
      let t = top;
      for (const c of kids) t = place(c, t);
      n.y = (kids[0].y + kids[kids.length - 1].y) / 2;
      bottom = t;
    }
    nodes.push(n);
    maxX = Math.max(maxX, n.x + n.w);
    for (const c of kids) links.push({ from: n, to: c });
    return bottom;
  })(root, PAD);
  return { nodes, links, width: maxX + PAD, height: height + PAD };
}

// ---------- 交互渲染 ----------
const escSvg = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
));

// 便利贴配色（与看板纸张风一致），按深度循环
const PALETTE = ['#fff3a0', '#c3e2ff', '#cdf0c8', '#ffd1dc', '#e6dcae', '#e4f2da'];

export function mountMindmap(container, root) {
  if (!root) {
    container.innerHTML = '<div class="mindmap-empty">没有可展示的层级结构</div>';
    return;
  }
  container.classList.add('mindmap');
  container.innerHTML = `<div class="mm-tools">
    <button type="button" data-mm="out" title="缩小">−</button>
    <button type="button" data-mm="in" title="放大">＋</button>
    <button type="button" data-mm="fit" title="适应窗口">⤢</button>
    <button type="button" data-mm="full" title="全屏（Esc 或再次点击退出）">⛶</button>
  </div><div class="mm-viewport"><svg xmlns="http://www.w3.org/2000/svg"></svg></div>`;
  const viewport = container.querySelector('.mm-viewport');
  const svg = viewport.querySelector('svg');
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let laid = [];

  function render() {
    const { nodes, links } = layoutMindmap(root);
    laid = nodes;
    const parts = [`<g transform="translate(${tx} ${ty}) scale(${scale})">`];
    for (const l of links) {
      const x1 = l.from.x + l.from.w;
      const mx = (x1 + l.to.x) / 2;
      parts.push(`<path class="mm-link" d="M${x1} ${l.from.y} C${mx} ${l.from.y} ${mx} ${l.to.y} ${l.to.x} ${l.to.y}"/>`);
    }
    nodes.forEach((n, i) => {
      const label = truncateLabel(n.text);
      const toggle = n.children.length
        ? `<circle class="mm-toggle" data-toggle="${i}" cx="${n.x + n.w + 8}" cy="${n.y}" r="7.5"/>`
          + `<text class="mm-toggle-t" x="${n.x + n.w + 8}" y="${n.y + 4}" text-anchor="middle">${n.collapsed ? '+' : '−'}</text>`
        : '';
      parts.push(`<g class="mm-node" data-node="${i}">
        <rect x="${n.x}" y="${n.y - NODE_H / 2}" width="${n.w}" height="${NODE_H}" rx="7" fill="${PALETTE[n.depth % PALETTE.length]}"/>
        <text x="${n.x + n.w / 2}" y="${n.y + 4.5}" text-anchor="middle">${escSvg(label)}</text>
        ${label !== n.text ? `<title>${escSvg(n.text)}</title>` : ''}
        ${toggle}
      </g>`);
    });
    parts.push('</g>');
    svg.innerHTML = parts.join('');
  }

  function fit() {
    const { width, height } = layoutMindmap(root);
    const vw = viewport.clientWidth || 600;
    const vh = viewport.clientHeight || 360;
    scale = Math.min(vw / width, vh / height, 1);
    scale = Math.min(2.5, Math.max(0.2, scale));
    tx = Math.max(8, (vw - width * scale) / 2);
    ty = Math.max(8, (vh - height * scale) / 2);
    render();
  }

  function zoomAt(px, py, k) {
    const ns = Math.min(2.5, Math.max(0.2, scale * k));
    tx = px - ((px - tx) * ns) / scale;
    ty = py - ((py - ty) * ns) / scale;
    scale = ns;
    render();
  }

  // 点节点（或折叠圆点）切换折叠；拖空白平移；滚轮缩放
  svg.addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-toggle]');
    const nodeEl = toggle || e.target.closest('[data-node]');
    if (!nodeEl) return;
    const n = laid[Number(nodeEl.dataset.toggle ?? nodeEl.dataset.node)];
    if (!n || !n.children.length) return;
    n.collapsed = !n.collapsed;
    render();
  });

  let drag = null;
  viewport.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-node]') || e.target.closest('[data-toggle]') || e.target.closest('.mm-tools')) return;
    drag = { x: e.clientX, y: e.clientY, tx, ty };
    viewport.setPointerCapture(e.pointerId);
  });
  viewport.addEventListener('pointermove', (e) => {
    if (!drag) return;
    tx = drag.tx + (e.clientX - drag.x);
    ty = drag.ty + (e.clientY - drag.y);
    render();
  });
  viewport.addEventListener('pointerup', () => { drag = null; });
  viewport.addEventListener('pointercancel', () => { drag = null; });
  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const rect = viewport.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, e.deltaY < 0 ? 1.15 : 1 / 1.15);
  }, { passive: false });

  container.querySelector('.mm-tools').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mm]');
    if (!btn) return;
    const act = btn.dataset.mm;
    if (act === 'fit') { fit(); return; }
    if (act === 'full') { toggleFull(); return; }
    const vw = viewport.clientWidth || 600;
    const vh = viewport.clientHeight || 360;
    zoomAt(vw / 2, vh / 2, act === 'in' ? 1.25 : 1 / 1.25);
  });

  // 全屏：CSS 覆盖层（position:fixed），比 Fullscreen API 更兼容移动端；
  // Esc 退出用捕获阶段拦截，避免把下层的文档阅读器/抽屉一起关掉
  const fullBtn = container.querySelector('[data-mm="full"]');
  function onEscFull(e) {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    toggleFull();
  }
  function toggleFull() {
    const on = container.classList.toggle('mm-fullscreen');
    fullBtn.textContent = on ? '✕' : '⛶';
    fullBtn.title = on ? '退出全屏（Esc）' : '全屏（Esc 或再次点击退出）';
    if (on) document.addEventListener('keydown', onEscFull, true);
    else document.removeEventListener('keydown', onEscFull, true);
    requestAnimationFrame(fit); // 等 CSS 布局完成后再按新视口适应
  }

  // 等容器完成布局后适应窗口
  requestAnimationFrame(fit);
}
