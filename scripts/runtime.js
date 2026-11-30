/**
 * DDB Inventory Sync — runtime (everything but the bootstrap in main.js).
 *
 * Loaded by main.js on ready, either from this file or, in dev mode, as a
 * bundle from the local dev server, and re-loadable in place: start()
 * registers every hook through `on()` and the returned stop() removes them,
 * so a new build can replace the running one without reloading Foundry.
 * Each load is a fresh module instance with its own queue and snapshots;
 * row ids live in item flags and survive.
 *
 *
 * Listens to core document hooks rather than Item Piles' own hooks: a
 * merchant purchase, a loot pile "take", a trade and a GM drag all end as
 * createItem / updateItem / deleteItem / updateActor on the receiving actor,
 * so one listener covers Item Piles, other merchant sheets and manual edits.
 * Only the active GM client acts, so each change is sent once.
 *
 * The GM client keeps a snapshot of every synced item's quantity and every
 * synced actor's coins, so it knows the delta of a change even when a player
 * client made it (preUpdate hooks run only on the client that changes).
 */
import { MODULE_ID, SKIP_OPTION } from './core/constants.js';
import { buildIndex, matchDefinition, normalizeName } from './core/matcher.js';
import { SenderLease } from './core/lease.js';
import {
  coalesceKey,
  mergeOps,
  isForeignCurrencyUpdate,
  isForeignItemUpdate,
  isPhysical,
  planCreate,
  planCurrency,
  planDelete,
  planUpdate,
  quantityOf,
  unitFactor
} from './core/planner.js';
import { SyncQueue } from './core/queue.js';
import { SyncEngine } from './core/engine.js';
import { invertMapping, resolveTarget } from './core/targets.js';
import { ProxyClient } from './core/client.js';
import { linkRows, linkStacks, looksLikeImport } from './core/linker.js';
import { runDiagnostics, runSelfTest, renderReport } from './core/selftest.js';
import { runScenarios, TEST_NAMES } from './core/scenarios.js';
import { registerSettings, setting, foreignSetting } from './settings.js';

const LOG_SIZE = 300;
const BATCH_MS = 300;
const syncLog = [];

function log(level, message, op) {
  const entry = { at: new Date().toISOString(), level, message, characterId: op?.characterId ?? null };
  syncLog.push(entry);
  if (syncLog.length > LOG_SIZE) syncLog.shift();
  if (level === 'debug' && !setting('debug')) return;
  (console[level] ?? console.log)(`${MODULE_ID} | ${message}`);
}

let paused = false;
const isActiveGM = () => !!game.users.activeGM?.isSelf;
// The same GM user can be connected from several tabs or devices, each the "active GM":
// a lease on the GM user's flags picks the one that sends. The session survives a hot reload.
const moduleEntryRef = () => game.modules.get(MODULE_ID) ?? {};
// sessionStorage: the same tab keeps its session through a page reload (an unload cannot
// release the lease in time, so a new id would wait out the old lease), another tab gets its own.
const newSessionId = () => foundry.utils?.randomID?.() ?? Math.random().toString(36).slice(2, 18);
const senderSession = (moduleEntryRef().senderSession ??= (() => {
  const key = `${MODULE_ID}.senderSession`;
  try {
    let id = globalThis.sessionStorage?.getItem(key);
    if (!id) {
      id = newSessionId();
      globalThis.sessionStorage?.setItem(key, id);
    }
    return id;
  } catch {
    return newSessionId();
  }
})());
const canLease = () => typeof game.user?.setFlag === 'function' && typeof game.user?.getFlag === 'function';
const lease = new SenderLease({
  session: senderSession,
  read: () => game.user?.getFlag?.(MODULE_ID, 'sender') ?? null,
  write: (l) => game.user.setFlag(MODULE_ID, 'sender', l)
});
const isSender = () => !canLease() || lease.holds();
const enabled = () => setting('enabled') && isActiveGM() && isSender() && !paused;
const skipped = (options) => !!options?.[SKIP_OPTION]?.skip;

function partyConfig() {
  return {
    // The bare id or the UUID Foundry copies ("Actor.<id>").
    actorId: String(setting('partyActorId') ?? '').trim().replace(/^Actor\./, '') || null,
    campaignId: setting('partyCampaignId') || foreignSetting('ddb-sync', 'campaignId') || null,
    carrierCharacterId: setting('partyCarrierCharacterId') || null
  };
}

function actorToDdb() {
  return invertMapping(foreignSetting('ddb-sync', 'characterMapping'));
}

function targetFor(actor) {
  if (!actor || actor.documentName !== 'Actor') return null;
  // An unlinked token's synthetic actor shares its base actor's id; its items are not the PC's.
  if (actor.isToken && !actor.token?.actorLink) return null;
  return resolveTarget(actor.toObject(false), { moduleId: MODULE_ID, actorToDdb: actorToDdb(), party: partyConfig() });
}

function cobaltFor(characterId) {
  return (
    setting('characterCobalts')?.[String(characterId)] ||
    setting('cobalt') ||
    foreignSetting('ddb-sync', 'cobaltCookie') ||
    ''
  );
}

const client = new ProxyClient({
  proxyUrl: () => setting('proxyUrl') || foreignSetting('ddb-sync', 'proxyUrl') || '',
  cobaltFor
});

