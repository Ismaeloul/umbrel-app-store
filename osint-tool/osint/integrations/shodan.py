"""Shodan (https://developer.shodan.io/api) — búsqueda completa de un host."""
from __future__ import annotations

from osint.core.models import ModuleResult

RISKY_PORTS = {21, 23, 445, 3389, 3306, 5432, 6379, 9200, 27017, 5900, 11211, 1433, 2375, 5601, 161}


async def ip(target: str, res: ModuleResult, client, key: str) -> None:
    r = await client.get(f"https://api.shodan.io/shodan/host/{target}", params={"key": key}, timeout=30)
    if r.status_code == 404:
        res.add(target, "Shodan: sin información de este host", source="Shodan API")
        return
    r.raise_for_status()
    data = r.json()
    url = f"https://www.shodan.io/host/{target}"

    res.add(target, "Shodan: resumen del host", {k: v for k, v in {
        "organización": data.get("org"), "ISP": data.get("isp"), "ASN": data.get("asn"),
        "SO": data.get("os"), "país": data.get("country_name"), "ciudad": data.get("city"),
        "hostnames": data.get("hostnames"), "dominios": data.get("domains"),
        "última actualización": data.get("last_update"),
    }.items() if v}, source="Shodan API", url=url)

    services = {}
    for s in data.get("data", []):
        label = f"{s.get('port')}/{s.get('transport', 'tcp')}"
        desc = " ".join(str(x) for x in (s.get("product"), s.get("version")) if x) or s.get("_shodan", {}).get("module", "?")
        title = (s.get("http") or {}).get("title")
        services[label] = desc + (f" · «{title}»" if title else "")
    if services:
        risky = any(int(p.split("/")[0]) in RISKY_PORTS for p in services)
        res.add(target, f"Shodan: {len(services)} servicios con banner", services,
                severity="medium" if risky else "info", source="Shodan API", url=url)

    vulns = data.get("vulns") or []
    if isinstance(vulns, dict):
        vulns = list(vulns)
    if vulns:
        res.add(target, f"Shodan: {len(vulns)} vulnerabilidades (CVE)",
                {cve: f"https://nvd.nist.gov/vuln/detail/{cve}" for cve in sorted(vulns)},
                severity="high", source="Shodan API", url=url)
