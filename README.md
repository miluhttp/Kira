# Watch Together

Comparte audio y video de una pestaña en una sala privada para un anfitrión y hasta cinco invitados. React y Express se sirven desde el mismo origen. Socket.IO intercambia señalización y WebRTC transporta el audio y el video.

## Abrir en esta computadora

Ejecuta estos comandos con Node.js 24 y npm en la carpeta `watch-together`.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

Abre [http://127.0.0.1:3000](http://127.0.0.1:3000) en el navegador. Para compartir pestañas con audio, usa Chrome o Edge de escritorio u otro navegador que ofrezca esa captura. En Linux o macOS usa `npm` en lugar de `npm.cmd`. Para desarrollo con recarga, usa `npm.cmd run dev`. `Ctrl+C` detiene el proceso si lo arrancaste en primer plano.

Crea una sala y copia el enlace y el código. Los cinco invitados pueden usar la misma invitación. Para una prueba local, abre la invitación en una ventana de incógnito o en otro perfil del navegador. Selecciona **Compartir pestaña** y marca la opción de compartir el audio. El invitado activa el audio con el control del reproductor.

## Prueba entre dispositivos

1. Publica el servicio manualmente siguiendo la [guía de despliegue](docs/despliegue.md). Abre la misma URL HTTPS en ambos dispositivos. La dirección `127.0.0.1` es local a cada dispositivo.
2. Usa dos redes independientes. Por ejemplo, conecta el anfitrión al Wi‑Fi y el invitado a datos móviles con Wi‑Fi desactivado.
3. Crea una sala. Abre la invitación y escribe el código en el dispositivo invitado.
4. Reproduce un archivo propio con audio en otra pestaña de Chrome o Edge. Comparte esa pestaña y su audio. Activa el audio en el invitado. Cambia a otra ventana en el anfitrión y comprueba que la emisión siga mostrando la pestaña elegida.
5. Comprueba la ruta **Directa** o **TURN** en **Calidad de conexión**. Ensaya una interrupción breve cambiando la red del invitado y verifica que el video regrese mientras la plaza siga reservada.
6. Prueba **Cambiar pestaña**, el botón del navegador para detener la captura, la expulsión y el cierre. Usa una red que requiera retransmisión y un TURN configurado si necesitas verificar la ruta TURN en condiciones reales.

## Pruebas

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
$env:PW_CHANNEL = 'chrome'
npm.cmd run test:e2e
```

Playwright puede usar Chrome o Edge instalado con `PW_CHANNEL=chrome` o `PW_CHANNEL=msedge`. Si omites la variable en CI, instala Chromium de Playwright con `npx playwright install chromium`. La suite usa el puerto 3101 y la compilación de producción. Las pruebas de navegador normales envían video de un lienzo y audio de un oscilador a través de conexiones WebRTC reales en la misma computadora. `PW_NATIVE_CAPTURE=1` añade una prueba opcional de captura nativa de una pestaña de prueba. Su selector se automatiza con una opción de lanzamiento de Chromium, exclusiva de las pruebas.

Para probar invitados en Firefox y WebKit, instala sus motores con `npx playwright install firefox webkit` y ejecuta la suite con `PW_CROSS_BROWSER=1`. WebKit de Playwright permite comprobar el motor de Safari. La prueba en un iPhone o iPad físico se hace por separado.

La [guía de validación](docs/validacion.md) detalla la cobertura y la comprobación manual.

## Comportamiento y límites

- La sala dura hasta cuatro horas. El código de ocho caracteres es válido mientras la sala siga abierta o hasta que se genere otro. Al expulsar al invitado, se emite otro código. La plaza de una sesión desconectada se guarda 90 segundos. Los reinicios del servidor terminan las salas activas.
- La vista previa y la captura se mantienen durante una desconexión temporal de señalización. Si recargas la página del anfitrión, el navegador requiere elegir la pestaña de nuevo. Para mostrar un código después de recargar, genera otro.
- El invitado necesita un navegador actualizado con WebRTC y reproducción de flujos multimedia. Si el navegador bloquea la reproducción automática, pulsa **Reproducir** y luego **Activar audio**. En los dispositivos que controlan el volumen del sistema, ajusta el sonido con los botones del dispositivo. [Reproducción de video en Safari](https://developer.apple.com/documentation/webkit/delivering-video-content-for-safari)
- El anfitrión necesita que el navegador y el sistema permitan capturar pestañas. Si el navegador no devuelve una superficie identificada como pestaña, Kira libera la captura. El audio de pestaña y la exclusión del cursor dependen del navegador y del sistema. El contenido protegido puede verse negro o quedar silenciado. [Controles de captura de Chromium](https://developer.chrome.com/docs/web-platform/screen-sharing-controls) · [Especificación Screen Capture](https://w3c.github.io/mediacapture-screen-share/)
- La meta es hasta 1080p y 30 fps en una fuente compatible. La resolución efectiva depende de la pestaña, el navegador y la conexión. El navegador ajusta el envío mediante su control de congestión. La latencia mostrada es RTT de red. [Especificación WebRTC](https://w3c.github.io/webrtc-pc/webrtc.html)
- Si hay congestión sostenida, Kira reduce el video y vuelve a su calidad normal cuando la conexión se estabiliza. El anfitrión también puede activar **Video ligero** durante la transmisión. Ese modo tiene como objetivo hasta 360p, 15 fps y 450 kb/s de video y conserva el audio de la pestaña.
- Para conexiones muy débiles, activa **Video mínimo**. Su objetivo es hasta 180p y 6 fps, con límites de 120 kb/s de video y 24 kb/s de audio. Kira también puede aplicar ese perfil automáticamente si detecta una caída sostenida. Los límites son de medios y el tráfico de red incluye la sobrecarga de WebRTC.
- Si la señal del invitado es débil, el propio invitado puede pulsar **Conexión débil**. El anfitrión envía el perfil mínimo solo a ese invitado, sin cambiar la calidad de los demás, y su navegador reproduce con un margen de 1 s para absorber cortes. La imagen puede ir un poco atrasada. La preferencia se conserva en la pestaña al recargar y el anfitrión ve **Conexión débil** junto al invitado.
- Un corte breve de la conexión con el servidor no interrumpe el video si la ruta WebRTC sigue activa. Al reconectar, el invitado reanuda la misma conexión. Si la red falla, Kira sigue reintentando con pausas de hasta 30 segundos y ofrece **Reintentar** para forzarlo.
- El anfitrión envía una copia a cada invitado y reparte el límite de video entre las conexiones. Con más invitados, la calidad por persona depende de la velocidad de subida del anfitrión. Los enlaces TURN usan la cuota de retransmisión del proveedor.
- En algunas redes, STUN por sí solo no alcanza para negociar un enlace directo. El TURN opcional requiere un servidor accesible. En un enlace P2P, los pares y la infraestructura ICE pueden conocer direcciones necesarias para el transporte.
- La aplicación conserva en memoria digests de tokens y códigos. El navegador guarda su token de sesión en la pestaña para recuperar la conexión. El servicio no almacena pistas, archivos multimedia ni códigos en texto plano. TURN retransmite paquetes cifrados de WebRTC.

## Estructura

- `frontend/` contiene las pantallas, la captura de pestañas y WebRTC.
- `backend/` gestiona sesiones, límites, señalización, orígenes y credenciales ICE.
- `shared/` contiene contratos y validaciones.
- `tests/` contiene Vitest y Playwright. `render.yaml` describe un único servicio gratuito.
