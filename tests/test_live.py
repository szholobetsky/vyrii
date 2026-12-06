"""Tool tabs print the answer as it is generated: {"stream": true} → SSE start/token/log/done."""
import json
import pathlib

import pytest

from vyrii import engine, live


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(pathlib.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / ".vyrii").mkdir()
    monkeypatch.setattr(engine, "stream_chat", lambda *a, **k: iter(["Пере", "клад ", "готовий"]))
    from vyrii.flask_api import create_app
    return create_app().test_client()


def _events(resp):
    return [json.loads(line[6:]) for line in resp.get_data(as_text=True).split("\n\n") if line.startswith("data: ")]


def test_without_stream_the_answer_is_one_json(client):
    r = client.post("/vyrii/translate", json={"text": "hi", "to_lang": "uk", "model": "m"})
    assert r.is_json and r.get_json()["result"] == "Переклад готовий"


def test_stream_sends_tokens_then_the_same_json(client):
    r = client.post("/vyrii/translate", json={"text": "hi", "to_lang": "uk", "model": "m", "stream": True})
    assert r.mimetype == "text/event-stream"
    ev = _events(r)
    assert ev[0] == {"type": "start"}
    assert [e["text"] for e in ev if e["type"] == "token"] == ["Пере", "клад ", "готовий"]
    assert ev[-1] == {"type": "done", "data": {"result": "Переклад готовий"}}


def test_capture_routes_only_its_own_thread(capsys):
    import threading
    got = []
    with live.capture(on_log=got.append):
        print("mine")
        t = threading.Thread(target=lambda: print("other thread"))
        t.start(); t.join()
    assert "".join(got).strip() == "mine"
    assert "other thread" in capsys.readouterr().out


# ── Scan: thinking skipped, Stop ──────────────────────────────────────────────

def _scan_client(tmp_path, monkeypatch, fake_stream):
    monkeypatch.setattr(pathlib.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / ".vyrii").mkdir(exist_ok=True)
    monkeypatch.chdir(tmp_path)                       # the flow writes .1bcoder/scan/ here
    monkeypatch.setattr(engine, "stream_chat", fake_stream)
    from vyrii.flask_api import create_app
    return create_app().test_client()


def test_scan_skips_the_thinking(tmp_path, monkeypatch):
    src = tmp_path / "doc.txt"
    src.write_text("a" * 50, encoding="utf-8")
    c = _scan_client(tmp_path, monkeypatch,
                     lambda *a, **k: iter(["<think>", "long reasoning " * 20, "</think>", "Short summary."]))
    r = c.post("/vyrii/scan", json={"path": str(src), "model": "m"})
    data = r.get_json()
    assert data["result"] == "Short summary."
    assert "reasoning" not in data["context"].split("Answer:")[-1]
    saved = next((tmp_path / ".1bcoder" / "scan").glob("compact_*.md")).read_text(encoding="utf-8")
    assert "reasoning" not in saved and "Short summary." in saved


def test_scan_filter_reads_yes_after_the_thinking(tmp_path, monkeypatch):
    src = tmp_path / "doc.txt"
    src.write_text("a" * 50, encoding="utf-8")
    answers = iter([["<think>", "NO wait, it is", "</think>", "YES"], ["Found it."]])
    c = _scan_client(tmp_path, monkeypatch, lambda *a, **k: iter(next(answers)))
    r = c.post("/vyrii/scan", json={"path": str(src), "model": "m", "query": "q", "mode": "filter"})
    assert r.get_json()["result"] == "Found it."


def test_stop_keeps_the_summaries_made_so_far(tmp_path, monkeypatch):
    import threading, time
    src = tmp_path / "doc.txt"
    src.write_text("x" * 30, encoding="utf-8")        # chunk 10 -> 3 chunks
    calls = []
    reached = threading.Event()

    def fake(*a, **k):
        calls.append(1)
        if len(calls) == 1:
            yield "First summary."
            return
        reached.set()                                  # the 2nd call hangs until Stop
        for _ in range(500):
            if live.stopped():
                yield "\n\n**[Error: connection cut]**"   # what a cut stream gives
                return
            time.sleep(0.01)
        yield "never stopped"

    c = _scan_client(tmp_path, monkeypatch, fake)
    stopper = c.application.test_client()             # the Stop press: another request, another client
    out = {}
    def press_compact():                              # the stream is read in its own thread
        out["events"] = _events(c.post("/vyrii/scan", json={
            "path": str(src), "model": "m", "chunk": 10, "stream": True, "run_id": "run-1"}))
    t = threading.Thread(target=press_compact)
    t.start()
    assert reached.wait(5)
    assert stopper.post("/vyrii/run/stop", json={"run_id": "run-1"}).get_json() == {"stopped": True}
    t.join(5)
    done = out["events"][-1]
    assert done["type"] == "done"
    assert done["data"]["stopped"] is True
    assert done["data"]["result"] == "First summary."
    assert len(calls) == 2                            # no third chunk after Stop
    saved = next((tmp_path / ".1bcoder" / "scan").glob("compact_*.md")).read_text(encoding="utf-8")
    assert "Stopped: after 1 of 3 chunks" in saved
    # the run is gone: a second Stop finds nothing
    assert stopper.post("/vyrii/run/stop", json={"run_id": "run-1"}).get_json() == {"stopped": False}


def test_stop_cuts_a_model_that_has_not_answered_yet():
    """Ollama sends nothing until its first token (reading a long prompt can take a
    minute): Stop must cut the socket itself, not wait for a response to close."""
    import socket, threading, time
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0)); srv.listen(1)
    port = srv.getsockname()[1]

    def ollama_reading_a_long_prompt():
        conn, _ = srv.accept()
        while conn.recv(65536):          # the request; then silence — no headers yet
            pass                         # until the client goes (FIN): Ollama then drops the request
        conn.close()
    threading.Thread(target=ollama_reading_a_long_prompt, daemon=True).start()

    sig = live.StopSignal()
    out = {}

    def run():
        with live.capture(stop=sig):
            t0 = time.time()
            try:
                engine.complete([{"role": "user", "content": "hi"}], "m",
                                f"http://127.0.0.1:{port}", timeout=60)
                out["r"] = "answered"
            except live.Cancelled:
                out["r"] = "cancelled"
            out["t"] = time.time() - t0

    th = threading.Thread(target=run); th.start()
    time.sleep(0.5)
    sig.stop()
    th.join(10)
    srv.close()
    assert out["r"] == "cancelled"
    assert out["t"] < 3
