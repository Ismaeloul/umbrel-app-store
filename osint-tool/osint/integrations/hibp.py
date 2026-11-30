"""Have I Been Pwned API v3 (https://haveibeenpwned.com/API/v3) — requiere suscripción."""
from __future__ import annotations

from urllib.parse import quote

from osint.core.models import ModuleResult

API = "https://haveibeenpwned.com/api/v3"


async def email(target: str, res: ModuleResult, client, key: str) -> None:
    headers = {"hibp-api-key": key, "user-agent": "osint-tool"}
    r = await client.get(f"{API}/breachedaccount/{quote(target)}", params={"truncateResponse": "false"},
                         headers=headers, timeout=30)
    if r.status_code == 404:
        res.add("Filtraciones", "HIBP: no aparece en ninguna filtración", source="Have I Been Pwned")
    else:
        r.raise_for_status()
        breaches = {
            b.get("Title") or b.get("Name"): f"{b.get('BreachDate')} · {', '.join(b.get('DataClasses') or [])}"
            for b in sorted(r.json(), key=lambda b: b.get("BreachDate", ""), reverse=True)
        }
        res.add("Filtraciones", f"HIBP: aparece en {len(breaches)} filtraciones", breaches,
                severity="high", source="Have I Been Pwned", url="https://haveibeenpwned.com/")

    p = await client.get(f"{API}/pasteaccount/{quote(target)}", headers=headers, timeout=30)
    if p.status_code == 404:
        return
    p.raise_for_status()
    pastes = [f"{x.get('Date') or '?'} · {x.get('Source')} · {x.get('Title') or x.get('Id')}" for x in p.json()]
    if pastes:
        res.add("Filtraciones", f"HIBP: aparece en {len(pastes)} pastes", pastes,
                severity="high", source="Have I Been Pwned")
