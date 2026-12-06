"""vyrii entry point.

Usage:
  vyrii                                        Flask server + HTML UI on port 5000
  vyrii -p 8002                                custom port
  vyrii --host localhost:11434                  custom Ollama host
  vyrii --host openai://localhost:1234          OpenAI-compatible backend
  vyrii --auth                                  require a password
  vyrii --bind 0.0.0.0                          open to the network (default: 127.0.0.1, this computer only;
                                               or "bind" in ~/.vyrii/config.json)

The language and the model are chosen on the page (the language is kept by the
browser, the model in Settings). The Gradio UI (--ui) and the FastAPI server
(--api) were removed on 2026-12-05: Flask only.
"""
from __future__ import annotations

import argparse


def _parse_host(host_str: str) -> tuple[str, str]:
    """Parse host string like 1bcoder does.

    Accepts:
      localhost:11434          → ollama, http://localhost:11434
      ollama://localhost:11434 → ollama, http://localhost:11434
      openai://localhost:1234  → openai, http://localhost:1234
    """
    from .engine import BACKEND_OLLAMA, BACKEND_OPENAI
    if host_str.startswith("openai://"):
        url = "http://" + host_str[len("openai://"):]
        return url, BACKEND_OPENAI
    if host_str.startswith("ollama://"):
        url = "http://" + host_str[len("ollama://"):]
        return url, BACKEND_OLLAMA
    # plain host:port or full http:// url
    if not host_str.startswith("http"):
        host_str = "http://" + host_str
    return host_str, BACKEND_OLLAMA


def _load_config() -> dict:
    import json as _json
    import pathlib as _pl
    try:
        p = _pl.Path.home() / ".vyrii" / "config.json"
        if p.exists():
            return _json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="vyrii",
        description="Local AI tools",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("-p", "--port", type=int, metavar="PORT", default=None,
                        help="Port (default: config.json \"port\", else 5000)")
    parser.add_argument("--bind", default=None, metavar="ADDR",
                        help="Where to listen: 127.0.0.1 = this computer only (default), 0.0.0.0 = the "
                             "network; else \"bind\" in ~/.vyrii/config.json (written by hand, not by a page)")
    parser.add_argument("--auth", action="store_true",
                        help="Enable HTTP Basic Auth (credentials in ~/.vyrii/config.json, default admin/admin)")
    parser.add_argument("--host", default=None, metavar="HOST",
                        help="LLM server — host:port, ollama://host:port, or openai://host:port")
    parser.add_argument("--ollama", default="http://localhost:11434", metavar="URL",
                        help="Ollama base URL (legacy, use --host instead)")
    parser.add_argument("--openai", default=None, metavar="URL",
                        help="OpenAI-compatible server URL")
    args = parser.parse_args()

    cfg = _load_config()
    # where to listen: --bind > config.json "bind" > 127.0.0.1 (only this computer)
    args.bind = args.bind or (str(cfg.get("bind") or "").strip()) or "127.0.0.1"
    # port: -p > config.json "port" (Settings → Port) > 5000
    args.port = args.port or _saved_port(cfg) or 5000
    # password: --auth or Settings → Authentication → Require password (config.json "auth")
    args.auth = bool(args.auth or cfg.get("auth"))

    from .engine import BACKEND_OLLAMA, BACKEND_OPENAI

    # resolve LLM backend
    if args.openai:
        api_url, api_backend = args.openai, BACKEND_OPENAI
    elif args.host:
        api_url, api_backend = _parse_host(args.host)
    else:
        api_url, api_backend = args.ollama, BACKEND_OLLAMA

    _run_flask(args, api_url, api_backend)


def _saved_port(cfg: dict) -> int | None:
    """config.json "port" (Settings → Port), when it is a valid port."""
    try:
        port = int(cfg.get("port") or 0)
    except (TypeError, ValueError):
        return None
    return port if 1 <= port <= 65535 else None


def _run_flask(args, api_url, api_backend) -> None:
    from .flask_api import create_app
    app = create_app(base_url=api_url, backend=api_backend, auth=args.auth)
    app.config["VYRII_BIND"] = args.bind   # the Process tab starts tools on the same interface
    port = args.port
    print(f"vyrii -> http://localhost:{port}  (UI: /ui/)")
    print(f"  backend : {api_url}  ({api_backend})")
    print(f"  auth    : {'on' if args.auth else 'off'}")
    from waitress import serve
    serve(app, host=args.bind, port=port, threads=8)


if __name__ == "__main__":
    main()
