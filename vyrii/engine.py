"""Chat engine — Ollama and OpenAI-compatible backends (llama.cpp, llamafile, LM Studio…)."""
from __future__ import annotations

import json
import requests
from contextlib import contextmanager as _contextmanager

BACKEND_OLLAMA = "ollama"
BACKEND_OPENAI = "openai"

DEFAULT_OLLAMA = "http://localhost:11434"
DEFAULT_OPENAI = "http://localhost:8080"


import re as _re

def parse_model_spec(spec: str) -> tuple[str, str | None, str | None]:
    """Parse 'model@backend://host:port' → (model, base_url, backend_type).
    If no '@', returns (spec, None, None) — caller should use defaults."""
    if not spec or "@" not in spec:
        return spec or "", None, None
    model, rest = spec.split("@", 1)
    m = _re.match(r"(ollama|openai)://(.+)", rest)
    if not m:
        return spec, None, None
    backend_type = m.group(1)
    host = m.group(2)
    base_url = f"http://{host}" if not host.startswith("http") else host
    return model, base_url, backend_type

CTX_START = 2048
CTX_STEP  = 2048
_CTX_FILL  = 0.70

# Ollama families that are embedding-only (no chat capability)
_EMBED_FAMILIES = {"bert", "nomic-bert"}

# Fallback name-based filter for OpenAI-compatible endpoints (no type metadata)
_EMBED_NAME_FRAGMENTS = ("embed", "minilm", "e5-small", "e5-base", "e5-large")
_EMBED_NAME_PREFIXES  = ("bge-",)


def _is_embedding_name(name: str) -> bool:
    low = name.lower().split(":")[0]
    return (
        any(p in low for p in _EMBED_NAME_FRAGMENTS)
        or any(low.startswith(p) for p in _EMBED_NAME_PREFIXES)
    )


def list_models(base_url: str = DEFAULT_OLLAMA, backend: str = BACKEND_OLLAMA) -> list[str]:
    try:
        if backend == BACKEND_OPENAI:
            r = requests.get(f"{base_url}/v1/models", timeout=5)
            r.raise_for_status()
            data = r.json()
            if "data" in data:
                names = [m["id"] for m in data["data"] if "id" in m]
            elif "models" in data:
                names = [m.get("id") or m.get("name", "") for m in data["models"]]
            else:
                names = []
            return [n for n in names if n and not _is_embedding_name(n)]
        else:
            r = requests.get(f"{base_url}/api/tags", timeout=5)
            r.raise_for_status()
            result = []
            for m in r.json().get("models", []):
                family = m.get("details", {}).get("family", "")
                if family not in _EMBED_FAMILIES:
                    result.append(m["name"])
            return result
    except Exception:
        return []


