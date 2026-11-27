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
type Peer = { connection: MediaPeer; generation: number };
type PeerView = { state?: PeerState; metrics?: Metrics; videoLight?: boolean; relayAvailable?: boolean };
type RoomAction = [kind: 'guest:kick', guestId: string] | [kind: 'room:close' | 'room:leave' | 'room:invite'];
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
  const [peerViews, setPeerViews] = useState(() => new Map<string, PeerView>());
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [remote, setRemote] = useState<MediaStream | null>(null);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const [ended, setEnded] = useState<SessionEnd | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [videoSaving, setVideoSaving] = useState(false);
  const videoSavingRef = useRef(false);
  const socketRef = useRef<WatchSocket | null>(null);
  const peersRef = useRef(new Map<string, Peer>());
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
    const peers = peersRef.current;
    let previous: Snapshot | null = null;

    function removePeer(id: string, peer: Peer) {
      peers.delete(id);
      peer.connection.close();
      if (role === 'guest') setRemote(null);
      setPeerViews((views) => {
        const next = new Map(views);
        next.delete(id);
        return next;
      });
    }

    function clearPeers() {
      for (const peer of peers.values()) peer.connection.close();
      peers.clear();
      setRemote(null);
      setPeerViews(new Map());
    }

    function finish(reason: SessionEnd) {
      clearPeers();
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
      const online = state.live && state.hostOnline && (role === 'guest' || source.current)
        ? state.peers.filter((guest) => guest.online) : [];
      const ready = new Map(online.map((guest) => [guest.id, guest.generation]));
      for (const [id, peer] of peers) {
        if (ready.get(id) !== peer.generation) removePeer(id, peer);
      }
      for (const [guestId, generation] of ready) {
        const peer = peers.get(guestId);
        if (peer) {
          peer.connection.setViewerCount(ready.size);
          continue;
        }
        const loadIce = roomIce(token);
        let connection: MediaPeer | undefined;
        const isCurrent = () => connection !== undefined && peers.get(guestId)?.connection === connection;
        function updateView(update: PeerView) {
          if (!isCurrent()) return;
          setPeerViews((views) => {
            if (!isCurrent()) return views;
            const next = new Map(views);
            next.set(guestId, { ...views.get(guestId), ...update });
            return next;
          });
        }
        connection = new MediaPeer({
          role, guestId, generation, source: source.current, videoSaving: videoSavingRef.current, viewerCount: ready.size,
          ice: async (refresh) => {
            const config = await loadIce(refresh);
            updateView({ relayAvailable: config.iceServers.some((server) => [server.urls].flat().some((url) => /^turns?:/.test(url))) });
            return config;
          },
          send: (signal) => {
            if (isCurrent() && socket.connected) socket.timeout(5000).emit('signal', signal, () => {});
          },
          refresh: () => {
            if (isCurrent() && socket.connected) socket.timeout(5000).emit('stream:refresh', guestId, () => {});
          },
          state: (state) => updateView({ state }),
          receive: (stream) => { if (role === 'guest' && isCurrent()) setRemote(stream); },
          metrics: (metrics) => updateView({ metrics }),
          videoLight: (videoLight) => updateView({ videoLight }),
        });
        peers.set(guestId, { connection, generation });
      }
    });
    socket.on('signal', (signal) => peers.get(signal.guestId)?.connection.accept(signal));
    socket.on('room:ended', finish);
    socket.on('connect', () => {
      setSocketState('online');
      setFailure('');
      if (role === 'host') socket.emit('stream:set', Boolean(source.current), () => {});
    });
    socket.on('disconnect', (reason) => {
      clearPeers();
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
      for (const peer of peers.values()) peer.connection.close();
      peers.clear();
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
      for (const peer of peersRef.current.values()) peer.connection.setSource(stream);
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

  async function action(...[kind, guestId]: RoomAction) {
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
        const response: Result<Invitation> = kind === 'guest:kick'
          ? await socket.timeout(5000).emitWithAck(kind, guestId)
          : await socket.timeout(5000).emitWithAck(kind);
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
    invitation, snapshot, socketState, peerViews, local, remote, failure, notice, ended,
    capturing, busy, share, stop, action, retry: (id: string) => peersRef.current.get(id)?.connection.restart(true),
    videoSaving,
    toggleVideoSaving() {
      videoSavingRef.current = !videoSavingRef.current;
      setVideoSaving(videoSavingRef.current);
      for (const peer of peersRef.current.values()) peer.connection.setVideoSaving(videoSavingRef.current);
    },
  };
}
