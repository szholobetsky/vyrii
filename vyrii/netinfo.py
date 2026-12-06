"""Where vyrii can be reached from: the IPv4 addresses of the machine's network
interfaces, each marked ethernet / wifi / other.

Used by the start-up warning in the browser ("THIS COMPUTER IS VISIBLE ON THE
NETWORK at Ethernet a.a.a.a:5000, Wi-Fi b.b.b.b:5000"). vyrii does not guess
which network is safe: the person marks an address as a private network, and a
new address (the mini-PC plugged into a router) warns again. No extra
dependency: Windows asks PowerShell (Get-NetAdapter -Physical: no WSL/Hyper-V/VPN
adapters, PhysicalMediaType tells Wi-Fi apart even on a localized Windows);
Linux and Android read `ip -o -4 addr` and tell the kind from the interface
name; psutil is used when it is installed and the others give nothing.
"""
from __future__ import annotations

import json
import re
import socket
import subprocess
import sys

_SKIP = re.compile(r"^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tun|tap|wg|zt|tailscale|dummy|rmnet|ccmni)", re.I)
_WIFI = re.compile(r"(wlan|wlp|wlo|wifi|wi-fi|wireless|802\.11|бездрот|беспровод)", re.I)
_ETH  = re.compile(r"^(eth|en|em\d|ethernet)|ethernet|802\.3", re.I)


def _kind(name: str, media: str = "") -> str:
    text = f"{name} {media}"
    if _WIFI.search(text):
        return "wifi"
    if _ETH.search(name) or _ETH.search(media):
        return "ethernet"
    return "other"


def _windows() -> list[dict]:
    ps = ("Get-NetAdapter -Physical | Where-Object Status -eq 'Up' | ForEach-Object { "
          "$a = $_; Get-NetIPAddress -InterfaceIndex $a.ifIndex -AddressFamily IPv4 "
          "-ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ "
          "n = $a.InterfaceAlias; m = [string]$a.PhysicalMediaType; ip = $_.IPAddress } } } "
          "| ConvertTo-Json -Compress")
    out = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
                         capture_output=True, text=True, timeout=15,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout.strip()
    if not out:
        return []
    rows = json.loads(out)
    rows = rows if isinstance(rows, list) else [rows]
    return [{"iface": r["n"], "kind": _kind(r["n"], r.get("m") or ""), "ip": r["ip"]} for r in rows]


def _ip_cmd() -> list[dict]:
    out = subprocess.run(["ip", "-o", "-4", "addr", "show", "up"],
                         capture_output=True, text=True, timeout=5).stdout
    res = []
    for line in out.splitlines():
        m = re.match(r"\d+:\s+(\S+)\s+inet\s+([\d.]+)/", line)
        if m:
            res.append({"iface": m.group(1), "kind": _kind(m.group(1)), "ip": m.group(2)})
    return res


def _psutil() -> list[dict]:
    import psutil
    stats = psutil.net_if_stats()
    res = []
    for name, addrs in psutil.net_if_addrs().items():
        if name in stats and not stats[name].isup:
            continue
        for a in addrs:
            if a.family == socket.AF_INET:
                res.append({"iface": name, "kind": _kind(name), "ip": a.address})
    return res


def _primary() -> list[dict]:
    """The address of the default route — no packet is sent by a UDP connect."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect(("192.0.2.1", 9))
        ip = s.getsockname()[0]
    return [{"iface": "", "kind": "other", "ip": ip}]


def addresses() -> list[dict]:
    """[{"iface", "kind": ethernet|wifi|other, "ip"}] without loopback and virtual adapters."""
    finders = [_windows] if sys.platform == "win32" else []
    finders += [_ip_cmd, _psutil, _primary]
    for find in finders:
        try:
            rows = find()
        except Exception:
            continue
        rows = [r for r in rows if r["ip"] and not r["ip"].startswith("127.")
                and not _SKIP.match(r["iface"] or "")]
        if rows:
            return rows
    return []


def reachable(bind: str) -> list[dict]:
    """Addresses vyrii listens on for a --bind value; [] when only this machine can reach it."""
    if not bind or bind in ("127.0.0.1", "localhost", "::1"):
        return []
    rows = addresses()
    if bind in ("0.0.0.0", "::", ""):
        return rows
    return [r for r in rows if r["ip"] == bind] or [{"iface": "", "kind": "other", "ip": bind}]


# ── who may call vyrii: the Host and the Origin of a request (netguard v2's rules) ──

import ipaddress
from urllib.parse import urlsplit

_SAFE_METHODS = ("GET", "HEAD", "OPTIONS")
_LAN_SUFFIXES = (".localhost", ".local", ".lan", ".home", ".home.arpa", ".internal")


def host_name(hostport):
    """'Panteon:8099' -> 'panteon', '[::1]:80' -> '::1', '10.0.0.5' -> '10.0.0.5'."""
    h = (hostport or "").strip().lower()
    if h.startswith("["):
        return h[1:h.index("]")] if "]" in h else h[1:]
    if h.count(":") == 1:
        h = h.split(":", 1)[0]
    return h.rstrip(".")


def _is_ip(h):
    try:
        ipaddress.ip_address(h)
        return True
    except ValueError:
        return False


def _own_names():
    names = set()
    for f in (socket.gethostname, socket.getfqdn):
        try:
            names.add(f().lower().rstrip("."))
        except Exception:
            pass
    return names - {""}


def host_allowed(hostport, extra=()):
    """True when a request's Host names this machine as a browser on this machine or the LAN
    would: an IP address, localhost, a name without a dot (a LAN name), a .local / .lan / ...
    name, this computer's own name, or one listed in allowed_hosts. A name with dots under a
    public domain is what a DNS-rebinding page sends — refused. No Host at all: not a browser."""
    h = host_name(hostport)
    if not h:
        return True
    if h in {host_name(x) for x in extra or ()} or _is_ip(h) or h == "localhost" or "." not in h:
        return True
    return h.endswith(_LAN_SUFFIXES) or h in _own_names()


def foreign_request(method, host, headers):
    """None when the request may go on, else why a browser sent it from another site:
    Sec-Fetch-Site cross-site (but a page opened by a link: GET + navigate), or a changing
    method whose Origin (else Referer) is not this page. Neither header: curl, a tool — passes."""
    site = (headers.get("Sec-Fetch-Site") or "").lower()
    navigate = method in ("GET", "HEAD") and (headers.get("Sec-Fetch-Mode") or "").lower() == "navigate"
    if site == "cross-site" and not navigate:
        return "a request from another site"
    if method in _SAFE_METHODS:
        return None
    src = headers.get("Origin")
    if src is None:
        src = headers.get("Referer")
    if src is None:
        return None
    if src.strip().lower() == "null":
        return "a request from a page with no origin"
    netloc = urlsplit(src.strip()).netloc.lower()
    if netloc != (host or "").strip().lower():
        return f"a request from {netloc or src}"
    return None
