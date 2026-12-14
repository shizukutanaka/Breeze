import { expired } from './disappearing.js';
import { checkSize, readEmlFile, TranscriptError, writeEml } from './transcript-eml.js';

const FORMAT = 'mi-chat-transcript';
const MAX_PARTICIPANTS = 256;
const MAX_MESSAGES = 10000;
const MAX_TEXT = 100000;

function validTime(at) {
  if (typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/.test(at)) return false;
  // Date.parse alone normalizes dates such as February 30 into March.
  return Number.isFinite(Date.parse(at)) && new Date(at.slice(0, 10)).toISOString().slice(0, 10) === at.slice(0, 10);
}

function validPublicKey(key) {
  if (typeof key !== 'string' || !key || key.length > 256) return false;
  try { return btoa(atob(key)) === key; }
  catch { return false; }
}

function checkMessage(m, count) {
  if (!Number.isInteger(m?.from) || m.from < 0 || m.from >= count || !validTime(m.at) ||
      typeof m.text !== 'string') throw new TranscriptError('format');
  // Count Unicode code points, not UTF-16 units (e.g. emoji).
  if (m.text.length > MAX_TEXT && (m.text.length > 2 * MAX_TEXT || [...m.text].length > MAX_TEXT)) {
    throw new TranscriptError('text');
  }
}

function validate({ participants, messages, title }) {
  if (!Array.isArray(participants) || !Array.isArray(messages) ||
      (title !== undefined && typeof title !== 'string')) throw new TranscriptError('format');
  if (participants.length > MAX_PARTICIPANTS) throw new TranscriptError('participants');
  if (messages.length > MAX_MESSAGES) throw new TranscriptError('messages');
  for (const person of participants) {
    if (typeof person?.name !== 'string' || !person.name.trim() ||
        (person.email !== undefined && (typeof person.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(person.email))) ||
        (person.breeze_identity_pub !== undefined && !validPublicKey(person.breeze_identity_pub))) {
      throw new TranscriptError('format');
    }
  }
  for (const message of messages) checkMessage(message, participants.length);
  messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export async function importTranscript(file) {
  try {
    const { transcript, mail } = await readEmlFile(file);
    if (!mail) {
      if (transcript?.format !== FORMAT) throw new TranscriptError('format');
      if (transcript.version !== 1) throw new TranscriptError('version');
      if (typeof transcript.source_app !== 'string' || !transcript.source_app.trim()) throw new TranscriptError('format');
    }
    const chat = mail || transcript;
    validate(chat);
    return chat;
  } catch (e) {
    if (e instanceof TranscriptError) throw e;
    throw new TranscriptError('format');
  }
}

function participant(contact, name) {
  const person = { name };
  if (validPublicKey(contact?.pubB64)) {
    person.breeze_identity_pub = contact.pubB64;
    const card = contact.contactCard;
    if (!card || card.breeze?.identity_pub === contact.pubB64) {
      const email = contact.kaname?.email || card?.kaname?.email;
      if (email) person.email = email;
    }
  }
  return person;
}

// Only project the public fields in v1. Never serialize a contact, identity,
// message record, attachment or card wholesale.
export function exportTranscript({ me, contact, rows, contacts = [], fileLabel, unknown, now = Date.now() }) {
  const participants = [participant(me, me.name)];
  const byId = new Map([[me.id, 0]]);
  const roster = new Map((contact.members || []).map(m => [m.id, m]));
  const saved = new Map(contacts.map(c => [c.pubB64, c]));
  function add(id, person, name) {
    if (!byId.has(id)) {
      if (participants.length >= MAX_PARTICIPANTS) throw new TranscriptError('participants');
      byId.set(id, participants.length);
      participants.push(participant(person, name || unknown));
    }
    return byId.get(id);
  }
  if (!contact.isGroup) add(contact.id, contact, contact.name);
  function author(row) {
    // Legacy text imports have no authenticated link to either local key.
    if (row.imported) return add('import:' + row.senderName, null, row.senderName);
    if (row.mine) return 0;
    if (!contact.isGroup) return byId.get(contact.id);
    const member = roster.get(row.senderId);
    const person = (member?.pubB64 && saved.get(member.pubB64)) || member;
    return add(row.senderId || 'name:' + row.senderName, person, person?.name || row.senderName);
  }

  const messages = [];
  let minBytes = 0;
  for (const row of rows) {
    if (row.deleted || expired(row, now)) continue;
    if (row.enc) throw new TranscriptError('unreadable');
    if (messages.length >= MAX_MESSAGES) throw new TranscriptError('messages');
    const from = author(row);
    const text = row.text ?? fileLabel;
    if (typeof text !== 'string' || !Number.isFinite(row.ts)) throw new TranscriptError('unreadable');
    // The body appears twice. Stop before allocating oversized joined strings.
    minBytes += 2 * text.length + participants[from].name.length;
    checkSize(minBytes);
    messages.push({ from, at: new Date(row.ts).toISOString(), text });
  }
  const title = contact.name || '';
  const chat = { format: FORMAT, version: 1, source_app: 'breeze', title, participants, messages };
  validate(chat);
  const plain = messages.map(m => `[${m.at}] ${participants[m.from].name}: ${m.text}`).join('\n').replace(/\r\n?|\n/g, '\r\n');
  return writeEml(title, new Date(messages.at(-1)?.at ?? now), plain, JSON.stringify(chat));
}