// --- Row ids: Foundry item uuid -> D&D Beyond inventory row ---------------------
const memory = new Map(); // uuid -> { ddbId } | null (null: known to have no row yet)
const customMemory = new Map(); // uuid -> customItems id | null (null: a copy's flag is not its own)
const carrierMemory = new Map(); // uuid -> carrier character id a party custom item was created through
// uuid -> how D&D Beyond counts the item: { rows, definition } (one row per copy) or { factor } (bundles) | null
const stackMemory = new Map();
const stackFlag = (item) => {
  const s = item?.getFlag?.(MODULE_ID, 'stack');
  return s && (Array.isArray(s.rows) || Number.isInteger(s.factor)) ? s : null;
};
const storedId = (item) => item?.getFlag?.(MODULE_ID, 'ddbId') ?? item?.flags?.ddbimporter?.id ?? null;
const ids = {
  get(uuid) {
    if (memory.has(uuid)) return memory.get(uuid);
    const ddbId = storedId(fromUuidSync(uuid));
    return ddbId ? { ddbId } : null;
  },
  async set(uuid, ddbId) {
    memory.set(uuid, { ddbId });
    const item = fromUuidSync(uuid);
    if (item) await item.update({ [`flags.${MODULE_ID}.ddbId`]: ddbId }, { [SKIP_OPTION]: { skip: true } });
  },
  forget(uuid) {
    memory.set(uuid, null);
  },
  release(uuid) {
    memory.delete(uuid);
  },
  /** No known row: forget it and clear the stored flags (0, so DDB Importer's id is not used either). */
  async unlink(uuid) {
    memory.delete(uuid);
    customMemory.set(uuid, null);
    carrierMemory.set(uuid, null);
    stackMemory.set(uuid, null);
    const item = fromUuidSync(uuid);
    if (item && (storedId(item) || item.getFlag?.(MODULE_ID, 'ddbCustomId') || item.getFlag?.(MODULE_ID, 'ddbCustomCarrier') || stackFlag(item))) {
      await item.update({ [`flags.${MODULE_ID}.ddbId`]: 0, [`flags.${MODULE_ID}.ddbCustomId`]: 0, [`flags.${MODULE_ID}.ddbCustomCarrier`]: 0, [`flags.${MODULE_ID}.stack`]: null }, { [SKIP_OPTION]: { skip: true } });
    }
  },
  /** A custom item's id in D&D Beyond's customItems (needed to delete it). */
  customOf(uuid) {
    if (customMemory.has(uuid)) return customMemory.get(uuid);
    return fromUuidSync(uuid)?.getFlag?.(MODULE_ID, 'ddbCustomId') || null;
  },
  async setCustom(uuid, customId, carrier = null) {
    customMemory.set(uuid, customId || null);
    carrierMemory.set(uuid, carrier || null);
    const item = fromUuidSync(uuid);
    if (item) await item.update({ [`flags.${MODULE_ID}.ddbCustomId`]: customId || 0, [`flags.${MODULE_ID}.ddbCustomCarrier`]: carrier || 0 }, { [SKIP_OPTION]: { skip: true } });
  },
  customCarrierOf(uuid) {
    if (carrierMemory.has(uuid)) return carrierMemory.get(uuid);
    return fromUuidSync(uuid)?.getFlag?.(MODULE_ID, 'ddbCustomCarrier') || null;
  },
  /** How D&D Beyond counts this item: { rows: [row ids], definition } or { factor }; null for a plain stack. */
  stackOf(uuid) {
    if (stackMemory.has(uuid)) return stackMemory.get(uuid);
    return stackFlag(fromUuidSync(uuid));
  },
  async setStack(uuid, stack) {
    stackMemory.set(uuid, stack ?? null);
    const item = fromUuidSync(uuid);
    if (item) await item.update({ [`flags.${MODULE_ID}.stack`]: stack ?? null }, { [SKIP_OPTION]: { skip: true } });
  },
  knownMissing(uuid) {
    return memory.has(uuid) && memory.get(uuid) === null;
  },
  /** Is this row already owned by another item synced to the same character? */
  isClaimed(ddbId, op) {
    for (const [uuid, ref] of memory) if (uuid !== op.itemId && ref?.ddbId === ddbId) return true;
    for (const [uuid, s] of stackMemory) if (uuid !== op.itemId && s?.rows?.includes(ddbId)) return true;
    for (const actor of game.actors) {
      if (targetFor(actor)?.characterId !== op.characterId) continue;
      for (const item of actor.items) {
        if (item.uuid === op.itemId) continue;
        if (!memory.has(item.uuid) && storedId(item) === ddbId) return true;
        if (!stackMemory.has(item.uuid) && stackFlag(item)?.rows?.includes(ddbId)) return true;
      }
    }
    return false;
  }
};

// --- Item definitions (name -> D&D Beyond definition), loaded once per session ---
let indexPromise = null;
function definitionIndex(characterId) {
  indexPromise ??= client.items(characterId, partyConfig().campaignId).then((defs) => {
    if (!defs.length) throw new Error('D&D Beyond returned no item definitions (proxy, cobalt or campaign?)');
    log('info', `Loaded ${defs.length} D&D Beyond item definitions`);
    return buildIndex(defs);
  });
  // A failure is not cached: the next add tries again instead of turning everything into custom items.
  indexPromise.catch(() => (indexPromise = null));
  return indexPromise;
}

/** Items created this session whose add has not been planned yet. */
const pendingCreates = new Set();

