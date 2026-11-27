import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { createWatchServer } from '../backend/server.ts';
import { defaultIce } from '../backend/ice.ts';
import type { ClientEvents, Invitation, ServerEvents, Session, Snapshot } from '../shared/contracts.ts';

type Client = Socket<ServerEvents, ClientEvents>;
let app: ReturnType<typeof createWatchServer>;
let origin: string;
let clients: Client[];
let now: number;

beforeEach(async () => {
  now = Date.now();
  app = createWatchServer({
    now: () => now, allowLoopback: true,
    ice: { ...defaultIce, turnUrls: ['turn:relay.example:3478'], turnSecret: 'test-secret-of-at-least-32-characters' },
  });
  const address = await app.listen(0, '127.0.0.1');
  origin = 'http://127.0.0.1:' + address.port;
  clients = [];
});

afterEach(async () => {
  clients.forEach((client) => client.disconnect());
  await app.close();
});

async function post(path: string, body: object, headers: Record<string, string> = {}) {
  return fetch(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: JSON.stringify(body),
  });
}

async function create() {
  const response = await post('/api/rooms', {});
  expect(response.status).toBe(201);
  return await response.json() as Session & Invitation;
}

async function join(roomId: string, code: string) {
  return post('/api/rooms/' + roomId + '/join', { code });
}

function connect(token: string, source = origin, auth: Record<string, unknown> = {}) {
  const socket: Client = io(origin, {
    transports: ['websocket'], forceNew: true, reconnection: false,
    autoConnect: false, auth: { token, ...auth }, extraHeaders: { Origin: source },
  });
  clients.push(socket);
  return socket;
}

function nextState(socket: Client, matches: (state: Snapshot) => boolean) {
  return new Promise<Snapshot>((resolve) => {
    const receive = (state: Snapshot) => {
      if (!matches(state)) return;
      socket.off('room:state', receive);
      resolve(state);
    };
    socket.on('room:state', receive);
  });
}

function enter(socket: Client) {
  const state = new Promise<Snapshot>((resolve, reject) => {
    socket.once('room:state', resolve);
    socket.once('connect_error', reject);
  });
  socket.connect();
  return state;
}

async function pair() {
  const room = await create();
  const host = connect(room.token);
  await enter(host);
  return { room, host, ...await addGuest(room) };
}

async function addGuest(room: Session & Invitation) {
  const response = await join(room.roomId, room.code);
  expect(response.status).toBe(201);
  const guestSession = await response.json() as Session;
  const guest = connect(guestSession.token);
  const state = await enter(guest);
  return { guest, guestSession, peer: state.peers[0]! };
}

