// Lane regression guard: every inline name truncation that feeds a stored
// record must use the surrogate-aware sliceNoSplit helper. Display-only
// truncations deliberately keep their plain slice (see REPORT.md inventory).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

describe('inline stored-name truncation guard', () => {
  it.each([
    "sliceNoSplit(_DOM.get('msg-name-random')?.value.trim() || '', 64) || 'Anonymous'",
    "const safeName = typeof name === 'string' ? sliceNoSplit(name, 64) : 'Contact'",
    "fromName: sliceNoSplit(msg.fromName, 64)",
    "sliceNoSplit(msg.sfName, 64) : t('unknown')",
    "const inviteName = typeof invite.name === 'string' ? sliceNoSplit(invite.name, 64) : 'Group'",
    "name: typeof m.name === 'string' ? sliceNoSplit(m.name, 64) : '',",
    "const label = typeof e.label === 'string' ? sliceNoSplit(e.label, 64) : '';",
    "label: typeof entry.label === 'string' ? sliceNoSplit(entry.label, 64) : ''",
  ])('uses sliceNoSplit at the storage ingress: %s', snippet => {
    expect(html).toContain(snippet);
  });

  it.each([
    "_DOM.get('msg-name-random')?.value.trim().slice(0, 64)",
    "const safeName = typeof name === 'string' ? name.slice(0, 64) : 'Contact'",
    "fromName: msg.fromName.slice(0, 64)",
    "msg.sfName.slice(0, 64) : t('unknown')",
    "const inviteName = typeof invite.name === 'string' ? invite.name.slice(0, 64) : 'Group'",
    "name: typeof m.name === 'string' ? m.name.slice(0, 64) : '',",
    "e.label.slice(0, 64)",
    "entry.label.slice(0, 64)",
  ])('no plain slice remains at the storage ingress: %s', snippet => {
    expect(html).not.toContain(snippet);
  });

  it('keeps the confirmed display-only typing cap unchanged', () => {
    expect(html).toContain('const _safeSenderName = String(senderName).slice(0, 64);');
  });
});