/** Plan an add from the item as it is now (used when the queue reaches it). */
async function planAddFor(uuid) {
  pendingCreates.delete(uuid);
  const item = fromUuidSync(uuid);
  if (!item) return null; // gone before its turn
  const target = targetFor(item.parent);
  if (!target) return null;
  const itemData = item.toObject(false);
  let definition = matchDefinition(itemData, null, MODULE_ID);
  if (!definition) definition = matchDefinition(itemData, await definitionIndex(target.characterId), MODULE_ID);
  else {
    // Matched by a flag: the catalog still says how D&D Beyond stacks it (one row per copy, bundles).
    const index = await definitionIndex(target.characterId).catch(() => null);
    if (index) definition = matchDefinition(itemData, index, MODULE_ID);
  }
  // For a bundle item: how many the compendium item it came from holds (pieces or bags?).
  let sourceQuantity = null;
  const sourceUuid = itemData._stats?.compendiumSource ?? itemData.flags?.core?.sourceId ?? null;
  if ((definition?.bundleSize ?? 1) > 1 && sourceUuid && typeof fromUuid === 'function') {
    const source = await fromUuid(sourceUuid).catch(() => null);
    sourceQuantity = Number(source?.system?.quantity) || null;
  }
  const { op, reason, unmatched } = planCreate(itemData, target, { definition, unmatched: setting('unmatched'), syncEquipped: setting('syncEquipped'), sourceQuantity });
  if (!op) {
    log(unmatched ? 'warn' : 'debug', `${item.name}: ${reason}`);
    if (unmatched && setting('notifyFailures')) ui.notifications.warn(`D&D Beyond sync: ${reason} — not sent`);
    return null;
  }
  return { ...op, itemId: uuid };
}

const engine = new SyncEngine({
  client,
  ids,
  planAddFor,
  log,
  dryRun: () => setting('dryRun'),
  mode: () => setting('currencyMode'),
  verify: () => setting('verifyWrites'),
  onPartyCoins: async (coins) => {
    if (setting('pullPartyCoins') === 'always') await setPartyActorCoins(coins);
  }
});

/** Put D&D Beyond's party purse on the Foundry party actor, without sending it back. */
async function setPartyActorCoins(coins) {
  const actor = game.actors.get(partyConfig().actorId);
  if (!actor || !coins) return null;
  const now = actor.system?.currency ?? {};
  const next = Object.fromEntries(['cp', 'sp', 'ep', 'gp', 'pp'].map((c) => [c, Math.max(0, Math.floor(Number(coins[c]) || 0))]));
  if (Object.keys(next).every((c) => (Number(now[c]) || 0) === next[c])) return next;
  await actor.update({ system: { currency: next } }, { [SKIP_OPTION]: { skip: true } });
  log('info', `Party purse from D&D Beyond: ${Object.entries(next).filter(([, n]) => n).map(([c, n]) => `${n} ${c}`).join(', ') || 'empty'}`);
  return next;
}
// --- The queue survives a page reload (this browser): localStorage, one key per world ---
const queueKey = () => `${MODULE_ID}.queue.${game.world?.id ?? 'world'}`;
function saveQueue() {
  if (!isSender()) return; // another tab of this GM owns the stored queue
  try {
    const snap = queue.snapshot();
    if (!snap.running.length && !snap.pending.length && !snap.failed.length) globalThis.localStorage?.removeItem(queueKey());
    else globalThis.localStorage?.setItem(queueKey(), JSON.stringify(snap));
  } catch {
    /* private window, storage full: best effort */
  }
}
function loadQueue() {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(queueKey()) ?? 'null');
  } catch {
    return null;
  }
}
/** Give the ops a reload left behind their item memory back (a deleted item is gone from Foundry). */
function seedMemory(op) {
  const s = op?.snapshot;
  if (!s || !op.itemId) return;
  if (!memory.has(op.itemId)) memory.set(op.itemId, s.ddbId ? { ddbId: s.ddbId } : null);
  if (!customMemory.has(op.itemId)) customMemory.set(op.itemId, s.customId ?? null);
  if (!carrierMemory.has(op.itemId)) carrierMemory.set(op.itemId, s.carrier ?? null);
  if (!stackMemory.has(op.itemId)) stackMemory.set(op.itemId, s.stack ?? null);
}

const queue = new SyncQueue((op) => engine.run(op), {
  coalesceKey,
  merge: mergeOps,
  onChange: () => saveQueue(),
  onError(op, err) {
    log('error', `${op.kind} ${op.name ?? ''} failed: ${err.message}`, op);
    if (setting('notifyFailures')) {
      ui.notifications.error(`D&D Beyond sync: ${op.kind} ${op.name ?? ''} failed — ${err.message}. Retry with the module API (retryFailed).`);
    }
  }
});

// --- Snapshots: quantities and coins as the GM client last saw them -------------
const quantities = new Map(); // item uuid -> quantity
const purses = new Map(); // actor uuid -> currency
function snapshotActor(actor) {
  if (!targetFor(actor)) return;
  purses.set(actor.uuid, { ...(actor.system?.currency ?? {}) });
  for (const item of actor.items) if (isPhysical(item)) quantities.set(item.uuid, quantityOf(item));
}

// --- Batching: tells a character import (DDB Importer) apart from loot ----------
const batches = new Map(); // `${kind}:${actorUuid}` -> { entries, timer }
function batch(kind, actor, data, send, onSkip = () => {}) {
  const key = `${kind}:${actor.uuid}`;
  let b = batches.get(key);
  if (!b) batches.set(key, (b = { entries: [], timer: null }));
  b.entries.push({ data, send, onSkip }); // each entry keeps its own callbacks
  clearTimeout(b.timer);
  b.timer = setTimeout(async () => {
    batches.delete(key);
    const data = b.entries.map((e) => e.data);
    const limit = setting('importBurstLimit');
    let isImport = looksLikeImport(data, limit);
    if (isImport) {
      // A trade between two players also carries DDB Importer row ids, but another character's:
      // new items whose ids are not rows of this character, or removed items whose ids now sit on
      // another actor, are a trade. If D&D Beyond cannot be read, it stays an import (never risk
      // sending an import's deletes).
      const owns = await ownedIds(kind, actor, data).catch(() => null);
      if (owns) isImport = looksLikeImport(data, limit, { owns });
    }
    if (isImport) {
      log('warn', `Skipped ${b.entries.length} ${kind === 'create' ? 'new' : 'removed'} items on ${actor.name}: looks like a character import`);
      for (const e of b.entries) e.onSkip();
      return;
    }
    for (const e of b.entries) e.send();
  }, BATCH_MS);
}

