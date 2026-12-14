// File-only MIME codec. Keep the input as octets until each part's transfer
// encoding and charset are known; never render mail as a document.
const encoder = new TextEncoder();
const MAX_BYTES = 32 * 1024 * 1024;
const boundary = '----=_Breeze_Transcript'; // '-' cannot occur in either base64 body.

export class TranscriptError extends Error {}

export function checkSize(bytes) {
  if (bytes > MAX_BYTES) throw new TranscriptError('size');
}

function binary(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

function encode(text) {
  const bytes = encoder.encode(text);
  checkSize(bytes.length);
  return btoa(binary(bytes)).replace(/.{76}(?=.)/g, '$&\r\n');
}

// RFC 2047: fold at character boundaries, not in the middle of a UTF-8 sequence.
function subject(title) {
  if (/^[\x20-\x7e]{0,69}$/.test(title) && !title.includes('=?')) return title;
  const words = [];
  let word = '';
  for (const ch of title) {
    if (encoder.encode(word + ch).length > 42) {
      words.push(word);
      word = '';
    }
    word += ch;
  }
  words.push(word);
  return words.map(s => '=?UTF-8?B?' + encode(s) + '?=').join('\r\n ');
}

export function writeEml(title, date, plain, json) {
  checkSize(plain.length + json.length);
  const mail = [
    'From: Breeze <transcript@breeze.invalid>',
    'Subject: ' + subject(title.replace(/[\r\n]+/g, ' ')),
    'Date: ' + date.toUTCString().replace(/GMT$/, '+0000'),
    'X-Mi-Transcript: 1',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    '--' + boundary,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64', '', encode(plain),
    '--' + boundary,
    'Content-Type: application/json; name="transcript.json"',
    'Content-Disposition: attachment; filename="transcript.json"',
    'Content-Transfer-Encoding: base64', '', encode(json),
    '--' + boundary + '--', '',
  ].join('\r\n');
  checkSize(mail.length); // ASCII on the wire
  return mail;
}

function decode(raw, encoding, charset = 'utf-8') {
  switch (encoding?.toLowerCase()) {
    case 'base64': raw = atob(raw); break;
    case 'quoted-printable':
      raw = raw.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      break;
    case undefined: case '7bit': case '8bit': case 'binary': break;
    default: throw new TranscriptError('encoding');
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new TextDecoder(charset, { fatal: true }).decode(bytes);
}

function headerText(value = '') {
  return decode(value).replace(/(\?=)[ \t]+(?==\?)/g, '$1')
    .replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (_, charset, kind, text) =>
      kind.toLowerCase() === 'b' ? decode(text, 'base64', charset)
        : decode(text.replace(/_/g, ' '), 'quoted-printable', charset));
}

function headersAndBody(raw) {
  const end = /\r?\n\r?\n/.exec(raw);
  if (!end) throw new TranscriptError('mime');
  const headers = Object.create(null);
  const unfolded = raw.slice(0, end.index).replace(/\r?\n[ \t]+/g, ' ');
  for (const [line] of unfolded.matchAll(/[^\r\n]+/g)) {
    const i = line.indexOf(':');
    if (i < 1) throw new TranscriptError('mime');
    const key = line.slice(0, i).trim().toLowerCase();
    if (key === 'content-type' && headers[key] !== undefined) throw new TranscriptError('mime');
    // Strip only ASCII header whitespace; this string still contains bytes.
    headers[key] = line.slice(i + 1).replace(/^[ \t]+/, '');
  }
  return { headers, body: raw.slice(end.index + end[0].length) };
}

// Only whole delimiter lines count. Ignore the preamble, epilogue and
// boundary-like text in a message. A truncated multipart must not fall back.
function* parts(body, marker) {
  if (!marker || marker.length > 70 || /[\r\n]/.test(marker)) throw new TranscriptError('mime');
  const prefix = '--' + marker;
  let start = -1;
  for (let i = body.indexOf(prefix); i >= 0; i = body.indexOf(prefix, i + prefix.length)) {
    if (i && body[i - 1] !== '\n') continue;
    const tail = /(--)?[ \t]*(?:\r?\n|$)/y;
    tail.lastIndex = i + prefix.length;
    const match = tail.exec(body);
    if (!match) continue;
    if (start !== -1) yield body.slice(start, i - (body[i - 2] === '\r' ? 2 : 1));
    if (match[1]) return;
    start = tail.lastIndex;
  }
  throw new TranscriptError('mime');
}

function collect({ headers, body }, found, depth = 0) {
  const type = headers['content-type'] || 'text/plain';
  const mime = type.split(';', 1)[0].trim().toLowerCase();
  const disposition = headers['content-disposition'] || '';
  if (mime.startsWith('multipart/')) {
    if (depth >= 16) throw new TranscriptError('mime');
    const m = /;\s*boundary\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(type);
    for (const part of parts(body, m?.[1] || m?.[2])) collect(headersAndBody(part), found, depth + 1);
    return;
  }
  const encoding = headers['content-transfer-encoding']?.trim();
  if (mime === 'application/json') {
    if (found.json) throw new TranscriptError('format');
    found.json = { body, encoding };
  } else if (/;\s*(?:file)?name\s*=\s*"?transcript\.json"?(?:\s*;|$)/i.test(type + ';' + disposition)) {
    throw new TranscriptError('format');
  } else if ((mime === 'text/plain' || mime === 'text/html') && !/^attachment\b/i.test(disposition)) {
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1];
    found[mime] ??= { body, encoding, charset };
  }
}

