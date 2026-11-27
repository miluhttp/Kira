import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { MAX_GUESTS } from '../shared/contracts.ts';
import type { EndReason, ErrorCode, Invitation, Session, Snapshot } from '../shared/contracts.ts';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const roomLifetime = 4 * 60 * 60_000;
const reconnectGrace = 90_000;

export class RequestError extends Error {
  constructor(readonly code: ErrorCode, readonly status: number, readonly retryAfter?: number) {
    super(code);
  }
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

interface Member {
  id: string;
  key: string;
  role: Session['role'];
  socketId?: string;
  reservedUntil: number;
}

interface Guest extends Member {
  number: number;
  generation: number;
}

interface Room {
  id: string;
  expiresAt: number;
  codeHash: Buffer;
  host: Member;
  guests: Map<string, Guest>;
  nextGuestNumber: number;
  generation: number;
  live: boolean;
}

export interface Membership { room: Room; member: Member }

export class Rooms {
  private readonly rooms = new Map<string, Room>();
  private readonly sessions = new Map<string, Membership>();
  private readonly key = randomBytes(32);

  constructor(
    private readonly now: () => number,
    private readonly notify: (id: string, state: Snapshot) => void,
    private readonly end: (socketId: string, reason: EndReason) => void,
    private readonly maxRooms: number,
  ) {}

  private member(roomId: string, role: Session['role']) {
    const token = randomBytes(32).toString('base64url');
    return {
      session: { token, roomId, role },
      member: { id: randomBytes(12).toString('base64url'), key: digest(token), role, reservedUntil: this.now() + reconnectGrace },
    };
  }

  create() {
    if (this.rooms.size >= this.maxRooms) throw new RequestError('capacity', 503);
    let id = randomBytes(12).toString('base64url');
    while (this.rooms.has(id)) id = randomBytes(12).toString('base64url');
    const host = this.member(id, 'host');
    const room: Room = {
      id, host: host.member, guests: new Map(), nextGuestNumber: 1, codeHash: Buffer.alloc(32),
      expiresAt: this.now() + roomLifetime, generation: 1, live: false,
    };
    this.rooms.set(id, room);
    this.sessions.set(host.member.key, { room, member: host.member });
    return { ...host.session, ...this.invite(room) };
  }

  private hashCode(roomId: string, code: string) {
    return createHmac('sha256', this.key).update(roomId + ':' + code).digest();
  }

  invite(room: Room): Invitation {
    const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('');
    room.codeHash = this.hashCode(room.id, code);
    return { code: code.slice(0, 4) + '-' + code.slice(4) };
  }

  join(id: string, code: string) {
    const room = this.rooms.get(id);
    if (!room || this.now() >= room.expiresAt) throw new RequestError('room_missing', 404);
    if (!timingSafeEqual(room.codeHash, this.hashCode(id, code))) throw new RequestError('invalid_code', 403);
    if (room.guests.size >= MAX_GUESTS) throw new RequestError('room_full', 409);
    const guest = this.member(id, 'guest');
    const member: Guest = { ...guest.member, number: room.nextGuestNumber++, generation: 1 };
    room.guests.set(member.id, member);
    this.sessions.set(member.key, { room, member });
    this.publish(room);
    return guest.session;
  }

  authenticate(token: string) {
    const membership = this.sessions.get(digest(token));
    if (!membership) throw new RequestError('session_expired', 401);
    const { room, member } = membership;
    if (this.now() >= room.expiresAt || (!member.socketId && this.now() >= member.reservedUntil)) {
      throw new RequestError('session_expired', 401);
    }
    return membership;
  }

  isCurrent(membership: Membership, socketId: string) {
    const { room, member } = membership;
    return this.sessions.get(member.key) === membership && member.socketId === socketId && room.expiresAt > this.now();
  }

  attach({ room, member }: Membership, socketId: string, resume?: number) {
    if (!this.sessions.has(member.key) || room.expiresAt <= this.now() || (!member.socketId && member.reservedUntil <= this.now())) {
      this.end(socketId, 'expired');
      return;
    }
    const previous = member.socketId;
    member.socketId = socketId;
    if (previous && previous !== socketId) this.end(previous, 'replaced');
    if (member.role === 'host') return this.refresh(room);
    // A guest that still holds the peer of this generation resumes it, so a signaling blip keeps the media flowing.
    if (resume !== undefined && room.guests.get(member.id)?.generation === resume) this.publish(room);
    else this.refresh(room, member.id);
  }

  detach({ room, member }: Membership, socketId: string) {
    if (member.socketId !== socketId || !this.sessions.has(member.key)) return;
    member.socketId = undefined;
    member.reservedUntil = this.now() + reconnectGrace;
    if (member.role === 'host') {
      room.live = false;
      this.refresh(room);
    } else {
      this.publish(room);
    }
  }

  setLive(room: Room, live: boolean) {
    if (room.live === live) return;
    room.live = live;
    this.refresh(room);
  }

  refresh(room: Room, guestId?: string) {
    if (guestId) {
      const guest = room.guests.get(guestId);
      if (!guest) throw new RequestError('stale', 409);
      guest.generation++;
    } else {
      room.generation++;
      for (const guest of room.guests.values()) guest.generation++;
    }
    this.publish(room);
  }

  private publish(room: Room) {
    const state = { expiresAt: room.expiresAt, live: room.live, hostOnline: Boolean(room.host.socketId) };
    const roster = [...room.guests.values()].map(({ id, number, generation, socketId }) => ({
      socketId, snapshot: { id, number, generation, online: Boolean(socketId) },
    }));
    if (room.host.socketId) this.notify(room.host.socketId, { ...state, peers: roster.map((entry) => entry.snapshot) });
    for (const { socketId, snapshot } of roster) {
      if (socketId) this.notify(socketId, { ...state, peers: [snapshot] });
    }
  }

  removeGuest(room: Room, guestId: string, notify = true) {
    const guest = room.guests.get(guestId);
    if (!guest) return false;
    this.sessions.delete(guest.key);
    room.guests.delete(guest.id);
    if (guest.socketId && notify) this.end(guest.socketId, 'kicked');
    this.publish(room);
    return true;
  }

  close(room: Room, reason: EndReason) {
    this.rooms.delete(room.id);
    for (const member of [room.host, ...room.guests.values()]) {
      this.sessions.delete(member.key);
      if (member.socketId) this.end(member.socketId, reason);
    }
  }

  sweep() {
    const now = this.now();
    for (const room of this.rooms.values()) {
      if (room.expiresAt <= now || (!room.host.socketId && room.host.reservedUntil <= now)) {
        this.close(room, 'expired');
      } else {
        for (const guest of room.guests.values()) {
          if (!guest.socketId && guest.reservedUntil <= now) this.removeGuest(room, guest.id, false);
        }
      }
    }
  }
}