/** For the import guard: which DDB Importer ids in a burst are this actor's own. */
async function ownedIds(kind, actor, data) {
  if (kind === 'create') {
    const target = targetFor(actor);
    if (!target) return null;
    const read = await engine._read({ characterId: target.characterId, scope: target.kind, container: target.container });
    const rows = new Set(read.inventory.map((r) => r.id));
    return (id) => rows.has(id);
  }
  const elsewhere = new Set();
  for (const other of game.actors) {
    if (other.id === actor.id) continue;
    for (const item of other.items) {
      const id = item.flags?.ddbimporter?.id;
      if (Number.isInteger(id) && id > 0) elsewhere.add(id);
    }
  }
  return (id) => !elsewhere.has(id);
}

const hookIds = [];
const on = (name, fn) => hookIds.push([name, Hooks.on(name, fn)]);

function registerHooks() {
  on('createItem', (item, options) => {
    if (!isPhysical(item) || !targetFor(item.parent)) return;
    quantities.set(item.uuid, quantityOf(item));
    if (!enabled() || skipped(options)) return;
    const target = targetFor(item.parent);
    // A copy made by a transfer carries the source's row id (and custom item id); it gets its own.
    memory.set(item.uuid, null);
    customMemory.set(item.uuid, null);
    carrierMemory.set(item.uuid, null);
    stackMemory.set(item.uuid, null);
    pendingCreates.add(item.uuid);
    batch(
      'create',
      item.parent,
      item.toObject(false),
      async () => {
        // Clear the copied ids on the item itself, so they do not come back after a reload
        // (an add that failed, or dry run); it stays known to have no row of its own yet.
        if (item.getFlag?.(MODULE_ID, 'ddbId') || item.getFlag?.(MODULE_ID, 'ddbCustomId') || stackFlag(item)) {
          await ids.unlink(item.uuid).catch(() => {});
          memory.set(item.uuid, null);
        }
        queue.push({ kind: 'planAdd', itemId: item.uuid, name: item.name, characterId: target.characterId, scope: target.kind });
      },
      () => {
        // An imported item already has its D&D Beyond row: keep the id it carries.
        pendingCreates.delete(item.uuid);
        memory.delete(item.uuid);
        stackMemory.delete(item.uuid);
      }
    );
  });

  on('updateItem', (item, changes, options) => {
    if (!isPhysical(item)) return;
    const target = targetFor(item.parent);
    if (!target) return;
    const previousQuantity = quantities.has(item.uuid) ? quantities.get(item.uuid) : null;
    quantities.set(item.uuid, quantityOf(item));
    if (!enabled() || skipped(options)) return;
    if (isForeignItemUpdate(changes)) {
      log('debug', `${item.name}: update with non-inventory fields (an import?) not sent`);
      return;
    }
    // Its add is still waiting and will send the stack as it is then.
    if (pendingCreates.has(item.uuid)) return;
    const ops = planUpdate(item.toObject(false), changes, target, {
      syncEquipped: setting('syncEquipped'),
      previousQuantity,
      moduleId: MODULE_ID
    });
    for (const op of ops) queue.push({ ...op, itemId: item.uuid });
  });

  on('deleteItem', (item, options) => {
    if (!isPhysical(item)) return;
    const target = targetFor(item.parent);
    if (!target) return;
    const previousQuantity = quantities.get(item.uuid);
    quantities.delete(item.uuid);
    if (pendingCreates.delete(item.uuid)) return; // created and removed before its add was sent
    if (!enabled() || skipped(options)) return;
    const op = planDelete(item.toObject(false), target, { moduleId: MODULE_ID });
    if (!op) return;
    if (previousQuantity) op.quantity = previousQuantity;
    // Resolve the row now: the item is gone by the time the queue reaches it.
    if (!memory.has(item.uuid)) {
      const ddbId = storedId(item);
      memory.set(item.uuid, ddbId ? { ddbId } : null);
    }
    if (!customMemory.has(item.uuid)) customMemory.set(item.uuid, item.getFlag?.(MODULE_ID, 'ddbCustomId') || null);
    if (!stackMemory.has(item.uuid)) stackMemory.set(item.uuid, stackFlag(item));
    if (!carrierMemory.has(item.uuid)) carrierMemory.set(item.uuid, item.getFlag?.(MODULE_ID, 'ddbCustomCarrier') || null);
    // What the removal needs, kept with the op so it survives a reload.
    op.snapshot = { ddbId: memory.get(item.uuid)?.ddbId ?? null, customId: customMemory.get(item.uuid) ?? null, carrier: carrierMemory.get(item.uuid) ?? null, stack: stackMemory.get(item.uuid) ?? null };
    const data = item.toObject(false);
    batch('delete', item.parent, data, () => queue.push({ ...op, itemId: item.uuid }));
  });

  on('updateActor', (actor, changes, options) => {
    const target = targetFor(actor);
    if (!target) return;
    const previous = purses.get(actor.uuid) ?? null;
    purses.set(actor.uuid, { ...(actor.system?.currency ?? {}) });
    if (!enabled() || skipped(options) || !setting('syncCurrency')) return;
    if (isForeignCurrencyUpdate(changes)) {
      if (foundry.utils.hasProperty(changes, 'system.currency')) log('debug', `${actor.name}: coins changed with other data (an import?) not sent`);
      return;
    }
    const op = planCurrency(actor.system?.currency, changes, target, previous, { electrum: setting('useElectrum') !== false });
    if (op) queue.push(op);
  });

  // Snapshot actors that appear mid-session (a new PC, the party actor).
  on('createActor', (actor) => snapshotActor(actor));
}

