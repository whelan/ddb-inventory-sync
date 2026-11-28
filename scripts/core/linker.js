/**
 * Linker: pairs Foundry items that already exist with the D&D Beyond
 * inventory rows they correspond to, so later quantity changes and removals
 * reach the right row. Pure.
 */
import { normalizeName } from './matcher.js';

/**
 * @param {Array<{uuid:string, name:string, quantity:number, ddbId?:number|null, definitionId?:number|null}>} items
 * @param {Array<{id:number, definitionId:number, name:string, quantity:number}>} rows  from proxy op "read"
 * @returns {{links: Array<{uuid:string, ddbId:number}>, unmatchedItems: string[], unmatchedRows: string[]}}
 */
export function linkRows(items, rows) {
  const free = new Map(rows.map((r) => [r.id, r]));
  const links = [];
  const pending = [];

  for (const item of items) {
    if (item.ddbId && free.has(item.ddbId)) {
      free.delete(item.ddbId);
      continue; // already linked and still there
    }
    pending.push(item);
  }

  const take = (pred) => {
    for (const row of free.values()) {
      if (pred(row)) {
        free.delete(row.id);
        return row;
      }
    }
    return null;
  };

  const unmatchedItems = [];
  for (const item of pending) {
    const name = normalizeName(item.name);
    const row =
      (item.definitionId && take((r) => r.definitionId === item.definitionId && r.quantity === item.quantity)) ||
      (item.definitionId && take((r) => r.definitionId === item.definitionId)) ||
      take((r) => normalizeName(r.name) === name && r.quantity === item.quantity) ||
      take((r) => normalizeName(r.name) === name);
    if (row) links.push({ uuid: item.uuid, ddbId: row.id });
    else unmatchedItems.push(item.name);
  }

  return { links, unmatchedItems, unmatchedRows: [...free.values()].map((r) => r.name ?? `#${r.id}`) };
}

/**
 * Decide whether a burst of item creations on one actor is a character import
 * (DDB Importer rebuilding the sheet) rather than loot: big, and mostly items
 * that already carry a D&D Beyond inventory id.
 */
export function looksLikeImport(batch, limit, { owns = () => true } = {}) {
  if (batch.length <= limit) return false;
  // A rebuilt sheet carries each item's character row id; a compendium import carries id 0.
  // `owns(id)` narrows it to ids that are this actor's own (a trade carries another character's).
  const imported = batch.filter((d) => Number.isInteger(d?.flags?.ddbimporter?.id) && d.flags.ddbimporter.id > 0 && owns(d.flags.ddbimporter.id)).length;
  return imported * 2 >= batch.length;
}

/**
 * Find the D&D Beyond row a Foundry item corresponds to when it has no stored
 * row id: same definition (or, for custom rows, same name), not claimed by
 * another item, preferring the row whose quantity matches.
 * @param {Array<{id:number, definitionId:number|null, name:string, quantity:number}>} rows
 * @param {{definitionId?:number|null, name:string}} ref
 * @param {{isClaimed?:(id:number)=>boolean, quantity?:number|null}} [opts]
 */
export function findRowFor(rows, ref, { isClaimed = () => false, quantity = null } = {}) {
  const name = normalizeName(ref?.name);
  const candidates = (rows ?? []).filter(
    (r) =>
      !isClaimed(r.id) &&
      ((ref?.definitionId && r.definitionId === ref.definitionId) || (name && normalizeName(r.name) === name))
  );
  if (!candidates.length) return null;
  const byDefinition = ref?.definitionId ? candidates.filter((r) => r.definitionId === ref.definitionId) : [];
  const pool = byDefinition.length ? byDefinition : candidates;
  return (quantity != null && pool.find((r) => r.quantity === quantity)) || pool[pool.length - 1];
}

/**
 * After linking: how D&D Beyond counts each linked item. A non-stackable item
 * with quantity N gets N rows (its own row plus free rows of the same
 * definition, oldest first); a bundle item counted in bags gets its factor.
 * @param {Array<{uuid, quantity, data, ddbId}>} items  linked items (ddbId = their row)
 * @param {Array} rows  the character's inventory
 * @param {Map<string, object>} defs  `${entityTypeId}:${id}` -> catalog definition (ids repeat across types)
 * @param {(itemData, def) => number} factorOf
 * @param {Set<number>} claimed  rows owned by any item
 * @returns {Array<{uuid, stack}>}
 */
export function linkStacks(items, rows, defs, factorOf, claimed = new Set()) {
  const taken = new Set(claimed);
  const out = [];
  for (const item of items) {
    const row = rows.find((r) => r.id === item.ddbId);
    const def = row && defs.get(`${row.definitionTypeId}:${row.definitionId}`);
    if (!def) {
      out.push({ uuid: item.uuid, stack: null });
      continue;
    }
    // A row holding more than one is a stack, whatever the catalog says.
    if (def.stackable === false && !(row.quantity > 1)) {
      const mine = [row.id];
      taken.add(row.id);
      for (const r of [...rows].sort((a, b) => a.id - b.id)) {
        if (mine.length >= item.quantity) break;
        if (r.definitionId === row.definitionId && !taken.has(r.id)) {
          mine.push(r.id);
          taken.add(r.id);
        }
      }
      out.push({ uuid: item.uuid, stack: { rows: mine, definition: { id: def.id, entityTypeId: def.entityTypeId } } });
    } else {
      const factor = factorOf(item.data, def);
      out.push({ uuid: item.uuid, stack: factor !== 1 ? { factor } : null });
    }
  }
  return out;
}
