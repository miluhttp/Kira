import { DEFAULT_STUN_URLS } from '../../shared/contracts.ts';
import type { IceConfig, Session, Signal } from '../../shared/contracts.ts';
import { RemoteCandidates } from './candidates.ts';
import { readMetrics } from './metrics.ts';
import type { Metrics } from './metrics.ts';
import { BandwidthMonitor, effectiveQuality, minimumAudioBitrate, videoEncoding, weakLinkBuffer } from './quality.ts';
import type { VideoQuality } from './quality.ts';

type PeerState = 'connecting' | 'connected' | 'recovering' | 'failed';
interface Options {
  role: Session['role'];
  guestId: string;
  generation: number;
  source: MediaStream | null;
  preferredQuality: VideoQuality;
  viewerCount: number;
  /** Guest: it asked for the weak connection mode. Host: that guest asked for it earlier. */
  weakLink: boolean;
  ice: (refresh?: boolean) => Promise<IceConfig>;
  send: (signal: Signal) => void;
  refresh: () => void;
  state: (status: PeerState) => void;
  receive: (stream: MediaStream) => void;
  metrics: (metrics: Metrics) => void;
  videoQuality: (quality: VideoQuality) => void;
  weakLinkChanged?: (weak: boolean) => void;
}

const fallbackIce: IceConfig = { iceServers: DEFAULT_STUN_URLS.map((urls) => ({ urls })), expiresAt: null };

