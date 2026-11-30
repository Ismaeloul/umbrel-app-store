"""Genera dorks (búsquedas avanzadas) para un objetivo.

* Plantillas curadas en data/dorks.json para dominio, email, username, nombre y teléfono.
* Para dominios, opcionalmente la Google Hacking Database (GHDB) combinada con site:dominio.

No hace las búsquedas: Google prohíbe y bloquea el scraping automatizado, así que devuelve
enlaces listos para abrir a mano (Google, Bing o DuckDuckGo).
"""
from __future__ import annotations

import asyncio
import json
import re
import unicodedata
from pathlib import Path
from urllib.parse import quote_plus

import phonenumbers
from phonenumbers import PhoneNumberFormat

from osint.core import search as search_mod
from osint.core.models import ModuleResult
from osint.modules import ghdb as ghdb_mod

DORKS_FILE = Path(__file__).resolve().parent.parent / "data" / "dorks.json"
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$")
DOMAIN_RE = re.compile(r"^(?!-)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$")
PHONE_RE = re.compile(r"^\+?[\d\s().-]{9,20}$")

ENGINES = {
    "google": "https://www.google.com/search?q=",
    "bing": "https://www.bing.com/search?q=",
    "ddg": "https://duckduckgo.com/?q=",
}
KINDS = ("domain", "email", "username", "name", "phone")


def detect(target: str) -> str:
    t = target.strip()
    if EMAIL_RE.match(t):
        return "email"
    if PHONE_RE.match(t) and sum(c.isdigit() for c in t) >= 9:
        return "phone"
    if DOMAIN_RE.match(t):
        return "domain"
    if " " in t:
        return "name"
    return "username"


def _variables(target: str, kind: str) -> dict[str, str]:
    t = target.strip()
    v = {"t": t}
    if kind == "domain":
        v["t"] = re.sub(r"^(https?://)?(www\.)?", "", t.lower()).split("/")[0]
    elif kind == "email":
        v["user"] = t.split("@")[0]
    elif kind == "name":
        parts = t.split()
        if len(parts) >= 2:
            v["short"] = f"{parts[0]} {parts[1]}"
            v["rev"] = f"{parts[1]} {parts[0]}"
        if len(parts) >= 4:
            v["two"] = f"{parts[0]} {parts[1]} {parts[2]}"
    elif kind == "phone":
        num = phonenumbers.parse(t, "ES")
        v["e164"] = phonenumbers.format_number(num, PhoneNumberFormat.E164)
        v["national"] = phonenumbers.format_number(num, PhoneNumberFormat.NATIONAL)
        v["local"] = str(num.national_number)
    return v


def _fill(template: str, variables: dict[str, str]) -> str:
    for k, val in variables.items():
        template = template.replace("{" + k + "}", val)
    return template


def load_templates() -> dict:
    return json.loads(DORKS_FILE.read_text(encoding="utf-8"))


async def run(target: str, client=None, *, kind: str | None = None, engine: str = "google",
              ghdb: bool = False, categories: list[str] | None = None, keyword: str | None = None,
              limit: int = 15, execute: bool = False) -> ModuleResult:
    kind = kind or detect(target)
    res = ModuleResult("dorks", target.strip())
    if kind not in KINDS:
        res.error("dorks", f"Tipo desconocido: {kind}")
        return res
    try:
        variables = _variables(target, kind)
    except phonenumbers.NumberParseException as exc:
        res.error("teléfono", str(exc))
        return res
    base = ENGINES.get(engine, ENGINES["google"])

    total = 0
    exact = f'"{variables["t"]}"'
    queries: dict[str, dict[str, str]] = {}
    for category, dorks in load_templates()[kind].items():
        for name, q in dorks.items():
            query = _fill(q, variables)
            # plantillas con variables que no aplican (p. ej. {two} con un nombre corto) o repetidas
            if re.search(r"\{[a-z0-9]+\}", query) or (category == "Variantes del nombre" and query == exact):
                continue
            queries.setdefault(category, {})[name] = query

    searx_ok = execute and client is not None and await search_mod.available(client)
    total = await _execute(queries, kind, base, res, client, _matcher(kind, variables)) if searx_ok else -1
    if total == -1:
        total = 0
        if execute and not searx_ok:
            res.add("Resumen", "Búsqueda automática no disponible: SearXNG no está en marcha",
                    "Arráncalo con `osint searx setup` o desde Ajustes. Mientras tanto, aquí tienes los enlaces.",
                    source="dorks")
        for category, qs in queries.items():
            links = {name: base + quote_plus(q) for name, q in qs.items()}
            total += len(links)
            res.add(f"Dorks · {kind}", category, links, source=f"curados · {engine}")

    if ghdb:
        if kind != "domain":
            res.error("GHDB", "La GHDB solo se combina con dominios (site:dominio)")
        else:
            total += _ghdb(res, variables["t"], base, engine, categories, keyword, limit)

    if not any(f.category.startswith("Búsqueda web") or f.source == "SearXNG" for f in res.findings):
        res.add("Resumen", f"{total} búsquedas generadas para {kind} ({engine})",
                "Ábrelas desde el informe HTML. Si el buscador pide captcha, espera un poco entre búsquedas.",
                source="dorks")
    return res


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return re.sub(r"\s+", " ", s)