// HTML-only mail: extract readable text without loading links, images or styles.
function htmlText(text) {
  let hidden = '';
  return text.replace(/<[^<>]*>|[^<]+|</g, token => {
    if (!token.startsWith('<')) return hidden ? '' : token;
    const tag = /^<(\/?[a-z]+)/i.exec(token)?.[1].toLowerCase();
    if (hidden) {
      if (tag === '/' + hidden) hidden = '';
    } else if (tag === 'script' || tag === 'style') hidden = tag;
    else if (['br', '/p', '/div', '/li', '/tr'].includes(tag)) return '\n';
    return '';
  })
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (_, entity) => {
      if (entity[0] === '#') return String.fromCodePoint(Number(entity.slice(1).replace(/^x/i, '0x')));
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[entity.toLowerCase()];
    }).trim();
}

function ordinaryMail(headers, found) {
  const part = found['text/plain'] || found['text/html'];
  if (!part || !headers.from) throw new TranscriptError('mime');
  const from = headerText(headers.from).trim();
  const email = /<([^\s<>@]+@[^\s<>@]+)>$/.exec(from)?.[1] || (/^[^\s<>@]+@[^\s<>@]+$/.test(from) ? from : '');
  const name = from.replace(/<[^<>]+>$/, '').trim().replace(/^"(.*)"$/, '$1') || email;
  const date = Date.parse(headers.date);
  let text = decode(part.body, part.encoding, part.charset).replace(/\r\n/g, '\n');
  if (!found['text/plain']) text = htmlText(text);
  if (!text.trim() || !name) throw new TranscriptError('mime');
  return {
    title: headerText(headers.subject),
    participants: [{ name, ...(email ? { email } : {}) }],
    messages: [{ from: 0, at: new Date(Number.isFinite(date) ? date : Date.now()).toISOString(), text }],
  };
}

export function readEml(bytes) {
  checkSize(bytes.byteLength);
  try {
    const root = headersAndBody(binary(bytes));
    const found = {};
    collect(root, found);
    if (!found.json) return { mail: ordinaryMail(root.headers, found) };
    // X-Mi-Transcript is only a hint. A broken attachment is never plain mail.
    try { return { transcript: JSON.parse(decode(found.json.body, found.json.encoding)) }; }
    catch { throw new TranscriptError('json'); }
  } catch (e) {
    if (e instanceof TranscriptError) throw e;
    throw new TranscriptError('encoding');
  }
}

export async function readEmlFile(file) {
  checkSize(file.size);
  try { return readEml(new Uint8Array(await file.arrayBuffer())); }
  catch (e) {
    if (e instanceof TranscriptError) throw e;
    throw new TranscriptError('mime');
  }
}
