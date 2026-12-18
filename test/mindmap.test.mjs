// 脑图模块（public/mindmap.js）的解析与布局测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMindmapOutline, mdToMindmap, layoutMindmap } from '../public/mindmap.js';

test('parseMindmapOutline：两格缩进构建层级，唯一顶层节点直接作根', () => {
  const root = parseMindmapOutline('主题\n  分支一\n    细节A\n    细节B\n  分支二');
  assert.equal(root.text, '主题');
  assert.equal(root.children.length, 2);
  assert.deepEqual(root.children[0].children.map((n) => n.text), ['细节A', '细节B']);
  assert.equal(root.children[1].text, '分支二');
});

test('parseMindmapOutline：列表记号与 tab 缩进；多个顶层节点包合成根', () => {
  const root = parseMindmapOutline('- 甲\n\t- 甲一\n- 乙\n1. 丙');
  assert.equal(root.text, '脑图'); // 合成根
  assert.deepEqual(root.children.map((n) => n.text), ['甲', '乙', '丙']);
  assert.equal(root.children[0].children[0].text, '甲一');
});

test('parseMindmapOutline：行内 markdown 记号剥离，空输入返回 null', () => {
  const root = parseMindmapOutline('**方案** `A`\n  见 [文档](https://x.com)');
  assert.equal(root.text, '方案 A');
  assert.equal(root.children[0].text, '见 文档');
  assert.equal(parseMindmapOutline('   \n '), null);
});

test('mdToMindmap：标题层级 + 嵌套列表，挂到最近标题下', () => {
  const md = [
    '# 总览',
    '## 背景',
    '- 现状',
    '  - 痛点一',
    '  - 痛点二',
    '- 目标',
    '## 方案',
    '1. 步骤一',
    '2. 步骤二',
  ].join('\n');
  const root = mdToMindmap(md, { title: '设计文档' });
  assert.equal(root.text, '设计文档');
  const [overview] = root.children;
  assert.equal(overview.text, '总览');
  const [bg, plan] = overview.children;
  assert.equal(bg.text, '背景');
  assert.deepEqual(bg.children.map((n) => n.text), ['现状', '目标']);
  assert.deepEqual(bg.children[0].children.map((n) => n.text), ['痛点一', '痛点二']);
  assert.deepEqual(plan.children.map((n) => n.text), ['步骤一', '步骤二']);
});

test('mdToMindmap：H1 与文档标题同名时去重，直接以 H1 为根', () => {
  const root = mdToMindmap('# 设计文档\n## 章节一', { title: '设计文档' });
  assert.equal(root.text, '设计文档');
  assert.equal(root.children[0].text, '章节一');
  // 不同名则保留合成根
  const root2 = mdToMindmap('# 其他标题\n## 章节一', { title: '设计文档' });
  assert.equal(root2.text, '设计文档');
  assert.equal(root2.children[0].text, '其他标题');
});

test('mdToMindmap：围栏代码块与正文段落不进脑图；无结构返回 null', () => {
  const md = '# 标题\n正文段落 - 不是列表\n```\n- 代码里的列表\n```\n- 真列表';
  const root = mdToMindmap(md);
  assert.equal(root.children.length, 1);
  assert.deepEqual(root.children[0].children.map((n) => n.text), ['真列表']);
  assert.equal(mdToMindmap('只有正文段落。\n再来一行。'), null);
});

test('layoutMindmap：子节点在父节点右侧，兄弟节点 y 递增', () => {
  const root = parseMindmapOutline('根\n  甲\n  乙\n    乙一');
  const { nodes, links, width, height } = layoutMindmap(root);
  assert.equal(nodes.length, 4);
  assert.equal(links.length, 3);
  const byText = Object.fromEntries(nodes.map((n) => [n.text, n]));
  const { 根: r, 甲: a, 乙: b, 乙一: b1 } = byText;
  assert.ok(a.x > r.x && b1.x > b.x);
  assert.ok(a.y < b.y);
  assert.equal(b.y, b1.y); // 单子节点：父居中于子
});

test('layoutMindmap：折叠的节点不展示后代', () => {
  const root = parseMindmapOutline('根\n  甲\n    甲一\n  乙');
  const before = layoutMindmap(root);
  assert.equal(before.nodes.length, 4);
  root.children[0].collapsed = true;
  const after = layoutMindmap(root);
  assert.equal(after.nodes.length, 3);
  assert.ok(!after.nodes.some((n) => n.text === '甲一'));
  assert.equal(after.links.length, 2);
});
