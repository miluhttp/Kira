import type { IceConfig, Session, Signal } from '../../shared/contracts.ts';
import { RemoteCandidates } from './candidates.ts';
import { readMetrics } from './metrics.ts';
import type { Metrics } from './metrics.ts';
import { BandwidthMonitor, videoEncoding } from './quality.ts';

type PeerState = 'connecting' | 'connected' | 'recovering' | 'failed';
interface Options {
  role: Session['role'];
  guestId: string;
  generation: number;
  source: MediaStream | null;
  videoSaving: boolean;
  viewerCount: number;
  ice: (refresh?: boolean) => Promise<IceConfig>;
  send: (signal: Signal) => void;
  refresh: () => void;
  state: (status: PeerState) => void;
  receive: (stream: MediaStream) => void;
  metrics: (metrics: Metrics) => void;
  videoLight: (light: boolean) => void;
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
  private videoSaving: boolean;
  private viewerCount: number;
  private automaticLight = false;
  private appliedLight = false;

  constructor(private readonly options: Options) {
    this.source = options.source;
    this.videoSaving = options.videoSaving;
    this.viewerCount = options.viewerCount;
    options.state('connecting');
    this.schedule(() => this.initialize());
  }

  private async initialize() {
    const options = this.options;
    const config = await options.ice();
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
      options.receive(this.received);
    };
    this.monitor(pc);
    if (options.role === 'host') {
      this.appliedLight = this.videoSaving;
      const settings = this.source?.getVideoTracks()[0]?.getSettings() ?? {};
      this.video = pc.addTransceiver('video', {
        direction: 'sendonly',
        sendEncodings: [videoEncoding(settings, this.appliedLight, this.viewerCount)],
      }).sender;
      options.videoLight(this.appliedLight);
      this.audio = pc.addTransceiver('audio', { direction: 'sendonly' }).sender;
      await this.applySource();
      this.scheduleCredentialRefresh(config);
      await this.offer();
    }
    this.armRetry(15_000);
  }

  private schedule(action: () => Promise<void>) {
    this.serial = this.serial.then(async () => {
      if (!this.closed) await action();
    }).catch(() => {
      if (!this.closed) {
        this.options.state('recovering');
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

  setVideoSaving(value: boolean) {
    this.videoSaving = value;
    this.schedule(() => this.applyVideoQuality());
  }

  setViewerCount(count: number) {
    if (this.viewerCount === count) return;
    this.viewerCount = count;
    this.schedule(() => this.applyVideoQuality());
  }

  private async applyVideoQuality() {
    const video = this.video;
    if (!video?.track) return;
    const parameters = video.getParameters();
    const encoding = parameters.encodings[0];
    if (!encoding) return;
    const light = this.videoSaving || this.automaticLight;
    Object.assign(encoding, videoEncoding(video.track.getSettings(), light, this.viewerCount));
    try {
      await video.setParameters(parameters);
      this.appliedLight = light;
      if (!this.closed) this.options.videoLight(light);
    } catch {
      // Keep transmitting if the browser cannot change encoding parameters in place.
    }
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
          const config = await this.options.ice(this.answered);
          if (this.closed) return;
          pc.setConfiguration({ ...pc.getConfiguration(), iceServers: config.iceServers });
          await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
          await this.candidates?.description(signal.sdp);
          await pc.setLocalDescription(await pc.createAnswer());
          if (!this.closed && pc.localDescription?.sdp) {
            this.options.send({ kind: 'answer', guestId: this.options.guestId, generation: this.options.generation, sdp: pc.localDescription.sdp });
          }
          this.answered = true;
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
        this.options.state('recovering');
        this.armRetry(this.connection.connectionState === 'failed' ? 250 : 3000);
        break;
      case 'connecting':
        this.options.state(this.retries ? 'recovering' : 'connecting');
    }
  }

  private armRetry(delay: number) {
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.connection?.connectionState !== 'connected') this.restart();
    }, delay);
  }

  restart(manual = false) {
    if (this.closed) return;
    if (!manual && this.options.role === 'host' && Date.now() - this.lastOffer < 1500) {
      this.armRetry(4500);
      return;
    }
    if (manual) this.retries = 0;
    if (this.retries >= 3) {
      this.options.state('failed');
      return;
    }
    this.retries++;
    this.options.state('recovering');
    this.schedule(async () => {
      if (!this.connection) {
        await this.initialize();
        if (this.options.role === 'guest' && !this.closed) this.sendRestart();
      } else if (this.options.role === 'guest') {
        this.sendRestart();
      } else {
        const config = await this.options.ice(true);
        if (this.closed) return;
        this.connection.setConfiguration({ ...this.connection.getConfiguration(), iceServers: config.iceServers });
        this.scheduleCredentialRefresh(config);
        await this.offer(true);
      }
    });
    this.armRetry(Math.min(20_000, 8000 * this.retries));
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
          this.automaticLight = this.bandwidth.observe({ available: availableOutgoingBitrate, loss: metrics.loss });
          if (this.appliedLight !== (this.videoSaving || this.automaticLight)) this.schedule(() => this.applyVideoQuality());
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
