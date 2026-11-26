export class RemoteCandidates {
  private pending: RTCIceCandidateInit[] = [];
  private current: Set<string> | undefined;
  private retired = new Set<string>();
  private closed = false;

  constructor(private readonly insert: (candidate: RTCIceCandidateInit) => Promise<void>) {}

  async add(candidate: RTCIceCandidateInit) {
    if (this.closed) return;
    const fragment = candidate.usernameFragment;
    if (fragment && this.retired.has(fragment)) return;
    if (!this.current || (fragment && this.current.size && !this.current.has(fragment))) {
      if (this.pending.length < 128) this.pending.push(candidate);
      return;
    }
    await this.insert(candidate);
  }

  async description(sdp: string) {
    if (this.closed) return;
    const next = new Set([...sdp.matchAll(/^a=ice-ufrag:([^\r\n]+)\r?$/gm)].map((match) => match[1]!));
    for (const old of this.current ?? []) {
      if (!next.has(old)) {
        if (this.retired.size >= 16) this.retired.clear();
        this.retired.add(old);
      }
    }
    this.current = next;
    const candidates = this.pending;
    this.pending = [];
    for (const candidate of candidates) await this.add(candidate);
  }

  clear() {
    this.closed = true;
    this.pending = [];
    this.retired.clear();
  }
}
