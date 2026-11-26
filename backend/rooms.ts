import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { EndReason, ErrorCode, Invitation, Session, Snapshot } from '../shared/contracts.ts';

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const roomLifetime = 4 * 60 * 60_000;
const codeLifetime = 30 * 60_000;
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
  key: string;
  role: Session['role'];
  socketId?: string;
  reservedUntil: number;
}

interface Room {
  id: string;
  expiresAt: number;
  codeExpiresAt: number;
  codeHash: Buffer;
  host: Member;
  guest?: Member;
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
      member: { key: digest(token), role, reservedUntil: this.now() + reconnectGrace },
    };
  }

  create() {
    if (this.rooms.size >= this.maxRooms) throw new RequestError('capacity', 503);
    let id = randomBytes(12).toString('base64url');
    while (this.rooms.has(id)) id = randomBytes(12).toString('base64url');
    const host = this.member(id, 'host');
    const room: Room = {
      id, host: host.member, codeExpiresAt: 0, codeHash: Buffer.alloc(32),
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
    room.codeExpiresAt = Math.min(room.expiresAt, this.now() + codeLifetime);
    this.publish(room);
    return { code: code.slice(0, 4) + '-' + code.slice(4), codeExpiresAt: room.codeExpiresAt };
  }

  join(id: string, code: string) {
    const room = this.rooms.get(id);
    if (!room) throw new RequestError('room_missing', 404);
    if (this.now() >= room.codeExpiresAt) throw new RequestError('code_expired', 410);
    if (!timingSafeEqual(room.codeHash, this.hashCode(id, code))) throw new RequestError('invalid_code', 403);
    if (room.guest) throw new RequestError('room_full', 409);
    const guest = this.member(id, 'guest');
    room.guest = guest.member;
    this.sessions.set(guest.member.key, { room, member: guest.member });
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

  attach({ room, member }: Membership, socketId: string) {
    if (!this.sessions.has(member.key) || room.expiresAt <= this.now() || (!member.socketId && member.reservedUntil <= this.now())) {
      this.end(socketId, 'expired');
      return;
    }
    const previous = member.socketId;
    member.socketId = socketId;
    room.generation++;
    if (previous && previous !== socketId) this.end(previous, 'replaced');
    this.publish(room);
  }

  detach({ room, member }: Membership, socketId: string) {
    if (member.socketId !== socketId || !this.sessions.has(member.key)) return;
    member.socketId = undefined;
    member.reservedUntil = this.now() + reconnectGrace;
    if (member.role === 'host') room.live = false;
    room.generation++;
    this.publish(room);
  }

  setLive(room: Room, live: boolean) {
    if (room.live === live) return;
    room.live = live;
    this.refresh(room);
  }

  refresh(room: Room) {
    room.generation++;
    this.publish(room);
  }

  private publish(room: Room) {
    const state: Snapshot = {
      generation: room.generation, expiresAt: room.expiresAt, codeExpiresAt: room.codeExpiresAt,
      live: room.live, hostOnline: Boolean(room.host.socketId), guestOnline: Boolean(room.guest?.socketId),
      guestReserved: Boolean(room.guest),
    };
    if (room.host.socketId) this.notify(room.host.socketId, state);
    if (room.guest?.socketId) this.notify(room.guest.socketId, state);
  }

  removeGuest(room: Room, notify = true) {
    const guest = room.guest;
    if (!guest) return;
    this.sessions.delete(guest.key);
    room.guest = undefined;
    room.generation++;
    if (guest.socketId && notify) this.end(guest.socketId, 'kicked');
    this.publish(room);
  }

  close(room: Room, reason: EndReason) {
    this.rooms.delete(room.id);
    for (const member of [room.host, room.guest]) {
      if (!member) continue;
      this.sessions.delete(member.key);
      if (member.socketId) this.end(member.socketId, reason);
    }
  }

  sweep() {
    const now = this.now();
    for (const room of this.rooms.values()) {
      if (room.expiresAt <= now || (!room.host.socketId && room.host.reservedUntil <= now)) {
        this.close(room, 'expired');
      } else if (room.guest && !room.guest.socketId && room.guest.reservedUntil <= now) {
        this.removeGuest(room);
      }
    }
  }
}
