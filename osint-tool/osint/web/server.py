"""Interfaz web (FastAPI). Solo escucha en 127.0.0.1.

Seguridad:
  * Comprobación de la cabecera Host -> bloquea ataques de DNS rebinding.
  * Token aleatorio por arranque, inyectado en la página y exigido en toda la API ->
    otra web abierta en tu navegador no puede lanzar escaneos ni leer el historial/keys.
"""
from __future__ import annotations

import asyncio
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from osint import __version__
from osint.core import config
from osint.core import search as search_mod
from osint.core.http import make_client
from osint.core.plans import KIND_LABELS, Job, detect, footprint_jobs, target_jobs, validate
from osint.core.report import build_payload, render_html, render_json
from osint.core.correlate import build_card
from osint.core.runner import run_investigation
from osint.integrations import SERVICES
from osint.modules import ghdb as ghdb_mod
from osint.modules import username as username_mod
from osint.modules.dorks import ENGINES
from osint.web.peers import from_env as peers_from_env
from osint.web.store import Store

STATIC = Path(__file__).resolve().parent / "static"
UPLOADS = config.CONFIG_DIR / "uploads"
MAX_UPLOAD = 50 * 1024 * 1024

TOKEN = secrets.token_urlsafe(32)
BOOT_ID = secrets.token_hex(4)  # público: permite a la página saber que el servidor se ha reiniciado
PORT = int(os.environ.get("OSINT_WEB_PORT", "8765"))
# En el PC: solo 127.0.0.1/localhost (anti DNS rebinding). En Umbrel la cabecera Host la pone la
# pasarela (umbrel.local:7790, la IP...), así que se acepta cualquiera y la puerta la guardan
# el login de Umbrel y PEERS (solo se admiten conexiones de la pasarela).
_hosts = os.environ.get("OSINT_ALLOWED_HOSTS", "").strip()
ALLOWED_HOSTS = None if _hosts == "*" else (
    {h.strip() for h in _hosts.split(",") if h.strip()} or {f"127.0.0.1:{PORT}", f"localhost:{PORT}"})
PEERS = peers_from_env()

app = FastAPI(title="osint-tool", docs_url=None, redoc_url=None, openapi_url=None)
store = Store()
RUNNING: dict[int, asyncio.Task] = {}


@app.middleware("http")
async def security(request: Request, call_next):
    path = request.url.path
    if path != "/api/ping" and not PEERS.allows(request.client.host if request.client else None):
        return JSONResponse({"detail": "Conexión no permitida: entra por el panel de Umbrel"}, status_code=403)
    if ALLOWED_HOSTS is not None and request.headers.get("host") not in ALLOWED_HOSTS:
        return JSONResponse({"detail": "Host no permitido"}, status_code=403)
    if path.startswith("/api/") and path != "/api/ping":
        token = request.headers.get("x-osint-token") or request.query_params.get("token")
        if not token or not secrets.compare_digest(token, TOKEN):
            return JSONResponse({"detail": "Token inválido"}, status_code=403)
    response = await call_next(request)
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    if path.startswith("/static"):
        # revalidar siempre: tras una actualización + «Reiniciar» se carga el código nuevo sin Ctrl+F5
        response.headers["Cache-Control"] = "no-cache"
    if path == "/" or path.startswith("/static"):
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' data: https:; style-src 'self'; script-src 'self'; "
            "connect-src 'self'; frame-ancestors 'none'")
    return response


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/", response_class=HTMLResponse)
async def index():
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    return HTMLResponse(html.replace("__OSINT_TOKEN__", TOKEN).replace("__VERSION__", __version__),
                        headers={"Cache-Control": "no-store"})


@app.get("/api/ping")
async def ping():
    return {"app": "osint-tool", "version": __version__, "boot": BOOT_ID}


