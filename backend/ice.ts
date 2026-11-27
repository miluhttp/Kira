import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { DEFAULT_STUN_URLS, iceConfigSchema } from '../shared/contracts.ts';
import type { IceConfig } from '../shared/contracts.ts';

interface XirsysOptions { ident: string; secret: string; channel: string }
interface CloudflareOptions { keyId: string; token: string }
export interface IceOptions { stunUrls: string[]; turnUrls: string[]; turnSecret?: string; xirsys?: XirsysOptions; cloudflare?: CloudflareOptions }

const xirsysResponse = z.object({ s: z.literal('ok'), v: iceConfigSchema.pick({ iceServers: true }) });
const cloudflareResponse = iceConfigSchema.pick({ iceServers: true });

function relayServers(servers: IceConfig['iceServers']) {
  const relay: IceConfig['iceServers'] = [];
  for (const { urls, username, credential } of servers) {
    // Browsers block port 53, so those URLs would only delay ICE gathering.
    const turnUrls = [urls].flat().filter((entry) => /^turns?:[^\s]+$/.test(entry) && !/:53(\?|$)/.test(entry));
    if (turnUrls.length && username && credential) relay.push({ urls: turnUrls, username, credential });
  }
  return relay;
}

export const defaultIce: IceOptions = {
  stunUrls: DEFAULT_STUN_URLS, turnUrls: [],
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
  const { xirsys, cloudflare } = options;
  if ((!xirsys && !cloudflare) || ttl < 1) return base;

  const unavailable = (detail: string) => {
    console.warn((cloudflare ? 'Cloudflare' : 'Xirsys') + ' no proporcionó credenciales TURN (' + detail + ').');
    return base;
  };
  try {
    let servers: IceConfig['iceServers'];
    if (cloudflare) {
      const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(cloudflare.keyId) + '/credentials/generate-ice-servers';
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
        headers: { Authorization: 'Bearer ' + cloudflare.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl }),
      });
      if (!response.ok) return unavailable('HTTP ' + response.status);
      const parsed = cloudflareResponse.safeParse(await response.json());
      if (!parsed.success) return unavailable('respuesta inesperada de la API');
      servers = parsed.data.iceServers;
    } else {
      const { ident, secret, channel } = xirsys!;
      const url = 'https://global.xirsys.net/_turn/' + encodeURIComponent(channel) + '?webrtc=1&expire=' + ttl;
      const response = await fetch(url, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(4500),
        headers: { Authorization: 'Basic ' + Buffer.from(ident + ':' + secret).toString('base64') },
      });
      if (!response.ok) return unavailable('HTTP ' + response.status);
      const parsed = xirsysResponse.safeParse(await response.json());
      if (!parsed.success) return unavailable('respuesta inesperada de la API');
      servers = parsed.data.v.iceServers;
    }
    const relay = relayServers(servers);
    if (!relay.length) return unavailable('la API no devolvió un relay utilizable');
    return { iceServers: [...base.iceServers, ...relay], expiresAt: now + ttl * 1000 };
  } catch {
    return unavailable('error al consultar la API');
  }
}