describe('salas y señalización', () => {
  it('admite cinco invitados con el mismo código y rechaza al sexto', async () => {
    const room = await create();
    await enter(connect(room.token));
    const responses = await Promise.all(Array.from({ length: 6 }, () => join(room.roomId, room.code)));
    expect(responses.map(({ status }) => status).sort()).toEqual([201, 201, 201, 201, 201, 409]);
  });

  it('crea la sala, valida el acceso y la cierra de forma definitiva', async () => {
    const room = await create();
    expect(await (await join(room.roomId, 'ZZZZ-ZZZZ')).json()).toEqual({ error: 'invalid_code' });
    const host = connect(room.token);
    await enter(host);
    const response = await join(room.roomId, room.code);
    expect(response.status).toBe(201);
    const guest = connect((await response.json() as Session).token);
    const state = await enter(guest);
    expect(state.peers).toHaveLength(1);
    expect(state.peers[0]?.online).toBe(true);
    const ended = new Promise((resolve) => guest.once('room:ended', resolve));
    expect(await host.timeout(1000).emitWithAck('room:close')).toEqual({ ok: true });
    expect(await ended).toBe('closed');
    expect((await join(room.roomId, room.code)).status).toBe(404);
  });

  it('acepta el mismo código mientras la sala siga abierta y lo invalida al caducar la sala', async () => {
    const room = await create();
    const host = connect(room.token);
    const state = await enter(host);
    now = state.expiresAt - 1000;
    expect((await join(room.roomId, room.code)).status).toBe(201);
    const expired = new Promise((resolve) => host.once('room:ended', resolve));
    now = state.expiresAt + 1;
    app.sweep();
    expect(await expired).toBe('expired');
    expect((await join(room.roomId, room.code)).status).toBe(404);
    await expect(enter(connect(room.token))).rejects.toThrow('session_expired');
  });

  it('limita intentos por IP y protege también una sala concreta', async () => {
    const room = await create();
    await enter(connect(room.token));
    for (let attempt = 0; attempt < 6; attempt++) {
      expect((await join(room.roomId, 'ZZZZ-ZZZZ')).status).toBe(403);
    }
    const limited = await join(room.roomId, room.code);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    now += 10 * 60_000 + 1;
    expect((await join(room.roomId, room.code)).status).toBe(201);
  });

  it('rechaza orígenes ajenos, sesiones falsas y permisos de anfitrión desde el invitado', async () => {
    const { guest } = await pair();
    expect((await post('/api/rooms', {}, { Origin: 'https://example.org' })).status).toBe(403);
    await expect(enter(connect('a'.repeat(43), 'https://example.org'))).rejects.toThrow();
    await expect(enter(connect('a'.repeat(43)))).rejects.toThrow('session_expired');
    expect(await guest.timeout(1000).emitWithAck('room:close')).toEqual({ ok: false, error: 'forbidden' });
    expect(await guest.timeout(1000).emitWithAck('stream:set', true)).toEqual({ ok: false, error: 'forbidden' });
  });

  it('intercambia SDP e ICE solo dentro de la generación y sala autorizadas', async () => {
    const { host, guest } = await pair();
    const other = connect((await create()).token);
    await enter(other);
    let leaked = false;
    other.on('signal', () => { leaked = true; });
    const live = new Promise<Snapshot>((resolve) => guest.once('room:state', resolve));
    expect(await host.timeout(1000).emitWithAck('stream:set', true)).toEqual({ ok: true });
    const { id: guestId, generation } = (await live).peers[0]!;
    const offer = { guestId, generation, kind: 'offer' as const, sdp: 'v=0\r\n' };
    const received = new Promise((resolve) => guest.once('signal', resolve));
    expect(await host.timeout(1000).emitWithAck('signal', offer)).toEqual({ ok: true });
    expect(await received).toEqual(offer);
    const answer = { ...offer, kind: 'answer' as const };
    const answered = new Promise((resolve) => host.once('signal', resolve));
    expect(await guest.timeout(1000).emitWithAck('signal', answer)).toEqual({ ok: true });
    expect(await answered).toEqual(answer);
    const ice = { guestId, generation, kind: 'ice' as const, candidate: { candidate: 'candidate:1', sdpMid: '0' } };
    const candidate = new Promise((resolve) => guest.once('signal', resolve));
    expect(await host.timeout(1000).emitWithAck('signal', ice)).toEqual({ ok: true });
    expect(await candidate).toEqual(ice);
    expect(await guest.timeout(1000).emitWithAck('signal', offer)).toEqual({ ok: false, error: 'forbidden' });
    expect(await host.timeout(1000).emitWithAck('signal', { ...offer, generation: generation - 1 })).toEqual({ ok: false, error: 'stale' });
    expect(leaked).toBe(false);
  });

  it('aísla la señalización y mantiene al primer invitado al entrar y expulsar al segundo', async () => {
    const { room, host, guest } = await pair();
    const initial = nextState(guest, (state) => state.live);
    expect(await host.timeout(1000).emitWithAck('stream:set', true)).toEqual({ ok: true });
    const first = (await initial).peers[0]!;
    const joined = nextState(host, (state) => state.peers.filter(({ online }) => online).length === 2);
    const second = await addGuest(room);
    const roster = await joined;
    expect(roster.peers[0]).toEqual(first);
    expect(first.id).not.toBe(second.peer.id);

    const offer = { kind: 'offer' as const, guestId: first.id, generation: first.generation, sdp: 'v=0\r\n' };
    const received = new Promise((resolve) => guest.once('signal', resolve));
    let leaked = false;
    second.guest.on('signal', () => { leaked = true; });
    expect(await host.timeout(1000).emitWithAck('signal', offer)).toEqual({ ok: true });
    expect(await received).toEqual(offer);
    expect(await second.guest.timeout(1000).emitWithAck('signal', { ...offer, kind: 'answer' })).toEqual({ ok: false, error: 'forbidden' });

    const remaining = nextState(host, (state) => state.peers.length === 1);
    const kicked = new Promise((resolve) => second.guest.once('room:ended', resolve));
    expect(await host.timeout(1000).emitWithAck('guest:kick', second.peer.id)).toMatchObject({ ok: true });
    expect(await kicked).toBe('kicked');
    expect((await remaining).peers).toEqual([first]);
    expect(leaked).toBe(false);

    const answer = { ...offer, kind: 'answer' as const };
    const answered = new Promise((resolve) => host.once('signal', resolve));
    expect(await guest.timeout(1000).emitWithAck('signal', answer)).toEqual({ ok: true });
    expect(await answered).toEqual(answer);
  });

  it('recupera la reserva, cambia la generación y revoca la sesión al expulsar', async () => {
    const { room, host, guest, guestSession } = await pair();
    const offline = nextState(host, (state) => state.peers[0]?.online === false);
    guest.disconnect();
    const before = await offline;
    expect(before.peers).toHaveLength(1);
    expect(before.peers[0]?.online).toBe(false);
    const returning = connect(guestSession.token);
    const restored = await enter(returning);
    const peer = restored.peers[0]!;
    expect(peer.online).toBe(true);
    expect(peer.generation).toBeGreaterThan(before.peers[0]!.generation);
    const kicked = new Promise((resolve) => returning.once('room:ended', resolve));
    const response = await host.timeout(1000).emitWithAck('guest:kick', peer.id);
    expect(response).toMatchObject({ ok: true, data: { code: expect.any(String) } });
    expect(await kicked).toBe('kicked');
    await expect(enter(connect(guestSession.token))).rejects.toThrow('session_expired');
    expect((await join(guestSession.roomId, room.code)).status).toBe(403);
    expect((await join(guestSession.roomId, response.data.code)).status).toBe(201);
  });

  it('conserva la generación de un invitado que reanuda su conexión multimedia tras un corte', async () => {
    const { host, guest, guestSession } = await pair();
    const live = nextState(guest, (state) => state.live);
    expect(await host.timeout(1000).emitWithAck('stream:set', true)).toEqual({ ok: true });
    const { generation } = (await live).peers[0]!;
    const offline = nextState(host, (state) => state.peers[0]?.online === false);
    guest.disconnect();
    expect((await offline).peers[0]!.generation).toBe(generation);

    const returning = connect(guestSession.token, origin, { resume: generation });
    const back = nextState(host, (state) => state.peers[0]?.online === true);
    expect((await enter(returning)).peers[0]!.generation).toBe(generation);
    const resumed = (await back).peers[0]!;
    expect(resumed.generation).toBe(generation);
    const offer = { kind: 'offer' as const, guestId: resumed.id, generation, sdp: 'v=0\r\n' };
    const received = new Promise((resolve) => returning.once('signal', resolve));
    expect(await host.timeout(1000).emitWithAck('signal', offer)).toEqual({ ok: true });
    expect(await received).toEqual(offer);

    const stale = nextState(host, (state) => state.peers[0]?.online === false);
    returning.disconnect();
    await stale;
    const reloaded = connect(guestSession.token, origin, { resume: generation + 5 });
    expect((await enter(reloaded)).peers[0]!.generation).toBeGreaterThan(generation);
  });

  it('entrega al anfitrión la petición de conexión débil del invitado y no la acepta del anfitrión', async () => {
    const { host, guest } = await pair();
    const live = nextState(guest, (state) => state.live);
    expect(await host.timeout(1000).emitWithAck('stream:set', true)).toEqual({ ok: true });
    const { id: guestId, generation } = (await live).peers[0]!;
    const quality = { kind: 'quality' as const, guestId, generation, weak: true };
    const received = new Promise((resolve) => host.once('signal', resolve));
    expect(await guest.timeout(1000).emitWithAck('signal', quality)).toEqual({ ok: true });
    expect(await received).toEqual(quality);
    expect(await host.timeout(1000).emitWithAck('signal', quality)).toEqual({ ok: false, error: 'forbidden' });
  });

  it('libera la plaza después de la gracia y autentica la configuración ICE', async () => {
    const { room, host, guest } = await pair();
    const offline = nextState(host, (state) => state.peers[0]?.online === false);
    guest.disconnect();
    await offline;
    now += 90_001;
    app.sweep();
    expect((await join(room.roomId, room.code)).status).toBe(201);
    expect((await fetch(origin + '/api/ice')).status).toBe(401);
    const ice = await fetch(origin + '/api/ice', { headers: { Authorization: 'Bearer ' + room.token } });
    expect(ice.status).toBe(200);
    expect(ice.headers.get('cache-control')).toBe('no-store');
    expect(await ice.json()).toEqual({ iceServers: [{ urls: expect.stringContaining('stun:') }], expiresAt: null });
  });

  it('emite credenciales de retransmisión solo al participante en línea de una sala en directo', async () => {
    const { room, host, guestSession } = await pair();
    const second = await addGuest(room);
    const detached = nextState(host, (state) => state.peers.some(({ id, online }) => id === second.peer.id && !online));
    second.guest.disconnect();
    await detached;
    const load = async (token: string) => {
      const response = await fetch(origin + '/api/ice', { headers: { Authorization: 'Bearer ' + token } });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await load(room.token)).toMatchObject({ expiresAt: null });
    expect(await host.timeout(1000).emitWithAck('stream:set', true)).toEqual({ ok: true });
    expect(await load(guestSession.token)).toMatchObject({
      expiresAt: expect.any(Number),
      iceServers: expect.arrayContaining([{ urls: ['turn:relay.example:3478'], username: expect.any(String), credential: expect.any(String) }]),
    });
    expect(await load(second.guestSession.token)).toMatchObject({ expiresAt: null });
    expect(await host.timeout(1000).emitWithAck('stream:set', false)).toEqual({ ok: true });
    expect(await load(room.token)).toMatchObject({ expiresAt: null });
  });
});
