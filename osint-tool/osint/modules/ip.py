"""Investigación de IPs (o hostnames): DNS inverso, geolocalización, ASN/RDAP y
puertos/vulnerabilidades conocidas vía Shodan InternetDB (gratis, sin API key)."""
from __future__ import annotations

import asyncio
import ipaddress
import socket

import dns.reversename

from osint.core.dnsutil import make_resolver, resolve
from osint.core.http import get_json
from osint.core.models import ModuleResult
from osint.core.rdap import rdap_ip
from osint.integrations import enrich

RISKY_PORTS = {
    21: "FTP", 23: "Telnet", 445: "SMB", 3389: "RDP", 3306: "MySQL", 5432: "PostgreSQL",
    6379: "Redis", 9200: "Elasticsearch", 27017: "MongoDB", 5900: "VNC", 11211: "Memcached",
    1433: "MSSQL", 2375: "Docker API", 5601: "Kibana", 8080: "HTTP-alt", 161: "SNMP",
}


async def run(target: str, client) -> ModuleResult:
    res = ModuleResult("ip", target.strip())
    target = target.strip()
    try:
        ips = [str(ipaddress.ip_address(target))]
    except ValueError:
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(target, None, type=socket.SOCK_STREAM)
            ips = sorted({i[4][0] for i in infos})
            res.add("Resolución", f"{target} resuelve a", ips, source="DNS")
        except OSError as exc:
            res.error("DNS", exc)
            return res

    resolver = make_resolver()
    for ip in ips[:5]:
        addr = ipaddress.ip_address(ip)
        if not addr.is_global:
            res.add(ip, "IP privada/reservada: no hay datos públicos", str(addr), source="local")
            continue
        await asyncio.gather(
            _rdns(ip, res, resolver),
            _internetdb(ip, res, client),
            _geo(ip, res, client),
            _rdap(ip, res, client),
            enrich("ip", ip, res, client),
        )
    return res


async def _rdns(ip: str, res: ModuleResult, resolver) -> None:
    ptr = await resolve(str(dns.reversename.from_address(ip)), "PTR", resolver)
    res.add(ip, "DNS inverso (PTR)", ptr or "sin PTR", source="DNS")


async def _internetdb(ip: str, res: ModuleResult, client) -> None:
    try:
        r = await client.get(f"https://internetdb.shodan.io/{ip}", timeout=20)
        if r.status_code == 404:
            res.add(ip, "Sin datos en Shodan InternetDB", source="Shodan InternetDB")
            return
        r.raise_for_status()
        data = r.json()
    except Exception as exc:
        res.error("Shodan InternetDB", exc)
        return

    url = f"https://www.shodan.io/host/{ip}"
    ports = data.get("ports", [])
    risky = {p: RISKY_PORTS[p] for p in ports if p in RISKY_PORTS}
    if ports:
        res.add(ip, "Puertos abiertos (Shodan)", ports, source="Shodan InternetDB",
                severity="medium" if risky else "info", url=url)
    if risky:
        res.add(ip, "Servicios sensibles expuestos", {str(p): s for p, s in risky.items()},
                severity="medium", source="Shodan InternetDB", url=url)
    for key, title in (("hostnames", "Hostnames"), ("cpes", "Software detectado (CPE)"), ("tags", "Etiquetas")):
        if data.get(key):
            res.add(ip, title, data[key], source="Shodan InternetDB", url=url)
    if data.get("vulns"):
        res.add(ip, f"{len(data['vulns'])} vulnerabilidades conocidas (CVE)",
                {cve: f"https://nvd.nist.gov/vuln/detail/{cve}" for cve in sorted(data["vulns"])},
                severity="high", source="Shodan InternetDB", url=url)


async def _geo(ip: str, res: ModuleResult, client) -> None:
    fields = "status,message,country,regionName,city,zip,lat,lon,isp,org,as,mobile,proxy,hosting"
    try:
        # ip-api.com: gratis para uso no comercial (solo HTTP en el plan gratuito)
        data = await get_json(client, f"http://ip-api.com/json/{ip}", params={"fields": fields}, timeout=15)
    except Exception as exc:
        res.error("ip-api", exc)
        return
    if data.get("status") != "success":
        res.error("ip-api", data.get("message", "fallo"))
        return
    data.pop("status", None)
    res.add(ip, "Geolocalización y proveedor", data, source="ip-api.com",
            url=f"https://www.google.com/maps?q={data.get('lat')},{data.get('lon')}")
    flags = [name for name in ("proxy", "hosting", "mobile") if data.get(name)]
    if flags:
        res.add(ip, "Tipo de conexión", flags, source="ip-api.com")


async def _rdap(ip: str, res: ModuleResult, client) -> None:
    try:
        data, url = await rdap_ip(client, ip)
    except Exception as exc:
        res.error("RDAP", exc)
        return
    info = {
        "red": data.get("name"),
        "handle": data.get("handle"),
        "rango": f"{data.get('startAddress')} - {data.get('endAddress')}",
        "país": data.get("country"),
    }
    owners = []
    for ent in data.get("entities", []):
        for item in ent.get("vcardArray", [None, []])[1]:
            if item[0] == "fn":
                owners.append(item[3])
    if owners:
        info["entidades"] = sorted(set(owners))
    res.add(ip, "Titular del bloque de red (RDAP)", {k: v for k, v in info.items() if v},
            source="RDAP", url=url)
