# osint-tool

Herramienta OSINT modular en Python. Solo usa **fuentes públicas y gratuitas** (sin API keys).

> ⚠️ Úsala únicamente sobre objetivos que tengas permiso para investigar: tú mismo, tus dominios,
> laboratorios, CTFs o encargos autorizados.

## Instalación

```powershell
cd osint-tool
.\.venv\Scripts\Activate.ps1      # activa el entorno virtual
pip install -e .                  # (ya hecho) instala el comando `osint`
```

## Interfaz web

```powershell
osint ui          # arranca la interfaz y la abre en el navegador (http://127.0.0.1:8765)
osint shortcut    # crea el acceso directo «OSINT Tool» en el escritorio
```

El acceso directo arranca el servidor sin ventana (si ya está en marcha, solo abre el navegador).
Se apaga desde **Ajustes → Apagar servidor**.

- **Nueva investigación**: modo *Objetivo* (detecta el tipo automáticamente) o *Huella digital*
  (nombre, emails, usernames, dominios, teléfonos y ficheros a la vez). Antes de lanzar ves el plan
  de módulos y puedes desmarcar los que no quieras.
- **Resultados en vivo**, filtros por severidad/módulo, búsqueda de texto, secciones plegables y
  botón ⤷ para **pivotar** (investigar con un clic cualquier email, dominio o IP encontrado).
- **Historial** guardado en `~\.osint-tool\history.db`: abrir, repetir, borrar, exportar HTML/JSON.
- **Herramientas**: explorador de la GHDB (con `site:` y buscador a elegir) y listado de plataformas.
- **Ajustes**: API keys, actualización de WhatsMyName y GHDB, apagado del servidor.
- Los ficheros subidos para revisar metadatos se **borran** nada más analizarlos.

Seguridad: solo escucha en `127.0.0.1`, comprueba la cabecera Host (anti DNS rebinding), exige un
token aleatorio por arranque en toda la API y usa una CSP estricta sin recursos externos.
Así, ninguna web que visites puede lanzar escaneos ni leer tu historial o tus keys.

## Uso (línea de comandos)

```powershell
osint footprint -n "Nombre Apellido" -e yo@gmail.com -u miusuario -d midominio.com   # huella digital completa
osint domain midominio.com        # DNS, SPF/DMARC, RDAP, subdominios, AXFR, Wayback + análisis web
osint ip 1.2.3.4                  # geo, ASN, PTR, puertos y CVEs (Shodan InternetDB)
osint username miusuario          # ~620 plataformas (lista propia + WhatsMyName), ~30 s
osint username miusuario --quick  # solo la lista curada (~35 plataformas)
osint update-sites                # actualiza la lista de WhatsMyName
osint company "Nombre Empresa"    # registro oficial francés (nombre, SIREN o SIRET)
osint company -p "Nombre Apellido"   # ¿en qué empresas aparece como directivo?
osint email yo@gmail.com --pivot  # MX, Gravatar, filtraciones (XposedOrNot) + username derivado
osint web https://midominio.com   # cabeceras de seguridad, tecnologías, TLS, robots, security.txt
osint phone "+34 600 000 000"     # país, operador, tipo de línea, búsquedas sugeridas
osint meta C:\ruta\a\fotos         # EXIF/GPS de imágenes, PDFs y Office (fichero o carpeta)
osint dorks "Nombre Apellido"     # dorks curados (dominio/email/username/nombre/teléfono)
osint dorks midominio.com --ghdb  # + Google Hacking Database (9 categorías, 15 por categoría)
osint dorks midominio.com --ghdb -c password -c login -l 30   # categorías concretas
osint dorks midominio.com --ghdb -s wordpress                  # filtrar la GHDB por palabra
osint dorks yo@gmail.com -E ddg   # usar DuckDuckGo (o bing) en vez de Google
osint update-dorks                # descarga/actualiza la GHDB (~8.000 dorks)
osint ghdb-cats                   # categorías de la GHDB
osint sites                       # plataformas que comprueba `username`
```

Opciones comunes: `--no-report`, `--format html,json`, `-v` (detalle completo).
Los informes se guardan en `reports/` (HTML con filtro por severidad + JSON).

## Modo inteligente

- **Datos de perfiles**: de cada cuenta encontrada se extraen los datos públicos (nombre, ubicación,
  bio, foto, web, empresa, cuentas enlazadas) de GitHub, GitLab, Steam, Chess.com, Lichess, Duolingo,
  Keybase, Mastodon, Bluesky, Docker Hub, Dev.to, Hacker News y metadatos de otras páginas.
- **Desde un email**: nombre real y cuentas por los commits públicos de GitHub (sin token), Gravatar…
- **Ficha de la persona**: nombres, cuentas, ubicaciones, emails, usernames, webs, fotos y bios, con
  el número de fuentes que coinciden en cada dato.
