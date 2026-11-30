"""Busca un nombre de usuario en cientos de plataformas.

Fuentes de plataformas:
  * data/sites.json      -> lista propia y curada (tiene prioridad)
  * data/wmn-data.json   -> lista de WhatsMyName (https://github.com/WebBreacher/WhatsMyName,
                            licencia CC BY-SA 4.0). Se descarga con `osint update-sites`
                            o automáticamente la primera vez.
"""
from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

import httpx

from osint.core.config import cache_path, data_path
from osint.core.models import ModuleResult
from osint.modules.profiles import extract

DATA_DIR = Path(__file__).resolve().parent.parent / "data"
SITES_FILE = DATA_DIR / "sites.json"
WMN_NAME = "wmn-data.json"
WMN_URL = "https://raw.githubusercontent.com/WebBreacher/WhatsMyName/main/wmn-data.json"

VALID_USERNAME = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
# Protecciones anti-bot que hacen inútil la comprobación automática
SKIP_PROTECTION = {"captcha", "cloudflare", "anubis", "ddos-guard"}
SKIP_CATEGORIES = {"xx NSFW xx"}
# Páginas de reto anti-bot que responden 200 y provocarían falsos positivos
CHALLENGE_RE = re.compile(
    r"<title[^>]*>[^<]*(client challenge|just a moment|attention required|no eres un robot|"
    r"not a robot|are you a robot|captcha|access denied|ddos-guard|checking your browser)",
    re.I,
)


def _is_challenge(r: httpx.Response) -> bool:
    return CHALLENGE_RE.search(r.text[:20000]) is not None


def load_sites() -> dict:
    return json.loads(SITES_FILE.read_text(encoding="utf-8"))


