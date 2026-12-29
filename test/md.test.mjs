import { test } from 'node:test';
import assert from 'node:assert/strict';
import { md } from '../public/md.js';

test('HTML in AI text is shown as text, never as markup', () => {
  const html = md('<img src=x onerror=alert(1)> and <script>alert(2)</script>\n\n`<b>` [x](javascript:alert(3))');
  assert.ok(!/<img|<script|<b>/.test(html), html);
  assert.ok(!/href="javascript/.test(html), html);
  assert.match(html, /&lt;img src=x/);
});

test('code fences keep their text verbatim, markdown inside is not interpreted', () => {
  const html = md('```python\nx = a ** b  # **not bold**\nif x < 3: pass\n```');
  assert.equal(html, '<pre><code>x = a ** b  # **not bold**\nif x &lt; 3: pass</code></pre>');
});

test('inline code protects its contents from bold and italic', () => {
  assert.equal(md('**굵게** `a * b * c` 와 `**kw`'), '<p><strong>굵게</strong> <code>a * b * c</code> 와 <code>**kw</code></p>');
  assert.equal(md('2 * 3 * 4 은 곱셈'), '<p>2 * 3 * 4 은 곱셈</p>');
});

test('headings, lists with code blocks inside, tables, links', () => {
  const html = md('## 제목\n\n1. 첫째\n2. 둘째\n   ```\n   code\n   ```\n\n- a\n- b\n\n| 입력 | 출력 |\n|---|---|\n| `1` | 2 |\n\n[문서](https://example.com/a?b=1)');
  assert.match(html, /<h2>제목<\/h2>/);
  assert.match(html, /<ol><li>첫째<\/li><li>둘째<pre><code>code<\/code><\/pre><\/li><\/ol>/);
  assert.match(html, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
  assert.match(html, /<th>입력<\/th><th>출력<\/th>/);
  assert.match(html, /<td><code>1<\/code><\/td><td>2<\/td>/);
  assert.match(html, /<a href="https:\/\/example.com\/a\?b=1" target="_blank" rel="noopener noreferrer">문서<\/a>/);
});

test('an unclosed fence does not hang or lose text', () => {
  assert.equal(md('```\nabc'), '<pre><code>abc</code></pre>');
  assert.equal(md(''), '');
  assert.equal(md(null), '');
});