def _matcher(kind: str, v: dict[str, str]):
    """Devuelve una función que dice si un resultado menciona de verdad al objetivo.
    Muchos buscadores ignoran las comillas y devuelven homónimos o resultados genéricos."""
    t = v["t"]
    if kind == "phone":
        local = v["local"]
        return lambda text: local in re.sub(r"\D", "", text) or v["e164"].lstrip("+") in re.sub(r"\D", "", text)
    if kind == "name":
        parts = [_norm(p) for p in t.split() if len(p) > 1]
        first, surnames = parts[0], parts[1:]
        # nombre + al menos un apellido (con o sin tildes)
        return lambda text: first in _norm(text) and any(s in _norm(text) for s in surnames)
    needles = {_norm(t)}
    if kind == "email":
        local = t.split("@")[0]
        if len(local) >= 4:
            needles.add(_norm(local))
    if kind == "domain" and len(t.split(".")[0]) >= 5:
        needles.add(_norm(t.split(".")[0]))  # «ejemplo» además de «ejemplo.com»
    return lambda text: any(n in _norm(text) for n in needles)


SENSITIVE_CATEGORIES = ("Fugas", "Ficheros sensibles", "Exposición del servidor", "Comentarios", "Contacto")


async def _execute(queries: dict[str, dict[str, str]], kind: str, base: str, res: ModuleResult, client,
                   relevant=lambda text: True) -> int:
    """Ejecuta los dorks en SearXNG y muestra solo los que tienen resultados."""
    sem = asyncio.Semaphore(2)  # suave con los buscadores de origen para no provocar bloqueos

    async def one(q: str):
        async with sem:
            try:
                return await search_mod.search(client, q)
            except Exception as exc:
                return exc

    flat = [(cat, name, q) for cat, qs in queries.items() for name, q in qs.items()]
    outcomes = await asyncio.gather(*(one(q) for _, _, q in flat))

    empty, failed, blocked, hits, discarded = [], [], [], 0, 0
    by_cat: dict[str, dict] = {}
    for (cat, name, q), out in zip(flat, outcomes):
        if isinstance(out, search_mod.SearchBlocked):
            blocked.append(str(out))
            continue
        if isinstance(out, Exception):
            failed.append(name)
            continue
        kept = [i for i in out if relevant(f"{i['title']} {i['snippet']} {i['url']}")]
        discarded += len(out) - len(kept)
        out = kept
        if not out:
            empty.append(name)
            continue
        hits += len(out)
        block = {"🔗 abrir la búsqueda completa": base + quote_plus(q)}
        for item in out:
            label = item["title"] + (f" — {item['snippet'][:140]}" if item["snippet"] else "")
            block[label] = item["url"]
        by_cat.setdefault(cat, {})[f"{name} ({len(out)})"] = block

    if len(blocked) + len(failed) >= len(flat) * 0.8:
        # (casi) todo bloqueado: mejor enlaces manuales que un «0 resultados» engañoso
        res.add("Resumen", "Los buscadores han bloqueado temporalmente las búsquedas automáticas",
                {"motivo": blocked[0] if blocked else "errores de conexión con SearXNG",
                 "qué hacer": "Espera 30-60 min y pulsa «Repetir». Mientras tanto tienes los enlaces manuales."},
                severity="info", source="SearXNG")
        return -1

    for cat, blocks in by_cat.items():
        sev = "low" if any(s in cat for s in SENSITIVE_CATEGORIES) else "info"
        res.add(f"Búsqueda web · {kind}", f"{cat}: {sum(len(b) - 1 for b in blocks.values())} resultados", blocks,
                severity=sev, source="SearXNG")
    summary = {"búsquedas con resultados": len(flat) - len(empty) - len(failed),
               "sin resultados (ocultas)": len(empty), "resultados relevantes": hits,
               "descartados (no mencionan al objetivo)": discarded}
    if failed or blocked:
        summary["bloqueadas o fallidas (buscador saturado, reintenta luego)"] = len(failed) + len(blocked)
    res.add("Resumen", f"Búsqueda automática: {hits} resultados en {len(flat)} búsquedas", summary,
            source="SearXNG")
    if empty:
        res.add("Resumen", "Búsquedas sin resultados", empty, source="SearXNG")
    return len(flat)


def _ghdb(res: ModuleResult, domain: str, base: str, engine: str, categories: list[str] | None,
          keyword: str | None, limit: int) -> int:
    dorks = ghdb_mod.load_ghdb()
    if not dorks:
        res.error("GHDB", "No descargada: ejecuta `osint update-dorks`")
        return 0
    cats = ghdb_mod.match_categories(categories) if categories else ghdb_mod.DEFAULT_CATEGORIES
    if not cats:
        res.error("GHDB", f"Ninguna categoría coincide con {categories}")
        return 0
    grouped = ghdb_mod.select(dorks, cats, keyword, limit, site=domain)
    n = 0
    for cat in cats:
        items = grouped.get(cat, [])
        if not items:
            continue
        links = {}
        for d in items:
            label = f"#{d['id']} {d['query']}" + (f" — {d['desc']}" if d["desc"] else "")
            label = label[:140]
            links[label] = base + quote_plus(f"site:{domain} {d['query']}")
        n += len(links)
        res.add("GHDB", f"{ghdb_mod.CATEGORY_ES.get(cat, cat)} ({len(links)})", links,
                source=f"Exploit-DB GHDB · {engine}", url="https://www.exploit-db.com/google-hacking-database")
    if keyword and not n:
        res.add("GHDB", f"Ningún dork de la GHDB contiene «{keyword}»", source="Exploit-DB GHDB")
    return n
