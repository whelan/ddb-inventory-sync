import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ENTITY_TYPES, MODULE_ID } from '../scripts/core/constants.js';
import { buildIndex, matchDefinition, nameVariants, normalizeName } from '../scripts/core/matcher.js';
import {
  changedPaths,
  coalesceKey,
  isForeignCurrencyUpdate,
  isForeignItemUpdate,
  mergeOps,
  plainDescription,
  planCreate,
  applyCoinDelta,
  planCurrency,
  planDelete,
  planUpdate,
  priceInGp,
  refOf,
  unitFactor
} from '../scripts/core/planner.js';
import { SyncQueue } from '../scripts/core/queue.js';
import { SyncEngine, addedRows } from '../scripts/core/engine.js';
import { invertMapping, resolveTarget } from '../scripts/core/targets.js';
import { findRowFor, linkRows, looksLikeImport } from '../scripts/core/linker.js';
import { ProxyClient } from '../scripts/core/client.js';
import { SenderLease } from '../scripts/core/lease.js';

const CHAR = { kind: 'character', characterId: 111, container: { id: 111, typeId: ENTITY_TYPES.CHARACTER } };
const PARTY = { kind: 'party', characterId: 111, container: { id: 999, typeId: ENTITY_TYPES.CAMPAIGN } };
const rope = { _id: 'i1', name: 'Rope, Hempen (50 feet)', type: 'loot', system: { quantity: 2 } };
const opts = { moduleId: MODULE_ID };

// --- sender lease (one tab sends) -------------------------------------------
test('SenderLease: of two tabs of the same GM one sends; release or a stale lease hands over', async () => {
  let stored = null;
  let t = 1000;
  const mk = (session) => new SenderLease({ session, read: () => stored, write: async (l) => (stored = l), now: () => t, ttl: 75000 });
  const a = mk('tab-a');
  const b = mk('tab-b');
  assert.equal(await a.tick(), true);
  assert.equal(await b.tick(), false, 'b leaves it to a');
  assert.equal(a.holds() && !b.holds(), true);
  t += 30000;
  await a.tick(); // a renews
  t += 60000;
  assert.equal(await b.tick(), false, 'renewed 60 s ago: still a');
  t += 20000; // a crashed: 80 s since its last renewal
  assert.equal(await b.tick(), true, 'b takes over a stale lease');
  assert.equal(a.holds(), false);
  await b.release();
  assert.equal(await a.tick(), true, 'released: a takes it at once');
});

// --- matcher ---------------------------------------------------------------
test('normalizeName folds case, accents, apostrophes and punctuation', () => {
  assert.equal(normalizeName("Healer's Kit"), 'healers kit');
  assert.equal(normalizeName('Épée, +1'), 'epee +1');
});

test('nameVariants tries without parentheses and both +N orders', () => {
  assert.deepEqual(nameVariants('Longsword +1').slice(0, 2), ['longsword +1', '+1 longsword'], 'as written first, then the +N order');
  assert.ok(nameVariants('Rope, Hempen (50 feet)').includes('rope hempen'));
});

test('matchDefinition: D&D Beyond\'s "Noun, Adjective" order and plural names (seen live on Bildrath\'s stock)', () => {
  const index = buildIndex([
    { id: 15, entityTypeId: 1, name: 'Crossbow, Light' },
    { id: 38, entityTypeId: 2, name: 'Clothes, Common', isLegacy: true },
    { id: 62, entityTypeId: 2, name: 'Mirror, Steel', isLegacy: true },
    { id: 3, entityTypeId: 1, name: 'Crossbow Bolts', isLegacy: true },
    { id: 500, entityTypeId: 2, name: 'Light Hammer' }
  ]);
  const id = (name) => matchDefinition({ name }, index, MODULE_ID)?.id ?? null;
  assert.equal(id('Light Crossbow'), 15);
  assert.equal(id('Common Clothes'), 38);
  assert.equal(id('Steel Mirror'), 62);
  assert.equal(id('Crossbow Bolt'), 3);
  assert.equal(id('Light Hammer'), 500, 'the name as written still wins');
  assert.equal(id('Bag of Holding'), null);
  const potions = buildIndex([{ id: 5133, entityTypeId: 1, name: 'Potion of Healing (Greater)' }, { id: 5134, entityTypeId: 1, name: 'Potion of Healing (Superior)' }]);
  assert.equal(matchDefinition({ name: 'Potion of Greater Healing' }, potions, MODULE_ID)?.id, 5133);
  assert.equal(matchDefinition({ name: 'Potion of Superior Healing' }, potions, MODULE_ID)?.id, 5134);
});

test('matchDefinition: armor, +N, ammunition and other D&D Beyond forms (seen in a run over the dnd5e compendiums)', () => {
  const names = ['Padded', 'Leather', 'Studded Leather', 'Plate', 'Leather, +1', 'Plate, +2', 'Studded Leather, +3', 'Adamantine Plate', 'Mithral Half Plate',
    'Arrows, +1', 'Sling Bullets, +2', 'Crossbow Bolts, +1', 'Crossbow, Hand, +2', 'Horn of Valhalla (Brass)', 'Holy Water', 'Rope, Hempen (50 feet)', 'Playing Cards', 'Ink', 'Armor of Resistance'];
  const index = buildIndex(names.map((name, i) => ({ id: 100 + i, entityTypeId: 1, name })));
  const got = (name) => { const m = matchDefinition({ name }, index, MODULE_ID); return m ? names[m.id - 100] : null; };
  assert.equal(got('Padded Armor'), 'Padded');
  assert.equal(got('Studded Leather Armor'), 'Studded Leather');
  assert.equal(got('Leather Armor +1'), 'Leather, +1');
  assert.equal(got('Plate Armor +2'), 'Plate, +2');
  assert.equal(got('Studded Leather Armor +3'), 'Studded Leather, +3');
  assert.equal(got('Adamantine Plate Armor'), 'Adamantine Plate');
  assert.equal(got('Mithral Half Plate Armor'), 'Mithral Half Plate');
  assert.equal(got('Arrow +1'), 'Arrows, +1');
  assert.equal(got('Sling Bullet +2'), 'Sling Bullets, +2');
  assert.equal(got('Crossbow Bolt +1'), 'Crossbow Bolts, +1');
  assert.equal(got('Hand Crossbow +2'), 'Crossbow, Hand, +2');
  assert.equal(got('Brass Horn of Valhalla'), 'Horn of Valhalla (Brass)');
  assert.equal(got('Flask of Holy Water'), 'Holy Water');
  assert.equal(got('Hempen Rope (50 ft.)'), 'Rope, Hempen (50 feet)');
  assert.equal(got('Playing Cards Set'), 'Playing Cards');
  assert.equal(got('Ink Bottle'), 'Ink');
  assert.equal(got('Leather'), 'Leather', 'as written still wins');
  assert.equal(got('Chess Set'), null);
  assert.equal(got('Bag of Sand'), null);
});

test('matchDefinition: the last stragglers (armor of X, lengths, aliases for gear D&D Beyond names its own way)', () => {
  const names = ['Armor of Resistance', 'Armor of Gleaming, Half Plate', 'String', 'Jug or Pitcher', 'Flask or Tankard', 'Map or Scroll Case', 'Elemental Gem (Blue Sapphire)', 'Elemental Gem (Yellow Diamond)', 'Elemental Gem (Red Corundum)', 'Elemental Gem (Emerald)', 'Little Bag of Sand', 'Dragonchess Set', 'Book'];
  const index = buildIndex(names.map((name, i) => ({ id: 300 + i, entityTypeId: 2, name })));
  const got = (name) => { const m = matchDefinition({ name }, index, MODULE_ID); return m ? names[m.id - 300] : null; };
  assert.equal(got('Padded Armor of Resistance'), 'Armor of Resistance');
  assert.equal(got('Half Plate Armor of Gleaming'), 'Armor of Gleaming, Half Plate');
  assert.equal(got('String, 10 ft.'), 'String');
  assert.equal(got('Pitcher'), 'Jug or Pitcher');
  assert.equal(got('Tankard'), 'Flask or Tankard');
  assert.equal(got('Scroll Case'), 'Map or Scroll Case');
  assert.equal(got('Map Case'), 'Map or Scroll Case');
  assert.equal(got('Elemental Gem of Air'), 'Elemental Gem (Blue Sapphire)');
  assert.equal(got('Elemental Gem of Earth'), 'Elemental Gem (Yellow Diamond)');
  assert.equal(got('Elemental Gem of Fire'), 'Elemental Gem (Red Corundum)');
  assert.equal(got('Elemental Gem of Water'), 'Elemental Gem (Emerald)');
  assert.equal(got('Bag of Sand'), 'Little Bag of Sand');
  assert.equal(got('Chess Set'), 'Dragonchess Set');
  assert.equal(got('Book of Lore'), 'Book');
  assert.equal(got('Prayer Book'), 'Book');
  assert.equal(got('Book'), 'Book');
});