- **Pivotado automático** (`--depth 1` por defecto): investiga los emails, usernames y webs nuevos que
  aparecen en los perfiles.

## Búsqueda automática (SearXNG)

Con [SearXNG](https://github.com/searxng/searxng) en Docker, los dorks se ejecutan solos y se muestran
los resultados (las búsquedas sin resultados se ocultan). Solo escucha en `127.0.0.1:8888`.

```powershell
osint searx setup                 # crea la configuración y arranca el contenedor
osint footprint -e yo@gmail.com --run    # ejecuta los dorks y muestra resultados
osint dorks miusuario --run
```

También desde la web: **Ajustes → Búsqueda automática → Instalar y arrancar**.

## API keys opcionales

Sin ninguna key la herramienta funciona completa. Si añades alguna, los módulos `domain`, `ip`
y `email` se enriquecen automáticamente con ese servicio.

```powershell
osint config              # servicios disponibles, qué aportan, plan gratuito y enlace de registro
osint config set shodan   # te pide la key de forma oculta (no queda en el historial)
osint config unset shodan
```

| Servicio | Aporta | Gratis |
|---|---|---|
| Shodan | IP: servicios, banners, versiones, SO, CVEs | Sí (limitado) |
| VirusTotal | Dominio/IP: reputación, detecciones, subdominios | Sí (4/min) |
| LeakIX | Dominio/IP: servicios expuestos y fugas | Sí |
| Hunter.io | Dominio: emails de empleados · Email: dónde está publicado | Sí (25/mes) |
| SecurityTrails | Dominio: subdominios históricos | Sí (50/mes) |
| Have I Been Pwned | Email: filtraciones detalladas y pastes | No |
| GitHub (token) | Dominio: menciones en código · Email: commits con ese email | Sí |

Las keys se guardan en `~\.osint-tool\config.toml` (fuera del repositorio) o en variables de
entorno `OSINT_SHODAN`, `OSINT_VIRUSTOTAL`… (la variable de entorno tiene prioridad).

## Tests

```powershell
python -m pytest -q   # integraciones probadas con respuestas simuladas, sin red ni keys
```

## Arquitectura

```
osint/
├── cli.py              # comandos (Typer + Rich)
├── core/
│   ├── models.py       # Finding / ModuleResult (formato común)
│   ├── runner.py       # ejecuta módulos en paralelo (asyncio + httpx)
│   ├── http.py         # cliente HTTP compartido
│   ├── dnsutil.py      # resolver DNS
│   └── report.py       # informes JSON / HTML
├── modules/            # cada módulo: async def run(target, client) -> ModuleResult
├── data/sites.json     # plataformas para usernames (fácil de ampliar)
└── templates/          # plantilla del informe HTML
```

El núcleo no depende de la CLI, así que la futura interfaz web (FastAPI) podrá reutilizar
`run_jobs()` y `build_payload()` directamente.

### Añadir una plataforma de usernames
Edita `osint/data/sites.json`. Tipos de comprobación: `status`, `absent_text`, `present_text`, `json`.

### Fuentes utilizadas
DNS público, rdap.org, crt.sh, CertSpotter, HackerTarget, Wayback Machine CDX, Shodan InternetDB,
ip-api.com, Gravatar, XposedOrNot, libphonenumber (offline),
recherche-entreprises.api.gouv.fr (registro de empresas francés).

Dorks: plantillas propias en `osint/data/dorks.json` (fáciles de ampliar) y la
[Google Hacking Database](https://www.exploit-db.com/google-hacking-database) de Exploit-DB/OffSec,
descargada de su repositorio oficial a `osint/data/ghdb.json` (no se incluye en el repositorio).
La herramienta solo genera los enlaces: no lanza las búsquedas (Google prohíbe el scraping).

Plataformas de usernames: además de la lista propia, se usa
[WhatsMyName](https://github.com/WebBreacher/WhatsMyName) (Micah Hoffman y colaboradores,
licencia CC BY-SA 4.0). Se descarga en `osint/data/wmn-data.json` y no se incluye en el repositorio.
Se omiten las plataformas NSFW y las que tienen captcha/Cloudflare, y se detectan las páginas de
reto anti-bot para evitar falsos positivos.

## Umbrel

La app se publica en la tienda de la comunidad (carpeta `ismaeloul-osint/` del repositorio de la
tienda). La imagen se construye con el `Dockerfile` de esta carpeta: los tests se ejecutan dentro
del build, las listas públicas (WhatsMyName y GHDB) vienen incluidas y la app corre como 1000:1000.

Variables de entorno del contenedor: `OSINT_HOME` (datos), `OSINT_CONTAINER=1`, `OSINT_WEB_HOST`,
`OSINT_ALLOWED_HOSTS`, `OSINT_TRUSTED_PEERS=auto` (solo la pasarela de Umbrel), `OSINT_PROXY_HOST`
y `OSINT_SEARXNG` (SearXNG del mismo paquete).
