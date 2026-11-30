"""Extractores de datos públicos de perfiles.

Para cada cuenta encontrada por el módulo de usernames se consultan los datos que la propia
plataforma muestra públicamente (API pública o metadatos de la página). Solo datos públicos:
no se usan formularios de login ni de recuperación de contraseña.
"""
from __future__ import annotations

import asyncio
import html
import re
from datetime import datetime, timezone
from typing import Awaitable, Callable
from urllib.parse import quote

import httpx

from osint.core.config import get_key

Profile = dict  # claves estándar: name, bio, location, website, company, photo, created, emails, links, extra


def _ts(value) -> str | None:
    try:
        v = float(value)
        if v > 1e11:  # milisegundos
            v /= 1000
        return datetime.fromtimestamp(v, tz=timezone.utc).strftime("%Y-%m-%d")
    except (TypeError, ValueError):
        return str(value)[:10] if value else None


def _strip_html(s: str | None) -> str | None:
    if not s:
        return None
    return " ".join(html.unescape(re.sub(r"<[^>]+>", " ", s)).split()) or None


async def _json(client: httpx.AsyncClient, url: str, **kw):
    r = await client.get(url, timeout=15, **kw)
    if r.status_code != 200:
        return None
    try:
        return r.json()
    except ValueError:
        return None


# --------------------------------------------------------------------------- por plataforma
async def github(u: str, client) -> Profile | None:
    headers = {"Accept": "application/vnd.github+json"}
    if token := get_key("github"):
        headers["Authorization"] = f"Bearer {token}"
    d = await _json(client, f"https://api.github.com/users/{quote(u)}", headers=headers)
    if not d:
        return None
    links = {}
    if d.get("twitter_username"):
        links["X / Twitter"] = d["twitter_username"]
    return {"name": d.get("name"), "bio": d.get("bio"), "location": d.get("location"),
            "website": d.get("blog"), "company": d.get("company"), "photo": d.get("avatar_url"),
            "created": _ts(d.get("created_at")), "emails": [d["email"]] if d.get("email") else [],
            "links": links,
            "extra": {"repos públicos": d.get("public_repos"), "seguidores": d.get("followers")}}


async def gitlab(u: str, client) -> Profile | None:
    users = await _json(client, f"https://gitlab.com/api/v4/users?username={quote(u)}")
    if not users:
        return None
    d = await _json(client, f"https://gitlab.com/api/v4/users/{users[0]['id']}") or users[0]
    links = {k: d[k] for k in ("twitter", "linkedin", "discord", "skype") if d.get(k)}
    return {"name": d.get("name"), "bio": d.get("bio"), "location": d.get("location"),
            "website": d.get("website_url"), "company": d.get("organization"), "photo": d.get("avatar_url"),
            "created": _ts(d.get("created_at")), "emails": [d["public_email"]] if d.get("public_email") else [],
            "links": links, "extra": {"puesto": d.get("job_title")}}


async def dockerhub(u: str, client) -> Profile | None:
    d = await _json(client, f"https://hub.docker.com/v2/users/{quote(u)}/")
    if not d:
        return None
    return {"name": d.get("full_name"), "location": d.get("location"), "company": d.get("company"),
            "website": d.get("profile_url"), "created": _ts(d.get("date_joined")),
            "emails": [d["gravatar_email"]] if d.get("gravatar_email") else []}


async def devto(u: str, client) -> Profile | None:
    d = await _json(client, f"https://dev.to/api/users/by_username?url={quote(u)}")
    if not d:
        return None
    links = {}
    if d.get("twitter_username"):
        links["X / Twitter"] = d["twitter_username"]
    if d.get("github_username"):
        links["GitHub"] = d["github_username"]
    return {"name": d.get("name"), "bio": d.get("summary"), "location": d.get("location"),
            "website": d.get("website_url"), "photo": d.get("profile_image"), "created": _ts(d.get("joined_at")),
            "links": links}


async def hackernews(u: str, client) -> Profile | None:
    d = await _json(client, f"https://hacker-news.firebaseio.com/v0/user/{quote(u)}.json")
    if not d:
        return None
    return {"bio": _strip_html(d.get("about")), "created": _ts(d.get("created")), "extra": {"karma": d.get("karma")}}


