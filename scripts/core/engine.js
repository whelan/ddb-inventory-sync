/**
 * Engine: executes planned operations against the proxy.
 *
 * Every Foundry dependency is injected, so the whole path from op to proxy
 * call is unit-tested with fakes:
 *   client.call(characterId, op, payload) -> json   (proxy /proxy/inventory)
 *   client.read(characterId) -> json                 ({ data: { inventory, currencies, campaignId } })
 *   ids.get(itemId) -> { ddbId } | null              (Foundry item -> D&D Beyond inventory row)
 *   ids.set(itemId, ddbId) -> Promise
 *   ids.forget(itemId)                               (known to have no row: removed, or never added)
 *   ids.release(itemId)                              (row unknown: may be linked by name later)
 *   ids.knownMissing(itemId) -> boolean              (forgotten, or added this session and not sent yet)
 *   ids.isClaimed(ddbId, op) -> boolean              (another Foundry item already owns that row)
 *   planAddFor(itemId) -> Promise<add op | null>     (plans an add from the item as it is now)
 *   log(level, message, op)
 *
 * Rules worth knowing:
 *  - In "delta" mode quantities and coins are read from D&D Beyond first and
 *    the Foundry delta is applied to them, so changes a player made on the
 *    D&D Beyond sheet survive. That holds for the party too: it is read with
 *    partyRead (the sheet's party/inventory/{campaignId}).
 *  - An item without a stored row id is linked on the fly by definition or
 *    name before a change or removal; an item not on D&D Beyond at all is
 *    added when it grows, and its removal is a no-op.
 *  - Transient failures (network, timeout, 429, 5xx) are retried; a rejected
 *    write (4xx) is not.
 *  - With verify on, every character write is read back and compared.
 */
import { COINS, ENTITY_TYPES } from './constants.js';
import { findRowFor } from './linker.js';
import { applyCoinDelta } from './planner.js';

/** The new inventory rows in a write response (D&D Beyond answers `data.addItems`). */
export function addedRows(json) {
  const data = json?.data ?? json;
  const rows = data?.addItems ?? data?.data?.addItems;
  return Array.isArray(rows) ? rows : [];
}

/** Pick the row D&D Beyond created for this add. */
export function pickAddedRow(rows, definition) {
  if (!rows.length) return null;
  if (definition) {
    const hit = rows.find((r) => r?.definitionId === definition.id || r?.definition?.id === definition.id);
    if (hit) return hit;
  }
  return rows[rows.length - 1];
}

/** A custom item's id in customItems (what customItemRemove needs): the proxy's read gives it, an add answer has it as definition.id. */
export function customIdOfRow(row) {
  if (!row) return null;
  if (Number.isInteger(row.customItemId)) return row.customItemId;
  if (!row.definitionId && Number.isInteger(row.definition?.id)) return row.definition.id;
  return null;
}

const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504]);

export class SyncError extends Error {
  constructor(message, { ddbStatus = null, transient = false } = {}) {
    super(message);
    this.ddbStatus = ddbStatus;
    this.transient = transient;
  }
}

export class SyncEngine {
  constructor({
    client,
    ids,
    planAddFor = async () => null,
    log = () => {},
    dryRun = () => false,
    mode = () => 'delta',
    verify = () => false,
    retries = 2,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    onPartyCoins = () => {}
  }) {
    Object.assign(this, { client, ids, planAddFor, log, dryRun, mode, verify, retries, sleep, onPartyCoins });
    /** Party items added without a row id answer: the row exists but cannot be found (the party cannot be read). */
    this._partyRowUnknown = new Set();
    /** Items whose D&D Beyond row a player removed: in delta mode only what Foundry adds later goes back. */
    this._deletedOnDdb = new Set();
  }

  async run(op) {
    const handler = this[`_${op.kind}`];
    if (!handler) throw new Error(`Unknown op kind "${op.kind}"`);
    if (op.scope === 'party' && this._partyRead === undefined && Number.isInteger(this._campaignOf(op))) await this._probePartyRead(op);
    return handler.call(this, op);
  }

