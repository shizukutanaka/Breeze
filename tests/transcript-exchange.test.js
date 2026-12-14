import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { exportTranscript, importTranscript } from '../src/app/transcript-exchange.js';
import { installTranscriptLocales } from '../src/app/transcript-ui.js';

const me = { id: 'me', name: 'Alice', pubB64: btoa('a'.repeat(32)), priv: 'private' };
const pub = btoa('b'.repeat(32));
const contact = {
  id: 'bob', name: 'Bob', pubB64: pub, notes: 'private',
  contactCard: { breeze: { identity_pub: pub }, kaname: { email: 'bob@example.org', safety_number: 'private' } },
};
const at = '2026-12-02T04:05:06.789Z';
const now = Date.parse(at);
const sample = {
  format: 'mi-chat-transcript', version: 1, source_app: 'kaname',
  participants: [{ name: 'Bob', email: 'bob@example.org' }],
  messages: [{ from: 0, at, text: 'Hello' }],
};
const file = raw => new File([raw], 'test.eml', { type: 'message/rfc822' });

// Independent wire fixture: folded header, no detection hint, plain UTF-8 JSON
// and a readable part that must NOT mask an invalid attachment.
function mixed(json) {
  return file([
    'From: bob@example.org', 'Subject: Plain', 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed;', ' boundary="mixed:1"', '',
    '--mixed:1', 'Content-Type: text/plain', '', 'Not the transcript',
    '--mixed:1', 'Content-Type: application/json; name="transcript.json"',
    'Content-Disposition: attachment; filename="transcript.json"',
    'Content-Transfer-Encoding: 8bit', '', json, '--mixed:1--', '',
  ].join('\r\n'));
}
const incoming = overrides => mixed(JSON.stringify({ ...sample, ...overrides }));

describe('Breeze transcript v1', () => {
  it('round-trips both senders, card bindings, Unicode, equal timestamps and newlines without private records', async () => {
    const rows = [
      { ts: now, text: 'こんにちは 🌊\n--mixed:1', fileData: 'private' },
      { ts: now, text: 'same time', mine: true },
      { ts: now - 1, text: 'first', mine: true },
      { ts: now + 1, text: 'private', deleted: true },
      { ts: now + 2, text: 'private', disappearAt: now },
    ];
    const eml = exportTranscript({ me, contact, rows, now });
    expect(eml).toContain('Subject: Bob\r\nDate: Wed, 02 Dec 2026 04:05:06 +0000\r\nX-Mi-Transcript: 1\r\n');
    expect(eml).toContain('Content-Type: multipart/mixed; boundary="');
    expect(eml).toContain('Content-Type: application/json; name="transcript.json"\r\nContent-Disposition: attachment; filename="transcript.json"');
    expect(eml).not.toMatch(/(?<!\r)\n/);
    const encoded = eml.match(/Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--/)[1];
    expect(encoded.split('\r\n').every(line => line.length <= 76)).toBe(true);
    expect(Buffer.from(encoded, 'base64').toString()).toBe(
      `[2026-12-02T04:05:06.788Z] Alice: first\r\n[${at}] Bob: こんにちは 🌊\r\n--mixed:1\r\n[${at}] Alice: same time`);
    expect(await importTranscript(file(eml))).toEqual({
      format: 'mi-chat-transcript', version: 1, source_app: 'breeze', title: 'Bob',
      participants: [
        { name: me.name, breeze_identity_pub: me.pubB64 },
        { name: contact.name, breeze_identity_pub: pub, email: 'bob@example.org' },
      ],
      messages: [
        { from: 0, at: '2026-12-02T04:05:06.788Z', text: 'first' },
        { from: 1, at, text: rows[0].text }, { from: 0, at, text: 'same time' },
      ],
    });
  });

  it('keeps distinct group authors with the same name and does not bind a name-only import to a key', async () => {
    const group = { id: 'g', name: '仲間', isGroup: true, members: [{ id: 'bob', pubB64: pub, name: 'Bob' }] };
    const rows = [
      { ts: now, senderId: 'bob', text: 'one' },
      { ts: now, senderId: 'former', senderName: 'Bob', text: 'two' },
      { ts: now, imported: true, senderName: 'Bob', text: 'three' },
    ];
    const chat = await importTranscript(file(exportTranscript({ me, contact: group, contacts: [contact], rows })));
    expect(chat.participants.slice(1)).toEqual([
      { name: 'Bob', email: 'bob@example.org', breeze_identity_pub: pub }, { name: 'Bob' }, { name: 'Bob' },
    ]);
    expect(chat.messages.map(m => m.from)).toEqual([1, 2, 3]);
  });

  it('folds a non-ASCII subject safely and uses export time for an empty chat', async () => {
    const name = '会話🌊'.repeat(20) + '\r\nBcc: injected';
    const eml = exportTranscript({ me, contact: { ...contact, name }, rows: [], now });
    expect(eml).toContain('Date: Wed, 02 Dec 2026 04:05:06 +0000');
    expect(eml).not.toContain('\r\nBcc:');
    const words = eml.match(/=\?UTF-8\?B\?([^?]+)\?=/g);
    expect(words.length).toBeGreaterThan(1);
    expect(words.map(w => Buffer.from(w.slice(10, -2), 'base64').toString()).join('')).toBe(name.replace('\r\n', ' '));
    expect(await importTranscript(file(eml))).toMatchObject({ title: name, messages: [] });
  });

  it('uses the attachment, not the header or text part, and sorts ISO offsets by instant', async () => {
    const earlier = { from: 0, at: '2026-12-02T13:05:05+09:00', text: '先' };
    const chat = await importTranscript(incoming({ messages: [...sample.messages, earlier] }));
    expect(chat).toEqual({ ...sample, messages: [earlier, ...sample.messages] });
  });
});