async def keybase(u: str, client) -> Profile | None:
    d = await _json(client, f"https://keybase.io/_/api/1.0/user/lookup.json?usernames={quote(u)}")
    them = (d or {}).get("them") or []
    if not them or not them[0]:
        return None
    t = them[0]
    prof = t.get("profile") or {}
    links = {}
    for p in ((t.get("proofs_summary") or {}).get("all") or []):
        if p.get("proof_type") in ("dns", "generic_web_site"):
            continue
        links[p.get("proof_type", "?").capitalize()] = p.get("nametag")
    sites = [p.get("nametag") for p in ((t.get("proofs_summary") or {}).get("all") or [])
             if p.get("proof_type") in ("dns", "generic_web_site")]
    photo = (((t.get("pictures") or {}).get("primary") or {}).get("url"))
    return {"name": prof.get("full_name"), "bio": prof.get("bio"), "location": prof.get("location"),
            "photo": photo, "links": links, "website": sites[0] if sites else None,
            "extra": {"cuentas verificadas criptográficamente": len(links)}}


async def mastodon(u: str, client) -> Profile | None:
    d = await _json(client, f"https://mastodon.social/api/v1/accounts/lookup?acct={quote(u)}")
    if not d:
        return None
    fields = {f.get("name"): _strip_html(f.get("value")) for f in d.get("fields") or []}
    website = next((v for v in fields.values() if v and re.match(r"https?://|\w+\.\w+", v)), None)
    return {"name": d.get("display_name"), "bio": _strip_html(d.get("note")), "photo": d.get("avatar"),
            "created": _ts(d.get("created_at")), "website": website, "extra": fields}


async def bluesky(u: str, client) -> Profile | None:
    d = await _json(client, f"https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor={quote(u)}.bsky.social")
    if not d:
        return None
    return {"name": d.get("displayName"), "bio": d.get("description"), "photo": d.get("avatar"),
            "created": _ts(d.get("createdAt")), "extra": {"seguidores": d.get("followersCount"),
                                                         "posts": d.get("postsCount")}}


async def chesscom(u: str, client) -> Profile | None:
    d = await _json(client, f"https://api.chess.com/pub/player/{quote(u.lower())}")
    if not d:
        return None
    country = (d.get("country") or "").rsplit("/", 1)[-1] or None
    return {"name": d.get("name"), "location": d.get("location") or country, "photo": d.get("avatar"),
            "created": _ts(d.get("joined")), "extra": {"país": country, "última conexión": _ts(d.get("last_online"))}}


async def lichess(u: str, client) -> Profile | None:
    d = await _json(client, f"https://lichess.org/api/user/{quote(u)}")
    if not d:
        return None
    p = d.get("profile") or {}
    name = p.get("realName") or " ".join(x for x in (p.get("firstName"), p.get("lastName")) if x) or None
    links = (p.get("links") or "").split()
    return {"name": name, "bio": p.get("bio"), "location": p.get("location") or p.get("flag"),
            "created": _ts(d.get("createdAt")), "website": links[0] if links else None,
            "extra": {"última conexión": _ts(d.get("seenAt")), "enlaces": links[1:] or None}}


async def duolingo(u: str, client) -> Profile | None:
    d = await _json(client, f"https://www.duolingo.com/2017-06-30/users?username={quote(u)}")
    users = (d or {}).get("users") or []
    if not users:
        return None
    x = users[0]
    photo = x.get("picture")
    if photo and photo.startswith("//"):
        photo = "https:" + photo + "/xlarge"
    courses = sorted(x.get("courses") or [], key=lambda c: c.get("xp", 0), reverse=True)
    return {"name": x.get("name"), "bio": x.get("bio"), "location": x.get("location") or x.get("profileCountry"),
            "photo": photo, "created": _ts(x.get("creationDate")),
            "extra": {"idiomas que aprende": [c.get("title") for c in courses[:6]] or None,
                      "idioma nativo": x.get("fromLanguage"), "racha (días)": x.get("streak"),
                      "XP total": x.get("totalXp"),
                      "cuentas vinculadas": [k.removeprefix("has").removesuffix("Id") for k in
                                             ("hasFacebookId", "hasGoogleId", "hasAppleId") if x.get(k)] or None}}


async def steam(u: str, client) -> Profile | None:
    r = await client.get(f"https://steamcommunity.com/id/{quote(u)}?xml=1", timeout=15)
    if r.status_code != 200 or "<steamID64>" not in r.text:
        return None

    def tag(t):
        m = re.search(rf"<{t}>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</{t}>", r.text, re.S)
        return html.unescape(m.group(1)).strip() if m and m.group(1).strip() else None

    return {"name": tag("realname"), "bio": _strip_html(tag("summary")), "location": tag("location"),
            "photo": tag("avatarFull"), "created": tag("memberSince"),
            "extra": {"nombre visible": tag("steamID"), "privacidad": tag("privacyState"),
                      "SteamID64": tag("steamID64")}}


