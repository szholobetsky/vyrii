"""Where vyrii listens (127.0.0.1 unless --bind / config "bind"), who may call it (Host, Origin), CORS by choice."""
import json
import pathlib
import subprocess
import sys

import pytest

from vyrii import netinfo


@pytest.fixture
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(pathlib.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / ".vyrii").mkdir()

    def _make(cfg=None):
        if cfg is not None:
            (tmp_path / ".vyrii" / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        monkeypatch.setattr(netinfo, "addresses", lambda: [])
        from vyrii.flask_api import create_app
        app = create_app()
        app.config["VYRII_BIND"] = "127.0.0.1"
        return app.test_client()
    return _make


OWN = {"Host": "127.0.0.1:5000"}


def test_a_host_that_is_not_this_machine_is_refused(make):
    c = make()
    for host in ("127.0.0.1:5000", "localhost:5000", "192.168.1.5:5000", "minipc:5000"):
        assert c.get("/vyrii/system/exposure", headers={"Host": host}).status_code == 200, host
    assert c.get("/vyrii/system/exposure", headers={"Host": "rebind.attacker.example:5000"}).status_code == 421
    c = make({"allowed_hosts": ["rebind.attacker.example"]})
    assert c.get("/vyrii/system/exposure", headers={"Host": "rebind.attacker.example:5000"}).status_code == 200


def test_a_page_of_another_site_cannot_post(make):
    c = make()
    r = c.post("/vyrii/settings", json={"lang": "uk"}, headers={**OWN, "Origin": "http://evil.example"})
    assert r.status_code == 403
    assert c.post("/vyrii/settings", json={"lang": "uk"}, headers={**OWN, "Origin": "http://127.0.0.1:5000"}).status_code == 200
    assert c.post("/vyrii/settings", json={"lang": "en"}, headers=OWN).status_code == 200      # curl / a tool


def test_no_cors_unless_chosen(make):
    c = make()
    r = c.get("/v1/models", headers={**OWN, "Origin": "http://127.0.0.1:5000"})
    assert "Access-Control-Allow-Origin" not in r.headers
    c = make({"cors_origins": ["http://chat.example:3000"]})
    r = c.post("/v1/chat/completions", json={}, headers={**OWN, "Origin": "http://chat.example:3000"})
    assert r.status_code != 403 and r.headers.get("Access-Control-Allow-Origin") == "http://chat.example:3000"
    assert c.post("/vyrii/settings", json={"lang": "uk"},
                  headers={**OWN, "Origin": "http://chat.example:3000"}).status_code == 403   # only /v1/*


def test_bind_comes_from_the_command_then_the_config(tmp_path):
    """vyrii's __main__: --bind > config.json "bind" > 127.0.0.1 (read from argparse's own help/default)."""
    src = (pathlib.Path(__file__).parents[1] / "vyrii" / "__main__.py").read_text(encoding="utf-8")
    assert 'parser.add_argument("--bind", default=None' in src
    assert 'args.bind = args.bind or (str(cfg.get("bind") or "").strip()) or "127.0.0.1"' in src
    out = subprocess.run([sys.executable, "-m", "vyrii", "--help"], capture_output=True, text=True, timeout=60).stdout
    assert "127.0.0.1" in out and "bind" in out


def test_settings_page_cannot_open_vyrii_to_the_network(make, tmp_path):
    c = make()
    c.post("/vyrii/settings", json={"bind": "0.0.0.0", "allowed_hosts": ["x.example"], "cors_origins": ["*"]},
           headers=OWN)
    cfg = json.loads((tmp_path / ".vyrii" / "config.json").read_text(encoding="utf-8"))
    assert not {"bind", "allowed_hosts", "cors_origins"} & set(cfg)


def test_the_page_never_gets_the_password(make, tmp_path):
    c = make({"auth_user": "me", "auth_pass": "s3cret", "lang": "uk"})
    got = c.get("/vyrii/settings", headers=OWN).get_json()
    assert got["auth_user"] == "me" and "auth_pass" not in got and got["lang"] == "uk"
    r = c.post("/vyrii/settings", json={"lang": "en"}, headers=OWN).get_json()
    assert "auth_pass" not in r["config"]
    cfg = json.loads((tmp_path / ".vyrii" / "config.json").read_text(encoding="utf-8"))
    assert cfg["auth_pass"] == "s3cret"                                   # still in the file
