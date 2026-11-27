import express from 'express';
import type { ErrorRequestHandler } from 'express';
import helmet from 'helmet';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import type { Socket } from 'socket.io';
import { guestIdSchema, joinSchema, resumeSchema, roomIdSchema, signalSchema, tokenSchema } from '../shared/contracts.ts';
import type { ClientEvents, Result, ServerEvents } from '../shared/contracts.ts';
import { defaultIce, requestIceConfig } from './ice.ts';
import type { IceOptions } from './ice.ts';
import { Limits } from './limits.ts';
import { RequestError, Rooms } from './rooms.ts';
import type { Membership } from './rooms.ts';

type Data = { membership: Membership; resume?: number };
type WatchSocket = Socket<ClientEvents, ServerEvents, Record<string, never>, Data>;

interface Options {
  now?: () => number;
  allowLoopback?: boolean;
  publicOrigin?: string;
  trustProxy?: boolean;
  maxRooms?: number;
  ice?: IceOptions;
  development?: boolean;
}

const ok = { ok: true } as const;

export function createWatchServer(options: Options = {}) {
  const now = options.now ?? Date.now;
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({
    strictTransportSecurity: options.publicOrigin ? undefined : false,
    contentSecurityPolicy: { directives: {
      'upgrade-insecure-requests': null,
      'script-src': options.development ? ["'self'", "'unsafe-inline'"] : ["'self'"],
      'connect-src': options.allowLoopback
        ? ["'self'", 'ws://localhost:*', 'ws://127.0.0.1:*']
        : ["'self'", ...(options.publicOrigin ? [options.publicOrigin.replace(/^https:/, 'wss:')] : [])],
      'media-src': ["'self'", 'blob:'],
    } },
  }));
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'display-capture=(self), camera=(), microphone=()');
    next();
  });
  const http = createServer(app);
  http.headersTimeout = 15_000;
  http.requestTimeout = 20_000;

  function isOriginAllowed(req: IncomingMessage) {
    const { origin, host } = req.headers;
    if (options.publicOrigin && origin === options.publicOrigin) return true;
    return Boolean(options.allowLoopback && host &&
      /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host) && origin === 'http://' + host);
  }

  const limits = new Limits(now);
  function ip(req: IncomingMessage) {
    const forwarded = req.headers['x-forwarded-for'];
    if (options.trustProxy && typeof forwarded === 'string') {
      return forwarded.split(',').at(-1)?.trim() || req.socket.remoteAddress || 'unknown';
    }
    return req.socket.remoteAddress || 'unknown';
  }

  const io = new Server<ClientEvents, ServerEvents, Record<string, never>, Data>(http, {
    transports: ['websocket'],
    maxHttpBufferSize: 32 * 1024,
    pingInterval: 15_000,
    // Weak mobile links can stall for several seconds without having dropped.
    pingTimeout: 25_000,
    perMessageDeflate: false,
    allowRequest: (req, callback) => {
      try {
        if (!isOriginAllowed(req)) return callback('forbidden', false);
        limits.check('upgrade:' + ip(req), 60, 60_000);
        callback(null, true);
      } catch {
        callback('limited', false);
      }
    },
  });

  const rooms = new Rooms(now, (id, state) => io.to(id).emit('room:state', state), (id, reason) => {
    const socket = io.sockets.sockets.get(id);
    socket?.emit('room:ended', reason);
    socket?.disconnect(true);
  }, options.maxRooms ?? 100);

  function authenticate(token: unknown) {
    const parsed = tokenSchema.safeParse(token);
    if (!parsed.success) throw new RequestError('session_expired', 401);
    return rooms.authenticate(parsed.data);
  }

  app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if ((req.method !== 'GET' || req.headers.origin) && !isOriginAllowed(req)) {
      return next(new RequestError('forbidden', 403));
    }
    next();
  }, express.json({ limit: '1kb' }));
  app.post('/api/rooms', (req, res) => {
    limits.check('create:' + ip(req), 10, 10 * 60_000);
    rooms.sweep();
    res.status(201).json(rooms.create());
  });
  app.post('/api/rooms/:id/join', (req, res) => {
    const address = ip(req);
    limits.check('join:' + address, 24, 10 * 60_000);
    const id = roomIdSchema.safeParse(req.params.id);
    const body = joinSchema.safeParse(req.body);
    if (!id.success || !body.success) throw new RequestError('invalid_request', 400);
    const failures = 'room-join-failed:' + id.data + ':' + address;
    limits.check(failures, 6, 10 * 60_000, false);
    limits.check('room-join:' + id.data, 45, 10 * 60_000);
    rooms.sweep();
    try {
      res.status(201).json(rooms.join(id.data, body.data.code));
    } catch (error) {
      if (error instanceof RequestError && error.code === 'invalid_code') limits.check(failures, 6, 10 * 60_000);
      throw error;
    }
  });
  app.get('/api/ice', async (req, res) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    limits.check('ice-ip:' + ip(req), 120, 60_000);
    const { room, member } = authenticate(token);
    limits.check('ice-member:' + member.key, member.role === 'host' ? 60 : 20, 60_000);
    const settings = options.ice ?? defaultIce;
    const stunOnly = { iceServers: settings.stunUrls.map((urls) => ({ urls })), expiresAt: null };
    const hasOnlineGuest = () => [...room.guests.values()].some((guest) => guest.socketId);
    const socketId = member.socketId;
    if (!room.live || !room.host.socketId || !socketId || !hasOnlineGuest()) {
      res.json(stunOnly);
      return;
    }
    const generation = room.generation;
    const config = await requestIceConfig(settings, now(), room.expiresAt);
    authenticate(token);
    res.json(room.generation === generation && member.socketId === socketId && hasOnlineGuest() ? config : stunOnly);
  });
  app.use('/api', (_req, res) => { res.status(404).json({ error: 'invalid_request' }); });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof RequestError) {
      if (error.retryAfter) res.setHeader('Retry-After', error.retryAfter);
      res.status(error.status).json({ error: error.code });
    } else if (error instanceof SyntaxError || (typeof error === 'object' && error !== null && 'status' in error && error.status === 413)) {
      res.status(400).json({ error: 'invalid_request' });
    } else {
      console.error('Error interno al procesar la solicitud.');
      res.status(500).json({ error: 'internal' });
    }
  };
  app.use(errors);

  io.use((socket, next) => {
    try {
      socket.data.membership = authenticate(socket.handshake.auth.token);
      socket.data.resume = resumeSchema.safeParse(socket.handshake.auth.resume).data;
      next();
    } catch {
      next(new Error('session_expired'));
    }
  });

  function authorize<T = undefined>(
    socket: WatchSocket,
    ack: ((reply: Result<T>) => void) | undefined,
    role: 'host' | 'guest' | 'either',
    action: (membership: Membership, reply: (result: Result<T>) => void) => void,
    isSignal = false,
  ) {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      const membership = socket.data.membership;
      const { member } = membership;
      if (!rooms.isCurrent(membership, socket.id)) throw new RequestError('session_expired', 401);
      const max = isSignal ? (member.role === 'host' ? 500 : 180) : 30;
      limits.check((isSignal ? 'signal:' : 'control:') + member.key, max, 10_000);
      if (role !== 'either' && role !== member.role) throw new RequestError('forbidden', 403);
      action(membership, reply);
    } catch (error) {
      if (!(error instanceof RequestError)) console.error('Error interno de señalización.');
      reply({ ok: false, error: error instanceof RequestError ? error.code : 'internal' });
    }
  }

  io.on('connection', (socket) => {
    const membership = socket.data.membership;
    socket.on('disconnect', () => rooms.detach(membership, socket.id));
    socket.on('stream:set', (live, ack) => authorize(socket, ack, 'host', ({ room }, reply) => {
      if (typeof live !== 'boolean') throw new RequestError('invalid_request', 400);
      rooms.setLive(room, live);
      reply(ok);
    }));
    socket.on('stream:refresh', (guestId, ack) => authorize(socket, ack, 'host', ({ room }, reply) => {
      if (!guestIdSchema.safeParse(guestId).success) throw new RequestError('invalid_request', 400);
      if (!room.live) throw new RequestError('stale', 409);
      rooms.refresh(room, guestId);
      reply(ok);
    }));
    socket.on('guest:kick', (guestId, ack) => authorize(socket, ack, 'host', ({ room }, reply) => {
      if (!guestIdSchema.safeParse(guestId).success) throw new RequestError('invalid_request', 400);
      if (!rooms.removeGuest(room, guestId)) throw new RequestError('stale', 409);
      reply({ ok: true, data: rooms.invite(room) });
    }));
    socket.on('room:invite', (ack) => authorize(socket, ack, 'host', ({ room }, reply) => {
      limits.check('invite:' + room.id, 8, 10 * 60_000);
      reply({ ok: true, data: rooms.invite(room) });
    }));
    socket.on('room:close', (ack) => authorize(socket, ack, 'host', ({ room }, reply) => {
      reply(ok);
      rooms.close(room, 'closed');
    }));
    socket.on('room:leave', (ack) => authorize(socket, ack, 'guest', ({ room, member }, reply) => {
      reply(ok);
      rooms.removeGuest(room, member.id, false);
      socket.disconnect(true);
    }));
    socket.on('signal', (payload, ack) => authorize(socket, ack, 'either', ({ room, member }, reply) => {
      const parsed = signalSchema.safeParse(payload);
      if (!parsed.success) throw new RequestError('invalid_request', 400);
      const signal = parsed.data;
      if (member.role === 'guest' && member.id !== signal.guestId) throw new RequestError('forbidden', 403);
      if ((signal.kind === 'offer' && member.role !== 'host')
        || ((signal.kind === 'answer' || signal.kind === 'restart' || signal.kind === 'quality') && member.role !== 'guest')) {
        throw new RequestError('forbidden', 403);
      }
      const guest = room.guests.get(signal.guestId);
      if (!guest || signal.generation !== guest.generation || !room.live) throw new RequestError('stale', 409);
      const target = member.role === 'host' ? guest : room.host;
      if (!target?.socketId) throw new RequestError('offline', 409);
      if (member.role === 'host') limits.check('host-signal:' + guest.key, 180, 10_000);
      io.to(target.socketId).emit('signal', signal);
      reply(ok);
    }, true));
    rooms.attach(membership, socket.id, socket.data.resume);
  });

  function sweep() {
    rooms.sweep();
    limits.sweep();
  }
  const timer = setInterval(sweep, 5_000).unref();

  return {
    app, http, sweep,
    listen(port: number, host: string) {
      return new Promise<AddressInfo>((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, host, () => {
          http.off('error', reject);
          resolve(http.address() as AddressInfo);
        });
      });
    },
    async close() {
      clearInterval(timer);
      await io.close();
    },
  };
}
