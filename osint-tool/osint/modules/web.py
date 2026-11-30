"""Análisis de una web: cabeceras de seguridad, tecnologías, certificado TLS, robots.txt,
security.txt, sitemap, emails y redes sociales enlazadas."""
from __future__ import annotations

import asyncio
import re
import socket
import ssl
import time
from urllib.parse import urlparse

from osint.core.models import ModuleResult

SECURITY_HEADERS = {
    "strict-transport-security": "HSTS: fuerza HTTPS",
    "content-security-policy": "CSP: mitiga XSS",
    "x-frame-options": "Protege contra clickjacking",
    "x-content-type-options": "Evita MIME sniffing",
    "referrer-policy": "Controla qué se filtra en el Referer",
    "permissions-policy": "Limita APIs del navegador",
}
LEAKY_HEADERS = ("server", "x-powered-by", "x-aspnet-version", "x-aspnetmvc-version", "x-generator", "via")

TECH_MARKERS = {
    "WordPress": [r"wp-content/", r"wp-includes/"],
    "Joomla": [r"/media/jui/", r"content=\"Joomla"],
    "Drupal": [r"Drupal\.settings", r"/sites/default/files"],
    "Shopify": [r"cdn\.shopify\.com"],
    "Wix": [r"static\.wixstatic\.com"],
    "Squarespace": [r"static1\.squarespace\.com"],
    "Next.js": [r"/_next/static"],
    "Nuxt": [r"/_nuxt/"],
    "React": [r"data-reactroot", r"react-dom"],
    "Vue.js": [r"data-v-[0-9a-f]{8}"],
    "Angular": [r"ng-version="],
    "jQuery": [r"jquery[.-][0-9.]*(\.min)?\.js"],
    "Bootstrap": [r"bootstrap(\.min)?\.(css|js)"],
    "Google Analytics": [r"googletagmanager\.com/gtag", r"google-analytics\.com"],
    "Google Tag Manager": [r"googletagmanager\.com/gtm\.js"],
    "Cloudflare": [r"cdn-cgi/"],
    "reCAPTCHA": [r"google\.com/recaptcha"],
}
COOKIE_TECH = {"phpsessid": "PHP", "jsessionid": "Java", "asp.net_sessionid": "ASP.NET",
               "laravel_session": "Laravel", "csrftoken": "Django", "wordpress_": "WordPress",
               "__cf_bm": "Cloudflare", "connect.sid": "Express (Node.js)"}

SOCIAL_RE = re.compile(
    r"https?://(?:www\.)?(?:twitter\.com|x\.com|facebook\.com|instagram\.com|linkedin\.com/(?:in|company)|"
    r"github\.com|youtube\.com|tiktok\.com|t\.me|discord\.gg|twitch\.tv)/[A-Za-z0-9_.\-/@]+",
    re.I,
)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
COMMENT_RE = re.compile(r"<!--(.*?)-->", re.S)
COMMENT_KEYWORDS = re.compile(r"todo|fixme|password|passwd|pwd|admin|key|token|secret|debug|test|api", re.I)


def normalize_url(target: str) -> str:
    t = target.strip()
    if not re.match(r"^https?://", t, re.I):
        t = "https://" + t
    return t


async def run(target: str, client) -> ModuleResult:
    url = normalize_url(target)
    res = ModuleResult("web", url)
    host = urlparse(url).hostname or ""

    r = None
    tried = []
    candidates = [url]
    if url.startswith("https://"):
        if not host.startswith("www."):
            candidates.append(url.replace("https://", "https://www.", 1))
        candidates.append(url.replace("https://", "http://", 1))
    for candidate in candidates:
        try:
            r = await client.get(candidate, timeout=25)
            break
        except Exception as exc:
            tried.append(f"{candidate} → {exc.__class__.__name__}")

    if r is None:
        res.add("HTTP", "La web no responde (ni HTTPS ni HTTP)", tried, severity="info", source="HTTP")
        return res
    if tried:
        if r.url.scheme == "http":
            res.add("HTTP", "La web no funciona por HTTPS: solo responde por HTTP (sin cifrar)",
                    tried, severity="medium", source="HTTP")
        else:
            res.add("HTTP", f"Solo responde en {r.url.host}", tried, source="HTTP")
    base = f"{r.url.scheme}://{r.url.host}"
    host = r.url.host

    tasks = [_robots(base, res, client), _well_known(base, res, client)]
    if r.url.scheme == "https" or not tried:
        tasks += [_tls(host, res), _http_redirect(host, res, client)]
    if r is not None:
        _analyze_response(r, res)
    await asyncio.gather(*tasks)
    return res


