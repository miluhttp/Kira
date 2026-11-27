import { z } from 'zod';
import { hostSessionSchema, iceConfigSchema, MAX_GUESTS, sessionSchema } from '../shared/contracts.ts';
import type { ErrorCode, IceConfig, Session } from '../shared/contracts.ts';

export const messages: Record<ErrorCode, string> = {
  invalid_request: 'Comprueba que el enlace y el código estén completos.',
  invalid_code: 'El código de acceso es incorrecto.',
  room_missing: 'La sala ya no está disponible.',
  room_full: `La sala está llena. El máximo es de ${MAX_GUESTS} invitados.`,
  capacity: 'El servicio está al límite de salas. Inténtalo en unos minutos.',
  session_expired: 'Tu sesión ha caducado. Vuelve a entrar con un código vigente.',
  forbidden: 'No tienes permiso para realizar esta acción.',
  limited: 'Demasiados intentos. Espera antes de volver a probar.',
  stale: 'La conexión de la sala cambió. Inténtalo de nuevo.',
  offline: 'Se perdió la conexión con la sala. Inténtalo al reconectar.',
  internal: 'El servicio no pudo completar la solicitud. Inténtalo de nuevo.',
};

export function errorMessage(error: unknown) {
  if (error instanceof Error && Object.prototype.hasOwnProperty.call(messages, error.message)) return messages[error.message as ErrorCode];
  return 'No pudimos conectarnos con el servicio. Comprueba tu conexión e inténtalo otra vez.';
}

async function request<T>(path: string, schema: z.ZodType<T>, init: RequestInit, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, { ...init, signal: controller.signal, cache: 'no-store' });
    const body: unknown = await response.json();
    if (!response.ok) throw new Error(z.object({ error: z.string() }).safeParse(body).data?.error ?? 'internal');
    return schema.parse(body);
  } finally {
    window.clearTimeout(timeout);
  }
}

const json = (body: object): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const createRoom = () => request('/api/rooms', hostSessionSchema, json({}));
export const joinRoom = (id: string, code: string) => request('/api/rooms/' + id + '/join', sessionSchema, json({ code }));

export function roomIce(token: string) {
  let cached: Promise<IceConfig> | undefined;
  let expiry: number | null = null;
  return (refresh = false) => {
    if (!cached || refresh || (expiry !== null && expiry - Date.now() <= 120_000)) {
      expiry = null;
      // Weak mobile links answer slowly; the peer does not wait for this request to negotiate.
      cached = request('/api/ice', iceConfigSchema, { headers: { Authorization: 'Bearer ' + token } }, 15_000).then((config) => {
        expiry = config.expiresAt;
        return config;
      }).catch((error) => {
        cached = undefined;
        throw error;
      });
    }
    return cached;
  };
}

const storageKey = (id: string) => 'watch-together:' + id;

export function restoreSession(id: string): Session | null {
  try {
    const entry = sessionSchema.safeParse(JSON.parse(sessionStorage.getItem(storageKey(id)) ?? 'null'));
    return entry.success && entry.data.roomId === id ? entry.data : null;
  } catch {
    return null;
  }
}

export function rememberSession(session: Session) {
  try {
    sessionStorage.setItem(storageKey(session.roomId), JSON.stringify(sessionSchema.parse(session)));
  } catch {
    // The room still works when the browser disables session storage.
  }
}

export function forgetSession(id: string) {
  try {
    sessionStorage.removeItem(storageKey(id));
    sessionStorage.removeItem(weakLinkKey(id));
  } catch { /* Storage can be blocked. */ }
}

const weakLinkKey = (id: string) => storageKey(id) + ':weak';

export function restoreWeakLink(id: string) {
  try { return sessionStorage.getItem(weakLinkKey(id)) === '1'; } catch { return false; }
}

export function rememberWeakLink(id: string, weak: boolean) {
  try {
    if (weak) sessionStorage.setItem(weakLinkKey(id), '1');
    else sessionStorage.removeItem(weakLinkKey(id));
  } catch { /* The mode still applies to this page when storage is blocked. */ }
}
