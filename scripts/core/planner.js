/**
 * Planner: turns a Foundry document change into sync operations.
 *
 * Pure — callers pass plain data (`item.toObject()`, the hook's `changes`),
 * the previous value they remember, and the already-resolved sync target, so
 * every rule here is unit-tested.
 *
 * A target is where an actor's inventory lives on D&D Beyond:
 *   { characterId, container: { id, typeId }, kind: 'character' | 'party' }
 * For a character the container is the character itself; for the party it is
 * the campaign's party inventory, reached through a carrier character that
 * is a member of the campaign.
 *
 * Quantities and coins carry both the new value and the delta from the
 * previous one. The engine applies the delta to what D&D Beyond holds now
 * (players also use the D&D Beyond sheet), and falls back to the absolute
 * value where it cannot read the current one.
 */
import { COINS, PHYSICAL_TYPES } from './constants.js';

/** Read a path from a change object, whether it is nested or uses dotted keys. */
const get = (obj, path) => {
  if (obj == null) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, path)) return obj[path];
  const dot = path.indexOf('.');
  if (dot === -1) return undefined;
  for (let i = dot; i !== -1; i = path.indexOf('.', i + 1)) {
    const head = path.slice(0, i);
    if (obj[head] !== undefined && typeof obj[head] === 'object') {
      const v = get(obj[head], path.slice(i + 1));
      if (v !== undefined) return v;
    }
  }
  return undefined;
};
const has = (obj, path) => get(obj, path) !== undefined;

/** Every leaf path in a (possibly nested, possibly dotted) change object. */
export function changedPaths(changes, prefix = '') {
  const out = [];
  for (const [key, value] of Object.entries(changes ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length) {
      out.push(...changedPaths(value, path));
    } else out.push(path);
  }
  return out;
}

const BOOKKEEPING = /^(_id|_stats(\.|$)|flags(\.|$)|sort$|ownership(\.|$))/;
const ITEM_FIELDS = /^system\.(quantity|equipped|attuned|container|identified)$/;
const CURRENCY_FIELDS = /^system\.currency(\.|$)/;

/**
 * True when an item update touches more than inventory bookkeeping — the
 * shape of DDB Importer re-importing a sheet, whose values D&D Beyond
 * already holds. Item Piles and sheet edits change only these fields.
 */
export function isForeignItemUpdate(changes) {
  return changedPaths(changes).some((p) => !BOOKKEEPING.test(p) && !ITEM_FIELDS.test(p));
}

/** True when an actor update changes coins together with other data (an import, not a trade). */
export function isForeignCurrencyUpdate(changes) {
  return changedPaths(changes).some((p) => !BOOKKEEPING.test(p) && !CURRENCY_FIELDS.test(p));
}

export function isPhysical(itemData) {
  return PHYSICAL_TYPES.includes(itemData?.type);
}

export function quantityOf(itemData) {
  const q = Math.floor(Number(itemData?.system?.quantity ?? 1));
  return Number.isFinite(q) && q > 0 ? q : 0;
}

/** An unidentified magic item (dnd5e): D&D Beyond must not learn what it really is. */
export function isUnidentified(itemData) {
  return itemData?.system?.identified === false;
}

/** What identifies the item on D&D Beyond when no row id is stored. */
export function refOf(itemData, moduleId) {
  if (isUnidentified(itemData)) return { definitionId: null, name: unidentifiedName(itemData) };
  return {
    definitionId: itemData?.flags?.[moduleId]?.definition?.id ?? itemData?.flags?.ddbimporter?.definitionId ?? null,
    name: itemData?.name ?? ''
  };
}

function unidentifiedName(itemData) {
  return String(itemData?.system?.unidentified?.name || itemData?.name || 'Unidentified item');
}

