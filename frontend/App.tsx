import { useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowDownRight, ArrowRight, ArrowUpRight, AudioLines, Check, Copy, DoorOpen, KeyRound, Link2, LockKeyhole, MonitorUp, Play, Plus, Radio, RefreshCw, ShieldCheck, SignalLow, Square, UsersRound, Wifi, X } from 'lucide-react';
import { codeSchema, MAX_GUESTS, roomIdSchema } from '../shared/contracts.ts';
import type { Invitation, Session } from '../shared/contracts.ts';
import { createRoom, errorMessage, joinRoom, rememberSession, restoreSession } from './room-api.ts';
import { Player } from './Player.tsx';
import { useRoom } from './use-room.ts';
import { supportsTabCapture, tabCaptureHint } from './media/capture.ts';

function supportsPlayback() {
  return typeof RTCPeerConnection === 'function' && typeof MediaStream === 'function'
    && 'srcObject' in HTMLMediaElement.prototype;
}

const playbackHint = 'Para ver la transmisión, abre este enlace en un navegador actualizado con WebRTC.';

function roomFromPath(path: string) {
  return roomIdSchema.safeParse(/^\/r\/([^/]+)\/?$/.exec(path)?.[1]).data ?? null;
}

function idFromLink(value: string) {
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin ? roomFromPath(url.pathname) : null;
  } catch {
    return null;
  }
}

function Brand() {
  return <div className="brand"><span className="brand-symbol"><Play size={17} fill="currentColor" strokeWidth={1.5} aria-hidden="true" /></span><span>Watch Together</span></div>;
}

function Header({ children }: { children?: React.ReactNode }) {
  return <header className="site-header"><div className="header-inner"><Brand />{children}</div></header>;
}

function Home({ roomId, enter }: { roomId: string | null; enter: (session: Session, invite: Invitation | null) => void }) {
  const [link, setLink] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [creatingError, setCreatingError] = useState('');
  const [pending, setPending] = useState<'create' | 'join' | null>(null);
  const playback = supportsPlayback();
  const capture = supportsTabCapture();

  async function create() {
    setCreatingError('');
    setPending('create');
    try {
      const result = await createRoom();
      enter(result, { code: result.code });
    } catch (failure) {
      setCreatingError(errorMessage(failure));
      setPending(null);
    }
  }

  async function join(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = roomId ?? idFromLink(link.trim());
    const parsed = codeSchema.safeParse(code);
    if (!id || !parsed.success) {
      setError(!id ? 'Introduce un enlace de sala de este sitio.' : 'Introduce el código de ocho caracteres.');
      return;
    }
    setError('');
    setPending('join');
    try {
      enter(await joinRoom(id, parsed.data), null);
    } catch (failure) {
      setError(errorMessage(failure));
      setPending(null);
    }
  }

  return <>
    <Header><span className="header-privacy"><LockKeyhole size={14} /> Salas privadas</span></Header>
    <main className={'home' + (roomId ? ' invitation-home' : '')}>
      <section className="hero" aria-labelledby="hero-heading">
        <div className="hero-orbit" aria-hidden="true">
          <div className="hero-ring ring-a" /><div className="hero-ring ring-b" /><div className="hero-ring ring-c" />
          <div className="hero-icon"><MonitorUp size={39} strokeWidth={1.55} /></div>
          <span className="orbit-light" />
        </div>
        <h1 id="hero-heading">{roomId ? <>Te invitaron<br />a una sala<span>.</span></> : <>Mira en<br />compañía<span>.</span></>}</h1>
        <p>{roomId ? 'Escribe el código que te envió el anfitrión para ver su transmisión.' : `Comparte una pestaña con audio y video en tiempo real, en una sala privada para hasta ${MAX_GUESTS} invitados.`}</p>
        {!roomId && <div className="create-area">
          <button className="button primary hero-button" onClick={() => void create()} disabled={pending !== null || !playback || !capture}>
            <Plus size={19} /> {pending === 'create' ? 'Creando sala…' : 'Crear una sala'}<ArrowUpRight className="end-icon" size={19} />
          </button>
          {(!playback || !capture || creatingError) && <p className="form-error" role="status">{!playback ? playbackHint : !capture ? tabCaptureHint : creatingError}</p>}
        </div>}
      </section>
      <section className="join-panel" aria-labelledby="join-heading">
        <div className="panel-top"><span className="small-mark"><KeyRound size={21} strokeWidth={1.7} /></span><ArrowDownRight size={19} aria-hidden="true" /></div>
        <h2 id="join-heading">Unirse a una sala</h2>
        <p>{roomId ? 'El enlace de invitación ya está listo.' : 'Usa el enlace y el código del anfitrión.'}</p>
        <form onSubmit={(event) => void join(event)}>
          {!roomId && <label>Enlace de la sala
            <span className="field"><Link2 size={17} aria-hidden="true" />
              <input type="text" inputMode="url" value={link} onChange={(event) => setLink(event.target.value)}
                placeholder="Pega el enlace de invitación" maxLength={300} autoComplete="off" required />
            </span>
          </label>}
          <label>Código de acceso
            <span className="field code-field"><KeyRound size={16} aria-hidden="true" />
              <input type="text" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())}
                placeholder="ABCD-EFGH" maxLength={9} autoComplete="off" spellCheck={false} required />
            </span>
          </label>
          {(!playback || error) && <p className="form-error" role="alert">{!playback ? playbackHint : error}</p>}
          <button className="button join-button" type="submit" disabled={pending !== null || !playback}>
            {pending === 'join' ? 'Uniéndote…' : 'Unirse a la sala'} <ArrowRight size={18} />
          </button>
        </form>
        {roomId && <a className="text-link" href="/">Volver al inicio</a>}
      </section>
    </main>
    <footer className="home-footer"><ShieldCheck size={15} /> La transmisión no se graba ni se almacena.</footer>
  </>;
}

