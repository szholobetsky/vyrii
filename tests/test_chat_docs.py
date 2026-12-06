"""The documents of a chat (khors's drawer): a link chat -> .md under ~/.vyrii, never its text in the chat."""
import pathlib

import pytest


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(pathlib.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / ".vyrii").mkdir()
    from vyrii import history
    monkeypatch.setattr(history, "_DB_PATH", tmp_path / ".vyrii" / "history.db")
    monkeypatch.setattr(history, "_CTX_DIR", tmp_path / ".vyrii" / "ctx")
    from vyrii.flask_api import create_app
    return create_app().test_client(), tmp_path / ".vyrii"


def test_link_list_unlink(client):
    c, home = client
    cid = c.post("/vyrii/history/chats", json={"title": "t"}).get_json()["id"]
    (home / "documents").mkdir()
    (home / "documents" / "a.md").write_text("# A", encoding="utf-8")
    r = c.post(f"/vyrii/history/chats/{cid}/docs", json={"path": "documents/a.md"}).get_json()
    assert r["docs"] == [{"path": "documents/a.md", "exists": True}]
    c.post(f"/vyrii/history/chats/{cid}/docs", json={"path": "documents/a.md"})          # twice: still one
    c.post(f"/vyrii/history/chats/{cid}/docs", json={"path": "b.md"})
    chat = c.get(f"/vyrii/history/chats/{cid}").get_json()
    assert chat["docs"] == ["documents/a.md", "b.md"] and chat["messages"] == []          # the chat stays empty
    r = c.delete(f"/vyrii/history/chats/{cid}/docs", json={"path": "documents/a.md"}).get_json()
    assert [d["path"] for d in r["docs"]] == ["b.md"]
    assert (home / "documents" / "a.md").exists()                                          # unlinking keeps the file


@pytest.mark.parametrize("bad", ["../x.md", ".git/x.md", "documents/.hidden.md", "a.py", "config.json",
                                 "documents/../../x.md", ""])
def test_refuses_paths(client, bad):
    c, _ = client
    cid = c.post("/vyrii/history/chats", json={"title": "t"}).get_json()["id"]
    assert c.post(f"/vyrii/history/chats/{cid}/docs", json={"path": bad}).status_code == 400


def test_unknown_chat_and_delete(client):
    c, _ = client
    assert c.post("/vyrii/history/chats/999/docs", json={"path": "a.md"}).status_code == 404
    cid = c.post("/vyrii/history/chats", json={"title": "t"}).get_json()["id"]
    c.post(f"/vyrii/history/chats/{cid}/docs", json={"path": "a.md"})
    c.delete(f"/vyrii/history/chats/{cid}")
    from vyrii import history
    assert history.list_docs(cid) == []