describe('P-13: reject the entire import with a reason', () => {
  it('refuses a file above 32 MiB before reading its body', async () => {
    const oversized = new File([new Uint8Array(32 * 1024 * 1024), 'x'], 'large.eml');
    await expect(importTranscript(oversized)).rejects.toThrow('size');
  });
  it('refuses 10,001 messages', async () => {
    await expect(importTranscript(incoming({ messages: Array(10001).fill(sample.messages[0]) }))).rejects.toThrow('messages');
  });
  it('refuses 257 participants', async () => {
    await expect(importTranscript(incoming({ participants: Array(257).fill({ name: 'a' }) }))).rejects.toThrow('participants');
  });
  it('refuses 100,001 characters without truncating the text', async () => {
    const messages = [{ ...sample.messages[0], text: 'a'.repeat(100001) }];
    await expect(importTranscript(incoming({ messages }))).rejects.toThrow('text');
  });
  it('accepts the exact limits, counting supplementary Unicode characters once', async () => {
    const messages = Array(9999).fill(sample.messages[0]).concat({ from: 255, at, text: '🌊'.repeat(100000) });
    const participants = Array(256).fill({ name: 'a' });
    const chat = await importTranscript(incoming({ participants, messages }));
    expect(chat.messages).toHaveLength(10000);
    expect(chat.messages.at(-1)).toEqual(messages.at(-1));
  });
  it('does not fall back to plain text for corrupt JSON or a null attachment', async () => {
    await expect(importTranscript(mixed('{'))).rejects.toThrow('json');
    await expect(importTranscript(mixed('null'))).rejects.toThrow('format');
  });
  it.each([
    [{ version: 2 }, 'version'], [{ version: '1' }, 'version'], [{ format: 'other' }, 'format'],
    [{ messages: {} }, 'format'], [{ participants: [{}] }, 'format'],
    [{ messages: [{ from: 1, at, text: 'bad index' }] }, 'format'],
    [{ messages: [{ from: 0, at: '2026-02-30T12:00Z', text: 'bad date' }] }, 'format'],
    [{ messages: [{ from: 0, at, text: 1 }] }, 'format'],
  ])('rejects invalid field %#', async (override, reason) => {
    await expect(importTranscript(incoming(override))).rejects.toThrow(reason);
  });
});