def _analyze_response(r, res: ModuleResult) -> None:
    res.add("HTTP", "Respuesta", {
        "url_final": str(r.url),
        "estado": r.status_code,
        "redirecciones": [str(h.url) for h in r.history] or "ninguna",
    }, source="HTTP")

    headers = {k.lower(): v for k, v in r.headers.items()}
    missing = {h: desc for h, desc in SECURITY_HEADERS.items() if h not in headers}
    present = {h: headers[h] for h in SECURITY_HEADERS if h in headers}
    if present:
        res.add("Cabeceras", "Cabeceras de seguridad presentes", present, source="HTTP")
    if missing:
        res.add("Cabeceras", f"Faltan {len(missing)} cabeceras de seguridad", missing,
                severity="low" if len(missing) < 4 else "medium", source="HTTP")
    leaky = {h: headers[h] for h in LEAKY_HEADERS if h in headers}
    if leaky:
        sev = "low" if any(re.search(r"\d", v) for v in leaky.values()) else "info"
        res.add("Cabeceras", "Cabeceras que revelan tecnología/versiones", leaky, severity=sev, source="HTTP")

    body = r.text[:2_000_000]
    tech = {name for name, pats in TECH_MARKERS.items() if any(re.search(p, body, re.I) for p in pats)}
    gen = re.search(r'<meta[^>]+name=["\']generator["\'][^>]+content=["\']([^"\']+)', body, re.I)
    if gen:
        tech.add(f"generator: {gen.group(1)}")
    for cookie in r.cookies.keys():
        for key, name in COOKIE_TECH.items():
            if cookie.lower().startswith(key):
                tech.add(name)
    if tech:
        res.add("Tecnologías", "Tecnologías detectadas", sorted(tech), source="huellas HTML/cookies")

    title = re.search(r"<title[^>]*>(.*?)</title>", body, re.I | re.S)
    if title:
        res.add("Contenido", "Título", " ".join(title.group(1).split())[:200], source="HTML")

    emails = sorted({e for e in EMAIL_RE.findall(body)
                     if not re.search(r"\.(png|jpe?g|gif|svg|webp|css|js)$", e, re.I)})[:50]
    if emails:
        res.add("Contenido", "Emails publicados en la página", emails, severity="low", source="HTML")
        for e in emails:
            res.entity("email", e.lower(), f"web {r.url.host}", url=str(r.url))

    socials = sorted({s.rstrip("/") for s in SOCIAL_RE.findall(body)})[:50]
    if socials:
        res.add("Contenido", "Redes sociales enlazadas", socials, source="HTML")
        for s in socials:
            res.entity("url", s, f"web {r.url.host}")

    comments = [" ".join(c.split())[:200] for c in COMMENT_RE.findall(body) if COMMENT_KEYWORDS.search(c)]
    if comments:
        res.add("Contenido", "Comentarios HTML con palabras interesantes", comments[:20],
                severity="low", source="HTML")


async def _tls(host: str, res: ModuleResult) -> None:
    def fetch():
        ctx = ssl.create_default_context()
        with socket.create_connection((host, 443), timeout=8) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as s:
                return s.getpeercert(), s.version()

    try:
        cert, version = await asyncio.to_thread(fetch)
    except ssl.SSLCertVerificationError as exc:
        res.add("TLS", "Certificado TLS NO válido", exc.verify_message or str(exc),
                severity="high", source="TLS")
        return
    except Exception as exc:
        res.error("TLS", exc)
        return

    def flat(name):
        return {k: v for rdn in name for k, v in rdn}

    expires = ssl.cert_time_to_seconds(cert["notAfter"])
    days = int((expires - time.time()) // 86400)
    res.add("TLS", "Certificado", {
        "sujeto": flat(cert.get("subject", ())).get("commonName"),
        "emisor": flat(cert.get("issuer", ())).get("organizationName"),
        "válido_desde": cert.get("notBefore"),
        "válido_hasta": cert.get("notAfter"),
        "días_restantes": days,
        "protocolo": version,
        "SANs": [v for k, v in cert.get("subjectAltName", ()) if k == "DNS"][:100],
    }, source="TLS", url=f"https://crt.sh/?q={host}")
    if days < 15:
        res.add("TLS", f"El certificado caduca en {days} días", severity="medium", source="TLS")
    if version in ("TLSv1", "TLSv1.1"):
        res.add("TLS", f"Protocolo obsoleto: {version}", severity="medium", source="TLS")


async def _http_redirect(host: str, res: ModuleResult, client) -> None:
    try:
        r = await client.get(f"http://{host}/", timeout=15)
        if r.url.scheme != "https":
            res.add("HTTP", "No redirige de HTTP a HTTPS", str(r.url), severity="medium", source="HTTP")
    except Exception:
        pass  # puerto 80 cerrado: no es un problema


async def _robots(url: str, res: ModuleResult, client) -> None:
    base = f"{urlparse(url).scheme}://{urlparse(url).netloc}"
    try:
        r = await client.get(f"{base}/robots.txt", timeout=15)
        if r.status_code == 200 and "text/plain" in r.headers.get("content-type", ""):
            disallow = [l.split(":", 1)[1].strip() for l in r.text.splitlines()
                        if l.lower().startswith("disallow:") and l.split(":", 1)[1].strip()]
            sitemaps = [l.split(":", 1)[1].strip() for l in r.text.splitlines() if l.lower().startswith("sitemap:")]
            res.add("Ficheros", "robots.txt", {"disallow": sorted(set(disallow))[:100] or "ninguno",
                                              "sitemaps": sitemaps or "ninguno"},
                    source="robots.txt", url=f"{base}/robots.txt")
        s = await client.get(f"{base}/sitemap.xml", timeout=15)
        if s.status_code == 200 and ("<urlset" in s.text or "<sitemapindex" in s.text):
            n = s.text.count("<loc>")
            res.add("Ficheros", "sitemap.xml", f"{n} URLs listadas", source="sitemap", url=f"{base}/sitemap.xml")
    except Exception as exc:
        res.error("robots/sitemap", exc)


async def _well_known(url: str, res: ModuleResult, client) -> None:
    base = f"{urlparse(url).scheme}://{urlparse(url).netloc}"
    try:
        r = await client.get(f"{base}/.well-known/security.txt", timeout=15)
        if r.status_code == 200 and "contact:" in r.text.lower():
            res.add("Ficheros", "security.txt presente", r.text.strip()[:1000], source="security.txt",
                    url=f"{base}/.well-known/security.txt")
        else:
            res.add("Ficheros", "Sin security.txt (recomendado para reportar vulnerabilidades)",
                    severity="info", source="security.txt")
    except Exception as exc:
        res.error("security.txt", exc)
