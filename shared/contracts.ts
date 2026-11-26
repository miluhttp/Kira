import { z } from 'zod';

export const roomIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16}$/);
export const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const codeSchema = z.string().trim().toUpperCase().regex(/^[A-Z2-9]{4}-?[A-Z2-9]{4}$/).transform((code) => code.replace('-', ''));
export const joinSchema = z.object({ code: codeSchema }).strict();
export const sessionSchema = z.object({ roomId: roomIdSchema, token: tokenSchema, role: z.enum(['host', 'guest']) });
export const invitationSchema = z.object({ code: z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), codeExpiresAt: z.number() });
export const hostSessionSchema = sessionSchema.extend(invitationSchema.shape);
export const iceConfigSchema = z.object({
  iceServers: z.array(z.object({
    urls: z.union([z.string(), z.array(z.string())]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })),
  expiresAt: z.number().nullable(),
});

const generation = z.number().int().positive();
export const signalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('offer'), generation, sdp: z.string().min(1).max(24_000) }).strict(),
  z.object({ kind: z.literal('answer'), generation, sdp: z.string().min(1).max(24_000) }).strict(),
  z.object({
    kind: z.literal('ice'), generation,
    candidate: z.object({
      candidate: z.string().max(2048),
      sdpMid: z.string().max(128).nullable().optional(),
      sdpMLineIndex: z.number().int().min(0).max(256).nullable().optional(),
      usernameFragment: z.string().max(256).nullable().optional(),
    }).strict(),
  }).strict(),
  z.object({ kind: z.literal('restart'), generation }).strict(),
]);

export type Session = z.infer<typeof sessionSchema>;
export type Invitation = z.infer<typeof invitationSchema>;
export type Signal = z.infer<typeof signalSchema>;
export type IceConfig = z.infer<typeof iceConfigSchema>;
export type EndReason = 'closed' | 'expired' | 'kicked' | 'replaced';
export type ErrorCode =
  | 'invalid_request' | 'invalid_code' | 'code_expired' | 'room_missing'
  | 'room_full' | 'capacity' | 'session_expired' | 'forbidden'
  | 'limited' | 'stale' | 'offline' | 'internal';
export type Result<T = undefined> = { ok: true } & (T extends undefined ? object : { data: T }) | { ok: false; error: ErrorCode };

export interface Snapshot {
  generation: number;
  expiresAt: number;
  codeExpiresAt: number;
  live: boolean;
  hostOnline: boolean;
  guestOnline: boolean;
  guestReserved: boolean;
}
export interface ClientEvents {
  'stream:set': (live: boolean, ack: (reply: Result) => void) => void;
  'stream:refresh': (ack: (reply: Result) => void) => void;
  'guest:kick': (ack: (reply: Result<Invitation>) => void) => void;
  'room:close': (ack: (reply: Result) => void) => void;
  'room:leave': (ack: (reply: Result) => void) => void;
  'room:invite': (ack: (reply: Result<Invitation>) => void) => void;
  signal: (signal: Signal, ack: (reply: Result) => void) => void;
}
export interface ServerEvents {
  'room:state': (snapshot: Snapshot) => void;
  'room:ended': (reason: EndReason) => void;
  signal: (signal: Signal) => void;
}