const TAG = /<(\/?)([a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;

function isHiddenSecret(attributes) {
  const m = attributes.match(/(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/i);
  const classes = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').toLowerCase().split(/\s+/);
  return classes.includes('secret') && !classes.includes('revealed');
}

/**
 * The HTML without what Foundry hides from players: comments and "secret" sections (DM notes)
 * that are not revealed. A section that is never closed hides the rest, so broken HTML
 * sends too little rather than too much.
 */
export function withoutSecrets(html) {
  const text = String(html ?? '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  let out = '';
  let kept = 0; // text up to here is dealt with
  let hidden = null; // the open secret element: { name, depth }
  for (const m of text.matchAll(TAG)) {
    const [tag, close, rawName, attributes] = m;
    const name = rawName.toLowerCase();
    if (hidden) {
      if (name !== hidden.name) continue;
      hidden.depth += close ? -1 : 1;
      if (hidden.depth === 0) {
        hidden = null;
        kept = m.index + tag.length;
      }
    } else if (!close && isHiddenSecret(attributes)) {
      out += text.slice(kept, m.index);
      hidden = { name, depth: 1 };
    }
  }
  return hidden ? out : out + text.slice(kept);
}

/** Plain-text description for a custom item, without DM notes, trimmed to what D&D Beyond accepts. */
export function plainDescription(html, max = 2000) {
  return withoutSecrets(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

/** dnd5e price → gold pieces, or null. */
export function priceInGp(price) {
  const value = Number(price?.value);
  if (!Number.isFinite(value) || value <= 0) return null;
  const rate = { cp: 0.01, sp: 0.1, ep: 0.5, gp: 1, pp: 10 }[price?.denomination ?? 'gp'] ?? 1;
  return Math.round(value * rate * 100) / 100;
}

/**
 * How many D&D Beyond units one Foundry unit is. D&D Beyond counts a bundle
 * item in units (Ball Bearings: 1000 per bag, Bolts: 20 per bundle), while a
 * Foundry item may count bags (dnd5e "Ball Bearings", 1 gp) or single pieces
 * (dnd5e "Crossbow Bolt", 0.05 gp). The price tells which: a Foundry price near
 * D&D Beyond's cost per bundle means Foundry counts bundles. Ammunition and stacks of a
 * bundle or more (now, or in the compendium item it came from) always count pieces.
 */
export function unitFactor(itemData, definition, { sourceQuantity = null } = {}) {
  const bundle = definition?.bundleSize;
  if (!Number.isInteger(bundle) || bundle <= 1) return 1;
  // Ammunition counts pieces (2024 Arrows ×20 at 1 gp are 20 arrows), and so does a stack that
  // already holds a bundle or more (2024 Spikes, Iron ×10), or one whose compendium source does
  // (a single spike bought from a merchant).
  if (itemData?.system?.type?.value === 'ammo') return 1;
  if (quantityOf(itemData) >= bundle) return 1;
  if (Number.isFinite(sourceQuantity) && sourceQuantity >= bundle) return 1;
  const price = priceInGp(itemData?.system?.price);
  const cost = Number(definition?.cost);
  if (price === null || !Number.isFinite(cost) || cost <= 0) return 1;
  return Math.abs(price - cost) < Math.abs(price - cost / bundle) ? bundle : 1;
}

function weightOf(itemData) {
  const w = Number(itemData?.system?.weight?.value ?? itemData?.system?.weight);
  return Number.isFinite(w) && w >= 0 ? w : null;
}

/**
 * An item appeared on a synced actor (loot taken, merchant purchase, GM drop).
 * @param {object} itemData
 * @param {object} target
 * @param {{definition: object|null, unmatched: 'custom'|'skip'}} match
 * @returns {{op: object|null, reason?: string}}
 */
export function planCreate(itemData, target, { definition, unmatched = 'custom', syncEquipped = true, sourceQuantity = null }) {
  if (!target) return { op: null, reason: 'actor is not synced' };
  if (!isPhysical(itemData)) return { op: null, reason: `type "${itemData?.type}" is not inventory` };
  const quantity = quantityOf(itemData);
  if (quantity === 0) return { op: null, reason: 'quantity is 0' };
  const base = {
    kind: 'add',
    itemId: itemData._id,
    name: itemData.name,
    characterId: target.characterId,
    scope: target.kind,
    container: target.container,
    quantity,
    // Arrives equipped or attuned (armor dragged on, bought and put on before the add went out).
    ...(syncEquipped && target.kind === 'character' && itemData.system?.equipped ? { equipped: true } : {}),
    ...(syncEquipped && target.kind === 'character' && itemData.system?.attuned ? { attuned: true } : {})
  };
  if (isUnidentified(itemData)) {
    // Never the real definition (a DDB Importer flag would put the true item on the player's sheet),
    // and no price: a custom item under the name and description the players see.
    const name = unidentifiedName(itemData);
    return {
      op: {
        ...base,
        name,
        custom: {
          name: name.slice(0, 256),
          description: plainDescription(itemData.system?.unidentified?.description),
          cost: null,
          weight: weightOf(itemData)
        }
      }
    };
  }
  if (definition) {
    const def = { id: definition.id, entityTypeId: definition.entityTypeId };
    // How D&D Beyond stacks it (from the catalog), so the engine can fix up a capped add.
    if (typeof definition.stackable === 'boolean') def.stackable = definition.stackable;
    if (Number.isInteger(definition.bundleSize)) def.bundleSize = definition.bundleSize;
    const factor = unitFactor(itemData, definition, { sourceQuantity });
    if (factor !== 1) def.factor = factor;
    return { op: { ...base, definition: def } };
  }
  if (unmatched === 'skip') return { op: null, reason: `no D&D Beyond item named "${itemData.name}"`, unmatched: true };
  return {
    op: {
      ...base,
      custom: {
        name: String(itemData.name ?? 'Item').slice(0, 256),
        description: plainDescription(itemData.system?.description?.value),
        cost: priceInGp(itemData.system?.price),
        weight: weightOf(itemData)
      }
    }
  };
}

/**
 * An item on a synced actor changed.
 * @param {number|null} previousQuantity  what the item held before, if known
 * @returns {object[]} operations (possibly empty)
 */
export function planUpdate(itemData, changes, target, { syncEquipped = true, previousQuantity = null, moduleId } = {}) {
  if (!target || !isPhysical(itemData)) return [];
  const ops = [];
  const ref = { itemId: itemData._id, name: itemData.name, characterId: target.characterId, scope: target.kind, container: target.container, ref: refOf(itemData, moduleId) };
  if (has(changes, 'system.identified')) {
    // Identified (or hidden again): what D&D Beyond shows changes, so the row is replaced.
    return [{ kind: 'replace', ...ref, quantity: quantityOf(itemData) }];
  }
  if (has(changes, 'system.quantity')) {
    const quantity = Math.max(0, Math.floor(Number(get(changes, 'system.quantity'))));
    if (Number.isFinite(quantity) && quantity !== previousQuantity) {
      const delta = Number.isFinite(previousQuantity) ? quantity - previousQuantity : null;
      if (quantity > 0) ops.push({ kind: 'quantity', ...ref, quantity, delta, previousQuantity });
      else ops.push({ kind: 'remove', ...ref, quantity: previousQuantity ?? null });
    }
  }
  if (syncEquipped && target.kind === 'character') {
    if (has(changes, 'system.equipped')) ops.push({ kind: 'equipped', ...ref, value: !!get(changes, 'system.equipped') });
    if (has(changes, 'system.attuned')) ops.push({ kind: 'attuned', ...ref, value: !!get(changes, 'system.attuned') });
  }
  return ops;
}

/**
 * An item left a synced actor (sold, given away, used up, dropped).
 * `quantity` is the stack that left, so D&D Beyond keeps anything extra a
 * player added there.
 */
export function planDelete(itemData, target, { moduleId } = {}) {
  if (!target || !isPhysical(itemData)) return null;
  return {
    kind: 'remove',
    itemId: itemData._id,
    name: itemData.name,
    characterId: target.characterId,
    scope: target.kind,
    container: target.container,
    ref: refOf(itemData, moduleId),
    quantity: quantityOf(itemData) || null
  };
}

function purse(currency) {
  const coins = {};
  for (const coin of COINS) {
    const n = Math.max(0, Math.floor(Number(currency?.[coin] ?? 0)));
    coins[coin] = Number.isFinite(n) ? n : 0;
  }
  return coins;
}

/** A purse without electrum: each ep becomes 5 sp. */
export function foldElectrum(coins) {
  if (!coins) return coins;
  return { ...coins, sp: (coins.sp ?? 0) + 5 * (coins.ep ?? 0), ep: 0 };
}

const COIN_CP = { cp: 1, sp: 10, ep: 50, gp: 100, pp: 1000 };

/**
 * Apply a coin delta to what D&D Beyond holds, making change the way a shopkeeper would: a
 * payment in a coin D&D Beyond has too few of breaks the next bigger coin it has (one gp into
 * 10 sp, one sp into 10 cp; an ep it holds into 5 sp). Change is never given in ep. If the
 * purse cannot cover the payment at all, it ends empty and `short` says how much (in cp) was missing.
 * @param {object} now    coins on D&D Beyond
 * @param {object} delta  the change in Foundry, per coin
 * @returns {{coins: object, short: number}}
 */
export function applyCoinDelta(now, delta) {
  const c = {};
  for (const coin of COINS) c[coin] = (Math.floor(Number(now?.[coin]) || 0)) + (Number(delta?.[coin]) || 0);
  const chain = ['cp', 'sp', 'gp', 'pp']; // how change is given
  // Break one coin of `from` down to the next lower coin of the chain (ep breaks into silver).
  const breakOne = (from) => {
    c[from] -= 1;
    if (from === 'ep') { c.sp += 5; return 'sp'; }
    const lower = chain[chain.indexOf(from) - 1];
    c[lower] += COIN_CP[from] / COIN_CP[lower];
    return lower;
  };
  const order = ['cp', 'sp', 'ep', 'gp', 'pp'];
  for (const coin of order) {
    while (c[coin] < 0) {
      const source = order.slice(order.indexOf(coin) + 1).find((k) => c[k] > 0);
      if (!source) break;
      // Walk the broken coin down until it reaches the one being paid in.
      let at = breakOne(source);
      while (COIN_CP[at] > COIN_CP[coin]) at = breakOne(at);
    }
  }
  if (COINS.some((k) => c[k] < 0)) {
    const total = COINS.reduce((sum, k) => sum + c[k] * COIN_CP[k], 0);
    const coins = Object.fromEntries(COINS.map((k) => [k, 0]));
    if (total < 0) return { coins, short: -total };
    // Paid from smaller coins: what is left, in the fewest gp, sp and cp.
    let rest = total;
    for (const k of ['gp', 'sp', 'cp']) { coins[k] = Math.floor(rest / COIN_CP[k]); rest -= coins[k] * COIN_CP[k]; }
    return { coins, short: 0 };
  }
  return { coins: c, short: 0 };
}

/**
 * A synced actor's coins changed.
 * @param {object} currency  actor.system.currency after the update
 * @param {object} changes   the hook's changes
 * @param {object|null} previous  actor.system.currency before, if known
 * @param {{electrum?: boolean}} options  electrum false: the table does not use ep, so it goes as silver
 */
export function planCurrency(currency, changes, target, previous = null, { electrum = true } = {}) {
  if (!target || !has(changes, 'system.currency')) return null;
  let coins = purse(currency);
  let delta = null;
  if (previous) {
    const before = purse(previous);
    delta = {};
    for (const coin of COINS) delta[coin] = coins[coin] - before[coin];
    if (COINS.every((c) => delta[c] === 0)) return null; // nothing actually moved
  }
  if (!electrum) {
    coins = foldElectrum(coins);
    delta = foldElectrum(delta);
  }
  return {
    kind: 'currency',
    characterId: target.characterId,
    scope: target.kind,
    destination: { id: target.container.id, typeId: target.container.typeId },
    coins,
    delta,
    ...(electrum ? {} : { foldElectrum: true })
  };
}

/** Key used by the queue to fold a waiting op into a newer one. */
export function coalesceKey(op) {
  switch (op.kind) {
    case 'currency':
      return `currency:${op.destination.typeId}:${op.destination.id}`;
    case 'quantity':
    case 'equipped':
    case 'attuned':
      return `${op.kind}:${op.itemId}`;
    default:
      return null;
  }
}

const addDeltas = (a, b) => (a == null || b == null ? null : a + b);

/** Fold a waiting op into the newer one with the same key: latest value, summed deltas. */
export function mergeOps(older, newer) {
  if (newer.kind === 'quantity') {
    return { ...newer, delta: addDeltas(older.delta, newer.delta), previousQuantity: older.previousQuantity };
  }
  if (newer.kind === 'currency') {
    if (!older.delta || !newer.delta) return { ...newer, delta: null };
    const delta = {};
    for (const coin of COINS) delta[coin] = (older.delta[coin] ?? 0) + (newer.delta[coin] ?? 0);
    return { ...newer, delta };
  }
  return newer;
}
