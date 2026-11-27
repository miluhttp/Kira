export type VideoQuality = 'normal' | 'light' | 'minimum';

const reduction = { normal: 0, light: 1, minimum: 2 } as const;
export const minimumAudioBitrate = 24_000;

export function lighterQuality(a: VideoQuality, b: VideoQuality): VideoQuality {
  return reduction[a] >= reduction[b] ? a : b;
}

/** Combines the host choice, the measured link and a guest request for its own weak connection. */
export function effectiveQuality(preferred: VideoQuality, automatic: VideoQuality, guestWeak: boolean): VideoQuality {
  return lighterQuality(lighterQuality(preferred, automatic), guestWeak ? 'minimum' : 'normal');
}

/** Playout margin, in milliseconds, that a guest on a weak link asks its receivers to hold. */
export const weakLinkBuffer = 1000;

export class BandwidthMonitor {
  private quality: VideoQuality = 'normal';
  private target: VideoQuality = 'normal';
  private consecutive = 0;

  observe({ available, loss }: { available: number | null; loss: number | null }) {
    const severe = (available !== null && available < 250_000) || (loss !== null && loss >= 15);
    const weak = (available !== null && available < 650_000) || (loss !== null && loss >= 8);
    const canRecover = (bitrate: number, lossLimit: number) => (available !== null ? available >= bitrate : loss !== null)
      && (loss === null || loss <= lossLimit);
    const measured = severe ? 'minimum' : weak ? 'light' : 'normal';
    let next = lighterQuality(this.quality, measured);
    if (!severe && this.quality === 'minimum' && canRecover(350_000, 6)) next = 'light';
    if (!weak && this.quality === 'light' && canRecover(1_200_000, 3)) next = 'normal';
    this.consecutive = next === this.quality ? 0 : next === this.target ? this.consecutive + 1 : 1;
    this.target = next;
    if (this.consecutive >= (reduction[next] > reduction[this.quality] ? 3 : 8)) {
      this.quality = next;
      this.consecutive = 0;
    }
    return this.quality;
  }
}

export function videoEncoding(settings: MediaTrackSettings, quality: VideoQuality, viewerCount = 1): RTCRtpEncodingParameters {
  if (quality === 'normal') return { maxBitrate: Math.floor(4_500_000 / Math.max(1, viewerCount)), maxFramerate: 30, scaleResolutionDownBy: 1 };
  const { width, height } = settings;
  const minimum = quality === 'minimum';
  const scale = width && height ? Math.max(1, width / (minimum ? 320 : 640), height / (minimum ? 180 : 360)) : minimum ? 6 : 2;
  return { maxBitrate: minimum ? 120_000 : 450_000, maxFramerate: minimum ? 6 : 15, scaleResolutionDownBy: scale };
}