// --- Public API: game.modules.get('ddb-inventory-sync').api --------------------
const api = {
  get log() {
    return [...syncLog];
  },
  get failed() {
    return [...queue.failed];
  },
  get pending() {
    return queue.size;
  },
  get paused() {
    return paused;
  },
  idle: () => queue.idle(),
  targetFor: (actor) => targetFor(actor),

  /** Stop sending (e.g. while re-importing characters with DDB Importer). Snapshots keep updating. */
  pause() {
    paused = true;
    log('info', 'Paused');
  },
  resume() {
    paused = false;
    log('info', 'Resumed');
  },
  retryFailed() {
    const n = queue.retryFailed();
    log('info', `Retrying ${n} failed operations`);
    return n;
  },
  reloadItems() {
    indexPromise = null;
  },

  /**
   * Delete the custom items the self-test and the scenarios create (by their exact test names only)
   * from a mapped character, the way the sheet does. For cleaning up after a test run.
   */
  async removeTestCustomItems(characterId) {
    const TEST_CUSTOM_NAMES = new Set(['DDB Sync Test Trinket', 'DDB Inventory Sync test']);
    const before = await api.readCharacter(characterId);
    const removed = [];
    for (const c of before.customItems.filter((ci) => TEST_CUSTOM_NAMES.has(ci.name))) {
      const row = before.inventory.find((r) => r.customItemId === c.id);
      await engine._send(before.characterId, 'customItemRemove', { id: c.id, ...(row ? { mappingId: row.id } : {}) });
      removed.push({ customItemId: c.id, name: c.name, row: row?.id ?? null });
    }
    const after = await api.readCharacter(characterId);
    const left = after.customItems.filter((ci) => TEST_CUSTOM_NAMES.has(ci.name)).concat(after.inventory.filter((r) => TEST_CUSTOM_NAMES.has(r.name)));
    if (removed.length) log('info', `Removed test custom items from #${before.characterId}: ${removed.map((r) => `${r.name} (${r.customItemId})`).join(', ')}`);
    return { removed, left };
  },

  /**
   * Remove the given rows from a mapped character, but only rows named like the scenarios' test
   * items (Potion of Healing, Torch, Dagger, …): for leftovers a failed test cleanup reported by id.
   */
  async removeTestRows(characterId, rowIds = []) {
    const before = await api.readCharacter(characterId);
    const out = { removed: [], refused: [] };
    for (const id of rowIds.map(Number)) {
      const row = before.inventory.find((r) => r.id === id);
      if (!row || !TEST_NAMES.has(row.name)) {
        out.refused.push({ id, reason: row ? `"${row.name}" is not a test item` : 'no such row' });
        continue;
      }
      if (Number.isInteger(row.customItemId)) await engine._send(before.characterId, 'customItemRemove', { id: row.customItemId, mappingId: row.id });
      else await engine._send(before.characterId, 'remove', { id: row.id, removeContainerContents: false });
      out.removed.push({ id, name: row.name });
    }
    if (out.removed.length) log('info', `Removed test rows from #${before.characterId}: ${out.removed.map((r) => `${r.name} #${r.id}`).join(', ')}`);
    out.left = (await api.readCharacter(characterId)).inventory.filter((r) => rowIds.map(Number).includes(r.id));
    return out;
  },

  /** Read-only view of a mapped character (or the party carrier) on D&D Beyond. Writes nothing. */
  async readCharacter(characterId) {
    const id = Number(characterId);
    const mapped = game.actors.filter((a) => targetFor(a)?.characterId === id).length > 0;
    if (!mapped) throw new Error(`${characterId} is not a mapped character`);
    const json = await engine._send(id, 'read');
    const d = json?.data ?? {};
    return {
      characterId: id,
      name: d.name ?? null,
      campaignId: d.campaignId ?? null,
      currencies: d.currencies ?? null,
      inventory: (d.inventory ?? []).map((r) => ({ id: r.id, name: r.name, quantity: r.quantity, definitionId: r.definitionId ?? null, customItemId: r.customItemId ?? null, containerEntityId: r.containerEntityId ?? null, equipped: !!r.equipped, isAttuned: !!r.isAttuned })),
      customItems: (d.customItems ?? []).map((c) => ({ id: c.id, name: c.name, quantity: c.quantity }))
    };
  },

  /**
   * Read-only catalog lookup: the D&D Beyond definitions whose name contains each
   * given name (case-insensitive), with how D&D Beyond stacks them. Writes nothing.
   */
  async findDefinitions(characterId, names = [], { homebrew = false, limit = 12 } = {}) {
    const id = Number(characterId);
    if (!game.actors.filter((a) => targetFor(a)?.characterId === id).length) throw new Error(`${characterId} is not a mapped character`);
    const defs = await client.items(id, partyConfig().campaignId);
    const out = {};
    for (const name of names) {
      const key = normalizeName(name);
      out[name] = defs
        .map((x) => x?.definition ?? x)
        .filter((d) => d?.name && normalizeName(d.name).includes(key) && (!homebrew || d.isHomebrew))
        .slice(0, limit)
        .map((d) => ({ id: d.id, entityTypeId: d.entityTypeId, name: d.name, isLegacy: !!d.isLegacy, isHomebrew: !!d.isHomebrew, stackable: d.stackable ?? null, bundleSize: d.bundleSize ?? null, cost: d.cost ?? null, type: d.filterType ?? d.type ?? null }));
    }
    return out;
  },

  /**
   * The definition the sync itself would pick for each name (same variants, aliases and ranking),
   * or null. Read-only. Use it to pin an item that carries another name, e.g. a Danish shop name:
   * flags['ddb-inventory-sync'].definition = { id, entityTypeId }.
   */
  async matchNames(characterId, names = []) {
    const id = Number(characterId);
    if (!game.actors.filter((a) => targetFor(a)?.characterId === id).length) throw new Error(`${characterId} is not a mapped character`);
    const defs = await client.items(id, partyConfig().campaignId);
    const index = buildIndex(defs);
    const out = {};
    for (const name of names) {
      const hit = matchDefinition({ name }, index, MODULE_ID);
      out[name] = hit ? { id: hit.id, entityTypeId: hit.entityTypeId, name: index.byKey.get(`${hit.entityTypeId}:${hit.id}`)?.name ?? null } : null;
    }
    return out;
  },

  /** Put back what a page reload left in this browser's stored queue (done at start and on taking over the lease). */
  restoreQueue({ onlyFailed = false } = {}) {
    const snap = loadQueue();
    if (!snap) return { replayed: 0, interrupted: 0, failed: 0 };
    // After a hot reload the old runtime drains its own waiting ops; only the failed list moves over.
    if (onlyFailed) Object.assign(snap, { running: [], pending: [] });
    for (const op of [...(snap.running ?? []), ...(snap.pending ?? []), ...(snap.failed ?? []).map((f) => f.op)]) seedMemory(op);
    if (!enabled()) {
      // Not sending now (disabled, dry run off-tab, paused): nothing is lost, it all waits for retryFailed.
      snap.failed = [...(snap.failed ?? []), ...(snap.pending ?? []).map((op) => ({ op, error: 'waiting from before a reload', at: new Date().toISOString() }))];
      snap.pending = [];
    }
    const r = queue.restore(snap);
    if (r.replayed || r.interrupted || snap.failed?.length) log('info', `Restored the sync queue from before a reload: ${r.replayed} to send, ${r.interrupted} interrupted, ${(snap.failed ?? []).length} failed`);
    return { ...r, failed: (snap.failed ?? []).length };
  },

  /** Test hooks: what a page reload loses. */
  _forgetForTest(uuid) {
    memory.delete(uuid);
    customMemory.delete(uuid);
    stackMemory.delete(uuid);
  },
  _clearQueueForTest() {
    queue.failed.splice(0);
  },

  /** Bring the party's coins on D&D Beyond into the Foundry party actor (not sent back). */
  async pullPartyCoins() {
    const party = await api.readParty();
    return setPartyActorCoins(party.currencies);
  },

  /** Which tab of this GM sends: { session, holds, lease }. */
  get sender() {
    return { session: senderSession, holds: isSender(), lease: canLease() ? lease.current() : null };
  },

  /** Renew or claim the sender lease now (it is renewed every 30 s anyway). */
  async senderTick() {
    if (!canLease() || !isActiveGM()) return isSender();
    return lease.tick();
  },

  /** Read-only view of the campaign's party inventory and purse on D&D Beyond (through the party's carrier). */
  async readParty() {
    const target = targetFor(game.actors.get(partyConfig().actorId));
    if (!target || target.kind !== 'party') throw new Error('No synced party actor');
    const json = await engine._send(target.characterId, 'partyRead', { campaignId: target.container.id });
    const d = json?.data ?? {};
    return {
      campaignId: d.campaignId ?? null,
      currencies: d.currencies ?? null,
      inventory: (d.inventory ?? []).map((r) => ({ id: r.id, name: r.name, quantity: r.quantity, definitionId: r.definitionId ?? null, customItemId: r.customItemId ?? null })),
      customItems: (d.customItems ?? []).map((c) => ({ id: c.id, name: c.name, quantity: c.quantity })),
      keys: d.keys ?? null
    };
  },

  /** Check settings, proxy, cookies, mappings and the party — writes nothing. */
  async diagnose({ chat = true } = {}) {
    const report = await runDiagnostics(diagnosticsContext());
    if (chat) await postReport('DDB Inventory Sync — diagnostics', report);
    return report;
  },

  /**
   * Live round trip on a TEST character: add, change, remove an item, move a
   * coin and back, custom item, party. Cleans up after itself. Ignores dry run.
   */
  async selfTest(actor, { party = true, chat = true } = {}) {
    const target = targetFor(actor);
    if (!target || target.kind !== 'character') throw new Error(`${actor?.name ?? 'That actor'} is not a synced character`);
    const index = await definitionIndex(target.characterId);
    const report = await runSelfTest({
      client,
      characterId: target.characterId,
      party: party ? partyConfig() : null,
      index,
      log
    });
    if (chat) await postReport(`DDB Inventory Sync — self-test on ${actor.name}`, report);
    return report;
  },

  /**
   * Play Item Piles scenarios on a synced test character and check D&D Beyond
   * after each step. Returns plain JSON (for foundry-mcp-bridge run_macro).
   * args: { actor, otherActor, live, only, keep, configure: { proxyUrl, enabled, dryRun, currencyMode } }
   */
  async runScenarios(args = {}) {
    if (!game.user.isGM) return { ok: false, steps: [{ name: 'Preflight', status: 'fail', detail: 'GM only' }] };
    if (args.configure) {
      for (const key of ['proxyUrl', 'enabled', 'dryRun', 'currencyMode', 'verifyWrites']) {
        if (args.configure[key] !== undefined) await game.settings.set(MODULE_ID, key, args.configure[key]);
      }
    }
    const report = await runScenarios(args, scenarioDeps());
    if (args.chat !== false) await postReport(`DDB Inventory Sync — scenarios (${report.mode})`, report.steps);
    return report;
  },

  /** Check the proxy route and the cobalt for one actor without writing anything. */
  async test(actor) {
    const target = targetFor(actor);
    if (!target) return { ok: false, message: `${actor?.name} is not synced to a D&D Beyond character` };
    const json = await client.read(target.characterId);
    if (!json?.success) return { ok: false, message: json?.message ?? 'read failed' };
    return { ok: true, character: json.data.name, campaignId: json.data.campaignId, rows: json.data.inventory.length, currencies: json.data.currencies };
  },

  /** Pair this actor's existing items with its D&D Beyond inventory rows. */
  async link(actor) {
    const target = targetFor(actor);
    if (!target || target.kind !== 'character') throw new Error(`${actor?.name} is not a synced character`);
    const json = await client.read(target.characterId);
    if (!json?.success) throw new Error(json?.message ?? 'read failed');
    const items = actor.items
      .filter((i) => isPhysical(i))
      .map((i) => ({
        uuid: i.uuid,
        name: i.name,
        quantity: quantityOf(i),
        ddbId: storedId(i),
        definitionId: i.flags?.ddbimporter?.definitionId ?? i.getFlag(MODULE_ID, 'definition')?.id ?? null
      }));
    const rows = json.data.inventory;
    const result = linkRows(items, rows);
    for (const { uuid, ddbId } of result.links) await ids.set(uuid, ddbId);
    // How D&D Beyond counts each item: one row per copy, or bundles.
    const defs = new Map((await client.items(target.characterId, partyConfig().campaignId)).map((x) => x?.definition ?? x).map((d) => [`${d.entityTypeId}:${d.id}`, d]));
    const linked = items
      .map((i) => ({ ...i, ddbId: result.links.find((l) => l.uuid === i.uuid)?.ddbId ?? i.ddbId, data: fromUuidSync(i.uuid)?.toObject(false) }))
      .filter((i) => i.ddbId && rows.some((r) => r.id === i.ddbId));
    const claimed = new Set(linked.map((i) => i.ddbId));
    for (const i of items) for (const id of ids.stackOf(i.uuid)?.rows ?? []) if (!linked.some((l) => l.uuid === i.uuid)) claimed.add(id);
    const stacks = linkStacks(linked, rows, defs, unitFactor, claimed);
    for (const { uuid, stack } of stacks) if (stack || ids.stackOf(uuid)) await ids.setStack(uuid, stack);
    result.stacks = stacks.filter((s) => s.stack);
    log('info', `Linked ${result.links.length} items on ${actor.name}; ${result.unmatchedItems.length} Foundry-only, ${result.unmatchedRows.length} DDB-only; ${result.stacks.length} counted as rows or bundles`);
    return result;
  },

  /** Store a player's own cobalt cookie in this (GM) browser for writes to their character. */
  async setCharacterCobalt(characterId, cobalt) {
    const map = { ...setting('characterCobalts') };
    if (cobalt) map[String(characterId)] = cobalt;
    else delete map[String(characterId)];
    await game.settings.set(MODULE_ID, 'characterCobalts', map);
  },

  /** Pin a Foundry item to a D&D Beyond definition (e.g. a vault homebrew item). */
  async setDefinition(item, id, entityTypeId) {
    await item.update({ [`flags.${MODULE_ID}.definition`]: { id, entityTypeId } }, { [SKIP_OPTION]: { skip: true } });
  }
};

const TEST_MACRO = 'DDB Inventory Sync: Test';
const TEST_MACRO_BODY = `// Plays merchant, loot, give, party and coin scenarios through Item Piles on a
// synced test character and checks D&D Beyond after each step (see TESTING.md).
// From a local Claude: foundry-mcp-bridge run_macro { name: "${TEST_MACRO}", args: { actor: "<name>" } }
// Args: actor, otherActor, live (needed against a real proxy), only: ["buy","sell","loot","use","playerEdit","give","party"], keep, configure: { proxyUrl, enabled, dryRun, currencyMode }
// Foundry 14 binds actor/token/character as parameters and leaves them out of scope,
// so run_macro's { actor: "<name>" } is put back here (names only, never a selected token's actor).
const __ddbArgs = { ...(scope ?? {}) };
for (const [k, v] of Object.entries({ actor: typeof actor === 'undefined' ? undefined : actor, token: typeof token === 'undefined' ? undefined : token, character: typeof character === 'undefined' ? undefined : character })) {
  if (__ddbArgs[k] === undefined && typeof v === 'string') __ddbArgs[k] = v;
}
return await game.modules.get('ddb-inventory-sync').api.runScenarios(__ddbArgs);
`;

const proxyBase = () => (setting('proxyUrl') || foreignSetting('ddb-sync', 'proxyUrl') || '').replace(/\/+$/, '');
async function mockCall(path, body) {
  const r = await fetch(`${proxyBase()}${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (!r.ok) throw new Error(`mock ${path} answered ${r.status}`);
  return r.json();
}

/** Wait until the batch window has passed and the queue is empty. */
async function settle() {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, BATCH_MS + 100));
    await queue.idle();
    if (!batches.size && !queue.size) return;
  }
}

function scenarioDeps() {
  // Through the engine's transport, so the runner's own checks get the same
  // retries on network errors, 429 and 5xx as the sync itself (EDGE-CASES).
  const readDdb = async (characterId) => {
    let json;
    try {
      json = await engine._send(characterId, 'read');
    } catch (err) {
      throw new Error(`D&D Beyond read failed: ${err.message}`);
    }
    if (!json?.success || !Array.isArray(json.data?.inventory)) throw new Error(`D&D Beyond read failed: ${json?.message ?? json?.ddbStatus ?? 'no inventory'}`);
    return json.data;
  };
  return {
    settings: () => ({ enabled: setting('enabled'), dryRun: setting('dryRun'), currencyMode: setting('currencyMode') }),
    isActiveGM,
    paused: () => paused,
    isMock: async () => {
      try {
        const r = await fetch(`${proxyBase()}/mock/state`);
        return r.ok && Array.isArray((await r.json())?.characters);
      } catch {
        return false;
      }
    },
    findActor: (name) => game.actors.getName?.(name) ?? game.actors.get(name) ?? null,
    syncedCharacters: () => game.actors.filter((a) => targetFor(a)?.kind === 'character'),
    targetFor,
    partyActor: () => (partyConfig().actorId ? game.actors.get(partyConfig().actorId) ?? null : null),
    itemPiles: () => (game.modules.get('item-piles')?.active ? game.itempiles?.API ?? null : null),
    readDdb,
    settle,
    rowIdOf: (item) => ids.get(item.uuid)?.ddbId ?? null,
    quantityOf: (item) => quantityOf(item),
    failed: () => queue.failed,
    createActor: (data) => Actor.create(data),
    deleteActor: (actor) => actor.delete(),
    createItems: (actor, items) => actor.createEmbeddedDocuments('Item', items),
    updateItem: (item, changes) => item.update(changes),
    deleteItem: (item) => item.delete(),
    itemData: (item) => item.toObject(),
    setCoins: (actor, coins) => actor.update({ system: { currency: coins } }),
    mockEdit: (body) => mockCall('/mock/edit', body),
    readParty: () => api.readParty(),
    log,
    recentLog: () => syncLog.slice(-60).map((e) => `${e.level} ${e.message}`)
  };
}

async function ensureTestMacro() {
  if (!game.user.isGM || !setting('provideTestMacro')) return;
  const existing = game.macros.find((m) => m.name === TEST_MACRO);
  if (existing) {
    if (existing.command !== TEST_MACRO_BODY) await existing.update({ command: TEST_MACRO_BODY });
    return;
  }
  await Macro.create({ name: TEST_MACRO, type: 'script', command: TEST_MACRO_BODY, img: 'icons/svg/dice-target.svg' });
  log('info', `Created the macro "${TEST_MACRO}"`);
}

function diagnosticsContext() {
  const mapping = actorToDdb();
  return {
    settings: {
      enabled: setting('enabled'),
      dryRun: setting('dryRun'),
      currencyMode: setting('currencyMode'),
      verifyWrites: setting('verifyWrites'),
      proxyUrl: setting('proxyUrl') || foreignSetting('ddb-sync', 'proxyUrl') || ''
    },
    isActiveGM: isActiveGM(),
    isSender: isSender(),
    paused,
    modules: {
      itemPiles: !!game.modules.get('item-piles')?.active,
      ddbSync: !!game.modules.get('ddb-sync')?.active,
      ddbImporterDynamicSync: !!(game.modules.get('ddb-importer')?.active && foreignSetting('ddb-importer', 'dynamic-sync'))
    },
    actors: game.actors
      .map((a) => ({ name: a.name, id: a.id, target: targetFor(a), hasCobalt: !!cobaltFor(targetFor(a)?.characterId) }))
      .filter((a) => a.target),
    mappedIds: [...mapping.entries()],
    party: partyConfig(),
    partyActorExists: !!(partyConfig().actorId && game.actors.get(partyConfig().actorId)),
    client,
    loadItems: (characterId) => client.items(characterId, partyConfig().campaignId)
  };
}

async function postReport(title, report) {
  await ChatMessage.create({
    content: renderReport(title, report),
    whisper: game.users.filter((u) => u.isGM).map((u) => u.id),
    speaker: { alias: 'DDB Inventory Sync' }
  });
}

/**
 * Start the runtime: snapshot, hooks, macros. Returns the API and a stop()
 * that unhooks everything and lets the queue drain (at most 10 s).
 * @param {{menus?: object, reloaded?: boolean}} [opts]
 */
export async function start({ menus = {}, reloaded = false } = {}) {
  if (reloaded) registerSettings(menus); // pick up settings added since the page loaded
  for (const actor of game.actors) snapshotActor(actor);
  registerHooks();
  if (canLease() && isActiveGM()) await lease.tick().catch(() => {});
  let wasSender = isActiveGM() && isSender();
  if (wasSender) api.restoreQueue({ onlyFailed: reloaded });
  if (wasSender && !reloaded && setting('enabled') && ['ready', 'always'].includes(setting('pullPartyCoins')) && partyConfig().actorId) {
    api.pullPartyCoins().catch((err) => log('warn', `Party purse from D&D Beyond: ${err.message}`));
  }
  const leaseTimer = setInterval(async () => {
    if (!canLease() || !isActiveGM()) return;
    await lease.tick().catch(() => {});
    const now = isSender();
    if (now && !wasSender) {
      log('info', 'This tab took over sending (the other tab closed or stopped answering)');
      api.restoreQueue();
    }
    wasSender = now;
  }, 30000);
  leaseTimer.unref?.(); // Node (tests) must be able to exit
  const releaseLease = () => lease.release().catch(() => {});
  globalThis.addEventListener?.('beforeunload', releaseLease);
  await ensureTestMacro().catch((err) => log('warn', `Could not create the test macro: ${err.message}`));
  if (!reloaded && game.user.isGM && diagnosticsContext().modules.ddbImporterDynamicSync) {
    ui.notifications.warn('DDB Inventory Sync: DDB Importer dynamic sync is on as well — inventory changes would be sent twice.');
  }
  log('info', `${reloaded ? 'Reloaded' : 'Ready'} (${setting('enabled') ? (setting('dryRun') ? 'dry run' : 'live') : 'disabled'}, ${setting('currencyMode')} mode)`);
  return {
    api,
    async stop() {
      clearInterval(leaseTimer);
      globalThis.removeEventListener?.('beforeunload', releaseLease);
      for (const [name, id] of hookIds.splice(0)) Hooks.off(name, id);
      for (const b of batches.values()) clearTimeout(b.timer);
      batches.clear();
      await Promise.race([queue.idle(), new Promise((r) => setTimeout(r, 10000))]);
    }
  };
}