  /** Once: can the proxy read the party (partyRead)? An older ddb-proxy cannot; then the party is written blind. */
  async _probePartyRead(op) {
    try {
      await this._send(op.characterId, 'partyRead', { campaignId: this._campaignOf(op) });
      this._partyRead = true;
    } catch (err) {
      if (!/Unknown inventory operation/i.test(err.message)) return; // try again with the next party op
      this._partyRead = false;
      this.log('warn', 'The proxy has no partyRead (update ddb-proxy): the party inventory is written without reading it back, and party coins are set absolutely', op);
    }
  }

  /**
   * Can this op's inventory be read back? A character always; the party
   * through partyRead (the sheet's party/inventory/{campaignId}) once the
   * op knows its campaign.
   */
  _canRead(op) {
    return op.scope !== 'party' || (this._partyRead !== false && Number.isInteger(this._campaignOf(op)));
  }

  _campaignOf(op) {
    if (op.scope !== 'party') return null;
    return op.container?.id ?? op.destination?.id ?? null;
  }

  _delta(op) {
    return this.mode() === 'delta' && this._canRead(op);
  }

  // --- transport -------------------------------------------------------------

  async _send(characterId, proxyOp, payload) {
    for (let attempt = 0; ; attempt++) {
      let json;
      try {
        json = await this.client.call(characterId, proxyOp, payload);
      } catch (err) {
        // network error or timeout talking to the proxy
        if (attempt < this.retries) {
          await this.sleep(1000 * 3 ** attempt);
          continue;
        }
        throw new SyncError(err.message, { transient: true });
      }
      if (json?.success !== false) return json;
      const status = json.ddbStatus ?? null;
      const transient = status == null ? /timed out|ECONN|fetch failed|Unknown error/i.test(json.message ?? '') : TRANSIENT.has(status);
      if (transient && attempt < this.retries) {
        await this.sleep(1000 * 3 ** attempt);
        continue;
      }
      throw new SyncError(json.message || `D&D Beyond rejected ${proxyOp} (${status ?? '?'})`, { ddbStatus: status, transient });
    }
  }

  async _call(op, proxyOp, payload) {
    if (this.dryRun()) {
      this.log('info', `[dry-run] ${proxyOp} ${JSON.stringify(payload)}`, op);
      return { success: true, dryRun: true, data: {} };
    }
    return this._send(op.characterId, proxyOp, payload);
  }

  async _read(op) {
    const json = op.scope === 'party' ? await this._send(op.characterId, 'partyRead', { campaignId: this._campaignOf(op) }) : await this._send(op.characterId, 'read');
    const data = json?.data;
    if (!data || !Array.isArray(data.inventory)) throw new SyncError('D&D Beyond read returned no inventory');
    return data;
  }

  _container(op) {
    const c = op.container;
    // A character's own inventory is the default container; omit it like the DDB sheet does.
    if (!c || c.typeId === ENTITY_TYPES.CHARACTER) return {};
    return { containerEntityId: c.id, containerEntityTypeId: c.typeId };
  }

  /**
   * The D&D Beyond row for an op's item. Returns { row, data } where row is
   * null when the item is not (or no longer) on D&D Beyond. For the party only
   * a stored id can be used, so row is { id, quantity: null }.
   */
  async _resolveRow(op) {
    const known = this.ids.get(op.itemId)?.ddbId ?? null;
    // Never link by name an item known not to be on D&D Beyond: the row with
    // that name belongs to another stack.
    if (!known && this.ids.knownMissing?.(op.itemId)) return { row: null, data: null };
    if (!this._canRead(op)) return { row: known ? { id: known, quantity: null } : null, data: null };
    if (this.dryRun() && known) return { row: { id: known, quantity: null }, data: null };
    const data = await this._read(op);
    if (known) {
      const row = data.inventory.find((r) => r.id === known);
      if (row) return { row, data };
      this.ids.forget(op.itemId);
      this._deletedOnDdb.add(op.itemId);
      this.log('info', `${op.name} is no longer on D&D Beyond (row #${known} gone)`, op);
      return { row: null, data };
    }
    const row = findRowFor(data.inventory, op.ref ?? { name: op.name }, {
      isClaimed: (id) => this.ids.isClaimed?.(id, op) ?? false,
      quantity: op.previousQuantity ?? op.quantity ?? null
    });
    if (row) {
      if (!this.dryRun()) await this.ids.set(op.itemId, row.id);
      this.log('info', `Linked ${op.name} to D&D Beyond row #${row.id}`, op);
    }
    return { row, data };
  }