async def opengraph(url: str, client) -> Profile | None:
    """Genérico: metadatos Open Graph de la página del perfil (título, descripción, imagen)."""
    r = await client.get(url, timeout=12)
    if r.status_code != 200:
        return None
    meta = {}
    for prop, content in re.findall(
            r'<meta[^>]+(?:property|name)=["\'](og:(?:title|description|image)|twitter:(?:title|description|image))["\'][^>]+content=["\']([^"\']*)',
            r.text[:300000], re.I):
        meta.setdefault(prop.split(":")[1].lower(), html.unescape(content).strip())
    if not meta:
        return None
    return {"title": meta.get("title"), "bio": meta.get("description"), "photo": meta.get("image")}


EXTRACTORS: dict[str, Callable[[str, httpx.AsyncClient], Awaitable[Profile | None]]] = {
    "GitHub": github, "GitLab": gitlab, "Docker Hub": dockerhub, "Dev.to": devto, "Hacker News": hackernews,
    "Keybase": keybase, "Mastodon (mastodon.social)": mastodon, "Bluesky": bluesky, "Chess.com": chesscom,
    "Lichess": lichess, "Duolingo": duolingo, "Steam": steam,
}
# Plataformas cuyos metadatos OG suelen contener el nombre real o la bio
OG_PLATFORMS = {"Telegram", "Snapchat", "Medium", "SoundCloud", "Replit", "Patreon", "Vimeo", "Flickr",
                "Behance", "Dribbble", "About.me", "Kaggle", "Linktree", "Last.fm", "CodePen", "itch.io"}


JUNK_NAMES = re.compile(
    r"^(sign ?up|log ?in|sign ?in|iniciar sesi[oó]n|reg[ií]strate|page not found|not found|404|error|"
    r"p[aá]gina no encontrada|access denied|just a moment|home|profile|perfil|user|usuario)$", re.I)
JUNK_PHOTO = re.compile(r"missing|default|placeholder|no[-_]?avatar|blank|anonymous|silhouette", re.I)
GENERIC_BIO = re.compile(
    r"build and deploy software|is an audio platform|discover and share|join .* to (connect|follow)|"
    r"the world'?s (largest|leading)|create an account|sign up to|log in to|"
    r"I am a designer, artist, and consultant in California", re.I)


def clean_og_name(title: str | None, username: str, platform: str = "") -> str | None:
    """'Ismael (@ismaeloul) • Instagram' -> 'Ismael'. Devuelve None si solo es el username o es basura."""
    if not title:
        return None
    t = re.split(r"\s+[|•·–—-]\s+", title)[0]
    t = re.sub(r"\(@?[\w.]+\)|@[\w.]+|^Telegram: Contact", "", t, flags=re.I).strip(" -:")
    if platform:  # "GitHub en Snapchat", "Ana on about.me"
        t = re.sub(rf"\s+(on|en|sur|auf|na|in)\s+{re.escape(platform)}$", "", t, flags=re.I).strip()
    if (not t or t.lower().replace(" ", "") == username.lower() or len(t) > 60 or JUNK_NAMES.match(t)
            or (platform and t.lower() == platform.lower())):
        return None
    return t


def sanitize(p: Profile, platform: str, username: str) -> Profile:
    """Quita nombres basura, avatares por defecto y descripciones genéricas de la plataforma."""
    if p.get("name"):
        p["name"] = clean_og_name(str(p["name"]), username, platform) if JUNK_NAMES.match(str(p["name"]).strip()) \
            else p["name"]
    if p.get("photo") and JUNK_PHOTO.search(str(p["photo"])):
        p["photo"] = None
    bio = p.get("bio")
    if bio:
        parts = [s for s in re.split(r"\s+\|\s+", str(bio)) if platform.lower().split()[0] not in s.lower()]
        bio = " | ".join(parts).strip()
        p["bio"] = None if not bio or GENERIC_BIO.search(bio) else bio
    return p


async def extract(platform: str, username: str, url: str, client, sem: asyncio.Semaphore) -> Profile | None:
    async with sem:
        try:
            p = None
            if platform in EXTRACTORS:
                p = await EXTRACTORS[platform](username, client)
            elif platform in OG_PLATFORMS:
                p = await opengraph(url, client)
                if p:
                    p["name"] = clean_og_name(p.pop("title", None), username, platform)
            return sanitize(p, platform, username) if p else None
        except (httpx.HTTPError, ValueError, KeyError, TypeError, IndexError):
            return None
