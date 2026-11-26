import { createHmac, randomBytes } from 'node:crypto';
import type { IceConfig } from '../shared/contracts.ts';

export interface IceOptions { stunUrls: string[]; turnUrls: string[]; turnSecret?: string }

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
