import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIceConfig, defaultIce, requestIceConfig } from '../backend/ice.ts';

const managedIce = { ...defaultIce, xirsys: { ident: 'test-account', secret: 'private-api-key', channel: 'Kira' } };
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('credenciales ICE', () => {
  it('usa STUN por defecto y omite credenciales de relay', () => {
    expect(createIceConfig(defaultIce, 1000, 100_000)).toEqual({
      iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }], expiresAt: null,
    });
  });

  it('firma credenciales únicas compatibles con coturn y limita su vigencia a la sala', () => {
    const secret = 'test-secret-with-32-characters-at-least';
    const settings = { stunUrls: [], turnUrls: ['turn:relay.example:3478'], turnSecret: secret };
    const first = createIceConfig(settings, 1000, 61_000);
    const other = createIceConfig(settings, 1000, 61_000);
    const entry = first.iceServers[0]!;
    expect(first.expiresAt).toBe(61_000);
    expect(entry.username).toMatch(/^61:[a-f\d]{24}$/);
    expect(entry.credential).toBe(createHmac('sha1', secret).update(entry.username!).digest('base64'));
    expect(other.iceServers[0]?.username).not.toBe(entry.username);
    expect(JSON.stringify(first)).not.toContain(secret);
    expect(createIceConfig(settings, 1000, 9_000_000).expiresAt).toBe(1_801_000);
  });

  it('solicita credenciales temporales a Xirsys con el secreto solo en la solicitud del servidor', async () => {
    const relay = { urls: ['turns:relay.example:443?transport=tcp'], username: 'temporary', credential: 'temporary-password' };
    const fetcher = vi.fn(async () => Response.json({ s: 'ok', v: { iceServers: [relay] } }));
    vi.stubGlobal('fetch', fetcher);
    const config = await requestIceConfig(managedIce, 1000, 61_000);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://global.xirsys.net/_turn/Kira?webrtc=1&expire=60', expect.objectContaining({
      method: 'PUT', redirect: 'error', headers: { Authorization: 'Basic ' + Buffer.from('test-account:private-api-key').toString('base64') },
    }));
    expect(config).toEqual({ iceServers: [...createIceConfig(defaultIce, 1000, 61_000).iceServers, relay], expiresAt: 61_000 });
    expect(JSON.stringify(config)).not.toContain('private-api-key');
  });

  it('solicita credenciales a Cloudflare y descarta el puerto 53 que bloquean los navegadores', async () => {
    const cloudflareIce = { ...defaultIce, cloudflare: { keyId: 'key-id', token: 'private-token' } };
    const fetcher = vi.fn(async () => Response.json({ iceServers: [
      { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
      { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'user', credential: 'pass' },
    ] }, { status: 201 }));
    vi.stubGlobal('fetch', fetcher);
    const config = await requestIceConfig(cloudflareIce, 1000, 61_000);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://rtc.live.cloudflare.com/v1/turn/keys/key-id/credentials/generate-ice-servers', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ ttl: 60 }),
      headers: { Authorization: 'Bearer private-token', 'Content-Type': 'application/json' },
    }));
    expect(config).toEqual({ iceServers: [
      ...createIceConfig(defaultIce, 1000, 61_000).iceServers,
      { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'user', credential: 'pass' },
    ], expiresAt: 61_000 });
    expect(JSON.stringify(config)).not.toContain('private-token');
  });

  it('conserva STUN cuando Xirsys falla o no devuelve credenciales de relay utilizables', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ s: 'ok', v: { iceServers: [{ urls: ['turn:relay.example'] }] } }));
    vi.stubGlobal('fetch', fetcher);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const expected = createIceConfig(defaultIce, 1000, 61_000);
    await expect(requestIceConfig(managedIce, 1000, 61_000)).resolves.toEqual(expected);
    await expect(requestIceConfig(managedIce, 1000, 61_000)).resolves.toEqual(expected);
  });
});