test('unitFactor: ammunition and full stacks count pieces (2024 Arrows ×20 at 1 gp are 20 arrows, not 400)', () => {
  const ARROWS = { bundleSize: 20, cost: 1 };
  assert.equal(unitFactor({ type: 'consumable', system: { type: { value: 'ammo' }, quantity: 20, price: { value: 1, denomination: 'gp' } } }, ARROWS), 1);
  assert.equal(unitFactor({ type: 'consumable', system: { type: { value: 'ammo' }, quantity: 1, price: { value: 1, denomination: 'gp' } } }, ARROWS), 1);
  assert.equal(unitFactor({ type: 'loot', system: { quantity: 10, price: { value: 1, denomination: 'gp' } } }, { bundleSize: 10, cost: 1 }), 1, '2024 Spikes, Iron ×10');
  assert.equal(unitFactor({ type: 'consumable', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } }, { bundleSize: 1000, cost: 1 }), 1000, '2024 Ball Bearings: one pouch');
  assert.equal(unitFactor({ type: 'consumable', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } }, { bundleSize: 20, cost: 1 }), 20, '2024 Caltrops: one bag');
  // One 2024 iron spike bought from a merchant: its compendium source is a stack of 10, so Foundry counts spikes.
  assert.equal(unitFactor({ type: 'loot', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } }, { bundleSize: 10, cost: 1 }, { sourceQuantity: 10 }), 1);
  assert.equal(unitFactor({ type: 'consumable', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } }, { bundleSize: 1000, cost: 1 }, { sourceQuantity: 1 }), 1000, 'a pouch whose source is one pouch');
  const op = planCreate({ _id: 's1', name: 'Spikes, Iron', type: 'loot', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } }, CHAR, { definition: { id: 9, entityTypeId: 2, stackable: true, bundleSize: 10, cost: 1 }, sourceQuantity: 10 }).op;
  assert.equal(op.definition.factor, undefined);
});

test('matchDefinition by flag also gets how D&D Beyond stacks it from the catalog (seen live: Stake ×3 → 9)', () => {
  const index = buildIndex([{ id: 206, entityTypeId: 2103445194, name: 'Stake', stackable: true, bundleSize: 3, cost: 0 }, { id: 4607, entityTypeId: 112130694, name: 'Cloak of Protection', stackable: false, bundleSize: 1 }]);
  const stake = matchDefinition({ name: 'Stake (Wooden)', flags: { ddbimporter: { definitionId: 206, definitionEntityTypeId: 2103445194 } } }, index, MODULE_ID);
  assert.deepEqual([stake.id, stake.source, stake.stackable, stake.bundleSize], [206, 'ddbimporter', true, 3]);
  const cloak = matchDefinition({ name: 'x', flags: { [MODULE_ID]: { definition: { id: 4607, entityTypeId: 112130694 } } } }, index, MODULE_ID);
  assert.equal(cloak.stackable, false);
  assert.equal(matchDefinition({ name: 'x', flags: { ddbimporter: { definitionId: 1, definitionEntityTypeId: 2 } } }, null, MODULE_ID).stackable, undefined, 'no index: flag only');
});

test('matchDefinition by name carries how D&D Beyond stacks the item', () => {
  const index = buildIndex([{ id: 437, entityTypeId: 2, name: 'Torch', stackable: true, bundleSize: 1 }]);
  const m = matchDefinition({ name: 'Torch' }, index, MODULE_ID);
  assert.equal(m.stackable, true);
  assert.equal(m.bundleSize, 1);
});

test('buildIndex: homebrew > current > legacy for a shared name', () => {
  const index = buildIndex([
    { id: 1, entityTypeId: 10, name: 'Potion of Healing', isLegacy: true },
    { id: 2, entityTypeId: 10, name: 'Potion of Healing' },
    { id: 3, entityTypeId: 10, name: 'Bell', isLegacy: true },
    { id: 4, entityTypeId: 10, name: 'Bell', isHomebrew: true },
    { id: 'bad', entityTypeId: 10, name: 'Broken' }
  ]);
  assert.equal(index.get('potion of healing').id, 2);
  assert.equal(index.get('bell').id, 4);
  assert.equal(index.has('broken'), false);
});

test('matchDefinition: own flag, then DDB Importer flag, then name', () => {
  const index = buildIndex([{ id: 3, entityTypeId: 20, name: 'Rope, Hempen' }]);
  assert.equal(matchDefinition(rope, index, MODULE_ID).id, 3);
  assert.equal(matchDefinition({ name: 'x', flags: { ddbimporter: { definitionId: 7, definitionEntityTypeId: 8 } } }, index, MODULE_ID).source, 'ddbimporter');
  assert.equal(
    matchDefinition({ name: 'x', flags: { [MODULE_ID]: { definition: { id: 5, entityTypeId: 6 } }, ddbimporter: { definitionId: 7, definitionEntityTypeId: 8 } } }, index, MODULE_ID).id,
    5
  );
  assert.equal(matchDefinition({ name: 'Unknown Trinket' }, index, MODULE_ID), null);
  assert.equal(matchDefinition({ name: 'Rope, Hempen' }, null, MODULE_ID), null, 'no index -> only flags');
});

// --- targets ---------------------------------------------------------------
test('resolveTarget: party actor, own flag, ddb-sync mapping, DDB Importer flag', () => {
  const actorToDdb = invertMapping({ 222: 'actorB', bogus: 'x' });
  const ctx = { moduleId: MODULE_ID, actorToDdb, party: { actorId: 'party', campaignId: '999', carrierCharacterId: '' } };
  assert.deepEqual(resolveTarget({ _id: 'party' }, ctx), { kind: 'party', characterId: 222, container: { id: 999, typeId: ENTITY_TYPES.CAMPAIGN } });
  assert.equal(resolveTarget({ _id: 'actorB' }, ctx).characterId, 222);
  assert.equal(resolveTarget({ _id: 'a', flags: { [MODULE_ID]: { characterId: '333' } } }, ctx).characterId, 333);
  assert.equal(resolveTarget({ _id: 'a', flags: { ddbimporter: { dndbeyond: { characterId: 444 } } } }, ctx).characterId, 444);
  assert.equal(resolveTarget({ _id: 'merchant' }, ctx), null);
  assert.equal(resolveTarget({ _id: 'party' }, { ...ctx, party: { ...ctx.party, actorId: 'Actor.party' } })?.kind, 'party', 'the setting may hold the actor UUID (Actor.<id>), as Foundry copies it');
  assert.equal(resolveTarget({ _id: 'party' }, { ...ctx, party: { ...ctx.party, actorId: ' party ' } })?.kind, 'party', 'stray spaces are ignored');
  assert.equal(resolveTarget({ _id: 'party' }, { ...ctx, party: { actorId: 'party' } }), null, 'no campaign -> not synced');
  assert.equal(resolveTarget({ _id: 'party' }, { ...ctx, actorToDdb: new Map(), party: { actorId: 'party', campaignId: 9 } }), null, 'no carrier -> not synced');
});

