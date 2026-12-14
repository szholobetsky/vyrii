![vyrii](https://raw.githubusercontent.com/szholobetsky/simrgl/main/images/logo/vyrii.png)

# vyrii

Local AI web UI — chat, translate, web research, deep document generation, file management, and RAG — powered by Ollama or any OpenAI-compatible backend.

The name comes from the Ukrainian word *вирій* — the mythical warm land where birds migrate in winter. A quiet, self-contained place where intelligence lives locally, without the cloud.

---

## What it is

**vyrii** is a browser-based interface that runs entirely on your hardware. It connects to a local LLM (Ollama, LMStudio, or any `/v1/chat/completions` endpoint) and provides a suite of AI tools through a plain HTML page served by Flask — without sending your data to any cloud service.

It also exposes an OpenAI-compatible API (`/v1/chat/completions`) and a set of vyrii-specific endpoints (`/vyrii/*`), so it can serve as a backend for other tools in the SIMARGL toolkit.

vyrii continues the same philosophy as **1bcoder**: give users with modest hardware a way to work effectively with ultra-small models — from 0.5B to 7B parameters, within a 4 000-token context window. There are many reasons a person may be forced to rely on small local models: no internet connection, a company or institutional policy that prohibits cloud AI, running on battery in the field, working from a shelter or restricted environment. vyrii has no autonomous agents — but every tool works reliably with `gemma3:1b` or `qwen3:1.7b`. The premise is the same: the smallest model available right now is enough to be useful.

---

## Features

### Chat
Streaming conversation with a local LLM. Supports multiple saved sessions, context compaction, file loading, and export. A spinner shows when the model is generating — no silent waits. A **Stop** button interrupts generation at any time; whatever was already generated is kept in the conversation.

Chat history is saved automatically to `~/.vyrii/history.db` and exported as markdown to `~/.vyrii/ctx/`.

**Attachments.** The 📎 button (or drag and drop, or pasting a screenshot) attaches files to a message. They are uploaded to `~/.vyrii/input/`, never overwriting a file of the same name, and the chat keeps only their paths, so the history stays small. On every send the server reads them again:

| File | What the model gets |
|---|---|
| text, code, markdown, csv | the text |
| Word `.docx`, Excel `.xlsx`, PowerPoint `.pptx` | the text (paragraphs, tables as `\| a \| b \|`, sheets, slides) — no extra package |
| PDF | the text of every page — needs `pip install 'vyrii[docs]'`; a scan without a text layer is reported as such |
| images (png, jpg, webp, gif, bmp) | the image itself, for a vision model (e.g. `gemma3:4b`, `qwen2.5vl:3b`, `granite3.2-vision`, `moondream`) |

A document longer than 60 000 characters is cut, with a note to the model. The chat warns when the selected model does not see images (Ollama reports it in `/api/show`). With `vyrii[docs]` (Pillow) large images are shrunk to 1280 px and converted to PNG/JPEG before they are sent; without it they go as they are. vyrii only reads files and images — it does not generate them.

### Translate
On-the-fly translation in four modes:

| Mode | Backend | Privacy |
|---|---|---|
| `llm` | Local model via Ollama | Full — nothing leaves your machine |
| `mini` | argostranslate (~100 MB per pair) | Full |
| `offline` | NLLB-200 (ctranslate2, ~600 MB) | Full |
| `online` | Google Translate | ⚠ Sends text to Google |

### Obfuscate / Deobfuscate
Replace sensitive terms before sending to a cloud AI, then restore the response. Uses a YAML dictionary in two modes: smart (LLM-based, handles grammar) and force (instant direct substitution).

### AutoCut Context
Non-destructive sliding context window — same underlying algorithm as 1bcoder's `/ctx window` (fixed head + sliding tail + optional summarized middle, four selectable mid algorithms), exposed as a Settings toggle instead of a command. **Off by default** for the same reason as in 1bcoder: the right window size depends entirely on the model you're running, and there's no single default that's correct for both a 1B and a 7B model. Configure it in **Settings → AutoCut Context**.

Turn it on when you notice replies getting noticeably slower as a chat session grows, or when a request times out — especially if you've already raised the **Settings → Request timeout** to a reasonable ceiling for your hardware and it's *still* timing out. At that point, waiting longer won't help; the context has grown past what the model can process promptly, and trimming it is the actual fix.

### RAG
Search a simargl semantic index by project. Ask the LLM to synthesise an answer from retrieved chunks. Works with indexes built by the simargl tool or the WebIndex tab.

### MCP
Connect external tool servers via the Model Context Protocol (filesystem, web, git, database, browser…). Call tools directly and pipe results into the chat.

### Team
Parallel LLM workers with different aspects or profiles. Each worker answers a facet of the same question; results are combined (join or compact) into a single context block.

### WebAsk
Ask a question about a URL or let vyrii search the web (DuckDuckGo), fetch the top N pages, and synthesise an answer. Shows live per-page fetch progress.

### WebAnalys
Deep multi-page web research: gather N pages on a topic, rank by relevance, summarise collectively.

### WebCrawl
Crawl a website up to N pages deep. Modes: collect links, LLM summarise, extract structured data (table columns), export as markdown. Optionally indexes crawled content for RAG.

### WebIndex
Crawl a URL and index the content with simargl for later RAG retrieval.

### DeepAgent MD
Multi-section document generation from a task description. Supports web augmentation, RAG context, custom presets (quick/balanced/deep), plan and list injection, and sliding-window compaction (`--fix` / `--scan`) for large outputs.

### Scan
Compact a large file or entire directory into a single summary markdown. Works chunk by chunk — optionally filters chunks by a query (filter mode) or summarises everything (general mode). Supports recursive compaction until the output fits a target size. A thinking model's reasoning (`<think>…</think>`) is left out: not counted, not kept, the YES/NO of filter mode read after it. **Stop** cuts the model call in progress at once — also while the model is still reading a long prompt — and keeps the summaries made so far (saved with `Stopped: after N of M chunks`).

### Files
File manager for `~/.vyrii/`. Browse the directory tree, select files, copy paths to Scan or Index, upload, create folders, delete, view with syntax highlighting, and index directories with simargl.

### Scheduler
Background task scheduler. Create recurring or one-off tasks (daily, weekly, interval), toggle, run immediately, and tail logs.

### Profile
Manage parallel worker profiles for the Team tab. Each profile defines a set of models/hosts with aspect roles.

### Settings
Switch theme (including GithubDark, Dracula, Solarized), language (EN/UK), timeout, and backend connection. Also where **AutoCut Context** is configured (see above) — request timeout lives here too, and the two work together: raise the timeout first for a reasonably slow model, and once that ceiling stops being enough, turn on AutoCut instead of raising it further.

---

## Quick install

### Option 1 — PyPI

```bash
pip install vyrii
```

Works on any platform — including Android Termux — without a Rust toolchain.

### Option 2 — Clone

```bash
git clone https://github.com/szholobetsky/vyrii.git
cd vyrii
pip install -e .
```

---

## Quick start

```bash
# 1. Install Ollama and pull a small model
ollama pull qwen3:1.7b

# 2. Install vyrii
pip install vyrii

# 3. Launch
vyrii
```

Open `http://localhost:5000/ui/` — the Chat tab is ready. Pick `qwen3:1.7b` in the model selector and start talking.

Custom port:

```bash
vyrii -p 8002
```

For Ukrainian UI:

```bash
vyrii --lang uk
```

---

## Open it to the network

By default vyrii listens on `127.0.0.1`: only this computer can open http://127.0.0.1:5000/ui/.
To let other devices open it (a phone, a teammate's laptop):

```bash
vyrii --bind 0.0.0.0
```

or once for every start, by hand in `~/.vyrii/config.json`:

```json
{"bind": "0.0.0.0"}
```

`--bind` wins over the file. No page can write `bind` — only a person editing the file. Then open
`http://<this machine's IP>:5000/ui/` on the other device. Turn the password on first: `vyrii --auth`
or Settings → Authentication → Require password (the login is in the same file; the default
admin/admin — change it). Without a password the page warns on every network not marked private,
and the Scheduler (it runs shell commands) refuses to work there.

Whatever the address, requests are checked:

- a `Host` that is not this machine gets 421 (the guard against DNS rebinding). An IP, `localhost`,
  a name without a dot (`minipc`), `.local` / `.lan` and this computer's own name pass; a name of
  yours with dots (a domain behind a proxy) goes into `"allowed_hosts": ["tools.example.org"]`;
- a browser request from another site gets 403; curl and the other tools pass;
- no CORS: a web page of another origin may call the OpenAI-compatible `/v1/*` only when listed in
  `"cors_origins": ["http://host:port"]` in the same file.

The Process tab starts the other tools on the same address vyrii listens on. `--host` is the LLM
server's address, never where vyrii listens.

## The UI

`pip install vyrii` and `vyrii` is all you need. The built-in Flask server starts on port 5000 and serves a full single-page HTML interface at `/ui/`. Pure Python, no Rust, works on any platform including Android Termux.

```bash
vyrii               # http://localhost:5000/ui/
vyrii -p 8002       # custom port
```

All features are available: Chat, Translate, RAG, WebAsk, WebCrawl, DeepAgent, Team, Files, Scheduler, Prompts, and more.

The Gradio UI (`--ui`) and the FastAPI server (`--api`) were removed on 2026-12-05: one server, Flask, which
installs anywhere (phones included).

The simargl and svitovyd pages were removed on 2026-12-14: each tool has its own web UI - open it from the
tools bar at the top, or start it on a folder from Files -> Run (the Process tab).

---

## Requirements

| Dependency | Version | Notes |
|---|---|---|
| Python | ≥ 3.10 | |
| flask | ≥ 3.0 | included in base install |
| flask-cors | ≥ 4.0 | included in base install |
| requests | ≥ 2.28 | included in base install |
| apscheduler | ≥ 3.10 | included in base install |
| [Ollama](https://ollama.com) | any recent version | |

Optional extras:
- `pip install 'vyrii[web]'` — web crawl and HTML extraction (lxml)
- `pip install 'vyrii[html]'` — cleaner HTML extraction (lxml + lxml_html_clean)
- `pip install 'vyrii[docs]'` — PDF attachments in the chat (pypdf) and image shrinking (Pillow)
- `pip install 'vyrii[full]'` — everything above
- `pip install simargl` — RAG and WebIndex
- `pip install argostranslate` — offline translation mini mode
- `pip install ctranslate2 sentencepiece` — NLLB-200 offline translation

### Termux (Android)

```bash
pkg update && pkg install python

pip install vyrii

# optional: web crawl support (pre-compiled for ARM, no source build)
pkg install python-lxml

# start
vyrii --bind 0.0.0.0

# open in any browser:
# http://127.0.0.1:5000/ui/          ← same device
# http://192.168.x.x:5000/ui/        ← from any device on the LAN
```

---

## Running

```bash
vyrii           # Flask + HTML UI on :5000
vyrii -p 8002   # custom port
```

Common options:

```bash
vyrii --host http://localhost:11434    # Ollama (default)
vyrii --host openai://localhost:1234   # LMStudio or any OpenAI-compatible server
```

### Network binding

See [Open it to the network](#open-it-to-the-network).

### Authentication (`--auth`)

Authentication is **opt-in**. By default vyrii runs without any login — suitable for home use or LAN cable connections where access control is handled at the network level.

Add `--auth` to enable HTTP Basic Auth on all API endpoints:

```bash
# home / LAN cable — no login needed
vyrii

# office / phone over Wi-Fi — protect with a password
vyrii --auth
```

Default credentials are `admin` / `admin`. Change them via the **Settings → Authentication** section in the HTML UI — no display or terminal access required. Credentials are stored in `~/.vyrii/config.json`.

Static UI files at `/ui/` are always served without auth so the login page loads even before credentials are entered.

### API endpoints

The server answers:

- `GET  /v1/models` — list available models
- `POST /v1/chat/completions` — OpenAI-compatible chat (streaming + non-streaming). It also takes `"attachments": ["input/report.pdf", …]` in a message (paths under `~/.vyrii`), `"images": [base64, …]` and OpenAI `image_url` parts with a `data:` URL
- `POST /vyrii/translate`
- `POST /vyrii/webask`
- `POST /vyrii/webcrawl`
- `POST /vyrii/deepagent`
- `POST /vyrii/webanalys`
- `GET  /vyrii/files/list`
- `POST /vyrii/files/mkdir`
- `POST /vyrii/files/upload` — `?dest=input&unique=1` never overwrites (the chat's attachments)
- `GET  /vyrii/files/raw?path=…` — the file itself
- `GET  /vyrii/model/caps?model=…` — `{"vision": true|false|null}` (null = unknown)
- `DELETE /vyrii/files`
- `POST /vyrii/files/index`

---

## Project layout

```
vyrii/
├── vyrii/
│   ├── flask_api.py     # Flask server — the API of the HTML UI (zero Rust deps)
│   ├── engine.py        # LLM streaming, model listing, smart context
│   ├── adapter.py       # ChatAdapter — unified interface for flows
│   ├── ctxwindow.py     # AutoCut Context — sliding window projection (self-contained port of 1bcoder's /ctx window)
│   ├── tools.py         # fetch_text, HTML stripping
│   ├── history.py       # SQLite chat history
│   ├── scheduler.py     # background task scheduler
│   ├── parallel.py      # parallel profile management
│   ├── mcp_client.py    # MCP server subprocess management
│   ├── __main__.py      # CLI entry point
│   └── flows/
│       ├── webask.py    # web search + answer flow
│       ├── webcrawl.py  # site crawler flow
│       ├── webanalys.py # multi-page web research flow
│       ├── webindex.py  # crawl + simargl index flow
│       ├── deepagent_md.py  # multi-section document generation
│       ├── scan.py      # large-file compaction flow
│       ├── glossary.py  # LLM-wiki knowledge base builder (self-contained port of 1bcoder's /flow glossary)
│       ├── obfuscate.py
│       └── deobfuscate.py
├── images/
│   └── vyrii2.png
├── pyproject.toml
├── README.md
└── .gitignore

~/.vyrii/                # user data (created on first run)
    ├── crawl/           # WebCrawl output
    ├── files/           # user files (for RAG indexing)
    ├── .simargl/        # simargl RAG index
    ├── .1bcoder/scan/   # Scan flow output (compact_N.md)
    ├── config.json      # saved settings (theme, lang, timeout)
    ├── scheduler.json   # scheduler tasks
    └── history.db       # chat history (SQLite)
```

---

## Part of the SIMARGL toolkit

vyrii is one of fifteen tools that together form an **intellectual development support system**:

| Tool | Role |
|---|---|
| **[simargl](https://github.com/szholobetsky/simargl)** | Task-to-code retrieval — given a task description, finds which files and modules are likely affected, using semantic similarity over git history |
| **[svitovyd](https://github.com/szholobetsky/svitovyd)** | Project map — scans any codebase and produces a structural map of definitions and cross-file dependencies; queried from the CLI, a web UI with a layered map, or an MCP server |
| **[1bcoder](https://github.com/szholobetsky/1bcoder)** | AI coding assistant for small local models — surgical context management, agents, parallel inference, proc scripts |
| **[yasna](https://github.com/szholobetsky/yasna)** | Session memory — indexes conversations from all AI agents so you can find what was discussed, when, and where |
| **[radogast](https://github.com/szholobetsky/radogast)** | Context drift monitor — measures how far an AI agent's conversation has drifted from the original task |
| **[vyrii](https://github.com/szholobetsky/vyrii)** | Local AI web UI — chat, translate, web research, RAG and file management in the browser (Flask); powered by Ollama or any OpenAI-compatible backend |
| **[syryn](https://github.com/szholobetsky/syryn)** | Bluetooth identity beacon for headless devices — the device's IP is its Bluetooth name; hostname, mDNS and network interfaces on request |
| **[alkonost](https://github.com/szholobetsky/alkonost)** | Browser cockpit for 1bcoder's flows — the `deepagent_*` spec pipeline (plan tree → specs → task board) and the glossary (build, browse, search), tuned for small local models |
| **[gamayun](https://github.com/szholobetsky/gamayun)** | Statistical ontology without an LLM — builds triples of terms, identifiers, files and modules from task history or a folder of documents and code; every triple carries its significance test |
| **[mokosh](https://github.com/szholobetsky/mokosh)** | Dataset gathering — commits of a git repository and the tasks of its tracker (Jira, GitHub, GitLab, YouTrack) in one SQLite database that the other tools read |
| **[magura](https://github.com/szholobetsky/magura)** | The image of a term across the code, without a build — glossary term → code names → files; the consensus of simargl, gamayun, svitovyd, the glossary and boyan with each source's singles; a field traced through the layers |
| **[boyan](https://github.com/szholobetsky/boyan)** | The project's own vocabulary — the names a project uses for its parts, learned from its files and task history without an LLM, and a translator (word2vec on the project) from anyone's words to those names and their files; magura's fifth, independent source |
| **[khors](https://github.com/szholobetsky/khors)** | Markdown document editor inside vyrii and alkonost — write beside the chat, a small local model rewrites the selection or writes at the cursor (shown as a diff to accept), Save as md / ODT / ODP in a theme with formulas and diagrams as LibreOffice objects |
| **[chur](https://github.com/szholobetsky/chur)** | Projects as folders of md files — a table of your projects with their fields (sort, filter, saved views), a full-text search that shows the place, the values used in each field, and the same words in the other tools' records (yasna, 1bcoder, alkonost, vyrii); no database, the files are the only truth |
| **[panteon](https://github.com/szholobetsky/panteon)** | The pantheon in one install — `pip install panteon` (Linux: `pipx install --include-deps panteon`) brings every tool; `panteon status` / `update` find every copy on the computer and update each the way it was installed; `panteon doctor` checks Python, PATH, Ollama's models by class and the autostart of vyrii and syryn |

- **simargl** finds the code related to a task by vector search over the task history (embeddings).
- **svitovyd** answers: *how is the code structured and what depends on what?*
- **1bcoder** answers: *how do I work with local models efficiently?*
- **yasna** answers: *where did I already discuss this?*
- **radogast** answers: *is the AI agent still on track toward the goal?*
- **vyrii** answers: *how do I access all of this through a browser?*
- **syryn** answers: *what is the address of this headless device?*
- **alkonost** answers: *how do I turn one task description into a reviewed, working plan — and see the project's glossary — without a big model or a big context window?*
- **gamayun** finds the code related to a task through an ontology of significant links between words, files and modules (no LLM).
- **mokosh** prepares the initial dataset from version control and the issue tracker.
- **magura** answers: *where does this business term live in the code, and which files do all the tools point to?*
- **boyan** answers: *what does this project call the thing I am describing, and where does it live?*
- **khors** answers: *how do I turn a chat, a plan or my notes into a document I can hand over — a text or slides — with a small model's help?*
- **chur** answers: *what am I working on, what did I decide in each project, and where did I write it down?*
- **panteon** answers: *how do I install, update and check all of this in one go?*

Together they cover the full development loop: understand the codebase, find relevant history, work with AI locally, access everything through a web UI, remember what was decided, and verify the context stays on target.

---

**(c) 2026 Stanislav Zholobetskyi, Oleh Andriichuk**
Institute for Information Recording, National Academy of Sciences of Ukraine, Kyiv
*PhD research: «Intelligent Technology for Software Development and Maintenance Support»*
