"""Investigación de emails: validez, MX, Gravatar y filtraciones (XposedOrNot, gratis sin key)."""
from __future__ import annotations

import asyncio
import hashlib
import re

from osint.core.dnsutil import make_resolver, resolve
from osint.core.config import get_key
from osint.core.models import ModuleResult
from osint.integrations import enrich

EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
FREE_PROVIDERS = {
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.es", "live.com",
    "yahoo.com", "yahoo.es", "icloud.com", "me.com", "proton.me", "protonmail.com",
    "gmx.com", "gmx.es", "aol.com", "zoho.com", "tutanota.com", "yandex.com", "mail.com",
}


async def run(target: str, client) -> ModuleResult:
    email = target.strip().lower()
    res = ModuleResult("email", email)
    if not EMAIL_RE.match(email):
        res.error("validación", "Formato de email no válido")
        return res
    local, domain = email.rsplit("@", 1)

    res.add("General", "Proveedor",
            "correo gratuito/personal" if domain in FREE_PROVIDERS else f"dominio propio/corporativo ({domain})",
            source="análisis")
    base = local.split("+")[0]
    res.add("Pivotes", "Posibles usernames derivados", sorted({base, base.replace(".", ""), base.replace(".", "_")}),
            source="análisis")
    res.entity("email", email, "objetivo")
    res.entity("username", base, "parte local del email", derived=True)
    parts = [p for p in re.split(r"[._-]+", base) if p.isalpha() and len(p) > 1]
    if len(parts) >= 2:
        res.entity("name", " ".join(p.capitalize() for p in parts), "deducido del email", weak=True)

    await asyncio.gather(
        _mx(domain, res),
        _gravatar(email, res, client),
        _xposedornot(email, res, client),
        _github(email, res, client),
        enrich("email", email, res, client),
    )
    return res


async def _github(email: str, res: ModuleResult, client) -> None:
    """Commits públicos firmados con el email y cuenta de GitHub con ese email público.
    Funciona sin token (límite bajo); con token de GitHub configurado el límite es mayor."""
    headers = {"Accept": "application/vnd.github+json"}
    if token := get_key("github"):
        headers["Authorization"] = f"Bearer {token}"
    try:
        r = await client.get("https://api.github.com/search/commits",
                             params={"q": f"author-email:{email}", "per_page": 50}, headers=headers, timeout=20)
        if r.status_code == 200:
            data = r.json()
            items = data.get("items", [])
            if items:
                names = sorted({i["commit"]["author"]["name"] for i in items if i.get("commit", {}).get("author")})
                logins = sorted({i["author"]["login"] for i in items if i.get("author")})
                repos = sorted({i["repository"]["full_name"] for i in items if i.get("repository")})
                res.add("Código", f"GitHub: {data.get('total_count', len(items))} commits públicos firmados con este email",
                        {"nombres usados al firmar": names, "cuentas de GitHub": logins, "repositorios": repos[:30]},
                        severity="medium", source="GitHub",
                        url=f"https://github.com/search?type=commits&q=author-email%3A{email}")
                for n in names:
                    res.entity("name", n, "GitHub (commits)")
                for login in logins:
                    res.entity("username", login, "GitHub (commits)", platform="GitHub")
            else:
                res.add("Código", "GitHub: no hay commits públicos con este email", source="GitHub")
        elif r.status_code in (403, 429):
            res.error("GitHub", "límite de peticiones sin token alcanzado (añade un token en Ajustes)")

        u = await client.get("https://api.github.com/search/users", params={"q": f"{email} in:email"},
                             headers=headers, timeout=20)
        if u.status_code == 200:
            for item in u.json().get("items", [])[:5]:
                res.add("Código", f"GitHub: cuenta con este email público → {item['login']}", item["html_url"],
                        severity="medium", source="GitHub", url=item["html_url"])
                res.entity("username", item["login"], "GitHub (email público)", platform="GitHub")
    except Exception as exc:
        res.error("GitHub", exc)


