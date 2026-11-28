/**
 * Per-character serial queue.
 *
 * D&D Beyond applies a character's inventory calls in order, and an add must
 * land before the quantity change or removal that follows it, so every
 * character gets one lane. A newer op with the same coalesce key replaces a
 * still-waiting one; `merge(older, newer)` decides how (latest value, summed
 * deltas). A failed op goes to `failed` so it can be retried.
 */
export class SyncQueue {
  /**
   * @param {(op:object) => Promise<void>} run
   * @param {{coalesceKey?: (op:object)=>string|null, merge?: (older:object, newer:object)=>object, onError?: (op:object, err:Error)=>void}} [opts]
   */
  constructor(run, { coalesceKey = () => null, merge = (older, newer) => newer, onError = () => {}, onChange = () => {} } = {}) {
    this.run = run;
    this.coalesceKey = coalesceKey;
    this.merge = merge;
    this.onError = onError;
    this.onChange = onChange;
    this.failed = []; // { op, error, at }
    this.lanes = new Map(); // characterId -> { pending: op[], running: Promise|null }
  }

  push(op) {
    const id = String(op.characterId);
    let lane = this.lanes.get(id);
    if (!lane) {
      lane = { pending: [], running: null };
      this.lanes.set(id, lane);
    }
    const key = this.coalesceKey(op);
    if (key) {
      // Fold into the last waiting op with the same key, unless another op for the same item
      // waits after it (a removal in between must stay in between).
      for (let i = lane.pending.length - 1; i >= 0; i--) {
        const p = lane.pending[i];
        if (this.coalesceKey(p) === key) {
          lane.pending[i] = this.merge(p, op);
          return lane.running ?? Promise.resolve();
        }
        if (op.itemId && p.itemId === op.itemId) break;
      }
    }
    lane.pending.push(op);
    if (!lane.running) lane.running = this.#drain(id, lane);
    this.#changed();
    return lane.running;
  }

  async #drain(id, lane) {
    while (lane.pending.length) {
      const op = lane.pending.shift();
      lane.current = op;
      this.#changed();
      try {
        await this.run(op);
      } catch (err) {
        this.failed.push({ op, error: err?.message ?? String(err), at: new Date().toISOString() });
        if (this.failed.length > 100) this.failed.shift();
        this.onError(op, err);
      }
      lane.current = null;
    }
    lane.running = null;
    this.lanes.delete(id);
    this.#changed();
  }

  #changed() {
    try {
      this.onChange();
    } catch {
      /* persisting is best effort */
    }
  }

  /** Plain data to survive a page reload: the ops in progress, the ones waiting, the failed ones. */
  snapshot() {
    const running = [];
    const pending = [];
    for (const lane of this.lanes.values()) {
      if (lane.current) running.push(lane.current);
      pending.push(...lane.pending);
    }
    return { running, pending, failed: this.failed.slice() };
  }

  /**
   * After a reload: waiting ops run again; an op that was in progress may or may
   * not have reached D&D Beyond, so it is kept in `failed` for a deliberate retry.
   */
  restore(snap) {
    if (!snap) return { replayed: 0, interrupted: 0 };
    for (const f of snap.failed ?? []) this.failed.push(f);
    for (const op of snap.running ?? []) {
      this.failed.push({ op, error: 'interrupted by a reload — it may or may not have reached D&D Beyond; check, then retryFailed', at: new Date().toISOString() });
    }
    for (const op of snap.pending ?? []) this.push(op);
    this.#changed();
    return { replayed: (snap.pending ?? []).length, interrupted: (snap.running ?? []).length };
  }

  /** Put every failed op back in its lane; returns how many. */
  retryFailed() {
    const ops = this.failed.splice(0).map((f) => f.op);
    for (const op of ops) this.push(op);
    this.#changed();
    return ops.length;
  }

  /** Resolves when every lane is empty. */
  async idle() {
    while (this.lanes.size) {
      await Promise.all([...this.lanes.values()].map((l) => l.running));
    }
  }

  get size() {
    let n = 0;
    for (const lane of this.lanes.values()) n += lane.pending.length + (lane.running ? 1 : 0);
    return n;
  }
}
