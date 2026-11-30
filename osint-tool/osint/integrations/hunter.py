"""Hunter.io API v2 (https://hunter.io/api-documentation/v2)."""
from __future__ import annotations

from osint.core.models import ModuleResult

API = "https://api.hunter.io/v2"


async def domain(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"{API}/domain-search", params={"domain": target, "api_key": key, "limit": 10}, timeout=30)
    r.raise_for_status()
    body = r.json()
    data = body.get("data") or {}
    total = (body.get("meta") or {}).get("results", 0)
    if data.get("pattern"):
        res.add("Personas", "Hunter: patrón de emails del dominio", f"{data['pattern']}@{target}",
                severity="low", source="Hunter.io")
    emails = {}
    for e in data.get("emails") or []:
        who = " ".join(x for x in (e.get("first_name"), e.get("last_name")) if x)
        extra = ", ".join(x for x in (who, e.get("position"), f"{e.get('confidence')}% confianza",
                                      f"{len(e.get('sources') or [])} fuentes") if x)
        emails[e.get("value", "?")] = extra
    if emails:
        res.add("Personas", f"Hunter: {total} emails públicos del dominio (se muestran {len(emails)})", emails,
                severity="medium", source="Hunter.io", url=f"https://hunter.io/search/{target}")
    else:
        res.add("Personas", "Hunter: no hay emails públicos indexados para este dominio", source="Hunter.io")


async def email(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"{API}/email-verifier", params={"email": target, "api_key": key}, timeout=60)
    r.raise_for_status()
    data = r.json().get("data") or {}
    res.add("General", "Hunter: verificación del email",
            {k: v for k, v in {"estado": data.get("status"), "resultado": data.get("result"),
                               "puntuación": data.get("score"), "webmail": data.get("webmail"),
                               "desechable": data.get("disposable")}.items() if v is not None},
            source="Hunter.io")
    sources = [s.get("uri") for s in data.get("sources") or [] if s.get("uri")]
    if sources:
        res.add("Exposición", f"Hunter: el email aparece publicado en {len(sources)} página(s)", sources[:50],
                severity="medium", source="Hunter.io")
