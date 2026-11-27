import { expect, firefox, test, webkit } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';

declare global { interface Window { watchTracks: MediaStreamTrack[][]; watchSocket?: WebSocket; watchPeers: RTCPeerConnection[] } }

async function useSyntheticCapture(page: Page) {
  await page.addInitScript(() => {
    const mediaWindow = window;
    mediaWindow.watchTracks = [];
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      configurable: true,
      value: async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const painter = canvas.getContext('2d')!;
        const background = mediaWindow.watchTracks.length ? '#7651ac' : '#2a875e';
        let tick = 0;
        const draw = () => {
          painter.fillStyle = background;
          painter.fillRect(0, 0, 640, 360);
          painter.fillStyle = '#fff';
          painter.fillRect(tick++ % 600, 130, 35, 35);
        };
        draw();
        const interval = setInterval(draw, 100);
        const stream = canvas.captureStream(20);
        const video = stream.getVideoTracks()[0]!;
        const audio = new AudioContext();
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        gain.gain.value = 0.03;
        const destination = audio.createMediaStreamDestination();
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        await audio.resume();
        stream.addTrack(destination.stream.getAudioTracks()[0]!);
        Object.defineProperty(video, 'getSettings', { value: () => ({ displaySurface: 'browser', cursor: 'never' }) });
        Object.defineProperty(video, 'applyConstraints', { value: async () => {} });
        const stop = video.stop.bind(video);
        Object.defineProperty(video, 'stop', { value: () => {
          clearInterval(interval);
          if (audio.state !== 'closed') void audio.close();
          stop();
        } });
        mediaWindow.watchTracks.push(stream.getTracks());
        return stream;
      },
    });
  });
}

async function createRoom(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Crear una sala' }).click();
  await expect(page.getByRole('heading', { name: 'Tu sala' })).toBeVisible();
  const code = await page.getByLabel('Código de acceso').inputValue();
  expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  return { code, invite: await page.getByLabel('Enlace de la sala').inputValue() };
}

async function guestJoin(browser: Browser, invite: string, code: string, pageSetup?: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await watchPeers(context);
  const guest = await context.newPage();
  await pageSetup?.(guest);
  await guest.goto(invite);
  await guest.getByLabel('Código de acceso').fill(code);
  await guest.getByRole('button', { name: 'Unirse a la sala' }).click();
  await expect(guest.getByRole('heading', { name: 'Sala de transmisión' })).toBeVisible();
  return { guest, context };
}

test.beforeEach(async ({ context }) => {
  await watchPeers(context);
});

async function watchPeers(context: BrowserContext) {
  await context.addInitScript(() => {
    window.watchPeers = [];
    const BrowserPeer = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends BrowserPeer {
      constructor(config?: RTCConfiguration) {
        super(config);
        window.watchPeers.push(this);
      }
    };
  });
}

async function inspect(target: Page) {
  return target.evaluate(async () => {
    const video = document.querySelector('video')!;
    return {
      width: video.videoWidth, ready: video.readyState,
      tracks: (video.srcObject as MediaStream | null)?.getTracks().map((track) => ({
        kind: track.kind, muted: track.muted, state: track.readyState, surface: track.getSettings().displaySurface,
      })),
      status: [...document.querySelectorAll('[role="alert"], .connection-pill')].map((entry) => entry.textContent),
      peers: await Promise.all(window.watchPeers.map(async (peer) => ({
        state: peer.connectionState, ice: peer.iceConnectionState, gather: peer.iceGatheringState, signaling: peer.signalingState,
        candidates: [...(await peer.getStats()).values()].filter((stat) => /candidate|rtp/.test(stat.type)).map((stat) => ({
          type: stat.type, candidateType: stat.candidateType, state: stat.state,
          bytesSent: stat.bytesSent, bytesReceived: stat.bytesReceived, kind: stat.kind,
        })),
      }))),
    };
  });
}

async function expectAv(page: Page, host: Page) {
  try {
    await expect.poll(() => page.locator('video').evaluate((video: HTMLVideoElement) => {
      const source = video.srcObject as MediaStream | null;
      return {
        video: video.videoWidth > 0 && video.readyState >= 2,
        audio: source?.getAudioTracks().some((track) => !track.muted && track.readyState === 'live') ?? false,
      };
    })).toEqual({ video: true, audio: true });
  } catch (error) {
    console.log(JSON.stringify({ host: await inspect(host), guest: await inspect(page) }));
    throw error;
  }
}

