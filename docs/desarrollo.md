# Desarrollo de Watch Together

## Diseño

El servicio Express aloja la web y coordina una sala con un anfitrión y un invitado. El navegador del anfitrión elige la pestaña y conserva la vista previa local. WebRTC negocia el envío directo y puede usar TURN mediante credenciales temporales si se configura. Frente a un SFU, el enlace directo reduce la infraestructura para este aforo. Un sitio estático por sí solo requeriría un servicio adicional para autenticar y señalizar.

Las salas viven cuatro horas en memoria. El código permite entrar mientras la sala siga abierta y se invalida si se emite uno nuevo. Una reserva desconectada dura hasta 90 segundos. Una sesión de anfitrión o invitado se mantiene por pestaña. Se renueva la generación de señalización al cambiar el estado de la transmisión o la conexión de sus participantes. El anfitrión inicia la negociación.

Cada enlace usa una instancia independiente de `MediaPeer`. Para ampliar el aforo, el servidor tendría que mantener una colección de invitados y direccionar una conexión por invitado. El ancho de banda de subida del anfitrión crecería con cada conexión; el límite actual es un invitado.

## Plan de verificación

1. Preparar el proyecto, los paquetes y la compilación estricta.
2. Probar las rutas HTTP, autenticación de sockets, límites, permisos, caducidad y reconexión con Vitest antes de implementar el servicio.
3. Probar las colas ICE, validación de captura y liberación de pistas antes de integrar la negociación WebRTC.
4. Construir las vistas españolas de inicio, anfitrión e invitado. Probar su flujo y el tamaño móvil en Playwright.
5. Verificar RTP de audio y video en un navegador real con una fuente de prueba, además de la captura nativa cuando el navegador pueda automatizarla.
6. Revisar el build y preparar el despliegue manual en un solo servicio gratuito. Documentar la prueba entre redes y la comprobación opcional de TURN.