// --- planner ---------------------------------------------------------------
test('planCreate: definition -> add; unmatched -> custom or skip; quantity 0 and non-inventory ignored', () => {
  const add = planCreate(rope, CHAR, { definition: { id: 3, entityTypeId: 20 } }).op;
  assert.deepEqual([add.kind, add.quantity, add.scope, add.definition.id], ['add', 2, 'character', 3]);
  const custom = planCreate(
    { _id: 'i2', name: 'Bonegrinder Bell', type: 'loot', system: { quantity: 1, weight: { value: 2 }, price: { value: 25, denomination: 'sp' }, description: { value: '<p>Cold <b>iron</b></p>' } } },
    CHAR,
    { definition: null }
  ).op;
  assert.deepEqual([custom.custom.cost, custom.custom.weight, custom.custom.description], [2.5, 2, 'Cold iron']);
  const skip = planCreate(rope, CHAR, { definition: null, unmatched: 'skip' });
  assert.equal(skip.op, null);
  assert.equal(skip.unmatched, true);
  assert.equal(planCreate({ ...rope, system: { quantity: 0 } }, CHAR, { definition: { id: 3, entityTypeId: 20 } }).op, null);
  assert.equal(planCreate({ _id: 's', name: 'Fireball', type: 'spell' }, CHAR, { definition: null }).op, null);
  assert.equal(planCreate(rope, null, { definition: null }).op, null);
});

test('planCreate: an unidentified item goes as a custom item under its unidentified name, never its real definition', () => {
  const cane = {
    _id: 'u1', name: 'Unidentified Rapier', type: 'weapon',
    system: { quantity: 1, identified: false, unidentified: { name: 'Unidentified Rapier', description: 'Rapier' }, description: { value: '<p>Secret</p>' }, price: { value: 500, denomination: 'gp' } },
    flags: { ddbimporter: { definitionId: 5849109, definitionEntityTypeId: 112130694 } }
  };
  const { op } = planCreate(cane, CHAR, { definition: { id: 5849109, entityTypeId: 112130694 } });
  assert.equal(op.definition, undefined);
  assert.equal(op.custom.name, 'Unidentified Rapier');
  assert.equal(op.custom.description, 'Rapier');
  assert.equal(op.custom.cost, null, 'the price would give it away');
  assert.equal(refOf(cane, MODULE_ID).definitionId, null);
  assert.equal(planCreate(cane, CHAR, { definition: null, unmatched: 'skip' }).op.custom.name, 'Unidentified Rapier', 'sent even when unmatched items are skipped');
});

test('planUpdate: identifying an item (or hiding it again) replaces it on D&D Beyond; not taken for an import', () => {
  const data = { _id: 'u1', name: 'Raven Skull Cane', type: 'weapon', system: { quantity: 1, identified: true } };
  const changes = { system: { identified: true } };
  assert.equal(isForeignItemUpdate(changes), false);
  assert.deepEqual(planUpdate(data, changes, CHAR, { moduleId: MODULE_ID }).map((o) => o.kind), ['replace']);
});

test('planUpdate: quantity with delta, 0 removes, unchanged is nothing, equipped only for characters', () => {
  const [q] = planUpdate(rope, { system: { quantity: 5 } }, CHAR, { ...opts, previousQuantity: 2 });
  assert.deepEqual([q.kind, q.quantity, q.delta], ['quantity', 5, 3]);
  assert.equal(planUpdate(rope, { system: { quantity: 5 } }, CHAR, opts)[0].delta, null, 'unknown previous -> no delta');
  const [r] = planUpdate(rope, { system: { quantity: 0 } }, CHAR, { ...opts, previousQuantity: 2 });
  assert.deepEqual([r.kind, r.quantity], ['remove', 2]);
  assert.deepEqual(planUpdate(rope, { system: { quantity: 2 } }, CHAR, { ...opts, previousQuantity: 2 }), []);
  assert.deepEqual(planUpdate(rope, { system: { equipped: true, attuned: true } }, CHAR, opts).map((o) => o.kind), ['equipped', 'attuned']);
  assert.deepEqual(planUpdate(rope, { system: { equipped: true } }, PARTY, opts), []);
  assert.deepEqual(planUpdate(rope, { name: 'Rope' }, CHAR, opts), []);
  assert.deepEqual(planUpdate(rope, { 'system.quantity': 4 }, CHAR, { ...opts, previousQuantity: 2 })[0].delta, 2, 'dotted keys');
});

test('planDelete carries the stack that left and the ref for linking', () => {
  const op = planDelete({ ...rope, flags: { ddbimporter: { definitionId: 3 } } }, CHAR, opts);
  assert.deepEqual([op.kind, op.quantity, op.ref.definitionId], ['remove', 2, 3]);
  assert.equal(planDelete(rope, null, opts), null);
});

test('planCurrency: delta from the previous purse, nothing when nothing moved', () => {
  const op = planCurrency({ gp: 12.7, sp: 3, cp: -4 }, { system: { currency: { gp: 12 } } }, PARTY, { gp: 20, sp: 3 });
  assert.deepEqual(op.coins, { cp: 0, sp: 3, ep: 0, gp: 12, pp: 0 });
  assert.deepEqual(op.delta, { cp: 0, sp: 0, ep: 0, gp: -8, pp: 0 });
  assert.deepEqual(op.destination, { id: 999, typeId: ENTITY_TYPES.CAMPAIGN });
  assert.equal(planCurrency({ gp: 5 }, { system: { currency: { gp: 5 } } }, CHAR, { gp: 5 }), null);
  assert.equal(planCurrency({ gp: 5 }, { system: { currency: { gp: 5 } } }, CHAR).delta, null);
  assert.equal(planCurrency({ gp: 1 }, { system: { attributes: {} } }, CHAR), null);
});

test('applyCoinDelta: a payment in a coin D&D Beyond has none of is made from bigger coins (Bildrath: 2 cp from a purse of gold)', () => {
  assert.deepEqual(applyCoinDelta({ gp: 1026 }, { cp: -2 }), { coins: { cp: 8, sp: 9, ep: 0, gp: 1025, pp: 0 }, short: 0 });
  assert.deepEqual(applyCoinDelta({ gp: 3, sp: 1 }, { sp: -4 }), { coins: { cp: 0, sp: 7, ep: 0, gp: 2, pp: 0 }, short: 0 });
  assert.deepEqual(applyCoinDelta({ pp: 1 }, { gp: -3 }), { coins: { cp: 0, sp: 0, ep: 0, gp: 7, pp: 0 }, short: 0 });
  assert.deepEqual(applyCoinDelta({ gp: 5, cp: 3 }, { gp: 2, cp: -1 }), { coins: { cp: 2, sp: 0, ep: 0, gp: 7, pp: 0 }, short: 0 }, 'enough of the coin itself: no change made');
  assert.deepEqual(applyCoinDelta({ ep: 1 }, { cp: -1 }, { electrum: true }), { coins: { cp: 9, sp: 4, ep: 0, gp: 0, pp: 0 }, short: 0 }, 'electrum breaks into 5 sp');
  assert.deepEqual(applyCoinDelta({ sp: 1 }, { gp: -1 }), { coins: { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 }, short: 90 }, 'not enough on D&D Beyond: empty, and how much was missing, in cp');
});

test('planCurrency without electrum: ep goes as 5 sp each (seen live: Item Piles gave change as 1 ep)', () => {
  // Bought Rations (5 sp) with only gold: Item Piles took 1 gp and gave 1 ep back.
  const op = planCurrency({ gp: 1050, ep: 1, sp: 0 }, { system: { currency: { gp: 1050, ep: 1 } } }, CHAR, { gp: 1051, ep: 0, sp: 0 }, { electrum: false });
  assert.deepEqual(op.coins, { cp: 0, sp: 5, ep: 0, gp: 1050, pp: 0 });
  assert.deepEqual(op.delta, { cp: 0, sp: 5, ep: 0, gp: -1, pp: 0 });
  assert.equal(op.foldElectrum, true);
  // with electrum (the default) nothing changes
  assert.deepEqual(planCurrency({ gp: 1050, ep: 1 }, { system: { currency: { ep: 1 } } }, CHAR, { gp: 1051 }).delta.ep, 1);
});

test('engine currency without electrum: electrum already on D&D Beyond is folded into silver', async () => {
  const { engine, ddb } = fakeDeps({ currencies: { cp: 0, sp: 2, ep: 3, gp: 10, pp: 0 } });
  await engine.run({ kind: 'currency', characterId: 111, scope: 'character', destination: { id: 111, typeId: ENTITY_TYPES.CHARACTER }, coins: { cp: 0, sp: 0, ep: 0, gp: 9, pp: 0 }, delta: { cp: 0, sp: 0, ep: 0, gp: -1, pp: 0 }, foldElectrum: true });
  assert.deepEqual(ddb.currencies, { cp: 0, sp: 17, ep: 0, gp: 9, pp: 0 });
});

