"""Búsquedas web automáticas a través de una instancia local de SearXNG (metabuscador libre).

SearXNG corre en Docker en tu PC (solo en 127.0.0.1) y consulta Google, Bing, DuckDuckGo,
Brave, etc. por ti. Así los dorks se ejecutan solos y ves los resultados en vez de enlaces.
"""
from __future__ import annotations

import asyncio
import os
import re
import secrets
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlparse

import httpx

from osint.core.config import CONFIG_DIR, in_container

SEARX_DIR = CONFIG_DIR / "searxng"
CONTAINER = "osint-searxng"
IMAGE = "searxng/searxng:latest"
PORT = 8888

SETTINGS = """# Configuración de SearXNG para osint-tool (generada automáticamente)
use_default_settings: true
general:
  instance_name: "osint-tool"
server:
  secret_key: "{secret}"
  limiter: false          # instancia privada: sin limitador
  public_instance: false
  image_proxy: false
search:
  safe_search: 0
  formats:
    - html
    - json
  # Por defecto SearXNG aparca un buscador hasta 1 día si pide captcha o deniega el acceso
  suspended_times:
    SearxEngineAccessDenied: 1800
    SearxEngineCaptcha: 1800
    SearxEngineTooManyRequests: 600
    cf_SearxEngineCaptcha: 1800
    cf_SearxEngineAccessDenied: 1800
    recaptcha_SearxEngineCaptcha: 1800
outgoing:
  request_timeout: 6.0
ui:
  default_locale: es
# Varios buscadores: si uno pide captcha o limita, los demás siguen respondiendo
engines:
  - name: google
    disabled: false
  - name: bing
    disabled: false
  - name: brave
    disabled: false
  - name: duckduckgo
    disabled: false
  - name: duckduckgo web
    disabled: false
  - name: yahoo
    disabled: false
  - name: qwant
    disabled: false
  - name: yep
    disabled: false
  - name: gmx
    disabled: false
  - name: mwmbl
    disabled: false
  # Google CSE devuelve anuncios y enlaces de redirección sin dominio (http:///go/v1/...)
  - name: google cse
    disabled: true
"""


def searx_url() -> str:
    return os.environ.get("OSINT_SEARXNG", f"http://127.0.0.1:{PORT}").rstrip("/")


async def available(client: httpx.AsyncClient) -> bool:
    try:
        r = await client.get(f"{searx_url()}/healthz", timeout=3)
        return r.status_code == 200
    except httpx.HTTPError:
        return False


_SITE = re.compile(r"(?<![\w-])(-?)site:([^\s()\"]+)", re.I)
_FILETYPE = re.compile(r"(?<![\w-])(?:filetype|ext):(\w+)", re.I)


def operators_match(query: str, url: str) -> bool:
    """Comprueba en local los operadores site:, -site: y filetype:/ext: de la consulta.
    Algunos buscadores (p. ej. Bing a través de SearXNG) los ignoran y devuelven cualquier cosa."""
    p = urlparse(url)
    host = (p.hostname or "").lower().removeprefix("www.")
    where = host + p.path.lower()
    include, exclude = [], []
    for neg, site in _SITE.findall(query):
        site = site.lower().removeprefix("*.").removeprefix("www.").rstrip("/")
        (exclude if neg else include).append(site)

    def hit(site: str) -> bool:
        return where == site or where.startswith(site + "/") or host.endswith("." + site.split("/")[0]) \
            and ("/" not in site or where.split("/", 1)[-1].startswith(site.split("/", 1)[1]))

    if any(hit(s) for s in exclude):
        return False
    if include and not any(hit(s) for s in include):
        return False
    types = {t.lower() for t in _FILETYPE.findall(query)}
    if types and not any(p.path.lower().endswith("." + t) for t in types):
        return False
    return True


class SearchBlocked(Exception):
    """Los buscadores han bloqueado temporalmente las búsquedas automáticas (captcha, límites...)."""


MIN_INTERVAL = 1.3  # segundos entre búsquedas, para TODA la herramienta (varios módulos a la vez)
_throttles: dict[int, tuple[asyncio.Lock, list[float]]] = {}


