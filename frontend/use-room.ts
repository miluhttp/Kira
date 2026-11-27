import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import type { ClientEvents, EndReason, Invitation, Result, ServerEvents, Session, Snapshot } from '../shared/contracts.ts';
import { captureError, captureTab, stopStream } from './media/capture.ts';
import type { Metrics } from './media/metrics.ts';
import { MediaPeer } from './media/peer.ts';
import type { PeerState } from './media/peer.ts';
import { errorMessage, forgetSession, messages, roomIce } from './room-api.ts';

type WatchSocket = Socket<ServerEvents, ClientEvents>;
type SocketState = 'connecting' | 'online' | 'reconnecting';
export type SessionEnd = EndReason | 'left' | 'session_expired';

const notices: Record<SessionEnd, string> = {
  closed: 'El anfitrión cerró la sala.',
  expired: 'La sala ha caducado.',
  kicked: 'El anfitrión te retiró de la sala.',
  replaced: 'La sesión se abrió en otra pestaña.',
  left: 'Saliste de la sala.',
  session_expired: messages.session_expired,
};

export function useRoom(session: Session, initialInvitation: Invitation | null) {
  const { role, token, roomId } = session;
  const [invitation, setInvitation] = useState(initialInvitation);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [socketState, setSocketState] = useState<SocketState>('connecting');
  const [peerState, setPeerState] = useState<PeerState>('connecting');
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [remote, setRemote] = useState<MediaStream | null>(null);
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const [ended, setEnded] = useState<SessionEnd | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [videoSaving, setVideoSaving] = useState(false);
  const [videoLight, setVideoLight] = useState(false);
  const [relayAvailable, setRelayAvailable] = useState<boolean | null>(null);
  const videoSavingRef = useRef(false);
  const socketRef = useRef<WatchSocket | null>(null);
  const peerRef = useRef<MediaPeer | null>(null);
  const source = useRef<MediaStream | null>(null);
  const captureListeners = useRef<(() => void) | undefined>(undefined);

  function disposeSource() {
    captureListeners.current?.();
    captureListeners.current = undefined;
    stopStream(source.current);
    source.current = null;
  }

  useEffect(() => {
    const socket: WatchSocket = io({
      autoConnect: false, transports: ['websocket'], auth: { token },
      reconnection: true, reconnectionDelay: 600, reconnectionDelayMax: 5000, timeout: 8000,
    });
    socketRef.current = socket;
    let generation: number | null = null;
    let previous: Snapshot | null = null;

    function clearPeer() {
      peerRef.current?.close();
      peerRef.current = null;
      generation = null;
      setRemote(null);
      setMetrics(null);
      setPeerState('connecting');
      setVideoLight(false);
      setRelayAvailable(null);
    }

    function finish(reason: SessionEnd) {
      clearPeer();
      disposeSource();
      setLocal(null);
      if (reason !== 'replaced') forgetSession(roomId);
      setEnded(reason);
      setNotice(notices[reason]);
      socket.disconnect();
      if (socketRef.current === socket) socketRef.current = null;
    }

    socket.on('room:state', (state) => {
      if (previous?.live && !state.live && state.hostOnline && role === 'guest') {
        setNotice('El anfitrión finalizó la transmisión.');
      } else if (state.live && !previous?.live && role === 'guest') {
        setNotice('');
      }
      previous = state;
      setSnapshot(state);
      const ready = state.live && state.hostOnline && state.guestOnline && (role === 'guest' || source.current);
      if (!ready) {
        if (peerRef.current) clearPeer();
        return;
      }
      if (generation === state.generation) return;
      clearPeer();
      generation = state.generation;
      const loadIce = roomIce(token);
      peerRef.current = new MediaPeer({
        role, generation, source: source.current, videoSaving: videoSavingRef.current,
        ice: async (refresh) => {
          const config = await loadIce(refresh);
          if (generation === state.generation) {
            setRelayAvailable(config.iceServers.some((server) => [server.urls].flat().some((url) => /^turns?:/.test(url))));
          }
          return config;
        },
        send: (signal) => {
          if (socket.connected) socket.timeout(5000).emit('signal', signal, () => {});
        },
        refresh: () => {
          if (socket.connected) socket.timeout(5000).emit('stream:refresh', () => {});
        },
        state: setPeerState, receive: setRemote, metrics: setMetrics, videoLight: setVideoLight,
      });
    });
    socket.on('signal', (signal) => peerRef.current?.accept(signal));
    socket.on('room:ended', finish);
    socket.on('connect', () => {
      setSocketState('online');
      setFailure('');
      if (role === 'host') socket.emit('stream:set', Boolean(source.current), () => {});
    });
    socket.on('disconnect', (reason) => {
      clearPeer();
      if (reason === 'io server disconnect') finish(role === 'guest' ? 'left' : 'session_expired');
      else if (socket.active) setSocketState('reconnecting');
    });
    socket.on('connect_error', () => {
      if (socket.active) setSocketState('reconnecting');
      else finish('session_expired');
    });
    socket.connect();

    return () => {
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
      peerRef.current?.close();
      peerRef.current = null;
      disposeSource();
    };
  }, [role, roomId, token]);

  function showResult(result: Result) {
    if (!result.ok) setFailure(messages[result.error]);
  }

  function updateLive(value: boolean) {
    const socket = socketRef.current;
    if (!socket?.connected) return;
    void socket.timeout(5000).emitWithAck('stream:set', value).then(showResult).catch(() => setFailure(messages.offline));
  }

  function stop() {
    disposeSource();
    setLocal(null);
    setNotice('Terminó la transmisión.');
    updateLive(false);
  }

  async function share() {
    if (capturing || role !== 'host') return;
    const owner = socketRef.current;
    setCapturing(true);
    setFailure('');
    try {
      const stream = await captureTab();
      if (!owner || socketRef.current !== owner) {
        stopStream(stream);
        return;
      }
      const old = source.current;
      captureListeners.current?.();
      const video = stream.getVideoTracks()[0]!;
      const audio = stream.getAudioTracks()[0];
      const finish = () => { if (source.current === stream) stop(); };
      const silent = () => { if (source.current === stream) setNotice('La pestaña dejó de enviar audio.'); };
      video.addEventListener('ended', finish, { once: true });
      audio?.addEventListener('ended', silent, { once: true });
      captureListeners.current = () => {
        video.removeEventListener('ended', finish);
        audio?.removeEventListener('ended', silent);
      };
      source.current = stream;
      setLocal(stream);
      peerRef.current?.setSource(stream);
      stopStream(old);
      const hints = [];
      if (!audio || audio.readyState === 'ended') hints.push('La pestaña no está enviando audio.');
      const { cursor } = video.getSettings() as MediaTrackSettings & { cursor?: string };
      if (cursor && cursor !== 'never') hints.push('El navegador puede mostrar el cursor sobre la pestaña.');
      setNotice(hints.join(' '));
      updateLive(true);
    } catch (error) {
      if (socketRef.current === owner) setFailure(captureError(error));
    } finally {
      setCapturing(false);
    }
  }

  async function action(kind: 'guest:kick' | 'room:close' | 'room:leave' | 'room:invite') {
    const socket = socketRef.current;
    if (kind === 'room:leave' && !socket?.connected) {
      socket?.disconnect();
      forgetSession(roomId);
      setEnded('left');
      setNotice(notices.left);
      return;
    }
    if (!socket?.connected || busy) return;
    setBusy(true);
    setFailure('');
    try {
      if (kind === 'room:invite' || kind === 'guest:kick') {
        const response: Result<Invitation> = await socket.timeout(5000).emitWithAck(kind);
        if (response.ok) setInvitation(response.data);
        else setFailure(messages[response.error]);
      } else {
        showResult(await socket.timeout(5000).emitWithAck(kind));
      }
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return {
    invitation, snapshot, socketState, peerState, local, remote, metrics, failure, notice, ended,
    capturing, busy, share, stop, action, retry: () => peerRef.current?.restart(true),
    videoSaving, videoLight, relayAvailable,
    toggleVideoSaving() {
      videoSavingRef.current = !videoSavingRef.current;
      setVideoSaving(videoSavingRef.current);
      peerRef.current?.setVideoSaving(videoSavingRef.current);
    },
  };
}
