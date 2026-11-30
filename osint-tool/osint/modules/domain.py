"""Reconocimiento de dominios: DNS, seguridad del correo, RDAP/WHOIS, subdominios,
transferencia de zona e histórico en Wayback Machine. Solo fuentes gratuitas sin API key."""
from __future__ import annotations

import asyncio
import re
import socket

import dns.query
import dns.zone

from osint.core.dnsutil import make_resolver, resolve
from osint.core.http import get_json
from osint.core.models import ModuleResult
from osint.core.rdap import rdap_domain, registrable, whois_domain
from osint.integrations import enrich

RECORD_TYPES = ["A", "AAAA", "MX", "NS", "TXT", "SOA", "CAA"]

TXT_SERVICES = {
    "google-site-verification": "Google (Search Console / Workspace)",
    "ms=": "Microsoft 365",
    "facebook-domain-verification": "Meta / Facebook",
    "apple-domain-verification": "Apple",
    "atlassian-domain-verification": "Atlassian",
    "docusign": "DocuSign",
    "stripe-verification": "Stripe",
    "zoom-domain-verification": "Zoom",
    "hubspot": "HubSpot",
    "adobe-idp-site-verification": "Adobe",
    "globalsign": "GlobalSign",
    "_github-challenge": "GitHub",
    "openai-domain-verification": "OpenAI",
    "brevo-code": "Brevo",
    "mailchimp": "Mailchimp",
    "include:_spf.google.com": "Google Workspace (correo)",
    "include:spf.protection.outlook.com": "Microsoft 365 (correo)",
    "include:mailgun.org": "Mailgun",
    "include:sendgrid.net": "SendGrid",
    "include:amazonses.com": "Amazon SES",
}

SENSITIVE_SUBDOMAIN = re.compile(
    r"(^|[.-])(dev|test|staging|stage|preprod|uat|qa|admin|panel|vpn|jenkins|gitlab|git|"
    r"jira|backup|bak|old|legacy|internal|intranet|db|sql|phpmyadmin|ftp|sftp|grafana|kibana|"
    r"elastic|api-dev|beta|demo|debug|mail|webmail|owa|remote|rdp)([.-]|$)",
    re.I,
)

INTERESTING_EXT = re.compile(
    r"\.(sql|bak|old|zip|rar|7z|tar|gz|env|log|conf|config|cfg|ini|yml|yaml|json|xml|"
    r"pdf|docx?|xlsx?|pptx?|csv|txt|key|pem|p12|pfx|db|sqlite|swp)(\?|$)",
    re.I,
)


def normalize(target: str) -> str:
    t = target.strip().lower()
    t = re.sub(r"^[a-z][a-z0-9+.-]*://", "", t)
    t = t.split("/")[0].split("?")[0].split("@")[-1].split(":")[0]
    return t.rstrip(".")


async def run(target: str, client) -> ModuleResult:
    domain = normalize(target)
    res = ModuleResult("domain", domain)
    resolver = make_resolver()
    await asyncio.gather(
        _dns(domain, res, resolver),
        _rdap(domain, res, client),
        _subdomains(domain, res, client, resolver),
        _wayback(domain, res, client),
        enrich("domain", domain, res, client),
    )
    return res


# --------------------------------------------------------------------------- DNS
async def _dns(domain: str, res: ModuleResult, resolver) -> None:
    try:
        values = await asyncio.gather(*(resolve(domain, t, resolver) for t in RECORD_TYPES))
        records = dict(zip(RECORD_TYPES, values))
        if not any(records.values()):
            res.add("DNS", "El dominio no tiene registros DNS (¿existe?)", severity="info", source="DNS")
            return
        for rtype, vals in records.items():
            if vals:
                res.add("DNS", f"Registros {rtype}", vals, source="DNS")

        # --- Seguridad del correo (SPF / DMARC)
        spf = [v for v in records["TXT"] if "v=spf1" in v.lower()]
        if not spf:
            res.add("Seguridad email", "Sin registro SPF",
                    "Otros servidores podrían enviar correo suplantando a este dominio",
                    severity="medium", source="DNS")
        else:
            spf_txt = " ".join(spf).lower()
            if "+all" in spf_txt:
                res.add("Seguridad email", "SPF con '+all' (permite a cualquiera enviar)", spf,
                        severity="high", source="DNS")
            elif "?all" in spf_txt:
                res.add("Seguridad email", "SPF con '?all' (neutral, no protege)", spf,
                        severity="medium", source="DNS")
            else:
                res.add("Seguridad email", "SPF configurado", spf, source="DNS")

        dmarc = [v for v in await resolve(f"_dmarc.{domain}", "TXT", resolver) if "v=dmarc1" in v.lower()]
        if not dmarc:
            res.add("Seguridad email", "Sin registro DMARC",
                    "Los receptores no saben qué hacer con correos que suplanten al dominio",
                    severity="medium", source="DNS")
        elif "p=none" in " ".join(dmarc).lower().replace(" ", ""):
            res.add("Seguridad email", "DMARC en modo p=none (solo monitoriza)", dmarc,
                    severity="low", source="DNS")
        else:
            res.add("Seguridad email", "DMARC configurado", dmarc, source="DNS")

        # --- Servicios de terceros revelados por TXT/SPF
        txt_all = " ".join(records["TXT"]).lower()
        services = sorted({svc for key, svc in TXT_SERVICES.items() if key in txt_all})
        if services:
            res.add("Servicios", "Servicios de terceros revelados por los TXT", services,
                    severity="low", source="DNS")

        # --- Transferencia de zona (AXFR)
        if records["NS"]:
            await _axfr(domain, records["NS"], res)
    except Exception as exc:
        res.error("DNS", exc)


