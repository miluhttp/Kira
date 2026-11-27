import { RequestError } from './rooms.ts';

export class Limits {
  private readonly buckets = new Map<string, { count: number; until: number }>();

  constructor(private readonly now: () => number) {}

  check(key: string, max: number, interval: number, consume = true) {
    const bucket = this.buckets.get(key);
    const now = this.now();
    if (bucket && bucket.until > now) {
      if (bucket.count >= max) {
        throw new RequestError('limited', 429, Math.ceil((bucket.until - now) / 1000));
      }
      if (consume) bucket.count++;
      return;
    }

    if (!consume) return;

    if (this.buckets.size >= 20_000) {
      this.sweep();
      if (this.buckets.size >= 20_000) throw new RequestError('limited', 429, 60);
    }
    this.buckets.set(key, { count: 1, until: now + interval });
  }

  sweep() {
    const now = this.now();
    for (const [key, bucket] of this.buckets) {
      if (bucket.until <= now) this.buckets.delete(key);
    }
  }
}
