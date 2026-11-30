"""LeakIX (https://docs.leakix.net/docs/api/) — servicios expuestos y fugas detectadas."""
from __future__ import annotations

from osint.core.models import ModuleResult


async def _lookup(kind: str, target: str, res: ModuleResult, client, key: str, category: str) -> None:
    r = await client.get(f"https://leakix.net/{kind}/{target}",
                         headers={"api-key": key, "accept": "application/json"}, timeout=30)
    if r.status_code == 404:
        res.add(category, "LeakIX: sin resultados", source="LeakIX API")
        return
    r.raise_for_status()
    data = r.json() or {}
    url = f"https://leakix.net/{kind}/{target}"

    services = {}
    for s in data.get("Services") or []:
        software = (s.get("service") or {}).get("software") or {}
        name = " ".join(x for x in (software.get("name"), software.get("version")) if x)
        services[f"{s.get('host') or s.get('ip')}:{s.get('port')}"] = name or s.get("protocol", "?")
    if services:
        res.add(category, f"LeakIX: {len(services)} servicios expuestos", services, source="LeakIX API", url=url)

    leaks = data.get("Leaks") or []
    if leaks:
        details = {}
        for i, leak in enumerate(leaks[:30], 1):
            info = leak.get("leak") or {}
            details[f"{i}. {leak.get('event_source', '?')} ({info.get('severity') or leak.get('severity', '?')})"] = \
                (leak.get("summary") or "")[:200]
        res.add(category, f"LeakIX: {len(leaks)} fugas/exposiciones detectadas", details,
                severity="high", source="LeakIX API", url=url)
    if not services and not leaks:
        res.add(category, "LeakIX: sin servicios ni fugas registradas", source="LeakIX API")


async def domain(target: str, res: ModuleResult, client, key: str) -> None:
    await _lookup("domain", target, res, client, key, "Exposición")


async def ip(target: str, res: ModuleResult, client, key: str) -> None:
    await _lookup("host", target, res, client, key, target)
