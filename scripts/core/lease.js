/**
 * Sender lease: one client sends, even when the same GM user is connected from
 * several tabs or devices (Foundry keeps several sockets per user, and
 * `game.users.activeGM.isSelf` is true in each of them).
 *
 * The lease is a small record { session, at } kept where every client of the
 * user sees it (the GM user's flags). The holder renews it on every tick; another
 * session takes it over when it is released (a tab closing) or has not been
 * renewed for `ttl` ms (a tab that crashed). Pure: storage and clock are injected.
 */
export class SenderLease {
  /**
   * @param {{session: string, read: () => ({session:string, at:number}|null), write: (lease:object) => Promise<void>, now?: () => number, ttl?: number}} opts
   */
  constructor({ session, read, write, now = () => Date.now(), ttl = 75000 }) {
    Object.assign(this, { session, read, write, now, ttl });
  }

  current() {
    const l = this.read();
    return l && typeof l.session === 'string' && Number.isFinite(l.at) ? l : null;
  }

  /** Is the lease free to take: never set, released, or not renewed for ttl? */
  free(l = this.current()) {
    return !l || this.now() - l.at >= this.ttl;
  }

  holds() {
    const l = this.current();
    return !!l && l.session === this.session && !this.free(l);
  }

  /** Renew when held, claim when free; otherwise leave it to the holder. Returns holds(). */
  async tick() {
    const l = this.current();
    if (!l || l.session === this.session || this.free(l)) await this.write({ session: this.session, at: this.now() });
    return this.holds();
  }

  /** Let another session take over at once (tab closing). */
  async release() {
    if (this.current()?.session === this.session) await this.write({ session: this.session, at: 0 });
  }
}