# --------------------------------------------------------------------------- metadatos
@app.get("/api/meta")
async def meta():
    wmn = username_mod.load_wmn()
    ghdb = ghdb_mod.load_ghdb()
    return {
        "version": __version__,
        "kinds": KIND_LABELS,
        "engines": list(ENGINES),
        "ghdb": {
            "count": len(ghdb),
            "categories": [{"name": c, "es": ghdb_mod.CATEGORY_ES.get(c, c), "count": n,
                            "default": c in ghdb_mod.DEFAULT_CATEGORIES}
                           for c, n in Counter(d["category"] for d in ghdb).most_common()],
        },
        "sites": {"curated": len(username_mod.load_sites()["sites"]), "wmn": len(wmn)},
        "services": _services(),
        "searx": await _searx_available(),
        "container": config.in_container(),  # en Umbrel: sin «Apagar» ni gestión de Docker
    }


async def _searx_available() -> bool:
    async with make_client() as client:
        return await search_mod.available(client)


@app.get("/api/searx")
async def searx_status():
    st = await asyncio.to_thread(search_mod.status)
    st["available"] = await _searx_available()
    return st


@app.post("/api/searx/{action}")
async def searx_action(action: str):
    try:
        if action == "setup":
            await asyncio.to_thread(search_mod.setup)
            for _ in range(40):  # esperar a que SearXNG responda
                if await _searx_available():
                    break
                await asyncio.sleep(1.5)
        elif action == "stop":
            await asyncio.to_thread(search_mod.stop)
        else:
            raise HTTPException(404, "Acción desconocida")
    except RuntimeError as exc:
        raise HTTPException(400, str(exc))
    return await searx_status()


def _services() -> list[dict]:
    out = []
    for s in SERVICES:
        key = config.get_key(s.name)
        out.append({"name": s.name, "title": s.title, "adds": s.adds, "free": s.free, "signup": s.signup,
                    "configured": bool(key), "masked": config.mask(key) if key else None,
                    "source": config.key_source(s.name)})
    return out


@app.get("/api/detect")
async def detect_kind(q: str):
    kind = detect(q)
    return {"kind": kind, "label": KIND_LABELS.get(kind, kind)}


# --------------------------------------------------------------------------- planes
class PlanRequest(BaseModel):
    mode: str  # "target" | "footprint"
    target: str | None = None
    kind: str | None = None
    name: str | None = None
    emails: list[str] = []
    usernames: list[str] = []
    domains: list[str] = []
    phones: list[str] = []
    files: list[str] = []
    pivot: bool = True
    quick: bool = False
    web: bool = True
    ghdb: bool = False
    engine: str = "google"
    search: bool = False  # ejecutar los dorks en SearXNG


@app.post("/api/plan")
async def plan(req: PlanRequest):
    engine = req.engine if req.engine in ENGINES else "google"
    try:
        if req.mode == "target":
            if not req.target or not req.target.strip():
                raise ValueError("Escribe un objetivo")
            jobs = target_jobs(req.target, req.kind or None, web=req.web, pivot=req.pivot,
                               quick=req.quick, ghdb=req.ghdb, engine=engine, search=req.search)
        elif req.mode == "footprint":
            jobs = footprint_jobs(name=req.name, emails=req.emails, usernames=req.usernames,
                                  domains=req.domains, phones=req.phones, files=req.files,
                                  pivot=req.pivot, quick=req.quick, ghdb=req.ghdb, engine=engine,
                                  search=req.search)
        else:
            raise ValueError("Modo desconocido")
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if not jobs:
        raise HTTPException(400, "Rellena al menos un campo")
    return {"jobs": [j.to_dict() for j in jobs]}


# --------------------------------------------------------------------------- subidas
def _resolve_files(items: list[str]) -> list[str]:
    """Los ficheros pueden ser 'upload:<id>' (subidos desde la web) o rutas locales."""
    out = []
    for item in items:
        if item.startswith("upload:"):
            uid = item.removeprefix("upload:")
            if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", uid):
                raise ValueError("Subida no válida")
            folder = UPLOADS / uid
            if not folder.is_dir():
                raise ValueError("La subida ya no existe")
            out.append(str(folder))
        elif item.strip():
            out.append(item.strip())
    return out