async def _axfr(domain: str, nameservers: list[str], res: ModuleResult) -> None:
    def attempt(ns: str) -> list[str]:
        ip = socket.gethostbyname(ns.rstrip("."))
        zone = dns.zone.from_xfr(dns.query.xfr(ip, domain, timeout=5, lifetime=10))
        return sorted(str(name) for name in zone.nodes.keys())

    async def try_ns(ns: str):
        try:
            return ns, await asyncio.wait_for(asyncio.to_thread(attempt, ns), timeout=15)
        except Exception:
            return ns, None

    leaked = False
    for ns, names in await asyncio.gather(*(try_ns(ns) for ns in nameservers)):
        if names:
            leaked = True
            res.add("DNS", f"¡Transferencia de zona (AXFR) permitida en {ns}!",
                    names[:300], severity="high", source="AXFR")
    if not leaked:
        res.add("DNS", "Transferencia de zona (AXFR) denegada en todos los NS", source="AXFR")


# --------------------------------------------------------------------------- RDAP / WHOIS
def _vcard(entity: dict, field: str) -> str | None:
    try:
        for item in entity.get("vcardArray", [None, []])[1]:
            if item[0] == field:
                return item[3] if isinstance(item[3], str) else str(item[3])
    except (IndexError, TypeError):
        pass
    return None


NO_PUBLIC_WHOIS = {"es"}  # whois.nic.es solo responde a IPs autorizadas
PRIVACY_WORDS = ("redact", "privacy", "privado", "not disclosed", "withheld", "data protected", "gdpr")


async def _rdap(domain: str, res: ModuleResult, client) -> None:
    reg = registrable(domain)
    try:
        data, url = await rdap_domain(client, reg)
    except Exception as exc:
        res.error("RDAP", exc)
        data, url = None, None
    if data is None:
        await _whois(reg, res)
        return

    info: dict = {}
    for ev in data.get("events", []):
        action = ev.get("eventAction")
        if action in ("registration", "expiration", "last changed"):
            info[action] = ev.get("eventDate")
    info["estado"] = data.get("status")
    info["nameservers"] = [ns.get("ldhName") for ns in data.get("nameservers", [])]

    for ent in data.get("entities", []):
        roles = ent.get("roles", [])
        if "registrar" in roles:
            info["registrar"] = _vcard(ent, "fn")
        if "registrant" in roles:
            name = _vcard(ent, "fn")
            email = _vcard(ent, "email")
            org = _vcard(ent, "org")
            visible = {k: v for k, v in {"nombre": name, "email": email, "org": org}.items()
                       if v and not any(w in v.lower() for w in PRIVACY_WORDS)}
            if visible:
                res.add("Registro", "Datos del titular visibles en WHOIS/RDAP", visible,
                        severity="medium", source="RDAP")

    res.add("Registro", f"Información de registro de {reg} (RDAP)", {k: v for k, v in info.items() if v},
            source="RDAP", url=url)


