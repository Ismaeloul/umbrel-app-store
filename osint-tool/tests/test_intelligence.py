"""Tests del modo inteligente: extractores de perfiles, ficha de la persona y pivotado (sin red)."""
import asyncio

import httpx

from osint.core.correlate import build_card, pivot_jobs, social_username
from osint.core.plans import Job
from osint.modules import email as email_mod
from osint.modules import profiles


import pytest


@pytest.fixture(autouse=True)
def sin_pausa_entre_busquedas(monkeypatch):
    from osint.core import search
    monkeypatch.setattr(search, "MIN_INTERVAL", 0)


def run(coro_fn, handler):
    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
            return await coro_fn(c)
    return asyncio.run(go())


def test_extractor_github():
    def h(req):
        return httpx.Response(200, json={"name": "Ana García", "location": "Madrid", "bio": "Dev",
                                         "twitter_username": "anag", "avatar_url": "https://x/a.png",
                                         "created_at": "2015-01-01T00:00:00Z", "public_repos": 3})
    p = run(lambda c: profiles.github("anag", c), h)
    assert p["name"] == "Ana García" and p["links"] == {"X / Twitter": "anag"} and p["created"] == "2015-01-01"


def test_extractor_steam_xml():
    xml = ("<profile><steamID64>1</steamID64><steamID><![CDATA[anita]]></steamID><realname><![CDATA[Ana G]]>"
           "</realname><location>Sevilla, Spain</location><avatarFull><![CDATA[https://x/s.jpg]]></avatarFull></profile>")
    p = run(lambda c: profiles.steam("anag", c), lambda r: httpx.Response(200, text=xml))
    assert p["name"] == "Ana G" and p["location"] == "Sevilla, Spain" and p["extra"]["nombre visible"] == "anita"


def test_og_name_limpio():
    assert profiles.clean_og_name("Ana García (@anag) • Medium", "anag") == "Ana García"
    assert profiles.clean_og_name("Telegram: Contact @anag", "anag") is None
    assert profiles.clean_og_name("anag", "anag") is None
    assert profiles.clean_og_name("Sign Up", "anag", "Replit") is None
    assert profiles.clean_og_name("Ana García en Snapchat", "anag", "Snapchat") == "Ana García"


def test_sanitize():
    p = profiles.sanitize({"name": "Sign Up", "photo": "https://m.social/avatars/original/missing.png",
                           "bio": "Listen to ana | SoundCloud is an audio platform"}, "SoundCloud", "ana")
    assert p["name"] is None and p["photo"] is None and p["bio"] == "Listen to ana"


def test_email_github_commits_sin_token(monkeypatch):
    monkeypatch.delenv("OSINT_GITHUB", raising=False)

    def h(req):
        if req.url.path == "/search/commits":
            return httpx.Response(200, json={"total_count": 2, "items": [
                {"commit": {"author": {"name": "Ana García"}}, "author": {"login": "anag"},
                 "repository": {"full_name": "anag/web"}}]})
        if req.url.path == "/search/users":
            return httpx.Response(200, json={"items": []})
        return httpx.Response(404)

    from osint.core.models import ModuleResult
    res = ModuleResult("email", "ana@x.com")
    run(lambda c: email_mod._github("ana@x.com", res, c), h)
    assert {"type": "name", "value": "Ana García", "source": "GitHub (commits)"} in res.entities
    assert any(e["type"] == "username" and e["value"] == "anag" for e in res.entities)


def _results():
    return [
        {"module": "email", "target": "ana.garcia@gmail.com", "findings": [], "errors": [], "entities": [
            {"type": "email", "value": "ana.garcia@gmail.com", "source": "objetivo"},
            {"type": "name", "value": "Ana Garcia", "source": "deducido del email", "weak": True},
            {"type": "name", "value": "Ana García", "source": "GitHub (commits)"},
            {"type": "username", "value": "anag", "source": "GitHub (commits)", "platform": "GitHub"},
        ]},
        {"module": "username", "target": "anag", "findings": [], "errors": [], "entities": [
            {"type": "account", "value": "GitHub: anag", "source": "GitHub", "platform": "GitHub",
             "username": "anag", "url": "https://github.com/anag", "photo": "https://x/a.png", "name": "Ana García"},
            {"type": "name", "value": "Ana García", "source": "GitHub"},
            {"type": "name", "value": "anag", "source": "Steam"},  # nombre = username -> se descarta
            {"type": "location", "value": "Madrid", "source": "GitHub"},
            {"type": "url", "value": "https://x.com/ana_tw", "source": "GitHub"},
            {"type": "url", "value": "https://anagarcia.dev", "source": "GitHub"},
            {"type": "email", "value": "contacto@anagarcia.dev", "source": "GitLab"},
            {"type": "email", "value": "info@empresa.com", "source": "web empresa.com"},  # de webs: no se pivota
        ]},
    ]


