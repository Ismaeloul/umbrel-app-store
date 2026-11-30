"""Consulta del registro de dominios e IPs.

* Dominios: RDAP directamente al registro de cada TLD según el bootstrap oficial de IANA
  (sin pasar por rdap.org, que bloquea muchas consultas). Si el TLD no tiene RDAP, WHOIS
  clásico (puerto 43) siguiendo la referencia de whois.iana.org.
* IPs: RDAP de ARIN, que redirige al RIR correspondiente (RIPE, LACNIC, APNIC, AFRINIC).
"""
from __future__ import annotations

import asyncio
import re
import socket

import httpx

_BOOTSTRAP: list | None = None
RDAP_HEADERS = {"Accept": "application/rdap+json, application/json"}


def registrable(domain: str) -> str:
    """Aproximación al dominio registrable (sin lista de sufijos públicos)."""
    labels = domain.split(".")
    second_level = {"co", "com", "org", "net", "gov", "edu", "ac", "gob", "nom"}
    if len(labels) > 2 and labels[-2] in second_level and len(labels[-1]) == 2:
        return ".".join(labels[-3:])
    return ".".join(labels[-2:])


async def _rdap_base(client: httpx.AsyncClient, tld: str) -> str | None:
    global _BOOTSTRAP
    if _BOOTSTRAP is None:
        r = await client.get("https://data.iana.org/rdap/dns.json", timeout=20)
        r.raise_for_status()
        _BOOTSTRAP = r.json()["services"]
    for tlds, urls in _BOOTSTRAP:
        if tld in tlds:
            return next((u for u in urls if u.startswith("https")), urls[0])
    return None


async def rdap_domain(client: httpx.AsyncClient, domain: str) -> tuple[dict | None, str | None]:
    """Devuelve (datos RDAP, url) o (None, None) si el TLD no ofrece RDAP."""
    base = await _rdap_base(client, domain.rsplit(".", 1)[-1])
    if not base:
        return None, None
    url = base.rstrip("/") + f"/domain/{domain}"
    r = await client.get(url, headers=RDAP_HEADERS, timeout=25)
    r.raise_for_status()
    return r.json(), url


async def rdap_ip(client: httpx.AsyncClient, ip: str) -> tuple[dict, str]:
    r = await client.get(f"https://rdap.arin.net/registry/ip/{ip}", headers=RDAP_HEADERS, timeout=25)
    r.raise_for_status()
    return r.json(), str(r.url)


# --------------------------------------------------------------------------- WHOIS (puerto 43)
def _whois_query(server: str, query: str) -> str:
    with socket.create_connection((server, 43), timeout=10) as s:
        s.sendall((query + "\r\n").encode())
        chunks = []
        while True:
            data = s.recv(4096)
            if not data:
                break
            chunks.append(data)
    return b"".join(chunks).decode("utf-8", "replace")


WHOIS_FIELDS = {
    "registrar": r"^\s*(?:registrar|sponsoring registrar|registrar name)\s*:\s*(.+)$",
    "registration": r"^\s*(?:creation date|created|registered on|registration date)\s*:\s*(.+)$",
    "expiration": r"^\s*(?:registry expiry date|expiry date|expiration date|expires|paid-till)\s*:\s*(.+)$",
    "last changed": r"^\s*(?:updated date|last updated|changed|last modified)\s*:\s*(.+)$",
    "nameservers": r"^\s*(?:name server|nserver|nameserver)\s*:\s*(\S+)",
    "estado": r"^\s*(?:domain status|status)\s*:\s*(\S+)",
    "titular": r"^\s*(?:registrant name|registrant|holder|owner)\s*:\s*(.+)$",
    "email titular": r"^\s*(?:registrant email)\s*:\s*(.+)$",
}


async def whois_domain(domain: str) -> tuple[dict, str] | None:
    """WHOIS clásico. Devuelve (campos, servidor) o None si el TLD no tiene WHOIS público."""
    def run():
        tld = domain.rsplit(".", 1)[-1]
        iana = _whois_query("whois.iana.org", tld)
        m = re.search(r"^whois:\s*(\S+)", iana, re.M | re.I)
        if not m:
            return None
        server = m.group(1)
        text = _whois_query(server, domain)
        fields: dict = {}
        for key, pattern in WHOIS_FIELDS.items():
            found = [v.strip() for v in re.findall(pattern, text, re.M | re.I) if v.strip()]
            if found:
                fields[key] = sorted(set(found)) if key in ("nameservers", "estado") else found[0]
        if not fields and text.strip():
            fields["respuesta"] = text.strip()[:500]
        return fields, server

    return await asyncio.wait_for(asyncio.to_thread(run), timeout=30)
