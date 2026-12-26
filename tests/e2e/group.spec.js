// Group creation via server-backed invite link, a second real browser joining that link,
// and a Sender-Key group message flowing from the creator to the joiner — driven entirely
// through the real UI (add-contact/group prompt, invite link extraction, join-flow setup
// screen, contact click, compose, send). Exercises createGroup/createGroupInviteLink/
// processJoinToken/startGroupMemberPoll/encryptGroupMsg/distributeSenderKey end to end.
import { test, expect } from '@playwright/test';
import { createIdentity, editMessage, enableVault, openAddContact, openChat, pendingSignals, readMessages } from './helpers.mjs';
import { createHash } from 'node:crypto';

// Distinct synthetic CF-Connecting-IP per context — see messaging.spec.js for why: without
// it both contexts share the local harness's single 'unknown'-IP rate-limit bucket.
function ctxOpts(ip) {
  return { extraHTTPHeaders: { 'CF-Connecting-IP': ip } };
}


// Creates a server-backed group via the add-contact prompt's "group:<name>" syntax, leaving
// the members prompt empty to route to the invite-link path (createGroupInviteLink), and
// returns the extracted invite URL.
async function createGroupWithInviteLink(page, name) {
  await openAddContact(page, 'group');
  const groupDialog = page.locator('dialog[open] .add-form-group');
  await groupDialog.locator('.modal-input').fill(name);
  await groupDialog.locator('button.btn-g').click();

  const membersDialog = page.locator('dialog[aria-labelledby]');
  await expect(membersDialog).toBeVisible();
  await membersDialog.locator('[value="ok"]').click(); // empty members list -> invite link

  const inviteBox = page.locator('.i-mono-box');
  await expect(inviteBox).toBeVisible();
  const joinUrl = await inviteBox.textContent();
  expect(joinUrl).toMatch(/\?join=/);
  return joinUrl;
}

// processJoinToken opens the group conversation automatically — no click needed afterward.
async function joinGroup(page, name, joinUrl, groupName) {
  await page.goto(joinUrl);
  await createIdentity(page, name, { navigate: false });
  await expect(page.locator('#msg-conv-name')).toContainText(groupName);
}

async function readGroupFromIdb(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('breeze-messenger');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('contacts', 'readonly');
      tx.objectStore('contacts').getAll().onsuccess = (e) => resolve(e.target.result.find(c => c.isGroup));
    };
  }));
}

async function waitForMemberCount(page, n) {
  await expect(async () => {
    const group = await readGroupFromIdb(page);
    expect(group?.members?.length || 0).toBeGreaterThanOrEqual(n);
  }).toPass({ timeout: 20_000, intervals: [1000] });
}