function frameColor(page: Page) {
  return page.locator('video').evaluate((video: HTMLVideoElement) => {
    if (video.readyState < 2) return 'loading';
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d')!;
    context.drawImage(video, 0, 0, 1, 1, 0, 0, 1, 1);
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
    return green! > blue! ? 'green' : blue! > red! ? 'purple' : 'other';
  });
}

test('sala privada, audio y video RTP, cambio de fuente, reconexión y limpieza', async ({ page, browser }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await useSyntheticCapture(page);
  const { code, invite } = await createRoom(page);
  await page.getByRole('button', { name: 'Copiar enlace' }).click();
  await expect(page.getByText('Enlace copiado', { exact: true })).toBeAttached();
  const { guest, context } = await guestJoin(browser, invite, code, async (guestPage) => {
    guestPage.on('pageerror', (error) => errors.push(error.message));
    await guestPage.addInitScript(() => {
      const BrowserWebSocket = window.WebSocket;
      window.WebSocket = class extends BrowserWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (this.url.includes('/socket.io/')) window.watchSocket = this;
        }
      };
    });
  });
  try {
    await expect(page.getByText('Invitado conectado', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Compartir pestaña' }).click();
    await expectAv(guest, page);
    await expect(guest.getByText('Directa', { exact: true })).toBeVisible();
    await expect(guest.locator('dl')).toContainText(/\d+ × \d+/);
    await expect(guest.locator('dl')).toContainText(/\d+ kb\/s/);
    await expect.poll(() => frameColor(guest)).toBe('green');
    const hostSender = () => page.evaluate(() => {
      const senders = window.watchPeers.at(-1)?.getSenders() ?? [];
      const video = senders.find((sender) => sender.track?.kind === 'video')?.getParameters().encodings[0];
      const audio = senders.find((sender) => sender.track?.kind === 'audio')?.getParameters().encodings[0];
      return { video: video?.maxBitrate, frameRate: video?.maxFramerate, audio: audio?.maxBitrate };
    });
    const weakLink = guest.getByRole('button', { name: 'Conexión débil' });
    await weakLink.click();
    await expect(weakLink).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(hostSender).toEqual({ video: 120_000, frameRate: 6, audio: 24_000 });
    await expect.poll(() => guest.evaluate(() => window.watchPeers.at(-1)?.getReceivers().map((receiver) => receiver.jitterBufferTarget)))
      .toEqual([1000, 1000]);
    await expect(page.getByText('Invitado conectado · Conexión débil', { exact: true })).toBeVisible();
    await expectAv(guest, page);
    await weakLink.click();
    await expect(weakLink).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(hostSender).toEqual({ video: 4_500_000, frameRate: 30, audio: undefined });
    await expect(page.getByText('Invitado conectado', { exact: true })).toBeVisible();
    const saving = page.getByRole('button', { name: 'Video ligero' });
    await saving.click();
    await expect(saving).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(() => {
      const sender = window.watchPeers.at(-1)?.getSenders().find((entry) => entry.track?.kind === 'video');
      return sender?.getParameters().encodings[0]?.maxBitrate;
    })).toBe(450_000);
    await expectAv(guest, page);
    const minimum = page.getByRole('button', { name: 'Video mínimo' });
    await minimum.click();
    await expect(minimum).toHaveAttribute('aria-pressed', 'true');
    await expect(saving).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(hostSender).toEqual({ video: 120_000, frameRate: 6, audio: 24_000 });
    await expectAv(guest, page);
    await guest.getByRole('button', { name: 'Activar audio' }).click();
    await expect(guest.getByRole('button', { name: 'Silenciar audio' })).toBeVisible();
    await guest.getByRole('slider', { name: 'Volumen' }).focus();
    await guest.keyboard.press('ArrowLeft');
    await expect(guest.getByRole('slider')).toHaveValue('79');
    expect(await guest.locator('video').evaluate((video: HTMLVideoElement) => video.volume)).toBeCloseTo(0.79);
    await guest.getByRole('button', { name: 'Pantalla completa', exact: true }).click();
    await expect(guest.getByRole('button', { name: 'Salir de pantalla completa' })).toBeVisible();
    await guest.getByRole('button', { name: 'Salir de pantalla completa' }).click();
    await page.getByRole('button', { name: 'Cambiar pestaña' }).click();
    await expect.poll(() => page.evaluate(() => (window).watchTracks[0]?.map((track) => track.readyState))).toEqual(['ended', 'ended']);
    await expectAv(guest, page);
    await expect.poll(() => frameColor(guest)).toBe('purple');

    const peerCounts = async () => [await page.evaluate(() => window.watchPeers.length), await guest.evaluate(() => window.watchPeers.length)];
    const beforeBlip = await peerCounts();
    await guest.evaluate(() => {
      if (!window.watchSocket) throw new Error('WebSocket de señalización ausente.');
      window.watchSocket.close(4000);
    });
    await expect(guest.getByText('Reconectando', { exact: true })).toBeVisible();
    await expectAv(guest, page);
    await expect(page.getByText('Invitado conectado', { exact: true })).toBeVisible();
    await expect(guest.locator('.connection-pill')).toHaveText('Conectado');
    // The media connection survives the signaling blip instead of being negotiated again.
    expect(await peerCounts()).toEqual(beforeBlip);
    expect(await guest.evaluate(() => window.watchPeers.at(-1)?.connectionState)).toBe('connected');

    await page.evaluate(() => {
      const video = window.watchTracks.at(-1)?.find((track) => track.kind === 'video');
      if (!video) throw new Error('Pista de video de prueba ausente.');
      video.stop();
      video.dispatchEvent(new Event('ended'));
    });
    await expect(page.getByText('Terminó la transmisión.')).toBeVisible();
    await expect(guest.getByText('El anfitrión finalizó la transmisión.')).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window).watchTracks.at(-1)?.map((track) => track.readyState))).toEqual(['ended', 'ended']);
    await expect.poll(() => guest.locator('video').evaluate((video: HTMLVideoElement) => video.srcObject)).toBeNull();

    await guest.getByRole('button', { name: 'Salir', exact: true }).click();
    await expect(guest.getByRole('heading', { name: 'Saliste de la sala' })).toBeVisible();
    await expect(page.getByText('El invitado aparecerá aquí cuando se una.')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test('cinco invitados ven la misma emisión y expulsar a uno conserva las otras conexiones', async ({ page, browser }) => {
  await useSyntheticCapture(page);
  const { code, invite } = await createRoom(page);
  const audience: Awaited<ReturnType<typeof guestJoin>>[] = [];
  try {
    audience.push(await guestJoin(browser, invite, code));
    const first = audience[0]!.guest;
    await page.getByRole('button', { name: 'Compartir pestaña' }).click();
    await expectAv(first, page);
    const firstConnections = await first.evaluate(() => window.watchPeers.length);

    for (let index = 1; index < 5; index++) audience.push(await guestJoin(browser, invite, code));
    await expect(page.getByText('5 / 5', { exact: true })).toBeVisible();
    await Promise.all(audience.map(({ guest }) => expectAv(guest, page)));
    await page.getByRole('combobox', { name: 'Invitado para calidad de conexión' }).selectOption({ label: 'Invitado 5' });
    await expect(page.getByText('Directa', { exact: true })).toBeVisible();
    expect(await first.evaluate(() => window.watchPeers.length)).toBe(firstConnections);

    await page.getByRole('button', { name: 'Expulsar invitado 2', exact: true }).click();
    await expect(audience[1]!.guest.getByText('El anfitrión te retiró de la sala.')).toBeVisible();
    await expect(page.getByText('4 / 5', { exact: true })).toBeVisible();
    await expectAv(first, page);
    expect(await first.evaluate(() => window.watchPeers.length)).toBe(firstConnections);
  } finally {
    await Promise.all(audience.map(({ context }) => context.close()));
  }
});

test('validación del código, interfaz móvil, expulsión y cierre definitivo', async ({ page, browser }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const { code, invite } = await createRoom(page);
  const contentFits = async (target: Page) => {
    expect(await target.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(target.viewportSize()!.width);
  };
  await contentFits(page);
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  await watchPeers(context);
  const guest = await context.newPage();
  try {
    await guest.goto(invite);
    await contentFits(guest);
    await guest.getByLabel('Código de acceso').fill(code === 'ZZZZ-ZZZZ' ? 'AAAA-AAAA' : 'ZZZZ-ZZZZ');
    await guest.getByRole('button', { name: 'Unirse a la sala' }).click();
    await expect(guest.getByRole('alert')).toHaveText('El código de acceso es incorrecto.');
    await guest.getByLabel('Código de acceso').fill(code);
    await guest.getByRole('button', { name: 'Unirse a la sala' }).click();
    await contentFits(guest);
    await expect(page.getByText('Invitado conectado', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Expulsar' }).click();
    await expect(guest.getByText('El anfitrión te retiró de la sala.')).toBeVisible();

    const original = code;
    await page.getByRole('button', { name: 'Generar otro código' }).click();
    await expect(page.getByLabel('Código de acceso')).not.toHaveValue(original);
    await page.getByRole('button', { name: 'Cerrar sala', exact: true }).click();
    await page.getByRole('button', { name: 'Sí, cerrar sala' }).click();
    await expect(page.getByRole('heading', { name: 'Sesión finalizada' })).toBeVisible();
    await guest.goto(invite);
    await guest.getByLabel('Código de acceso').fill(code);
    await guest.getByRole('button', { name: 'Unirse a la sala' }).click();
    await expect(guest.getByRole('alert')).toHaveText('La sala ya no está disponible.');
  } finally {
    await context.close();
  }
});

for (const engine of [firefox, webkit]) {
  test('audio y video de Chromium a ' + engine.name(), async ({ page }) => {
    test.skip(process.env.PW_CROSS_BROWSER !== '1', 'Instala Firefox y WebKit de Playwright y activa PW_CROSS_BROWSER.');
    const receivingBrowser = await engine.launch();
    try {
      await useSyntheticCapture(page);
      const { code, invite } = await createRoom(page);
      const { guest } = await guestJoin(receivingBrowser, invite, code, async (guestPage) => {
        await guestPage.addInitScript(() => {
          Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined });
        });
      });
      await page.getByRole('button', { name: 'Compartir pestaña' }).click();
      const play = guest.getByRole('button', { name: 'Reproducir', exact: true });
      await expect.poll(async () => await play.isVisible() || await guest.locator('video').evaluate((video: HTMLVideoElement) => video.videoWidth > 0)).toBe(true);
      if (await play.isVisible()) await play.click();
      await expectAv(guest, page);
      await guest.getByRole('button', { name: 'Activar audio' }).click();
      await expect.poll(() => guest.locator('video').evaluate((video: HTMLVideoElement) => !video.muted && !video.paused)).toBe(true);
    } finally {
      await receivingBrowser.close();
    }
  });
}

test('captura nativa de una pestaña de Chromium', async ({ page, browser }) => {
  test.skip(process.env.PW_NATIVE_CAPTURE !== '1', 'Activa PW_NATIVE_CAPTURE=1 en un Chromium con captura de pestañas.');
  const source = await page.context().newPage();
  await source.route('**/capture-source', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<title>Watch Together Test Source</title><body style="background:#148"><button>Sonido de prueba</button><script>document.querySelector("button").onclick = () => { const context = new AudioContext(); const tone = context.createOscillator(); const gain = context.createGain(); gain.gain.value = 0.04; tone.connect(gain).connect(context.destination); tone.start(); };</script>',
  }));
  await source.goto('/capture-source');
  await source.getByRole('button', { name: 'Sonido de prueba' }).click();
  const { code, invite } = await createRoom(page);
  const { guest, context } = await guestJoin(browser, invite, code);
  try {
    await page.bringToFront();
    await page.getByRole('button', { name: 'Compartir pestaña' }).click();
    await expectAv(guest, page);
    await page.getByRole('button', { name: 'Detener transmisión' }).click();
    await expect(guest.getByText('El anfitrión finalizó la transmisión.')).toBeVisible();
  } finally {
    await context.close();
    await source.close();
  }
});
