"""Tests del modo servidor/contenedor (Umbrel)."""
from fastapi.testclient import TestClient

from osint.core import config
from osint.web import peers, server

ROUTES = (
    "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
    "eth0\t00000000\t0100140A\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
    "eth0\t0000140A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"
)


def test_puerta_de_enlace():
    assert peers.default_gateway(ROUTES) == "10.20.0.1"
    assert peers.default_gateway("cabecera\n") is None


def test_peers_auto(tmp_path, monkeypatch):
    f = tmp_path / "route"
    f.write_text(ROUTES, encoding="ascii")
    monkeypatch.setattr(peers, "PROC_ROUTE", str(f))
    p = peers.Peers("auto")
    assert p.allows("10.20.0.1") and p.allows("127.0.0.1") and p.allows("::ffff:10.20.0.1")
    assert not p.allows("10.20.0.7") and not p.allows(None) and not p.allows("testclient")


def test_peers_lista_y_sin_restriccion():
    p = peers.Peers("192.168.1.0/24, 10.0.0.5")
    assert p.allows("192.168.1.77") and p.allows("10.0.0.5") and not p.allows("10.0.0.6")
    assert peers.Peers("").allows("8.8.8.8")


def test_servidor_solo_acepta_a_la_pasarela(monkeypatch):
    monkeypatch.setattr(server, "PEERS", peers.Peers("10.20.0.1"))     # TestClient no es esa IP
    monkeypatch.setattr(server, "ALLOWED_HOSTS", None)
    c = TestClient(server.app, base_url="http://umbrel.local:7790")
    assert c.get("/").status_code == 403
    assert c.get("/api/ping").status_code == 200                          # comprobación de salud


def test_host_libre_detras_de_umbrel(monkeypatch):
    monkeypatch.setattr(server, "PEERS", peers.Peers(""))
    monkeypatch.setattr(server, "ALLOWED_HOSTS", None)
    page = TestClient(server.app, base_url="http://192.168.1.50:7790").get("/")
    assert page.status_code == 200 and server.TOKEN in page.text


def test_listas_actualizables_en_la_carpeta_de_datos(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "CONFIG_DIR", tmp_path)
    assert config.data_path("ghdb.json") == config.PACKAGE_DATA / "ghdb.json"   # la que trae la app
    target = config.cache_path("ghdb.json")
    target.parent.mkdir(parents=True)
    target.write_text("[]")
    assert config.data_path("ghdb.json") == target                              # la actualizada gana


def test_modo_contenedor(monkeypatch):
    monkeypatch.setenv("OSINT_CONTAINER", "1")
    from osint.core import search
    assert search.status()["managed"] is True
    c = TestClient(server.app, base_url=f"http://127.0.0.1:{server.PORT}")
    r = c.post("/api/shutdown", headers={"X-OSINT-Token": server.TOKEN})
    assert r.status_code == 400
