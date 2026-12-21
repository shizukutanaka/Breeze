// First-run friction fixes (measured in a live first-run walkthrough):
// 1. The composer was visible on the talk list before any conversation
//    was open — text typed there could not be sent, and opening a
//    conversation silently replaced it with that contact's draft.
// 2. The contact-info dialog for your own item offered no way into the
//    conversation with yourself, so the same-looking entry led to a
//    dead end depending on which surface opened it.
// These tests pin the wiring in index.html the way the repo's other
// index-level tests do (source shape), plus the group-create module's
// single remaining clipboard write (the behavioral side lives in
// tests/group-create.test.js).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const ja = JSON.parse(readFileSync(new URL('../locales/ja.json', import.meta.url), 'utf8'));
const groupCreate = readFileSync(new URL('../src/app/group-create.js', import.meta.url), 'utf8');

describe('composer visibility follows the open conversation', () => {
  it('the bar starts hidden in the static markup', () => {
    expect(html).toContain('<div id="msg-input-bar" class="input-bar hidden">');
  });

  it('entering the main UI no longer reveals the composer before a conversation opens', () => {
    const enter = html.slice(html.indexOf('  async function _enterMainUI()'), html.indexOf('  async function _boot()'));
    expect(enter).not.toContain("get('msg-input-bar')");
    expect(enter).toContain("get('msg-main').classList.remove('hidden')");
  });

  it('openConversation still reveals the composer (unless the contact is blocked)', () => {
    const open = html.slice(html.indexOf('  let openConversation = async function(contact) {'), html.indexOf('  // Initiate P2P connection', html.indexOf('  let openConversation = async function(contact) {')));
    expect(open).toContain("contact.blocked ? _DOM.get('msg-input-bar').classList.add('hidden') : _DOM.get('msg-input-bar').classList.remove('hidden');");
  });

  it('text typed with no conversation open is adopted as the opened conversation draft', () => {
    const saveAt = html.indexOf('  let openConversation = async function(contact) {');
    expect(saveAt).toBeGreaterThan(-1);
    const block = html.slice(saveAt, html.indexOf('activeContact = contact;', saveAt));
    expect(block).toContain("_msgInput.value = _drafts[contact.id] || '';");
    expect(block).toContain('if (activeContact) _saveComposerDraft();');
    expect(block).toContain('if (!activeContact) {');
    expect(block).toContain("const stray = _msgInput.value.trimStart().startsWith('/') ? '' : _msgInput.value.trim();");
    expect(block).toContain('if (stray) { _drafts[contact.id] = stray; _persistDrafts(contact.id); }');
  });
});

describe('own contact-info dialog leads to the self conversation', () => {
  const dlgStart = html.indexOf('  function showContactInfo(contact) {');
  const dlg = html.slice(dlgStart, html.indexOf('  // v3.6: Group-aware typing indicator', dlgStart));

  it('detects the own item and renders a message-yourself action for it only', () => {
    expect(dlgStart).toBeGreaterThan(-1);
    expect(dlg).toContain('const isSelf = contact.id === myId;');
    expect(dlg).toContain('${isSelf ? \'<button class="btn btn-g btn-sm" value="selfmsg">\' + t(\'messageSelf\') + \'</button>\' : \'\'}');
  });

  it('the action closes the dialog and opens the conversation', () => {
    expect(dlg).toContain("const selfBtn = dlg.querySelector('[value=\"selfmsg\"]');");
    expect(dlg).toContain('if (selfBtn) selfBtn.onclick = () => { close(); openConversation(contact); };');
  });

  it('the new label exists in English and in Japanese (real translation)', () => {
    expect(html).toContain("messageSelf: 'Message yourself'");
    expect(ja.messageSelf).toBe('自分にメッセージを送る');
  });
});

describe('group invite link is never copied unasked', () => {
  it('the module has exactly one clipboard write, behind the explicit copy button', () => {
    expect(groupCreate.match(/clipboardWrite/g)).toHaveLength(1);
    expect(groupCreate).toContain('await D.clipboardWrite(joinUrl); D.showToast(D.t(\'clipboardCopied\'), \'success\');');
    expect(groupCreate).toContain("const copyBtn = d.querySelector('.grp-copy-link');");
    expect(groupCreate).not.toContain('<div class="i-g12">${D.t(\'clipboardCopied\')}</div>');
  });
});
