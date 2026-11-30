"""Google Hacking Database (Exploit-DB / OffSec).

Fuente: https://gitlab.com/exploit-database/exploitdb (fichero ghdb.xml, ~8.000 dorks).
Se descarga con `osint update-dorks` y se guarda compactada en data/ghdb.json.
"""
from __future__ import annotations

import html
import json
import re
from pathlib import Path

import httpx

from osint.core.config import cache_path, data_path

GHDB_URL = "https://gitlab.com/exploit-database/exploitdb/-/raw/main/ghdb.xml"
GHDB_NAME = "ghdb.json"


def available() -> bool:
    return data_path(GHDB_NAME).exists()

CATEGORY_ES = {
    "Files Containing Passwords": "Ficheros con contraseñas",
    "Files Containing Usernames": "Ficheros con usuarios",
    "Files Containing Juicy Info": "Ficheros con información jugosa",
    "Sensitive Directories": "Directorios sensibles",
    "Pages Containing Login Portals": "Portales de login",
    "Error Messages": "Mensajes de error",
    "Vulnerable Files": "Ficheros vulnerables",
    "Vulnerable Servers": "Servidores vulnerables",
    "Web Server Detection": "Detección de servidor web",
    "Network or Vulnerability Data": "Datos de red o vulnerabilidades",
    "Various Online Devices": "Dispositivos conectados",
    "Footholds": "Puntos de entrada (footholds)",
    "Advisories and Vulnerabilities": "Avisos y vulnerabilidades",
    "Sensitive Online Shopping Info": "Información de tiendas online",
}
# Categorías útiles combinadas con site:dominio (las demás son sobre todo para buscar víctimas en masa)
DEFAULT_CATEGORIES = [
    "Files Containing Passwords", "Files Containing Usernames", "Files Containing Juicy Info",
    "Sensitive Directories", "Pages Containing Login Portals", "Error Messages",
    "Vulnerable Files", "Web Server Detection", "Footholds",
]


def _field(entry: str, tag: str) -> str:
    m = re.search(rf"<{tag}>(.*?)</{tag}>", entry, re.S)
    return html.unescape(m.group(1)).strip() if m else ""


def _clean_desc(text: str, query: str) -> str:
    """Quita las cabeceras '# Google Dork: ... # Date: ...' de las entradas recientes."""
    lines = [l.strip() for l in text.splitlines() if l.strip() and not l.strip().startswith("#")]
    desc = " ".join(lines)
    return "" if desc == query else desc[:200]


async def update_ghdb(client: httpx.AsyncClient) -> int:
    r = await client.get(GHDB_URL, timeout=120)
    r.raise_for_status()
    dorks = []
    for entry in re.findall(r"<entry>(.*?)</entry>", r.text, re.S):
        query = _field(entry, "query")
        if not query:
            continue
        dorks.append({
            "id": _field(entry, "id"),
            "category": _field(entry, "category"),
            "query": query,
            "desc": _clean_desc(_field(entry, "textualDescription"), query),
            "date": _field(entry, "date"),
        })
    if len(dorks) < 1000:
        raise ValueError(f"Formato inesperado de ghdb.xml ({len(dorks)} dorks)")
    target = cache_path(GHDB_NAME)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(dorks, ensure_ascii=False), encoding="utf-8")
    return len(dorks)


def load_ghdb() -> list[dict]:
    path = data_path(GHDB_NAME)
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf-8"))


def match_categories(names: list[str]) -> list[str]:
    """Acepta nombres parciales en inglés o español: 'password', 'login', 'directorios'..."""
    out = []
    for name in names:
        n = name.lower()
        for en, es in CATEGORY_ES.items():
            if (n in en.lower() or n in es.lower()) and en not in out:
                out.append(en)
    return out


def select(dorks: list[dict], categories: list[str], keyword: str | None, limit: int,
           site: str | None) -> dict[str, list[dict]]:
    """Devuelve {categoría: [dorks]} con los más recientes primero."""
    kw = keyword.lower() if keyword else None
    grouped: dict[str, list[dict]] = {}
    for d in sorted(dorks, key=lambda x: x["date"], reverse=True):
        if d["category"] not in categories:
            continue
        if kw and kw not in d["query"].lower() and kw not in d["desc"].lower():
            continue
        if site and re.search(r"\bsite:", d["query"], re.I):
            continue  # ya está atado a otro sitio
        bucket = grouped.setdefault(d["category"], [])
        if len(bucket) < limit:
            bucket.append(d)
    return grouped
