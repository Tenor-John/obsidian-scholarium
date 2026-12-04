const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('vendor/native-weaver/scholarium-weaver-native.js', 'utf8');
const start = source.indexOf('  var active2 = {};', source.indexOf('// src/plugin/views/markdown-lite.ts'));
const end = source.indexOf('\n  // src/', start);
const context = { parseAnchor: () => null, parseControlAnchor: () => null };
vm.runInNewContext(source.slice(start, end) + '\nthis.render = renderMarkdown;', context);
class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.textContent = ''; }
  appendChild(child) { this.children.push(child); return child; }
  setAttribute(k, v) { this.attrs[k] = v; }
}
const doc = { createElement: tag => new Element(tag), createTextNode: text => ({ textContent: text }) };
const flatten = (node, tag) => [ ...(node.tag === tag ? [node] : []), ...(node.children || []).flatMap(child => flatten(child, tag)) ];
test('recovers a heading joined to a table without changing content', () => {
  const root = context.render(doc, '### 标题| | 电荷补偿 | 引入 | 风险 |\n|---|---|---|---|\n| Pr | 一 | 二 | 三 |\n| Sr | 四 | 五 | 六 |');
  assert.equal(flatten(root, 'h4').length, 1);
  assert.equal(flatten(root, 'table').length, 1);
  assert.equal(flatten(root, 'th').length, 4);
  assert.equal(flatten(root, 'td').length, 8);
});
test('preserves normal tables, headings and fenced code', () => {
  const root = context.render(doc, '### 普通标题\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```\n### 标题| | A |\n|---|---|\n| 1 | 2 |\n```');
  assert.equal(flatten(root, 'table').length, 1);
  assert.equal(flatten(root, 'pre').length, 1);
  assert.match(flatten(root, 'code')[0].textContent, /标题\|/);
});
