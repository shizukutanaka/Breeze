import { describe, it, expect, vi } from 'vitest';
import { createGroupCreate } from '../src/app/group-create.js';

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
