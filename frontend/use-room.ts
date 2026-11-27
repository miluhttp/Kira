import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import type { ClientEvents, EndReason, Invitation, Result, ServerEvents, Session, Snapshot } from '../shared/contracts.ts';
import { captureError, captureTab, stopStream } from './media/capture.ts';
import type { Metrics } from './media/metrics.ts';
import type { VideoQuality } from './media/quality.ts';
import { MediaPeer } from './media/peer.ts';
import type { PeerState } from './media/peer.ts';
import { errorMessage, forgetSession, messages, rememberWeakLink, restoreWeakLink, roomIce } from './room-api.ts';

type WatchSocket = Socket<ServerEvents, ClientEvents>;
type SocketState = 'connecting' | 'online' | 'reconnecting';
type Peer = { connection: MediaPeer; generation: number; online: boolean };
type PeerView = { state?: PeerState; metrics?: Metrics; videoQuality?: VideoQuality; relayAvailable?: boolean; weakLink?: boolean };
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
  const [preferredQuality, setPreferredQuality] = useState<VideoQuality>('normal');
  const preferredQualityRef = useRef<VideoQuality>('normal');
  const [weakLink, setWeakLink] = useState(() => role === 'guest' && restoreWeakLink(roomId));
  const weakLinkRef = useRef(weakLink);
  const weakGuestsRef = useRef(new Map<string, boolean>());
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
    const peers = peersRef.current;
    const weakGuests = weakGuestsRef.current;
    const socket: WatchSocket = io({
      autoConnect: false, transports: ['websocket'],
      // A guest that still holds its media connection asks the server to keep that generation on reconnect.
      auth: (send) => send({ token, resume: role === 'guest' ? [...peers.values()][0]?.generation : undefined }),
      reconnection: true, reconnectionDelay: 600, reconnectionDelayMax: 5000, timeout: 20_000,
    });
    socketRef.current = socket;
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
      const streaming = state.live && state.hostOnline && (role === 'guest' || source.current);
      // A reconnecting guest keeps its reserved seat; its peer survives while the generation is unchanged.
      const ready = new Map<string, { generation: number; online: boolean }>();
      for (const guest of streaming ? state.peers : []) {
        if (guest.online || peers.get(guest.id)?.generation === guest.generation) {
          ready.set(guest.id, { generation: guest.generation, online: guest.online });
        }
      }
      for (const id of weakGuests.keys()) {
        if (!state.peers.some((guest) => guest.id === id)) weakGuests.delete(id);
      }
      for (const [id, peer] of peers) {
        if (ready.get(id)?.generation !== peer.generation) removePeer(id, peer);
      }
      for (const [guestId, { generation, online }] of ready) {
        const peer = peers.get(guestId);
        if (peer) {
          peer.connection.setViewerCount(ready.size);
          if (online && !peer.online) peer.connection.resume();
          peer.online = online;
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
          role, guestId, generation, source: source.current, preferredQuality: preferredQualityRef.current, viewerCount: ready.size,
          weakLink: role === 'host' ? weakGuests.get(guestId) ?? false : weakLinkRef.current,
          weakLinkChanged: (weak) => {
            weakGuests.set(guestId, weak);
            updateView({ weakLink: weak });
          },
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
          videoQuality: (videoQuality) => updateView({ videoQuality }),
        });
        peers.set(guestId, { connection, generation, online });
        if (role === 'host' && weakGuests.get(guestId)) updateView({ weakLink: true });
      }
    });
    socket.on('signal', (signal) => peers.get(signal.guestId)?.connection.accept(signal));
    socket.on('room:ended', finish);
    socket.on('connect', () => {
      setSocketState('online');
      setFailure('');
      if (role === 'host') socket.emit('stream:set', Boolean(source.current), () => {});
      else for (const peer of peers.values()) peer.connection.resume();
    });
    socket.on('disconnect', (reason) => {
      // The guest's media can keep flowing while signaling reconnects; the host restarts its stream on return.
      if (role === 'host' || !socket.active) clearPeers();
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
    preferredQuality,
    weakLink,
    toggleWeakLink() {
      const next = !weakLinkRef.current;
      weakLinkRef.current = next;
      setWeakLink(next);
      rememberWeakLink(roomId, next);
      for (const peer of peersRef.current.values()) peer.connection.setWeakLink(next);
    },
    toggleQuality(quality: 'light' | 'minimum') {
      const next = preferredQualityRef.current === quality ? 'normal' : quality;
      preferredQualityRef.current = next;
      setPreferredQuality(next);
      for (const peer of peersRef.current.values()) peer.connection.setPreferredQuality(next);
    },
  };
}
