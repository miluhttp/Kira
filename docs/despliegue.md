# Despliegue gratuito

## Render y GitHub privado

1. Crea manualmente un repositorio privado de GitHub y sube el contenido de `watch-together` a su raíz. Excluye `.env`, `node_modules`, `dist` y resultados de prueba. Conserva `package-lock.json`.
2. En un espacio **Hobby** de Render, conecta GitHub y autoriza únicamente el repositorio del proyecto. Para mantener el objetivo de $0, usa una cuenta sin método de pago y confirma que el servicio diga **Free** antes de crearlo.
3. Crea un **Blueprint** desde el repositorio para aplicar `render.yaml`. Si eliges un **Web Service** manual, selecciona **Node**, **Free**, una instancia, `npm ci --include=dev && npm run build` como compilación, `npm start` como arranque y `/healthz` como comprobación de estado. Fija `NODE_VERSION=24.13.1` y `NODE_ENV=production`. Desactiva los despliegues automáticos.
4. Abre la URL HTTPS `onrender.com` asignada por Render y usa ese mismo dominio para las invitaciones. El servidor toma `PORT` y `RENDER_EXTERNAL_URL` del entorno de Render. El proxy de Render termina TLS y el navegador conecta por WSS al mismo origen.
5. Para una actualización, usa **Manual Deploy**. Avisa a los participantes antes, porque reiniciar el proceso termina las salas activas.

El repositorio es privado. La URL de la aplicación es accesible en Internet y cada sala exige un código de acceso válido. Los proxies alternativos deben terminar TLS y preservar la conexión WebSocket. Si usas uno, configura `PUBLIC_ORIGIN` con el origen HTTPS y activa `TRUST_PROXY=1` solo cuando el proxy de confianza controle la última entrada de `X-Forwarded-For`.

## Cuotas verificadas el 26 de noviembre de 2026

| Recurso | Condiciones publicadas |
| --- | --- |
| Render Web Service Free | 512 MB de RAM, 0.1 CPU y 750 horas gratis mensuales por workspace. Suspensión tras 15 minutos sin tráfico entrante. El arranque en frío puede tardar alrededor de un minuto. Render puede reiniciar servicios gratuitos. |
| Ancho de banda Render Hobby | 5 GB de salida al mes por workspace, compartidos entre sus servicios. Sin método de pago, Render suspende servicios gratuitos al agotar la cuota. Con un método de pago, el exceso puede generar cargos. Los minutos de build también están limitados. |
| Cloudflare STUN | Descubrimiento de conectividad gratuito e ilimitado según el proveedor. El navegador consulta STUN directamente. |
| Cloudflare Realtime TURN | 1,000 GB de franquicia, con tarificación de USD 0.05 por GB de salida del relay por encima de la franquicia. Credenciales con TTL por API. |
| Metered TURN | Prueba de 500 MB de entrada más salida al mes, sin tarjeta según su página de precios. Las credenciales nuevas pueden tardar hasta dos minutos en propagarse. |
| Xirsys Developer | El plan gratuito tiene un tope de 500 MB de TURN al mes. Al alcanzar el tope, la retransmisión se detiene hasta el reinicio mensual. Tras los primeros 30 días, las credenciales temporales siguen disponibles en una región. |
| coturn propio | Software libre sin cuota de proveedor. Depende del equipo, ancho de banda, puertos UDP/TCP y acceso público disponibles. |

