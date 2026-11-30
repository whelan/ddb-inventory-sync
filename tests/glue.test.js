/**
 * Scenario tests: scripts/main.js inside a Foundry stand-in, talking over
 * HTTP to tools/mock-proxy.js. Each test plays one table situation and reads
 * the fake D&D Beyond afterwards.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFoundry } from './foundry-fake.js';
import { createMockProxy } from '../tools/mock-proxy.js';

const MODULE_ID = 'ddb-inventory-sync';
const F = installFoundry();
const mock = createMockProxy({ characters: [{ id: 111, name: 'Ireena' }, { id: 222, name: 'Ismark' }] });
let api;

const settle = async () => {
  await new Promise((r) => setTimeout(r, 360)); // batch window
  await api.idle();
};
const ddb = (id = 111) => mock.state.characters.get(id);
const party = () => mock.state.party.get(999) ?? { inventory: [], currencies: {} };
const writes = () => mock.state.calls.filter((c) => c.op !== 'read' && c.op !== 'partyRead');
const potion = (quantity = 1, extra = {}) => ({ name: 'Potion of Healing', type: 'consumable', system: { quantity }, ...extra });

before(async () => {
  await new Promise((r) => mock.server.listen(0, r));
  const url = `http://127.0.0.1:${mock.server.address().port}`;
  const main = await import('../scripts/main.js');
  F.Hooks.call('init');
  F.set('ddb-sync', 'characterMapping', { 111: 'pc1', 222: 'pc2' });
  F.set('ddb-sync', 'proxyUrl', url);
  F.set('ddb-sync', 'cobaltCookie', 'COBALT');
  F.set('ddb-sync', 'campaignId', '999');
  F.set(MODULE_ID, 'enabled', true);
  F.set(MODULE_ID, 'dryRun', false);
  F.set(MODULE_ID, 'partyActorId', 'party');
  F.addActor({ id: 'pc1', name: 'Ireena', currency: { gp: 10 } });
  F.addActor({ id: 'pc2', name: 'Ismark', currency: { gp: 10 } });
  F.addActor({ id: 'party', name: 'Party Stash' });
  F.addActor({ id: 'merchant', name: 'Bildrath', currency: { gp: 500 } });
  F.Hooks.call('ready');
  await main.ready;
  api = game.modules.get(MODULE_ID).api;
});

after(() => mock.server.close());

beforeEach(async () => {
  await api.idle();
  mock.reset();
  mock.addCharacter(111, 'Ireena');
  mock.addCharacter(222, 'Ismark');
  F.set(MODULE_ID, 'dryRun', false);
  F.set(MODULE_ID, 'currencyMode', 'delta');
  api.resume();
  for (const id of ['pc1', 'pc2', 'party']) {
    const a = game.actors.get(id);
    for (const item of [...a.items]) await item.delete({ [MODULE_ID]: { skip: true } });
    await a.update({ system: { currency: { cp: 0, sp: 0, ep: 0, gp: 10, pp: 0 } } }, { [MODULE_ID]: { skip: true } });
  }
  ddb(111).currencies.gp = 10;
  ddb(222).currencies.gp = 10;
  F.notes.length = 0;
  F.chat.length = 0;
});

test('readCharacter: read-only view of a mapped character (rows, custom items, coins), no writes, no cookie', async () => {
  const before = writes().length;
  const r = await api.readCharacter(111);
  assert.equal(r.characterId, 111);
  assert.ok(Array.isArray(r.inventory) && Array.isArray(r.customItems));
  for (const row of r.inventory) assert.ok('equipped' in row && 'isAttuned' in row);
  assert.ok(r.currencies);
  assert.equal(writes().length, before);
  assert.ok(!JSON.stringify(r).includes('COBALT'));
  await assert.rejects(api.readCharacter(424242), /not a mapped character/);
});

test('findDefinitions: catalog lookup by name (with how D&D Beyond stacks it), no writes', async () => {
  const before = writes().length;
  const r = await api.findDefinitions(111, ['potion of healing', 'No Such Thing']);
  assert.ok(r['potion of healing'].length >= 1);
  const d = r['potion of healing'][0];
  for (const k of ['id', 'entityTypeId', 'name', 'isLegacy', 'stackable', 'bundleSize']) assert.ok(k in d, k);
  assert.deepEqual(r['No Such Thing'], []);
  const hb = await api.findDefinitions(111, [''], { homebrew: true, limit: 100 });
  assert.deepEqual(hb[''].map((d) => d.name), ['Bonegrinder Bell'], 'only the campaign homebrew');
  assert.equal(writes().length, before);
  await assert.rejects(api.findDefinitions(424242, ['Dagger']), /not a mapped character/);
});

test('matchNames: the definition the sync itself would pick for each name, to pin items under another name, no writes', async () => {
  const before = writes().length;
  const r = await api.matchNames(111, ['Potion of Healing', 'Rations', 'No Such Thing']);
  assert.deepEqual(r['Potion of Healing'], { id: 2, entityTypeId: 1439493548, name: 'Potion of Healing' }, 'current printing over legacy');
  assert.equal(r['Rations'].name, 'Rations (1 day)', 'the same name variants as the sync');
  assert.equal(r['No Such Thing'], null);
  assert.equal(writes().length, before);
  await assert.rejects(api.matchNames(424242, ['Dagger']), /not a mapped character/);
});

test('a pinned definition wins over the item name: a Danish shop name still adds the right item', async () => {
  const pin = (await api.matchNames(111, ['Longsword']))['Longsword'];
  const pc = game.actors.get('pc1');
  await pc.createItem({ name: 'Langsvaerd (maerket "Aldwin")', type: 'weapon', system: { quantity: 1 }, flags: { [MODULE_ID]: { definition: { id: pin.id, entityTypeId: pin.entityTypeId } } } });
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => [r.definitionId, r.quantity]), [[5, 1]], 'Longsword by its pinned definition');
});

test('party actor setting given as a UUID (Actor.<id>) still makes that actor the party', async () => {
  F.set(MODULE_ID, 'partyActorId', 'Actor.party');
  try {
    assert.equal(api.targetFor(game.actors.get('party'))?.kind, 'party');
  } finally {
    F.set(MODULE_ID, 'partyActorId', 'party');
  }
});

test('readParty: the party inventory and purse on D&D Beyond, read-only', async () => {
  const stash = game.actors.get('party');
  await stash.createItem(potion(2));
  await stash.update({ system: { currency: { gp: (Number(stash.system.currency?.gp) || 0) + 7 } } });
  await settle();
  const before = writes().length;
  const r = await api.readParty();
  assert.equal(r.campaignId, 999);
  assert.equal(r.currencies.gp, 7);
  assert.equal(r.currencies.gp, party().currencies.gp);
  assert.deepEqual(r.inventory.map((x) => [x.name, x.quantity]), [['Potion of Healing', 2]]);
  assert.equal(writes().length, before);
});

test('removeTestCustomItems: deletes only the test custom items, leaves real ones', async () => {
  for (const name of ['DDB Sync Test Trinket', 'Grandma\'s Locket']) {
    await fetch(`${game.settings.get('ddb-sync', 'proxyUrl')}/proxy/inventory`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cobalt: 'COBALT', characterId: 111, op: 'customItem', payload: { name, quantity: 1 } }) });
  }
  const r = await api.readCharacter(111);
  assert.ok(r.customItems.some((c) => c.name === 'DDB Sync Test Trinket'));
  const out = await api.removeTestCustomItems(111);
  assert.deepEqual(out.removed.map((x) => x.name), ['DDB Sync Test Trinket']);
  assert.deepEqual(out.left, []);
  const after = ddb(111);
  assert.ok(after.customItems.some((c) => c.name === 'Grandma\'s Locket'), 'a real custom item is untouched');
  assert.ok(!after.inventory.some((x) => x.name === 'DDB Sync Test Trinket'));
  await assert.rejects(api.removeTestCustomItems(424242), /not a mapped character/);
});

test('removeTestRows: removes the named test rows only', async () => {
  const before = ddb(111).inventory.length;
  ddb(111).inventory.push({ id: 91001, definitionId: 0, name: 'Torch', quantity: 2, entityTypeId: 1439493548, containerEntityId: 111 });
  ddb(111).inventory.push({ id: 91002, definitionId: 0, name: 'Rope, Hempen (50 feet)', quantity: 1, entityTypeId: 1439493548, containerEntityId: 111 });
  const out = await api.removeTestRows(111, [91001, 91002, 91003]);
  assert.deepEqual(out.removed.map((r) => r.id), [91001]);
  assert.deepEqual(out.refused.map((r) => r.id), [91002, 91003]);
  assert.ok(ddb(111).inventory.some((r) => r.id === 91002), 'a real item stays');
  ddb(111).inventory = ddb(111).inventory.filter((r) => r.id !== 91002);
  assert.equal(ddb(111).inventory.length, before);
});

test('merchant purchase: potion arrives, gold leaves, then the stack grows and is sold', async () => {
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(1));
  await pc.update({ system: { currency: { gp: 5 } } }); // paid 5 gp
  await settle();
  assert.equal(ddb().inventory.length, 1);
  assert.equal(ddb().inventory[0].name, 'Potion of Healing');
  assert.equal(ddb().inventory[0].definitionId, 2, 'the current printing, not the legacy one');
  assert.equal(ddb().currencies.gp, 5);
  assert.equal(item.getFlag(MODULE_ID, 'ddbId'), ddb().inventory[0].id);

  await item.update({ system: { quantity: 3 } });
  await settle();
  assert.equal(ddb().inventory[0].quantity, 3);

  await item.delete();
  await settle();
  assert.equal(ddb().inventory.length, 0);
});

test('stack changed before its add went out: one add with the final stack', async () => {
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(1));
  await item.update({ system: { quantity: 4 } });
  await settle();
  assert.equal(ddb().inventory.length, 1);
  assert.equal(ddb().inventory[0].quantity, 4);
  assert.equal(writes().filter((c) => c.op === 'add').length, 1);
});

test('created and removed at once: nothing reaches D&D Beyond, an existing stack is untouched', async () => {
  ddb().inventory.push({ id: 1, definitionId: 2, name: 'Potion of Healing', quantity: 2, entityTypeId: 1439493548 });
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(1));
  await item.delete();
  await settle();
  assert.equal(writes().length, 0);
  assert.equal(ddb().inventory[0].quantity, 2);
});

test('a player used a potion on the D&D Beyond sheet: Foundry buying one more keeps that', async () => {
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(2));
  await settle();
  const rowId = ddb().inventory[0].id;
  await fetch(`http://127.0.0.1:${mock.server.address().port}/mock/edit`, { method: 'POST', body: JSON.stringify({ characterId: 111, rowId, quantity: 1 }) });
  await item.update({ system: { quantity: 3 } }); // Foundry: 2 -> 3
  await settle();
  assert.equal(ddb().inventory[0].quantity, 2, '1 on D&D Beyond + 1 bought');
});

test('no electrum at the table: change Item Piles gives in ep lands on D&D Beyond as silver', async () => {
  F.set(MODULE_ID, 'useElectrum', false);
  try {
    const pc = game.actors.get('pc1');
    await pc.update({ system: { currency: { gp: 9, ep: 1 } } }); // paid 5 sp with a gold piece, got 1 ep back
    await settle();
    assert.deepEqual([ddb().currencies.gp, ddb().currencies.sp, ddb().currencies.ep], [9, 5, 0]);
  } finally {
    F.set(MODULE_ID, 'useElectrum', true);
  }
});

test('Dev configure accepts useElectrum', async () => {
  const r = await game.modules.get(MODULE_ID).dev({ action: 'configure', module: { useElectrum: false } });
  assert.equal(r.settings.useElectrum, false);
  await game.modules.get(MODULE_ID).dev({ action: 'configure', module: { useElectrum: true } });
});

test('coins: delta keeps gold spent on D&D Beyond; absolute mode overwrites', async () => {
  const pc = game.actors.get('pc1');
  ddb().currencies.gp = 4; // spent 6 on the D&D Beyond sheet
  await pc.update({ system: { currency: { gp: 7 } } }); // Foundry 10 -> 7
  await settle();
  assert.equal(ddb().currencies.gp, 1);

  F.set(MODULE_ID, 'currencyMode', 'absolute');
  await pc.update({ system: { currency: { gp: 6 } } });
  await settle();
  assert.equal(ddb().currencies.gp, 6);
});

test('coins: paying copper that only Foundry holds breaks a gold piece on D&D Beyond (delta mode)', async () => {
  const pc = game.actors.get('pc1');
  await pc.update({ system: { currency: { cp: 25 } } }, { [MODULE_ID]: { skip: true } }); // Foundry has copper, D&D Beyond has none
  ddb().currencies = { cp: 0, sp: 0, ep: 0, gp: 10, pp: 0 };
  await pc.update({ system: { currency: { cp: 23 } } }); // bought a torch for 2 cp
  await settle();
  assert.deepEqual({ ...ddb().currencies }, { cp: 8, sp: 9, ep: 0, gp: 9, pp: 0 });
});

test('several quick coin changes fold into one write per lane', async () => {
  const pc = game.actors.get('pc1');
  const gate = mock.state.config;
  gate.latencyMs = 150;
  await pc.createItem(potion(1)); // occupies the lane
  await new Promise((r) => setTimeout(r, 330));
  for (const gp of [9, 8, 7]) await pc.update({ system: { currency: { gp } } });
  gate.latencyMs = 0;
  await settle();
  assert.equal(ddb().currencies.gp, 7);
  assert.ok(writes().filter((c) => c.op === 'currency').length <= 2);
});

test('DDB Importer rebuild: a burst of deletes and creates of imported items is not sent', async () => {
  const pc = game.actors.get('pc1');
  const imported = [];
  for (let i = 0; i < 12; i++) imported.push(await pc.createItem(potion(1, { flags: { ddbimporter: { id: 500 + i } } }), { [MODULE_ID]: { skip: true } }));
  for (const item of imported) await item.delete();
  // The import recreates the character's own D&D Beyond rows.
  for (let i = 0; i < 12; i++) ddb().inventory.push({ id: 600 + i, definitionId: 2, definitionTypeId: 1439493548, name: 'Potion of Healing', quantity: 1, entityTypeId: 1439493548 });
  for (let i = 0; i < 12; i++) await pc.createItem(potion(1, { flags: { ddbimporter: { id: 600 + i } } }));
  await settle();
  assert.equal(writes().length, 0);
  assert.ok(api.log.some((e) => /looks like a character import/.test(e.message)));
});

test('an import updating many fields is not sent back, and the next real change has the right delta', async () => {
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(2));
  await settle();
  await item.update({ system: { quantity: 5, description: { value: 'from D&D Beyond' } } }); // import
  await pc.update({ system: { currency: { gp: 50 }, attributes: { hp: { value: 3 } } } }); // import
  await settle();
  assert.equal(ddb().inventory[0].quantity, 2);
  assert.equal(ddb().currencies.gp, 10);
  await item.update({ system: { quantity: 6 } }); // a real +1
  await settle();
  assert.equal(ddb().inventory[0].quantity, 3);
});

test('a loot pile take of many plain items is still sent (not mistaken for an import)', async () => {
  const pc = game.actors.get('pc1');
  const names = ['Torch', 'Dagger', 'Rations (1 day)', 'Rope, Hempen (50 feet)', "Healer's Kit", 'Longsword', 'Chain Mail', 'Bonegrinder Bell', 'Odd Coin', 'Bone Flute'];
  for (const name of names) await pc.createItem({ name, type: 'loot', system: { quantity: 1 } });
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => r.name).sort(), [...names].sort(), 'every item, each once');
});

test('trade between two synced PCs: the copy gets its own row, the source row goes', async () => {
  const a = game.actors.get('pc1');
  const b = game.actors.get('pc2');
  const given = await a.createItem({ name: 'Dagger', type: 'weapon', system: { quantity: 1 } });
  await settle();
  const copy = await b.createItem(given.toObject()); // carries A's row id flag
  await given.delete();
  await settle();
  assert.equal(ddb(111).inventory.length, 0);
  assert.equal(ddb(222).inventory.length, 1);
  assert.notEqual(copy.getFlag(MODULE_ID, 'ddbId'), given.getFlag(MODULE_ID, 'ddbId'));
});

test('party loot: real item and custom item to the party inventory; party coins follow the delta', async () => {
  const stash = game.actors.get('party');
  await stash.createItem({ name: 'Rope, Hempen (50 feet)', type: 'loot', system: { quantity: 1 } });
  await stash.createItem({ name: 'Strahd’s Letter', type: 'loot', system: { quantity: 1 } });
  const prev = Number(stash.system.currency?.gp) || 0;
  await stash.update({ system: { currency: { gp: prev + 30 } } });
  await settle();
  assert.deepEqual(party().inventory.map((r) => [r.name, r.custom]), [['Rope, Hempen (50 feet)', false], ['Strahd’s Letter', true]]);
  assert.equal(party().currencies.gp, 30, '+30 on top of what D&D Beyond had (0)');
  assert.equal(ddb(111).inventory.length, 0, 'not on the carrier character');
});

test('ignored: merchant, unlinked token copy, spells, skip option, another GM client, pause', async () => {
  await game.actors.get('merchant').createItem(potion(1));
  const token = new F.Actor({ id: 'pc1', name: 'Ireena (token)', isToken: true, actorLink: false }); // synthetic, same id
  await token.createItem(potion(1));
  const pc = game.actors.get('pc1');
  await pc.createItem({ name: 'Fireball', type: 'spell', system: {} });
  await pc.createItem(potion(1), { [MODULE_ID]: { skip: true } });
  game.users.activeGM.isSelf = false;
  await pc.update({ system: { currency: { gp: 1 } } });
  game.users.activeGM.isSelf = true;
  api.pause();
  await pc.createItem(potion(1));
  api.resume();
  await settle();
  assert.deepEqual(writes(), []);
});

test('dry run reads but never writes', async () => {
  F.set(MODULE_ID, 'dryRun', true);
  const pc = game.actors.get('pc1');
  await pc.createItem(potion(1));
  await pc.update({ system: { currency: { gp: 2 } } });
  await settle();
  assert.deepEqual(writes(), []);
  assert.ok(api.log.some((e) => /\[dry-run\] add/.test(e.message)));
});

test('D&D Beyond busy (503): retried and delivered', async () => {
  mock.state.failures.push({ status: 503, count: 1, op: 'add' });
  await game.actors.get('pc1').createItem(potion(1));
  await new Promise((r) => setTimeout(r, 1500)); // one backoff
  await settle();
  assert.equal(ddb().inventory.length, 1);
  assert.equal(api.failed.length, 0);
});

test('rejected write: reported, kept, delivered by retryFailed', async () => {
  mock.state.failures.push({ status: 400, count: 1, op: 'add' });
  await game.actors.get('pc1').createItem(potion(1));
  await settle();
  assert.equal(ddb().inventory.length, 0);
  assert.equal(api.failed.length, 1);
  assert.ok(F.notes.some(([level, m]) => level === 'error' && /failed/.test(m)));
  api.retryFailed();
  await settle();
  assert.equal(ddb().inventory.length, 1);
});

test('items list unavailable: the add fails instead of becoming a custom item, and retries cleanly', async () => {
  api.reloadItems();
  const url = game.settings.get('ddb-sync', 'proxyUrl');
  game.settings.set('ddb-sync', 'proxyUrl', 'http://127.0.0.1:1'); // proxy down
  await game.actors.get('pc1').createItem(potion(1));
  await new Promise((r) => setTimeout(r, 400));
  await api.idle();
  await game.settings.set('ddb-sync', 'proxyUrl', url);
  assert.equal(api.failed.length, 1);
  api.retryFailed();
  await settle();
  assert.equal(ddb().inventory[0].custom, false);
});

test('equip and attune follow on characters', async () => {
  const pc = game.actors.get('pc1');
  const sword = await pc.createItem({ name: 'Longsword', type: 'weapon', system: { quantity: 1 } });
  await settle();
  await sword.update({ system: { equipped: true } });
  await sword.update({ system: { attuned: true } });
  await settle();
  assert.equal(ddb().inventory[0].equipped, true);
  assert.equal(ddb().inventory[0].isAttuned, true);
});

test('link pairs existing items with their rows', async () => {
  ddb().inventory.push({ id: 1, definitionId: 2, name: 'Potion of Healing', quantity: 2, entityTypeId: 1439493548 });
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(2), { [MODULE_ID]: { skip: true } });
  const result = await api.link(pc);
  assert.deepEqual(result.links, [{ uuid: item.uuid, ddbId: 1 }]);
  assert.equal(item.getFlag(MODULE_ID, 'ddbId'), 1);
});

test('link: a non-stackable stack claims one row per copy; a bundle counted in bags gets its factor', async () => {
  for (const id of [1, 2, 3]) ddb().inventory.push({ id, definitionId: 4, definitionTypeId: 1782728300, name: 'Dagger', quantity: 1, entityTypeId: 1782728300 });
  // Same catalog id, other type: Rope (id 3, gear) must not be mistaken for anything else with id 3.
  ddb().inventory.push({ id: 5, definitionId: 3, definitionTypeId: 2103445194, name: 'Rope, Hempen (50 feet)', quantity: 2, entityTypeId: 2103445194 });
  ddb().inventory.push({ id: 4, definitionId: 406, definitionTypeId: 2103445194, name: 'Ball Bearings', quantity: 1000, entityTypeId: 2103445194 });
  const pc = game.actors.get('pc1');
  const daggers = await pc.createItem({ name: 'Dagger', type: 'weapon', system: { quantity: 2, price: { value: 2, denomination: 'gp' } } }, { [MODULE_ID]: { skip: true } });
  const bag = await pc.createItem({ name: 'Ball Bearings', type: 'consumable', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } }, { [MODULE_ID]: { skip: true } });
  const rope = await pc.createItem({ name: 'Rope, Hempen (50 feet)', type: 'loot', system: { quantity: 2 }, flags: { [MODULE_ID]: { stack: { rows: [5], definition: { id: 3, entityTypeId: 1 } } } } }, { [MODULE_ID]: { skip: true } });
  await api.link(pc);
  assert.equal(daggers.getFlag(MODULE_ID, 'stack').rows.length, 2, 'two of the three dagger rows');
  assert.equal(rope.getFlag(MODULE_ID, 'stack') ?? null, null, 'a wrong old stack flag is cleared');
  assert.deepEqual(bag.getFlag(MODULE_ID, 'stack'), { factor: 1000 });
  await daggers.update({ system: { quantity: 1 } });
  await bag.update({ system: { quantity: 2 } });
  await settle();
  assert.equal(ddb().inventory.filter((r) => r.name === 'Dagger').length, 2, 'one of ours left, the unclaimed one stays');
  assert.equal(ddb().inventory.find((r) => r.name === 'Ball Bearings').quantity, 2000);
});

test('buying 3 daggers makes 3 rows on D&D Beyond; deleting the stack removes all 3', async () => {
  const pc = game.actors.get('pc1');
  const d = await pc.createItem({ name: 'Dagger', type: 'weapon', system: { quantity: 3, price: { value: 2, denomination: 'gp' } } });
  await settle();
  assert.equal(ddb().inventory.filter((r) => r.name === 'Dagger').length, 3);
  assert.deepEqual(api.failed, []);
  await d.delete();
  await settle();
  assert.equal(ddb().inventory.filter((r) => r.name === 'Dagger').length, 0);
});

test('an unidentified magic item is a custom item on D&D Beyond until identified, then the real item', async () => {
  const pc = game.actors.get('pc1');
  const cane = await pc.createItem({
    name: 'Raven Skull Cane', type: 'weapon', // dnd5e keeps the real name; the sheet shows the unidentified one
    system: { quantity: 1, identified: false, unidentified: { name: 'Unidentified Rapier', description: 'Rapier' } },
    flags: { ddbimporter: { definitionId: 4, definitionEntityTypeId: 1782728300 } } // the real item underneath (Dagger in the mock)
  });
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => [r.name, r.custom]), [['Unidentified Rapier', true]], 'the secret stays secret');
  await cane.update({ system: { identified: true } }); // what dnd5e's Identify does
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => [r.name, r.custom]), [['Dagger', false]]);
  assert.deepEqual(ddb().customItems, [], 'the custom item is deleted, not just its row');
  assert.deepEqual(api.failed, []);
});

test('diagnose reports no failures against the mock', async () => {
  const report = await api.diagnose();
  const fails = report.filter((r) => r.status === 'fail');
  assert.deepEqual(fails, []);
  assert.ok(report.some((r) => /party inventory read/i.test(r.name) && r.status === 'ok'), JSON.stringify(report));
  assert.match(F.chat.at(-1).content, /diagnostics/);
});

test('self-test passes against a well-behaved D&D Beyond and leaves nothing behind', async () => {
  const report = await api.selfTest(game.actors.get('pc1'));
  assert.deepEqual(report.filter((r) => r.status === 'fail'), []);
  assert.equal(ddb().inventory.length, 0);
  assert.equal(ddb().currencies.gp, 10);
  assert.equal(party().inventory.length, 0);
});

test('self-test catches a currency call that adds instead of setting', async () => {
  mock.state.config.currencyIsDelta = true;
  const report = await api.selfTest(game.actors.get('pc1'), { chat: false });
  const coins = report.find((r) => r.name.startsWith('Coins'));
  assert.equal(coins.status, 'fail');
  assert.match(coins.detail, /ADDS instead of setting/);
  assert.match(coins.detail, /Purse restored/);
  assert.equal(ddb().currencies.gp, 10, 'the opposite call put the gold back');
  assert.equal(ddb().currencies.cp, 0);
});

test('D&D Beyond answers an add without row ids: the row is found by reading', async () => {
  mock.state.config.dropRowIds = true;
  const pc = game.actors.get('pc1');
  const item = await pc.createItem(potion(1));
  await settle();
  assert.equal(item.getFlag(MODULE_ID, 'ddbId'), ddb().inventory[0].id);
  await item.update({ system: { quantity: 2 } });
  await settle();
  assert.equal(ddb().inventory[0].quantity, 2);
  const report = await api.selfTest(pc, { chat: false });
  assert.deepEqual(report.filter((r) => r.status === 'fail').map((r) => r.name), ['Party inventory: add and remove'], 'only the party step cannot read its row back');
});

test('the mock status page and state endpoint answer', async () => {
  const base = `http://127.0.0.1:${mock.server.address().port}`;
  assert.match(await (await fetch(`${base}/`)).text(), /Mock D&amp;D Beyond/);
  assert.ok(Array.isArray((await (await fetch(`${base}/mock/state`)).json()).characters));
  const pre = await fetch(`${base}/proxy/inventory`, { method: 'OPTIONS' });
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
});

// --- Edge cases found 2026-11-28 ---------------------------------------------------
test('retryFailed after the item was added another way does not add it twice', async () => {
  mock.state.failures.push({ status: 400, count: 1, op: 'add' });
  const pc = game.actors.get('pc1');
  const p = await pc.createItem(potion(1));
  await settle();
  await p.update({ system: { quantity: 2 } }); // grows -> "not on D&D Beyond yet — adding it"
  await settle();
  api.retryFailed();
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => [r.name, r.quantity]), [['Potion of Healing', 2]]);
});

test('a row the player deleted on D&D Beyond, then Foundry +1 -> D&D Beyond gets 1 (delta), not the whole stack', async () => {
  const pc = game.actors.get('pc1');
  const p = await pc.createItem(potion(2));
  await settle();
  ddb().inventory.length = 0; // player used both on the D&D Beyond sheet
  await p.update({ system: { quantity: 3 } });
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => [r.name, r.quantity]), [['Potion of Healing', 1]]);
});

test('a player hands 10 DDB-imported items to another player at once -> synced, not taken for an import', async () => {
  const a = game.actors.get('pc1');
  const b = game.actors.get('pc2');
  const made = [];
  for (let i = 0; i < 10; i++) {
    ddb(111).inventory.push({ id: 7000 + i, definitionId: 2, definitionTypeId: 1439493548, name: 'Potion of Healing', quantity: 1, entityTypeId: 1439493548 });
    made.push(await a.createItem({ name: `Potion of Healing`, type: 'consumable', system: { quantity: 1 }, flags: { ddbimporter: { id: 7000 + i, definitionId: 2, definitionEntityTypeId: 1439493548 } } }, { [MODULE_ID]: { skip: true } }));
  }
  for (const it of made) await b.createItem(it.toObject());
  for (const it of made) await it.delete();
  await settle();
  assert.equal(ddb(222).inventory.length, 10, 'receiver has them');
  assert.equal(ddb(111).inventory.length, 0, 'giver lost them');
});

test('a DDB Importer re-import (ids are this character\'s own rows) is still not sent back', async () => {
  const a = game.actors.get('pc1');
  for (let i = 0; i < 10; i++) ddb(111).inventory.push({ id: 8000 + i, definitionId: 2, definitionTypeId: 1439493548, name: 'Potion of Healing', quantity: 1, entityTypeId: 1439493548 });
  for (let i = 0; i < 10; i++) await a.createItem({ name: 'Potion of Healing', type: 'consumable', system: { quantity: 1 }, flags: { ddbimporter: { id: 8000 + i, definitionId: 2, definitionEntityTypeId: 1439493548 } } });
  await settle();
  assert.equal(ddb(111).inventory.length, 10, 'no duplicates added');
  assert.deepEqual(writes(), []);
  for (const it of [...a.items]) await it.delete(); // the importer removing them again
  await settle();
  assert.equal(ddb(111).inventory.length, 10, 'an import\'s deletes never empty the D&D Beyond inventory');
});

test('an item that arrives equipped and attuned (or is equipped before its add goes out) is equipped on D&D Beyond', async () => {
  const pc = game.actors.get('pc1');
  await pc.createItem({ name: 'Longsword', type: 'weapon', system: { quantity: 1, equipped: true, attuned: true } });
  const rope = await pc.createItem({ name: 'Rope, Hempen (50 feet)', type: 'loot', system: { quantity: 1 } });
  await rope.update({ system: { equipped: true } }); // before its add went out
  await settle();
  const row = (n) => ddb().inventory.find((r) => r.name === n);
  assert.equal(row('Longsword').equipped, true);
  assert.equal(row('Longsword').isAttuned, true);
  assert.equal(row('Rope, Hempen (50 feet)').equipped, true);
});

test('a copy that carries another item\'s row id has it cleared on the item, also in dry run (survives a reload)', async () => {
  F.set(MODULE_ID, 'dryRun', true);
  const pc = game.actors.get('pc1');
  const copy = await pc.createItem({ name: 'Potion of Healing', type: 'consumable', system: { quantity: 1 }, flags: { [MODULE_ID]: { ddbId: 4242, stack: { rows: [4242], definition: { id: 2, entityTypeId: 1 } } } } });
  await settle();
  assert.equal(copy.getFlag(MODULE_ID, 'ddbId') || null, null);
  assert.equal(copy.getFlag(MODULE_ID, 'stack') ?? null, null);
  F.set(MODULE_ID, 'dryRun', false);
});

test('two tabs of the same GM: only the one holding the sender lease sends', async () => {
  const pc = game.actors.get('pc1');
  await game.user.setFlag(MODULE_ID, 'sender', { session: 'another-tab', at: Date.now() });
  await pc.createItem(potion(1));
  await settle();
  assert.deepEqual(writes(), [], 'the other tab sends this one');
  assert.equal(api.sender.holds, false);
  await game.user.setFlag(MODULE_ID, 'sender', { session: 'another-tab', at: 0 }); // that tab closed
  assert.equal(await api.senderTick(), true);
  await pc.createItem(potion(1, { name: 'Dagger', type: 'weapon' }));
  await settle();
  assert.deepEqual(ddb().inventory.map((r) => r.name), ['Dagger']);
});

test('the queue survives a page reload: kept in localStorage, a removal keeps its row id', async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  try {
    const pc = game.actors.get('pc1');
    const p = await pc.createItem(potion(2));
    await settle();
    const row = ddb().inventory[0].id;
    mock.state.failures.push({ status: 400, count: 1, op: 'remove' });
    await p.delete();
    await settle();
    const saved = JSON.parse([...store.values()][0]);
    assert.equal(saved.failed.length, 1, 'the failed removal is stored');
    assert.equal(saved.failed[0].op.snapshot.ddbId, row, 'with the row it must remove');
    // "reload": a fresh runtime has no memory of the deleted item and an empty queue
    api._forgetForTest(p.uuid);
    api._clearQueueForTest();
    assert.deepEqual(api.restoreQueue(), { replayed: 0, interrupted: 0, failed: 1 });
    api.retryFailed();
    await settle();
    assert.deepEqual(ddb().inventory, [], 'the stored row id was removed, nothing linked by name');
  } finally {
    delete globalThis.localStorage;
  }
});

test('party purse from D&D Beyond into Foundry: on demand, and after each party coin write ("always")', async () => {
  const stash = game.actors.get('party');
  await stash.update({ system: { currency: { gp: 5, sp: 0, cp: 0, ep: 0, pp: 0 } } }, { [MODULE_ID]: { skip: true } });
  if (!mock.state.party.has(999)) mock.state.party.set(999, { inventory: [], currencies: { cp: 0, sp: 0, ep: 0, gp: 5, pp: 0 } });
  party().currencies.gp = 13; // a player put 8 gp in on D&D Beyond
  const before = writes().length;
  await api.pullPartyCoins();
  assert.equal(stash.system.currency.gp, 13);
  await settle();
  assert.equal(writes().length, before, 'pulling is not sent back');
  F.set(MODULE_ID, 'pullPartyCoins', 'always');
  try {
    party().currencies.gp = 20; // another 7 on D&D Beyond
    await stash.update({ system: { currency: { gp: 15 } } }); // Foundry +2
    await settle();
    assert.equal(party().currencies.gp, 22);
    assert.equal(stash.system.currency.gp, 22, 'Foundry follows what D&D Beyond holds now');
  } finally {
    F.set(MODULE_ID, 'pullPartyCoins', 'off');
  }
});