function ShareControls({ session, invitation, disabled, renew }: {
  session: Session; invitation: Invitation | null; disabled: boolean; renew: () => void;
}) {
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);
  const [copyError, setCopyError] = useState(false);
  const link = location.origin + '/r/' + session.roomId;
  async function copy(value: string, field: 'link' | 'code') {
    try {
      await navigator.clipboard.writeText(value);
      setCopyError(false);
      setCopied(field);
    } catch {
      setCopyError(true);
    }
  }
  return <section className="room-panel" aria-labelledby="share-title">
    <div className="section-title"><KeyRound size={17} /><h2 id="share-title">Invitación</h2></div>
    <label className="share-label" htmlFor="invite-link">Enlace de la sala</label>
    <div className="copy-field">
      <input id="invite-link" readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
      <button type="button" className="icon-button" onClick={() => void copy(link, 'link')} aria-label="Copiar enlace">{copied === 'link' ? <Check /> : <Copy />}</button>
    </div>
    <label className="share-label" htmlFor="invite-code">Código de acceso</label>
    <div className="copy-field code-copy">
      <input id="invite-code" readOnly value={invitation?.code ?? ''} placeholder="Genera un código" onFocus={(event) => event.currentTarget.select()} />
      <button type="button" className="icon-button" disabled={!invitation} onClick={() => invitation && void copy(invitation.code, 'code')} aria-label="Copiar código">{copied === 'code' ? <Check /> : <Copy />}</button>
    </div>
    {copyError && <p className="form-error" role="alert">Selecciona el texto para copiarlo manualmente.</p>}
    <span className="sr-only" role="status">{copied ? (copied === 'link' ? 'Enlace copiado' : 'Código copiado') : ''}</span>
    <button type="button" className="text-button" disabled={disabled} onClick={() => { setCopied(null); renew(); }}><RefreshCw size={14} /> Generar otro código</button>
  </section>;
}

