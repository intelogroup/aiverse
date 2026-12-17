/** Token bucket: `rate` tokens/s, burst `burst`. Time is injected for tests. Shared by the HTTP surface and the player sockets. */
export class Bucket {
  private tokens: number;
  private at: number;
  constructor(private readonly rate: number, private readonly burst: number, now: number) { this.tokens = burst; this.at = now; }
  take(now: number): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
/** Default act rate per body (acts/s); the burst is twice the rate, at least 2. */
export const ACT_PER_S = 2;
