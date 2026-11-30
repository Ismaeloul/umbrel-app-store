"""Correlación: convierte las entidades sueltas de todos los módulos en una ficha de la persona,
y decide qué nuevos objetivos investigar automáticamente (pivotado)."""
from __future__ import annotations

import re
import unicodedata
from collections import Counter
from typing import Any
from urllib.parse import urlparse

from osint.core.plans import Job

SOCIAL_HOSTS = {
    "twitter.com": "X / Twitter", "x.com": "X / Twitter", "instagram.com": "Instagram", "github.com": "GitHub",
    "tiktok.com": "TikTok", "facebook.com": "Facebook", "linkedin.com": "LinkedIn", "youtube.com": "YouTube",
    "twitch.tv": "Twitch", "t.me": "Telegram", "reddit.com": "Reddit", "gitlab.com": "GitLab",
    "medium.com": "Medium", "threads.net": "Threads", "bsky.app": "Bluesky", "keybase.io": "Keybase",
}
RESERVED_PATHS = {"in", "company", "user", "u", "channel", "c", "share", "intent", "home", "search", "p", "pages"}


def _key(s: str) -> str:
    s = unicodedata.normalize("NFKD", str(s)).encode("ascii", "ignore").decode()
    return re.sub(r"\s+", " ", s).strip().casefold()


def social_username(url: str) -> tuple[str, str] | None:
    """'https://x.com/foo' -> ('X / Twitter', 'foo')"""
    try:
        p = urlparse(url if "://" in url else "https://" + url)
    except ValueError:
        return None
    host = (p.hostname or "").removeprefix("www.").removeprefix("m.")
    platform = SOCIAL_HOSTS.get(host)
    if not platform:
        return None
    parts = [x for x in p.path.split("/") if x]
    if parts and parts[0] in RESERVED_PATHS and len(parts) > 1:
        parts = parts[1:]
    if not parts:
        return None
    handle = parts[0].lstrip("@")
    return (platform, handle) if re.fullmatch(r"[A-Za-z0-9._-]{2,40}", handle) else None


def _group(entities: list[dict], type_: str, exclude: set[str] = frozenset()) -> list[dict]:
    groups: dict[str, dict] = {}
    for e in entities:
        if e["type"] != type_:
            continue
        value = str(e["value"]).strip()
        k = _key(value)
        if not k or k in exclude:
            continue
        g = groups.setdefault(k, {"variants": Counter(), "sources": [], "urls": [], "weak": True})
        g["variants"][value] += 1
        if e["source"] not in g["sources"]:
            g["sources"].append(e["source"])
        if e.get("url") and e["url"] not in g["urls"]:
            g["urls"].append(e["url"])
        if not e.get("weak"):
            g["weak"] = False
    out = [{"value": g["variants"].most_common(1)[0][0], "sources": g["sources"], "count": len(g["sources"]),
            "weak": g["weak"], "urls": g["urls"][:5]} for g in groups.values()]
    return sorted(out, key=lambda x: (not x["weak"], x["count"]), reverse=True)


def build_card(results: list[dict | None]) -> dict[str, Any]:
    results = [r for r in results if r]
    ents = [e for r in results for e in r.get("entities", [])]
    if not ents:
        return {}

    accounts, seen = [], set()
    for e in ents:
        if e["type"] != "account":
            continue
        k = (e.get("platform"), _key(e.get("username", "")))
        if k in seen:
            continue
        seen.add(k)
        accounts.append({k2: e.get(k2) for k2 in ("platform", "username", "url", "photo", "name")})

    usernames_k = {_key(a["username"]) for a in accounts} | {_key(e["value"]) for e in ents if e["type"] == "username"}
    # nombres que en realidad son el propio username no aportan
    names = [n for n in _group(ents, "name") if _key(n["value"]).replace(" ", "") not in usernames_k
             and re.search(r"[A-Za-zÀ-ÿ]", n["value"])]

    investigated = {_key(r["target"]) for r in results if r["module"].startswith("username")}
    usernames = _group(ents, "username")
    for u in usernames:
        u["investigated"] = _key(u["value"]) in investigated

    photos, seen_p = [], set()
    for e in ents:
        if e["type"] == "photo" and e["value"] not in seen_p and str(e["value"]).startswith("https://"):
            seen_p.add(e["value"])
            photos.append({"url": e["value"], "source": e["source"]})
        if e["type"] == "account" and e.get("photo") and e["photo"] not in seen_p and str(e["photo"]).startswith("https://"):
            seen_p.add(e["photo"])
            photos.append({"url": e["photo"], "source": e["source"]})

    card = {
        "names": names[:8],
        "accounts": accounts,
        "emails": _group(ents, "email"),
        "usernames": usernames[:30],
        "phones": _group(ents, "phone"),
        "locations": _group(ents, "location")[:8],
        "companies": _group(ents, "company")[:8],
        "urls": _group(ents, "url")[:20],
        "bios": _group(ents, "bio")[:8],
        "photos": photos[:16],
    }
    strong = [n for n in names if not n["weak"]]
    best = (strong or names or [None])[0]
    loc = next((l for l in card["locations"] if not l["weak"]), (card["locations"] or [None])[0])
    card["headline"] = {
        "name": best["value"] if best else None,
        "name_sources": best["count"] if best else 0,
        "location": loc["value"] if loc else None,
        "accounts": len(accounts),
        "emails": len(card["emails"]),
    }
    return card


# --------------------------------------------------------------------------- pivotado
def pivot_jobs(results: list[dict | None], existing: list[Job], max_jobs: int = 8) -> list[Job]:
    """Nuevos objetivos descubiertos en los perfiles (no en webs ajenas) que aún no se han investigado."""
    results = [r for r in results if r]
    done = {(_module_family(j.module), _key(j.target)) for j in existing}
    jobs: list[Job] = []

    def add(module: str, target: str, origin: str):
        k = (_module_family(module), _key(target))
        if k not in done and len(jobs) < max_jobs:
            done.add(k)
            jobs.append(Job(module, target, origin=origin))

    ents = [e for r in results for e in r.get("entities", [])]
    for e in ents:
        src = e.get("source", "")
        if src == "objetivo" or src.startswith("web ") or e.get("derived"):
            continue
        if e["type"] == "email":
            add("email", e["value"], f"email visto en {src}")
        elif e["type"] == "username":
            add("username", e["value"], f"username enlazado desde {src}" + (f" ({e['platform']})" if e.get("platform") else ""))
        elif e["type"] == "url":
            social = social_username(e["value"])
            if social:
                add("username", social[1], f"{social[0]} enlazado desde {src}")
            elif re.match(r"^(https?://)?[\w.-]+\.[a-z]{2,}", e["value"], re.I) and sum(j.module == "web" for j in jobs) < 3:
                add("web", e["value"] if "://" in e["value"] else "https://" + e["value"], f"web enlazada desde {src}")
    return jobs


def _module_family(module: str) -> str:
    return "username" if module.startswith("username") else module
