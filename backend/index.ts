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
  ice: { stunUrls, turnUrls, turnSecret },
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
async function shutdown() {
  if (vite) await vite.close();
  await service.close();
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });
