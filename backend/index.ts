import express from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createWatchServer } from './server.ts';
import { defaultIce } from './ice.ts';

if (existsSync('.env')) process.loadEnvFile('.env');
const development = process.argv.includes('--dev');
const values = (value: string | undefined) => value?.split(',').map((entry) => entry.trim()).filter(Boolean) ?? [];
const rawOrigin = process.env.PUBLIC_ORIGIN || process.env.RENDER_EXTERNAL_URL;
const parsedOrigin = rawOrigin ? new URL(rawOrigin) : undefined;
if (parsedOrigin && (parsedOrigin.protocol !== 'https:' || parsedOrigin.origin !== rawOrigin?.replace(/\/$/, ''))) {
  throw new Error('PUBLIC_ORIGIN debe ser un origen HTTPS sin ruta.');
}
const publicOrigin = parsedOrigin?.origin;
if (development && publicOrigin) throw new Error('El servidor de desarrollo solo escucha en localhost.');
const turnUrls = values(process.env.TURN_URLS);
const turnSecret = process.env.TURN_SHARED_SECRET;
const ident = process.env.XIRSYS_IDENT?.trim();
const secret = process.env.XIRSYS_SECRET?.trim();
const channel = process.env.XIRSYS_CHANNEL?.trim();
const xirsys = ident && secret && channel ? { ident, secret, channel } : undefined;
if ((ident || secret || channel) && (!xirsys || !/^[A-Za-z0-9_-]+$/.test(xirsys.channel) || xirsys.ident.includes(':') || turnUrls.length)) {
  throw new Error('Configura XIRSYS_IDENT, XIRSYS_SECRET y XIRSYS_CHANNEL para usar Xirsys como proveedor TURN.');
}
const keyId = process.env.CLOUDFLARE_TURN_KEY_ID?.trim();
const keyToken = process.env.CLOUDFLARE_TURN_API_TOKEN?.trim();
const cloudflare = keyId && keyToken ? { keyId, token: keyToken } : undefined;
if ((keyId || keyToken) && (!cloudflare || xirsys || turnUrls.length)) {
  throw new Error('Configura CLOUDFLARE_TURN_KEY_ID y CLOUDFLARE_TURN_API_TOKEN, y usa un solo proveedor TURN.');
}
const stunUrls = process.env.STUN_URLS === undefined ? defaultIce.stunUrls : values(process.env.STUN_URLS);
if (Boolean(turnUrls.length) !== Boolean(turnSecret)
  || (turnSecret && turnSecret.length < 32)
  || turnUrls.some((url) => !/^turns?:[^\s]+$/.test(url))
  || stunUrls.some((url) => !/^stuns?:[^\s]+$/.test(url))) {
  throw new Error('Verifica los esquemas STUN/TURN y el secreto TURN antes de iniciar.');
}
const port = Number(process.env.PORT ?? 3000);
const maxRooms = Number(process.env.MAX_ROOMS ?? 100);
if (!Number.isInteger(port) || port < 1 || port > 65_535 || !Number.isInteger(maxRooms) || maxRooms < 1 || maxRooms > 1_000) {
  throw new Error('PORT o MAX_ROOMS fuera de rango.');
}
const service = createWatchServer({
  development, publicOrigin, allowLoopback: !publicOrigin, maxRooms,
  trustProxy: Boolean(publicOrigin && (process.env.RENDER === 'true' || process.env.TRUST_PROXY === '1')),
  ice: { stunUrls, turnUrls, turnSecret, xirsys, cloudflare },
});

const vite = development ? await (await import('vite')).createServer({
  server: { middlewareMode: true, hmr: { server: service.http } },
  appType: 'spa',
  configLoader: 'runner',
}) : null;

if (vite) {
  service.app.use(vite.middlewares);
} else {
  const directory = resolve('dist/public');
  service.app.use(express.static(directory, { index: false }));
  service.app.get(['/', '/r/:id'], (_req, res) => { res.sendFile(resolve(directory, 'index.html')); });
}

const address = await service.listen(port, publicOrigin ? '0.0.0.0' : '127.0.0.1');
console.info('Watch Together disponible en ' + (publicOrigin ?? 'http://127.0.0.1:' + address.port));
console.info(cloudflare ? 'TURN configurado con Cloudflare.' : xirsys ?'TURN configurado con Xirsys.' : turnSecret ? 'TURN configurado con secreto compartido.' : 'TURN desactivado.');
async function shutdown() {
  if (vite) await vite.close();
  await service.close();
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