async def _throttle() -> None:
    loop = asyncio.get_running_loop()
    lock, last = _throttles.setdefault(id(loop), (asyncio.Lock(), [0.0]))
    async with lock:
        wait = last[0] + MIN_INTERVAL - loop.time()
        if wait > 0:
            await asyncio.sleep(wait)
        last[0] = loop.time()


async def search(client: httpx.AsyncClient, query: str, max_results: int = 8) -> list[dict]:
    await _throttle()
    r = await client.get(f"{searx_url()}/search", params={"q": query, "format": "json", "safesearch": 0},
                         timeout=30)
    r.raise_for_status()
    data = r.json()
    if not data.get("results") and data.get("unresponsive_engines"):
        raise SearchBlocked(", ".join(f"{e[0]} ({e[1]})" for e in data["unresponsive_engines"]))
    out, seen = [], set()
    for item in data.get("results", []):
        url = item.get("url")
        if not url or url in seen:
            continue
        host = urlparse(url).hostname
        if not host or "." not in host:  # anuncios/redirecciones rotas (p. ej. http:///go/v1/...)
            continue
        if not operators_match(query, url):
            continue
        seen.add(url)
        out.append({"title": (item.get("title") or url).strip()[:150], "url": url,
                    "snippet": " ".join((item.get("content") or "").split())[:240],
                    "engines": item.get("engines") or []})
        if len(out) >= max_results:
            break
    return out


# --------------------------------------------------------------------------- Docker
def docker_path() -> str | None:
    found = shutil.which("docker")
    if found:
        return found
    default = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Docker/Docker/resources/bin/docker.exe"
    return str(default) if default.exists() else None


def _docker(*args: str, timeout: int = 600) -> subprocess.CompletedProcess:
    exe = docker_path()
    if not exe:
        raise RuntimeError("Docker no está instalado")
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    return subprocess.run([exe, *args], capture_output=True, text=True, timeout=timeout, creationflags=flags)


def status() -> dict:
    info = {"docker_installed": bool(docker_path()), "docker_running": False, "container": None, "url": searx_url(),
            # En Umbrel SearXNG va en el mismo paquete: lo arranca y lo para Umbrel, no esta app
            "managed": in_container()}
    if info["managed"] or not info["docker_installed"]:
        return info
    try:
        info["docker_running"] = _docker("info", "--format", "{{.ServerVersion}}", timeout=20).returncode == 0
        if info["docker_running"]:
            r = _docker("ps", "-a", "--filter", f"name=^{CONTAINER}$", "--format", "{{.Status}}", timeout=20)
            info["container"] = r.stdout.strip() or None
    except (subprocess.TimeoutExpired, RuntimeError):
        pass
    return info


def setup() -> str:
    """Crea la configuración y arranca el contenedor (descarga la imagen la primera vez)."""
    st = status()
    if not st["docker_installed"]:
        raise RuntimeError("Docker no está instalado")
    if not st["docker_running"]:
        raise RuntimeError("Docker no está en marcha: abre Docker Desktop y espera a que arranque")
    SEARX_DIR.mkdir(parents=True, exist_ok=True)
    settings = SEARX_DIR / "settings.yml"
    if settings.exists():  # conservar la clave secreta, actualizar el resto de la configuración
        import re
        m = re.search(r'secret_key:\s*"([0-9a-f]+)"', settings.read_text(encoding="utf-8"))
        secret = m.group(1) if m else secrets.token_hex(32)
    else:
        secret = secrets.token_hex(32)
    new = SETTINGS.format(secret=secret)
    changed = not settings.exists() or settings.read_text(encoding="utf-8") != new
    settings.write_text(new, encoding="utf-8")
    if st["container"] and changed:
        _docker("restart", CONTAINER, timeout=120)  # aplicar la nueva configuración
    if st["container"]:
        r = _docker("start", CONTAINER)
    else:
        r = _docker("run", "-d", "--name", CONTAINER, "--restart", "unless-stopped",
                    "-p", f"127.0.0.1:{PORT}:8080",          # solo accesible desde este PC
                    "-v", f"{SEARX_DIR}:/etc/searxng", IMAGE)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or r.stdout.strip())
    return r.stdout.strip()


def stop() -> None:
    _docker("stop", CONTAINER, timeout=60)
