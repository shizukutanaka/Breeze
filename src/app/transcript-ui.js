import { safeName } from './lookalike-names.js';
import { TranscriptError } from './transcript-eml.js';
import { exportTranscript, importTranscript } from './transcript-exchange.js';

// Feature-local keys use the same t() lookup and English fallback as the
// shell. Register on history-tool initialization, before menus are opened.
export function installTranscriptLocales(locales) {
  const strings = {
    open: ['Open .eml', '.eml を開く'],
    export: ['Export .eml', '.eml に書き出す'],
    confirm: ['Export the chat with {0}?', '「{0}」の会話を書き出しますか？'],
    warning: [
      'This unencrypted file includes messages, names, public keys and linked email addresses. Share it directly with the intended recipient. Attachments are not included.',
      '暗号化されていないファイルに、本文・名前・公開鍵・紐付いたメールアドレスを含めます。相手に直接渡してください。添付ファイルは含みません。',
    ],
    notice: [
      'Read only. Senders are unverified. Closing this view leaves no copy in your chats.',
      '閲覧専用です。発言者の本人確認はしていません。閉じてもチャットに履歴は残りません。',
    ],
    previous: ['Previous', '前へ'],
    next: ['Next', '次へ'],
    mime: ['Cannot read this email. Check the file format and message body.', 'メールを読めません。ファイル形式と本文を確認してください。'],
    encoding: ['Invalid or unsupported email encoding.', 'メールの文字コードまたは転送形式が不正か、未対応です。'],
    json: ['The transcript attachment is not valid JSON.', '添付された会話の JSON が壊れています。'],
    format: ['The chat format or a field is invalid.', '会話の形式または項目が正しくありません。'],
    version: ['Only chat transcript version 1 is supported.', '会話のバージョンは 1 のみ対応しています。'],
    size: ['The .eml file exceeds 32 MiB.', '.eml ファイルが 32 MiB を超えています。'],
    participants: ['The chat exceeds 256 participants.', '参加者が 256 人を超えています。'],
    messages: ['The chat exceeds 10,000 messages.', 'メッセージが 10,000 件を超えています。'],
    text: ['A message exceeds 100,000 characters.', '1 件の本文が 100,000 文字を超えています。'],
    unreadable: ['Cannot read the whole chat. No file was exported.', '会話をすべて読めなかったため、書き出しませんでした。'],
  };
  locales.ja ??= {};
  for (const [key, [en, ja]] of Object.entries(strings)) {
    locales.en['transcript.' + key] = en;
    locales.ja['transcript.' + key] = ja;
  }
}

function showError(error, fallback) {
  const code = error instanceof TranscriptError ? error.message : fallback;
  showToast(t('transcript.' + code), 'error');
}

// This is not an authenticated chat. Never merge it into a contact, run
// message actions, load external resources, or enqueue it for device sync.
function showTranscript({ title, participants, messages }, signal) {
  if (!messages.length) return showToast(t('toastNoImportMsgs'), 'error');
  const [dlg, titleId] = _makeDialog();
  dlg.className = 'transcript-reader';
  safeSetHTML(dlg, `<div class="modal-title" dir="auto" id="${titleId}"></div>
    <div class="modal-desc">${esc(t('transcript.notice'))}</div>
    <div class="request-list" tabindex="0" role="region" aria-label="${esc(t('ariaMessages'))}"></div>
    <div class="i-tiny-meta text-c" aria-live="polite"></div>
    <div class="modal-actions">
      <button class="btn btn-o btn-sm" value="prev">${esc(t('transcript.previous'))}</button>
      <button class="btn btn-o btn-sm" value="next">${esc(t('transcript.next'))}</button>
      <button class="btn btn-g btn-sm" value="cancel">${esc(t('uiClose'))}</button>
    </div>`);
  dlg.querySelector('.modal-title').textContent = safeName(title) || t('infoMessages');
  const list = dlg.querySelector('.request-list');
  const prev = dlg.querySelector('[value="prev"]'), next = dlg.querySelector('[value="next"]');
  const pageSize = 100;
  const speakers = participants.map(p => safeName(p.name) || t('unknown'));
  const time = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium', timeStyle: 'medium' });
  let start = 0;
  function render() {
    const end = Math.min(start + pageSize, messages.length);
    const fragment = document.createDocumentFragment();
    for (const { from, at, text } of messages.slice(start, end)) {
      const row = document.createElement('article');
      row.className = 'request-card';
      const name = document.createElement('div'), body = document.createElement('div'), stamp = document.createElement('time');
      name.className = 'msg-sender';
      name.dir = body.dir = 'auto';
      name.textContent = speakers[from];
      body.className = 'i-transcript-body';
      body.textContent = text;
      stamp.className = 'i-tiny-meta';
      stamp.dateTime = at;
      stamp.textContent = time.format(new Date(at));
      row.append(name, body, stamp);
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    list.scrollTop = 0;
    dlg.querySelector('[aria-live]').textContent = `${start + 1}–${end} / ${messages.length}`;
    prev.classList.toggle('hidden', messages.length <= pageSize);
    next.classList.toggle('hidden', messages.length <= pageSize);
    prev.disabled = !start;
    next.disabled = end === messages.length;
  }
  prev.addEventListener('click', () => { start -= pageSize; render(); });
  next.addEventListener('click', () => { start += pageSize; render(); });
  const close = () => {
    signal?.removeEventListener('abort', close);
    dlg.close();
    dlg.remove();
  };
  render();
  _wireDialogDismiss(dlg, close);
  signal?.addEventListener('abort', close, { once: true });
  _showDialog(dlg);
}

export async function openTranscript(file, signal) {
  try {
    const chat = await importTranscript(file);
    if (!signal?.aborted) showTranscript(chat, signal);
  } catch (e) { if (!signal?.aborted) showError(e, 'mime'); }
}

export async function downloadTranscript(D) {
  try {
    const active = D.activeContact();
    if (!active) return showToast(t('toastOpenChat'), 'error');
    if (D.vault?.enabled()) return showToast(t('vaultBackupOnly'), 'error');
    const name = D.contactDisplayName(active) || t('unknown');
    if (!await showConfirm(t('transcript.confirm', name), {
      desc: t('transcript.warning'), okText: t('transcript.export'), defaultCancel: true,
    })) return;
    if (D.signal.aborted || D.activeContact()?.id !== active.id || D.vault?.enabled()) return;
    const [current, rows, contacts] = await Promise.all([
      D.dbGet('contacts', active.id), D.dbGetByIndex('messages', 'contact', active.id),
      active.isGroup ? D.dbGetAll('contacts') : [],
    ]);
    if (D.signal.aborted || D.vault?.enabled()) return;
    if (!current || current.pubB64 !== active.pubB64) throw new TranscriptError('unreadable');
    const eml = exportTranscript({
      me: { id: D.myId(), name: D.myName(), pubB64: D.myPubB64() },
      contact: { ...current, name }, rows, contacts,
      fileLabel: t('htmlExportFileLabel'), unknown: t('unknown'),
    });
    downloadBlob(new Blob([eml], { type: 'message/rfc822' }), 'breeze-' + new Date().toISOString().slice(0, 10) + '.eml');
  } catch (e) { showError(e, 'unreadable'); }
}
