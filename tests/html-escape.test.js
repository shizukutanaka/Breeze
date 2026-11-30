// Peer-controlled strings reach innerHTML through esc(). esc() used to be
// `div.textContent = s; return div.innerHTML`, which escapes & < > but NOT quotes —
// yet its output is interpolated into attribute values in ~30 templates:
//   renderLinks:  <a href="${url}">        (url = esc()'d message text, regex [^\s<]+)
//   file bubble:  alt="${esc(f.name)}" download="${esc(f.name)}"
//   mentions:     data-name="${esc(m.name)}"
// A `"` closed the attribute and the rest became new attributes. The sanitizer keeps
// style / class / id / data-*, so one text message could put a full-screen overlay on
// its link or fetch a remote URL (style background:url(...)) — an IP / read-time leak
// that bypasses relay-only calls and delayed read receipts.
// These tests run the SHIPPED functions, sliced out of index.html.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function sliceFn(startMarker, endMarker) {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  expect(a, startMarker).toBeGreaterThan(-1);
  expect(b, endMarker).toBeGreaterThan(a);
  return html.slice(a, b);
}

const escSrc = html.match(/^function esc\(s\) \{.*$/m)[0];
const mdSrc = sliceFn('  function renderMarkdown(text) {', '  function fmtSize(bytes) {');
// eslint-disable-next-line no-new-func
const { esc, render } = new Function(`${escSrc}\n${mdSrc}\nreturn { esc, render: (t) => renderLinks(renderMarkdown(esc(t))) };`)();

// Minimal attribute reader: the attributes of the FIRST tag in `out`, parsed the way
// an HTML tokenizer would (double-quoted values only — that is all the templates emit).
function firstTagAttrs(out) {
  const tag = out.match(/<[a-z]+((?:\s+[^\s"=>]+(?:="[^"]*")?)*)\s*>/i);
  expect(tag, out).not.toBeNull();
  return [...tag[1].matchAll(/([^\s"=>]+)(?:="([^"]*)")?/g)].map((m) => m[1]);
}

describe('esc() is safe in attribute context', () => {
  it('escapes both quote characters as well as & < >', () => {
    const out = esc(`a"b'c<d>e&f`);
    expect(out).not.toMatch(/["'<>]/);
    expect(out).toBe('a&#34;b&#39;c&#60;d&#62;e&#38;f');
  });

  it('keeps the old null/undefined/number behaviour', () => {
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
    expect(esc(42)).toBe('42');
    expect(esc('plain text')).toBe('plain text');
  });

  it('needs no DOM (it runs once per rendered string)', () => {
    expect(escSrc).not.toContain('createElement');
  });
});

describe('a received message cannot add attributes to its own link', () => {
  const attack = 'https://example.com/"style="position:fixed;inset:0;background:url(https://evil.example/p)"id="x"data-action="y';

  it('the rendered link carries only the attributes the template wrote', () => {
    expect(firstTagAttrs(render(attack))).toEqual(['href', 'target', 'rel', 'class']);
  });

  it('single quotes are neutralised too', () => {
    expect(firstTagAttrs(render("https://example.com/'onfocus='x"))).toEqual(['href', 'target', 'rel', 'class']);
  });

  it('an ordinary link still renders as one', () => {
    const out = render('see https://example.com/a?b=1&c=2 ok');
    expect(out).toContain('<a href="https://example.com/a?b=1&#38;c=2" target="_blank" rel="noopener noreferrer" class="md-link">');
  });
});

describe('file bubble: peer-supplied blob URLs are never rendered', () => {
  it('only recreates owned URLs from stored bytes', () => {
    expect(html).not.toContain('f.blobUrl');
  });

  it('preserves download links without admitting executable href schemes', () => {
    const attrs = new RegExp(html.match(/const SAFE_ATTRS = \/(.*?)\/i;/)[1], 'i');
    const href = new RegExp(html.match(/if \(!\/(.*?)\/i\.test\(href\)\)/)[1], 'i');
    expect(attrs.test('download')).toBe(true);
    for (const value of ['blob:https://breeze.pages.dev/owned', 'blob:null/owned']) expect(href.test(value)).toBe(true);
    for (const value of ['javascript:alert(1)', 'data:text/html,unsafe', '//evil.example/pixel']) expect(href.test(value)).toBe(false);
  });

  it('ignores both obsolete local URLs and attribute-injection payloads', () => {
    const start = html.indexOf('else if (fileData) {');
    const branch = html.slice(start, html.indexOf('// v3.1: Poll message', start));
    const render = new Function('fileData', 'esc', '_dbg', "let content = ''; if (false) {} " + branch + '; return content;');
    for (const bad of [
      'https://evil.example/pixel.gif',
      'blob:https://breeze.pages.dev/obsolete',
      'blob:null/obsolete',
      'x"><img src="https://evil.example/p">',
      'blob:x" style="position:fixed',
      "blob:x' onerror='y",
      'blob:x><b>',
      'blob:x y',
      '',
    ]) expect(render({ name: 'file', blobUrl: bad }, esc, () => {}), bad).toBe('<span class="msg-file">📎 file</span>');
  });
});

describe('search highlight never lands inside an escaped entity', () => {
  // Both highlighters run a regex over esc()'d text. Without the entity alternative a
  // query like "3" matched inside "&#34;" and the quote rendered as broken markup
  // (the same happened before for "a" inside "&amp;").
  const expr = html.match(/safeSetHTML\(d, (esc\(m\.text\.slice\(0, 120\)\)\.replace\(.*?\)) \+ '<span class="ts">' \+ time/)[1];
  // eslint-disable-next-line no-new-func
  const highlight = new Function('esc', 'm', 'query', 'return ' + expr).bind(null, esc);

  it('a digit query does not break an escaped quote or ampersand', () => {
    const out = highlight({ text: 'say "34" & go' }, '3');
    expect(out).toBe('say &#34;<mark class="i-highlight">3</mark>4&#34; &#38; go');
  });

  it('a query for the special character itself is still highlighted', () => {
    expect(highlight({ text: 'a & b' }, '&')).toBe('a <mark class="i-highlight">&#38;</mark> b');
    expect(highlight({ text: 'Hello World' }, 'world')).toBe('Hello <mark class="i-highlight">World</mark>');
  });

  it('the in-conversation highlighter uses the same entity-skipping pattern', () => {
    expect(html).toContain("(m, hit) => hit ? '<mark class=\"search-match\">' + hit + '</mark>' : m));");
  });
});
