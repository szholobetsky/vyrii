"""SQLite-backed chat history with auto-export to markdown files."""
from __future__ import annotations

import re
import sqlite3
import time
from datetime import datetime
from pathlib import Path

_DB_PATH  = Path.home() / ".vyrii" / "history.db"
_CTX_DIR  = Path.home() / ".vyrii" / "ctx"


def _conn() -> sqlite3.Connection:
    _DB_PATH.parent.mkdir(exist_ok=True)
    _CTX_DIR.mkdir(exist_ok=True)
    c = sqlite3.connect(_DB_PATH)
    c.execute("""
        CREATE TABLE IF NOT EXISTS chats (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            title      TEXT    NOT NULL,
            created_at REAL    NOT NULL
        )
    """)
    c.execute("""
        CREATE TABLE IF NOT EXISTS messages (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id    INTEGER NOT NULL,
            role       TEXT    NOT NULL,
            content    TEXT    NOT NULL,
            created_at REAL    NOT NULL,
            FOREIGN KEY(chat_id) REFERENCES chats(id)
        )
    """)
    # meta: JSON for messages that are not plain chat turns, e.g. a context
    # block added from another tab ({"title": ..., "kind": "full"|"summary"})
    cols = {r[1] for r in c.execute("PRAGMA table_info(messages)")}
    if "meta" not in cols:
        c.execute("ALTER TABLE messages ADD COLUMN meta TEXT")
    # the documents of a chat (khors's drawer): a .md under ~/.vyrii, relative path; the chat only points to it —
    # its text never goes into the chat, unlinking leaves the file
    c.execute("""
        CREATE TABLE IF NOT EXISTS chat_docs (
            chat_id    INTEGER NOT NULL,
            path       TEXT    NOT NULL,
            created_at REAL    NOT NULL,
            PRIMARY KEY (chat_id, path),
            FOREIGN KEY(chat_id) REFERENCES chats(id)
        )
    """)
    c.commit()
    return c


def _safe_title(title: str) -> str:
    s = title.replace("\n", " ").replace("\r", " ")
    s = re.sub(r'[\x00-\x1f\\/:*?"<>|]', "_", s)
    return s[:60].strip() or "chat"


def _md_path(chat_id: int, title: str) -> Path:
    return _CTX_DIR / f"{chat_id}_{_safe_title(title)}.md"


def _export_chat_md(chat_id: int) -> None:
    with _conn() as c:
        row = c.execute(
            "SELECT title, created_at FROM chats WHERE id=?", (chat_id,)
        ).fetchone()
        if not row:
            return
        title, created_at = row
        msgs = c.execute(
            "SELECT role, content, created_at FROM messages WHERE chat_id=? ORDER BY created_at",
            (chat_id,),
        ).fetchall()

    lines = [f"# {title}\n"]
    for role, content, ts in msgs:
        dt = datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")
        lines.append(f"**{dt}**\n\n**{role}:** {content}\n")

    _md_path(chat_id, title).write_text("\n---\n\n".join(lines), encoding="utf-8")


def list_chats() -> list[tuple[int, str, float]]:
    with _conn() as c:
        return c.execute(
            "SELECT id, title, created_at FROM chats ORDER BY created_at DESC"
        ).fetchall()


def create_chat(title: str) -> int:
    with _conn() as c:
        cur = c.execute(
            "INSERT INTO chats (title, created_at) VALUES (?, ?)",
            (title, time.time()),
        )
        return cur.lastrowid


def add_message(chat_id: int, role: str, content: str, meta: dict | None = None) -> int:
    import json as _json
    with _conn() as c:
        cur = c.execute(
            "INSERT INTO messages (chat_id, role, content, created_at, meta) VALUES (?, ?, ?, ?, ?)",
            (chat_id, role, content, time.time(),
             _json.dumps(meta, ensure_ascii=False) if meta else None),
        )
        msg_id = cur.lastrowid
    _export_chat_md(chat_id)
    return msg_id


def get_messages(chat_id: int) -> list[dict]:
    with _conn() as c:
        rows = c.execute(
            "SELECT role, content FROM messages WHERE chat_id=? ORDER BY created_at",
            (chat_id,),
        ).fetchall()
    return [{"role": role, "content": content} for role, content in rows]


def get_messages_full(chat_id: int) -> list[dict]:
    """Like get_messages, plus each row's id (for deleting it) and meta."""
    import json as _json
    with _conn() as c:
        rows = c.execute(
            "SELECT id, role, content, meta FROM messages WHERE chat_id=? ORDER BY created_at, id",
            (chat_id,),
        ).fetchall()
    out = []
    for id_, role, content, meta in rows:
        m = {"id": id_, "role": role, "content": content}
        if meta:
            try:
                m["meta"] = _json.loads(meta)
            except ValueError:
                pass
        out.append(m)
    return out


def delete_message(chat_id: int, msg_id: int) -> bool:
    with _conn() as c:
        cur = c.execute("DELETE FROM messages WHERE id=? AND chat_id=?", (msg_id, chat_id))
        deleted = cur.rowcount > 0
    if deleted:
        _export_chat_md(chat_id)
    return deleted


def delete_last_messages(chat_id: int, count: int) -> None:
    if count <= 0:
        return
    with _conn() as c:
        c.execute(
            "DELETE FROM messages WHERE id IN "
            "(SELECT id FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT ?)",
            (chat_id, count),
        )
    _export_chat_md(chat_id)


def delete_chat(chat_id: int) -> None:
    with _conn() as c:
        row = c.execute("SELECT title FROM chats WHERE id=?", (chat_id,)).fetchone()
        title = row[0] if row else ""
        c.execute("DELETE FROM messages WHERE chat_id=?", (chat_id,))
        c.execute("DELETE FROM chat_docs WHERE chat_id=?", (chat_id,))     # the files stay
        c.execute("DELETE FROM chats WHERE id=?", (chat_id,))

    md = _md_path(chat_id, title)
    if md.exists():
        md.unlink()


def search_chats(query: str) -> list[tuple[int, str, float]]:
    """Return chats that contain `query` in any message (case-insensitive)."""
    if not query.strip():
        return list_chats()
    with _conn() as c:
        return c.execute(
            """SELECT DISTINCT ch.id, ch.title, ch.created_at
               FROM chats ch
               JOIN messages m ON m.chat_id = ch.id
               WHERE m.content LIKE ?
               ORDER BY ch.created_at DESC""",
            (f"%{query.strip()}%",),
        ).fetchall()


def auto_title(content: str) -> str:
    return content[:50].strip().replace("\n", " ") or "New chat"


# ── the documents of a chat ─────────────────────────────────────────────────

def list_docs(chat_id: int) -> list[str]:
    with _conn() as c:
        return [r[0] for r in c.execute(
            "SELECT path FROM chat_docs WHERE chat_id=? ORDER BY created_at, path", (chat_id,))]


def add_doc(chat_id: int, path: str) -> bool:
    """Link a document to a chat; False when there is no such chat. Linking it twice changes nothing."""
    with _conn() as c:
        if not c.execute("SELECT 1 FROM chats WHERE id=?", (chat_id,)).fetchone():
            return False
        c.execute("INSERT OR IGNORE INTO chat_docs (chat_id, path, created_at) VALUES (?, ?, ?)",
                  (chat_id, path, time.time()))
    return True


def remove_doc(chat_id: int, path: str) -> None:
    with _conn() as c:
        c.execute("DELETE FROM chat_docs WHERE chat_id=? AND path=?", (chat_id, path))
