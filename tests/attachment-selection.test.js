import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
function harness() {
  const listeners = {}, sent = [], toasts = [];
  function el() {
    return { children: [], value: '', classList: { add() {}, remove() {} }, setAttribute() {},
      appendChild(c) { c.parent = this; this.children.push(c); },
      append(...cs) { cs.forEach(c => this.appendChild(c)); },
      replaceChildren(...cs) { this.children = []; this.append(...cs); },
      insertBefore(c) { c.parent = this; this.children.unshift(c); },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); },
      querySelector(selector) {
        if (selector === '[data-act="confirm-send"]') return this.confirmButton ??= el();
        return this.children.find(c => selector === '.file-preview' && c.className === 'file-preview');
      },
    };
  }
  const bar = el(), fileInput = el();
  fileInput.addEventListener = (type, fn) => { listeners[type] = fn; };
  const composer = { addEventListener: (type, fn) => { listeners[type] = fn; } };
  const D = { active: { id: 'bob', pubB64: 'bob-pub' }, myId: 'alice', myPubB64: 'alice-pub',
    sent, toasts, _DOM: { get: id => ({ 'msg-file': fileInput, 'msg-input-bar': bar, 'msg-input': composer })[id] },
    document: { createElement: el, body: el() }, validate: vi.fn(async () => false),
  };
  const helperStart = html.indexOf('  function _fileSelection(');
  const sendStart = helperStart < 0 ? html.indexOf('  async function _sendFile(file)') : helperStart;
  const helpers = html.slice(sendStart, html.indexOf('  // A slash command', sendStart));
  const choose = html.slice(html.indexOf("  _DOM.get('msg-file')?.addEventListener('change'"), html.indexOf('  // v3.5: Extracted file send logic'));
  const pasteStart = html.indexOf("  _DOM.get('msg-input')?.addEventListener('paste'");
  const paste = html.slice(pasteStart, html.indexOf('  // Mobile: back button', pasteStart));
  const imageConfirm = html.slice(html.indexOf('  function _confirmImageSend('), pasteStart);
  const create = new Function('D', `
    let activeContact = D.active, myId = D.myId, myPubB64 = D.myPubB64, _fileSelectionGeneration = 0;
    const { _DOM, document } = D;
    const _ac = new AbortController(), CONFIG = { FILE_MAX: 100000 };
    const _files = { send: async file => { D.sent.push({ to: activeContact.id, file }); return true; } };
    const isBlockedFile = () => false, isBlockedMagicBytes = (...a) => D.validate(...a);
    const showToast = (...a) => D.toasts.push(a), t = key => key, fmtSize = n => n;
    const esc = x => x, _createIcon = () => ({}), safeSetHTML = () => {}, _dbg = () => {};
    ${helpers}\n${choose}\n${imageConfirm}\n${paste}
    return { setContact: c => { activeContact = c; }, switchChat: c => { activeContact = c; _fileSelectionGeneration++; },
      setIdentity: pub => { myPubB64 = pub; }, abort: () => _ac.abort() };
  `);
  const ui = create(D);
  const file = new File(['private attachment'], 'private.txt', { type: 'text/plain' });
  return { D, ui, sent, toasts, fileInput, bar,
    choose: (files = [file]) => listeners.change({ target: { files, value: 'private.txt' } }),
    confirm: () => bar.children.find(c => c.className === 'file-preview').children.find(c => c.className === 'btn btn-g btn-sm').onclick(),
    paste: () => listeners.paste({ preventDefault() {}, clipboardData: { items: [{ type: 'image/png', getAsFile: () => new File(['image'], 'image.png', { type: 'image/png' }) }] } }),
    confirmImage: () => D.document.body.children.at(-1).querySelector('[data-act="confirm-send"]').onclick(),
  };
}

describe('pending attachment recipient binding', () => {
  it('does not send Bob’s pending file to Carol after a chat switch', async () => {
    const h = harness(); await h.choose();
    h.ui.setContact({ id: 'carol', pubB64: 'carol-pub' });
    await h.confirm();
    expect(h.sent).toEqual([]);
    expect(h.toasts).toContainEqual(['toastSendFail', 'error']);
  });
  it('sends an unchanged-recipient preview exactly once', async () => {
    const h = harness(); await h.choose(); await h.confirm();
    expect(h.sent).toEqual([{ to: 'bob', file: expect.any(File) }]);
  });
  it.each([
    ['key rotation', { id: 'bob', pubB64: 'changed' }],
    ['blocked contact', { id: 'bob', pubB64: 'bob-pub', blocked: true }],
    ['missing contact', null],
  ])('cancels a preview after %s', async (_, contact) => {
    const h = harness(); await h.choose(); h.ui.setContact(contact); await h.confirm();
    expect(h.sent).toEqual([]);
  });
  it('cancels a preview when the sender identity changes', async () => {
    const h = harness(); await h.choose(); h.ui.setIdentity('other-account-pub'); await h.confirm();
    expect(h.sent).toEqual([]);
  });
  it('does not resurrect a preview after switching away and back', async () => {
    const h = harness(); await h.choose();
    h.ui.switchChat({ id: 'carol', pubB64: 'carol-pub' }); h.ui.switchChat(h.D.active);
    await h.confirm(); expect(h.sent).toEqual([]);
  });
  it('does not create a preview when selection changes during file inspection', async () => {
    const h = harness(); let release;
    h.D.validate.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const selecting = h.choose(); h.ui.setContact({ id: 'carol', pubB64: 'carol-pub' }); release(false); await selecting;
    expect(h.bar.children).toEqual([]); expect(h.sent).toEqual([]);
  });
  it('shows failure without a preview if file inspection fails', async () => {
    const h = harness(); h.D.validate.mockRejectedValue(new Error('file unavailable')); await h.choose();
    expect(h.bar.children).toEqual([]); expect(h.toasts).toContainEqual(['toastSendFail', 'error']);
  });
  it('ignores an empty file selection', async () => {
    const h = harness(); await h.choose([]);
    expect(h.bar.children).toEqual([]); expect(h.sent).toEqual([]);
  });
  it('cancels pending confirmations after account cleanup', async () => {
    const h = harness(); await h.choose(); h.ui.abort(); await h.confirm();
    expect(h.sent).toEqual([]);
  });
  it('cancels a pasted image after switching chats', async () => {
    const h = harness(); await h.paste(); h.ui.setContact({ id: 'carol', pubB64: 'carol-pub' });
    await h.confirmImage(); expect(h.sent).toEqual([]);
    expect(h.toasts).toContainEqual(['toastSendFail', 'error']);
  });
  it('sends a pasted image to an unchanged recipient', async () => {
    const h = harness(); await h.paste(); await h.confirmImage();
    expect(h.sent).toEqual([{ to: 'bob', file: expect.any(File) }]);
  });
});