def test_ficha():
    card = build_card(_results())
    assert card["headline"]["name"] == "Ana García" and card["headline"]["name_sources"] == 3
    assert card["names"][0]["count"] == 3          # GitHub commits + GitHub + email (agrupado sin tildes)
    assert all(n["value"] != "anag" for n in card["names"])
    assert card["headline"]["location"] == "Madrid"
    assert card["accounts"][0]["platform"] == "GitHub"
    assert card["photos"][0]["url"] == "https://x/a.png"


def test_pivotado():
    existing = [Job("email", "ana.garcia@gmail.com"), Job("username", "anag")]
    jobs = pivot_jobs(_results(), existing)
    got = {(j.module, j.target) for j in jobs}
    assert ("username", "ana_tw") in got                       # desde el enlace a X
    assert ("web", "https://anagarcia.dev") in got
    assert ("email", "contacto@anagarcia.dev") in got
    assert ("username", "anag") not in got                     # ya investigado
    assert ("email", "info@empresa.com") not in got            # visto en una web ajena
    assert all(j.origin for j in jobs)


def test_dorks_ejecutados_con_searxng():
    from osint.modules import dorks

    def h(req):
        if req.url.path == "/healthz":
            return httpx.Response(200, text="OK")
        q = req.url.params.get("q", "")
        if "reddit.com" in q:
            return httpx.Response(200, json={"results": [
                {"title": "Comentario de anag", "url": "https://reddit.com/r/x/comments/1", "content": "hola"},
                {"title": "dup", "url": "https://reddit.com/r/x/comments/1"}]})
        return httpx.Response(200, json={"results": []})

    res = run(lambda c: dorks.run("anag", c, kind="username", execute=True), h)
    web = [f for f in res.findings if f.category.startswith("Búsqueda web")]
    assert web and all("reddit" in str(f.value) for f in web)
    block = next(iter(web[0].value.values()))
    assert "Comentario de anag — hola" in block and len(block) == 2      # enlace a la búsqueda + 1 resultado (sin duplicado)
    summary = next(f for f in res.findings if f.title.startswith("Búsqueda automática"))
    assert summary.value["sin resultados (ocultas)"] > 5


def test_dorks_filtra_irrelevantes_y_enlaces_rotos():
    from osint.modules import dorks

    def h(req):
        if req.url.path == "/healthz":
            return httpx.Response(200, text="OK")
        return httpx.Response(200, json={"results": [
            {"title": "Ana García en LinkedIn", "url": "https://linkedin.com/in/ana", "content": "Madrid"},
            {"title": "Ana Juniors", "url": "https://facebook.com/x", "content": "otra persona"},           # homónimo
            {"title": "Gemini in Sheets", "url": "http:///go/v1/ASm6", "content": "anuncio Ana García"},  # roto
        ]})

    res = run(lambda c: dorks.run("Ana García López", c, kind="name", execute=True), h)
    text = str([f.value for f in res.findings if f.category.startswith("Búsqueda web")])
    assert "linkedin.com/in/ana" in text and "facebook.com/x" not in text and "/go/v1" not in text
    summary = next(f for f in res.findings if f.title.startswith("Búsqueda automática"))
    assert summary.value["descartados (no mencionan al objetivo)"] > 0


def test_buscadores_bloqueados_vuelve_a_enlaces():
    from osint.modules import dorks

    def h(req):
        if req.url.path == "/healthz":
            return httpx.Response(200, text="OK")
        return httpx.Response(200, json={"results": [], "unresponsive_engines": [["google", "CAPTCHA"]]})

    res = run(lambda c: dorks.run("anag", c, kind="username", execute=True), h)
    assert any("bloqueado temporalmente" in f.title for f in res.findings)
    assert any(f.category.startswith("Dorks") for f in res.findings)          # enlaces manuales de respaldo
    assert not any(f.title.startswith("Búsqueda automática: 0") for f in res.findings)


