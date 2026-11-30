# Servidor de Cloud

Desde `server/`, con Node.js 24 y npm.

```sh
npm ci
npm run dev
```

Abre http://localhost:7799. El servidor crea `.datos-pruebas/archivos/` y `.datos-pruebas/estado/` dentro de `server/`. El canal privado escucha en el puerto 7443 por defecto.

```sh
npm test
npm run typecheck
```

Las pruebas usan un puerto libre en loopback y carpetas temporales. Para construir la imagen en CI, ejecuta `docker build --platform linux/amd64 -t cloud:0.1.0 .` desde `server/`. La construcción ejecuta ambos comandos de verificación. En Umbrel el script de arranque prepara los dos directorios montados y después ejecuta Node con UID y GID 1000.

| Variable | Valor por defecto en local | Uso |
| --- | --- | --- |
| `PORT` | `7799` | Puerto HTTP de casa para el panel y el emparejado. |
| `CLOUD_TLS_PORT` | `7443` | Puerto privado con TLS 1.3. Vacío o `0` desactiva este puerto. |
| `CLOUD_TLS_PUBLIC_PORT` | El de `CLOUD_TLS_PORT` | Puerto del canal privado que se anuncia en el QR, por si el router publica uno distinto del que escucha el servidor. |
| `CLOUD_FILES_DIR` | `server/.datos-pruebas/archivos` | Raíz de archivos terminados y carpeta `.subiendo/` para parciales. |
| `CLOUD_DATA_DIR` | `server/.datos-pruebas/estado` | Estado privado, huellas y certificado con su clave en `tls-identity.json`. |
| `CLOUD_SERVER_NAME` | `umbrel` | Nombre del servidor en la API, el panel y el QR. |
| `CLOUD_TRUSTED_PROXIES` | Vacío | IP literales del proxy HTTP de casa, separadas por comas. Solo estas conexiones pueden indicar la IP del cliente en `X-Forwarded-For`. |
| `CLOUD_PANEL_PEERS` | Vacío (sin restricción); `auto` en la imagen | Quién puede conectar con el puerto de casa (panel, su API y `/api/v1/*` por HTTP). Lista de IP o redes CIDR separadas por comas, o `auto`. A quien no esté en la lista se le cierra la conexión sin respuesta. Una lista mal escrita impide arrancar. |
| `TZ` | Zona del sistema | Zona horaria usada para las fechas que muestra el panel. En Umbrel se configura `Europe/Madrid`. |

En Umbrel, el `app_proxy` protege el panel del puerto de casa con su login. Mantén ese puerto en la red local o Tailscale y publica únicamente el puerto privado en el router. El móvil se empareja en casa antes de usar una dirección como `https://cloud.ejemplo.es:7443`. Conserva `tls-identity.json` junto al estado para mantener la huella tras reiniciar o trasladar el servidor.

### `CLOUD_PANEL_PEERS`

El puerto de casa no tiene autenticación propia: confía en que delante está el login de Umbrel. `CLOUD_PANEL_PEERS` hace que solo la pasarela pueda llegar a él.

- **`auto`** admite loopback (`127.0.0.0/8` y `::1`) y la puerta de enlace por defecto del contenedor, leída de `/proc/net/route`. En umbrelOS las peticiones de la pasarela llegan desde esa puerta de enlace. La ruta se vuelve a leer cada 30 s. Es el valor de la imagen y el del Umbrel.
- **En Windows y macOS** no existe `/proc/net/route`: `auto` admite solo loopback. Lo mismo ocurre en Linux si no hay ruta por defecto. Nunca se convierte en «todos». Al arrancar, el servidor escribe en el registro qué pares admite.
- **Una lista** admite exactamente lo que contiene (por ejemplo `10.21.0.1,192.168.1.0/24`). No añade loopback por su cuenta.
- **Vacío** no restringe. Es el valor de `npm run dev`.
- El canal privado no pasa por este filtro: se protege con el certificado del móvil.

Si tras desplegar el panel no carga, mira en el registro la línea «El puerto de casa solo acepta conexiones de…» y compárala con la IP desde la que llega la pasarela.