/** Resolves with null instead of waiting longer than `ms` or failing. */
function within<T>(promise: Promise<T>, ms: number) {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

export class MediaPeer {
  private connection?: RTCPeerConnection;
  private candidates?: RemoteCandidates;
  private statsTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private serial: Promise<void> = Promise.resolve();
  private retries = 0;
  private closed = false;
  private lastOffer = 0;
  private answered = false;
  private source: MediaStream | null;
  private video?: RTCRtpSender;
  private audio?: RTCRtpSender;
  private received = new MediaStream();
  private pendingSignals = 0;
  private bandwidth = new BandwidthMonitor();
  private preferredQuality: VideoQuality;
  private viewerCount: number;
  private weakLink: boolean;
  private automaticQuality: VideoQuality = 'normal';
  private appliedQuality: VideoQuality = 'normal';

  constructor(private readonly options: Options) {
    this.source = options.source;
    this.preferredQuality = options.preferredQuality;
    this.viewerCount = options.viewerCount;
    this.weakLink = options.weakLink;
    options.state('connecting');
    this.schedule(() => this.initialize());
  }

  private targetQuality() {
    return effectiveQuality(this.preferredQuality, this.automaticQuality, this.weakLink);
  }

  /** After a few failed attempts the interface offers a manual retry while the automatic ones continue. */
  private troubled(): PeerState {
    return this.retries > 3 ? 'failed' : 'recovering';
  }

  private async initialize() {
    const options = this.options;
    // A weak link may not complete this request; the connection still starts with public STUN.
    const config = await options.ice().catch(() => fallbackIce);
    if (this.closed) return;
    const pc = new RTCPeerConnection({ iceServers: config.iceServers, bundlePolicy: 'max-bundle' });
    this.connection = pc;
    this.candidates = new RemoteCandidates(async (candidate) => {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // A single unusable candidate does not prevent testing the other routes.
      }
    });
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && !this.closed) options.send({ kind: 'ice', guestId: options.guestId, generation: options.generation, candidate: candidate.toJSON() as Extract<Signal, { kind: 'ice' }>['candidate'] });
    };
    pc.onconnectionstatechange = () => this.checkConnection();
    pc.ontrack = ({ track }) => {
      if (this.closed) return;
      this.received.addTrack(track);
      this.applyBuffer();
      options.receive(this.received);
    };
    this.monitor(pc);
    if (options.role === 'host') {
      this.appliedQuality = this.targetQuality();
      const settings = this.source?.getVideoTracks()[0]?.getSettings() ?? {};
      this.video = pc.addTransceiver('video', {
        direction: 'sendonly',
        sendEncodings: [videoEncoding(settings, this.appliedQuality, this.viewerCount)],
      }).sender;
      options.videoQuality(this.appliedQuality);
      this.audio = pc.addTransceiver('audio', {
        direction: 'sendonly', sendEncodings: this.appliedQuality === 'minimum' ? [{ maxBitrate: minimumAudioBitrate }] : undefined,
      }).sender;
      await this.applySource();
      this.scheduleCredentialRefresh(config);
      await this.offer();
    }
    this.armRetry(25_000);
  }

  private schedule(action: () => Promise<void>) {
    this.serial = this.serial.then(async () => {
      if (!this.closed) await action();
    }).catch(() => {
      if (!this.closed) {
        this.options.state(this.troubled());
        this.armRetry(1500);
      }
    });
  }

  private async applySource() {
    await this.video?.replaceTrack(this.source?.getVideoTracks()[0] ?? null);
    await this.audio?.replaceTrack(this.source?.getAudioTracks()[0] ?? null);
  }

  setSource(source: MediaStream) {
    this.source = source;
    this.schedule(async () => {
      try {
        await this.applySource();
        await this.applyVideoQuality();
      } catch {
        // A replacement can exceed the negotiated codec envelope on some browsers.
        this.options.refresh();
      }
    });
  }

  setPreferredQuality(value: VideoQuality) {
    this.preferredQuality = value;
    this.schedule(() => this.applyVideoQuality());
  }

  setViewerCount(count: number) {
    if (this.viewerCount === count) return;
    this.viewerCount = count;
    this.schedule(() => this.applyVideoQuality());
  }

  /** Guest: asks the host for the minimum profile on this link and holds a larger playout buffer. */
  setWeakLink(weak: boolean) {
    if (this.options.role !== 'guest' || this.weakLink === weak) return;
    this.weakLink = weak;
    this.applyBuffer();
    this.sendWeakLink();
  }

  private sendWeakLink() {
    if (this.closed) return;
    this.options.send({ kind: 'quality', guestId: this.options.guestId, generation: this.options.generation, weak: this.weakLink });
  }

  private applyBuffer() {
    if (this.options.role !== 'guest' || !this.connection) return;
    for (const receiver of this.connection.getReceivers()) {
      if (!('jitterBufferTarget' in receiver)) continue;
      try {
        receiver.jitterBufferTarget = this.weakLink ? weakLinkBuffer : null;
      } catch {
        // Browsers may reject a target outside their supported range.
      }
    }
  }

  private async applyVideoQuality() {
    const video = this.video;
    if (!video?.track) return;
    const parameters = video.getParameters();
    const encoding = parameters.encodings[0];
    if (!encoding) return;
    const quality = this.targetQuality();
    Object.assign(encoding, videoEncoding(video.track.getSettings(), quality, this.viewerCount));
    try {
      await video.setParameters(parameters);
      this.appliedQuality = quality;
      if (!this.closed) this.options.videoQuality(quality);
    } catch {
      // Keep transmitting if the browser cannot change encoding parameters in place.
    }
    const audio = this.audio;
    if (!audio?.track) return;
    const audioParameters = audio.getParameters();
    const audioEncoding = audioParameters.encodings[0];
    if (!audioEncoding) return;
    const audioLimit = quality === 'minimum' ? minimumAudioBitrate : undefined;
    if (audioEncoding.maxBitrate === audioLimit) return;
    audioEncoding.maxBitrate = audioLimit;
    await audio.setParameters(audioParameters).catch(() => {});
  }

  private async offer(restart = false) {
    const pc = this.connection;
    if (!pc || this.closed) return;
    if (pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' });
    if (restart) pc.restartIce();
    await pc.setLocalDescription(await pc.createOffer());
    if (!this.closed && pc.localDescription?.sdp) {
      this.lastOffer = Date.now();
      this.options.send({ kind: 'offer', guestId: this.options.guestId, generation: this.options.generation, sdp: pc.localDescription.sdp });
    }
  }

  accept(signal: Signal) {
    if (signal.guestId !== this.options.guestId || signal.generation !== this.options.generation || this.pendingSignals >= 160) return;
    this.pendingSignals++;
    this.schedule(async () => {
      this.pendingSignals--;
      const pc = this.connection;
      if (!pc) return;
      switch (signal.kind) {
        case 'ice':
          await this.candidates?.add(signal.candidate);
          break;
        case 'offer': {
          if (this.options.role !== 'guest') return;
          // Answer promptly even if fresh relay credentials do not arrive; a later restart picks them up.
          const config = await within(this.options.ice(this.answered), 4000);
          if (this.closed) return;
          if (config) pc.setConfiguration({ ...pc.getConfiguration(), iceServers: config.iceServers });
          await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
          await this.candidates?.description(signal.sdp);
          await pc.setLocalDescription(await pc.createAnswer());
          if (!this.closed && pc.localDescription?.sdp) {
            this.options.send({ kind: 'answer', guestId: this.options.guestId, generation: this.options.generation, sdp: pc.localDescription.sdp });
          }
          this.answered = true;
          if (this.weakLink) this.sendWeakLink();
          if (pc.connectionState === 'connected') this.checkConnection();
          break;
        }
        case 'answer':
          if (this.options.role !== 'host' || pc.signalingState !== 'have-local-offer') return;
          await pc.setRemoteDescription({ type: 'answer', sdp: signal.sdp });
          await this.candidates?.description(signal.sdp);
          await this.applyVideoQuality();
          if (pc.connectionState === 'connected') this.checkConnection();
          break;
        case 'restart':
          this.restart();
          break;
        case 'quality':
          if (this.options.role !== 'host') return;
          if (this.weakLink !== signal.weak) {
            this.weakLink = signal.weak;
            this.options.weakLinkChanged?.(signal.weak);
          }
          await this.applyVideoQuality();
          break;
      }
    });
  }

  private checkConnection() {
    switch (this.connection?.connectionState) {
      case 'connected':
        this.retries = 0;
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.options.state('connected');
        break;
      case 'disconnected':
      case 'failed':
        this.options.state(this.troubled());
        // A lossy link often recovers from 'disconnected' by itself; restarting ICE too early resets the checks.
        this.armRetry(this.connection.connectionState === 'failed' ? 250 : 8000);
        break;
      case 'connecting':
        this.options.state(this.retries ? this.troubled() : 'connecting');
    }
  }

  private armRetry(delay: number) {
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.connection?.connectionState !== 'connected') this.restart();
    }, delay);
  }

  /** Signaling is back after a blip: repeat the negotiation if its messages may have been lost. */
  resume() {
    if (!this.closed && this.connection?.connectionState !== 'connected') this.restart(true);
  }

  restart(manual = false) {
    if (this.closed) return;
    if (!manual && this.options.role === 'host' && Date.now() - this.lastOffer < 1500) {
      this.armRetry(4500);
      return;
    }
    if (manual) this.retries = 0;
    this.retries++;
    this.options.state(this.troubled());
    this.schedule(async () => {
      if (!this.connection) {
        await this.initialize();
        if (this.options.role === 'guest' && !this.closed) this.sendRestart();
      } else if (this.options.role === 'guest') {
        this.sendRestart();
      } else {
        const config = await within(this.options.ice(true), 4000);
        if (this.closed) return;
        if (config) {
          this.connection.setConfiguration({ ...this.connection.getConfiguration(), iceServers: config.iceServers });
          this.scheduleCredentialRefresh(config);
        }
        await this.offer(true);
      }
    });
    // Weak links keep retrying with a growing pause instead of giving up.
    this.armRetry(Math.min(30_000, 8000 * this.retries));
  }

  private sendRestart() {
    this.options.send({ kind: 'restart', guestId: this.options.guestId, generation: this.options.generation });
  }

  private scheduleCredentialRefresh(config: IceConfig) {
    clearTimeout(this.refreshTimer);
    if (config.expiresAt && config.expiresAt - Date.now() > 90_000) {
      this.refreshTimer = setTimeout(() => this.restart(true), config.expiresAt - Date.now() - 90_000);
    }
  }

  private monitor(pc: RTCPeerConnection) {
    let previous: Parameters<typeof readMetrics>[2];
    let reading = false;
    this.statsTimer = setInterval(async () => {
      if (this.closed || reading) return;
      reading = true;
      try {
        const report = await pc.getStats();
        if (this.closed) return;
        const { metrics, samples, availableOutgoingBitrate } = readMetrics([...report.values()], this.options.role === 'host', previous);
        previous = samples;
        this.options.metrics(metrics);
        if (this.video && pc.connectionState === 'connected') {
          this.automaticQuality = this.bandwidth.observe({ available: availableOutgoingBitrate, loss: metrics.loss });
          if (this.appliedQuality !== this.targetQuality()) this.schedule(() => this.applyVideoQuality());
        }
      } catch {
        // The browser may stop exposing statistics as the transport closes.
      } finally {
        reading = false;
      }
    }, 2000);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.refreshTimer);
    clearInterval(this.statsTimer);
    this.candidates?.clear();
    if (this.connection) {
      this.connection.ontrack = null;
      this.connection.onconnectionstatechange = null;
      this.connection.onicecandidate = null;
      this.connection.close();
    }
    this.received.getTracks().forEach((track) => track.stop());
  }
}

export type { PeerState };
