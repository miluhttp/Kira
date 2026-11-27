export class BandwidthMonitor {
  private light = false;
  private consecutive = 0;

  observe({ available, loss }: { available: number | null; loss: number | null }) {
    const weak = (available !== null && available < 650_000) || (loss !== null && loss >= 8);
    const healthy = (available !== null ? available >= 1_200_000 : loss !== null)
      && (loss === null || loss <= 3);
    this.consecutive = (this.light ? healthy : weak) ? this.consecutive + 1 : 0;
    if (this.consecutive >= (this.light ? 8 : 3)) {
      this.light = !this.light;
      this.consecutive = 0;
    }
    return this.light;
  }
}

export function videoEncoding(settings: MediaTrackSettings, light: boolean, viewerCount = 1): RTCRtpEncodingParameters {
  if (!light) return { maxBitrate: Math.floor(4_500_000 / Math.max(1, viewerCount)), maxFramerate: 30, scaleResolutionDownBy: 1 };
  const { width, height } = settings;
  const scale = width && height ? Math.max(1, width / 640, height / 360) : 2;
  return { maxBitrate: 450_000, maxFramerate: 15, scaleResolutionDownBy: scale };
}