test('foreign updates: an import touches more than inventory fields', () => {
  assert.deepEqual(changedPaths({ system: { quantity: 2 }, 'flags.x.y': 1 }), ['system.quantity', 'flags.x.y']);
  assert.equal(isForeignItemUpdate({ system: { quantity: 3 }, _stats: { modifiedTime: 1 } }), false);
  assert.equal(isForeignItemUpdate({ system: { quantity: 3, description: { value: 'x' } } }), true);
  assert.equal(isForeignItemUpdate({ name: 'Renamed' }), true);
  assert.equal(isForeignCurrencyUpdate({ system: { currency: { gp: 3 } } }), false);
  assert.equal(isForeignCurrencyUpdate({ system: { currency: { gp: 3 }, attributes: { hp: { value: 4 } } } }), true);
});

test('coalesce and merge: latest value, summed deltas, unknown delta stays unknown', () => {
  assert.equal(coalesceKey({ kind: 'add', itemId: 'x' }), null);
  assert.equal(coalesceKey({ kind: 'quantity', itemId: 'x' }), 'quantity:x');
  const q = mergeOps({ kind: 'quantity', quantity: 3, delta: 1, previousQuantity: 2 }, { kind: 'quantity', quantity: 5, delta: 2, previousQuantity: 3 });
  assert.deepEqual([q.quantity, q.delta, q.previousQuantity], [5, 3, 2]);
  assert.equal(mergeOps({ kind: 'quantity', delta: null }, { kind: 'quantity', delta: 2 }).delta, null);
  const c = mergeOps({ kind: 'currency', delta: { gp: -5 } }, { kind: 'currency', coins: { gp: 1 }, delta: { gp: -4 } });
  assert.equal(c.delta.gp, -9);
});

test('helpers: priceInGp, plainDescription', () => {
  assert.equal(priceInGp({ value: 3, denomination: 'pp' }), 30);
  assert.equal(priceInGp({ value: 0 }), null);
  assert.equal(plainDescription('<p>a</p><p>b &amp; c</p>'), 'a\n\nb & c');
});

// --- queue -----------------------------------------------------------------
test('SyncQueue: one lane per character, in order, merges waiting ops', async () => {
  const seen = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const q = new SyncQueue(
    async (op) => {
      if (op.n === 1) await gate;
      seen.push(`${op.n}:${op.delta ?? ''}`);
    },
    { coalesceKey, merge: mergeOps }
  );
  q.push({ characterId: 1, kind: 'add', n: 1 });
  q.push({ characterId: 1, kind: 'quantity', itemId: 'a', n: 2, delta: 1 });
  q.push({ characterId: 1, kind: 'quantity', itemId: 'a', n: 3, delta: 2 });
  q.push({ characterId: 2, kind: 'add', n: 9 });
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(seen, ['9:']);
  release();
  await q.idle();
  assert.deepEqual(seen, ['9:', '1:', '3:3']);
});

test('SyncQueue: a change never jumps over a waiting removal of the same item (used up to 0, then bought again)', async () => {
  const ran = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const q = new SyncQueue(async (op) => {
    if (op.kind === 'block') await gate;
    ran.push(`${op.kind}${op.quantity ?? ''}`);
  }, { coalesceKey, merge: mergeOps });
  q.push({ kind: 'block', characterId: 1 });
  q.push({ kind: 'quantity', itemId: 'a', characterId: 1, quantity: 2, delta: -1 });
  q.push({ kind: 'remove', itemId: 'a', characterId: 1, quantity: 2 });
  const done = q.push({ kind: 'quantity', itemId: 'a', characterId: 1, quantity: 1, delta: 1 });
  release();
  await done;
  assert.deepEqual(ran, ['block', 'quantity2', 'remove2', 'quantity1']);
});

test('SyncQueue: snapshot for a reload; restore replays waiting ops, keeps an interrupted one for retry', async () => {
  const changes = [];
  let release;
  const gate = new Promise((r) => (release = r));
  const q = new SyncQueue(async (op) => { if (op.kind === 'block') await gate; }, { coalesceKey, merge: mergeOps, onChange: () => changes.push(1) });
  q.push({ kind: 'block', characterId: 1 });
  q.push({ kind: 'quantity', itemId: 'a', characterId: 1, quantity: 2, delta: 1 });
  const snap = JSON.parse(JSON.stringify(q.snapshot()));
  assert.deepEqual(snap.running.map((o) => o.kind), ['block']);
  assert.deepEqual(snap.pending.map((o) => o.kind), ['quantity']);
  assert.ok(changes.length >= 2, 'every change is reported');
  release();
  await q.idle();
  assert.deepEqual(q.snapshot(), { running: [], pending: [], failed: [] });

  const ran = [];
  const q2 = new SyncQueue(async (op) => ran.push(op.kind), {});
  const n = q2.restore(snap);
  await q2.idle();
  assert.deepEqual(ran, ['quantity'], 'waiting ops run');
  assert.equal(n.replayed, 1);
  assert.deepEqual(q2.failed.map((f) => [f.op.kind, /reload/.test(f.error)]), [['block', true]], 'the op that was running is kept, not re-sent');
});

test('SyncQueue: failures are kept and can be retried', async () => {
  let failing = true;
  const seen = [];
  const q = new SyncQueue(async (op) => {
    if (op.fail && failing) throw new Error('boom');
    seen.push(op.n);
  });
  q.push({ characterId: 1, fail: true, n: 1 });
  q.push({ characterId: 1, n: 2 });
  await q.idle();
  assert.deepEqual(seen, [2]);
  assert.equal(q.failed[0].error, 'boom');
  failing = false;
  assert.equal(q.retryFailed(), 1);
  await q.idle();
  assert.deepEqual(seen, [2, 1]);
  assert.equal(q.failed.length, 0);
});

// --- linker ----------------------------------------------------------------
test('linkRows pairs by definition and quantity, then by name', () => {
  const rows = [
    { id: 1, definitionId: 3, name: 'Rope, Hempen', quantity: 1 },
    { id: 2, definitionId: 3, name: 'Rope, Hempen', quantity: 2 },
    { id: 3, definitionId: 9, name: 'Dagger', quantity: 1 },
    { id: 4, definitionId: 8, name: 'Tinderbox', quantity: 1 }
  ];
  const items = [
    { uuid: 'a', name: 'Rope, Hempen', quantity: 2, definitionId: 3 },
    { uuid: 'b', name: 'dagger', quantity: 1 },
    { uuid: 'c', name: 'Linked already', quantity: 1, ddbId: 4 },
    { uuid: 'd', name: 'Vault Bauble', quantity: 1 }
  ];
  const r = linkRows(items, rows);
  assert.deepEqual(r.links, [{ uuid: 'a', ddbId: 2 }, { uuid: 'b', ddbId: 3 }]);
  assert.deepEqual(r.unmatchedItems, ['Vault Bauble']);
  assert.deepEqual(r.unmatchedRows, ['Rope, Hempen']);
});

test('findRowFor: definition first, skips claimed rows, prefers matching quantity', () => {
  const rows = [
    { id: 1, definitionId: 3, name: 'Rope', quantity: 1 },
    { id: 2, definitionId: 3, name: 'Rope', quantity: 4 },
    { id: 3, definitionId: null, name: 'Bell', quantity: 1 }
  ];
  assert.equal(findRowFor(rows, { definitionId: 3, name: 'Rope' }, { quantity: 4 }).id, 2);
  assert.equal(findRowFor(rows, { definitionId: 3, name: 'Rope' }, { isClaimed: (id) => id === 2, quantity: 4 }).id, 1);
  assert.equal(findRowFor(rows, { name: 'bell' }).id, 3);
  assert.equal(findRowFor(rows, { name: 'Nothing' }), null);
});

