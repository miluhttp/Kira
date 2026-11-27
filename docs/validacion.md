# Validación de Watch Together

El 26 de noviembre de 2026 pasaron las 29 pruebas de Vitest y las tres de Playwright en Chrome. La prueba opcional de captura nativa pasó en una ejecución anterior y no se repitió tras añadir **Conexión débil**. También pasaron la validación estricta de TypeScript y la compilación de producción. La auditoría del árbol instalado devolvió cero vulnerabilidades conocidas. El servidor de desarrollo y la aplicación compilada respondieron en localhost.

## Cobertura automatizada

| Comprobación | Evidencia |
| --- | --- |
| Salas privadas y sesiones | Vitest verifica alta, cierre, aforo, códigos incorrectos, validez del código hasta el fin de la sala, caducidad con sockets abiertos, reserva de reconexión y autorización por rol y origen. |
| Cinco invitados | Vitest verifica el límite de cinco plazas y el aislamiento de la señalización. Playwright comprueba que los cinco invitados reciben audio y video, y que expulsar a uno conserva la conexión de quien ya estaba viendo. |
| Protección contra intentos repetidos | Las pruebas HTTP verifican el bloqueo por IP y sala, el encabezado `Retry-After` y el restablecimiento de acceso tras el intervalo. |
| Señalización | Las pruebas de Socket.IO verifican SDP, candidatos ICE, alcance de sala, rechazo de generaciones anteriores y revocación de la sesión al expulsar. También verifican que un invitado que reanuda su conexión conserve la generación y que una recarga obtenga otra. |
| Conexión débil | Vitest verifica que la petición del invitado imponga el perfil mínimo y que solo el invitado pueda enviarla. Playwright comprueba que el botón **Conexión débil** baje el envío del anfitrión a 120 kb/s, 6 fps y 24 kb/s de audio, que el invitado reciba con un búfer de 1 s y que todo vuelva al perfil normal al desactivarlo. |
| Captura y ICE | Vitest verifica que se solicite audio de pestaña, se rechacen superficies distintas, se liberen las pistas y se esperen las descripciones remotas antes de aplicar candidatos. |
| TURN | Vitest verifica la firma y caducidad de las credenciales compatibles con coturn y que solo se emitan cuando el participante está conectado, la transmisión está activa y hay invitados en línea. |
| Audio y video | Playwright usa audio y video de prueba y exige que Chrome reciba ambos a través de WebRTC. Comprueba el fotograma de la nueva fuente, que la misma conexión WebRTC siga activa tras perder el WebSocket y los controles del reproductor. |
| Captura nativa | La prueba opcional de Playwright usa `getDisplayMedia()` sin sustituciones, con audio y video de una pestaña de prueba. El selector se automatiza en Chromium con una opción habilitada solo durante esa prueba. |
| Estado y calidad | Vitest comprueba el cálculo de RTT, bitrate, resolución, pérdida y ruta a partir de informes RTC. Playwright comprueba que los valores de una transmisión aparezcan en la interfaz. |
| Interfaz y limpieza | Playwright verifica el flujo con ancho móvil, volumen por teclado, pantalla completa, notificación de fin, liberación de pistas y expulsión y cierre desde el anfitrión. |
| Compilación | `npm run typecheck` valida TypeScript estricto. `npm run build` genera recursos del frontend y un servidor Node compilado. |

## Validación manual pendiente

Las pruebas automáticas de medios usan una computadora. La [prueba entre dispositivos](../README.md#prueba-entre-dispositivos) describe cómo comprobar dos redes reales, un NAT que requiera relay, el selector de captura visible, un dispositivo móvil físico y la reproducción prolongada. Una verificación de credenciales TURN no comprueba tráfico real de relay, latencia WAN ni funcionamiento en todas las redes.

Para evaluar rendimiento entre redes, observa varios minutos de bitrate, resolución, RTT y pérdida en ambas pantallas. Prueba un cambio de foco, cambio de pestaña, interrupción corta y una sesión suficientemente larga para presenciar la renovación de TURN si está configurado.

Las herramientas de red de las DevTools no limitan el tráfico WebRTC. Para comprobar una señal débil, conecta el invitado a datos móviles con poca cobertura o usa una herramienta del sistema que añada retraso y pérdida. Activa **Conexión débil** en el invitado y verifica que aparezca la imagen. Después corta sus datos entre 5 y 10 segundos y comprueba que el video vuelva sin pasar por «Conectando la transmisión».
