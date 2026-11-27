import { useEffect, useRef, useState } from 'react';
import { Expand, Minimize, MonitorPlay, Play, Volume2, VolumeX } from 'lucide-react';

interface Props {
  stream: MediaStream | null;
  host: boolean;
  live: boolean;
  title: string;
  detail: string;
}

export function Player({ stream, host, live, title, detail }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [muted, setMuted] = useState(true);
  const [volume, setVolume] = useState(80);
  const [volumeSupported, setVolumeSupported] = useState(true);
  const [needsPlay, setNeedsPlay] = useState(false);
  const [hasFrame, setHasFrame] = useState(false);
  const [full, setFull] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const current = video.current;
    if (!current) return;
    let active = true;
    current.srcObject = stream;
    setNeedsPlay(false);
    setHasFrame(false);
    if (stream) void current.play().catch(() => { if (active) setNeedsPlay(true); });
    return () => {
      active = false;
      current.srcObject = null;
    };
  }, [stream]);

  useEffect(() => {
    const current = video.current;
    if (!current || host) return;
    try {
      current.volume = 0.8;
      setVolumeSupported(Math.abs(current.volume - 0.8) < 0.01);
    } catch {
      setVolumeSupported(false);
    }
  }, [host]);

  useEffect(() => {
    const update = () => setFull(document.fullscreenElement === stage.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const exit = (event: KeyboardEvent) => { if (event.key === 'Escape') setExpanded(false); };
    window.addEventListener('keydown', exit);
    return () => window.removeEventListener('keydown', exit);
  }, [expanded]);

  async function fullscreen() {
    if (expanded) return setExpanded(false);
    if (full) return document.exitFullscreen().catch(() => {});
    if (stage.current?.requestFullscreen) {
      try {
        await stage.current.requestFullscreen();
        return;
      } catch { /* Use the viewport when native fullscreen is blocked. */ }
    }
    setExpanded(true);
  }

  function play() {
    const current = video.current;
    if (!current) return;
    const source = current.srcObject;
    void current.play().then(() => {
      if (current.srcObject === source) setNeedsPlay(false);
    }).catch(() => {
      if (current.srcObject === source) setNeedsPlay(true);
    });
  }

  function updateAudio(nextVolume: number, nextMuted: boolean) {
    const current = video.current;
    if (!current) return;
    if (volumeSupported) current.volume = nextVolume / 100;
    current.muted = nextMuted || nextVolume === 0;
    setVolume(nextVolume);
    setMuted(nextMuted);
    // Safari associates an audible playback request with the synchronous user gesture.
    if (!current.muted) play();
  }

  return (
    <div className={'player' + (expanded ? ' player-expanded' : '')} ref={stage}>
      <div className="video-frame">
        <video ref={video} muted={host || muted || volume === 0} playsInline autoPlay
          onPlaying={() => setNeedsPlay(false)} onPause={() => { if (video.current?.srcObject) setNeedsPlay(true); }}
          onLoadedData={() => setHasFrame(true)}
          aria-label={host ? 'Vista previa de la pestaña' : 'Transmisión en directo'} />
        {!stream && <div className="player-empty">
          <span className="monitor-mark"><MonitorPlay size={33} strokeWidth={1.5} aria-hidden="true" /></span>
          <strong>{title}</strong>
          <span>{detail}</span>
        </div>}
        {stream && !host && !needsPlay && !hasFrame && <div className="player-empty">
          <span className="monitor-mark"><MonitorPlay size={33} strokeWidth={1.5} aria-hidden="true" /></span>
          <strong>Recibiendo imagen…</strong>
          <span>Con una señal débil, la primera imagen puede tardar unos segundos.</span>
        </div>}
        {stream && needsPlay && <div className="player-empty playback">
          <button className="button primary" onClick={play}><Play size={17} /> Reproducir</button>
        </div>}
      </div>
      <div className="player-controls">
        <span className={'video-status' + (live ? ' active' : '')}>
          <span className="status-dot" />{live ? 'En directo' : 'Sin emisión'}
        </span>
        {host ? <span className="local-label"><VolumeX size={16} /> Vista previa silenciada</span> : <div className="guest-controls">
          <button className="icon-button" type="button" aria-label={muted || volume === 0 ? 'Activar audio' : 'Silenciar audio'}
            disabled={!stream} onClick={() => updateAudio(volume || 80, !(muted || volume === 0))}>
            {muted || volume === 0 ? <VolumeX /> : <Volume2 />}
          </button>
          {volumeSupported ? <input className="volume" type="range" aria-label="Volumen" min="0" max="100" value={volume}
            disabled={!stream} onChange={(event) => updateAudio(Number(event.target.value), false)} />
            : <span className="local-label">Volumen del dispositivo</span>}
          <button className="icon-button" type="button" aria-label={full || expanded ? 'Salir de pantalla completa' : 'Pantalla completa'}
            onClick={() => void fullscreen()}>{full || expanded ? <Minimize /> : <Expand />}</button>
        </div>}
      </div>
    </div>
  );
}
