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
