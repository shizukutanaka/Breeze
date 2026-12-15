import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createGroupCreate, safeMemberList } from '../src/app/group-create.js';

function harness(selection, contacts = [
  { id: 'group', name: 'Existing group', isGroup: true },
  { id: 'alice', name: 'Alice', pubB64: 'alice-key' },
  { id: 'bob', name: 'Bob', pubB64: 'bob-key' },
]) {
  const deps = {
    dbGetAll: vi.fn(async () => contacts),
    showPrompt: vi.fn(async () => selection), t: key => key,
    showToast: vi.fn(), dbPut: vi.fn(async () => {}),
    groupV5: () => false, groupMax: () => 100,
    myId: () => 'me', myPubB64: () => 'my-key', myName: () => 'Me',
    uid: () => 'new', auditLog: vi.fn(), renderContacts: vi.fn(async () => {}),
    encryptFor: vi.fn(async () => 'ciphertext'), relaySend: vi.fn(async () => {}),
    hasApi: () => false, postAPIRaw: vi.fn(), dbg: vi.fn(),
  };
  return { deps, create: () => createGroupCreate(deps).createGroup('Private group') };
}

describe('group member picker', () => {
  it('uses the displayed people-only indices for the roster and invites', async () => {
    const { deps, create } = harness('2');
    await create();
    expect(deps.showPrompt.mock.calls[0][0]).toBe('addMembersPrompt\n1. Alice\n2. Bob');
    expect(deps.dbPut.mock.calls[0][1].members.map(m => m.id)).toEqual(['bob', 'me']);
    expect(deps.encryptFor).toHaveBeenCalledTimes(1);
    expect(deps.encryptFor).toHaveBeenCalledWith(expect.any(String), 'bob-key');
    expect(deps.relaySend).toHaveBeenCalledTimes(1);
    expect(deps.relaySend).toHaveBeenCalledWith('bob', expect.any(Object), 'bob-key');
    expect(deps.dbg).not.toHaveBeenCalled();
  });

  it('accepts multiple distinct numbers with surrounding whitespace', async () => {
    const { deps, create } = harness(' 2, 1 ');
    await create();
    expect(deps.dbPut.mock.calls[0][1].members.map(m => m.id)).toEqual(['bob', 'alice', 'me']);
    expect(deps.relaySend).toHaveBeenCalledTimes(2);
  });

  it.each(['0', '-1', '3', '999999999999999999999', 'Alice', '2bob', '1.5', '1e0', '1,,2', '1,', ',', '1,1', '1,01', '2, 2', '1,3'])('rejects invalid selection %j without creating or inviting', async selection => {
    const { deps, create } = harness(selection);
    await create();
    expect(deps.showToast).toHaveBeenCalledTimes(1);
    expect(deps.showToast).toHaveBeenCalledWith('groupSelectionInvalid', 'error');
    expect(deps.dbPut).not.toHaveBeenCalled();
    expect(deps.encryptFor).not.toHaveBeenCalled();
    expect(deps.relaySend).not.toHaveBeenCalled();
    expect(deps.postAPIRaw).not.toHaveBeenCalled();
    expect(deps.dbg).not.toHaveBeenCalled();
  });

  it('rejects selecting a person when the list contains only groups', async () => {
    const { deps, create } = harness('1', [{ id: 'group', isGroup: true }]);
    await create();
    expect(deps.showToast).toHaveBeenCalledWith('groupSelectionInvalid', 'error');
    expect(deps.dbPut).not.toHaveBeenCalled();
  });

  it.each(['', '  ', null])('preserves the empty-selection invite-link flow for %j', async selection => {
    const { deps, create } = harness(selection);
    await create();
    expect(deps.showToast).toHaveBeenCalledTimes(1);
    expect(deps.showToast).toHaveBeenCalledWith('toastServerRequired', 'error');
    expect(deps.dbPut).not.toHaveBeenCalled();
    expect(deps.encryptFor).not.toHaveBeenCalled();
  });

  it('reports storage errors without sending invitations', async () => {
    const { deps, create } = harness('2');
    const error = new Error('storage unavailable');
    deps.dbPut.mockRejectedValue(error);
    await create();
    expect(deps.dbg).toHaveBeenCalledWith(error, 'createGroup');
    expect(deps.relaySend).not.toHaveBeenCalled();
  });
});

