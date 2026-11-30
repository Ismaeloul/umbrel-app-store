"""Tests de las integraciones con API key usando respuestas simuladas (sin red ni keys reales).
Ejecutar: python -m pytest -q
"""
import asyncio

import httpx
import pytest

from osint.core import config
from osint.core.models import ModuleResult
from osint.integrations import SERVICES, enrich

# Respuestas simuladas según el formato documentado de cada API
FAKE = {
    ("api.shodan.io", "/shodan/host/1.2.3.4"): {
        "org": "Ejemplo SA", "os": "Linux", "country_name": "Spain", "hostnames": ["h.example.com"],
        "data": [{"port": 22, "transport": "tcp", "product": "OpenSSH", "version": "8.9"},
                 {"port": 3306, "transport": "tcp", "product": "MySQL"}],
        "vulns": ["CVE-2023-38408"],
    },
    ("www.virustotal.com", "/api/v3/domains/example.com"): {
        "data": {"attributes": {"last_analysis_stats": {"malicious": 2, "suspicious": 0, "harmless": 60},
                                "reputation": -5, "categories": {"x": "phishing"}}}},
    ("www.virustotal.com", "/api/v3/domains/example.com/subdomains"): {
        "data": [{"id": "a.example.com"}, {"id": "b.example.com"}]},
    ("www.virustotal.com", "/api/v3/ip_addresses/1.2.3.4"): {
        "data": {"attributes": {"last_analysis_stats": {"malicious": 0, "suspicious": 0}, "as_owner": "ACME"}}},
    ("leakix.net", "/domain/example.com"): {
        "Services": [{"host": "example.com", "port": 443, "protocol": "https",
                      "service": {"software": {"name": "nginx", "version": "1.18"}}}],
        "Leaks": [{"event_source": "GitConfigHttpPlugin", "severity": "high", "summary": ".git/config expuesto"}]},
    ("leakix.net", "/host/1.2.3.4"): {"Services": [], "Leaks": []},
    ("api.hunter.io", "/v2/domain-search"): {
        "data": {"pattern": "{first}.{last}", "emails": [
            {"value": "ana.garcia@example.com", "first_name": "Ana", "last_name": "García",
             "position": "CTO", "confidence": 94, "sources": [{"uri": "https://x"}]}]},
        "meta": {"results": 1}},
    ("api.hunter.io", "/v2/email-verifier"): {
        "data": {"status": "valid", "result": "deliverable", "score": 90, "webmail": False,
                 "disposable": False, "sources": [{"uri": "https://blog.example.com/contacto"}]}},
    ("api.securitytrails.com", "/v1/domain/example.com/subdomains"): {
        "subdomains": ["www", "mail", "dev"], "subdomain_count": 3},
    ("haveibeenpwned.com", "/api/v3/breachedaccount/yo%40example.com"): [
        {"Name": "Adobe", "Title": "Adobe", "BreachDate": "2013-10-04", "DataClasses": ["Email addresses", "Passwords"]}],
    ("api.github.com", "/search/code"): {
        "total_count": 1, "items": [{"path": "config.py", "html_url": "https://github.com/u/r/blob/main/config.py",
                                     "repository": {"full_name": "u/r"}}]},
    ("api.github.com", "/search/commits"): {
        "total_count": 2, "items": [
            {"repository": {"full_name": "yo/proyecto"}, "commit": {"author": {"name": "Yo Mismo"}}},
            {"repository": {"full_name": "yo/otro"}, "commit": {"author": {"name": "yomismo"}}}]},
}
NOT_FOUND = {("haveibeenpwned.com", "/api/v3/pasteaccount/yo%40example.com")}


def handler(request: httpx.Request) -> httpx.Response:
    key = (request.url.host, request.url.raw_path.decode().split("?")[0])
    if key in NOT_FOUND:
        return httpx.Response(404)
    if key not in FAKE:
        return httpx.Response(500, json={"error": f"ruta no simulada {key}"})
    return httpx.Response(200, json=FAKE[key])


@pytest.fixture
def all_keys(monkeypatch):
    for s in SERVICES:
        monkeypatch.setenv(f"OSINT_{s.name.upper()}", "clave-de-prueba-123")


@pytest.fixture(autouse=True)
def no_config_file(monkeypatch, tmp_path):
    monkeypatch.setattr(config, "CONFIG_FILE", tmp_path / "config.toml")
    monkeypatch.setattr(config, "CONFIG_DIR", tmp_path)
    for s in SERVICES:
        monkeypatch.delenv(f"OSINT_{s.name.upper()}", raising=False)


def run(kind, target, transport=None):
    async def go():
        async with httpx.AsyncClient(transport=transport or httpx.MockTransport(handler)) as client:
            res = ModuleResult(kind, target)
            await enrich(kind, target, res, client)
            return res
    return asyncio.run(go())


def titles(res):
    return " | ".join(f.title for f in res.findings)


def test_sin_keys_no_hace_peticiones():
    calls = []
    transport = httpx.MockTransport(lambda r: calls.append(r) or httpx.Response(500))
    for kind, target in (("domain", "example.com"), ("ip", "1.2.3.4"), ("email", "yo@example.com")):
        res = run(kind, target, transport)
        assert not res.findings and not res.errors
    assert calls == []


def test_domain(all_keys):
    res = run("domain", "example.com")
    assert not res.errors, res.errors
    t = titles(res)
    assert "VirusTotal: 2 motores lo marcan como malicioso" in t
    assert "VirusTotal: 2 subdominios" in t
    assert "LeakIX: 1 fugas" in t and "LeakIX: 1 servicios" in t
    assert "Hunter: 1 emails públicos" in t
    assert "SecurityTrails: 3 subdominios" in t
    assert "GitHub: 1 ficheros de código" in t
    sev = {f.title: f.severity for f in res.findings}
    assert sev["VirusTotal: 2 motores lo marcan como malicioso"] == "high"


def test_ip(all_keys):
    res = run("ip", "1.2.3.4")
    assert not res.errors, res.errors
    t = titles(res)
    assert "Shodan: 2 servicios con banner" in t
    assert "Shodan: 1 vulnerabilidades (CVE)" in t
    assert "VirusTotal: sin detecciones" in t
    assert "LeakIX: sin servicios ni fugas" in t
    banner = next(f for f in res.findings if f.title.startswith("Shodan: 2 servicios"))
    assert banner.value["22/tcp"] == "OpenSSH 8.9" and banner.severity == "medium"  # MySQL expuesto


def test_email(all_keys):
    res = run("email", "yo@example.com")
    assert not res.errors, res.errors
    t = titles(res)
    assert "HIBP: aparece en 1 filtraciones" in t
    assert "Hunter: el email aparece publicado en 1 página(s)" in t


def test_key_invalida(monkeypatch):
    monkeypatch.setenv("OSINT_SHODAN", "mala")
    res = run("ip", "1.2.3.4", httpx.MockTransport(lambda r: httpx.Response(401)))
    assert any("API key inválida" in e for e in res.errors)


def test_config_guardar_y_borrar():
    assert config.get_key("shodan") is None
    config.set_key("shodan", 'abc"123')
    assert config.get_key("shodan") == 'abc"123'
    assert config.key_source("shodan") == "config.toml"
    assert config.unset_key("shodan") and config.get_key("shodan") is None


def test_env_tiene_prioridad(monkeypatch):
    config.set_key("hunter", "del-fichero")
    monkeypatch.setenv("OSINT_HUNTER", "del-entorno")
    assert config.get_key("hunter") == "del-entorno"
