import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { iceConfigSchema } from '../shared/contracts.ts';
import type { IceConfig } from '../shared/contracts.ts';

interface XirsysOptions { ident: string; secret: string; channel: string }
export interface IceOptions { stunUrls: string[]; turnUrls: string[]; turnSecret?: string; xirsys?: XirsysOptions }

const xirsysResponse = z.object({ s: z.literal('ok'), v: iceConfigSchema.pick({ iceServers: true }) });

export const defaultIce: IceOptions = {
  stunUrls: ['stun:stun.cloudflare.com:3478'], turnUrls: [],
};

export function createIceConfig(options: IceOptions, now: number, roomExpiresAt: number): IceConfig {
  const iceServers: IceConfig['iceServers'] = options.stunUrls.map((urls) => ({ urls }));
  if (!options.turnSecret || !options.turnUrls.length) return { iceServers, expiresAt: null };
  const seconds = Math.ceil(Math.min(now + 30 * 60_000, roomExpiresAt) / 1000);
  const username = seconds + ':' + randomBytes(12).toString('hex');
  const credential = createHmac('sha1', options.turnSecret).update(username).digest('base64');
  iceServers.push({ urls: options.turnUrls, username, credential });
  return { iceServers, expiresAt: seconds * 1000 };
}

export async function requestIceConfig(options: IceOptions, now: number, roomExpiresAt: number): Promise<IceConfig> {
  const base = createIceConfig(options, now, roomExpiresAt);
  const ttl = Math.min(1800, Math.floor((roomExpiresAt - now) / 1000));
  if (!options.xirsys || ttl < 1) return base;

  const { ident, secret, channel } = options.xirsys;
  const unavailable = (detail: string) => {
    console.warn('Xirsys no proporcionó credenciales TURN (' + detail + ').');
    return base;
  };
  try {
    const url = 'https://global.xirsys.net/_turn/' + encodeURIComponent(channel) + '?webrtc=1&expire=' + ttl;
    const response = await fetch(url, {
      method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { Authorization: 'Basic ' + Buffer.from(ident + ':' + secret).toString('base64') },
    });
    if (!response.ok) return unavailable('HTTP ' + response.status);
    const parsed = xirsysResponse.safeParse(await response.json());
    if (!parsed.success) return unavailable('respuesta inesperada de la API');
    const relay: IceConfig['iceServers'] = [];
    for (const { urls, username, credential } of parsed.data.v.iceServers) {
      const turnUrls = [urls].flat().filter((entry) => /^turns?:[^\s]+$/.test(entry));
      if (turnUrls.length && username && credential) relay.push({ urls: turnUrls, username, credential });
    }
    if (!relay.length) return unavailable('la API no devolvió un relay utilizable');
    return { iceServers: [...base.iceServers, ...relay], expiresAt: now + ttl * 1000 };
  } catch {
    return unavailable('error al consultar la API');
  }
}