El QR de emparejado lleva, justo después de la dirección desde la que se ve el panel, `https://<mismo host>:<CLOUD_TLS_PUBLIC_PORT o CLOUD_TLS_PORT>`, para que el móvil use el canal privado también dentro de casa. No aparece si el canal privado está desactivado. Los valores exactos del emparejado por QR están en [VECTORES-EMPAREJADO.md](VECTORES-EMPAREJADO.md).

Consulta [SEGURIDAD.md](SEGURIDAD.md) para el modelo de confianza y los límites.

## Compartir con un enlace

Desde el explorador se puede crear un enlace para que otra persona descargue uno o varios archivos con su navegador, sin instalar nada (`src/share/`).

- **El archivo se cifra aquí** (AES-256-GCM) y lo que sube es ilegible para el servicio. La clave va solo en la parte del enlace que el navegador no envía a ningún servidor (lo que sigue a `#`).
- **Sale por Tor, siempre.** `CLOUD_TOR_PROXY` es la dirección del proxy SOCKS de Tor (`10.21.21.11:9050` en umbrelOS). Sin él no hay compartir, y si el proxy falla la subida falla: nunca se usa la conexión normal. El nombre del servicio lo resuelve Tor, y cada enlace usa un circuito distinto.
- **El servicio es un [PrivateBin](https://privatebin.info)** con archivos adjuntos activados; por defecto, `https://privatebin.net/`. Se cambia en el panel, en Enlaces.
- **En cada enlace caben 7 MB.** Un archivo va tal cual; varios, o una carpeta, van en un ZIP cuyas entradas no llevan fecha. Lo que no cabe en un enlace se reparte en varios, hasta cinco por vez.
- **Caducidad** de una hora, un día o una semana, y opción de **un solo uso** (se destruye la primera vez que se abre).
- **El enlace se enseña una vez.** El servidor guarda lo necesario para cancelarlo (borrarlo del servicio), pero no la clave ni el enlace.
- Solo se puede usar desde el panel. La app del móvil y el puerto privado no llegan a estas rutas (`/panel/api/shares`).

## Metadatos

Cuando termina de llegar un archivo, de un móvil o subido desde el explorador del panel, y antes de que aparezca en la carpeta, el servidor le quita los metadatos (`src/strip/`). Se enciende y se apaga en el panel, en Móviles → Metadatos; viene encendido.

- **Nada se decodifica ni se vuelve a comprimir.** La imagen, el sonido y el texto quedan byte a byte como llegaron. En vídeo, HEIC y PDF ni siquiera se mueve nada de sitio: lo que es metadato se tacha donde está.
- **Fotos** (JPEG, PNG, WebP, GIF, HEIC, AVIF): se van EXIF, XMP, IPTC, comentarios, miniaturas y lo que haya detrás del final de la imagen. Se conservan el perfil de color y la orientación, para que la foto no salga tumbada.
- **Vídeo y audio** (MP4, MOV, M4A, 3GP, MP3, AAC, FLAC, Ogg Opus y Vorbis, WAV): se van las etiquetas, la ubicación, las carátulas, las fechas de creación y las pistas de metadatos.
- **Documentos** (PDF, Word, Excel, PowerPoint, OpenDocument): se van título, autor, programa, fechas y XMP. No se tocan los nombres que haya dentro del propio documento (comentarios, control de cambios).
- **Lo demás** se guarda tal cual, y el explorador lo marca como «Con metadatos». Lo mismo si el archivo está cifrado, dañado, o es más grande de lo que cabe en memoria (fotos de más de 64 MiB, PDF de más de 32 MiB).
- En una foto «Ultra HDR» o «en movimiento», el mapa de ganancia y el vídeo que van pegados detrás de la imagen se pierden: queda la foto normal.
- Lo que se sube desde el explorador se apunta como recibido de «Navegador», para poder marcar lo que no se pudo limpiar. Lo que se copia a la carpeta por otro camino (Files de Umbrel, una carpeta compartida) no pasa por aquí.
