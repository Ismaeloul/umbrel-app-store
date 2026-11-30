"""Tests de módulos sin red (respuestas simuladas)."""
import asyncio

import httpx

from osint.core.plans import footprint_jobs
from osint.modules import dorks, web


def test_usernames_sin_duplicados_por_mayusculas():
    jobs = footprint_jobs(emails=["anagarcia@gmail.com"], usernames=["Anagarcia", "Otro"])
    users = [j.target for j in jobs if j.module.startswith("username")]
    assert users == ["Anagarcia", "Otro"]


def test_web_sin_https_se_reporta():
    def handler(request: httpx.Request):
        if request.url.scheme == "https":
            raise httpx.ConnectError("sin https", request=request)
        if request.url.path == "/":
            return httpx.Response(200, html="<title>Hola</title>")
        return httpx.Response(404)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            return await web.run("ejemplo.es", c)

    res = asyncio.run(go())
    titles = [f.title for f in res.findings]
    assert "La web no funciona por HTTPS: solo responde por HTTP (sin cifrar)" in titles
    assert any(f.title == "Título" and f.value == "Hola" for f in res.findings)
    assert not res.errors


def test_dorks_variantes_de_nombre():
    res = asyncio.run(dorks.run("Juan Pérez García López", kind="name"))
    var = next(f for f in res.findings if f.title == "Variantes del nombre")
    assert set(var.value) >= {"Nombre + primer apellido", "Apellido + nombre", "Nombre + dos apellidos"}
    short = asyncio.run(dorks.run("Juan Pérez", kind="name"))
    var = next(f for f in short.findings if f.title == "Variantes del nombre")
    assert "Nombre + dos apellidos" not in var.value and "Nombre + primer apellido" not in var.value