test('looksLikeImport: only big bursts of DDB-imported items', () => {
  const imported = Array.from({ length: 12 }, () => ({ flags: { ddbimporter: { id: 1 } } }));
  const loot = Array.from({ length: 12 }, () => ({ flags: {} }));
  assert.equal(looksLikeImport(imported, 8), true);
  assert.equal(looksLikeImport(loot, 8), false);
  assert.equal(looksLikeImport(imported.slice(0, 5), 8), false);
  // Seen in the CoS world: items imported into a compendium carry ddbimporter.id 0 (no character row).
  // A loot pile of them is loot, not a sheet rebuild.
  const compendiumLoot = Array.from({ length: 12 }, () => ({ flags: { ddbimporter: { id: 0, definitionId: 5849109 } } }));
  assert.equal(looksLikeImport(compendiumLoot, 8), false);
});

// --- engine ----------------------------------------------------------------
function fakeDeps({ rows = [], currencies = { cp: 0, sp: 0, ep: 0, gp: 10, pp: 0 }, responses = {}, dry = false, mode = 'delta', verify = true, planAdd = null } = {}) {
  const calls = [];
  const store = new Map();
  const ddb = { rows: rows.map((r) => ({ ...r })), currencies: { ...currencies }, nextId: 5000, party: { rows: [], currencies: { cp: 0, sp: 0, ep: 0, gp: 0, pp: 0 } } };
  const listOf = (id) => (ddb.rows.some((r) => r.id === id) ? ddb.rows : ddb.party.rows);
  const client = {
    async call(characterId, op, payload) {
      calls.push({ characterId, op, payload });
      if (responses[op]) {
        const r = typeof responses[op] === 'function' ? responses[op](payload) : responses[op];
        if (r) return r;
      }
      if (op === 'read') return { success: true, data: { inventory: ddb.rows.map((r) => ({ ...r })), currencies: { ...ddb.currencies } } };
      if (op === 'partyRead') return { success: true, data: { campaignId: payload.campaignId, inventory: ddb.party.rows.map((r) => ({ ...r })), currencies: { ...ddb.party.currencies } } };
      if (op === 'add' || op === 'customItem') {
        const e = payload.equipment?.[0] ?? payload;
        const row = { id: ddb.nextId++, definitionId: e.entityId ?? null, name: payload.name ?? 'x', quantity: e.quantity };
        (e.containerEntityTypeId ? ddb.party.rows : ddb.rows).push(row);
        return { success: true, data: { addItems: [row] } };
      }
      if (op === 'quantity') listOf(payload.id).find((r) => r.id === payload.id).quantity = payload.quantity;
      if (op === 'remove') {
        const list = listOf(payload.id);
        const i = list.findIndex((r) => r.id === payload.id);
        if (i === -1) return { success: false, ddbStatus: 404, message: 'Item not found' };
        list.splice(i, 1);
      }
      if (op === 'customItemRemove') {
        ddb.rows = ddb.rows.filter((r) => r.customItemId !== payload.id && r.id !== payload.mappingId);
        ddb.party.rows = ddb.party.rows.filter((r) => r.customItemId !== payload.id && r.id !== payload.mappingId);
      }
      if (op === 'equipped') ddb.rows.find((r) => r.id === payload.id).equipped = payload.value;
      if (op === 'currency') {
        const purse = payload.destinationEntityTypeId === ENTITY_TYPES.CAMPAIGN ? ddb.party.currencies : ddb.currencies;
        for (const c of ['cp', 'sp', 'ep', 'gp', 'pp']) if (payload[c] !== undefined) purse[c] = payload[c];
      }
      return { success: true, data: {} };
    }
  };
  client.read = (id) => client.call(id, 'read');
  const missing = new Set();
  const customs = new Map();
  const carriers = new Map();
  const stacks = new Map();
  const ids = {
    get: (k) => (store.has(k) ? { ddbId: store.get(k) } : null),
    set: async (k, v) => {
      store.set(k, v);
      missing.delete(k);
    },
    forget: (k) => {
      store.delete(k);
      missing.add(k);
    },
    release: (k) => missing.delete(k),
    unlink: async (k) => {
      store.delete(k);
      missing.delete(k);
      customs.delete(k);
    },
    customOf: (k) => customs.get(k) ?? null,
    stackOf: (k) => stacks.get(k) ?? null,
    setStack: async (k, v) => (v ? stacks.set(k, v) : stacks.delete(k)),
    setCustom: async (k, v, carrier) => {
      customs.set(k, v);
      if (carrier) carriers.set(k, carrier);
    },
    customCarrierOf: (k) => carriers.get(k) ?? null,
    knownMissing: (k) => missing.has(k),
    isClaimed: (id, op) =>
      [...store.entries()].some(([k, v]) => v === id && k !== op.itemId) || [...stacks.entries()].some(([k, v]) => k !== op.itemId && v.rows?.includes(id))
  };
  const logs = [];
  const engine = new SyncEngine({
    client,
    ids,
    planAddFor: async (itemId) => (planAdd ? { ...planAdd, itemId } : null),
    log: (l, m) => logs.push([l, m]),
    dryRun: () => dry,
    mode: () => mode,
    verify: () => verify,
    sleep: async () => {}
  });
  return { engine, calls, store, logs, ddb, missing, writes: () => calls.filter((c) => c.op !== 'read' && c.op !== 'partyRead') };
}

const addOp = (target = CHAR) => planCreate(rope, target, { definition: { id: 3, entityTypeId: 20 } }).op;

test('engine add: character omits the container, stores the row id, verifies', async () => {
  const { engine, writes, store, ddb } = fakeDeps();
  await engine.run(addOp());
  assert.deepEqual(writes()[0], { characterId: 111, op: 'add', payload: { equipment: [{ entityId: 3, entityTypeId: 20, quantity: 2 }] } });
  assert.equal(store.get('i1'), ddb.rows[0].id);
});

test('engine add: no row id in the answer -> found by reading, newest unclaimed row', async () => {
  const { engine, store } = fakeDeps({
    rows: [{ id: 10, definitionId: 3, name: 'Rope', quantity: 1 }],
    responses: { add: () => null }
  });
  store.set('other', 10);
  // make add answer without addItems but still create a row
  engine.client.call = ((orig) => async (cid, op, payload) => {
    const r = await orig(cid, op, payload);
    return op === 'add' ? { success: true, data: {} } : r;
  })(engine.client.call);
  await engine.run(addOp());
  assert.equal(store.get('i1'), 5000);
});

test('engine add: D&D Beyond capped a stackable add (Torch 13 -> 10) -> the quantity is set after the add', async () => {
  const { engine, ddb, calls } = fakeDeps({ responses: {} });
  engine.client.call = ((orig) => async (cid, op, payload) => {
    if (op === 'add') payload = { ...payload, equipment: [{ ...payload.equipment[0], quantity: Math.min(10, payload.equipment[0].quantity) }] };
    return orig(cid, op, payload);
  })(engine.client.call);
  const op = planCreate({ ...rope, name: 'Torch', system: { quantity: 13 } }, CHAR, { definition: { id: 437, entityTypeId: 2, stackable: true, bundleSize: 1 } }).op;
  await engine.run(op);
  assert.equal(ddb.rows[0].quantity, 13);
  assert.deepEqual(calls.filter((c) => c.op === 'quantity').map((c) => c.payload), [{ id: ddb.rows[0].id, quantity: 13 }]);
});

test('engine add: no quantity fix-up without stacking info (an item linked by flag)', async () => {
  const { engine, calls } = fakeDeps({ verify: false });
  engine.client.call = ((orig) => async (cid, op, payload) => {
    if (op === 'add') payload = { ...payload, equipment: [{ ...payload.equipment[0], quantity: 1 }] };
    return orig(cid, op, payload);
  })(engine.client.call);
  await engine.run(planCreate({ ...rope, system: { quantity: 3 } }, CHAR, { definition: { id: 3, entityTypeId: 20 } }).op);
  assert.equal(calls.filter((c) => c.op === 'quantity').length, 0);
});