describe('ordinary mail', () => {
  it('maps From, Subject, Date and body to exactly one message even with a misleading hint', async () => {
    const mail = file('From: "Alice" <alice@example.org>\nSubject: Hello\nDate: Wed, 02 Dec 2026 13:05:06 +0900\nX-Mi-Transcript: 1\n\nこんにちは\nthere');
    expect(await importTranscript(mail)).toEqual({
      title: 'Hello', participants: [{ name: 'Alice', email: 'alice@example.org' }],
      messages: [{ from: 0, at: '2026-12-02T04:05:06.000Z', text: 'こんにちは\nthere' }],
    });
  });
  it('decodes MIME words and nested text alternatives, not attached text or remote HTML', async () => {
    const mail = file([
      'From: =?UTF-8?Q?=E6=B5=B7?= <sea@example.org>', 'Subject: =?UTF-8?B?5rOi?=',
      'Content-Type: multipart/mixed; boundary=main', '', 'preamble',
      '--main', 'Content-Type: text/plain', 'Content-Disposition: attachment', '', 'skip',
      '--main', 'Content-Type: multipart/alternative; boundary="alt"', '',
      '--alt', 'Content-Type: text/html', '', '<img src="https://example.org">',
      '--alt', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: quoted-printable',
      '', 'one=20=', 'two=0A=E6=B5=B7', '--alt--', '--main--', 'epilogue',
    ].join('\r\n'));
    expect(await importTranscript(mail)).toMatchObject({
      title: '波', participants: [{ name: '海', email: 'sea@example.org' }], messages: [{ from: 0, text: 'one two\n海' }],
    });
  });
  it('applies the same text limit to ordinary mail and rejects empty or truncated files', async () => {
    await expect(importTranscript(file('From: A\n\n' + 'x'.repeat(100001)))).rejects.toThrow('text');
    await expect(importTranscript(file('From: A\n\n'))).rejects.toThrow('mime');
    await expect(importTranscript(file('From: A\nContent-Type: multipart/mixed; boundary=x\n\n--x\nContent-Type: text/plain\n\nhi'))).rejects.toThrow('mime');
  });
  it('extracts text from base64 HTML-only mail, never active content', async () => {
    const html = '<style>p{}</style><p>Tea &amp; milk<br>牛乳</p><script>ignored()</script><img src="https://example.org">';
    const mail = file('From: Alice\nSubject: お茶だ\nContent-Type: text/html; charset=UTF-8\nContent-Transfer-Encoding: base64\n\n' + Buffer.from(html).toString('base64'));
    expect(await importTranscript(mail)).toMatchObject({ title: 'お茶だ', messages: [{ text: 'Tea & milk\n牛乳' }] });
  });
});

it('registers every UI label and rejection reason in English and Japanese with matching placeholders', () => {
  const locales = { en: {}, ja: { existing: 'test' } };
  installTranscriptLocales(locales);
  expect(locales.ja.existing).toBe('test');
  const source = ['index.html', 'src/app/share.js', 'src/app/transcript-ui.js', 'src/app/transcript-eml.js', 'src/app/transcript-exchange.js']
    .map(path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')).join('\n');
  const used = new Set([...source.matchAll(/(?:t\('transcript\.|new TranscriptError\(')(\w+)'/g)].map(m => 'transcript.' + m[1]));
  expect([...used].sort()).toEqual(Object.keys(locales.en).sort());
  for (const key of used) {
    expect(locales.en[key]).toMatch(/[A-Za-z]/);
    expect(locales.ja[key]).toMatch(/\p{Script=Hiragana}|\p{Script=Han}/u);
    expect(locales.en[key].match(/\{\d+\}/g)).toEqual(locales.ja[key].match(/\{\d+\}/g));
  }
});