  async _verifyRow(op, rowId, expect) {
    if (!this.verify() || this.dryRun() || !this._canRead(op)) return;
    const data = await this._read(op);
    const row = data.inventory.find((r) => r.id === rowId);
    if (expect === null) {
      if (row) throw new SyncError(`Verify failed: ${op.name} (#${rowId}) is still on D&D Beyond`);
      return;
    }
    if (!row) throw new SyncError(`Verify failed: ${op.name} (#${rowId}) is missing on D&D Beyond`);
    for (const [key, value] of Object.entries(expect)) {
      if (row[key] !== value) throw new SyncError(`Verify failed: ${op.name} ${key} is ${row[key]} on D&D Beyond, expected ${value}`);
    }
  }

  // --- operations ------------------------------------------------------------

  async _planAdd(op, { quantity = null } = {}) {
    // Already on D&D Beyond (a retried add whose item was added since, or whose verify failed after the write).
    if (this.ids.get(op.itemId)?.ddbId) {
      this.log('info', `${op.name} is already on D&D Beyond — not added again`, op);
      return;
    }
    const add = await this.planAddFor(op.itemId);
    if (!add) return;
    await this._add({ ...add, ...(quantity ? { quantity } : {}), itemId: op.itemId });
  }

  /**
   * POST inventory/item counts in bundles and stores at most 10 of them (seen
   * live: Torch 13 → 10, Crossbow Bolts 40 → 200, Ball Bearings 1 → 1000), while
   * the quantity call sets the exact number of units. After the add of a
   * stackable item the engine sets the units it wanted.
   */
  async _fixAddedQuantity(op, row, units) {
    if (op.definition?.stackable !== true || !this._canRead(op)) return;
    let quantity = Number.isInteger(row.quantity) ? row.quantity : null;
    if (quantity !== units) quantity = (await this._read(op)).inventory.find((r) => r.id === row.id)?.quantity ?? null;
    if (quantity === null || quantity === units) return;
    await this._call(op, 'quantity', { id: row.id, quantity: units });
    this.log('info', `${op.name}: D&D Beyond stored ${quantity}, set to ${units}`, op);
  }

  /** How D&D Beyond counts this item, as stored with it: { rows, definition } or { factor }. */
  _stack(op) {
    return this.ids.stackOf?.(op.itemId) ?? null;
  }

  /** The op in D&D Beyond units, for an item whose Foundry quantity counts bundles. */
  _inUnits(op) {
    const f = this._stack(op)?.factor ?? 1;
    if (f === 1) return op;
    const times = (n) => (n == null ? n : n * f);
    return { ...op, quantity: times(op.quantity), delta: times(op.delta), previousQuantity: times(op.previousQuantity) };
  }

