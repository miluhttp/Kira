import { describe, expect, it, vi } from 'vitest';
import { captureTab, stopStream } from '../frontend/media/capture.ts';
import { RemoteCandidates } from '../frontend/media/candidates.ts';
import { readMetrics } from '../frontend/media/metrics.ts';
import { BandwidthMonitor, videoEncoding } from '../frontend/media/quality.ts';

describe('video para conexiones débiles', () => {
  it('reduce el video tras tres muestras malas y espera ocho muestras buenas para recuperarlo', () => {
    const monitor = new BandwidthMonitor();
    const weak = { available: 550_000, loss: 9 };
    const strong = { available: 1_400_000, loss: 1 };
    expect(monitor.observe(weak)).toBe(false);
    expect(monitor.observe(weak)).toBe(false);
    expect(monitor.observe(strong)).toBe(false);
    for (let sample = 0; sample < 3; sample++) monitor.observe(weak);
    expect(monitor.observe({ available: null, loss: null })).toBe(true);
    for (let sample = 0; sample < 7; sample++) expect(monitor.observe(strong)).toBe(true);
    expect(monitor.observe(strong)).toBe(false);
  });

  it('limita el modo ligero a 360p y ajusta la escala a la fuente', () => {
    expect(videoEncoding({ width: 1920, height: 1080 }, true)).toEqual({ maxBitrate: 450_000, maxFramerate: 15, scaleResolutionDownBy: 3 });
    expect(videoEncoding({ width: 480, height: 270 }, true).scaleResolutionDownBy).toBe(1);
    expect(videoEncoding({ width: 1080, height: 1920 }, true).scaleResolutionDownBy).toBeCloseTo(1920 / 360);
    expect(videoEncoding({}, false)).toEqual({ maxBitrate: 4_500_000, maxFramerate: 30, scaleResolutionDownBy: 1 });
  });

  it('reparte el límite normal de video entre los invitados conectados', () => {
    expect(videoEncoding({}, false, 2).maxBitrate).toBe(2_250_000);
    expect(videoEncoding({}, false, 5).maxBitrate).toBe(900_000);
    expect(videoEncoding({}, true, 5).maxBitrate).toBe(450_000);
  });
});

function fakeCapture(surface: string) {
  const video = {
    getSettings: () => ({ displaySurface: surface }), applyConstraints: vi.fn(async () => {}),
    stop: vi.fn(), contentHint: '',
  };
  const audio = { stop: vi.fn() };
  const stream = {
    getVideoTracks: () => [video], getAudioTracks: () => [audio], getTracks: () => [video, audio],
  } as unknown as MediaStream;
  const devices = { getDisplayMedia: vi.fn(async () => stream) };
  return { devices, video, audio, stream };
}

describe('captura y señalización multimedia', () => {
  it('solicita una pestaña con audio y libera todas las pistas al finalizar', async () => {
    const { devices, video, audio, stream } = fakeCapture('browser');
    expect(await captureTab(devices)).toBe(stream);
    expect(devices.getDisplayMedia).toHaveBeenCalledWith(expect.objectContaining({
      audio: true, systemAudio: 'exclude', monitorTypeSurfaces: 'exclude', surfaceSwitching: 'exclude',
      video: expect.objectContaining({ displaySurface: 'browser', cursor: 'never' }),
    }));
    expect(video.applyConstraints).toHaveBeenCalledWith({ width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } });
    stopStream(stream);
    expect(video.stop).toHaveBeenCalledOnce();
    expect(audio.stop).toHaveBeenCalledOnce();
  });

  it.each(['window', 'monitor', ''])('rechaza la superficie %s y libera el audio y el video', async (surface) => {
    const { devices, video, audio } = fakeCapture(surface);
    await expect(captureTab(devices)).rejects.toThrow('Selecciona una pestaña');
    expect(video.stop).toHaveBeenCalledOnce();
    expect(audio.stop).toHaveBeenCalledOnce();
  });

  it('retiene candidatos hasta tener SDP y conserva los de una reiniciación adelantada', async () => {
    const add = vi.fn(async (_candidate: RTCIceCandidateInit) => {});
    const queue = new RemoteCandidates(add);
    const first = { candidate: 'candidate:1', usernameFragment: 'old' };
    const second = { candidate: 'candidate:2', usernameFragment: 'new' };
    await queue.add(first);
    expect(add).not.toHaveBeenCalled();
    await queue.description('v=0\r\na=ice-ufrag:old\r\n');
    expect(add).toHaveBeenCalledExactlyOnceWith(first);
    await queue.add(second);
    expect(add).toHaveBeenCalledTimes(1);
    await queue.description('v=0\r\na=ice-ufrag:new\r\n');
    expect(add).toHaveBeenLastCalledWith(second);
    await queue.add(first);
    expect(add).toHaveBeenCalledTimes(2);
    queue.clear();
    await queue.add(second);
    expect(add).toHaveBeenCalledTimes(2);
  });

  it('calcula bitrate, pérdida del intervalo, RTT y ruta TURN a partir de estadísticas RTP', () => {
    const report = (bytesReceived: number, packetsReceived: number, packetsLost: number, timestamp: number) => [
      { type: 'inbound-rtp', id: 'video', kind: 'video', bytesReceived, packetsReceived, packetsLost, timestamp, frameWidth: 1920, frameHeight: 1080 },
      { type: 'inbound-rtp', id: 'audio', kind: 'audio', bytesReceived: 0, timestamp },
      { type: 'transport', id: 'transport', selectedCandidatePairId: 'pair' },
      { type: 'candidate-pair', id: 'pair', localCandidateId: 'local', remoteCandidateId: 'remote', currentRoundTripTime: 0.045 },
      { type: 'local-candidate', id: 'local', candidateType: 'host' },
      { type: 'remote-candidate', id: 'remote', candidateType: 'relay' },
    ];
    const baseline = readMetrics(report(10_000, 100, 7, 1000), false);
    const { metrics } = readMetrics(report(110_000, 198, 9, 2000), false, baseline.samples);
    expect(metrics).toEqual({ bitrate: 800, loss: 2, rtt: 45, resolution: '1920 × 1080', route: 'turn' });
  });
});