// Invite-link creation used to write the join URL to the clipboard as a
// side effect of creating the group — a clipboard write the user never
// asked for (and a "Copied to clipboard" line claiming it happened). The
// link is now only shown; copying takes the explicit button in the panel.
function inviteHarness() {
  const button = { onclick: null };
  const panel = { html: '', querySelector: vi.fn(() => button) };
  const box = { replaceChildren: vi.fn(), appendChild: vi.fn() };
  const deps = {
    hasApi: () => true,
    groupV5: () => false, authorCaps: () => [],
    postAPIRaw: vi.fn(async () => ({ ok: true, json: async () => ({ token: 'tok123' }) })),
    groupCreateAuth: vi.fn(async () => ({})),
    myId: () => 'me', myPubB64: () => 'my-key', myName: () => 'Me',
    dbPut: vi.fn(async () => {}), dbGet: vi.fn(async () => null),
    invitation: vi.fn(async () => null),
    renderContacts: vi.fn(async () => {}),
    origin: () => 'https://example.com', pathname: () => '/',
    clipboardWrite: vi.fn(async () => {}),
    cmdPanel: vi.fn(() => [box, panel]),
    safeSetHTML: vi.fn((el, html) => { el.html = html; }),
    esc: s => s, t: key => key,
    share: vi.fn(async () => {}),
    showToast: vi.fn(), dbg: vi.fn(),
    pushInterval: vi.fn(), minMs: () => 60000,
    powerOff: () => false, powerFloorMs: () => 0,
  };
  return { deps, button, panel, createLink: () => createGroupCreate(deps).createGroupInviteLink('Team') };
}

describe('group invite link clipboard', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows the link without copying it, and copies only from the panel button', async () => {
    const { deps, button, panel, createLink } = inviteHarness();
    await createLink();
    expect(deps.clipboardWrite).not.toHaveBeenCalled();
    expect(panel.html).toContain('https://example.com/?join=tok123');
    expect(panel.html).toContain('grp-copy-link');
    expect(panel.html).not.toContain('i-g12'); // the old static "copied" claim is gone
    expect(typeof button.onclick).toBe('function');
    await button.onclick();
    expect(deps.clipboardWrite).toHaveBeenCalledTimes(1);
    expect(deps.clipboardWrite).toHaveBeenCalledWith('https://example.com/?join=tok123');
    expect(deps.showToast).toHaveBeenCalledWith('clipboardCopied', 'success');
  });

  it('reports a failed button copy instead of claiming success', async () => {
    const { deps, button, createLink } = inviteHarness();
    const error = new Error('clipboard denied');
    deps.clipboardWrite.mockRejectedValue(error);
    await createLink();
    await button.onclick();
    expect(deps.dbg).toHaveBeenCalledWith(error, 'grp-copy');
    expect(deps.showToast).not.toHaveBeenCalledWith('clipboardCopied', 'success');
  });
});


describe('surrogate-safe stored group names', () => {
  const boundary = 'x'.repeat(63) + '\u{1F600}' + 'tail';
  const exact = 'x'.repeat(62) + '\u{1F600}';

  it('safeMemberList drops a dangling surrogate half at the 64-unit cap', () => {
    const pubB64 = Buffer.alloc(32, 7).toString('base64');
    const [member] = safeMemberList([{ id: pubB64.slice(0, 12), pubB64, name: boundary }]);
    expect(member.name).toBe('x'.repeat(63));
    expect(member.name.isWellFormed()).toBe(true);
    const [fits] = safeMemberList([{ id: pubB64.slice(0, 12), pubB64, name: exact }]);
    expect(fits.name).toBe(exact);
  });

  it('processJoinToken stores the relay-supplied group name without a split pair', async () => {
    vi.useFakeTimers();
    try {
      const deps = {
        hasApi: () => true, groupV5: () => false, authorCaps: () => [],
        postAPIRaw: vi.fn(async () => ({ ok: true, json: async () => ({ name: boundary, members: [] }) })),
        myId: () => 'me', myPubB64: () => 'my-key', myName: () => 'Me',
        dbGet: vi.fn(async () => null), dbPut: vi.fn(async () => {}),
        renderContacts: vi.fn(async () => {}), openConversation: vi.fn(), cleanUrl: vi.fn(),
        showToast: vi.fn(), dbg: vi.fn(), t: key => key,
        pushInterval: vi.fn(), minMs: () => 60000, powerOff: () => false, powerFloorMs: () => 0,
      };
      await createGroupCreate(deps).processJoinToken('joincase');
      expect(deps.dbPut).toHaveBeenCalledTimes(1);
      expect(deps.dbPut.mock.calls[0][1].name).toBe('x'.repeat(63));
      expect(deps.dbPut.mock.calls[0][1].name.isWellFormed()).toBe(true);
      expect(deps.dbg).not.toHaveBeenCalled();
    } finally { vi.clearAllTimers(); vi.useRealTimers(); }
  });
});
