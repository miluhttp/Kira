interface CaptureOptions extends DisplayMediaStreamOptions {
  video: MediaTrackConstraints & { cursor: 'never' };
  monitorTypeSurfaces: 'exclude';
  selfBrowserSurface: 'exclude';
  surfaceSwitching: 'exclude';
  systemAudio: 'exclude';
  windowAudio: 'exclude';
}

const options: CaptureOptions = {
  video: { displaySurface: 'browser', cursor: 'never', width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  audio: true,
  monitorTypeSurfaces: 'exclude',
  selfBrowserSurface: 'exclude',
  surfaceSwitching: 'exclude',
  systemAudio: 'exclude',
  windowAudio: 'exclude',
};

export function stopStream(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

export async function captureTab(devices: Pick<MediaDevices, 'getDisplayMedia'> | undefined = navigator.mediaDevices) {
  if (!devices?.getDisplayMedia) throw new Error('Para compartir, abre Watch Together en Chrome o Edge de escritorio mediante HTTPS o localhost.');
  const stream = await devices.getDisplayMedia(options);
  const track = stream.getVideoTracks()[0];
  if (track?.getSettings().displaySurface !== 'browser') {
    stopStream(stream);
    throw new Error('Selecciona una pestaña del navegador en el cuadro de diálogo.');
  }
  track.contentHint = 'motion';
  await track.applyConstraints({ width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } }).catch(() => {});
  if (track.readyState === 'ended') {
    stopStream(stream);
    throw new Error('La pestaña dejó de compartirse. Prueba otra vez.');
  }
  return stream;
}

export function captureError(error: unknown) {
  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError': return 'Se canceló la selección o el navegador bloqueó el permiso de captura.';
      case 'NotReadableError': return 'El sistema no pudo leer la pestaña seleccionada.';
      case 'InvalidStateError': return 'Activa la ventana de Watch Together e inténtalo de nuevo.';
      case 'NotFoundError': return 'El navegador no encontró una pestaña para compartir.';
    }
  }
  return error instanceof Error && !(error instanceof DOMException) ? error.message : 'No se pudo capturar la pestaña.';
}