/** D&D Beyond's add as seen live: bundles, at most 10 stored; a non-stackable item gets one row per copy. */
function ddbLikeAdd(engine, ddb, defs, calls = []) {
  engine.client.call = ((orig) => async (cid, op, payload) => {
    if (op !== 'add') return orig(cid, op, payload);
    calls.push({ characterId: cid, op, payload });
    const e = payload.equipment[0];
    const d = defs[e.entityId];
    const made = [];
    const n = Math.min(10, e.quantity);
    for (let i = 0; i < (d.stackable ? 1 : n); i++) {
      const row = { id: ddb.nextId++, definitionId: e.entityId, name: d.name, quantity: d.stackable ? n * (d.bundleSize ?? 1) : 1 };
      if (!e.containerEntityTypeId) ddb.rows.push(row);
      made.push(row);
    }
    return { success: true, data: { addItems: made } };
  })(engine.client.call);
}
const DAGGER = { id: 4, entityTypeId: 1, name: 'Dagger', stackable: false, bundleSize: 1, cost: 2 };
const BEARINGS = { id: 406, entityTypeId: 2, name: 'Ball Bearings', stackable: true, bundleSize: 1000, cost: 1 };
const BOLTS = { id: 3, entityTypeId: 1, name: 'Crossbow Bolts', stackable: true, bundleSize: 20, cost: 1 };
const daggerItem = (q) => ({ _id: 'd1', name: 'Dagger', type: 'weapon', system: { quantity: q, price: { value: 2, denomination: 'gp' } } });

test('unitFactor: a Foundry price near the cost per bundle counts bundles, near the cost per unit counts units', () => {
  assert.equal(unitFactor({ system: { price: { value: 1, denomination: 'gp' } } }, BEARINGS), 1000);
  assert.equal(unitFactor({ system: { price: { value: 5, denomination: 'cp' } } }, BOLTS), 1);
  assert.equal(unitFactor({ system: {} }, BEARINGS), 1, 'no price: units');
  assert.equal(unitFactor({ system: { price: { value: 1, denomination: 'gp' } } }, { bundleSize: 1, cost: 1 }), 1);
});

test('engine: a non-stackable stack is one D&D Beyond row per copy (Dagger ×3 → 3 rows), and they follow the quantity', async () => {
  const { engine, ddb, store } = fakeDeps();
  ddbLikeAdd(engine, ddb, { 4: DAGGER });
  ddb.rows.push({ id: 10, definitionId: 4, name: 'Dagger', quantity: 1 }); // a player's own dagger
  await engine.run(planCreate(daggerItem(3), CHAR, { definition: DAGGER }).op);
  const mine = engine.ids.stackOf('d1').rows;
  assert.equal(mine.length, 3);
  assert.equal(ddb.rows.filter((r) => r.definitionId === 4).length, 4);
  assert.equal(store.get('d1'), mine[0]);
  await engine.run({ kind: 'quantity', itemId: 'd1', name: 'Dagger', characterId: 111, scope: 'character', quantity: 1, delta: -2, previousQuantity: 3 });
  assert.deepEqual(engine.ids.stackOf('d1').rows, [mine[0]]);
  assert.equal(ddb.rows.filter((r) => r.definitionId === 4).length, 2);
  await engine.run({ kind: 'quantity', itemId: 'd1', name: 'Dagger', characterId: 111, scope: 'character', quantity: 2, delta: 1, previousQuantity: 1 });
  assert.equal(engine.ids.stackOf('d1').rows.length, 2);
  await engine.run({ kind: 'remove', itemId: 'd1', name: 'Dagger', characterId: 111, scope: 'character', quantity: 2 });
  assert.deepEqual(ddb.rows.map((r) => r.id), [10], "only the player's own dagger is left");
  assert.equal(engine.ids.stackOf('d1'), null);
});

test('engine: a "non-stackable" item that D&D Beyond stacks in one row (Piton ×4) is a plain stack', async () => {
  const { engine, ddb, store } = fakeDeps();
  ddbLikeAdd(engine, ddb, { 67: { name: 'Piton', stackable: true } }); // what D&D Beyond actually did
  await engine.run(planCreate({ _id: 'p1', name: 'Piton', type: 'consumable', system: { quantity: 4 } }, CHAR, { definition: { id: 67, entityTypeId: 2, stackable: false, bundleSize: 1 } }).op);
  assert.equal(engine.ids.stackOf('p1'), null);
  assert.equal(store.get('p1'), ddb.rows[0].id);
  assert.equal(ddb.rows[0].quantity, 4);
});

test('engine: more than 10 non-stackable copies are added in batches of 10', async () => {
  const { engine, ddb, calls } = fakeDeps();
  ddbLikeAdd(engine, ddb, { 4: DAGGER }, calls);
  await engine.run(planCreate(daggerItem(13), CHAR, { definition: DAGGER }).op);
  assert.deepEqual(calls.filter((c) => c.op === 'add').map((c) => c.payload.equipment[0].quantity), [10, 3]);
  assert.equal(engine.ids.stackOf('d1').rows.length, 13);
});

test('engine: a bundle counted in bags (Ball Bearings ×1 = 1000) and in pieces (Crossbow Bolt ×40 = 40)', async () => {
  const { engine, ddb, calls } = fakeDeps();
  ddbLikeAdd(engine, ddb, { 406: BEARINGS, 3: BOLTS }, calls);
  const bag = { _id: 'b1', name: 'Ball Bearings', type: 'consumable', system: { quantity: 1, price: { value: 1, denomination: 'gp' } } };
  await engine.run(planCreate(bag, CHAR, { definition: BEARINGS }).op);
  assert.equal(ddb.rows.find((r) => r.definitionId === 406).quantity, 1000);
  assert.deepEqual(engine.ids.stackOf('b1'), { factor: 1000 });
  await engine.run({ kind: 'quantity', itemId: 'b1', name: 'Ball Bearings', characterId: 111, scope: 'character', quantity: 2, delta: 1, previousQuantity: 1 });
  assert.equal(ddb.rows.find((r) => r.definitionId === 406).quantity, 2000);
  const bolts = { _id: 'c1', name: 'Crossbow Bolt', type: 'consumable', system: { quantity: 40, price: { value: 5, denomination: 'cp' } } };
  await engine.run(planCreate(bolts, CHAR, { definition: BOLTS }).op);
  assert.equal(calls.filter((c) => c.op === 'add').at(-1).payload.equipment[0].quantity, 2, 'two bundles of 20');
  assert.equal(ddb.rows.find((r) => r.definitionId === 3).quantity, 40);
  assert.equal(engine.ids.stackOf('c1'), null);
});

test('engine add to the party: campaign container; custom items carry partyId; verified with partyRead', async () => {
  const { engine, writes, calls, ddb } = fakeDeps();
  await engine.run(addOp(PARTY));
  assert.deepEqual(writes()[0].payload.equipment[0], { entityId: 3, entityTypeId: 20, quantity: 2, containerEntityId: 999, containerEntityTypeId: ENTITY_TYPES.CAMPAIGN });
  await engine.run(planCreate(rope, PARTY, { definition: null }).op);
  assert.equal(writes()[1].op, 'customItem');
  assert.equal(writes()[1].payload.partyId, 999);
  assert.equal(calls.filter((c) => c.op === 'read').length, 0, 'never the character read for the party');
  assert.ok(calls.some((c) => c.op === 'partyRead' && c.payload.campaignId === 999));
  assert.equal(ddb.party.rows.length, 2);
});

test('engine quantity in delta mode keeps what a player changed on D&D Beyond', async () => {
  const { engine, writes, store, ddb } = fakeDeps({ rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 1 }] });
  store.set('i1', 77);
  // Foundry 2 -> 5 (+3) while the player had used one on D&D Beyond (2 -> 1)
  await engine.run({ kind: 'quantity', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 5, delta: 3 });
  assert.deepEqual(writes().at(-1), { characterId: 111, op: 'quantity', payload: { id: 77, quantity: 4 } });
  assert.equal(ddb.rows[0].quantity, 4);
});

test('engine quantity in absolute mode, or without a known delta, sets the Foundry value', async () => {
  for (const [mode, delta] of [['absolute', 3], ['delta', null]]) {
    const { engine, writes, store } = fakeDeps({ rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 1 }], mode });
    store.set('i1', 77);
    await engine.run({ kind: 'quantity', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 5, delta });
    assert.equal(writes().at(-1).payload.quantity, 5, mode);
  }
});