  /**
   * Add `count` copies of a non-stackable item; D&D Beyond makes one row per
   * copy (seen live: 3 Daggers → 3 rows of 1). Returns the new row ids, or
   * null in dry run.
   */
  async _newRows(op, definition, count) {
    const container = this._container(op);
    const got = [];
    const isDef = (r) => r?.definitionId === definition.id || r?.definition?.id === definition.id;
    for (let left = count; left > 0; left -= 10) {
      const json = await this._call(op, 'add', {
        equipment: [{ entityId: definition.id, entityTypeId: definition.entityTypeId, quantity: Math.min(10, left), ...container }]
      });
      if (json.dryRun) return null;
      const added = addedRows(json).filter((r) => isDef(r) && Number.isInteger(r.id));
      // D&D Beyond stacked it after all (one row holding several): not one row per copy.
      if (added.some((r) => r.quantity > 1)) return { stacked: added.find((r) => r.quantity > 1) };
      got.push(...added.map((r) => r.id));
    }
    if (got.length < count && this._canRead(op)) {
      // The answer did not list every row: take the newest rows of this item nobody owns.
      const known = new Set([...got, ...(this._stack(op)?.rows ?? [])]);
      const fresh = (await this._read(op)).inventory
        .filter((r) => isDef(r) && !known.has(r.id) && !(this.ids.isClaimed?.(r.id, op) ?? false))
        .sort((a, b) => b.id - a.id)
        .slice(0, count - got.length);
      got.push(...fresh.map((r) => r.id));
    }
    return got;
  }

