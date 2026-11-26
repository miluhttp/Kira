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
  const [needsPlay, setNeedsPlay] = useState(false);
  const [full, setFull] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const current = video.current;
    if (!current) return;
    let active = true;
    current.srcObject = stream;
    setNeedsPlay(false);
    if (stream) void current.play().catch(() => { if (active) setNeedsPlay(true); });
    return () => {
      active = false;
      current.srcObject = null;
    };
  }, [stream]);

  useEffect(() => {
    if (video.current) video.current.volume = volume / 100;
  }, [volume]);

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
    void video.current?.play().then(() => setNeedsPlay(false)).catch(() => setNeedsPlay(true));
  }

  return (
    <div className={'player' + (expanded ? ' player-expanded' : '')} ref={stage}>
      <div className="video-frame">
        <video ref={video} muted={host || muted || volume === 0} playsInline autoPlay
          aria-label={host ? 'Vista previa de la pestaña' : 'Transmisión en directo'} />
        {!stream && <div className="player-empty">
          <span className="monitor-mark"><MonitorPlay size={33} strokeWidth={1.5} aria-hidden="true" /></span>
          <strong>{title}</strong>
          <span>{detail}</span>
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
            disabled={!stream} onClick={() => {
              if (volume === 0) setVolume(80);
              setMuted(!(muted || volume === 0));
              if (needsPlay) play();
            }}>
            {muted || volume === 0 ? <VolumeX /> : <Volume2 />}
          </button>
          <input className="volume" type="range" aria-label="Volumen" min="0" max="100" value={volume}
            disabled={!stream} onChange={(event) => {
              setVolume(Number(event.target.value));
              setMuted(false);
            }} />
          <button className="icon-button" type="button" aria-label={full || expanded ? 'Salir de pantalla completa' : 'Pantalla completa'}
            onClick={() => void fullscreen()}>{full || expanded ? <Minimize /> : <Expand />}</button>
        </div>}
      </div>
    </div>
  );
}