def _key(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


async def update_wmn(client: httpx.AsyncClient) -> int:
    r = await client.get(WMN_URL, timeout=60)
    r.raise_for_status()
    data = r.json()
    if not isinstance(data.get("sites"), list):
        raise ValueError("Formato inesperado de wmn-data.json")
    target = cache_path(WMN_NAME)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return len(data["sites"])


def load_wmn() -> list[dict]:
    path = data_path(WMN_NAME)
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf-8")).get("sites", [])


# --------------------------------------------------------------------------- lista propia
async def _check_curated(site: dict, username: str, client, sem) -> tuple[str, str]:
    probe = site.get("probe", site["url"]).format(quote(username))
    async with sem:
        try:
            r = await client.get(probe, timeout=15)
        except httpx.HTTPError as exc:
            return "unknown", exc.__class__.__name__

    if r.status_code in (401, 403, 429, 503) or r.status_code >= 500:
        return "unknown", f"HTTP {r.status_code}"
    if _is_challenge(r):
        return "unknown", "reto anti-bot"
    kind = site.get("check", "status")
    if kind == "status":
        found = r.status_code == 200
    elif kind == "absent_text":
        found = r.status_code == 200 and site["text"] not in r.text
    elif kind == "present_text":
        found = site["text"] in r.text
    elif kind == "json":
        try:
            data = r.json()
        except ValueError:
            return "unknown", "respuesta no JSON"
        key = site.get("key")
        value = data.get(key) if key and isinstance(data, dict) else data
        found = r.status_code == 200 and bool(value)
    else:
        return "unknown", f"check desconocido: {kind}"
    return ("found" if found else "not_found"), f"HTTP {r.status_code}"


# --------------------------------------------------------------------------- WhatsMyName
async def _check_wmn(site: dict, username: str, client, sem) -> tuple[str, str]:
    account = username
    for ch in site.get("strip_bad_char", ""):
        account = account.replace(ch, "")
    url = site["uri_check"].replace("{account}", quote(account))
    headers = site.get("headers") or {}
    async with sem:
        try:
            if site.get("post_body"):
                r = await client.post(url, content=site["post_body"].replace("{account}", account),
                                      headers=headers, timeout=12)
            else:
                r = await client.get(url, headers=headers, timeout=12)
        except httpx.HTTPError as exc:
            return "unknown", exc.__class__.__name__

    text = r.text
    if _is_challenge(r):
        return "unknown", "reto anti-bot"
    if r.status_code == site.get("e_code") and site.get("e_string", "") in text:
        return "found", f"HTTP {r.status_code}"
    if r.status_code == site.get("m_code") or (site.get("m_string") and site["m_string"] in text):
        return "not_found", f"HTTP {r.status_code}"
    if r.status_code == 404:
        return "not_found", "HTTP 404"
    return "unknown", f"HTTP {r.status_code} (respuesta inesperada)"


# --------------------------------------------------------------------------- módulo
async def run(target: str, client, full: bool = True) -> ModuleResult:
    username = target.strip().lstrip("@")
    res = ModuleResult("username", username)
    if not VALID_USERNAME.match(username):
        res.error("validación", "El username solo puede tener letras, números, '.', '_' y '-'")
        return res

    data = load_sites()
    curated = [s for s in data["sites"] if re.match(s.get("regex", ".*"), username)]
    jobs = [("curated", s["name"], s["category"], s["url"].format(quote(username)), s) for s in curated]

    skipped = 0
    if full:
        if not data_path(WMN_NAME).exists():
            try:
                await update_wmn(client)
            except Exception as exc:
                res.error("WhatsMyName", f"no se pudo descargar la lista ({exc})")
        seen = {_key(s["name"]) for s in curated}
        for s in load_wmn():
            if _key(s["name"]) in seen or s.get("cat") in SKIP_CATEGORIES or s.get("valid") is False:
                continue
            if SKIP_PROTECTION & set(s.get("protection") or []):
                skipped += 1
                continue
            seen.add(_key(s["name"]))
            pretty = (s.get("uri_pretty") or s["uri_check"]).replace("{account}", quote(username))
            jobs.append(("wmn", s["name"], s.get("cat", "?"), pretty, s))

    sem = asyncio.Semaphore(25)
    results = await asyncio.gather(*(
        (_check_curated if kind == "curated" else _check_wmn)(site, username, client, sem)
        for kind, _, _, _, site in jobs
    ))

    found, unknown, found_urls = [], [], {}
    for (kind, name, cat, url, _), (state, detail) in zip(jobs, results):
        if state == "found":
            found.append(name)
            found_urls[name] = url
            res.add("Perfiles", f"Cuenta encontrada en {name}", url, severity="low",
                    source=f"{cat} · {'curada' if kind == 'curated' else 'WhatsMyName'}", url=url)
        elif state == "unknown":
            unknown.append(name)

    await _profiles(username, found_urls, res, client)

    res.add("Resumen", f"{len(found)} perfiles encontrados de {len(jobs)} plataformas comprobadas",
            sorted(found) or "ninguno", source="username")
    if unknown:
        res.add("Resumen", f"{len(unknown)} plataformas no se pudieron verificar (bloqueos/rate-limit)",
                sorted(unknown), source="username")
    if skipped:
        res.add("Resumen", f"{skipped} plataformas omitidas por protección anti-bot (captcha/Cloudflare)",
                source="WhatsMyName")
    await _protected(username, data["manual"], res, client)
    if full and found:
        res.add("Aviso", "Los resultados de WhatsMyName pueden incluir falsos positivos: verifica cada perfil",
                source="username")
    return res


# --------------------------------------------------------------------------- plataformas protegidas
def profile_matcher(template: str, username: str):
    """A partir de 'https://www.instagram.com/{}/' devuelve (host, función que dice si una URL es ESE perfil)."""
    p = urlparse(template)
    host = (p.hostname or "").removeprefix("www.")
    segs = [s for s in p.path.split("/") if s]
    idx = next((i for i, s in enumerate(segs) if "{}" in s), None)
    if idx is None:
        return host, None
    expected = [s.lower() for s in segs[:idx]] + [segs[idx].replace("{}", username).lower()]

    def match(url: str) -> bool:
        u = urlparse(url)
        h = (u.hostname or "").lower()
        if not (h == host or h.endswith("." + host)):
            return False
        got = [unquote(s).lower() for s in u.path.split("/") if s]
        return got[:len(expected)] == expected

    return host, match


async def _tiktok_oembed(username: str, client) -> dict | None:
    """API pública oficial de TikTok para incrustar contenido: dice si el perfil existe y su nombre."""
    r = await client.get("https://www.tiktok.com/oembed",
                         params={"url": f"https://www.tiktok.com/@{quote(username)}"}, timeout=15)
    if r.status_code == 200:
        d = r.json()
        return {"name": d.get("author_name"), "url": d.get("author_url")}
    if r.status_code in (400, 404):
        return {}
    return None  # no se sabe


async def _protected(username: str, manual: list[dict], res: ModuleResult, client) -> None:
    """Instagram, X, TikTok, Facebook, LinkedIn... bloquean las comprobaciones directas.
    Se comprueban por vías legítimas: la API oficial de oEmbed donde existe (TikTok) y, para el
    resto, si los buscadores tienen indexado ese perfil (SearXNG)."""
    from osint.core import search as search_mod
    from osint.modules.profiles import clean_og_name

    searx = await search_mod.available(client)
    found: dict[str, str] = {}
    pending: dict[str, str] = {}

    async def check(m: dict):
        url = m["url"].format(quote(username))
        try:
            if m["name"] == "TikTok":
                info = await _tiktok_oembed(username, client)
                if info:
                    return m, url, info.get("url") or url, info.get("name"), "API oficial (oEmbed)"
                if info == {}:
                    return m, url, None, None, "no existe (API oficial)"
            host, match = profile_matcher(m["url"], username)
            if not searx or match is None:
                return m, url, None, None, None
            path = urlparse(m["url"]).path.split("{}")[0].strip("/")
            site = host + ("/" + path if path else "")
            for item in await search_mod.search(client, f'site:{site} "{username}"', max_results=10):
                if match(item["url"]):
                    title = re.split(r"\s+/\s+", item["title"])[0]
                    return m, url, item["url"], clean_og_name(title, username, m["name"]), "indexado en buscadores"
        except Exception:
            return m, url, None, None, None
        return m, url, None, None, "no indexado"

    for m, url, hit, name, how in await asyncio.gather(*(check(m) for m in manual)):
        if hit:
            found[m["name"]] = hit
            title = f"Cuenta encontrada en {m['name']}" + (f" · nombre visible: {name}" if name else "")
            res.add("Perfiles", title, hit, severity="low", source=f"plataforma protegida · {how}", url=hit)
            res.entity("account", f"{m['name']}: {username}", m["name"], platform=m["name"], username=username,
                       url=hit, name=name)
            if name:
                res.entity("name", name, f"{m['name']} ({how})")
        elif how and how.startswith("no existe"):
            continue
        else:
            pending[m["name"]] = url

    if pending:
        note = ("No aparecen en los buscadores (puede que existan pero no estén indexadas): revisar a mano"
                if searx else "Plataformas que bloquean la comprobación automática (revisar a mano)")
        res.add("Comprobación manual", note, pending, source="username")


PROFILE_LABELS = {"name": "nombre", "bio": "bio", "location": "ubicación", "website": "web", "company": "empresa",
                  "created": "cuenta creada", "emails": "emails", "links": "otras cuentas", "photo": "foto"}


async def _profiles(username: str, found_urls: dict[str, str], res: ModuleResult, client) -> None:
    """Extrae los datos públicos de cada perfil encontrado y los registra como entidades."""
    sem = asyncio.Semaphore(8)
    items = list(found_urls.items())
    profiles = await asyncio.gather(*(extract(p, username, url, client, sem) for p, url in items))
    for (platform, url), prof in zip(items, profiles):
        photo = (prof or {}).get("photo")
        res.entity("account", f"{platform}: {username}", platform, platform=platform, username=username,
                   url=url, photo=photo, name=(prof or {}).get("name"))
        if not prof:
            continue
        shown = {PROFILE_LABELS[k]: v for k, v in prof.items() if k in PROFILE_LABELS and v}
        shown.update({k: v for k, v in (prof.get("extra") or {}).items() if v not in (None, "", [], {})})
        if len(shown) <= (1 if photo else 0):
            continue
        sev = "medium" if any(prof.get(k) for k in ("name", "location", "emails", "company")) else "low"
        res.add("Datos de perfiles", f"{platform}: datos públicos del perfil", shown, severity=sev,
                source=platform, url=url)
        for key, etype in (("name", "name"), ("location", "location"), ("company", "company"),
                           ("website", "url"), ("bio", "bio"), ("photo", "photo")):
            res.entity(etype, prof.get(key), platform, url=url)
        for e in prof.get("emails") or []:
            res.entity("email", e, platform, url=url)
        for other_platform, handle in (prof.get("links") or {}).items():
            handle = str(handle).strip().lstrip("@")
            if handle:
                res.entity("username", handle, platform, platform=other_platform, url=url)


async def run_quick(target: str, client) -> ModuleResult:
    return await run(target, client, full=False)
