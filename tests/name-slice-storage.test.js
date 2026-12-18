// Regression guard for name truncations whose result is persisted.
// Display-only truncations are intentionally outside this suite.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { sanitizeProfile, parseProfilePayload } from '../src/app/profile.js';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

const isIsolatedHighSurrogate = s => s.length > 0 && s.charCodeAt(s.length - 1) >= 0xD800 && s.charCodeAt(s.length - 1) <= 0xDBFF;

describe('stored-name truncation at a surrogate boundary', () => {
  it('profile names drop the split high surrogate instead of storing it', () => {
    const boundary = 'a'.repeat(63) + '😀'; // 65 UTF-16 units: the cap lands inside the pair
    const clean = sanitizeProfile({ name: boundary });
    expect(clean.name).toBe('a'.repeat(63));
    expect(isIsolatedHighSurrogate(clean.name)).toBe(false);
  });

  it('profile names keep a complete pair that fits exactly at the cap', () => {
    const exact = 'a'.repeat(62) + '😀'; // 64 UTF-16 units
    expect(sanitizeProfile({ name: exact }).name).toBe(exact);
  });

  it('received profile payloads are sanitized before contact storage', () => {
    const boundary = 'a'.repeat(63) + '😀';
    const wire = JSON.stringify({ type: 'profile', v: 1, pv: 10, name: boundary, emoji: '', img: '' });
    expect(parseProfilePayload(wire, 10).name).toBe('a'.repeat(63));
  });

  it('the inline file-message receive paths use sliceNoSplit before writing message text', () => {
    expect(html).toContain('if (typeof fp.name === \'string\') fileName = sliceNoSplit(fp.name, 255);');
    expect(html).toContain("text = `📎 ${typeof _fp.name === 'string' ? sliceNoSplit(_fp.name, 255) : 'file'}`;");
    expect(html).not.toContain('if (typeof fp.name === \'string\') fileName = fp.name.slice(0, 255);');
    expect(html).not.toContain("text = `📎 ${typeof _fp.name === 'string' ? _fp.name.slice(0, 255) : 'file'}`;");
  });

  it('the inline helper used for stored file labels drops only the dangling half', () => {
    const source = html.match(/const sliceNoSplit = \(s, n\) => \{[^\n]+\};/);
    expect(source).toBeTruthy();
    const inlineSliceNoSplit = new Function(`${source[0]} return sliceNoSplit;`)();
    const boundary = 'f'.repeat(254) + '😀tail';
    expect(inlineSliceNoSplit(boundary, 255)).toBe('f'.repeat(254));
    expect(isIsolatedHighSurrogate(inlineSliceNoSplit(boundary, 255))).toBe(false);
    const exact = 'f'.repeat(253) + '😀';
    expect(inlineSliceNoSplit(exact, 255)).toBe(exact);
  });
});