def estimate_tokens(text: str) -> int:
    return max(1, len(text) // 3)


# What one image costs a vision model, roughly (gemma3 256, llava 576,
# qwen2.5vl up to ~2000 at 1280 px) — enough for smart_ctx to grow the window.
IMAGE_TOKENS = 1024


def smart_ctx(messages: list[dict], current: int = CTX_START) -> int:
    total = sum(estimate_tokens(str(m.get("content", "")))
                + IMAGE_TOKENS * len(m.get("images") or []) for m in messages)
    while total >= int(current * _CTX_FILL):
        current += CTX_STEP
    return current


def _data_url_b64(url: str) -> str | None:
    """'data:image/png;base64,AAAA' -> 'AAAA' (None for an http link: a local model cannot fetch it)."""
    if isinstance(url, str) and url.startswith("data:") and ";base64," in url:
        return url.split(";base64,", 1)[1]
    return None


def _clean_messages(messages: list[dict]) -> list[dict]:
    """Messages as {role, content[, images]}: content is plain text, images is a
    list of base64 strings (Ollama's field). OpenAI-style image_url parts with a
    data: URL become images too; anything else in a list content becomes text."""
    result = []
    for m in messages:
        role = m.get("role", "")
        content = m.get("content", "")
        images = [x for x in (m.get("images") or []) if isinstance(x, str) and x]
        # content may be a list of blocks (OpenAI style): [{"type":"text","text":"..."}, image_url…]
        if isinstance(content, list):
            parts = []
            for item in content:
                if isinstance(item, dict):
                    if item.get("type") == "image_url":
                        iu = item.get("image_url")
                        b64 = _data_url_b64(iu.get("url") if isinstance(iu, dict) else iu)
                        if b64:
                            images.append(b64)
                        continue
                    parts.append(item.get("text") or item.get("content") or "")
                else:
                    parts.append(str(item))
            content = "\n".join(p for p in parts if p)
        elif not isinstance(content, str):
            content = str(content)
        if role in ("user", "assistant", "system") and (content or images):
            msg = {"role": role, "content": content}
            if images:
                msg["images"] = images
            result.append(msg)
    return result


def _image_mime(b64: str) -> str:
    for prefix, mime in (("iVBOR", "image/png"), ("/9j/", "image/jpeg"),
                         ("R0lG", "image/gif"), ("UklG", "image/webp"), ("Qk", "image/bmp")):
        if b64.startswith(prefix):
            return mime
    return "image/png"


def _openai_messages(clean: list[dict]) -> list[dict]:
    """images -> content parts [{type:text}, {type:image_url, data: URL}]."""
    out = []
    for m in clean:
        if not m.get("images"):
            out.append(m)
            continue
        parts = [{"type": "text", "text": m["content"]}] if m["content"] else []
        for b64 in m["images"]:
            parts.append({"type": "image_url",
                          "image_url": {"url": f"data:{_image_mime(b64)};base64,{b64}"}})
        out.append({"role": m["role"], "content": parts})
    return out


def model_capabilities(model: str, base_url: str = DEFAULT_OLLAMA,
                       backend: str = BACKEND_OLLAMA) -> list[str] | None:
    """What Ollama says the model can do (e.g. ['completion', 'vision']).
    None when it is unknown: an OpenAI-compatible server, an old Ollama, no answer."""
    if backend != BACKEND_OLLAMA or not model:
        return None
    try:
        r = requests.post(f"{base_url}/api/show", json={"model": model}, timeout=10)
        r.raise_for_status()
        caps = r.json().get("capabilities")
        return list(caps) if isinstance(caps, list) else None
    except Exception:
        return None


def stream_chat(
    messages: list[dict],
    model: str,
    base_url: str = DEFAULT_OLLAMA,
    num_ctx: int = CTX_START,
    backend: str = BACKEND_OLLAMA,
    thinking: bool = False,
    timeout: int = 180,
    options: dict | None = None,
    raise_errors: bool = False,
):
    """Yield text chunks from streaming chat API.

    options: extra backend-specific generation options merged on top of the
      defaults (e.g. {"num_predict": 1} for Ollama). Ignored keys for the
      OpenAI backend are best-effort translated (see _stream_openai).
    raise_errors: if True, a request failure (timeout, connection error, ...)
      is re-raised instead of being swallowed and embedded as
      "**[Error: ...]**" text in the yielded output. Callers that need a
      reliable success/failure signal (rather than human-facing chat text)
      should set this to True.
    """
    clean = _clean_messages(messages)
    if not clean or not model:
        yield "**[Error: no messages or model not set]**"
        return

    if backend == BACKEND_OPENAI:
        yield from _stream_openai(clean, model, base_url, timeout, options, raise_errors)
    else:
        yield from _stream_ollama(clean, model, base_url, num_ctx, thinking, timeout, options, raise_errors)


class _StopSession:
    """A requests session whose sockets the page's Stop can cut (live.StopSignal).

    A model may not answer for a minute while it reads a long prompt on a CPU,
    and until its first token there is no response object to close: Stop shuts
    the socket down, the blocked read fails at once and Ollama, its client gone,
    stops reading. One session per call (as requests.post), closed after it.
    """

    def __init__(self):
        import socket
        from requests.adapters import HTTPAdapter
        from urllib3.connection import HTTPConnection, HTTPSConnection
        from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
        from . import live

        closers = self._closers = []

        def track(conn):
            def close():
                sock = getattr(conn, "sock", None)
                if sock is not None:
                    try:
                        sock.shutdown(socket.SHUT_RDWR)
                    except OSError:
                        pass
            closers.append(close)
            live.opened(close)

        class _Conn(HTTPConnection):
            def connect(self):
                super().connect()
                track(self)

        class _SConn(HTTPSConnection):
            def connect(self):
                super().connect()
                track(self)

        class _Pool(HTTPConnectionPool):
            ConnectionCls = _Conn

        class _SPool(HTTPSConnectionPool):
            ConnectionCls = _SConn

        class _Adapter(HTTPAdapter):
            def init_poolmanager(self, *a, **kw):
                super().init_poolmanager(*a, **kw)
                self.poolmanager.pool_classes_by_scheme = {"http": _Pool, "https": _SPool}

        self.session = requests.Session()
        self.session.mount("http://", _Adapter())
        self.session.mount("https://", _Adapter())

    def __enter__(self):
        return self.session

    def __exit__(self, *exc):
        from . import live
        for close in self._closers:
            live.closed(close)
        self.session.close()
        return False


@_contextmanager
def _open_stream(url: str, payload: dict, timeout):
    """POST a streaming model request. Inside a run the page can stop
    (live.capture(stop=...)) through _StopSession; otherwise plain requests.post."""
    from . import live
    if not live.can_stop():
        with requests.post(url, json=payload, stream=True, timeout=timeout) as resp:
            yield resp
        return
    with _StopSession() as http, http.post(url, json=payload, stream=True, timeout=timeout) as resp:
        yield resp


def _stream_ollama(clean, model, base_url, num_ctx, thinking=False, timeout=180,
                    options=None, raise_errors=False):
    url = f"{base_url}/api/chat"
    payload = {
        "model": model,
        "messages": clean,
        "stream": True,
        "options": {"num_ctx": num_ctx, **(options or {})},
    }
    if thinking:
        payload["think"] = True
    try:
        with _open_stream(url, payload, timeout) as resp:
            resp.raise_for_status()
            in_think = False
            for raw in resp.iter_lines():
                if not raw:
                    continue
                data = json.loads(raw)
                if data.get("done"):
                    break
                msg = data.get("message", {})
                think_chunk = msg.get("thinking", "")
                if think_chunk:
                    if not in_think:
                        yield "<think>"
                        in_think = True
                    yield think_chunk
                content = msg.get("content", "")
                if content:
                    if in_think:
                        yield "</think>"
                        in_think = False
                    yield content
            if in_think:
                yield "</think>"
    except Exception as e:
        if raise_errors:
            raise
        yield f"\n\n**[Error: {e}]**"


def _stream_openai(clean, model, base_url, timeout=180, options=None, raise_errors=False):
    url = f"{base_url}/v1/chat/completions"
    payload = {
        "model": model,
        "messages": _openai_messages(clean),
        "stream": True,
    }
    if options:
        o = dict(options)
        if "num_predict" in o:
            payload["max_tokens"] = o.pop("num_predict")
        payload.update(o)
    try:
        with _open_stream(url, payload, timeout) as resp:
            resp.raise_for_status()
            for raw in resp.iter_lines():
                if not raw:
                    continue
                line = raw.decode("utf-8") if isinstance(raw, bytes) else raw
                if line.startswith("data: "):
                    line = line[6:]
                if line.strip() == "[DONE]":
                    break
                if not line.strip():
                    continue
                try:
                    data = json.loads(line)
                except json.JSONDecodeError:
                    continue
                delta = data.get("choices", [{}])[0].get("delta", {})
                content = delta.get("content", "")
                if content:
                    yield content
    except Exception as e:
        if raise_errors:
            raise
        yield f"\n\n**[Error: {e}]**"


def complete(
    messages: list[dict],
    model: str,
    base_url: str = DEFAULT_OLLAMA,
    num_ctx: int = CTX_START,
    backend: str = BACKEND_OLLAMA,
    timeout: int = 180,
    options: dict | None = None,
    raise_errors: bool = False,
) -> str:
    """Single response as one string. The chunks also go to the live listeners of
    this thread (vyrii/live.py), so a tool tab can show the answer as it grows.
    Raises live.Cancelled when the run was stopped (the page's Stop)."""
    from . import live
    live.check()                      # Stop pressed between two calls: no new one
    live.start()
    parts = []
    for chunk in stream_chat(messages, model, base_url, num_ctx, backend, timeout=timeout,
                             options=options, raise_errors=raise_errors):
        live.check()                  # Stop: the cut connection's error is not an answer
        parts.append(chunk)
        live.token(chunk)
    live.check()
    return "".join(parts)