def test_dorks_sin_searxng_vuelve_a_enlaces():
    from osint.modules import dorks
    res = run(lambda c: dorks.run("anag", c, kind="username", execute=True), lambda r: httpx.Response(502))
    assert any("no disponible" in f.title for f in res.findings)
    assert any(f.category.startswith("Dorks") for f in res.findings)


def test_operadores_site_filetype():
    from osint.core.search import operators_match as m
    q = '"x" (site:github.com OR site:gitlab.com)'
    assert m(q, "https://github.com/ana/repo") and m(q, "https://gist.github.com/ana")
    assert not m(q, "https://whatsmyname.io/")                                   # Bing ignorando site:
    assert m("site:linkedin.com/in \"Ana\"", "https://es.linkedin.com/in/ana")
    assert not m("site:linkedin.com/in \"Ana\"", "https://www.linkedin.com/company/x")
    assert not m('"ana" -site:facebook.com', "https://www.facebook.com/ana")
    assert m('"ana" filetype:pdf', "https://x.com/cv.pdf") and not m('"ana" filetype:pdf', "https://x.com/cv")
    assert m('"ana" -inurl:"x" (site:x.com OR site:twitter.com)', "https://twitter.com/ana")


def test_url_de_perfil_exacta():
    from osint.modules.username import profile_matcher
    _, ig = profile_matcher("https://www.instagram.com/{}/", "Anag")
    assert ig("https://www.instagram.com/anag/") and ig("https://instagram.com/ANAG/reels/")
    assert not ig("https://www.instagram.com/anag_fan/") and not ig("https://www.instagram.com/p/xyz/")
    host, li = profile_matcher("https://www.linkedin.com/in/{}", "ana-g")
    assert host == "linkedin.com" and li("https://es.linkedin.com/in/ana-g") and not li("https://linkedin.com/company/ana-g")
    _, yt = profile_matcher("https://www.youtube.com/@{}", "anag")
    assert yt("https://www.youtube.com/@anag/videos") and not yt("https://www.youtube.com/watch?v=1")


def test_plataformas_protegidas_por_buscador_y_oembed():
    from osint.core.models import ModuleResult
    from osint.modules import username as um

    manual = [{"name": "Instagram", "url": "https://www.instagram.com/{}/"},
              {"name": "TikTok", "url": "https://www.tiktok.com/@{}"},
              {"name": "X / Twitter", "url": "https://x.com/{}"}]

    def h(req):
        if req.url.path == "/healthz":
            return httpx.Response(200, text="OK")
        if req.url.host == "www.tiktok.com":
            return httpx.Response(200, json={"author_name": "Ana TT", "author_url": "https://www.tiktok.com/@anag"})
        q = req.url.params.get("q", "")
        if "instagram.com" in q:
            return httpx.Response(200, json={"results": [
                {"title": "Fan de anag (@anag_fan) • Instagram", "url": "https://www.instagram.com/anag_fan/"},
                {"title": "Ana García (@anag) • Instagram photos and videos", "url": "https://www.instagram.com/anag/"}]})
        return httpx.Response(200, json={"results": []})                    # X: no indexado

    res = ModuleResult("username", "anag")
    run(lambda c: um._protected("anag", manual, res, c), h)
    titles = [f.title for f in res.findings]
    assert "Cuenta encontrada en Instagram · nombre visible: Ana García" in titles
    assert "Cuenta encontrada en TikTok · nombre visible: Ana TT" in titles
    pending = next(f for f in res.findings if f.category == "Comprobación manual")
    assert list(pending.value) == ["X / Twitter"] and "puede que existan" in pending.title
    assert {"type": "name", "value": "Ana García", "source": "Instagram (indexado en buscadores)"} in res.entities


def test_social_username():
    assert social_username("https://www.linkedin.com/in/ana-garcia") == ("LinkedIn", "ana-garcia")
    assert social_username("https://x.com/ana_tw/status/1") == ("X / Twitter", "ana_tw")
    assert social_username("https://ejemplo.com/ana") is None
