import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createIceConfig, defaultIce } from '../backend/ice.ts';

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
});