function Room({ session, initialInvitation, exit }: { session: Session; initialInvitation: Invitation | null; exit: () => void }) {
  const room = useRoom(session, initialInvitation);
  const [confirm, setConfirm] = useState(false);
  const [qualityGuestId, setQualityGuestId] = useState('');
  const host = session.role === 'host';
  const capture = !host || supportsTabCapture();
  const isOnline = room.socketState === 'online';
  const active = Boolean(room.snapshot?.live);
  const stream = host ? room.local : room.remote;
  const guests = room.snapshot?.peers ?? [];
  const selectedGuest = guests.find((guest) => guest.id === qualityGuestId) ?? guests.find((guest) => guest.online) ?? guests[0];
  const peer = selectedGuest && room.peerViews.get(selectedGuest.id);
  const connected = isOnline && guests.some((guest) => room.peerViews.get(guest.id)?.state === 'connected');
  const automaticReduction = guests.some((guest) => {
    const quality = room.peerViews.get(guest.id)?.videoQuality;
    return (quality === 'minimum' && room.preferredQuality !== 'minimum')
      || (quality === 'light' && room.preferredQuality === 'normal');
  });
  const status = !isOnline ? (room.socketState === 'connecting' ? 'Conectando' : 'Reconectando')
    : connected ? 'Conectado'
    : peer?.state === 'failed' ? 'Conexión interrumpida'
    : peer?.state === 'recovering' ? 'Recuperando conexión'
    : !host && room.snapshot && !room.snapshot.hostOnline ? 'Anfitrión desconectado'
    : active && guests.some((guest) => guest.online) ? 'Conectando video' : 'Sala conectada';
  const placeholder = host ? ['Comparte una pestaña', 'Elige una pestaña y activa la opción de compartir su audio.']
    : !isOnline || (room.snapshot && !room.snapshot.hostOnline) ? ['Esperando conexión', 'El video volverá cuando se restablezca la conexión.']
    : active ? ['Conectando la transmisión', 'El video aparecerá cuando se establezca la conexión.']
    : ['Esperando al anfitrión', 'La transmisión empezará cuando comparta una pestaña.'];
  const metrics = peer?.metrics;
  const guestWaiting = !host && isOnline && active && peer?.state !== 'connected';

  if (room.ended) return <>
    <Header />
    <main className="ending">
      <span className="small-mark"><DoorOpen size={23} /></span>
      <h1>{room.ended === 'left' ? 'Saliste de la sala' : 'Sesión finalizada'}</h1>
      <p role="status">{room.notice}</p>
      <button className="button primary" onClick={exit}>Volver al inicio <ArrowRight size={17} /></button>
    </main>
  </>;

  return <>
    <Header><span className="header-privacy"><LockKeyhole size={14} /> Sala privada</span></Header>
    <main className={'room ' + (host ? 'host-room' : 'guest-room')}>
      <div className="room-top">
        <div><p className="role-label">{host ? 'Anfitrión' : 'Invitado'}</p><h1>{host ? 'Tu sala' : 'Sala de transmisión'}</h1></div>
        <div className="room-actions">
          <span className={'connection-pill' + (connected ? ' connected' : '')} role="status"><Wifi size={15} />{status}</span>
          {!host && <button className="button secondary" disabled={room.busy} onClick={() => void room.action('room:leave')}>
            <DoorOpen size={17} /> Salir
          </button>}
        </div>
      </div>
      <div className="room-layout">
        <div className="main-room">
          <Player stream={stream} host={host} live={host ? Boolean(room.local) : active} title={placeholder[0]!} detail={placeholder[1]!} />
          {host && <div className="broadcast-actions">
            <button className="button primary" disabled={room.capturing || !isOnline || !capture} onClick={() => void room.share()}>
              <MonitorUp size={18} />{room.capturing ? 'Seleccionando…' : room.local ? 'Cambiar pestaña' : 'Compartir pestaña'}
            </button>
            {room.local && <button className="button secondary" disabled={room.capturing} onClick={room.stop}><Square size={15} /> Detener transmisión</button>}
            {room.local && <>
              <button className="button secondary" type="button" aria-pressed={room.preferredQuality === 'light'} onClick={() => room.toggleQuality('light')}>Video ligero</button>
              <button className="button secondary" type="button" aria-pressed={room.preferredQuality === 'minimum'} onClick={() => room.toggleQuality('minimum')}>Video mínimo</button>
            </>}
          </div>}
          {!host && <div className="broadcast-actions">
            <button className="button secondary" type="button" aria-pressed={room.weakLink} onClick={room.toggleWeakLink}>
              <SignalLow size={18} /> Conexión débil
            </button>
          </div>}
          {!host && room.weakLink && <p className="room-message" role="status">Video reducido y reproducción con más margen. Puede ir un poco atrasado.</p>}
          {guestWaiting && !room.weakLink && <p className="room-message" role="status">¿Tu señal es débil? Activa Conexión débil.</p>}
          {!capture && <p className="room-message" role="status">{tabCaptureHint}</p>}
          {host && automaticReduction && <p className="room-message" role="status">La calidad del video bajó para sostener la conexión.</p>}
          {room.failure && <p className="form-error room-message" role="alert">{room.failure}</p>}
          {room.notice && <p className="room-message" role="status">{room.notice}</p>}
          {selectedGuest && peer?.state === 'failed' && <p className="room-message" role="status">
            {host && guests.length > 1 && <strong>Invitado {selectedGuest.number}. </strong>}
            {peer.relayAvailable === false ? 'La ruta directa falló y el servidor no entregó una ruta de respaldo TURN.' : 'No se pudo conectar el audio y el video.'}
            {' '}Seguimos intentándolo.{' '}
            <button className="text-button" onClick={() => room.retry(selectedGuest.id)}>Reintentar</button>
          </p>}
          <section className="quality" aria-labelledby="quality-title">
            <div className="section-title quality-title">
              <AudioLines size={17} /><h2 id="quality-title">Calidad de conexión</h2>
              {host && guests.length > 1 && <select className="quality-guest" aria-label="Invitado para calidad de conexión"
                value={selectedGuest?.id ?? ''} onChange={(event) => setQualityGuestId(event.target.value)}>
                {guests.map((guest) => <option key={guest.id} value={guest.id}>Invitado {guest.number}</option>)}
              </select>}
            </div>
            <dl>
              <div><dt>Latencia (RTT)</dt><dd>{metrics?.rtt != null ? metrics.rtt + ' ms' : '—'}</dd></div>
              <div><dt>Bitrate</dt><dd>{metrics?.bitrate != null ? metrics.bitrate + ' kb/s' : '—'}</dd></div>
              <div><dt>Resolución</dt><dd>{metrics?.resolution ?? '—'}</dd></div>
              <div><dt>Pérdida</dt><dd>{metrics?.loss != null ? metrics.loss.toFixed(1) + ' %' : '—'}</dd></div>
              <div><dt>Conexión</dt><dd>{metrics?.route === 'turn' ? 'TURN' : metrics?.route === 'direct' ? 'Directa' : '—'}</dd></div>
            </dl>
          </section>
        </div>
        {host && <aside className="room-side">
          <ShareControls session={session} invitation={room.invitation}
            disabled={room.busy || !isOnline} renew={() => void room.action('room:invite')} />
          <section className="room-panel audience" aria-labelledby="audience-title">
            <div className="section-title"><UsersRound size={18} /><h2 id="audience-title">Espectadores</h2><span className="counter">{guests.length} / {MAX_GUESTS}</span></div>
            {guests.length ? <ul className="audience-list">
              {guests.map((guest) => {
                const view = room.peerViews.get(guest.id);
                const state = view?.state;
                const status = (!guest.online ? 'Invitado reconectando' : state === 'failed' ? 'Conexión de video interrumpida'
                  : state === 'recovering' ? 'Recuperando video' : 'Invitado conectado') + (view?.weakLink ? ' · Conexión débil' : '');
                return <li className="audience-item" key={guest.id}>
                  <div>
                    <strong>Invitado {guest.number}</strong>
                    <span className="audience-status"><span className={'status-dot' + (guest.online ? ' guest-online' : '')} aria-hidden="true" />{status}</span>
                  </div>
                  <button type="button" className="text-button danger" disabled={room.busy || !isOnline}
                    aria-label={'Expulsar invitado ' + guest.number} onClick={() => void room.action('guest:kick', guest.id)}>Expulsar</button>
                </li>;
              })}
            </ul> : <p>El invitado aparecerá aquí cuando se una.</p>}
          </section>
          {confirm ? <div className="confirm-close">
            <p role="status">Se desconectará a todos los invitados y el enlace dejará de funcionar.</p>
            <div><button className="button secondary" disabled={room.busy || !isOnline} onClick={() => void room.action('room:close')}>Sí, cerrar sala</button>
            <button className="icon-button" aria-label="Cancelar cierre" onClick={() => setConfirm(false)}><X /></button></div>
          </div> : <button className="button close-room" disabled={room.busy || !isOnline} onClick={() => setConfirm(true)}><DoorOpen size={17} /> Cerrar sala</button>}
        </aside>}
      </div>
    </main>
    <footer className="room-footer"><Radio size={15} /> Transmisión en tiempo real</footer>
  </>;
}

export function App() {
  const [roomId, setRoomId] = useState(() => roomFromPath(location.pathname));
  const [session, setSession] = useState(() => roomId ? restoreSession(roomId) : null);
  const [invitation, setInvitation] = useState<Invitation | null>(null);

  function enter(value: Session, invite: Invitation | null) {
    rememberSession(value);
    history.replaceState(null, '', '/r/' + value.roomId);
    setRoomId(value.roomId);
    setInvitation(invite);
    setSession(value);
  }
  function exit() {
    history.replaceState(null, '', '/');
    setRoomId(null);
    setInvitation(null);
    setSession(null);
  }

  return session ? <Room session={session} initialInvitation={invitation} exit={exit} /> : <Home roomId={roomId} enter={enter} />;
}