  async _verifyRows(op, present, gone = []) {
    if (!this.verify() || this.dryRun() || !this._canRead(op)) return;
    const have = new Set((await this._read(op)).inventory.map((r) => r.id));
    const missing = present.filter((id) => !have.has(id));
    if (missing.length) throw new SyncError(`Verify failed: ${op.name} rows ${missing.map((id) => `#${id}`).join(', ')} are missing on D&D Beyond`);
    const left = gone.filter((id) => have.has(id));
    if (left.length) throw new SyncError(`Verify failed: ${op.name} rows ${left.map((id) => `#${id}`).join(', ')} are still on D&D Beyond`);
  }

  async _removeRowIds(op, rowIds) {
    for (const id of rowIds) {
      try {
        await this._call(op, 'remove', { id, removeContainerContents: false });
      } catch (err) {
        if (err.ddbStatus !== 404) throw err;
      }
    }
  }

  async _storeRows(op, stack, rows) {
    if (rows.length) {
      await this.ids.set(op.itemId, rows[0]);
      await this.ids.setStack?.(op.itemId, { ...stack, rows });
    } else {
      this.ids.forget(op.itemId);
      await this.ids.setStack?.(op.itemId, null);
    }
  }

  async _addRows(op) {
    const definition = { id: op.definition.id, entityTypeId: op.definition.entityTypeId };
    const rows = await this._newRows(op, definition, op.quantity);
    if (rows === null) return;
    if (rows.stacked) {
      await this.ids.set(op.itemId, rows.stacked.id);
      this.log('info', `Added ${op.quantity}× ${op.name} → #${rows.stacked.id}`, op);
      await this._verifyRow(op, rows.stacked.id, { quantity: op.quantity });
      return this._flagsAfterAdd(op, rows.stacked.id);
    }
    if (!rows.length) return this._addWithoutRow(op);
    await this._storeRows(op, { definition }, rows);
    this.log('info', `Added ${op.quantity}× ${op.name} → ${rows.map((id) => `#${id}`).join(', ')}`, op);
    if (rows.length < op.quantity) {
      throw new SyncError(`${op.name}: asked for ${op.quantity} rows, found ${rows.length} on D&D Beyond`);
    }
    await this._verifyRows(op, rows);
    await this._flagsAfterAdd(op, rows[0]);
  }

  _addWithoutRow(op) {
    // Drop any stored id too: it may be one copied from another actor's item
    // (Item Piles copies flags), which is not this row.
    const unlinked = this.ids.unlink ? this.ids.unlink(op.itemId) : this.ids.release?.(op.itemId);
    if (!this._canRead(op)) this._partyRowUnknown.add(op.itemId);
    this.log(
      'warn',
      this._canRead(op)
        ? `Added ${op.name}, but could not find its D&D Beyond row — later changes link it by name`
        : `Added ${op.name} to the party inventory, but D&D Beyond did not answer its row id — remove it there by hand when it leaves the party`,
      op
    );
    return unlinked;
  }

  async _quantityRows(op, stack) {
    let rows = stack.rows;
    if (this._canRead(op) && !this.dryRun()) {
      const have = new Set((await this._read(op)).inventory.map((r) => r.id));
      rows = rows.filter((id) => have.has(id));
    }
    const target = this._delta(op) && op.delta != null ? Math.max(0, rows.length + op.delta) : op.quantity;
    const before = rows.length;
    let gone = [];
    if (target > rows.length) {
      const more = await this._newRows(op, stack.definition, target - rows.length);
      if (more === null) return;
      if (more.stacked) throw new SyncError(`${op.name}: D&D Beyond stacked the new copies in row #${more.stacked.id}; run link again`);
      rows = [...rows, ...more];
    } else if (target < rows.length) {
      gone = rows.slice(target);
      await this._removeRowIds(op, gone);
      if (this.dryRun()) return;
      rows = rows.slice(0, target);
    }
    if (rows.length !== stack.rows.length || gone.length || target !== before) await this._storeRows(op, stack, rows);
    if (target === before) return;
    this.log('info', `${op.name}: ${before} → ${rows.length} rows`, op);
    await this._verifyRows(op, rows, gone);
  }

  async _add(op) {
    if (op.definition?.stackable === false) return this._addRows(op);
    let json;
    const container = this._container(op);
    const factor = op.definition?.factor ?? 1;
    const units = op.quantity * factor;
    if (op.definition) {
      const bundle = op.definition.bundleSize ?? 1;
      // The add counts bundles (at most 10 stored); the quantity call below sets the exact units.
      const quantity = op.definition.stackable === true && bundle > 1 ? Math.min(10, Math.max(1, Math.round(units / bundle))) : op.quantity;
      json = await this._call(op, 'add', {
        equipment: [{ entityId: op.definition.id, entityTypeId: op.definition.entityTypeId, quantity, ...container }]
      });
    } else {
      json = await this._call(op, 'customItem', {
        name: op.custom.name,
        description: op.custom.description,
        quantity: op.quantity,
        cost: op.custom.cost,
        weight: op.custom.weight,
        ...container,
        ...(container.containerEntityTypeId === ENTITY_TYPES.CAMPAIGN ? { partyId: container.containerEntityId } : {})
      });
    }
    if (json.dryRun) return;

    let row = pickAddedRow(addedRows(json), op.definition);
    if (!row?.id && this._canRead(op)) {
      // No row in the answer: find the newest matching row nobody owns yet.
      const data = await this._read(op);
      row = findRowFor(
        [...data.inventory].sort((a, b) => a.id - b.id),
        { definitionId: op.definition?.id ?? null, name: op.custom?.name ?? op.name },
        { isClaimed: (id) => this.ids.isClaimed?.(id, op) ?? false }
      );
    }
    if (row && Number.isInteger(row.id)) {
      await this.ids.set(op.itemId, row.id);
      // A party custom item's definition lives on the carrier character it was created through.
      if (!op.definition) await this.ids.setCustom?.(op.itemId, customIdOfRow(row), op.characterId);
      if (factor !== 1) await this.ids.setStack?.(op.itemId, { factor });
      this.log('info', `Added ${op.quantity}× ${op.name}${op.definition ? '' : ' (custom)'}${factor !== 1 ? ` (${units} on D&D Beyond)` : ''} → #${row.id}`, op);
      await this._fixAddedQuantity(op, row, units);
      await this._verifyRow(op, row.id, { quantity: units });
      await this._flagsAfterAdd(op, row.id);
    } else await this._addWithoutRow(op);
  }

  /** An item that arrived equipped or attuned: set it on its (first) new row. */
  async _flagsAfterAdd(op, rowId) {
    if (op.equipped) {
      await this._call(op, 'equipped', { id: rowId, value: true });
      await this._verifyRow(op, rowId, { equipped: true });
    }
    if (op.attuned) {
      await this._call(op, 'attuned', { id: rowId, value: true });
      await this._verifyRow(op, rowId, { isAttuned: true });
    }
  }

  async _quantity(op) {
    const stack = this._stack(op);
    if (stack?.rows) return this._quantityRows(op, stack);
    const foundryDelta = op.delta;
    op = this._inUnits(op);
    const { row } = await this._resolveRow(op);
    if (!row && this._deletedOnDdb.has(op.itemId) && this._delta(op) && foundryDelta != null) {
      // A player removed it on D&D Beyond: D&D Beyond holds 0, so only what Foundry adds goes back.
      if (foundryDelta <= 0) {
        this.log('info', `${op.name} was removed on D&D Beyond; Foundry went down too — nothing to send`, op);
        return;
      }
      this._deletedOnDdb.delete(op.itemId);
      this.log('info', `${op.name} was removed on D&D Beyond — adding the ${foundryDelta} Foundry added`, op);
      return this._planAdd(op, { quantity: foundryDelta });
    }
    if (!row) {
      if ((this._canRead(op) || this.ids.knownMissing?.(op.itemId)) && op.quantity > 0) {
        this.log('info', `${op.name} is not on D&D Beyond yet — adding it`, op);
        return this._planAdd(op);
      }
      this.log('warn', `${op.name}: quantity change not sent, no D&D Beyond row known`, op);
      return;
    }
    let target = op.quantity;
    if (this._delta(op) && op.delta != null && Number.isInteger(row.quantity)) target = Math.max(0, row.quantity + op.delta);
    if (row.quantity === target) return;
    if (target === 0) {
      await this._call(op, 'remove', { id: row.id, removeContainerContents: false });
      this.ids.forget(op.itemId);
      this.log('info', `Removed ${op.name} (#${row.id})`, op);
      return this._verifyRow(op, row.id, null);
    }
    await this._call(op, 'quantity', { id: row.id, quantity: target });
    this.log('info', `${op.name}: quantity ${row.quantity ?? '?'} → ${target}`, op);
    return this._verifyRow(op, row.id, { quantity: target });
  }

  async _remove(op) {
    const stack = this._stack(op);
    if (stack?.rows) {
      await this._removeRowIds(op, stack.rows);
      if (this.dryRun()) return;
      this.ids.forget(op.itemId);
      await this.ids.setStack?.(op.itemId, null);
      this.log('info', `Removed ${op.name} (${stack.rows.map((id) => `#${id}`).join(', ')})`, op);
      return this._verifyRows(op, [], stack.rows);
    }
    op = this._inUnits(op);
    const { row } = await this._resolveRow(op);
    if (!row) {
      if (!this._canRead(op) && (this._partyRowUnknown.delete(op.itemId) || !this.ids.knownMissing?.(op.itemId))) {
        // The party inventory cannot be read, so an item without a row id cannot be found.
        this.log('warn', `${op.name} left the party, but its D&D Beyond row id is unknown — if it is in the campaign's Party Inventory, remove it there by hand`, op);
      } else this.log('info', `${op.name} was not on D&D Beyond — nothing to remove`, op);
      return;
    }
    // Delta mode keeps what a player added on the D&D Beyond sheet beyond the stack that left.
    const remaining = this._delta(op) && op.quantity && Number.isInteger(row.quantity) ? row.quantity - op.quantity : 0;
    if (remaining > 0) {
      await this._call(op, 'quantity', { id: row.id, quantity: remaining });
      this.ids.forget(op.itemId);
      this.log('info', `${op.name}: ${op.quantity} left Foundry, ${remaining} stay on D&D Beyond`, op);
      return this._verifyRow(op, row.id, { quantity: remaining });
    }
    // A custom item is a definition plus a row: removing only the row makes D&D Beyond show it again
    // (seen live), so delete the custom item the way the sheet does (CUSTOM_ITEM_DESTROY).
    // On a read row only the proxy's customItemId counts (ordinary rows can have definitionId 0 too).
    const customId = (Number.isInteger(row.customItemId) ? row.customItemId : null) ?? this.ids.customOf?.(op.itemId) ?? null;
    try {
      if (customId) {
        const container = this._container(op);
        const payload = {
          id: customId,
          mappingId: row.id,
          ...(container.containerEntityTypeId === ENTITY_TYPES.CAMPAIGN ? { partyId: container.containerEntityId } : {})
        };
        // Through the carrier it was created with (the party's carrier may have changed since).
        const carrier = op.scope === 'party' ? this.ids.customCarrierOf?.(op.itemId) : null;
        if (carrier && carrier !== op.characterId) {
          try {
            await this._call({ ...op, characterId: carrier }, 'customItemRemove', payload);
          } catch (err) {
            if (err.ddbStatus === 404) throw err;
            this.log('warn', `${op.name}: removing through its first carrier #${carrier} failed (${err.message}); trying #${op.characterId}`, op);
            await this._call(op, 'customItemRemove', payload);
          }
        } else await this._call(op, 'customItemRemove', payload);
      } else await this._call(op, 'remove', { id: row.id, removeContainerContents: false });
    } catch (err) {
      if (err.ddbStatus !== 404) throw err;
    }
    this.ids.forget(op.itemId);
    this.log('info', `Removed ${op.name} (#${row.id})`, op);
    return this._verifyRow(op, row.id, null);
  }

  /**
   * What D&D Beyond should show changed (an unidentified item was identified,
   * or hidden again): remove the row it has, then add the item as it is now.
   */
  async _replace(op) {
    await this._remove({ ...op, kind: 'remove', quantity: null });
    if (this.dryRun()) return;
    this.log('info', `${op.name}: replaced on D&D Beyond`, op);
    return this._planAdd(op);
  }

  async _flag(op, proxyOp, field) {
    const { row } = await this._resolveRow(op);
    if (!row) {
      this.log('debug', `${proxyOp} skipped: ${op.name} has no D&D Beyond row`, op);
      return;
    }
    if (row[field] === op.value) return;
    await this._call(op, proxyOp, { id: row.id, value: op.value });
    return this._verifyRow(op, row.id, { [field]: op.value });
  }

  _equipped(op) {
    return this._flag(op, 'equipped', 'equipped');
  }

  _attuned(op) {
    return this._flag(op, 'attuned', 'isAttuned');
  }

  async _currency(op) {
    let coins = op.coins;
    if (this._delta(op) && op.delta && !this.dryRun()) {
      const data = await this._read(op);
      const now = data.currencies ?? {};
      // Make change when D&D Beyond lacks the coin paid in (2 cp out of a purse of gold).
      const made = applyCoinDelta(now, op.delta);
      coins = made.coins;
      if (made.short) this.log('warn', `${op.scope === 'party' ? 'Party coins' : 'Coins'}: D&D Beyond was ${made.short} cp short of the payment; the purse is now empty`, op);
      // No electrum at this table: what D&D Beyond holds in ep goes to silver too.
      if (op.foldElectrum && coins.ep) coins = { ...coins, sp: coins.sp + 5 * coins.ep, ep: 0 };
      if (COINS.every((c) => coins[c] === (Number(now[c]) || 0))) return;
    }
    await this._call(op, 'currency', { ...coins, destinationEntityId: op.destination.id, destinationEntityTypeId: op.destination.typeId });
    const shown = Object.entries(coins).filter(([, n]) => n).map(([c, n]) => `${n} ${c}`).join(', ');
    this.log('info', `${op.scope === 'party' ? 'Party coins' : 'Coins'} set: ${shown || 'empty'}`, op);

    if (this.verify() && !this.dryRun() && this._canRead(op)) {
      const after = (await this._read(op)).currencies ?? {};
      const off = COINS.filter((c) => (Number(after[c]) || 0) !== coins[c]);
      if (off.length) throw new SyncError(`Verify failed: coins on D&D Beyond differ (${off.map((c) => `${c} ${after[c]}≠${coins[c]}`).join(', ')})`);
    }
    // What the party holds on D&D Beyond now, for a Foundry party that follows it.
    if (op.scope === 'party' && !this.dryRun() && this._canRead(op)) await this.onPartyCoins({ ...coins }, op);
  }
}
