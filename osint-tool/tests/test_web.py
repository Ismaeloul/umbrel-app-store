"""Tests de la interfaz web (sin red: solo módulos offline)."""
import time

import pytest
from fastapi.testclient import TestClient

from osint.core import config
from osint.web import server
from osint.web.store import Store

BASE = f"http://127.0.0.1:{server.PORT}"
H = {"X-OSINT-Token": server.TOKEN}


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setattr(server, "store", Store(tmp_path / "h.db"))
    monkeypatch.setattr(config, "CONFIG_FILE", tmp_path / "config.toml")
    monkeypatch.setattr(config, "CONFIG_DIR", tmp_path)
    monkeypatch.setattr(server, "UPLOADS", tmp_path / "uploads")
    with TestClient(server.app, base_url=BASE) as c:
        yield c


def test_seguridad(client):
    assert client.get("/api/meta").status_code == 403                       # sin token
    assert client.get("/api/meta", headers={"X-OSINT-Token": "x"}).status_code == 403
    assert client.get("/api/meta", headers=H).status_code == 200
    evil = TestClient(server.app, base_url="http://evil.example:8765")      # DNS rebinding
    assert evil.get("/", ).status_code == 403
    page = client.get("/")
    assert page.status_code == 200 and server.TOKEN in page.text
    assert "frame-ancestors 'none'" in page.headers["content-security-policy"]


def test_detectar_y_planes(client):
    cases = {"ejemplo.com": "domain", "8.8.8.8": "ip", "yo@gmail.com": "email", "miusuario": "username",
             "+34 600 000 000": "phone", "Juan Pérez": "name", "https://x.com/a": "url", "808883300": "company"}
    for q, kind in cases.items():
        assert client.get("/api/detect", params={"q": q}, headers=H).json()["kind"] == kind, q
    p = client.post("/api/plan", headers=H, json={"mode": "target", "target": "yo@gmail.com"}).json()
    assert [j["module"] for j in p["jobs"]] == ["email", "dorks", "username"]
    p = client.post("/api/plan", headers=H, json={"mode": "footprint", "name": "Juan Pérez",
                                                  "emails": ["yo@gmail.com"], "quick": True}).json()
    mods = [j["module"] for j in p["jobs"]]
    assert "company-person" in mods and "username-quick" in mods
    assert client.post("/api/plan", headers=H, json={"mode": "footprint"}).status_code == 400


def test_investigacion_completa(client, tmp_path):
    from PIL import Image
    img = tmp_path / "foto.jpg"
    exif = Image.Exif()
    exif[0x010F] = "Canon"
    Image.new("RGB", (8, 8)).save(img, exif=exif)
    up = client.post("/api/uploads", headers=H, files=[("files", ("foto.jpg", img.read_bytes(), "image/jpeg"))]).json()

    jobs = [{"module": "phone", "target": "+34 912 345 678"},
            {"module": "dorks", "target": "Juan Pérez", "options": {"kind": "name"}},
            {"module": "metadata", "target": up["id"]}]
    inv_id = client.post("/api/investigations", headers=H, json={"title": "Prueba", "jobs": jobs}).json()["id"]
    for _ in range(50):
        inv = client.get(f"/api/investigations/{inv_id}", headers=H).json()
        if inv["status"] != "running":
            break
        time.sleep(0.1)
    assert inv["status"] == "done"
    assert all(inv["results"]) and inv["results"][2]["target"] == "fichero(s) subido(s)"
    assert not (tmp_path / "uploads" / up["id"].removeprefix("upload:")).exists()   # subida borrada

    html = client.get(f"/api/investigations/{inv_id}/report.html", headers=H)
    assert html.status_code == 200 and "Prueba" in html.text
    assert client.get(f"/api/investigations/{inv_id}/report.json", headers=H).json()["title"] == "Prueba"
    assert client.get("/api/investigations", headers=H).json()[0]["done"] == 3
    assert client.post(f"/api/investigations/{inv_id}/rerun", headers=H).status_code == 400  # subida ya borrada
    assert client.delete(f"/api/investigations/{inv_id}", headers=H).json()["ok"]
    assert client.get(f"/api/investigations/{inv_id}", headers=H).status_code == 404


def test_jobs_invalidos(client):
    bad = [[{"module": "rm -rf", "target": "x"}],
           [{"module": "phone", "target": "1", "options": {"x": 1}}],
           [{"module": "dorks", "target": "a", "options": {"evil": 1}}],
           [{"module": "metadata", "target": "upload:../../etc"}]]
    for jobs in bad:
        assert client.post("/api/investigations", headers=H, json={"title": "x", "jobs": jobs}).status_code == 400


def test_keys(client):
    s = client.put("/api/services/shodan", headers=H, json={"key": "abcdef123456"}).json()
    shodan = next(x for x in s if x["name"] == "shodan")
    assert shodan["configured"] and shodan["masked"] == "abcd…56" and "abcdef123456" not in str(s)
    assert client.put("/api/services/nope", headers=H, json={"key": "x"}).status_code == 404
    s = client.delete("/api/services/shodan", headers=H).json()
    assert not next(x for x in s if x["name"] == "shodan")["configured"]