test('engine quantity: delta to 0 on D&D Beyond removes the row', async () => {
  const { engine, writes, store, ddb } = fakeDeps({ rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 1 }] });
  store.set('i1', 77);
  await engine.run({ kind: 'quantity', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 1, delta: -2 });
  assert.equal(writes().at(-1).op, 'remove');
  assert.equal(ddb.rows.length, 0);
});

test('engine quantity on an unlinked item links it by definition first', async () => {
  const { engine, store } = fakeDeps({ rows: [{ id: 41, definitionId: 3, name: 'Rope, Hempen', quantity: 2 }] });
  await engine.run({ kind: 'quantity', itemId: 'i1', name: 'Rope, Hempen', characterId: 111, scope: 'character', quantity: 3, delta: 1, previousQuantity: 2, ref: { definitionId: 3, name: 'Rope, Hempen' } });
  assert.equal(store.get('i1'), 41);
});

test('engine quantity on an item not on D&D Beyond adds it (delta mode)', async () => {
  const { engine, writes } = fakeDeps({ planAdd: addOp() });
  await engine.run({ kind: 'quantity', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 3, delta: 1, ref: { name: 'Nope' } });
  assert.equal(writes()[0].op, 'add');
});

test('engine remove: only the stack that left; extra on D&D Beyond stays', async () => {
  const { engine, writes, store, ddb } = fakeDeps({ rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 5 }] });
  store.set('i1', 77);
  await engine.run({ kind: 'remove', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 2 });
  assert.deepEqual(writes().at(-1), { characterId: 111, op: 'quantity', payload: { id: 77, quantity: 3 } });
  assert.equal(ddb.rows[0].quantity, 3);
});

test('engine remove: whole row; already gone is fine; known-missing never links by name', async () => {
  const a = fakeDeps({ rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 2 }] });
  a.store.set('i1', 77);
  await a.engine.run({ kind: 'remove', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 2 });
  assert.equal(a.ddb.rows.length, 0);

  const b = fakeDeps({ rows: [] });
  b.store.set('i1', 77); // stored id, but the player already deleted it on D&D Beyond
  await b.engine.run({ kind: 'remove', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 2 });
  assert.equal(b.writes().length, 0);

  const c = fakeDeps({ rows: [{ id: 50, definitionId: 3, name: 'Rope', quantity: 2 }] });
  c.missing.add('i1'); // this item never got a row; the Rope row is someone else's
  await c.engine.run({ kind: 'remove', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 2, ref: { definitionId: 3, name: 'Rope' } });
  assert.equal(c.writes().length, 0);
  assert.equal(c.ddb.rows.length, 1);
});

test('engine remove on the party uses the stored id only', async () => {
  const { engine, calls, store } = fakeDeps();
  await engine.run({ kind: 'remove', itemId: 'p1', name: 'Rope', characterId: 111, scope: 'party', quantity: 1 });
  assert.equal(calls.length, 0, 'unknown party row: nothing to do, no read');
  store.set('p1', 9);
  await engine.run({ kind: 'remove', itemId: 'p1', name: 'Rope', characterId: 111, scope: 'party', quantity: 1 });
  assert.deepEqual(calls.map((c) => c.op), ['remove']);
});

test('engine add to the party without a row id: the row is found by reading the party, never a copied stale id', async () => {
  // Item Piles copies flags: the trinket moved to the party still carries the character's old row id.
  const { engine, calls, store, ddb } = fakeDeps();
  store.set('i1', 1029);
  engine.client.call = ((orig) => async (cid, op, payload) => {
    const r = await orig(cid, op, payload);
    return op === 'add' ? { success: true, data: {} } : r;
  })(engine.client.call);
  await engine.run(addOp(PARTY));
  const row = ddb.party.rows[0].id;
  assert.equal(store.get('i1'), row, 'linked to the new party row, not 1029');
  await engine.run({ kind: 'remove', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'party', container: PARTY.container, quantity: 2 });
  assert.deepEqual(calls.filter((c) => c.op === 'remove').map((c) => c.payload.id), [row]);
  assert.equal(ddb.party.rows.length, 0);
});

test('engine: a party custom item is deleted through the carrier it was created with, also after the carrier changed', async () => {
  const { engine, calls, ddb } = fakeDeps();
  await engine.run(planCreate({ _id: 'b1', name: 'Bonegrinder Bell', type: 'loot', system: { quantity: 1 } }, PARTY, { definition: null }).op);
  const row = ddb.party.rows[0];
  row.customItemId = 3900; // what a party read shows for it
  const newCarrier = { ...PARTY, characterId: 222 };
  await engine.run({ kind: 'remove', itemId: 'b1', name: 'Bonegrinder Bell', characterId: newCarrier.characterId, scope: 'party', container: newCarrier.container, quantity: 1 });
  const del = calls.find((c) => c.op === 'customItemRemove');
  assert.equal(del.characterId, 111, 'the custom item lives on the old carrier');
  assert.equal(del.payload.partyId, 999);
});

test('engine: an older proxy without partyRead -> the party is written without reading, with one warning', async () => {
  const { engine, writes, logs, ddb } = fakeDeps({ responses: { partyRead: () => ({ success: false, message: 'Unknown inventory operation "partyRead"' }) } });
  await engine.run(addOp(PARTY));
  await engine.run({ kind: 'currency', characterId: 111, scope: 'party', destination: { id: 999, typeId: ENTITY_TYPES.CAMPAIGN }, coins: { cp: 0, sp: 0, ep: 0, gp: 7, pp: 0 }, delta: { gp: 7 } });
  assert.deepEqual(writes().map((w) => w.op), ['add', 'currency']);
  assert.equal(ddb.party.currencies.gp, 7, 'absolute, as before partyRead');
  assert.equal(logs.filter(([l, m]) => l === 'warn' && /partyRead/.test(m)).length, 1);
});

test('engine: an old party op without its campaign falls back to not reading (and warns on remove)', async () => {
  const { engine, calls, logs } = fakeDeps();
  await engine.run({ kind: 'remove', itemId: 'p9', name: 'Rope', characterId: 111, scope: 'party', quantity: 1 });
  assert.equal(calls.length, 0);
  assert.ok(logs.some(([l, m]) => l === 'warn' && /left the party/.test(m)));
});

test('engine remove of a custom item deletes the custom item (CUSTOM_ITEM_DESTROY), not just its row', async () => {
  const { engine, writes, store } = fakeDeps({ rows: [{ id: 77, definitionId: 0, customItemId: 3700, name: 'Bell', quantity: 1 }] });
  store.set('c1', 77);
  await engine.run({ kind: 'remove', itemId: 'c1', name: 'Bell', characterId: 111, scope: 'character', quantity: 1 });
  assert.deepEqual(writes().map((w) => [w.op, w.payload]), [['customItemRemove', { id: 3700, mappingId: 77 }]]);
  // party: read with partyRead; the custom id stored at add time is used, with partyId
  const p = fakeDeps();
  p.ddb.party.rows.push({ id: 88, definitionId: 0, customItemId: null, name: 'Bell', quantity: 1 });
  p.store.set('c2', 88);
  await p.engine.ids.setCustom('c2', 3800);
  await p.engine.run({ kind: 'remove', itemId: 'c2', name: 'Bell', characterId: 111, scope: 'party', quantity: 1, container: PARTY.container });
  assert.deepEqual(p.writes().map((w) => [w.op, w.payload]), [['customItemRemove', { id: 3800, mappingId: 88, partyId: 999 }]]);
});

test('engine remove: an ordinary row with definitionId 0 (as D&D Beyond sends it) is removed as a row', async () => {
  const { engine, writes, store } = fakeDeps({ rows: [{ id: 810, definitionId: 0, customItemId: null, definition: { id: 437, name: 'Torch' }, name: 'Torch', quantity: 2 }] });
  store.set('t1', 810);
  await engine.run({ kind: 'remove', itemId: 't1', name: 'Torch', characterId: 111, scope: 'character', quantity: 2 });
  assert.deepEqual(writes().map((w) => w.op), ['remove']);
});

