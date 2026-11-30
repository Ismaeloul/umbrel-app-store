"""SecurityTrails (https://docs.securitytrails.com/reference) — subdominios."""
from __future__ import annotations

from osint.core.models import ModuleResult


async def domain(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"https://api.securitytrails.com/v1/domain/{target}/subdomains",
                         params={"children_only": "false"}, headers={"APIKEY": key}, timeout=30)
    r.raise_for_status()
    data = r.json()
    subs = sorted(f"{s}.{target}" for s in data.get("subdomains") or [])
    if subs:
        res.add("Subdominios", f"SecurityTrails: {data.get('subdomain_count', len(subs))} subdominios",
                subs[:500], source="SecurityTrails API",
                url=f"https://securitytrails.com/list/apex_domain/{target}")