@app.post("/api/uploads")
async def upload(files: list[UploadFile] = File(...)):
    uid = secrets.token_urlsafe(12)
    folder = UPLOADS / uid
    folder.mkdir(parents=True, exist_ok=True)
    saved = []
    for f in files:
        name = re.sub(r"[^\w.\- ]", "_", Path(f.filename or "fichero").name)[:120] or "fichero"
        data = await f.read(MAX_UPLOAD + 1)
        if len(data) > MAX_UPLOAD:
            shutil.rmtree(folder, ignore_errors=True)
            raise HTTPException(413, f"{name} supera 50 MB")
        (folder / name).write_bytes(data)
        saved.append(name)
    return {"id": f"upload:{uid}", "files": saved}


# --------------------------------------------------------------------------- investigaciones
class InvestigationRequest(BaseModel):
    title: str
    jobs: list[dict[str, Any]]
    depth: int = 1  # niveles de pivotado automático (0 = desactivado)


@app.post("/api/investigations")
async def create(req: InvestigationRequest):
    try:
        jobs = [validate(j) for j in req.jobs]
        for j in jobs:
            if j.module == "metadata":
                j.target = _resolve_files([j.target])[0]
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if not jobs:
        raise HTTPException(400, "No hay módulos que ejecutar")
    if len(jobs) > 100:
        raise HTTPException(400, "Demasiados módulos (máx. 100)")
    for j, raw in zip(jobs, req.jobs):
        j.origin = (str(raw.get("origin"))[:200] or None) if raw.get("origin") else None
    inv_id = store.create(req.title.strip()[:200] or "Investigación", [j.to_dict() for j in jobs])
    RUNNING[inv_id] = asyncio.create_task(_execute(inv_id, jobs, max(0, min(req.depth, 2))))
    return {"id": inv_id}


async def _execute(inv_id: int, jobs: list[Job], depth: int = 1) -> None:
    status = "done"

    def on_result(i: int, result) -> None:
        d = result.to_dict()
        if result.module == "metadata" and str(UPLOADS) in result.target:
            d["target"] = "fichero(s) subido(s)"
        store.set_result(inv_id, i, d)

    try:
        await run_investigation(jobs, depth=depth, on_result=on_result,
                                on_jobs_added=lambda new: store.add_jobs(inv_id, [j.to_dict() for j in new]))
    except asyncio.CancelledError:
        status = "cancelled"
    except Exception:
        status = "error"
    finally:
        store.finish(inv_id, status)
        RUNNING.pop(inv_id, None)
        for j in jobs:  # las subidas se borran tras analizarlas
            if j.module == "metadata" and j.target.startswith(str(UPLOADS)):
                shutil.rmtree(j.target, ignore_errors=True)


@app.get("/api/investigations")
async def list_investigations():
    return store.list()


@app.get("/api/investigations/{inv_id}")
async def get_investigation(inv_id: int):
    inv = store.get(inv_id)
    if not inv:
        raise HTTPException(404, "No existe")
    inv["card"] = build_card(inv["results"])
    return inv


@app.post("/api/investigations/{inv_id}/cancel")
async def cancel(inv_id: int):
    task = RUNNING.get(inv_id)
    if task:
        task.cancel()
    return {"ok": bool(task)}


@app.post("/api/investigations/{inv_id}/rerun")
async def rerun(inv_id: int):
    inv = store.get(inv_id)
    if not inv:
        raise HTTPException(404, "No existe")
    if any(j["module"] == "metadata" and str(UPLOADS) in j["target"] for j in inv["jobs"]):
        raise HTTPException(400, "Los ficheros subidos se borraron tras el análisis: vuelve a subirlos")
    return await create(InvestigationRequest(title=inv["title"], jobs=inv["jobs"]))


@app.delete("/api/investigations/{inv_id}")
async def delete(inv_id: int):
    if inv_id in RUNNING:
        RUNNING[inv_id].cancel()
    if not store.delete(inv_id):
        raise HTTPException(404, "No existe")
    return {"ok": True}