test('engine currency: delta applied to D&D Beyond coins, never below 0; the party too (read with partyRead)', async () => {
  const { engine, writes, ddb } = fakeDeps({ currencies: { cp: 0, sp: 0, ep: 0, gp: 3, pp: 0 } });
  // Foundry 10 -> 5 gp (-5), but the player spent 7 on D&D Beyond already (3 left)
  await engine.run({ kind: 'currency', characterId: 111, scope: 'character', destination: { id: 111, typeId: ENTITY_TYPES.CHARACTER }, coins: { cp: 0, sp: 0, ep: 0, gp: 5, pp: 0 }, delta: { cp: 0, sp: 0, ep: 0, gp: -5, pp: 0 } });
  assert.equal(ddb.currencies.gp, 0);
  // A player moved 3 gp into the party on D&D Beyond; Foundry's party then gets 7 more.
  const p = fakeDeps();
  p.ddb.party.currencies.gp = 3;
  await p.engine.run({ kind: 'currency', characterId: 111, scope: 'party', destination: { id: 999, typeId: ENTITY_TYPES.CAMPAIGN }, coins: { cp: 0, sp: 0, ep: 0, gp: 7, pp: 0 }, delta: { gp: 7 } });
  assert.equal(p.ddb.party.currencies.gp, 10, "the player's 3 gp are kept");
  assert.equal(p.ddb.currencies.gp, 10, 'the character purse is untouched');
  assert.ok(writes().length === 1);
});

test('engine verify catches a write D&D Beyond did not apply', async () => {
  const { engine, store } = fakeDeps({
    rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 1 }],
    responses: { quantity: () => ({ success: true, data: {} }) } // accepted but ignored
  });
  store.set('i1', 77);
  await assert.rejects(
    engine.run({ kind: 'quantity', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', quantity: 4, delta: 3 }),
    /Verify failed: Rope quantity is 1/
  );
});

test('engine retries transient failures, not rejections', async () => {
  let n = 0;
  const flaky = fakeDeps({ responses: { add: () => (n++ < 2 ? { success: false, ddbStatus: 503, message: 'busy' } : null) } });
  await flaky.engine.run(addOp());
  assert.equal(flaky.calls.filter((c) => c.op === 'add').length, 3);

  let m = 0;
  const rejected = fakeDeps({ responses: { add: () => (m++, { success: false, ddbStatus: 400, message: 'Bad Request' }) } });
  await assert.rejects(rejected.engine.run(addOp()), (err) => err.ddbStatus === 400 && !err.transient);
  assert.equal(m, 1);

  const down = fakeDeps();
  let k = 0;
  down.engine.client.call = async () => {
    k++;
    throw new Error('fetch failed');
  };
  await assert.rejects(down.engine.run(addOp()), (err) => err.transient);
  assert.equal(k, 3);
});

test('engine dry run never writes (reads are allowed)', async () => {
  const { engine, writes, logs } = fakeDeps({ dry: true, rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 1 }] });
  await engine.run(addOp());
  await engine.run({ kind: 'quantity', itemId: 'x', name: 'Rope', characterId: 111, scope: 'character', quantity: 3, delta: 1, ref: { definitionId: 3 } });
  await engine.run({ kind: 'currency', characterId: 111, scope: 'character', destination: { id: 111, typeId: ENTITY_TYPES.CHARACTER }, coins: { gp: 1 }, delta: { gp: 1 } });
  assert.equal(writes().length, 0);
  assert.ok(logs.filter(([, m]) => m.startsWith('[dry-run]')).length >= 3);
});

test('engine equipped: skips when unchanged, verifies otherwise', async () => {
  const { engine, writes, store } = fakeDeps({ rows: [{ id: 77, definitionId: 3, name: 'Rope', quantity: 1, equipped: true }] });
  store.set('i1', 77);
  await engine.run({ kind: 'equipped', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', value: true });
  assert.equal(writes().length, 0);
  await engine.run({ kind: 'equipped', itemId: 'i1', name: 'Rope', characterId: 111, scope: 'character', value: false });
  assert.deepEqual(writes()[0].payload, { id: 77, value: false });
});

test('addedRows tolerates both wrapper shapes', () => {
  assert.equal(addedRows({ data: { addItems: [{ id: 1 }] } }).length, 1);
  assert.equal(addedRows({ success: true }).length, 0);
});

// --- client ----------------------------------------------------------------
test('ProxyClient posts to /proxy/inventory and needs a URL and a cobalt', async () => {
  const sent = [];
  const c = new ProxyClient({
    proxyUrl: () => 'https://proxy.example/',
    cobaltFor: (id) => (id === 1 ? 'COB' : ''),
    fetch: async (url, init) => {
      sent.push([url, JSON.parse(init.body)]);
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    }
  });
  await c.call(1, 'quantity', { id: 2, quantity: 3 });
  assert.deepEqual(sent[0], ['https://proxy.example/proxy/inventory', { cobalt: 'COB', characterId: 1, op: 'quantity', payload: { id: 2, quantity: 3 } }]);
  await assert.rejects(c.call(2, 'read'), /No cobalt/);
  await assert.rejects(new ProxyClient({ proxyUrl: () => '', cobaltFor: () => 'x', fetch: async () => {} }).call(1, 'read'), /No proxy URL/);
});

test('ProxyClient marks a non-2xx answer as failed and times out', async () => {
  const c = new ProxyClient({
    proxyUrl: () => 'http://p',
    cobaltFor: () => 'x',
    fetch: async () => ({ ok: false, status: 502, json: async () => ({ message: 'bad gateway' }) })
  });
  assert.equal((await c.call(1, 'read')).success, false);
  const slow = new ProxyClient({
    proxyUrl: () => 'http://p',
    cobaltFor: () => 'x',
    timeoutMs: 20,
    fetch: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
  });
  await assert.rejects(slow.call(1, 'read'), /timed out/);
});

test('plainDescription leaves out Foundry secret sections (DM notes)', () => {
  const plain = plainDescription;
  // Different attribute orders.
  assert.equal(plain('<section class="secret" id="secret-a"><p>DM note</p></section><p>A brass bird.</p>'), 'A brass bird.');
  assert.equal(plain('<p>A club.</p><section id="secret-b" class="secret"><p>note</p></section>'), 'A club.');
  assert.equal(plain("<p>a</p><SECTION style='x' class='note secret'>hidden</SECTION><p>b</p>"), 'a\n\nb');
  // Several sections, and elements of the same kind inside one.
  assert.equal(plain('<section class="secret">x</section>a<section class="secret">y</section>'), 'a');
  assert.equal(plain('<section class="secret">x<section>y</section>z</section>a'), 'a');
  // A ">" inside an attribute or a comment does not end the hiding.
  assert.equal(plain('<section title="a > b" class="secret">x</section>a'), 'a');
  assert.equal(plain('a<!-- <b>note</b> hidden -->b'), 'ab');
  // Broken HTML hides too much rather than too little.
  assert.equal(plain('<p>a</p><section class="secret">x<p>y</p>'), 'a');
  // Revealed to the players in Foundry: sent, but a hidden one inside it is not.
  assert.equal(plain('<section class="secret revealed">x<section class="secret">y</section></section>'), 'x');
  // An ordinary section, or a class that only contains the word, stays.
  assert.equal(plain('<section class="secretary">a</section><section>b</section>'), 'ab');
});

test('planCreate: a custom item never carries the DM notes, for a character or the party', () => {
  const item = { _id: 'i9', name: 'Test Dagger', type: 'weapon', system: { quantity: 1, description: { value: '<section id="s" class="secret"><p>hidden bonus</p></section><p>A plain blade.</p>' } } };
  for (const kind of ['character', 'party']) {
    const { op } = planCreate(item, { kind, characterId: 1, container: { id: 1, typeId: 1 } }, { definition: null });
    assert.equal(op.custom.description, 'A plain blade.');
    assert.ok(!JSON.stringify(op).includes('hidden bonus'));
  }
  const unidentified = { ...item, system: { ...item.system, identified: false, unidentified: { name: 'Dagger', description: 'Dull.<section class="secret">Cursed</section>' } } };
  assert.equal(planCreate(unidentified, { kind: 'character', characterId: 1 }, { definition: null }).op.custom.description, 'Dull.');
});