async def _mx(domain: str, res: ModuleResult) -> None:
    mx = await resolve(domain, "MX", make_resolver())
    if mx:
        res.add("General", "Servidores de correo (MX)", mx, source="DNS")
    else:
        res.add("General", "El dominio no tiene MX: el email probablemente no existe",
                severity="medium", source="DNS")


async def _gravatar(email: str, res: ModuleResult, client) -> None:
    sha = hashlib.sha256(email.encode()).hexdigest()
    try:
        r = await client.get(f"https://gravatar.com/avatar/{sha}", params={"d": "404", "s": "200"}, timeout=15)
        if r.status_code == 200:
            res.add("Gravatar", "Tiene foto de perfil en Gravatar (vinculada al email)",
                    f"https://gravatar.com/avatar/{sha}?s=400", severity="low", source="Gravatar",
                    url=f"https://gravatar.com/avatar/{sha}?s=400")
        else:
            res.add("Gravatar", "Sin avatar en Gravatar", source="Gravatar")
            return
        p = await client.get(f"https://api.gravatar.com/v3/profiles/{sha}", timeout=15)
        if p.status_code == 200:
            prof = p.json()
            keep = {k: prof.get(k) for k in ("display_name", "profile_url", "location", "description",
                                             "job_title", "company", "verified_accounts") if prof.get(k)}
            if keep:
                res.add("Gravatar", "Perfil público de Gravatar", keep, severity="medium",
                        source="Gravatar", url=prof.get("profile_url"))
                res.entity("name", prof.get("display_name"), "Gravatar")
                res.entity("location", prof.get("location"), "Gravatar")
                res.entity("company", prof.get("company"), "Gravatar")
                res.entity("bio", prof.get("description"), "Gravatar")
                for acc in prof.get("verified_accounts") or []:
                    if acc.get("url"):
                        res.entity("url", acc["url"], "Gravatar (cuenta verificada)", platform=acc.get("service_label"))
        res.entity("photo", f"https://gravatar.com/avatar/{sha}?s=200", "Gravatar")
    except Exception as exc:
        res.error("Gravatar", exc)


async def _xposedornot(email: str, res: ModuleResult, client) -> None:
    try:
        for attempt in range(4):  # la API limita las peticiones: reintentar con espera
            r = await client.get(f"https://api.xposedornot.com/v1/check-email/{email}", timeout=25)
            if r.status_code != 429:
                break
            wait = r.headers.get("retry-after", "")
            await asyncio.sleep(min(float(wait), 20) if wait.replace(".", "").isdigit() else 3 * (attempt + 1))
        if r.status_code == 404:
            res.add("Filtraciones", "No aparece en filtraciones conocidas (XposedOrNot)", source="XposedOrNot")
            return
        r.raise_for_status()
        data = r.json()
    except Exception as exc:
        res.error("XposedOrNot", exc)
        return

    breaches = sorted({b for group in data.get("breaches", []) for b in group})
    if not breaches:
        res.add("Filtraciones", "No aparece en filtraciones conocidas (XposedOrNot)", source="XposedOrNot")
        return

    details = {b: "" for b in breaches}
    try:
        a = await client.get("https://api.xposedornot.com/v1/breach-analytics", params={"email": email}, timeout=25)
        if a.status_code == 200:
            for d in (a.json().get("ExposedBreaches") or {}).get("breaches_details", []):
                details[d.get("breach", "?")] = (
                    f"{d.get('xposed_date', '?')} · datos: {d.get('xposed_data', '?')} · "
                    f"contraseñas: {d.get('password_risk', '?')}"
                )
    except Exception as exc:
        res.error("XposedOrNot analytics", exc)

    res.add("Filtraciones", f"Aparece en {len(breaches)} filtraciones de datos", details,
            severity="high", source="XposedOrNot", url="https://xposedornot.com/")