@app.get("/api/investigations/{inv_id}/report.{fmt}")
async def report(inv_id: int, fmt: str):
    inv = store.get(inv_id)
    if not inv:
        raise HTTPException(404, "No existe")
    payload = build_payload([r for r in inv["results"] if r], inv["title"], inv["created"])
    name = re.sub(r"[^\w.-]+", "_", inv["title"])[:60]
    if fmt == "html":
        return Response(render_html(payload), media_type="text/html; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{name}.html"'})
    if fmt == "json":
        return Response(render_json(payload), media_type="application/json",
                        headers={"Content-Disposition": f'attachment; filename="{name}.json"'})
    raise HTTPException(400, "Formato no válido")


# --------------------------------------------------------------------------- ajustes
class KeyRequest(BaseModel):
    key: str


@app.get("/api/services")
async def services():
    return _services()


@app.put("/api/services/{name}")
async def set_service_key(name: str, req: KeyRequest):
    if name not in {s.name for s in SERVICES}:
        raise HTTPException(404, "Servicio desconocido")
    if not req.key.strip() or len(req.key) > 500:
        raise HTTPException(400, "Key vacía o demasiado larga")
    config.set_key(name, req.key)
    return _services()


@app.delete("/api/services/{name}")
async def unset_service_key(name: str):
    config.unset_key(name)
    return _services()


@app.post("/api/update/{what}")
async def update_lists(what: str):
    async with make_client() as client:
        try:
            if what == "wmn":
                n = await username_mod.update_wmn(client)
            elif what == "ghdb":
                n = await ghdb_mod.update_ghdb(client)
            else:
                raise HTTPException(404, "Lista desconocida")
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(502, f"No se pudo descargar: {exc}")
    return {"count": n}


# --------------------------------------------------------------------------- herramientas
@app.get("/api/sites")
async def sites():
    data = username_mod.load_sites()
    return {
        "curated": [{"name": s["name"], "category": s["category"], "url": s["url"]} for s in data["sites"]],
        "wmn": [{"name": s["name"], "category": s.get("cat"), "url": s.get("uri_pretty") or s["uri_check"],
                 "protection": s.get("protection")} for s in username_mod.load_wmn()],
        "manual": data["manual"],
    }


@app.get("/api/ghdb")
async def ghdb_search(q: str = "", category: str = "", limit: int = 100):
    dorks = ghdb_mod.load_ghdb()
    ql = q.lower()
    out = [d for d in sorted(dorks, key=lambda x: x["date"], reverse=True)
           if (not category or d["category"] == category)
           and (not ql or ql in d["query"].lower() or ql in d["desc"].lower())]
    return {"total": len(out), "items": out[:max(1, min(limit, 500))]}


SERVER = None  # uvicorn.Server, lo asigna `osint ui` para poder apagar de forma ordenada


def _stop_soon() -> None:
    def stop():
        if SERVER is not None:
            SERVER.should_exit = True
        else:
            os.kill(os.getpid(), signal.SIGINT)
    asyncio.get_running_loop().call_later(0.5, stop)


@app.post("/api/shutdown")
async def shutdown():
    if config.in_container():
        raise HTTPException(400, "En Umbrel la app se para desde el panel de Umbrel")
    _stop_soon()
    return {"ok": True}


@app.post("/api/restart")
async def restart():
    """Lanza un servidor nuevo (que espera a que este libere el puerto) y apaga el actual.
    Sirve para cargar el código actualizado sin cerrar y reabrir a mano."""
    if config.in_container():
        _stop_soon()  # Docker (restart: unless-stopped) vuelve a arrancar el contenedor
        return {"ok": True}
    exe = Path(sys.executable)
    pythonw = exe.with_name("pythonw.exe")
    if sys.platform == "win32" and pythonw.exists():
        exe = pythonw  # sin ventana de consola
    cmd = [str(exe), "-m", "osint", "ui", "--no-browser", "--wait", "--port", str(PORT)]
    flags = 0
    if sys.platform == "win32":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(cmd, cwd=Path(__file__).resolve().parents[2], creationflags=flags, close_fds=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    _stop_soon()
    return {"ok": True}
