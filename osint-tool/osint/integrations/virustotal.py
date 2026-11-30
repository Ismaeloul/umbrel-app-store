"""VirusTotal API v3 (https://docs.virustotal.com/reference/overview)."""
from __future__ import annotations

from osint.core.models import ModuleResult

API = "https://www.virustotal.com/api/v3"


def _verdict(res: ModuleResult, category: str, attrs: dict, url: str) -> None:
    stats = attrs.get("last_analysis_stats") or {}
    malicious, suspicious = stats.get("malicious", 0), stats.get("suspicious", 0)
    sev = "high" if malicious else "medium" if suspicious else "info"
    title = (f"VirusTotal: {malicious} motores lo marcan como malicioso" if malicious
             else f"VirusTotal: {suspicious} motores lo marcan como sospechoso" if suspicious
             else "VirusTotal: sin detecciones")
    info = {"detecciones": stats, "reputación": attrs.get("reputation")}
    cats = sorted(set((attrs.get("categories") or {}).values()))
    if cats:
        info["categorías"] = cats
    for k in ("as_owner", "asn", "country", "network", "registrar"):
        if attrs.get(k):
            info[k] = attrs[k]
    res.add(category, title, info, severity=sev, source="VirusTotal API", url=url)


async def domain(target: str, res: ModuleResult, client, key: str) -> None:
    headers = {"x-apikey": key}
    r = await client.get(f"{API}/domains/{target}", headers=headers, timeout=30)
    r.raise_for_status()
    _verdict(res, "Reputación", r.json().get("data", {}).get("attributes", {}),
             f"https://www.virustotal.com/gui/domain/{target}")

    s = await client.get(f"{API}/domains/{target}/subdomains", params={"limit": 40}, headers=headers, timeout=30)
    s.raise_for_status()
    subs = sorted(item.get("id") for item in s.json().get("data", []) if item.get("id"))
    if subs:
        res.add("Subdominios", f"VirusTotal: {len(subs)} subdominios", subs, source="VirusTotal API")


async def ip(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"{API}/ip_addresses/{target}", headers={"x-apikey": key}, timeout=30)
    r.raise_for_status()
    _verdict(res, target, r.json().get("data", {}).get("attributes", {}),
             f"https://www.virustotal.com/gui/ip-address/{target}")