async def _whois(reg: str, res: ModuleResult) -> None:
    tld = reg.rsplit(".", 1)[-1]
    result = None
    if tld not in NO_PUBLIC_WHOIS:
        try:
            result = await whois_domain(reg)
        except Exception as exc:
            res.error("WHOIS", exc)
    if not result or not any(k != "respuesta" for k in result[0]):
        hint = {"es": "Red.es no publica RDAP ni WHOIS abierto: consulta a mano en https://www.dominios.es"}
        res.add("Registro", f"El registro de .{tld} no ofrece datos públicos automatizables",
                hint.get(tld, "Prueba con una web de WHOIS"), source="RDAP/WHOIS")
        return
    fields, server = result
    owner = {k: fields[k] for k in ("titular", "email titular") if k in fields
             and not any(w in fields[k].lower() for w in PRIVACY_WORDS)}
    if owner:
        res.add("Registro", "Datos del titular visibles en WHOIS", owner, severity="medium", source="WHOIS")
    res.add("Registro", f"Información de registro de {reg} (WHOIS {server})", fields, source="WHOIS")


# --------------------------------------------------------------------------- Subdominios
async def _crtsh(domain: str, client) -> set[str]:
    r = await client.get("https://crt.sh/", params={"q": f"%.{domain}", "output": "json"}, timeout=60)
    r.raise_for_status()
    names: set[str] = set()
    for entry in r.json():
        for n in entry.get("name_value", "").split("\n"):
            names.add(n)
    return names


async def _certspotter(domain: str, client) -> set[str]:
    data = await get_json(
        client,
        "https://api.certspotter.com/v1/issuances",
        params={"domain": domain, "include_subdomains": "true", "expand": "dns_names"},
        timeout=30,
    )
    return {n for item in data for n in item.get("dns_names", [])}


async def _hackertarget(domain: str, client) -> set[str]:
    r = await client.get("https://api.hackertarget.com/hostsearch/", params={"q": domain}, timeout=30)
    r.raise_for_status()
    if "error" in r.text.lower() or "API count exceeded" in r.text:
        raise RuntimeError(r.text.strip()[:100])
    return {line.split(",")[0] for line in r.text.splitlines() if "," in line}


async def _subdomains(domain: str, res: ModuleResult, client, resolver) -> None:
    sources = {"crt.sh": _crtsh, "CertSpotter": _certspotter, "HackerTarget": _hackertarget}
    results = await asyncio.gather(*(fn(domain, client) for fn in sources.values()), return_exceptions=True)

    subs: set[str] = set()
    used = []
    for name, result in zip(sources, results):
        if isinstance(result, Exception):
            res.error(name, result)
            continue
        used.append(name)
        for n in result:
            n = n.strip().lower().lstrip("*.").rstrip(".")
            if n and (n == domain or n.endswith("." + domain)):
                subs.add(n)
    subs.discard(domain)
    if not subs:
        if used:
            res.add("Subdominios", "No se encontraron subdominios", source=", ".join(used))
        return

    # Resolver cuáles están vivos
    sem = asyncio.Semaphore(30)
    sorted_subs = sorted(subs)[:500]

    async def live(host: str):
        async with sem:
            return host, await resolve(host, "A", resolver)

    resolved = await asyncio.gather(*(live(h) for h in sorted_subs))
    alive = {h: ips for h, ips in resolved if ips}
    res.add("Subdominios", f"{len(subs)} subdominios encontrados ({len(alive)} resuelven)",
            {h: ", ".join(alive.get(h, [])) or "—" for h in sorted_subs},
            source=", ".join(used))

    sensitive = [h for h in alive if SENSITIVE_SUBDOMAIN.search(h.removesuffix("." + domain))]
    if sensitive:
        res.add("Subdominios", "Subdominios activos potencialmente sensibles", sensitive,
                severity="low", source="análisis")


# --------------------------------------------------------------------------- Wayback
async def _wayback(domain: str, res: ModuleResult, client) -> None:
    try:
        r = await client.get(
            "https://web.archive.org/cdx/search/cdx",
            params={"url": domain, "matchType": "domain", "output": "json", "fl": "original",
                    "collapse": "urlkey", "limit": "3000"},
            timeout=60,
        )
        r.raise_for_status()
        rows = r.json() if r.text.strip() else []
    except Exception as exc:
        res.error("Wayback", exc)
        return
    urls = [row[0] for row in rows[1:]] if rows else []
    res.add("Histórico", "URLs archivadas en Wayback Machine (dominio y subdominios)", len(urls),
            source="Wayback", url=f"https://web.archive.org/web/*/*.{domain}/*")
    interesting = sorted({u for u in urls if INTERESTING_EXT.search(u)})[:150]
    if interesting:
        res.add("Histórico", "Ficheros potencialmente interesantes archivados", interesting,
                severity="low", source="Wayback")