[Render Free](https://render.com/docs/free) · [CPU y RAM](https://render.com/articles/from-side-project-to-production-scaling-your-first-app) · [Ancho de banda Render](https://render.com/docs/outbound-bandwidth) · [WebSockets en Render](https://render.com/docs/websocket) · [TLS en Render](https://render.com/docs/tls) · [Cloudflare TURN](https://developers.cloudflare.com/realtime/turn/faq/) · [Metered TURN](https://www.metered.ca/pricing/) · [Propagación de Metered](https://www.metered.ca/docs/turn-rest-api/post-create-credential/) · [coturn](https://github.com/coturn/coturn)

El video directo no consume la cuota de datos de Render. Cuando se usa TURN, el relay incurre en su propio tráfico. A 4 Mb/s, una hora de video equivale a unos 1.8 GB por dirección de transferencia, antes de sumar protocolos y audio.

## TURN opcional

La configuración predeterminada intenta una conexión directa con STUN. Si el invitado entra y el reproductor queda en **Recuperando conexión**, una causa posible es que las redes bloqueen la ruta directa. Puedes añadir un relay TURN de Xirsys o coturn para que el navegador tenga otra ruta.

### Configurar Cloudflare TURN en Render (recomendado)

Las redes móviles suelen usar CGNAT, que impide la ruta directa. Sin TURN, el video no llega entre datos móviles y wifi en ninguna dirección. Cloudflare ofrece 1,000 GB de relay gratis al mes, frente a 500 MB en Xirsys.

1. En el panel de Cloudflare, abre **Realtime → TURN Server** y crea una **TURN key**. Copia el **Turn Token ID** y el **API Token**. El token solo se muestra una vez.
2. En Render, abre **watch-together → Environment** y añade `CLOUDFLARE_TURN_KEY_ID` y `CLOUDFLARE_TURN_API_TOKEN`. Si tenías variables de Xirsys o `TURN_URLS`, bórralas, porque solo se admite un proveedor.
3. Guarda y despliega. En **Logs** debe aparecer **TURN configurado con Cloudflare**. Crea una sala nueva y comprueba que **Calidad de conexión → Conexión** muestre **TURN** o **Directa**.

### Configurar Xirsys en Render

1. Crea una cuenta **Developer Free** de Xirsys y comprueba el plan. En **Connect**, crea un canal llamado `Kira`. Copia el nombre de cuenta (**Ident**), la clave primaria de la API (**Secret**) y el nombre exacto del canal.
2. Despliega en Render la versión del proyecto que incluye Xirsys. Abre el servicio **watch-together → Environment** y añade `XIRSYS_IDENT`, `XIRSYS_SECRET` y `XIRSYS_CHANNEL` con esos valores. Guarda el secreto en Render y comparte únicamente el enlace y código de la sala. Usa un solo proveedor TURN.
3. Guarda la configuración y vuelve a desplegar el servicio para aplicarla. Cuando esté **Live**, crea una sala nueva y prueba con los dos dispositivos en redes distintas. Comprueba si **Calidad de conexión → Conexión** muestra **TURN**. Una ruta directa también es válida si el video llega.

El servidor pide credenciales temporales a Xirsys cuando ambos participantes están conectados y la transmisión está activa. El navegador conserva la ruta directa si puede usarla. Si la API falla, la aplicación vuelve a intentar STUN. Los logs de Render indican si Xirsys no entregó credenciales. Para sesiones largas, ten en cuenta que el video puede agotar pronto la cuota gratuita cuando todo el tráfico usa el relay. [Panel de Xirsys](https://docs.xirsys.com/dashboard) · [API de credenciales temporales](https://docs.xirsys.com/api/turn) · [Tope del plan gratuito](https://xirsys.com/pricing)

Después del despliegue, busca **TURN configurado con Xirsys** en **Logs**. Si aparece **TURN desactivado**, revisa las variables del servicio y vuelve a desplegar. Si durante una prueba aparece **Xirsys no proporcionó credenciales TURN**, comprueba el código HTTP que figura en esa línea y usa **Connect → Test Connection** en Xirsys. Mantén los secretos en el panel de Render.

### Configurar coturn

El backend admite coturn o un relay compatible con credenciales TURN REST derivadas de un secreto compartido. Necesitas un relay ya autorizado y accesible desde ambas redes.

1. Configura el relay con `use-auth-secret` y `static-auth-secret`, un dominio o dirección alcanzable y un rango de puertos de relay adecuado. Habilita las variantes UDP y TLS que puedas ofrecer. Los ajustes del relay y su cortafuegos quedan fuera del Web Service de Render.
2. Añade `TURN_URLS` con URLs separadas por coma y `TURN_SHARED_SECRET` en el entorno del backend. El secreto debe tener al menos 32 caracteres. Los valores permanentes viven solo en el backend y el relay.
3. Cuando ambos participantes están conectados y la sala está en directo, `/api/ice` emite usuarios y contraseñas temporales de hasta 30 minutos, limitados por el fin de la sala. La aplicación renueva las credenciales con un reinicio ICE antes de su caducidad cuando queda tiempo en la sala. ICE puede elegir TURN si no encuentra una ruta directa útil.
4. Verifica la ruta **TURN** desde dos redes que no puedan conectar directamente. Aplica el límite de uso en el relay, ya que la creación de salas se ofrece en la URL pública. Los cambios de configuración TURN se aplican al reiniciar la aplicación.

Cloudflare y Metered se incluyen para evaluar disponibilidad y cuotas. Sus APIs de emisión de credenciales son propias y requieren una integración con el proveedor. Un coturn existente puede usarse con la capacidad y los costos ya autorizados por su operador. [Autenticación de coturn](https://github.com/coturn/coturn/wiki/turnserver) · [Credenciales temporales de Cloudflare](https://developers.cloudflare.com/realtime/turn/generate-credentials/)