for (const mode of ['reload', 'vault handoff']) test(`group edit retries use the latest revision, not the member mailbox as the chat (${mode})`, async ({ browser }) => {
  test.setTimeout(90_000);
  const handoff = mode === 'vault handoff';
  const contexts = await Promise.all((handoff ? [165, 166] : [203, 204]).map(n => browser.newContext({
    ...ctxOpts('203.0.113.' + n), serviceWorkers: 'block',
  })));
  try {
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Alice');
    const link = await createGroupWithInviteLink(alice, 'Plans');
    await joinGroup(bob, 'Bob', link, 'Plans');
    const group = alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Plans' });
    await group.click();
    await waitForMemberCount(alice, 2);
    await alice.locator('#msg-input').fill('Meet at noon');
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText('Meet at noon', { timeout: 15_000 });
    let remaining = alice;
    if (handoff) {
      const pass = await enableVault(alice, 'Plans');
      // Two other tabs race to take over, both with encrypted history.
      for (let i = 0; i < 2; i++) {
        remaining = await contexts[0].newPage();
        await remaining.goto('/');
        await openChat(remaining, pass, 'Plans');
        await expect(remaining.locator('#msg-messages')).toContainText('Meet at noon');
      }
    }
    const retries = [];
    let recovered = false;
    await contexts[0].route('**/api/sealed/send', route => {
      if (!recovered) return route.fulfill({ json: { ok: true, dedup: true } });
      retries.push(route.request().postDataJSON().envelope);
      return route.continue();
    });
    const pending = async () => (await pendingSignals(remaining)).filter(item => item.edit);
    await editMessage(alice, 'Meet at noon', 'Meet at one');
    await expect.poll(async () => (await pending()).length).toBe(1);
    await editMessage(alice, 'Meet at one', 'Meet at two');
    await expect(alice.locator('#msg-messages')).toContainText('Meet at two');
    const latest = await alice.evaluate(async () => (await window.dbGetAll('messages')).find(m => m.text === 'Meet at two'));
    const queued = async () => (await pending()).find(item => item.edit.editId === latest.editId);
    await expect.poll(queued).toBeTruthy();
    const expected = (await queued()).wire;
    expect((await pending()).map(item => item.wire)).toEqual([expected]);
    if (handoff) await alice.close();
    else { await alice.reload(); await group.click(); }
    recovered = true;
    await expect(bob.locator('#msg-messages')).toContainText('Meet at two', { timeout: 35_000 });
    await expect.poll(pending).toEqual([]);
    expect(retries).toEqual([expected]);
    expect((await readMessages(bob)).filter(m => m.msgId === latest.msgId)).toMatchObject([{ text: 'Meet at two' }]);
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

test('unconfirmed group text retries after reload and key redistribution without duplicating the message', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = await Promise.all([215, 216].map(n => browser.newContext({
    ...ctxOpts('203.0.113.' + n), serviceWorkers: 'block',
  })));
  try {
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Alice');
    const link = await createGroupWithInviteLink(alice, 'Retry group');
    await joinGroup(bob, 'Bob', link, 'Retry group');
    const row = page => page.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Retry group' });
    await row(alice).click();
    await waitForMemberCount(alice, 2);
    const original = 'Please bring the map', newer = 'Meet at noon';
    const send = async text => {
      await alice.locator('#msg-input').fill(text);
      await alice.locator('#b-msg-send').click();
    };
    const records = async page => (await readMessages(page)).filter(m => m.text === original);
    const bubble = alice.locator('#msg-messages .msg.me').filter({ hasText: original });
    // Refuse only key distribution. The relay would accept unreadable group ciphertext.
    await alice.route('**/api/sealed/send', route => {
      const envelope = JSON.parse(route.request().postDataJSON().envelope);
      return JSON.parse(envelope.payload).g ? route.continue() : route.fulfill({ json: { ack: false } });
    });
    await send(original);
    await expect(bubble.locator('.msg-status.failed')).toBeVisible({ timeout: 15_000 });
    const [failed] = await records(alice);
    expect(failed.failed).toBe(true);
    expect(await records(bob)).toEqual([]);
    await alice.unroute('**/api/sealed/send');
    // A reload would clear the sender-key distribution cache and mask a missed key.
    const recovered = 'Back online';
    await send(recovered);
    await expect(bob.locator('#msg-messages')).toContainText(recovered, { timeout: 20_000 });
    expect(await records(bob)).toEqual([]);
    await alice.reload();
    await row(alice).click();
    await send(newer);
    await expect(bob.locator('#msg-messages')).toContainText(newer, { timeout: 20_000 });
    await bubble.locator('[data-action="retry-msg"]').click();
    await expect(bubble.locator('.msg-status:is(.deposited, .delivered, .read)')).toBeVisible();
    const same = expect.objectContaining({ msgId: failed.msgId, ts: failed.ts, contactId: failed.contactId });
    await expect.poll(() => records(bob), { timeout: 20_000 }).toEqual([same]);
    for (const page of [alice, bob]) {
      await page.reload();
      await expect(row(page)).toContainText(newer);
      expect(await records(page)).toEqual([same]);
    }
    expect((await records(alice))[0].failed).toBe(false);
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

for (const queued of [false, true]) test(queued
  ? 'manual group retry clears the pending automatic deposit after reload'
  : 'partial group send survives reload and retries only the missing recipient', async ({ browser }) => {
  test.setTimeout(90_000);
  const addresses = queued ? [227, 228, 229] : [221, 222, 223];
  const contexts = await Promise.all(addresses.map(n => browser.newContext({
    ...ctxOpts('203.0.113.' + n), serviceWorkers: 'block', locale: 'en-US',
  })));
  try {
    const [alice, bob, cara] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Alice');
    const link = await createGroupWithInviteLink(alice, 'Trip');
    await joinGroup(bob, 'Bob', link, 'Trip');
    await joinGroup(cara, 'Cara', link, 'Trip');
    const row = alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Trip' });
    await row.click();
    await waitForMemberCount(alice, 3);
    const target = (await readGroupFromIdb(alice)).members.find(m => m.name === 'Cara');
    const text = 'Meet at the station';
    const records = async page => (await readMessages(page)).filter(m => m.text === text);
    const bubble = alice.locator('#msg-messages .msg.me').filter({ hasText: text });
    let reject = true;
    const retries = [];
    await alice.route('**/api/sealed/send', route => {
      const { to, envelope } = route.request().postDataJSON();
      if (JSON.parse(JSON.parse(envelope).payload).g) {
        if (!reject) retries.push(to);
        else if (to === target.id) return route.fulfill(queued ? { status: 503 } : { json: { ack: false } });
      }
      return route.continue();
    });
    await alice.locator('#msg-input').fill(text);
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 20_000 });
    expect(await records(cara)).toEqual([]);
    const retry = bubble.locator('[data-action="retry-msg"]');
    await expect(retry).toContainText('Members: 1');
    expect(await records(alice)).toMatchObject([{ failed: true, groupPending: [target.id] }]);
    await alice.reload();
    await row.click();
    await expect(retry).toContainText('Members: 1');
    const badge = alice.locator('#outbox-badge');
    if (queued) await expect(badge).toHaveClass(/active/);
    reject = false;
    await retry.click();
    await expect(bubble.locator('.msg-status.deposited')).toBeVisible();
    if (queued) await expect(badge).not.toHaveClass(/active/, { timeout: 10_000 });
    await expect(cara.locator('#msg-messages')).toContainText(text, { timeout: 20_000 });
    expect(retries).toEqual([target.id]);
    const [original] = await records(alice);
    expect(original.failed).toBe(false);
    for (const page of [bob, cara]) expect(await records(page)).toEqual([expect.objectContaining({ msgId: original.msgId })]);
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

test('group relay retries survive two reloads before recovery and do not resend to confirmed members', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = await Promise.all([224, 225, 226].map(n => browser.newContext({
    ...ctxOpts('203.0.113.' + n), serviceWorkers: 'block',
  })));
  try {
    const [alice, bob, cara] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Alice');
    const link = await createGroupWithInviteLink(alice, 'Weekend');
    await joinGroup(bob, 'Bob', link, 'Weekend');
    await joinGroup(cara, 'Cara', link, 'Weekend');
    const row = alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Weekend' });
    await row.click();
    await waitForMemberCount(alice, 3);
    const target = (await readGroupFromIdb(alice)).members.find(m => m.name === 'Cara');
    const text = 'Catch the early train';
    const bubble = alice.locator('#msg-messages .msg.me').filter({ hasText: text });
    const send = async message => {
      await alice.locator('#msg-input').fill(message);
      await alice.locator('#b-msg-send').click();
    };
    let unavailable = true;
    const recovered = [];
    await alice.route('**/api/sealed/send', route => {
      const { to, envelope } = route.request().postDataJSON();
      if (JSON.parse(JSON.parse(envelope).payload).g) {
        if (!unavailable) recovered.push(to);
        else if (to === target.id) return route.fulfill({ status: 503 });
      }
      return route.continue();
    });
    await send(text);
    await expect(bubble.locator('.msg-status.failed')).toBeVisible({ timeout: 15_000 });
    await alice.reload();
    await expect(alice.locator('#outbox-badge')).toHaveClass(/active/);
    await alice.reload();
    unavailable = false;
    await row.click();
    await expect(bubble.locator('.msg-status.deposited')).toBeVisible({ timeout: 15_000 });
    await expect(alice.locator('#outbox-badge')).not.toHaveClass(/active/);
    expect(recovered).toEqual([target.id]);
    for (const page of [bob, cara]) await expect(page.locator('#msg-messages')).toContainText(text, { timeout: 20_000 });
    const next = 'Platform two';
    await send(next);
    for (const page of [bob, cara]) {
      await expect(page.locator('#msg-messages')).toContainText(next, { timeout: 20_000 });
      expect((await readMessages(page)).filter(m => m.text === text)).toHaveLength(1);
    }
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

test('group polls retry one failed deposit, exchange votes and survive reload', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = await Promise.all([211, 212].map(n => browser.newContext({
    ...ctxOpts('203.0.113.' + n), serviceWorkers: 'block',
  })));
  try {
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await createIdentity(alice, 'Poll host');
    const link = await createGroupWithInviteLink(alice, 'Poll group');
    await joinGroup(bob, 'Voter', link, 'Poll group');
    const row = page => page.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Poll group' });
    await row(alice).click();
    await waitForMemberCount(alice, 2);
    await alice.route('**/api/sealed/send', route => route.fulfill({ json: { ack: false } }));
    await alice.locator('#msg-input').fill('/poll Lunch? | Ramen | Curry');
    await alice.locator('#b-msg-send').click();
    await expect(alice.locator('.toast-error')).toBeVisible({ timeout: 15_000 });
    const polls = async page => (await readMessages(page)).filter(m => m.isPoll);
    const [failed] = await polls(alice);
    expect(failed.failed).toBe(true);
    expect(await polls(bob)).toEqual([]);
    await alice.unroute('**/api/sealed/send');
    await alice.reload();
    await row(alice).click();
    // Reload clears the distribution cache. Advance the ratchet before retrying,
    // and ensure ordinary text that looks like an internal poll stays visible.
    const literal = '{"gpoll": false}';
    await alice.locator('#msg-input').fill(literal);
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText(literal, { timeout: 20_000 });
    expect(await polls(bob)).toEqual([]);
    await alice.locator('.poll-card ~ .msg-status.failed').click();
    await expect(alice.locator('.poll-card ~ .msg-status:is(.deposited, .delivered, .read)')).toBeVisible({ timeout: 15_000 });
    await expect(bob.locator('.poll-q')).toContainText('Lunch?', { timeout: 20_000 });
    expect(await polls(bob)).toMatchObject([{ msgId: failed.msgId, contactId: failed.contactId, mine: false }]);
    await bob.locator('.poll-opt').nth(1).click();
    await expect(alice.locator('.poll-opt').nth(1)).toContainText('100%', { timeout: 20_000 });
    await alice.locator('.poll-opt').first().click();
    await expect(bob.locator('.poll-opt').first()).toContainText('50%', { timeout: 20_000 });
    for (const page of [alice, bob]) {
      await page.reload();
      await row(page).click();
      await expect(page.locator('.poll-opt.voted')).toContainText('50%');
      expect(await polls(page)).toMatchObject([{ msgId: failed.msgId }]);
      await expect(page.locator('#msg-messages')).toContainText(literal);
      await expect(page.locator('#msg-messages')).not.toContainText('"gpoll":{');
    }
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

test('group polls are blocked when a member supports signatures but not polls', async ({ browser }) => {
  const contexts = await Promise.all([213, 214].map(n => browser.newContext({
    ...ctxOpts('203.0.113.' + n), serviceWorkers: 'block',
  })));
  try {
    const [alice, bob] = await Promise.all(contexts.map(c => c.newPage()));
    await bob.route('**/src/app/group-polls.js', async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("'group-poll-v1'", "'unrelated-cap'");
      await route.fulfill({ response, body });
    });
    await createIdentity(alice, 'Poll host');
    const link = await createGroupWithInviteLink(alice, 'Mixed poll group');
    await joinGroup(bob, 'Legacy', link, 'Mixed poll group');
    await alice.locator('#msg-contacts .contact:not(.self-card)').filter({ hasText: 'Mixed poll group' }).click();
    await waitForMemberCount(alice, 2);
    await alice.locator('#msg-input').fill('/poll Lunch? | Ramen | Curry');
    await alice.locator('#b-msg-send').click();
    await expect(alice.locator('.toast-error')).toContainText('Legacy');
    expect((await readMessages(alice)).filter(m => m.isPoll)).toEqual([]);
    await alice.locator('#msg-input').fill('Lunch at noon');
    await alice.locator('#b-msg-send').click();
    await expect(bob.locator('#msg-messages')).toContainText('Lunch at noon', { timeout: 20_000 });
    await expect(bob.locator('#msg-messages')).not.toContainText('gpoll');
    await expect(bob.locator('.poll-card')).toHaveCount(0);
  } finally { await Promise.all(contexts.map(c => c.close())); }
});

test('group invite link: creator and joiner exchange a Sender-Key message', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.11'));
  const bobCtx = await browser.newContext(ctxOpts('203.0.113.12'));
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  const joinUrl = await createGroupWithInviteLink(alice, 'E2E Group');
  await joinGroup(bob, 'Bob', joinUrl, 'E2E Group');

  // Alice's own tab only learns of the new joiner via startGroupMemberPoll (5s interval) —
  // open her group conversation so the poll's renderContacts() update is visible, then wait
  // for it to pick Bob up before she sends (otherwise her local `members` list is still just
  // herself and Bob would never receive the message).
  const aliceGroup = alice.locator('#msg-contacts .contact:not(.self-card)');
  await expect(aliceGroup).toBeVisible();
  await aliceGroup.click();
  await waitForMemberCount(alice, 2);

  const text = 'hello group from Alice — ' + Date.now();
  await alice.locator('#msg-input').fill(text);
  await alice.locator('#b-msg-send').click();

  await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });
  const reply = 'signed group reply — ' + Date.now();
  await bob.locator('#msg-input').fill(reply);
  await bob.locator('#b-msg-send').click();
  await expect(alice.locator('#msg-messages')).toContainText(reply, { timeout: 15_000 });
  for (const page of [alice, bob]) {
    const auth = await page.evaluate(() => new Promise((resolve, reject) => {
      const req = indexedDB.open('breeze-messenger'); req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction(['identity', 'messages']);
        let strict = false, verified = false;
        tx.objectStore('identity').getAll().onsuccess = e => { strict = e.target.result.some(r => r?.strict === true); };
        tx.objectStore('messages').getAll().onsuccess = e => { verified = e.target.result.some(r => !r.mine && r.authorVerified === true); };
        tx.oncomplete = () => resolve({ strict, verified });
      };
    }));
    expect(auth).toEqual({ strict: true, verified: true });
  }

  await aliceCtx.close();
  await bobCtx.close();
});

test('group invite link: creator kicks a member via /admin, server-side too', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.13'));
  const bobCtx = await browser.newContext(ctxOpts('203.0.113.14'));
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  const joinUrl = await createGroupWithInviteLink(alice, 'Kick Group');
  await joinGroup(bob, 'Bob', joinUrl, 'Kick Group');

  const aliceGroup = alice.locator('#msg-contacts .contact:not(.self-card)');
  await expect(aliceGroup).toBeVisible();
  await aliceGroup.click();
  await waitForMemberCount(alice, 2);

  // /admin requires isGroupAdmin(activeContact) — true for the creator via `createdBy`,
  // which createGroupInviteLink previously never set (E2E-found, fixed alongside this test).
  await alice.locator('#msg-input').fill('/admin kick Bob');
  await alice.locator('#msg-input').press('Enter');

  // Client-side: Bob is gone from Alice's local member list.
  await expect(async () => {
    const group = await readGroupFromIdb(alice);
    expect(group.members.some(m => m.name === 'Bob')).toBe(false);
  }).toPass({ timeout: 10_000, intervals: [500] });

  // Server-side truth: /admin kick previously used a field (`groupToken`) that groups never
  // set, so the /group/kick call silently never fired — confirm it actually reached the
  // server this time by asking it directly for the group's current roster.
  const group = await readGroupFromIdb(alice);
  const infoResp = await alice.request.post('/api/group/info', { data: { token: group.joinToken } });
  const info = await infoResp.json();
  expect(info.members.some(m => m.name === 'Bob')).toBe(false);

  await aliceCtx.close();
  await bobCtx.close();
});

test('creator promotes then demotes a member via /admin, reflected server-side', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.25'));
  const bobCtx = await browser.newContext(ctxOpts('203.0.113.26'));
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  const joinUrl = await createGroupWithInviteLink(alice, 'Admin Group');
  await joinGroup(bob, 'Bob', joinUrl, 'Admin Group');

  const aliceGroup = alice.locator('#msg-contacts .contact:not(.self-card)', { hasText: 'Admin Group' });
  await expect(aliceGroup).toBeVisible();
  await aliceGroup.click();
  await waitForMemberCount(alice, 2);

  const token = (await readGroupFromIdb(alice)).joinToken;
  const bobId = (await readGroupFromIdb(alice)).members.find(m => m.name === 'Bob').id;
  const adminsOnServer = async () => (await (await alice.request.post('/api/group/info', { data: { token } })).json()).admins;

  // handleGroupAdmin stores the target's *id* in group.admins; /group/info echoes it back.
  expect(await adminsOnServer()).not.toContain(bobId); // baseline: nobody promoted yet

  await alice.locator('#msg-input').fill('/admin promote Bob');
  await alice.locator('#msg-input').press('Enter');
  await expect(async () => expect(await adminsOnServer()).toContain(bobId)).toPass({ timeout: 10_000, intervals: [500] });

  // Demote (added this session alongside the existing promote) must reach the server and
  // remove Bob from the admins array — distinct from kick (he stays a member, loses admin).
  await alice.locator('#msg-input').fill('/admin demote Bob');
  await alice.locator('#msg-input').press('Enter');
  await expect(async () => expect(await adminsOnServer()).not.toContain(bobId)).toPass({ timeout: 10_000, intervals: [500] });

  // Bob is still a member the whole time — demote only revokes the admin role.
  const info = await (await alice.request.post('/api/group/info', { data: { token } })).json();
  expect(info.members.some(m => m.name === 'Bob')).toBe(true);

  await aliceCtx.close();
  await bobCtx.close();
});

test('deleting a server-backed group as its creator removes it server-side too', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.15'));
  const alice = await aliceCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  await createGroupWithInviteLink(alice, 'Delete Group');
  const group = await readGroupFromIdb(alice);

  const aliceGroup = alice.locator('#msg-contacts .contact:not(.self-card)');
  await expect(aliceGroup).toBeVisible();
  await aliceGroup.click({ button: 'right' });
  await alice.locator('.ctx-menu .ctx-item', { hasText: 'Delete' }).click();
  await alice.locator('dialog[aria-labelledby] [value="ok"]').click();

  // Client-side: the group is gone from the local contact list.
  await expect(alice.locator('#msg-contacts .contact:not(.self-card)')).toHaveCount(0);

  // Server-side truth: createGroupInviteLink's delete-context-menu wiring previously never
  // called /api/group/delete at all, leaving every member's id/pub/name in the Worker's KV
  // for the full 30-day TTL to anyone still holding the invite token (E2E-found).
  const infoResp = await alice.request.post('/api/group/info', { data: { token: group.joinToken } });
  expect(infoResp.status()).toBe(404);

  await aliceCtx.close();
});

test('a non-creator leaving a group removes only them server-side (group survives)', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.20'));
  const bobCtx = await browser.newContext(ctxOpts('203.0.113.24'));
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  const joinUrl = await createGroupWithInviteLink(alice, 'Leave Group');
  await joinGroup(bob, 'Bob', joinUrl, 'Leave Group');
  const token = (await readGroupFromIdb(alice)).joinToken;

  // Precondition: the server sees both members.
  const before = await (await alice.request.post('/api/group/info', { data: { token } })).json();
  expect(before.members.map(m => m.name).sort()).toEqual(['Alice', 'Bob']);

  // Bob is NOT the creator (his local record has no matching createdBy), so deleting the
  // group from his contact list routes to /api/group/leave, not /api/group/delete.
  // processJoinToken also adds Alice as an individual contact, so target the group by name.
  const bobGroup = bob.locator('#msg-contacts .contact:not(.self-card)', { hasText: 'Leave Group' });
  await expect(bobGroup).toBeVisible();
  await bobGroup.click({ button: 'right' });
  await bob.locator('.ctx-menu .ctx-item', { hasText: 'Delete' }).click();
  await bob.locator('dialog[aria-labelledby] [value="ok"]').click();
  await expect(bob.locator('#msg-contacts .contact:not(.self-card)', { hasText: 'Leave Group' })).toHaveCount(0);

  // Server-side truth: the group still EXISTS (Alice the creator didn't delete it) but Bob is
  // gone from its roster — the leave path, distinct from the creator-delete 404 above.
  const after = await (await alice.request.post('/api/group/info', { data: { token } })).json();
  expect(after.members.map(m => m.name)).toEqual(['Alice']);
  expect(after.members.some(m => m.name === 'Bob')).toBe(false);

  await aliceCtx.close();
  await bobCtx.close();
});

// Patches the served index.html so this context's client behaves as if GROUP_RATCHET_V5
// were true, without touching the committed file — simulates a real client-version skew
// (an upgraded client talking to a not-yet-upgraded one) rather than two copies of the
// same build. CONFIG is a plain top-level const, not exposed on window/runtime-toggleable,
// so a serve-time text patch is the only way to flip it for one browser context only.
// script-src is hash-pinned (no 'unsafe-inline'), and the E2E server computed that hash for the
// body IT served. Patching CONFIG here changes those bytes, so the pinned hash no longer matches
// and the browser refuses the whole bundle. Re-pin for the patched body — same security property
// (hash-pinned, no 'unsafe-inline'), digest just tracks what we actually serve.
function repinnedCspHeaders(resp, body) {
  const csp = resp.headers()['content-security-policy'];
  if (!csp) return resp.headers();
  const hashes = [...body.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => `'sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
  if (!hashes.length) return resp.headers();
  return { ...resp.headers(), 'content-security-policy': csp.replace(/script-src [^;]+/, `script-src 'self' ${hashes.join(' ')}`) };
}

// GROUP_RATCHET_V5 now ships ON, so the client worth simulating is a LEGACY one that does not
// advertise the group-v5 capability — that is the peer the AND-rule negotiation has to protect.
async function withGroupV5Disabled(context) {
  await context.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.continue();
    const resp = await route.fetch();
    const body = (await resp.text()).replace('GROUP_RATCHET_V5: true,', 'GROUP_RATCHET_V5: false,');
    if (!body.includes('GROUP_RATCHET_V5: false,')) throw new Error('withGroupV5Disabled: marker not found — CONFIG moved or the default changed; update this test');
    await route.fulfill({ response: resp, body, headers: repinnedCspHeaders(resp, body) });
  });
}

async function readGroupSenderKey(page, groupId) {
  return page.evaluate((gid) => new Promise((resolve, reject) => {
    const req = indexedDB.open('breeze-messenger');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      req.result.transaction('identity', 'readonly').objectStore('identity').get('gsk:' + gid).onsuccess = (e) => resolve(e.target.result);
    };
  }), groupId);
}

test('group-v5 negotiation: one legacy member keeps the whole group on the v3 fallback', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.16'));
  const bobCtx = await browser.newContext(ctxOpts('203.0.113.17'));
  // Alice runs the shipped default (group-v5 ON); Bob is patched to a LEGACY client that never
  // advertises the capability. The N-party AND rule must hold the whole group on v3 for his sake.
  await withGroupV5Disabled(bobCtx);
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  const joinUrl = await createGroupWithInviteLink(alice, 'Mixed Group');
  await joinGroup(bob, 'Bob', joinUrl, 'Mixed Group');

  const aliceGroup = alice.locator('#msg-contacts .contact:not(.self-card)');
  await expect(aliceGroup).toBeVisible();
  await aliceGroup.click();
  await waitForMemberCount(alice, 2);

  const text = 'hello mixed group — ' + Date.now();
  await alice.locator('#msg-input').fill(text);
  await alice.locator('#b-msg-send').click();

  // Strongest black-box proof: a real v5 emission would leave Bob unable to decrypt at all
  // (indistinguishable from a dropped message) — so the plaintext actually arriving proves
  // the v3 wire format was used despite Alice's local flag being on.
  await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });

  const group = await readGroupFromIdb(alice);
  expect(group.groupV5).toBe(false);
  const sk = await readGroupSenderKey(alice, group.id);
  expect(sk.v).toBeUndefined();
  expect(Array.isArray(sk.raw)).toBe(true);

  await aliceCtx.close();
  await bobCtx.close();
});

test('group-v5 negotiation: both members supporting it upgrades the group to the v5 ratchet', async ({ browser }) => {
  const aliceCtx = await browser.newContext(ctxOpts('203.0.113.18'));
  const bobCtx = await browser.newContext(ctxOpts('203.0.113.19'));
  // Both contexts run the shipped default (GROUP_RATCHET_V5: true) — no patching needed.
  const alice = await aliceCtx.newPage();
  const bob = await bobCtx.newPage();

  await alice.goto('/');
  await createIdentity(alice, 'Alice');
  const joinUrl = await createGroupWithInviteLink(alice, 'V5 Group');
  await joinGroup(bob, 'Bob', joinUrl, 'V5 Group');

  const aliceGroup = alice.locator('#msg-contacts .contact:not(.self-card)');
  await expect(aliceGroup).toBeVisible();
  await aliceGroup.click();
  await waitForMemberCount(alice, 2);

  const text = 'hello v5 group — ' + Date.now();
  await alice.locator('#msg-input').fill(text);
  await alice.locator('#b-msg-send').click();
  await expect(bob.locator('#msg-messages')).toContainText(text, { timeout: 15_000 });

  const group = await readGroupFromIdb(alice);
  expect(group.groupV5).toBe(true);
  const sk = await readGroupSenderKey(alice, group.id);
  expect(sk.v).toBe(5);
  expect(Array.isArray(sk.chainKey)).toBe(true);

  await aliceCtx.close();
  await bobCtx.close();
});
