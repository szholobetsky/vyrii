/* ═══════════════════════════════════════════════════════
   vyrii UI  —  app.js
   All logic: state, i18n, API calls, tab handlers, UI utils
═══════════════════════════════════════════════════════ */

// ── Auth ──────────────────────────────────────────────
// Patch window.fetch to inject Basic Auth header when credentials are stored.
// When the server returns 401 (auth mode is on), show the login overlay.
(function () {
  const _orig = window.fetch.bind(window);

  window.fetch = function (url, opts) {
    opts = Object.assign({}, opts || {});
    // Only inject stored creds if the caller didn't pass an explicit Authorization header
    const hdrs = opts.headers || {};
    if (!hdrs['Authorization'] && !hdrs['authorization']) {
      const creds = sessionStorage.getItem('vyrii_creds');
      if (creds) {
        opts.headers = Object.assign({}, hdrs, { 'Authorization': 'Basic ' + creds });
      }
    }
    return _orig(url, opts).then(function (res) {
      if (res.status === 401) { _showLoginOverlay(); }
      return res;
    });
  };
})();

function _showLoginOverlay() {
  const el = document.getElementById('login-overlay');
  if (el) { el.style.display = 'flex'; applyLang(state ? state.lang : 'en'); }
}

function _hideLoginOverlay() {
  const el = document.getElementById('login-overlay');
  if (el) { el.style.display = 'none'; }
}

function doLogout() {
  sessionStorage.removeItem('vyrii_creds');
  // Hit the logout endpoint with fake credentials so the browser clears its Basic Auth cache.
  // Without this the browser auto-sends old cached credentials on the next probe and bypasses the overlay.
  fetch('/vyrii/auth/logout', {
    headers: { 'Authorization': 'Basic ' + btoa('logout:logout') }
  }).catch(() => {}).finally(() => _showLoginOverlay());
}

async function doLogin() {
  const user = (document.getElementById('login-user').value || '').trim();
  const pass = document.getElementById('login-pass').value || '';
  const errEl = document.getElementById('login-error');
  errEl.style.display = 'none';
  if (!user || !pass) { errEl.style.display = 'block'; return; }
  const creds = btoa(unescape(encodeURIComponent(user + ':' + pass)));
  try {
    // Test credentials explicitly — bypasses stored creds injection
    const res = await fetch('/v1/models', { headers: { 'Authorization': 'Basic ' + creds } });
    if (res.status === 401) { errEl.style.display = 'block'; return; }
    sessionStorage.setItem('vyrii_creds', creds);
    _hideLoginOverlay();
    loadModels();
    loadSettings();
    // what the page loaded at its start got 401 before the login (the password lives in sessionStorage:
    // every new tab / window starts without it) — the External Tools bar stayed empty until Settings was opened
    loadTools();
    loadThemes();
    waLoadEngines();
    checkExposure();
  } catch (e) {
    errEl.style.display = 'block';
  }
}

// ── i18n ──────────────────────────────────────────────
// I18N loaded from i18n.js


// ── STATE ─────────────────────────────────────────────
const state = {
  lang:      localStorage.getItem('lang')  || 'en',
  theme:     localStorage.getItem('theme') || 'ocean',
  model:     localStorage.getItem('model') || '',
  activeTab: 'chat',
  streaming: false,
  abortCtrl:   null,
  // [{role, content, dbId?, meta?}] — dbId = row id in history.db (unset =
  // not persisted yet); meta = {title, kind} for a context block added from
  // another tab (kind 'full' = everything the tool's model read, 'summary' =
  // what the tab shows); meta.attachments = [{path, name, kind}] for files
  // attached to a user message (path under ~/.vyrii, uploaded to input/)
  chatMessages: [],
  pendingAtt:  [],    // attachments of the message being written
  attUploads:  0,     // uploads still running
  chatId:      null,  // DB chat id (null = not yet saved)
  chatDocs:    [],    // the chat's documents: .md paths under ~/.vyrii (history.db chat_docs)
  toolCtx:     {},    // result element id -> full context of the last run
  toolRaw:     {},    // result element id -> the markdown it was rendered from
  fileViewRaw: '',    // raw content of currently viewed file
  selectedFile: null,
  showThinking: false,
  // context size of the chat: empty = auto (grows with the conversation), a number =
  // reserved for the whole answer too (a long program needs it before it starts)
  smartCtx: !_savedCtx(),
  fixedCtx: _savedCtx() || 4096,
  numPredict: _savedPredict(),   // "Answer max": the most tokens of an answer; 0 = no limit (the default)
  incognito: false,
  rolePrompt: null,   // selected role's system prompt for this chat, null if none
  roleName:   null,   // its display name, for the active-role label
};

// ── VIEWPORT HEIGHT (keeps --app-h = actual visible height on mobile) ─────
function _setAppH() {
  document.documentElement.style.setProperty('--app-h', window.innerHeight + 'px');
}
window.addEventListener('resize', _setAppH);
_setAppH();

// ── INIT ──────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  _setAppH();
  applyTheme(state.theme);
  applyLang(state.lang);
  loadThemes();
  setupTabNav();
  updateCtxIndicator();
  loadTools();
  waLoadEngines();
  checkExposure();

  // Shift+Enter submits on all tabs (find nearest btn-primary in same panel)
  document.addEventListener('keydown', e => {
    if (!(e.key === 'Enter' && e.shiftKey)) return;
    const ta = e.target;
    if (!(ta.tagName === 'TEXTAREA' || ta.tagName === 'INPUT')) return;
    if (ta.id === 'chat-input') return; // chat has its own handler
    const panel = ta.closest('.tab-panel, .subtab-panel, .form-row')
               || ta.closest('.panel-body');
    if (!panel) return;
    const btn = panel.querySelector('.btn-primary');
    if (btn) { e.preventDefault(); btn.click(); }
  });
  // Probe auth: if 401 and no stored creds, show login overlay
  const probe = await fetch('/v1/models').catch(() => ({ status: 0 }));
  if (probe.status !== 401) {
    loadModels();
  }
  // If 401, fetch wrapper already showed the overlay
});

// ── THEME ─────────────────────────────────────────────
async function loadThemes() {
  try {
    const res    = await fetch('/vyrii/themes');
    const data   = await res.json();
    const themes = data.themes || ['ocean'];
    const opts   = themes
      .map(n => `<option value="${n}"${n === state.theme ? ' selected' : ''}>${n.charAt(0).toUpperCase() + n.slice(1)}</option>`)
      .join('');
    ['theme-select', 'cfg-theme'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = opts;
    });
  } catch { /* offline — keep default */ }
}

function setTheme(name) {
  state.theme = name;
  localStorage.setItem('theme', name);
  applyTheme(name);
}

// highlight.js's colours follow the theme: atom-one-light on a light background (atom-one-dark's pale tokens
// could hardly be read on white), atom-one-dark on a dark one — read from the theme's --bg once it has loaded
function _hljsFollowTheme() {
  const hl = document.getElementById('hljs-link');
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  const m = /^#?([0-9a-f]{6})$/i.exec(bg);
  if (!hl || !m) return;
  const n = parseInt(m[1], 16), lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  const want = HLJS_CSS + (lum > 0.5 ? 'atom-one-light.min.css' : 'atom-one-dark.min.css');
  if (hl.href !== want) hl.href = want;
}
const HLJS_CSS = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/';

function applyTheme(name) {
  const link = document.getElementById('theme-link');
  if (link) { link.onload = _hljsFollowTheme; link.href = `themes/${name}.css`; _hljsFollowTheme(); }
  ['theme-select', 'cfg-theme'].forEach(id => {
    const el = document.getElementById(id);
    if (el && el.value !== name) el.value = name;
  });
}

// ── LANGUAGE ──────────────────────────────────────────
function setLang(l) {
  state.lang = l;
  localStorage.setItem('lang', l);
  applyLang(l);
}

function applyLang(l) {
  const d = I18N[l] || I18N.en;

  // text content
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.dataset.i18n;
    if (d[key] !== undefined) el.textContent = d[key];
  });

  // placeholders
  document.querySelectorAll('[data-i18n-ph]').forEach(el => {
    const key = el.dataset.i18nPh;
    if (d[key] !== undefined) el.placeholder = d[key];
  });

  // tooltips
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    const key = el.dataset.i18nTitle;
    if (d[key] !== undefined) el.title = d[key];
  });

  // sync language selects (sidebar + settings tab)
  ['lang-select', 'cfg-lang'].forEach(id => {
    const el = document.getElementById(id);
    if (el && el.value !== l) el.value = l;
  });

  // Active-role badge's text is set once via textContent (selectRole()), not
  // [data-i18n], since it needs the role's name interpolated — so it doesn't
  // get touched by the loop above and would otherwise stay frozen in whatever
  // language was active when the role was picked.
  if (state.roleName) _showActiveRoleLabel(state.roleName);

  // khors's drawer (when open) follows the language too, its tooltips included
  if (window.Khors && Khors.setLang) Khors.setLang(l);
  if (typeof _chatDocChanged === 'function') _chatDocChanged();   // the line under the chat
}

function t(key) {
  return (I18N[state.lang] || I18N.en)[key] || I18N.en[key] || key;
}

// ── MODELS ────────────────────────────────────────────
async function loadModels() {
  try {
    const res = await fetch('/v1/models');
    const data = await res.json();
    const items = data.data || [];
    const sel = document.getElementById('g-model');

    if (!items.length) {
      sel.innerHTML = '<option value="">— no models —</option>';
      return;
    }

    const groups = {};
    for (const m of items) {
      const g = m.group || 'local';
      if (!groups[g]) groups[g] = [];
      const label = m.id.includes('@') ? m.id.split('@')[0] : m.id;
      groups[g].push({ id: m.id, label });
    }

    const keys = Object.keys(groups);
    if (keys.length === 1) {
      sel.innerHTML = groups[keys[0]]
        .map(m => `<option value="${m.id}">${m.label}</option>`).join('');
    } else {
      sel.innerHTML = keys.map(g =>
        `<optgroup label="${g}">${groups[g]
          .map(m => `<option value="${m.id}">${m.label}</option>`).join('')}</optgroup>`
      ).join('');
    }

    const allIds = items.map(m => m.id);
    if (state.model && allIds.includes(state.model)) {
      sel.value = state.model;
    } else {
      state.model = allIds[0];
      sel.value = allIds[0];
    }
  } catch (e) {
    document.getElementById('g-model').innerHTML = '<option value="">— offline —</option>';
  }
}

function onModelChange() {
  state.model = document.getElementById('g-model').value;
  localStorage.setItem('model', state.model);
}

function getModel() {
  return document.getElementById('g-model').value || state.model;
}

// ── STATS POPUP ──────────────────────────────────────
async function toggleStatsPopup() {
  const popup = document.getElementById('stats-popup');
  if (popup.style.display !== 'none') {
    popup.style.display = 'none';
    return;
  }
  try {
    const res = await fetch('/vyrii/stats');
    const data = await res.json();
    const rows = (data.stats || []);
    if (!rows.length) {
      popup.innerHTML = `<div class="stats-empty">${t('stats_title')}: —</div>`;
    } else {
      const hdr = `<tr><th>${t('stats_host')}</th><th>${t('stats_active')}</th><th>1m</th><th>5m</th><th>15m</th><th></th></tr>`;
      const body = rows.map(r => {
        const busy = r.active > 0;
        const badge = busy
          ? `<span class="stats-badge busy">${t('stats_busy')}</span>`
          : `<span class="stats-badge idle">${t('stats_idle')}</span>`;
        return `<tr><td>${r.host}</td><td>${r.active}</td><td>${r.req_1m}</td><td>${r.req_5m}</td><td>${r.req_15m}</td><td>${badge}</td></tr>`;
      }).join('');
      popup.innerHTML = `<div class="stats-header">${t('stats_title')}</div><table class="stats-table"><thead>${hdr}</thead><tbody>${body}</tbody></table>`;
    }
    popup.style.display = 'block';
  } catch (e) {
    popup.innerHTML = `<div class="stats-empty">${t('error_prefix')}${e.message}</div>`;
    popup.style.display = 'block';
  }
}

document.addEventListener('click', (e) => {
  const popup = document.getElementById('stats-popup');
  if (popup && popup.style.display !== 'none' &&
      !popup.contains(e.target) && !e.target.classList.contains('sf-stats-btn')) {
    popup.style.display = 'none';
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const popup = document.getElementById('stats-popup');
    if (popup) popup.style.display = 'none';
  }
});

// ── LOCK / RESERVE ───────────────────────────────────
function _currentHost() {
  const model = getModel();
  if (model.includes('@')) {
    const rest = model.split('@')[1];
    const m = rest.match(/(?:ollama|openai):\/\/(.+)/);
    return m ? m[1] : '';
  }
  return '';
}

async function toggleLock() {
  const host = _currentHost();
  if (!host) { showToast(t('lock_no_remote')); return; }
  try {
    const info = await (await fetch('/vyrii/lock')).json();
    const cur = (info.locks || {})[host];
    const action = cur ? 'release' : 'lock';
    const res = await fetch('/vyrii/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host, action }),
    });
    const data = await res.json();
    const btn = document.getElementById('lock-btn');
    if (action === 'lock') {
      if (data.ok) {
        if (btn) btn.innerHTML = '&#x1F512;';
        showToast(t('lock_btn_lock') + ': ' + host);
      } else {
        showToast(data.error || t('lock_busy'));
      }
    } else {
      if (btn) btn.innerHTML = '&#x1F513;';
      showToast(t('lock_btn_release') + ': ' + host);
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

// ── ACTIVE PROFILE (settings) ────────────────────────
async function loadProfileOptions() {
  const sel = document.getElementById('cfg-active-profile');
  if (!sel) return;
  try {
    const res = await fetch('/vyrii/team/profiles');
    const data = await res.json();
    const profiles = data.profiles || [];
    sel.innerHTML = `<option value="">${t('no_profile')}</option>` +
      profiles.map(p => `<option value="${p.name}">${p.name}</option>`).join('');
  } catch { /* keep default option */ }
}

// ── TAB NAVIGATION ────────────────────────────────────
function setupTabNav() {
  document.querySelectorAll('.nav-item[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
}

function switchTab(tab) {
  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));

  const navBtn = document.querySelector(`.nav-item[data-tab="${tab}"]`);
  const panel  = document.getElementById(`tab-${tab}`);
  if (navBtn) navBtn.classList.add('active');
  if (panel)  panel.classList.add('active');

  state.activeTab = tab;

  if (tab === 'files' && !state.filesLoaded) {
    state.filesLoaded = true;
    refreshFiles();
  }
  if (tab === 'rag')      ragRefreshProjects();
  if (tab === 'scan')     scModeHint();
  if (tab === 'settings') { loadSettings(); loadTools(); }
  if (tab === 'webask')   waLoadEngines();
  if (tab === 'process')  procRefresh();
  if (tab === 'profile')   profileLoad();
  if (tab === 'team')      teamLoadProfiles();
  if (tab === 'scheduler') schRefresh();
  if (tab === 'projects')  projRefresh();
  if (tab === 'simargl')   loadProjectSelects();
  if (tab === 'svitovyd')  loadProjectSelects();
  if (tab === 'prompts')   prmRefresh();
  if (tab === 'glossary')  glossaryRefreshProjects();
  if (tab === 'ontology')  ontologyRefreshProjects();
  if (tab === 'role')      roleRefresh();
}

// ── MARKDOWN RENDERER ─────────────────────────────────

// A fence's language: the first word of its info string that highlight.js knows — a language or an alias
// (```python, ```py), else a file name or path (```src/app/main.ts, ```main.py:10-20 → its extension; Dockerfile,
// Makefile by name). '' = not known: the block is highlighted by highlightAuto (any language).
const _CODE_PLAIN = new Set(['text', 'txt', 'plain', 'plaintext', 'output', 'log', 'console', 'none']);
function codeLang(info) {
  if (typeof hljs === 'undefined') return '';
  for (let tok of String(info || '').trim().split(/[\s,{}]+/)) {
    tok = tok.replace(/^[.:=]+|[:]\d.*$|:$/g, '').replace(/^(?:file|title|filename)=/i, '').replace(/["']/g, '');
    if (!tok) continue;
    const low = tok.toLowerCase();
    if (_CODE_PLAIN.has(low)) return 'plaintext';
    const name = low.split(/[\\/]/).pop();
    const ext = name.includes('.') ? name.split('.').pop() : '';
    for (const c of [low, _HLJS_LANG[low], name === 'dockerfile' ? 'dockerfile' : '', name === 'makefile' ? 'makefile' : '',
                     ext, _HLJS_LANG[ext]]) {
      if (c && hljs.getLanguage(c)) return c;
    }
  }
  return '';
}

// A fenced block as HTML: highlighted in its language, else by highlightAuto — a guess among the languages a
// chat shows most (_CODE_GUESS: the whole bundle guessed bash for SQL, scss for a line of prose); skipped over
// 20 000 characters (the chat re-renders the last message on every streamed piece) and for a one-line fence
// (auto = false); the fence's label (a language, a file name) in the corner.
// the copy icon: two overlapping rounded squares, drawn in the button's own colour
const COPY_ICON = '<svg class="copy-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" '
  + 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M8 16H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h7a3 3 0 0 1 3 3v2"/>'      // the back square, only what shows
  + '<rect x="8" y="8" width="13" height="13" rx="3"/></svg>';
const _CODE_GUESS = ['python', 'javascript', 'typescript', 'java', 'kotlin', 'csharp', 'c', 'cpp', 'go', 'rust',
  'php', 'ruby', 'sql', 'bash', 'json', 'yaml', 'xml', 'css', 'ini', 'diff', 'markdown'];
function codeBlockHtml(info, code, auto = true) {
  code = String(code).replace(/^\n+/, '').replace(/\s+$/, '');      // not trim(): the first line's indent stays
  info = String(info || '').trim();
  const label = info ? ` data-label="${escHtml(info.slice(0, 80))}"` : '';
  let body = escHtml(code), cls = '';
  if (typeof hljs !== 'undefined' && code) {
    const lang = codeLang(info);
    try {
      if (lang && lang !== 'plaintext') {
        body = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value; cls = ` class="hljs language-${lang}"`;
      } else if (!lang && auto && code.length <= 20000) {
        const r = hljs.highlightAuto(code, _CODE_GUESS.filter(l => hljs.getLanguage(l)));
        body = r.value; cls = ` class="hljs${r.language ? ' language-' + r.language : ''}"`;
      }
    } catch { body = escHtml(code); cls = ''; }
  }
  // the wrapper holds the label and the copy button, so neither scrolls away with a wide block
  return `<div class="code-wrap"${label}><button class="code-copy" onclick="copyCodeBlock(this)" title="Copy">${COPY_ICON}</button>`
    + `<pre class="code-block"><code${cls}>${body}</code></pre></div>`;
}

function copyCodeBlock(btn) {
  const code = btn.parentElement?.querySelector('pre code');
  if (code) _copyText(code.textContent);
}

function md(text) {
  if (!text) return '';

  // Handle <think>...</think> blocks (chain-of-thought from Qwen/DeepSeek)
  if (state.showThinking) {
    text = text.replace(/<think>([\s\S]*?)<\/think>/gi,
      (_, inner) => `\n<details class="thinking-block" open><summary>${t('thinking_label')}</summary>\n\n${inner.trim()}\n\n</details>\n`);
  } else if (state.streaming && /<think>(?![\s\S]*<\/think>)/i.test(text)) {
    text = text.replace(/<think>([\s\S]*)$/i,
      (_, inner) => `\n<details class="thinking-block" open><summary>${t('thinking_label')}</summary>\n\n${inner.trim()}\n\n</details>\n`);
  } else {
    text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  }

  // Step 0 — extract math blocks before anything else (LaTeX / KaTeX)
  const mathBlocks = [];
  // display math: ```math fence (GitHub/GitLab style)
  let s = text.replace(/^[ \t]*```math[ \t]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm, (m, a) => {
    const idx = mathBlocks.length;
    mathBlocks.push({ display: true, tex: a.trim() });
    return `\x00MB${idx}\x00`;
  });
  // display math: $$ ... $$ or \[ ... \]
  s = s.replace(/\$\$([\s\S]*?)\$\$|\\\[([\s\S]*?)\\\]/g, (m, a, b) => {
    const idx = mathBlocks.length;
    mathBlocks.push({ display: true, tex: (a ?? b).trim() });
    return `\x00MB${idx}\x00`;
  });
  // inline math: $ ... $ (not $$) or \( ... \)
  s = s.replace(/\$([^\$\n]+?)\$|\\\((.+?)\\\)/g, (m, a, b) => {
    const idx = mathBlocks.length;
    mathBlocks.push({ display: false, tex: (a ?? b).trim() });
    return `\x00MB${idx}\x00`;
  });

  // Step 1a — extract mermaid blocks
  const mermaidBlocks = [];
  s = s.replace(/```mermaid\n?([\s\S]*?)```/g, (_, c) => {
    const idx = mermaidBlocks.length;
    mermaidBlocks.push(c.trim());
    return `\x00MM${idx}\x00`;
  });

  // Step 1b — extract pipe tables (| col | col | with --- separator)
  const tableBlocks = [];
  s = s.replace(/(^\|.+\|[ \t]*\n\|[ \t]*[-:]+[-| :\t]*\n(?:\|.+\|[ \t]*\n?)+)/gm, (m) => {
    const idx = tableBlocks.length;
    tableBlocks.push(m.trim());
    return `\x00TB${idx}\x00`;
  });

  // Step 1c — extract remaining code blocks before escaping; highlighted by highlight.js (codeBlockHtml)
  const codeBlocks = [];
  s = s.replace(/```([^\n`]*)\n([\s\S]*?)```|```([^\n]*?)```/g, (_, info, c, one) => {
    const idx = codeBlocks.length;
    codeBlocks.push(one !== undefined ? codeBlockHtml('', one, false) : codeBlockHtml(info, c));
    return `\x00CB${idx}\x00`;
  });

  // Step 2 — escape ALL HTML entities in remaining text (prevents <tag> injection)
  s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // Step 3 — inline code. Step 2 has escaped it already: escaping again showed
  // `<form>` as the text "&lt;form&gt;" (&lt; -> &amp;lt;).
  s = s.replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`);

  // Step 4 — bold / italic
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g,     '<em>$1</em>');

  // Step 5 — headings
  s = s.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  s = s.replace(/^## (.+)$/gm,  '<h2>$1</h2>');
  s = s.replace(/^# (.+)$/gm,   '<h1>$1</h1>');

  // Step 6 — lists
  s = s.replace(/^[*-] (.+)$/gm,    '<li>$1</li>');
  s = s.replace(/^\d+\. (.+)$/gm,   '<li>$1</li>');
  s = s.replace(/(<li>[\s\S]*?<\/li>\n?)+/g, m => `<ul>${m}</ul>`);

  // Step 7 — paragraphs (double newline)
  s = s.split(/\n{2,}/)
    .map(para => para.startsWith('<') ? para : `<p>${para.replace(/\n/g, '<br>')}</p>`)
    .join('');

  // Step 8 — restore code blocks
  s = s.replace(/\x00CB(\d+)\x00/g, (_, i) => codeBlocks[+i]);

  // Step 8b — restore table blocks as HTML tables
  s = s.replace(/\x00TB(\d+)\x00/g, (_, i) => {
    const raw = tableBlocks[+i];
    const lines = raw.split('\n').filter(l => l.trim());
    if (lines.length < 2) return escHtml(raw);
    const parseRow = (line) => line.split('|').slice(1, -1).map(c => c.trim());
    const headers = parseRow(lines[0]);
    const aligns = parseRow(lines[1]).map(c => {
      if (c.startsWith(':') && c.endsWith(':')) return 'center';
      if (c.endsWith(':')) return 'right';
      return 'left';
    });
    let h = '<table class="md-table"><thead><tr>';
    headers.forEach((hd, j) => {
      h += `<th style="text-align:${aligns[j] || 'left'}">${escHtml(hd)}</th>`;
    });
    h += '</tr></thead><tbody>';
    for (let r = 2; r < lines.length; r++) {
      const cells = parseRow(lines[r]);
      h += '<tr>';
      cells.forEach((c, j) => {
        h += `<td style="text-align:${aligns[j] || 'left'}">${escHtml(c)}</td>`;
      });
      h += '</tr>';
    }
    h += '</tbody></table>';
    return h;
  });

  // Step 9 — render math blocks via KaTeX
  s = s.replace(/\x00MB(\d+)\x00/g, (_, i) => {
    const mb = mathBlocks[+i];
    const encoded = mb.tex.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const tag = mb.display ? 'div' : 'span';
    try {
      const html = katex.renderToString(mb.tex, { displayMode: mb.display, throwOnError: false });
      return `<${tag} class="katex-wrap${mb.display ? ' katex-display-wrap' : ''}" data-tex="${encoded}">${html}<button class="katex-copy" onclick="copyKatexSrc(this)" title="Copy LaTeX">&#128203;</button></${tag}>`;
    } catch { return escHtml(mb.tex); }
  });

  // Step 10 — insert mermaid placeholders (rendered async after innerHTML)
  s = s.replace(/\x00MM(\d+)\x00/g, (_, i) => {
    const raw = mermaidBlocks[+i];
    const encoded = raw.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    return `<div class="mermaid-wrap"><button class="mermaid-copy" onclick="copyMermaidSrc(this)" title="Copy source">&#128203;</button><pre class="mermaid" data-src="${encoded}">${escHtml(raw)}</pre></div>`;
  });

  return s;
}
  
function copyMsgRaw(idx) {
  const msg = state.chatMessages[idx];
  if (!msg) return;
  _copyText(msg.content);
}

function downloadMsgMd(idx) {
  const msg = state.chatMessages[idx];
  if (!msg) return;
  const blob = new Blob([msg.content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${msg.role === 'user' ? 'message' : 'response'}-${stamp}.md`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function copyMsgFmt(idx) {
  const el = document.querySelector(`#msg-${idx} .bubble`);
  if (!el) return;
  // without the copy buttons of code blocks, formulas and diagrams
  const clone = el.cloneNode(true);
  clone.querySelectorAll('.code-copy, .katex-copy, .mermaid-copy').forEach(b => b.remove());
  const html = clone.innerHTML;
  clone.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.appendChild(clone);
  const plain = clone.innerText;
  document.body.removeChild(clone);
  if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
    const item = new ClipboardItem({
      'text/html':  new Blob([html],  { type: 'text/html' }),
      'text/plain': new Blob([plain], { type: 'text/plain' })
    });
    navigator.clipboard.write([item])
      .then(() => showToast(t('copied')))
      .catch(() => _fallbackCopyFmt(el));
  } else {
    _fallbackCopyFmt(el);
  }
}

function _fallbackCopyFmt(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel.removeAllRanges(); sel.addRange(range);
  document.execCommand('copy');
  sel.removeAllRanges();
  showToast(t('copied'));
}

function _copyText(text) {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); document.body.removeChild(ta);
    showToast(t('copied'));
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => showToast(t('copied'))).catch(fallback);
  } else {
    fallback();
  }
}

function copyKatexSrc(btn) {
  const wrap = btn.parentElement;
  const src = wrap?.dataset.tex || '';
  _copyText(src);
}

function copyMermaidSrc(btn) {
  const pre = btn.parentElement.querySelector('pre.mermaid');
  const src = pre?.dataset.src || pre?.textContent || '';
  _copyText(src);
}

function retryMsg(idx) {
  const msg = state.chatMessages[idx];
  if (!msg || msg.role !== 'assistant' || state.streaming) return;
  state.chatMessages.splice(idx, 1);
  _histDeleteMsg(msg);   // otherwise the old answer comes back on reload
  renderChatMessages();
  const prev = state.chatMessages[idx - 1];
  if (prev && prev.role === 'user') {
    // sendChat pushes the question again — take the old one out, or the model
    // gets it (and its attached files) twice
    state.chatMessages.splice(idx - 1, 1);
    _histDeleteMsg(prev);
    document.getElementById('chat-input').value = prev.content;
    state.pendingAtt = [...(prev.meta?.attachments || [])];
    sendChat();
  }
}

function renderMermaid(container) {
  if (typeof mermaid === 'undefined') return;
  const nodes = (container || document).querySelectorAll('pre.mermaid:not([data-processed])');
  if (!nodes.length) return;
  try { mermaid.run({ nodes }); } catch {}
}

function escHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ── UI HELPERS ────────────────────────────────────────
function setResult(id, html, isHtml = false) {
  delete state.toolRaw[id];
  const el = document.getElementById(id);
  if (!el) return;
  if (isHtml) {
    el.innerHTML = html;
  } else {
    el.textContent = html;
  }
}

function setResultMd(id, text) {
  // keep the source: the rendered text of a KaTeX formula is a jumble of doubled symbols,
  // so Add to chat / Copy take this markdown, not innerText
  state.toolRaw[id] = text;
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = md(text);
  renderMermaid(el);
}

function setResultLoading(id) {
  _setToolCtx(id, '');
  delete state.toolRaw[id];
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = `<span class="status-bar"><span class="status-dot"></span>${t('generating')}</span>`;
}

function showToast(msg, duration = 2500) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), duration);
}

function copyResult(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const text = state.toolRaw[id] ?? (el.innerText || el.textContent);
  _copyText(text);
}

// ── LIVE OUTPUT OF TOOL TABS ──────────────────────────
// POST with {stream: true}: the server sends the model's text as it is written
// ("token"; "start" = a new model call), the flow's progress lines ("log") and,
// at the end, the usual JSON ("done"). The result box grows with the answer;
// the caller gets the same `data` as from res.json() and renders it as before.
async function streamJson(url, body, liveId, signal) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  });
  if (!(res.headers.get('content-type') || '').includes('event-stream')) {
    try { return await res.json(); } catch { return { error: `HTTP ${res.status}` }; }
  }
  const el = document.getElementById(liveId);
  let buf = '', text = '', log = '', data = null, timer = null;
  const paint = () => {
    timer = null;
    if (!el) return;
    const tail = log.split('\n').filter(l => l.trim()).slice(-4).join('\n');
    // a thinking model's <think>…</think> is not the answer: not shown, only "thinking…"
    const thinking = /<think>(?![\s\S]*<\/think>)/i.test(text);
    const shown = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim();
    el.innerHTML = (tail ? `<div class="live-log">${escHtml(tail)}</div>` : '')
      + (shown ? md(shown) : '')
      + (thinking ? `<div class="placeholder-text">${escHtml(t('live_thinking'))}</div>` : '')
      + '<span class="cursor-blink"></span>';
    if (el.scrollHeight > el.clientHeight) el.scrollTop = el.scrollHeight;
  };
  const later = () => { if (!timer) timer = setTimeout(paint, 80); };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!line.startsWith('data: ')) continue;
      let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      if (ev.type === 'token')      { text += ev.text; later(); }
      else if (ev.type === 'start') { text = ''; later(); }
      else if (ev.type === 'log')   { log += ev.text; later(); }
      else if (ev.type === 'done')  { data = ev.data; }
    }
  }
  clearTimeout(timer);
  return data || { error: t('api_error') };
}

// ── CONTEXT BLOCKS ────────────────────────────────────
// A tool tab's result goes to the chat as ONE user message shown as a
// collapsible block — no fake "Context received" reply, so deleting the block
// removes it from the context completely. 'summary' = what the tab shows;
// 'full' = everything the tool's model read (fetched pages, chunks, prompts)
// plus its answer, so the main chat can ask about the raw material too.

function _setToolCtx(id, ctx) {
  if (ctx) state.toolCtx[id] = ctx; else delete state.toolCtx[id];
  document.querySelectorAll(`[data-full-for="${id}"]`).forEach(btn => {
    btn.style.display = ctx ? '' : 'none';
    if (ctx) btn.textContent = `${t('add_full_to_chat')} (~${_estTokens(ctx).toLocaleString()} tok)`;
  });
}

function addContextBlock(title, text, kind = 'summary') {
  text = (text || '').trim();
  if (!text) return;
  const head = kind === 'full' ? `[${title} — ${t('block_full')}]` : `[${title}]`;
  state.chatMessages.push({ role: 'user', content: `${head}\n${text}`, meta: { title, kind } });
  switchTab('chat');
  renderChatMessages();
  updateCtxIndicator();
  showToast(t('ctx_added'));
}

function addToChat(id, mode = 'summary') {
  const el = document.getElementById(id);
  if (!el) return;
  // derive label from the enclosing tab's title
  const panel = el.closest('.tab-panel');
  const title = panel ? (panel.querySelector('.ph-title')?.textContent.trim() || '') : '';
  if (mode === 'full' && state.toolCtx[id]) {
    addContextBlock(title || id, state.toolCtx[id], 'full');
  } else {
    addContextBlock(title || id, state.toolRaw[id] ?? (el.innerText || el.textContent), 'summary');
  }
}

function _blockBody(msg) {
  // the first line is the "[Title]" header the model sees; the block shows it as its summary
  const nl = msg.content.indexOf('\n');
  return nl >= 0 ? msg.content.slice(nl + 1) : msg.content;
}

async function deleteMsg(idx) {
  if (state.streaming) { showToast(t('busy_streaming')); return; }
  const msg = state.chatMessages[idx];
  if (!msg) return;
  state.chatMessages.splice(idx, 1);
  renderChatMessages();
  updateCtxIndicator();
  await _histDeleteMsg(msg);
}

function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 140) + 'px';
}

// ── CHAT ──────────────────────────────────────────────
function chatKeyDown(e) {
  if (e.key === 'Enter' && e.shiftKey) {
    e.preventDefault();
    sendChat();
  }
  // Enter alone → new line (default textarea behaviour, no override needed)
}

function _savedPredict() {
  try { return +localStorage.getItem('num_predict') || 0; } catch (e) { return 0; }
}

function setPredict(value) {
  const n = Math.round(+value || 0);
  state.numPredict = n > 0 ? n : 0;
  try { localStorage.setItem('num_predict', state.numPredict ? String(state.numPredict) : ''); } catch (e) { /* not kept */ }
  const inp = document.getElementById('predict-input');
  if (inp) inp.value = state.numPredict || '';
}

function _savedCtx() {
  try { return +localStorage.getItem('ctx') || 0; } catch (e) { return 0; }
}

// the field is always there: a number fixes the size, an empty field means auto
function setCtxSize(value) {
  const n = Math.round(+value || 0);
  state.smartCtx = n < 1024;
  if (!state.smartCtx) state.fixedCtx = n;
  try { localStorage.setItem('ctx', state.smartCtx ? '' : String(n)); } catch (e) { /* not kept */ }
  updateCtxIndicator();
  _chatDocChanged();
}

function updateCtxIndicator() {
  const el = document.getElementById('ctx-indicator');
  if (!el) return;
  let total = state.chatMessages.reduce((s, m) => s + (m.content?.length || 0), 0);
  const note = document.getElementById('chat-doc-note');
  if (window.Khors && state.khorsInChat && Khors.isOpen() && note && !note.classList.contains('too-big')) total += Khors.text().length;
  const tokens = Math.max(1, Math.round(total / 3));
  if (state.smartCtx) {
    let ctx = 2048;
    while (tokens >= ctx * 0.7) ctx += 2048;
    el.textContent = `~${tokens} / ${ctx} auto`;
  } else {
    el.textContent = `~${tokens} / ${state.fixedCtx} fixed`;
  }
  const inp = document.getElementById('ctx-fixed-input');
  if (inp && document.activeElement !== inp) inp.value = state.smartCtx ? '' : state.fixedCtx;
  const pin = document.getElementById('predict-input');
  if (pin && document.activeElement !== pin) pin.value = state.numPredict || '';
}

function toggleCtxMode() {
  setCtxSize(state.smartCtx ? state.fixedCtx : 0);
}

function toggleIncognito(on) {
  state.incognito = on;
  const label = document.querySelector('.chk-incognito');
  if (label) label.style.color = on ? '#f5a623' : '';
  if (on && state.chatId) {
    fetch(`/vyrii/history/chats/${state.chatId}`, { method: 'DELETE' }).catch(() => {});
    state.chatId = null;
    state.chatMessages.forEach(m => delete m.dbId);
  }
}

function newChat() {
  state.chatMessages = [];
  state.pendingAtt   = [];
  renderPendingAtt();
  state.chatId     = null;
  state.chatDocs   = [];
  _khorsDocBtn();
  _khorsMenuClose();
  state.rolePrompt = null;
  state.roleName   = null;
  _showRolePicker();
  _hideActiveRoleLabel();
  renderChatMessages();
  updateCtxIndicator();
}

function clearChat() { newChat(); }

async function compactChat() {
  if (state.chatMessages.length < 2) return;
  const model = getModel();
  if (!model) { showToast(t('no_model')); return; }
  const btn = document.getElementById('btn-compact');
  if (btn) btn.disabled = true;
  showToast(t('compacting'));
  try {
    const resp = await fetch('/vyrii/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: state.chatMessages, model }),
    });
    const data = await resp.json();
    if (!data.summary) { showToast(t('error_prefix') + (data.error || '?')); return; }
    // start new chat with compact summary
    state.chatMessages = [
      { role: 'user',      content: '[Compacted conversation summary]\n\n' + data.summary },
      { role: 'assistant', content: t('compacted_ok') },
    ];
    state.chatId     = null;
    renderChatMessages();
    updateCtxIndicator();
    showToast(t('compacted_ok'));
    // compact effectively starts a fresh conversation container — role's
    // "new chat" moment has already passed for these messages, though, so
    // keep the picker hidden rather than re-showing it.
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── CHAT HISTORY ──────────────────────────────────────
function toggleHistory() {
  const panel = document.getElementById('chat-hist-panel');
  const opening = !panel.classList.contains('open');
  panel.classList.toggle('open');
  if (opening) {
    document.getElementById('chp-search').value = '';
    loadHistoryList('');
  }
}

let _histTimer = null;
function searchHistory(q) {
  clearTimeout(_histTimer);
  _histTimer = setTimeout(() => loadHistoryList(q), 280);
}

async function loadHistoryList(q = '') {
  const list = document.getElementById('chp-list');
  list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px">${t('loading')}</div>`;
  try {
    const url = q.trim()
      ? '/vyrii/history/search?q=' + encodeURIComponent(q.trim())
      : '/vyrii/history/chats';
    const data = await (await fetch(url)).json();
    if (!data.length) {
      list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px">${t('hist_empty')}</div>`;
      return;
    }
    list.innerHTML = data.map(ch => {
      const date = new Date(ch.created_at * 1000).toLocaleDateString();
      return `
        <div class="chp-item" id="chpi-${ch.id}">
          <div class="chp-item-body" onclick="loadHistoryChat(${ch.id})">
            <div class="chp-title">${escHtml(ch.title)}</div>
            <div class="chp-date">${date}</div>
          </div>
          <button class="btn btn-ghost btn-sm chp-del"
            onclick="deleteHistoryChat(${ch.id})" title="Delete">✕</button>
        </div>`;
    }).join('');
  } catch (e) {
    list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px">${t('error_prefix')}${e.message}</div>`;
  }
}

async function loadHistoryChat(chatId) {
  try {
    const data = await (await fetch('/vyrii/history/chats/' + chatId)).json();
    if (data.error) { showToast(data.error); return; }
    const allMsgs = data.messages || [];
    // The role (if any) was saved as a hidden system message #0 — keep it out
    // of the rendered bubble list, but restore it so continuing this chat
    // still uses it (previously this was always reset to null on load).
    const rolePrompt = (allMsgs.find(m => m.role === 'system') || {}).content || null;
    state.chatMessages = allMsgs.filter(m => m.role !== 'system').map(m => {
      const msg = { role: m.role, content: m.content, dbId: m.id };
      if (m.meta) msg.meta = m.meta;
      return msg;
    });
    state.chatId       = chatId;
    state.chatDocs     = data.docs || [];
    _khorsDocBtn();
    state.rolePrompt   = rolePrompt;
    state.roleName     = null;
    _hideRolePicker();
    if (rolePrompt) {
      // best-effort: show the role's name if it's still in the library
      fetch('/vyrii/roles').then(r => r.json()).then(d => {
        const match = (d.roles || []).find(x => x.prompt === rolePrompt);
        if (match) { state.roleName = match.name; _showActiveRoleLabel(match.name); }
      }).catch(() => {});
    } else {
      _hideActiveRoleLabel();
    }
    renderChatMessages();
    updateCtxIndicator();
    document.getElementById('chat-hist-panel').classList.remove('open');
    const box = document.getElementById('chat-messages');
    if (box) box.scrollTop = box.scrollHeight;
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function deleteHistoryChat(chatId) {
  try {
    await fetch('/vyrii/history/chats/' + chatId, { method: 'DELETE' });
    document.getElementById('chpi-' + chatId)?.remove();
    const list = document.getElementById('chp-list');
    if (list && !list.querySelector('.chp-item')) {
      list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px">${t('hist_empty')}</div>`;
    }
    if (state.chatId === chatId) newChat();
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

function renderChatMessages() {
  const container = document.getElementById('chat-messages');
  if (!state.chatMessages.length) {
    container.innerHTML = `<div class="placeholder-text" style="text-align:center;padding:40px 0">${t('chat_empty')}</div>`;
    return;
  }
  container.innerHTML = state.chatMessages.map((msg, i) => {
    const isUser  = msg.role === 'user';
    const isBlock = isUser && msg.meta && msg.meta.title;
    const avatar  = isBlock ? '📎' : isUser ? '👤' : '🤖';
    const cls     = isUser ? 'user' : 'asst';
    const name    = isBlock ? escHtml(msg.meta.title) : isUser ? 'You' : 'Assistant';
    const cursor  = (!isUser && i === state.chatMessages.length - 1 && state.streaming)
      ? '<span class="cursor-blink"></span>' : '';
    let bubble;
    if (isBlock) {
      const body = _blockBody(msg);
      const kind = msg.meta.kind === 'full' ? t('block_full') : t('block_summary');
      bubble = `<details class="ctx-block"><summary>${kind} · ~${_estTokens(body).toLocaleString()} tok</summary>`
             + `<div class="ctx-block-body">${md(body)}</div></details>`;
    } else {
      bubble = _attHtml(msg) + md(msg.content) + cursor;
    }
    return `
      <div class="msg-row ${cls}" id="msg-${i}">
        <div class="msg-avatar ${isUser ? 'usr' : 'bot'}">${avatar}</div>
        <div class="msg-wrap">
          <span class="msg-name">${name}</span>
          <div class="bubble${isBlock ? ' bubble-block' : ''}">${bubble}</div>
          <div class="msg-copy-group">
            <button class="msg-copy" onclick="copyMsgRaw(${i})" title="${t('copy_raw')}">MD</button>
            <button class="msg-copy" onclick="downloadMsgMd(${i})" title="${t('download_md')}">&#128190;</button>
            <button class="msg-copy" onclick="copyMsgFmt(${i})" title="${t('copy_fmt')}">${COPY_ICON}</button>
            <button class="msg-copy" onclick="khorsInsertMsg(${i})" title="Into the document, at its cursor">&#8594;&#128196;</button>${
              !isUser ? `<button class="msg-copy msg-retry" onclick="retryMsg(${i})" title="${t('retry_msg')}">&#x21bb;</button>` : ''}
            <button class="msg-copy msg-delete" onclick="deleteMsg(${i})" title="${t('delete_msg')}">&#128465;</button>
          </div>
        </div>
      </div>`;
  }).join('');
  renderMermaid(container);
  _loadAttThumbs(container);
  container.scrollTop = container.scrollHeight;
}

function updateLastBubble() {
  const msgs = state.chatMessages;
  if (!msgs.length) return;
  const last = msgs[msgs.length - 1];
  const i    = msgs.length - 1;
  const el   = document.getElementById(`msg-${i}`);
  if (!el) { renderChatMessages(); return; }
  const bubble = el.querySelector('.bubble');
  if (!bubble) return;
  bubble.innerHTML = md(last.content) + (state.streaming ? '<span class="cursor-blink"></span>' : '');
  if (!state.streaming) renderMermaid(bubble);
  const container = document.getElementById('chat-messages');
  container.scrollTop = container.scrollHeight;
}

// ── HISTORY SAVE HELPERS ──────────────────────────────
async function _histEnsureChat(title) {
  if (state.chatId) return;
  try {
    const res = await fetch('/vyrii/history/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: title.slice(0, 50) }),
    });
    state.chatId = (await res.json()).id ?? null;
  } catch { /* offline or API-only mode without DB */ }
  // documents linked before the chat was saved (e.g. made in incognito, then incognito off)
  if (state.chatId && !state.incognito) {
    for (const path of state.chatDocs) {
      fetch(`/vyrii/history/chats/${state.chatId}/docs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
      }).catch(() => {});
    }
  }
}

async function _histSaveMsg(role, content, meta = null) {
  if (!state.chatId || (!content && !meta)) return null;
  try {
    const res = await fetch(`/vyrii/history/chats/${state.chatId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta ? { role, content, meta } : { role, content }),
    });
    return (await res.json()).id ?? null;
  } catch { return null; /* best-effort */ }
}

// persist every message that has no dbId yet, in order (up to index `upTo`, exclusive)
async function _histSaveUnsaved(upTo = state.chatMessages.length) {
  if (state.incognito || !state.chatId) return;
  for (const msg of state.chatMessages.slice(0, upTo)) {
    if (msg.dbId || (!msg.content && !msg.meta?.attachments?.length)) continue;
    const chatId = state.chatId;
    const id = await _histSaveMsg(msg.role, msg.content, msg.meta || null);
    if (id == null || state.chatId !== chatId) continue;
    msg.dbId = id;
    // deleted with the trash button while its save was in flight
    if (!state.chatMessages.includes(msg)) await _histDeleteMsg(msg);
  }
}

async function _histDeleteMsg(msg) {
  if (!msg.dbId || !state.chatId) return;
  try {
    await fetch(`/vyrii/history/chats/${state.chatId}/messages/${msg.dbId}`, { method: 'DELETE' });
  } catch { /* best-effort */ }
}

function _setChatBusy(busy) {
  document.getElementById('chat-status').style.display = busy ? 'flex' : 'none';
  document.getElementById('chat-send').style.display   = busy ? 'none' : '';
  document.getElementById('chat-stop').style.display   = busy ? ''     : 'none';
}

function interruptChat() {
  if (state.abortCtrl) state.abortCtrl.abort();
}

async function sendChat() {
  if (state.streaming) return;
  const input = document.getElementById('chat-input');
  const text  = input.value.trim();
  const atts  = state.pendingAtt;
  if (!text && !atts.length) return;
  if (state.attUploads) { showToast(t('att_wait')); return; }

  const model = getModel();
  if (!model) { showToast(t('no_model')); return; }

  input.value = '';
  input.style.height = 'auto';
  state.pendingAtt = [];
  renderPendingAtt();
  if (atts.some(a => a.kind === 'image')) _warnIfNoVision(model);

  state.chatMessages.push(atts.length
    ? { role: 'user', content: text, meta: { attachments: atts } }
    : { role: 'user', content: text });
  state.chatMessages.push({ role: 'assistant', content: '' });
  state.streaming  = true;
  state.abortCtrl  = new AbortController();
  renderChatMessages();
  _setChatBusy(true);

  if (!state.incognito) {
    const isNewChat = !state.chatId;
    await _histEnsureChat(text || atts.map(a => a.name).join(', '));
    // Persist the role as a hidden system message #0 — makes it survive
    // reloading this chat later (previously it only lived in state.rolePrompt,
    // in-memory, and silently vanished once you reopened the chat from history).
    if (isNewChat && state.rolePrompt) {
      await _histSaveMsg('system', state.rolePrompt);
    }
    await _histSaveUnsaved(state.chatMessages.length - 1);
  }

  // messages to send: all except the last empty assistant placeholder;
  // only role+content (+ the paths of attached files, which the server turns
  // into text / images) — dbId/meta are UI bookkeeping, not for the model API
  const toSend = state.chatMessages.slice(0, -1).map(m => m.meta?.attachments?.length
    ? { role: m.role, content: m.content, attachments: m.meta.attachments.map(a => a.path) }
    : { role: m.role, content: m.content });
  const doc = _chatDoc(toSend.reduce((s, m) => s + (m.content?.length || 0), 0) + (state.rolePrompt || '').length);
  if (doc && doc.fits) _withChatDoc(toSend, doc);
  _chatDocNote(doc);
  if (state.rolePrompt) {
    // Prepended before the server applies autocut, so the role's `first`
    // budget reservation actually protects it.
    toSend.unshift({ role: 'system', content: state.rolePrompt });
  }
  // Once a message goes out, the "pick a role" moment has passed for this chat.
  _hideRolePicker();

  try {
    const resp = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: toSend, stream: true,
        ...(state.smartCtx ? {} : { num_ctx: state.fixedCtx }),
        ...(state.numPredict ? { num_predict: state.numPredict } : {}) }),
      signal: state.abortCtrl.signal,
    });

    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

    const reader  = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') break;
        try {
          const obj   = JSON.parse(raw);
          if (obj.waiting) {
            state.chatMessages[state.chatMessages.length - 1].content =
              `⏳ ${t('queue_waiting')} (${obj.position})`;
            state._wasWaiting = true;
            updateLastBubble();
            continue;
          }
          const chunk = obj.choices?.[0]?.delta?.content ?? '';
          if (chunk) {
            if (state._wasWaiting) {
              state.chatMessages[state.chatMessages.length - 1].content = '';
              state._wasWaiting = false;
            }
            state.chatMessages[state.chatMessages.length - 1].content += chunk;
            updateLastBubble();
          }
        } catch { /* ignore malformed SSE line */ }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') {
      state.chatMessages[state.chatMessages.length - 1].content = `${t('error_prefix')}${e.message}`;
    }
    // AbortError: keep whatever was generated so far
  } finally {
    state.streaming = false;
    state.abortCtrl = null;
    _setChatBusy(false);
    updateLastBubble();
    const last = state.chatMessages[state.chatMessages.length - 1];
    if (!state.incognito && last && last.role === 'assistant' && last.content) {
      await _histSaveUnsaved();
    }
    updateCtxIndicator();
  }
}

// ── ATTACHMENTS ───────────────────────────────────────
// Files for the next message are uploaded at once (the Files tab's upload,
// into ~/.vyrii/input/, never overwriting); the message keeps only their
// paths, the server reads them on every send — a document becomes text, an
// image goes to a vision model.
const _ATT_IMG = /\.(png|jpe?g|webp|gif|bmp)$/i;

function _attKind(name) { return _ATT_IMG.test(name) ? 'image' : 'file'; }

async function attachFiles(files) {
  for (const f of Array.from(files || [])) {
    state.attUploads++;
    const tmp = { path: null, name: f.name, kind: _attKind(f.name), uploading: true };
    state.pendingAtt.push(tmp);
    renderPendingAtt();
    try {
      const fd = new FormData();
      fd.append('files', f, f.name);
      const res  = await fetch('/vyrii/files/upload?dest=input&unique=1', { method: 'POST', body: fd });
      const data = await res.json();
      if (!data.ok || !data.saved?.length) throw new Error(JSON.stringify(data.error || data));
      tmp.path = data.saved[0].replace(/\\/g, '/');
      tmp.name = tmp.path.split('/').pop();
      // a file the model cannot get (a PDF without pypdf, a scan, a binary
      // file) is refused now — no chip, the upload removed again
      const chk = await _checkAtt(tmp.path);
      if (!chk.ok) {
        state.pendingAtt = state.pendingAtt.filter(a => a !== tmp);
        showToast(t('att_unread') + tmp.name + ' — ' + chk.error, 8000);
        fetch('/vyrii/files', { method: 'DELETE', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: tmp.path }) }).catch(() => {});
        continue;
      }
      tmp.kind = chk.kind || tmp.kind;
      delete tmp.uploading;
    } catch (e) {
      state.pendingAtt = state.pendingAtt.filter(a => a !== tmp);
      showToast(t('att_failed') + f.name + ': ' + e.message);
    } finally {
      state.attUploads--;
      renderPendingAtt();
    }
  }
}

async function _checkAtt(path) {
  try {
    return await (await fetch('/vyrii/attach/check?path=' + encodeURIComponent(path))).json();
  } catch (e) {
    return { ok: true };   // an older server without the check: let it through
  }
}

// 📎 → a small menu: upload from this computer, or pick a file uploaded earlier
function toggleAttachMenu(e) {
  e?.stopPropagation();
  const m = document.getElementById('chat-attach-menu');
  m.style.display = m.style.display === 'none' ? '' : 'none';
}

function _closeAttachMenu() {
  const m = document.getElementById('chat-attach-menu');
  if (m) m.style.display = 'none';
}
document.addEventListener('click', e => {
  if (!e.target.closest?.('.chat-attach-wrap')) _closeAttachMenu();
});

function attachFromComputer() {
  _closeAttachMenu();
  document.getElementById('chat-file').click();
}

let _serverAtt = [];
async function openServerAtt() {
  _closeAttachMenu();
  const panel = document.getElementById('att-server-panel');
  const list  = document.getElementById('att-server-list');
  panel.style.display = '';
  list.innerHTML = `<div class="placeholder-text">${t('loading')}</div>`;
  try {
    _serverAtt = (await (await fetch('/vyrii/attach/list')).json()).files || [];
  } catch (e) {
    _serverAtt = [];
  }
  renderServerAtt();
  document.getElementById('att-server-filter').focus();
}

function closeServerAtt() {
  document.getElementById('att-server-panel').style.display = 'none';
}

function _fmtSize(n) {
  return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
}

function renderServerAtt() {
  const list = document.getElementById('att-server-list');
  const q = (document.getElementById('att-server-filter').value || '').trim().toLowerCase();
  const files = _serverAtt.filter(f => !q || f.name.toLowerCase().includes(q));
  if (!files.length) {
    list.innerHTML = `<div class="placeholder-text">${t('att_server_empty')}</div>`;
    return;
  }
  const picked = new Set(state.pendingAtt.map(a => a.path));
  list.innerHTML = files.map(f => `
    <div class="att-server-item${picked.has(f.path) ? ' picked' : ''}"
         onclick="pickServerAtt(${_serverAtt.indexOf(f)})" title="${escHtml(f.path)}">
      ${f.kind === 'image' ? `<img class="att-thumb" data-att="${escHtml(f.path)}" alt="">` : '<span>&#128196;</span>'}
      <span class="att-name">${escHtml(f.name)}</span>
      <span class="att-meta">${_fmtSize(f.size)} · ${new Date(f.mtime * 1000).toLocaleString()}</span>
    </div>`).join('');
  _loadAttThumbs(list);
}

async function pickServerAtt(i) {
  const f = _serverAtt[i];
  if (!f || state.pendingAtt.some(a => a.path === f.path)) return;
  const chk = await _checkAtt(f.path);
  if (!chk.ok) { showToast(t('att_unread') + f.name + ' — ' + chk.error, 8000); return; }
  state.pendingAtt.push({ path: f.path, name: f.name, kind: chk.kind || f.kind });
  renderPendingAtt();
  renderServerAtt();
}

function removePendingAtt(i) {
  state.pendingAtt.splice(i, 1);
  renderPendingAtt();
}

function renderPendingAtt() {
  const box = document.getElementById('chat-attach-list');
  if (!box) return;
  box.style.display = state.pendingAtt.length ? '' : 'none';
  box.innerHTML = state.pendingAtt.map((a, i) => `
    <span class="att-chip${a.uploading ? ' att-uploading' : ''}">
      ${a.kind === 'image' && a.path ? `<img class="att-thumb" data-att="${escHtml(a.path)}" alt="">`
        : (a.kind === 'image' ? '&#128444;' : '&#128196;')}
      <span class="att-name">${escHtml(a.name)}</span>
      ${a.uploading ? '<span class="att-spin">…</span>'
        : `<button class="att-x" onclick="removePendingAtt(${i})" title="${t('delete_msg')}">✕</button>`}
    </span>`).join('');
  _loadAttThumbs(box);
}

function _attHtml(msg) {
  const atts = msg.meta?.attachments;
  if (!atts?.length) return '';
  return '<div class="att-row">' + atts.map(a => a.kind === 'image'
    ? `<img class="att-img" data-att="${escHtml(a.path)}" alt="${escHtml(a.name)}" title="${escHtml(a.name)}">`
    : `<span class="att-chip" title="${escHtml(a.path)}">&#128196; <span class="att-name">${escHtml(a.name)}</span></span>`
  ).join('') + '</div>';
}

// <img src> sends no Authorization header, so images come through fetch (which
// carries the stored credentials) as blob URLs, cached per path.
const _attUrls = new Map();
function _loadAttThumbs(root) {
  root.querySelectorAll('img[data-att]').forEach(async img => {
    const path = img.dataset.att;
    try {
      let url = _attUrls.get(path);
      if (!url) {
        const res = await fetch('/vyrii/files/raw?path=' + encodeURIComponent(path));
        if (!res.ok) throw new Error(res.status);
        url = URL.createObjectURL(await res.blob());
        _attUrls.set(path, url);
      }
      img.src = url;
      img.onclick = () => window.open(url, '_blank');
    } catch {
      img.replaceWith(Object.assign(document.createElement('span'),
        { className: 'att-chip', textContent: '🖼 ' + path.split('/').pop() + ' — ' + t('att_missing') }));
    }
  });
}

async function _warnIfNoVision(model) {
  try {
    const d = await (await fetch('/vyrii/model/caps?model=' + encodeURIComponent(model))).json();
    if (d.vision === false) showToast(t('att_no_vision'), 6000);
  } catch { /* unknown — send anyway */ }
}

function _initAttachDrop() {
  const area  = document.querySelector('#tab-chat .chat-main');
  const input = document.getElementById('chat-input');
  if (!area || !input) return;
  area.addEventListener('dragover', e => {
    if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); area.classList.add('att-drop'); }
  });
  area.addEventListener('dragleave', e => {
    if (!area.contains(e.relatedTarget)) area.classList.remove('att-drop');
  });
  area.addEventListener('drop', e => {
    area.classList.remove('att-drop');
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    attachFiles(e.dataTransfer.files);
  });
  // a pasted screenshot has no name of its own (or always "image.png") — give it one
  input.addEventListener('paste', e => {
    const files = Array.from(e.clipboardData?.items || [])
      .filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    attachFiles(files.map((f, i) => {
      const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const num = files.length > 1 ? '-' + (i + 1) : '';
      return new File([f], `paste-${stamp}${num}.${ext}`, { type: f.type });
    }));
  });
}
document.addEventListener('DOMContentLoaded', _initAttachDrop);

// ── TRANSLATE ─────────────────────────────────────────
function swapLangs() {
  const from = document.getElementById('tr-from');
  const to   = document.getElementById('tr-to');
  [from.value, to.value] = [to.value, from.value];
}

async function runTranslate() {
  const text = document.getElementById('tr-input').value.trim();
  if (!text) return;
  setResultLoading('tr-result');
  try {
    const data = await streamJson('/vyrii/translate', {
        text,
        from_lang: document.getElementById('tr-from').value,
        to_lang:   document.getElementById('tr-to').value,
        mode:      document.getElementById('tr-mode').value,
        model:     getModel(),
      }, 'tr-result');
    setResult('tr-result', data.result ?? data.error ?? t('api_error'));
  } catch (e) {
    setResult('tr-result', t('error_prefix') + e.message);
  }
}

// ── WEBASK ────────────────────────────────────────────
// The search engine is chosen here and saved on the server (config.json "search");
// WebAnalys, DeepAgent and every flow with a web search use the same choice.
let _waEngines = [];

async function waLoadEngines() {
  try {
    const data = await (await fetch('/vyrii/search/engines')).json();
    _waEngines = data.engines || [];
    const sel = document.getElementById('wa-engine');
    sel.innerHTML = _waEngines.map(e =>
      `<option value="${e.name}">${e.name} — ${e.label}${e.missing ? ' (' + e.missing + ')' : ''}</option>`).join('');
    sel.value = data.default || 'ddg';
    waEngineChanged(false);
  } catch (e) { /* older server: no selector */ }
}

function waEngineChanged(save = true) {
  const name = document.getElementById('wa-engine').value;
  const eng  = _waEngines.find(e => e.name === name) || {};
  const wrap = document.getElementById('wa-engine-opt-wrap');
  const inp  = document.getElementById('wa-engine-opt');
  const hint = document.getElementById('wa-engine-hint');
  if (eng.needs) {
    wrap.style.display = 'flex';
    document.getElementById('wa-engine-opt-label').textContent =
      t(eng.needs === 'key' ? 'wa_engine_needs_key' : 'wa_engine_needs_url');
    inp.type  = eng.needs === 'key' ? 'password' : 'url';
    inp.value = eng.needs === 'url' ? (eng.url || '') : '';
    inp.placeholder = eng.needs === 'key' ? (eng.has_key ? '••••••••' : '') : 'http://localhost:8888';
  } else {
    wrap.style.display = 'none';
  }
  hint.textContent = eng.missing ? `${name}: ${t('wa_engine_missing')}` : t('wa_engine_hint');
  if (save && !eng.missing) waEngineSave();
}

async function waEngineSave() {
  const name = document.getElementById('wa-engine').value;
  const eng  = _waEngines.find(e => e.name === name) || {};
  const body = { engine: name };
  const v = document.getElementById('wa-engine-opt').value.trim();
  if (eng.needs && v) body[eng.needs] = v;
  try {
    const data = await (await fetch('/vyrii/search/engine', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })).json();
    if (data.error) { showToast(data.error); return; }
    await waLoadEngines();
    document.getElementById('wa-engine').value = data.ok ? data.default : name;
    waEngineChanged(false);
    if (data.ok) showToast(t('wa_engine_saved') + data.default);
  } catch (e) { showToast(t('error_prefix') + e.message); }
}

async function runWebAsk() {
  const question = document.getElementById('wa-question').value.trim();
  if (!question) return;
  setResultLoading('wa-result');
  try {
    const data = await streamJson('/vyrii/webask', {
        question,
        url:   document.getElementById('wa-url').value.trim(),
        top_n: +document.getElementById('wa-n').value,
        model: getModel(),
      }, 'wa-result');
    setResultMd('wa-result', data.result ?? data.error ?? t('api_error'));
    _setToolCtx('wa-result', data.context || '');
  } catch (e) {
    setResult('wa-result', t('error_prefix') + e.message);
  }
}

// ── WEBCRAWL ──────────────────────────────────────────
function wcUpdateVisibility() {
  const mode   = document.getElementById('wc-mode').value;
  const filter = document.getElementById('wc-filter').value;
  const needTask    = mode === 'llm' || filter === 'llm';
  const needFormat  = mode === 'llm';
  const needColumns = mode === 'extract' || mode === 'llm';
  const needPrefix  = filter === 'url-prefix';
  document.getElementById('wc-task-wrap').style.display    = needTask    ? 'flex' : 'none';
  document.getElementById('wc-format-wrap').style.display  = needFormat  ? 'flex' : 'none';
  document.getElementById('wc-columns-wrap').style.display = needColumns ? 'flex' : 'none';
  document.getElementById('wc-prefix-wrap').style.display  = needPrefix  ? 'flex' : 'none';
}

async function runWebCrawl() {
  const url = document.getElementById('wc-url').value.trim();
  if (!url) return;
  setResultLoading('wc-result');
  const format = document.querySelector('input[name="wc-format"]:checked')?.value || 'log';
  try {
    const data = await streamJson('/vyrii/webcrawl', {
        url,
        mode:       document.getElementById('wc-mode').value,
        filter:     document.getElementById('wc-filter').value,
        url_prefix: document.getElementById('wc-prefix').value.trim(),
        path:       document.getElementById('wc-path').value.trim(),
        depth:      +document.getElementById('wc-depth').value,
        max_pages:  +document.getElementById('wc-pages').value,
        task:       document.getElementById('wc-task').value.trim(),
        format_out: format,
        ask:        document.getElementById('wc-ask').checked,
        columns:    document.getElementById('wc-columns').value.trim(),
        model:      getModel(),
      }, 'wc-result');
    setResultMd('wc-result', data.result ?? data.error ?? t('api_error'));
    _setToolCtx('wc-result', data.context || '');
  } catch (e) {
    setResult('wc-result', t('error_prefix') + e.message);
  }
}

// ── WEBANALYS ─────────────────────────────────────────
async function runWebAnalys() {
  const query = document.getElementById('wan-query').value.trim();
  if (!query) return;
  setResultLoading('wan-result');
  try {
    const data = await streamJson('/vyrii/webanalys', {
        query,
        n:     +document.getElementById('wan-n').value,
        model: getModel(),
      }, 'wan-result');
    setResultMd('wan-result', data.result ?? data.error ?? t('api_error'));
    _setToolCtx('wan-result', data.context || '');
  } catch (e) {
    setResult('wan-result', t('error_prefix') + e.message);
  }
}

// ── DEEPAGENT ─────────────────────────────────────────
function daWebToggle() {
  const on = document.getElementById('da-web').checked;
  document.getElementById('da-web-n-wrap').style.display = on ? 'flex' : 'none';
}

function daRagToggle() {
  const on  = document.getElementById('da-rag-chk').checked;
  const wrap = document.getElementById('da-rag-wrap');
  wrap.style.display = on ? 'flex' : 'none';
  if (on) daRagRefresh();
}

async function daRagRefresh() {
  const sel = document.getElementById('da-rag-project');
  try {
    const res  = await fetch('/vyrii/rag/projects');
    const data = await res.json();
    const projects = data.projects || [];
    const cur = sel.value;
    sel.innerHTML = `<option value="">${t('rag_select_project')}</option>`
      + projects.map(p => `<option value="${p}"${p === cur ? ' selected' : ''}>${p}</option>`).join('');
  } catch { /* ignore */ }
}

async function runDeepAgent() {
  const task = document.getElementById('da-task').value.trim();
  if (!task) return;

  const useTeam    = document.getElementById('da-team-chk').checked;
  const teamProfile = useTeam ? document.getElementById('da-team-profile').value : '';

  if (useTeam && teamProfile) {
    setResultLoading('da-result');
    const resultEl = document.getElementById('da-result');
    try {
      const res = await fetch('/vyrii/team/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile_name: teamProfile,
          query:        task,
          aspects:      [],
          combine:      document.getElementById('da-team-combine').value,
          ctx_mode:     'none',
          model:        getModel(),
          num_ctx:      4096,
          timeout:      300,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await _readTeamSSE(res, 'da-result');
    } catch (e) {
      setResult('da-result', t('error_prefix') + e.message);
    }
    return;
  }

  setResultLoading('da-result');
  const useWeb = document.getElementById('da-web').checked;
  const useRag = document.getElementById('da-rag-chk').checked;
  try {
    const data = await streamJson('/vyrii/deepagent', {
        task,
        ref_url:     document.getElementById('da-ref').value.trim(),
        sections:    +document.getElementById('da-sections').value,
        model:       getModel(),
        use_web:     useWeb,
        web_n:       useWeb ? +document.getElementById('da-web-n').value : 3,
        rag_project: useRag ? document.getElementById('da-rag-project').value : '',
      }, 'da-result');
    setResultMd('da-result', data.result ?? data.error ?? t('api_error'));
    _setToolCtx('da-result', data.context || '');
  } catch (e) {
    setResult('da-result', t('error_prefix') + e.message);
  }
}

// ── INTERVIEW ─────────────────────────────────────────
let ivQuestions = [];
let ivAnswers   = [];

async function runInterview() {
  const task = (document.getElementById('iv-task')?.value || '').trim();
  const n    = +(document.getElementById('iv-n')?.value || 5);
  if (!task) { showToast(t('iv_no_task') || 'Enter a task description'); return; }

  ivQuestions = []; ivAnswers = [];
  const qbox = document.getElementById('iv-questions');
  const acts = document.getElementById('iv-actions');
  if (qbox) qbox.innerHTML = `<span class="placeholder-text">${t('generating') || 'Generating…'}</span>`;
  if (acts) acts.style.display = 'none';

  try {
    const res  = await fetch('/vyrii/interview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task, n, model: getModel() }),
    });
    const data = await res.json();
    if (data.error) { if (qbox) qbox.innerHTML = `<span class="error">${data.error}</span>`; return; }
    ivQuestions = data.questions || [];
    renderInterviewQuestions();
  } catch (e) {
    if (qbox) qbox.innerHTML = `<span class="error">${e.message}</span>`;
  }
}

function renderInterviewQuestions() {
  const container = document.getElementById('iv-questions');
  if (!container) return;
  container.innerHTML = '';
  ivAnswers = new Array(ivQuestions.length).fill(null);

  ivQuestions.forEach((q, i) => {
    const div = document.createElement('div');
    div.style.cssText = 'margin:12px 0;padding:12px;border:1px solid var(--border-color,#e0e0e0);border-radius:8px';

    const label = document.createElement('p');
    label.style.cssText = 'margin:0 0 8px;font-weight:600';
    label.textContent = `${i + 1}. ${q.q}`;
    div.appendChild(label);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px';
    (q.options || []).forEach(opt => {
      const btn = document.createElement('button');
      btn.className = 'btn btn-ghost btn-sm iv-opt';
      btn.textContent = opt;
      btn.onclick = () => {
        div.querySelectorAll('.iv-opt').forEach(b => {
          b.classList.remove('btn-primary');
          b.classList.add('btn-ghost');
        });
        btn.classList.remove('btn-ghost');
        btn.classList.add('btn-primary');
        ivAnswers[i] = opt;
        checkAllAnswered();
      };
      btnRow.appendChild(btn);
    });
    div.appendChild(btnRow);

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'form-control';
    inp.placeholder = t('iv_other') || 'Other…';
    inp.style.marginTop = '4px';
    inp.oninput = () => {
      if (inp.value.trim()) {
        div.querySelectorAll('.iv-opt').forEach(b => {
          b.classList.remove('btn-primary');
          b.classList.add('btn-ghost');
        });
        ivAnswers[i] = inp.value.trim();
        checkAllAnswered();
      }
    };
    div.appendChild(inp);
    container.appendChild(div);
  });
}

function checkAllAnswered() {
  const acts = document.getElementById('iv-actions');
  if (!acts) return;
  if (ivAnswers.length > 0 && ivAnswers.every(a => a !== null && a !== ''))
    acts.style.display = '';
}

function _formatInterviewText() {
  const task = (document.getElementById('iv-task')?.value || '').trim();
  let text = `Task: ${task}\n\n`;
  ivQuestions.forEach((q, i) => {
    text += `Q${i + 1}: ${q.q}\nAnswer: ${ivAnswers[i] ?? ''}\n\n`;
  });
  return text.trim();
}

function addInterviewToChat() {
  addContextBlock('Interview', _formatInterviewText());
}

function copyInterview() {
  const text = _formatInterviewText();
  _copyText(text);
}

// ── SCAN ──────────────────────────────────────────────
// mode: '' (auto: filter with a query, else summary) | summary | focus | filter
function scModeHint() {
  const mode = document.getElementById('sc-mode').value;
  const q    = document.getElementById('sc-query').value.trim();
  const eff  = mode || (q ? 'filter' : 'summary');
  const hint = document.getElementById('sc-mode-hint');
  if (hint) hint.textContent = (mode ? '' : eff + ': ') + t('sc_mode_' + eff + '_hint');
}

async function runScan() {
  const path = document.getElementById('sc-path').value.trim();
  if (!path) return;
  const mode = document.getElementById('sc-mode').value;
  if ((mode === 'focus' || mode === 'filter') && !document.getElementById('sc-query').value.trim()) {
    showToast(t('sc_mode_needs_query'));
    document.getElementById('sc-query').focus();
    return;
  }
  setResultLoading('sc-result');
  const runId = _newRunId();
  _scanRun = { id: runId, ctrl: new AbortController() };
  _scanButtons(true);
  try {
    const data = await streamJson('/vyrii/scan', {
        path,
        query:   document.getElementById('sc-query').value.trim(),
        chunk:   +document.getElementById('sc-chunk').value,
        summary: +document.getElementById('sc-summary').value,
        target:  +document.getElementById('sc-target').value,
        rounds:  +document.getElementById('sc-rounds').value,
        ext:     document.getElementById('sc-ext').value.trim(),
        mode,
        model:   getModel(),
        run_id:  runId,
      }, 'sc-result', _scanRun.ctrl.signal);
    let out = data.result ?? data.error ?? t('api_error');
    if (data.stopped) out = `*${t('sc_stopped')}*` + (data.result ? '\n\n' + data.result : '');
    setResult('sc-result', out);
    _setToolCtx('sc-result', data.context || '');
  } catch (e) {
    // the server did not answer in time after Stop: the run is cut there anyway
    setResult('sc-result', e.name === 'AbortError' ? `*${t('sc_stopped')}*` : t('error_prefix') + e.message);
  } finally {
    if (_scanRun && _scanRun.id === runId) _scanRun = null;
    _scanButtons(false);
  }
}

// Stop: the server cuts the model call in progress at once (also while the model is
// still reading the prompt) and answers with the summaries made so far; if no answer
// comes within 5 s, the page stops waiting.
let _scanRun = null;

function _newRunId() {
  // crypto.randomUUID needs a secure context (https / localhost) — vyrii may be on http://<ip>
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function _scanButtons(running) {
  const run = document.getElementById('sc-run'), stop = document.getElementById('sc-stop');
  if (run)  run.style.display  = running ? 'none' : '';
  if (stop) { stop.style.display = running ? '' : 'none'; stop.disabled = false; }
}

async function stopScan() {
  const run = _scanRun;
  if (!run) return;
  const btn = document.getElementById('sc-stop');
  if (btn) btn.disabled = true;
  setTimeout(() => { if (_scanRun === run) run.ctrl.abort(); }, 5000);
  try {
    await fetch('/vyrii/run/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: run.id }),
    });
  } catch (e) {
    run.ctrl.abort();
  }
}

// ── WEBINDEX ──────────────────────────────────────────
async function runWebIndex() {
  const url = document.getElementById('wi-url').value.trim();
  if (!url) return;
  setResultLoading('wi-result');
  try {
    const data = await streamJson('/vyrii/webindex', {
        url,
        project: document.getElementById('wi-project').value.trim(),
        path:    document.getElementById('wi-path').value.trim(),
        depth:   +document.getElementById('wi-depth').value,
        pages:   +document.getElementById('wi-pages').value,
        model:   getModel(),
      }, 'wi-result');
    setResult('wi-result', data.result ?? data.error ?? t('api_error'));
  } catch (e) {
    setResult('wi-result', t('error_prefix') + e.message);
  }
}

// ── OBFUSCATE ─────────────────────────────────────────
async function runObfuscate() {
  const text       = document.getElementById('of-input').value.trim();
  const dictionary = document.getElementById('of-dict').value.trim();
  if (!text || !dictionary) { showToast('Text and dictionary required'); return; }
  setResultLoading('of-result');
  try {
    const res = await fetch('/vyrii/obfuscate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text, dictionary,
        force: document.getElementById('of-force').checked,
        model: getModel(),
      }),
    });
    const data = await res.json();
    setResult('of-result', data.result ?? data.error ?? t('api_error'));
  } catch (e) {
    setResult('of-result', t('error_prefix') + e.message);
  }
}

async function runDeobfuscate() {
  const text       = document.getElementById('dof-input').value.trim();
  const dictionary = document.getElementById('dof-dict').value.trim();
  if (!text || !dictionary) { showToast('Text and dictionary required'); return; }
  setResultLoading('dof-result');
  try {
    const res = await fetch('/vyrii/deobfuscate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text, dictionary,
        force: document.getElementById('dof-force').checked,
        model: getModel(),
      }),
    });
    const data = await res.json();
    setResult('dof-result', data.result ?? data.error ?? t('api_error'));
  } catch (e) {
    setResult('dof-result', t('error_prefix') + e.message);
  }
}

// ── FILES ─────────────────────────────────────────────
state.filesLoaded = false;
state.currentFilePath = '';

// openDir: a folder ("a/b/") to show opened again after the reload (an upload into it)
async function refreshFiles(openDir) {
  const tree = document.getElementById('files-tree');
  tree.innerHTML = `<div class="placeholder-text">${t('loading')}</div>`;
  try {
    const res  = await fetch('/vyrii/files/list');
    const data = await res.json();
    if (data.error) { tree.innerHTML = `<div class="placeholder-text">${data.error}</div>`; return; }
    tree.innerHTML = '';
    tree.appendChild(buildTree(data.tree || {}, ''));
    if (typeof openDir === 'string' && openDir) _openTreeDir(tree, openDir);
  } catch (e) {
    tree.innerHTML = `<div class="placeholder-text">${t('error_prefix')}${e.message}</div>`;
  }
}

function buildTree(node, basePath) {
  const ul = document.createElement('ul');
  ul.className = 'tree-list';
  for (const [name, children] of Object.entries(node || {})) {
    const li   = document.createElement('li');
    const isDir = name.endsWith('/');
    const item  = document.createElement('div');
    item.className = 'tree-item';
    const path  = basePath + name;

    if (isDir) {
      item.innerHTML = `<span class="item-icon">📁</span><span class="item-name">${name.slice(0,-1)}/</span>`;
      item.dataset.dir = path;
      const sub = buildTree(children, path);
      sub.style.display = 'none';
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        sub.style.display = sub.style.display === 'none' ? 'block' : 'none';
        item.querySelector('.item-icon').textContent = sub.style.display === 'none' ? '📁' : '📂';
        showFileInfo({ name: name.slice(0,-1), path, type: 'directory', git: !!(children && children['.git/']) });
      });
      li.appendChild(item);
      li.appendChild(sub);
    } else {
      item.innerHTML = `<span class="item-icon">${fileIcon(name)}</span><span class="item-name">${name}</span>`;
      item.addEventListener('click', () => {
        document.querySelectorAll('.tree-item').forEach(i => i.classList.remove('selected'));
        item.classList.add('selected');
        showFileInfo({ name, path, type: 'file' });
      });
      li.appendChild(item);
    }
    ul.appendChild(li);
  }
  return ul;
}

// opens every folder on the way to dir ("a/b/"), the current folder stays a/b/
function _openTreeDir(tree, dir) {
  const parts = dir.split('/').filter(Boolean);
  let path = '';
  for (const part of parts) {
    path += part + '/';
    const item = Array.from(tree.querySelectorAll('.tree-item')).find(i => i.dataset.dir === path);
    if (!item) return;
    const sub = item.nextElementSibling;
    if (sub) sub.style.display = 'block';
    item.querySelector('.item-icon').textContent = '📂';
  }
  state.currentFilePath = dir;
}

function fileIcon(name) {
  const ext = name.split('.').pop().toLowerCase();
  const icons = { py:'🐍', js:'📜', ts:'📜', html:'🌐', css:'🎨', md:'📝',
    txt:'📄', json:'📋', yaml:'📋', yml:'📋', sh:'⚙️', bat:'⚙️',
    png:'🖼️', jpg:'🖼️', jpeg:'🖼️', gif:'🖼️', svg:'🖼️',
    pdf:'📑', zip:'🗜️', gz:'🗜️', tar:'🗜️' };
  return icons[ext] || '📄';
}

function showFileInfo(info) {
  const preview = document.getElementById('files-preview');
  state.currentFilePath = info.path;
  const isFile = info.type === 'file';
  const escapedPath = info.path.replace(/'/g, "\\'");

  const isZip = isFile && /\.zip$/i.test(info.path);
  const gitBtns = isFile ? '' : `
       <button class="btn btn-ghost btn-sm" onclick="gitForm('clone')" data-i18n="git_clone_btn">Git clone</button>
       ${info.git ? `<button class="btn btn-ghost btn-sm" onclick="gitPull('${escapedPath}')" data-i18n="git_pull_btn">Git pull</button>
       <button class="btn btn-ghost btn-sm" onclick="gitForm('checkout')" data-i18n="git_checkout_btn">Checkout</button>` : ''}`;
  const actionBtns = isFile
    ? `<button class="btn btn-ghost btn-sm" onclick="viewFile('${escapedPath}')" data-i18n="view">View</button>
       ${/\.(md|markdown|txt)$/i.test(info.path) ? `<button class="btn btn-primary btn-sm" onclick="khorsOpen('${escapedPath}')">✎ Edit</button>
       <button class="btn btn-ghost btn-sm" onclick="khorsAttachToChat('${escapedPath}')" title="Link this document to the current chat: Chat → ✎ Documents opens it">📎 To chat</button>` : ''}
       ${isZip ? `<button class="btn btn-primary btn-sm" onclick="unzipFile('${escapedPath}')" data-i18n="unzip_btn">Unzip</button>` : ''}
       <button class="btn btn-ghost btn-sm" onclick="fileScan('${escapedPath}')" data-i18n="scan_btn">Scan</button>
       <button class="btn btn-ghost btn-sm" onclick="ontologyGoTo('${escapedPath}')" data-i18n="tab_ontology">Ontology</button>`
    : `${gitBtns}
       <button class="btn btn-primary btn-sm" onclick="runMenu('${escapedPath}')" data-i18n="run_btn">Run</button>
       <button class="btn btn-ghost btn-sm" onclick="fileIndex('${escapedPath}')" data-i18n="index_btn">Index</button>
       <button class="btn btn-ghost btn-sm" onclick="fileScan('${escapedPath}')" data-i18n="scan_btn">Scan</button>
       <button class="btn btn-ghost btn-sm" onclick="glossaryGoTo('${escapedPath}')">Glossary</button>
       <button class="btn btn-ghost btn-sm" onclick="ontologyGoTo('${escapedPath}')" data-i18n="tab_ontology">Ontology</button>`;

  preview.innerHTML = `
    <div class="file-info-box">
      <h3>${escHtml(info.name)}</h3>
      <div class="fi-row"><span class="fi-label">Type</span><span>${info.type}</span></div>
      <div class="fi-row"><span class="fi-label">Path</span>
        <span style="word-break:break-all;font-size:12px">${escHtml(info.path)}</span></div>
      ${info.git ? `<div class="fi-row"><span class="fi-label">Git</span>
        <span id="fi-git-head" style="word-break:break-all;font-size:12px">…</span></div>` : ''}
    </div>
    <div id="git-form" class="inline-dialog" style="display:none;flex-wrap:wrap"></div>
    <div class="form-actions">
      ${actionBtns}
      <button class="btn btn-danger btn-sm" onclick="deleteFile('${escapedPath}')" data-i18n="delete_btn">Delete</button>
    </div>
    <div id="file-op-result" style="display:none" class="result-box" style="flex:1"></div>
    <div id="file-content-wrap" style="display:none">
      <div style="display:flex;align-items:center;gap:8px;margin-top:8px">
        <label class="form-label" style="margin:0" id="file-content-label"></label>
        <div id="file-view-toggle" style="display:none;margin-left:auto;gap:4px;display:none">
          <button id="fv-raw"      class="btn btn-ghost btn-sm fv-btn active" onclick="_fileViewMode('raw')">Raw</button>
          <button id="fv-rendered" class="btn btn-ghost btn-sm fv-btn"        onclick="_fileViewMode('rendered')">Rendered</button>
        </div>
      </div>
      <div id="file-content-box" class="file-raw"></div>
      <div id="file-truncated-note" style="display:none;font-size:11px;color:var(--text-muted);margin-top:4px">
        ⚠ File truncated at 64 KB
      </div>
    </div>`;
  applyLang(state.lang);
  if (info.git) _gitShowHead(info.path);
}

// ── UNZIP / GIT ──────────────────────────────────────
// Only values go to the server (a zip path, a URL, a branch / tag / commit) —
// vyrii/fileops.py runs unzip and git itself, without hooks; .git is written by git alone.

async function _gitShowHead(path) {
  try {
    const data = await _fileOp('/vyrii/files/git', { op: 'head', path });
    const el = document.getElementById('fi-git-head');
    if (el && state.currentFilePath === path) el.textContent = data.head || '—';
  } catch (e) { /* the row keeps "…" */ }
}

async function _fileOp(url, body) {
  const res  = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify(body) });
  const data = await res.json();
  if (!data.ok) throw new Error(typeof data.error === 'string' ? data.error : JSON.stringify(data.error || t('api_error')));
  return data;
}

function _fileOpBox(running) {
  const box = document.getElementById('file-op-result');
  box.style.display = 'block';
  box.innerHTML = running ? `<span class="status-bar"><span class="status-dot"></span>${escHtml(running)}</span>` : '';
  return box;
}

function _fileOpDone(box, lines, openDir) {
  box.innerHTML = `<pre class="file-raw" style="white-space:pre-wrap">${escHtml(lines.filter(Boolean).join('\n'))}</pre>`;
  if (openDir !== undefined) refreshFiles(openDir);
}

async function unzipFile(path) {
  const box = _fileOpBox(t('unzip_running'));
  try {
    const d = await _fileOp('/vyrii/files/unzip', { path });
    _fileOpDone(box, [`${t('unzip_done')} ${d.files} → ~/.vyrii/${d.dest}`,
      d.skipped?.length ? `${t('unzip_skipped_git')} ${d.skipped.length}` : ''], d.dest);
  } catch (e) { box.textContent = t('error_prefix') + e.message; }
}

function gitForm(op) {
  const form = document.getElementById('git-form');
  if (!form) return;
  form.style.display = 'flex';
  form.innerHTML = op === 'clone'
    ? `<input type="text" id="git-url" class="form-control" style="flex:2;min-width:220px"
         placeholder="https://github.com/user/repo.git">
       <input type="text" id="git-name" class="form-control" style="flex:1;min-width:120px"
         placeholder="${escHtml(t('git_name_ph'))}">
       <button class="btn btn-primary btn-sm" onclick="gitClone()">${t('git_clone_btn')}</button>
       <button class="btn btn-ghost btn-sm" onclick="gitFormClose()">${t('cancel')}</button>`
    : `<input type="text" id="git-ref" class="form-control" style="flex:1;min-width:200px"
         placeholder="${escHtml(t('git_ref_ph'))}">
       <button class="btn btn-primary btn-sm" onclick="gitCheckout()">${t('git_checkout_btn')}</button>
       <button class="btn btn-ghost btn-sm" onclick="gitFormClose()">${t('cancel')}</button>`;
  const first = form.querySelector('input');
  first.focus();
  form.querySelectorAll('input').forEach(i => i.addEventListener('keydown', e => {
    if (e.key === 'Enter') (op === 'clone' ? gitClone : gitCheckout)();
    if (e.key === 'Escape') gitFormClose();
  }));
}

function gitFormClose() {
  const form = document.getElementById('git-form');
  if (form) { form.style.display = 'none'; form.innerHTML = ''; }
}

async function gitClone() {
  const path = state.currentFilePath;
  const url  = document.getElementById('git-url')?.value.trim();
  const name = document.getElementById('git-name')?.value.trim();
  if (!url) return;
  gitFormClose();
  const box = _fileOpBox(t('git_running') + ' git clone ' + url);
  try {
    const d = await _fileOp('/vyrii/files/git', { op: 'clone', path, url, name });
    _fileOpDone(box, [`→ ~/.vyrii/${d.path}`, d.head, '', d.output], d.path);
  } catch (e) { box.textContent = t('error_prefix') + e.message; }
}

async function gitPull(path) {
  const box = _fileOpBox(t('git_running') + ' git pull');
  try {
    const d = await _fileOp('/vyrii/files/git', { op: 'pull', path });
    _fileOpDone(box, [d.head, '', d.output], path);
    _gitShowHead(path);
  } catch (e) { box.textContent = t('error_prefix') + e.message; }
}

async function gitCheckout() {
  const path = state.currentFilePath;
  const ref  = document.getElementById('git-ref')?.value.trim();
  if (!ref) return;
  gitFormClose();
  const box = _fileOpBox(t('git_running') + ' git checkout ' + ref);
  try {
    const d = await _fileOp('/vyrii/files/git', { op: 'checkout', path, ref });
    _fileOpDone(box, [d.head, '', d.output], path);
    _gitShowHead(path);
  } catch (e) { box.textContent = t('error_prefix') + e.message; }
}

async function viewFile(path) {
  const wrap   = document.getElementById('file-content-wrap');
  const box    = document.getElementById('file-content-box');
  const lbl    = document.getElementById('file-content-label');
  const note   = document.getElementById('file-truncated-note');
  const toggle = document.getElementById('file-view-toggle');
  wrap.style.display  = 'block';
  box.className       = 'file-raw';
  box.textContent     = 'Loading…';
  lbl.textContent     = path.split('/').pop() || path;
  toggle.style.display = 'none';
  try {
    const res  = await fetch('/vyrii/files/read?path=' + encodeURIComponent(path));
    const data = await res.json();
    if (data.error) { box.textContent = data.error; return; }
    const content = data.content || '';
    state.fileViewRaw  = content;
    note.style.display = data.truncated ? 'block' : 'none';
    const ext = path.split('.').pop().toLowerCase();
    const canRender = ['md', 'markdown', 'html', 'htm'].includes(ext);
    if (canRender) {
      toggle.style.display = 'flex';
      _fileViewMode('rendered');
    } else {
      toggle.style.display = 'none';
      _fileViewMode('raw');
    }
  } catch (e) {
    box.textContent = t('error_prefix') + e.message;
  }
}

const _HLJS_LANG = {
  py:'python', js:'javascript', ts:'typescript', jsx:'javascript', tsx:'typescript',
  java:'java', rs:'rust', go:'go', rb:'ruby', php:'php', cs:'csharp', kt:'kotlin',
  swift:'swift', cpp:'cpp', c:'c', h:'c', r:'r',
  sh:'bash', bash:'bash', zsh:'bash',
  css:'css', scss:'css', html:'html', htm:'html', xml:'xml',
  json:'json', yaml:'yaml', yml:'yaml', toml:'ini', sql:'sql', md:'markdown',
  mjs:'javascript', cjs:'javascript', kts:'kotlin', hpp:'cpp', cc:'cpp', cxx:'cpp', hh:'cpp', m:'objectivec',
  pl:'perl', lua:'lua', ini:'ini', cfg:'ini', conf:'ini', properties:'ini', diff:'diff', patch:'diff',
  mk:'makefile', vue:'xml', svelte:'xml', svg:'xml', less:'less', graphql:'graphql', gql:'graphql',
  vb:'vbnet', ps1:'powershell', psm1:'powershell', bat:'dos', cmd:'dos', dockerfile:'dockerfile',
  shell:'bash', console:'plaintext',
};

function _fileViewMode(mode) {
  const box = document.getElementById('file-content-box');
  if (!box) return;
  const raw  = state.fileViewRaw || '';
  const path = state.currentFilePath || '';
  const ext  = path.split('.').pop().toLowerCase();

  document.querySelectorAll('.fv-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('fv-' + mode)?.classList.add('active');

  if (mode === 'raw') {
    box.className  = 'file-raw';
    box.style.cssText = '';
    // syntax highlighting + line numbers via hljs
    if (typeof hljs !== 'undefined' && raw) {
      const lang = _HLJS_LANG[ext] || '';
      let highlighted;
      try {
        highlighted = (lang && hljs.getLanguage(lang))
          ? hljs.highlight(raw, { language: lang, ignoreIllegals: true }).value
          : hljs.highlightAuto(raw).value;
      } catch { highlighted = escHtml(raw); }
      const lines = highlighted.split('\n');
      const rows  = lines.map((line, i) =>
        `<span class="code-line"><span class="code-ln">${i + 1}</span><span>${line || ' '}</span></span>`
      ).join('\n');
      box.innerHTML = `<code class="hljs" style="display:table;width:100%">${rows}</code>`;
    } else {
      box.textContent = raw || '(empty)';
    }
  } else {
    if (ext === 'md' || ext === 'markdown') {
      box.className = 'result-box';
      box.style.maxHeight = '55vh';
      box.style.overflow  = 'auto';
      box.innerHTML = md(raw);
      renderMermaid(box);
    } else if (ext === 'html' || ext === 'htm') {
      box.className = '';
      box.style.cssText = 'width:100%;margin-top:6px';
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-forms');
      iframe.style.cssText = 'width:100%;height:55vh;border:1px solid var(--border);border-radius:8px;background:#fff;display:block';
      iframe.srcdoc = raw;
      box.innerHTML = '';
      box.appendChild(iframe);
    }
  }
}

async function fileIndex(path) {
  const result = document.getElementById('file-op-result');
  result.style.display = 'block';
  result.innerHTML = `<span class="status-bar"><span class="status-dot"></span>Indexing…</span>`;
  try {
    const res  = await fetch('/vyrii/files/index', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const data = await res.json();
    if (data.ok) {
      result.textContent = `Index OK — project "${data.project}"`;
    } else {
      result.textContent = data.error || t('api_error');
    }
  } catch (e) {
    result.textContent = t('error_prefix') + e.message;
  }
}

// Files tab -> Scan: fill the path and open the tab (as glossaryGoTo / ontologyGoTo);
// the run starts from the tab, where the query, chunk sizes and extensions are chosen
function fileScan(path) {
  document.getElementById('sc-path').value = path;
  switchTab('scan');
  scModeHint();
  document.getElementById('sc-query').focus();
}

// ── GLOSSARY ─────────────────────────────────────────
// /flow glossary ported into vyrii/flows/glossary.py — see concepts/GLOSSARY.md.

function glossaryGoTo(path) {
  document.getElementById('gl-index-path').value = path;
  switchTab('glossary');
  glossaryRefreshProjects();
}

let _glossaryRunId = null;

async function glossaryRunIndex() {
  const log = document.getElementById('gl-index-log');
  log.textContent = '';
  _glossaryRunId = null;
  const path = document.getElementById('gl-index-path').value.trim();
  if (!path) { log.textContent = 'Provide a folder path.'; return; }
  const body = {
    path,
    project:   document.getElementById('gl-index-project').value.trim() || 'default',
    model:     getModel(),
    chunk:     +document.getElementById('gl-chunk').value || 1000,
    overlap:   +document.getElementById('gl-overlap').value || 50,
    redefine:  document.getElementById('gl-redefine').checked,
    refact:    document.getElementById('gl-refact').checked,
    crosslink: document.getElementById('gl-crosslink').checked,
    unique:    document.getElementById('gl-unique').checked,
    tabular:   document.getElementById('gl-tabular').checked,
  };
  try {
    const res = await fetch('/vyrii/glossary/index', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader  = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;
        try {
          const obj = JSON.parse(raw);
          if (obj.type === 'started') {
            _glossaryRunId = obj.run_id;
          } else if (obj.line) {
            log.textContent += obj.line + '\n';
            log.scrollTop = log.scrollHeight;
          }
        } catch { /* ignore malformed SSE */ }
      }
    }
    _glossaryRunId = null;
    glossaryRefreshProjects();
  } catch (e) {
    log.textContent += '\n' + t('error_prefix') + e.message;
  }
}

async function glossaryStopIndex() {
  if (!_glossaryRunId) { showToast('No indexing job running'); return; }
  try {
    await fetch('/vyrii/glossary/index/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: _glossaryRunId }),
    });
    const log = document.getElementById('gl-index-log');
    log.textContent += '\n[stopping…]\n';
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function glossaryRefreshProjects() {
  const sel = document.getElementById('gl-project-select');
  try {
    const data = await (await fetch('/vyrii/glossary/projects')).json();
    const projects = data.projects || [];
    sel.innerHTML = '<option value="">Select…</option>' + projects.map(p =>
      `<option value="${escHtml(p.folder)}|${escHtml(p.project)}">
        ${escHtml(p.folder)} / ${escHtml(p.project)} (${p.term_count} terms)
      </option>`
    ).join('');
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

function glossaryPickProject(value) {
  if (!value) { state.glossaryFolder = ''; state.glossaryProject = ''; return; }
  const [folder, project] = value.split('|');
  state.glossaryFolder  = folder;
  state.glossaryProject = project;
  document.getElementById('gl-search').value = '';
  document.getElementById('gl-term-view').innerHTML = '';
  glossaryLoadTerms('');
}

let _glossaryTimer = null;
function glossarySearchTerms(q) {
  clearTimeout(_glossaryTimer);
  _glossaryTimer = setTimeout(() => glossaryLoadTerms(q), 280);
}

async function glossaryLoadTerms(q = '') {
  const list = document.getElementById('gl-term-list');
  if (!state.glossaryFolder) { list.innerHTML = ''; return; }
  try {
    const url = '/vyrii/glossary/terms?folder=' + encodeURIComponent(state.glossaryFolder)
      + '&project=' + encodeURIComponent(state.glossaryProject)
      + '&q=' + encodeURIComponent(q.trim());
    const data = await (await fetch(url)).json();
    const terms = data.terms || [];
    if (!terms.length) {
      list.innerHTML = `<div class="placeholder-text">No terms found</div>`;
      return;
    }
    list.innerHTML = terms.map(term =>
      `<button class="btn btn-ghost btn-sm" onclick="glossaryShowTerm('${term.replace(/'/g, "\\'")}')">${escHtml(term)}</button>`
    ).join('');
  } catch (e) {
    list.innerHTML = `<div class="placeholder-text">${t('error_prefix')}${e.message}</div>`;
  }
}

async function glossaryShowTerm(term) {
  const view = document.getElementById('gl-term-view');
  view.innerHTML = `<div class="placeholder-text">${t('loading')}</div>`;
  try {
    const url = '/vyrii/glossary/term?folder=' + encodeURIComponent(state.glossaryFolder)
      + '&project=' + encodeURIComponent(state.glossaryProject)
      + '&term=' + encodeURIComponent(term);
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok) { view.innerHTML = `<div class="placeholder-text">${escHtml(data.error || t('api_error'))}</div>`; return; }
    const defs  = (data.definitions || []).map(d => `<li>${escHtml(d)}</li>`).join('') || '<li><em>none</em></li>';
    const facts = (data.facts || []).map(f => `<li>${escHtml(f)}</li>`).join('') || '<li><em>none</em></li>';
    // Full wiki-style navigation: each LINK: entry is a real clickable button
    // that re-runs glossaryShowTerm() for that other term.
    const links = (data.links || []).map(l =>
      `<button class="btn btn-ghost btn-sm" onclick="glossaryShowTerm('${l.replace(/'/g, "\\'")}')">${escHtml(l)}</button>`
    ).join(' ') || '<em>none</em>';
    view.innerHTML = `
      <h3>${escHtml(data.term)}</h3>
      <div class="form-label">DEFINITION</div>
      <ul>${defs}</ul>
      <div class="form-label">FACTS</div>
      <ul>${facts}</ul>
      <div class="form-label">LINK</div>
      <div style="display:flex;flex-wrap:wrap;gap:4px">${links}</div>`;
  } catch (e) {
    view.innerHTML = `<div class="placeholder-text">${t('error_prefix')}${e.message}</div>`;
  }
}

// ── ONTOLOGY ─────────────────────────────────────────
// /flow ontology from 1bcoder, ported unchanged into vyrii/flows/ontology.py —
// see concepts/ONTOLOGY.md. The journal never loses rows: a decision only sets
// a row's status, so resolved contradictions stay visible ("Show resolved too").

let _ontologyRunId = null;
let _ontologyTriples = [];

// Files tab -> Ontology: fill the path and open the tab (as glossaryGoTo);
// the run starts from the tab, where model / chunk / Jev are chosen
function ontologyGoTo(path) {
  document.getElementById('on-index-path').value = path;
  switchTab('ontology');   // refreshes the project list
  document.getElementById('on-index-path').scrollIntoView({ block: 'center' });
}

function _ontoProject() {
  return document.getElementById('on-project-select').value
      || document.getElementById('on-index-project').value.trim() || 'default';
}

async function ontologyRunIndex() {
  const log = document.getElementById('on-index-log');
  log.textContent = '';
  _ontologyRunId = null;
  const path = document.getElementById('on-index-path').value.trim();
  if (!path) { log.textContent = t('on_folder'); return; }
  const project = document.getElementById('on-index-project').value.trim() || 'default';
  const body = {
    path, project, model: getModel(),
    chunk:  +document.getElementById('on-chunk').value || 1200,
    jev:    document.getElementById('on-jev').checked,
    strict: document.getElementById('on-strict').checked,
  };
  try {
    const res = await fetch('/vyrii/ontology/index', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const reader  = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') continue;
        try {
          const obj = JSON.parse(raw);
          if (obj.type === 'started') {
            _ontologyRunId = obj.run_id;
          } else if (obj.line) {
            log.textContent += obj.line + '\n';
            log.scrollTop = log.scrollHeight;
          }
        } catch { /* ignore malformed SSE */ }
      }
    }
    _ontologyRunId = null;
    await ontologyRefreshProjects(project);
  } catch (e) {
    log.textContent += '\n' + t('error_prefix') + e.message;
  }
}

async function ontologyStopIndex() {
  if (!_ontologyRunId) return;
  await fetch('/vyrii/ontology/index/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ run_id: _ontologyRunId }),
  }).catch(() => {});
  document.getElementById('on-index-log').textContent += '\n[stopping after the current chunk…]\n';
}

async function ontologyRefreshProjects(select = null) {
  const sel = document.getElementById('on-project-select');
  const keep = select || sel.value;
  try {
    const data = await (await fetch('/vyrii/ontology/projects')).json();
    const projects = data.projects || [];
    sel.innerHTML = `<option value="">${escHtml(t('on_pick_project'))}</option>` + projects.map(p =>
      `<option value="${escHtml(p.project)}">${escHtml(p.project)} — ${p.triples} · ${p.open} open</option>`
    ).join('');
    if (keep && projects.some(p => p.project === keep)) {
      sel.value = keep;
      ontologyPickProject(keep);
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

function ontologyPickProject(project) {
  if (!project) {
    ['on-journal', 'on-triples'].forEach(id => document.getElementById(id).innerHTML = '');
    return;
  }
  document.getElementById('on-index-project').value = project;
  ontologyLoadJournal();
  ontologyLoadTriples();
}

async function ontologyLoadJournal() {
  const box = document.getElementById('on-journal');
  const project = document.getElementById('on-project-select').value;
  if (!project) { box.innerHTML = ''; return; }
  const showAll = document.getElementById('on-journal-all').checked;
  try {
    const data = await (await fetch('/vyrii/ontology/journal?project=' + encodeURIComponent(project))).json();
    const rows = data.rows || [];
    const open = rows.filter(r => r.status === 'open');
    document.getElementById('on-open-count').textContent = open.length ? `(${open.length})` : '';
    const shown = (showAll ? rows : open).slice().reverse();
    if (!shown.length) {
      box.innerHTML = `<div class="placeholder-text">${escHtml(t('on_nothing_open'))}</div>`;
      return;
    }
    box.innerHTML = shown.map(_ontologyRowHtml).join('');
  } catch (e) {
    box.innerHTML = `<div class="placeholder-text">${t('error_prefix')}${escHtml(e.message)}</div>`;
  }
}

function _ontologyRowHtml(r) {
  const lines = [];
  r.new_text.forEach(x => lines.push(`<div><b>${escHtml(t('on_not_recorded'))}</b> ${escHtml(x)}</div>`));
  if ((r.found_in || []).length)
    lines.push(`<div class="on-dim">${escHtml(t('on_found_in'))}: ${escHtml(r.found_in.join('; '))}</div>`);
  lines.push(`<div class="on-dim">${escHtml(t('on_because'))}: ${escHtml(r.reason)}</div>`);
  r.with_text.forEach(x => lines.push(`<div>${escHtml(t('on_contradicts'))}: <code>${escHtml(x)}</code></div>`));
  if (r.note) lines.push(`<div class="on-dim">${escHtml(t('on_note'))}: ${escHtml(r.note)}</div>`);
  let actions = '';
  if (r.status === 'open') {
    const btn = (choice, key) =>
      `<button class="btn btn-ghost btn-sm" onclick="ontologyResolve(${r.id}, '${choice}')">${escHtml(t(key))}</button>`;
    actions = `
      <input id="on-text-${r.id}" type="text" class="form-control form-control-sm" style="width:100%;margin-top:4px"
             placeholder="${esc(t('on_cond_ph'))}">
      <div class="form-actions" style="flex-wrap:wrap">
        ${btn('condition', 'on_r_condition')}${btn('known', 'on_r_known')}
        ${btn('reject', 'on_r_reject')}${btn('override', 'on_r_override')}
        ${r.level === 'yellow' ? btn('disjoint', 'on_r_disjoint') + btn('accept', 'on_r_accept') : ''}
      </div>
      <div id="on-msg-${r.id}" class="on-dim"></div>`;
  }
  return `
    <div class="on-row on-${r.level} on-st-${r.status}">
      <div class="on-row-head">#${r.id} <span class="on-badge on-${r.level}">${r.level.toUpperCase()}</span>
        <span class="on-status">${escHtml(r.status)}</span></div>
      ${lines.join('')}${actions}
    </div>`;
}

async function ontologyResolve(id, choice) {
  const project = document.getElementById('on-project-select').value;
  const text = (document.getElementById(`on-text-${id}`)?.value || '').trim();
  const msg = document.getElementById(`on-msg-${id}`);
  try {
    const res = await fetch('/vyrii/ontology/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project, id, choice, text }),
    });
    const data = await res.json();
    if (data.error) { if (msg) msg.textContent = data.error; return; }
    if (!data.status) { if (msg) msg.textContent = data.message; return; }   // still open
    showToast(data.message);
    ontologyLoadJournal();
    ontologyLoadTriples();
  } catch (e) {
    if (msg) msg.textContent = t('error_prefix') + e.message;
  }
}

async function ontologyCmd(cmd) {
  const project = _ontoProject();
  const arg = cmd === 'show'   ? document.getElementById('on-entity').value.trim()
            : cmd === 'sparql' ? document.getElementById('on-sparql').value.trim()
            : ['add', 'remove', 'ask'].includes(cmd) ? document.getElementById('on-triple').value.trim()
            : '';
  if (['show', 'sparql', 'add', 'remove', 'ask'].includes(cmd) && !arg) return;
  const out = document.getElementById('on-out');
  out.style.display = '';
  out.textContent = t('loading');
  try {
    const res = await fetch('/vyrii/ontology/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd, project, arg, strict: document.getElementById('on-strict').checked }),
    });
    const data = await res.json();
    out.textContent = data.error ? t('error_prefix') + data.error : (data.result || '—');
    document.getElementById('on-out-actions').style.display = data.error ? 'none' : '';
    if (['add', 'remove'].includes(cmd)) {
      await ontologyRefreshProjects(project);
    }
  } catch (e) {
    out.textContent = t('error_prefix') + e.message;
  }
}

async function ontologyLoadTriples() {
  const project = document.getElementById('on-project-select').value;
  if (!project) return;
  try {
    const data = await (await fetch('/vyrii/ontology/triples?project=' + encodeURIComponent(project))).json();
    _ontologyTriples = data.triples || [];
  } catch { _ontologyTriples = []; }
  ontologyFilterTriples(document.getElementById('on-filter').value);
}

function ontologyFilterTriples(q) {
  q = (q || '').trim().toLowerCase();
  const rows = q ? _ontologyTriples.filter(r => r.line.toLowerCase().includes(q)) : _ontologyTriples;
  document.getElementById('on-triple-count').textContent =
    `(${rows.length}${q ? ' / ' + _ontologyTriples.length : ''})`;
  const box = document.getElementById('on-triples');
  box.innerHTML = rows.slice(0, 500).map(r => {
    const ent = s => `<a href="#" data-ent="${esc(s)}" onclick="ontologyShowEntity(this.dataset.ent);return false">${escHtml(s)}</a>`;
    return `<div class="on-triple">${ent(r.s)} <span class="on-pred">${escHtml(r.p)}</span> ${ent(r.o)}`
         + (r.src ? ` <span class="on-dim">[${escHtml(r.src)}]</span>` : '') + `</div>`;
  }).join('') + (rows.length > 500 ? `<div class="on-dim">… ${rows.length - 500} more</div>` : '');
}

function ontologyShowEntity(name) {
  document.getElementById('on-entity').value = name;
  ontologyCmd('show');
  document.getElementById('on-out').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteFile(path) {
  if (!confirm(`Delete: ${path}?`)) return;
  try {
    const res  = await fetch('/vyrii/files', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const data = await res.json();
    if (data.ok) { showToast('Deleted'); refreshFiles(); }
    else showToast(data.error || t('api_error'));
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

function showMkdir() {
  // the new folder goes into the folder the person stands on, as an upload does
  document.getElementById('mkdir-parent').textContent = '~/.vyrii/' + _filesDir();
  document.getElementById('mkdir-dialog').style.display = 'flex';
  document.getElementById('mkdir-name').focus();
}
function closeMkdir() {
  document.getElementById('mkdir-dialog').style.display = 'none';
  document.getElementById('mkdir-name').value = '';
}

async function doMkdir() {
  const name = document.getElementById('mkdir-name').value.trim();
  if (!name) return;
  const path = _filesDir() + name.replace(/^[\/\\]+/, '');
  try {
    const res  = await fetch('/vyrii/files/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const data = await res.json();
    if (data.ok) {
      showToast('Created ~/.vyrii/' + path);
      closeMkdir();
      refreshFiles(path.replace(/[\/\\]*$/, '/'));
    }
    else showToast(data.error || t('api_error'));
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

// ── RAG ───────────────────────────────────────────────
let _ragContext = '';

async function ragRefreshProjects() {
  const sel = document.getElementById('rag-project');
  try {
    const res  = await fetch('/vyrii/rag/projects');
    const data = await res.json();
    const projects = data.projects || [];
    const current  = sel.value;
    sel.innerHTML = `<option value="">${t('rag_select_project')}</option>`
      + projects.map(p => `<option value="${p}"${p === current ? ' selected' : ''}>${p}</option>`).join('');
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function runRagSearch() {
  const project = document.getElementById('rag-project').value.trim();
  const query   = document.getElementById('rag-query').value.trim();
  const topk    = +document.getElementById('rag-topk').value;
  if (!project || !query) { showToast('Select a project and enter a query'); return; }

  setResultLoading('rag-results');
  document.getElementById('rag-ask-btn').style.display  = 'none';
  document.getElementById('rag-llm-col').style.display  = 'none';
  document.getElementById('rag-sources').style.display  = 'none';
  _ragContext = '';

  try {
    const res  = await fetch('/vyrii/rag/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project, query, top_k: topk }),
    });
    const data = await res.json();
    if (data.error) { setResult('rag-results', data.error); return; }

    _ragContext = data.context || '';
    const results = data.results || [];
    if (!results.length) { setResult('rag-results', 'No results found.'); return; }

    // render results
    const html = results.map(r => `
      <div style="margin-bottom:14px">
        <div style="font-weight:600;margin-bottom:4px">
          ${r.rank}. ${escHtml(r.file)}
          <span style="color:var(--text-muted);font-weight:400;font-size:12px"> score: ${r.score}  chunk: ${r.chunk}</span>
        </div>
        <pre style="white-space:pre-wrap;font-size:12px;max-height:200px;overflow-y:auto">${escHtml(r.text)}</pre>
      </div>`).join('');
    document.getElementById('rag-results').innerHTML = html;

    // sources strip
    document.getElementById('rag-sources').style.display = 'block';
    document.getElementById('rag-sources-list').textContent = (data.sources || []).join('  ·  ');

    // show Ask LLM button
    document.getElementById('rag-ask-btn').style.display = 'inline-flex';
  } catch (e) {
    setResult('rag-results', t('error_prefix') + e.message);
  }
}

async function runRagAsk() {
  const query = document.getElementById('rag-query').value.trim();
  if (!_ragContext || !query) return;
  document.getElementById('rag-llm-col').style.display = 'flex';
  setResultLoading('rag-llm-out');
  try {
    const data = await streamJson('/vyrii/rag/ask', { query, context: _ragContext, model: getModel() }, 'rag-llm-out');
    setResultMd('rag-llm-out', data.result ?? data.error ?? t('api_error'));
  } catch (e) {
    setResult('rag-llm-out', t('error_prefix') + e.message);
  }
}

// ── SETTINGS ──────────────────────────────────────────
async function loadSettings() {
  try {
    const res  = await fetch('/vyrii/settings');
    const cfg  = await res.json();
    const set  = (id, val) => { if (val !== undefined && val !== null) document.getElementById(id).value = val; };
    set('cfg-url',            cfg.saved_url || 'http://localhost:11434');
    set('cfg-backend',        cfg.saved_backend || 'ollama');
    set('cfg-timeout',        cfg.timeout || 180);
    set('cfg-worker-timeout', cfg.worker_timeout || 300);
    set('cfg-model',          cfg.saved_model || '');
    set('cfg-lang',           cfg.lang || 'en');
    set('cfg-auth-user',      cfg.auth_user || 'admin');
    await loadProfileOptions();
    set('cfg-active-profile', cfg.active_profile || '');
    const rmode = cfg.reserve_mode || 'response';
    const rEl = document.getElementById(rmode === 'timer' ? 'cfg-reserve-timer' : 'cfg-reserve-response');
    if (rEl) rEl.checked = true;
    set('cfg-reserve-timeout', cfg.reserve_timeout || 600);
    set('cfg-port', cfg.port || '');
    set('cfg-ollama-kv-cache',   cfg.ollama_kv_cache    || '');
    set('cfg-ollama-keep-alive', cfg.ollama_keep_alive  || '');
    set('cfg-ollama-max-loaded', cfg.ollama_max_loaded_models || '');
    set('cfg-ollama-host',       cfg.ollama_host        || '');
    const faEl = document.getElementById('cfg-ollama-flash-attn');
    if (faEl) faEl.checked = !!cfg.ollama_flash_attention;
    const vkEl = document.getElementById('cfg-ollama-vulkan');
    if (vkEl) vkEl.checked = !!cfg.ollama_vulkan;
    const igEl = document.getElementById('cfg-ollama-igpu');
    if (igEl) igEl.checked = !!cfg.ollama_igpu_enable;
    const acEl = document.getElementById('cfg-autocut-enabled');
    if (acEl) acEl.checked = !!cfg.autocut_enabled;
    set('cfg-autocut-first', cfg.autocut_first ?? 0);
    set('cfg-autocut-last',  cfg.autocut_last  ?? 2000);
    set('cfg-autocut-limit', cfg.autocut_limit ?? 500);
    set('cfg-autocut-algo',  cfg.autocut_algo  || 'bm25');
  } catch { /* offline — keep defaults */ }
}

async function saveAuth() {
  const username = document.getElementById('cfg-auth-user').value.trim();
  const password = document.getElementById('cfg-auth-pass').value;
  if (!username) { showToast('Username required'); return; }
  if (!password) { showToast('Password required'); return; }
  try {
    const res = await fetch('/vyrii/auth/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (data.ok) {
      document.getElementById('cfg-auth-pass').value = '';
      const s = document.getElementById('auth-status');
      s.style.display = 'inline';
      setTimeout(() => { s.style.display = 'none'; }, 1500);
      // reload so browser prompts for new credentials
      setTimeout(() => location.reload(), 1800);
    } else {
      showToast(data.error || t('api_error'));
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

// ── external tools bar (config.json "external_tools") ──

function _toolsBarHtml(tools) {
  // the machine vyrii was opened on (a headless mini-PC seen from a laptop), not this one
  return tools.map(t => `<a href="${location.protocol}//${location.hostname}:${t.port}/" target="_blank" class="tool-link">`
    + `${t.name} :${t.port}</a>`).join('');
}

function _toolsEditorHtml(tools) {
  return tools.map((t, i) => `
    <div class="form-row tool-row" data-idx="${i}">
      <input class="form-control" placeholder="Name" value="${(t.name || '').replace(/"/g, '&quot;')}">
      <input class="form-control form-control-sm" type="number" min="1" max="65535"
             style="width:100px" value="${t.port}">
      <button class="btn btn-ghost btn-sm" onclick="removeToolRow(this)" title="Remove">×</button>
    </div>`).join('');
}

async function loadTools() {
  try {
    const res = await fetch('/vyrii/tools');
    const data = await res.json();
    state._tools = data.tools || [];
    const bar = document.getElementById('tools-bar');
    if (bar) bar.innerHTML = _toolsBarHtml(state._tools);
    const editor = document.getElementById('tools-editor');
    if (editor) editor.innerHTML = _toolsEditorHtml(state._tools);
  } catch { /* offline — leave bar empty */ }
}

function addToolRow() {
  const editor = document.getElementById('tools-editor');
  if (!editor) return;
  const row = document.createElement('div');
  row.className = 'form-row tool-row';
  row.innerHTML = `
    <input class="form-control" placeholder="Name" value="">
    <input class="form-control form-control-sm" type="number" min="1" max="65535" style="width:100px" value="8080">
    <button class="btn btn-ghost btn-sm" onclick="removeToolRow(this)" title="Remove">×</button>`;
  editor.appendChild(row);
}

function removeToolRow(btn) {
  btn.closest('.tool-row')?.remove();
}

function _readToolRows() {
  return [...document.querySelectorAll('#tools-editor .tool-row')].map(row => {
    const inputs = row.querySelectorAll('input');
    return { name: inputs[0].value.trim(), port: +inputs[1].value };
  }).filter(t => t.name && t.port);
}

async function saveTools() {
  const tools = _readToolRows();
  try {
    const res = await fetch('/vyrii/tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools }),
    });
    const data = await res.json();
    state._tools = data.tools || [];
    document.getElementById('tools-bar').innerHTML = _toolsBarHtml(state._tools);
    document.getElementById('tools-editor').innerHTML = _toolsEditorHtml(state._tools);
    const s = document.getElementById('tools-status');
    s.style.display = 'inline';
    setTimeout(() => { s.style.display = 'none'; }, 1500);
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function resetTools() {
  try {
    const res = await fetch('/vyrii/tools/reset', { method: 'POST' });
    const data = await res.json();
    state._tools = data.tools || [];
    document.getElementById('tools-bar').innerHTML = _toolsBarHtml(state._tools);
    document.getElementById('tools-editor').innerHTML = _toolsEditorHtml(state._tools);
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function saveSettings() {
  const payload = {
    saved_url:      document.getElementById('cfg-url').value.trim()           || null,
    saved_backend:  document.getElementById('cfg-backend').value              || null,
    timeout:        +document.getElementById('cfg-timeout').value             || null,
    worker_timeout: +document.getElementById('cfg-worker-timeout').value      || null,
    saved_model:    document.getElementById('cfg-model').value.trim()         || null,
    lang:           document.getElementById('cfg-lang').value                 || null,
    active_profile: document.getElementById('cfg-active-profile').value       || '',
    reserve_mode:   document.querySelector('input[name="reserve-mode"]:checked')?.value || 'response',
    reserve_timeout: +document.getElementById('cfg-reserve-timeout').value   || 600,
    ollama_kv_cache:          document.getElementById('cfg-ollama-kv-cache')?.value || null,
    ollama_flash_attention:   document.getElementById('cfg-ollama-flash-attn')?.checked ? 1 : 0,
    ollama_keep_alive:        document.getElementById('cfg-ollama-keep-alive')?.value.trim() || null,
    ollama_max_loaded_models: document.getElementById('cfg-ollama-max-loaded')?.value.trim() || null,
    ollama_host:              document.getElementById('cfg-ollama-host')?.value.trim() || null,
    ollama_vulkan:            document.getElementById('cfg-ollama-vulkan')?.checked ? 1 : 0,
    ollama_igpu_enable:       document.getElementById('cfg-ollama-igpu')?.checked ? 1 : 0,
    autocut_enabled:          document.getElementById('cfg-autocut-enabled')?.checked ? 1 : 0,
    autocut_first:            +document.getElementById('cfg-autocut-first')?.value || 0,
    autocut_last:             +document.getElementById('cfg-autocut-last')?.value || 0,
    autocut_limit:            +document.getElementById('cfg-autocut-limit')?.value || 0,
    autocut_algo:             document.getElementById('cfg-autocut-algo')?.value || 'bm25',
  };
  try {
    const res  = await fetch('/vyrii/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.ok) {
      const status = document.getElementById('settings-status');
      status.style.display = 'inline';
      setTimeout(() => { status.style.display = 'none'; }, 2500);
      // apply lang change immediately if changed
      if (payload.lang) setLang(payload.lang);
      loadModels();
    } else {
      showToast(data.error || t('api_error'));
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

// ── SYSTEM CONTROL ────────────────────────────────────
function _sysStatus(msg, isError) {
  const el = document.getElementById('sys-status');
  el.style.display = 'block';
  el.style.color = isError ? '#ef4444' : 'var(--accent)';
  el.textContent = msg;
}

// After a restart vyrii may listen on another port (Settings → Port): reload there.
function _reloadAfterRestart(port) {
  const target = port && String(port) !== location.port
    ? `${location.protocol}//${location.hostname}:${port}${location.pathname}`
    : null;
  setTimeout(() => target ? (location.href = target) : location.reload(), 5000);
}

async function sysRestart() {
  _sysStatus(t('sys_restarting'), false);
  try {
    const data = await (await fetch('/vyrii/system/restart-cmd', { method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({}) })).json();
    _sysStatus(t('sys_restarting_wait'), false);
    _reloadAfterRestart(data.port);
  } catch {
    _sysStatus(t('sys_restart_sent'), false);
    _reloadAfterRestart(null);
  }
}

async function sysPortRestart() {
  const port = document.getElementById('cfg-port')?.value.trim() || '';
  try {
    const data = await (await fetch('/vyrii/settings', { method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ port }) })).json();
    if (data.error) { _sysStatus(data.error, true); return; }
  } catch (e) { _sysStatus(t('error_prefix') + e.message, true); return; }
  sysRestart();
}

async function ollamaRestart() {
  const st = document.getElementById('ollama-status');
  if (st) st.textContent = 'Saving…';
  await saveSettings();
  if (st) st.textContent = 'Restarting Ollama…';
  try {
    await fetch('/vyrii/system/ollama-restart', { method: 'POST' });
    if (st) st.textContent = 'Ollama restarting…';
  } catch {
    if (st) st.textContent = 'Signal sent (check Ollama logs).';
  }
  setTimeout(() => { if (st) st.textContent = ''; }, 5000);
}

async function autocutSave() {
  const st = document.getElementById('autocut-status');
  if (st) st.textContent = 'Saving…';
  await saveSettings();
  if (st) {
    st.textContent = 'Saved.';
    setTimeout(() => { st.textContent = ''; }, 2500);
  }
}

async function sysReboot() {
  const confirmed = document.getElementById('sys-confirm').checked;
  if (!confirmed) { _sysStatus('Check the confirmation box first.', true); return; }
  try {
    const res  = await fetch('/vyrii/system/reboot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed }),
    });
    const data = await res.json();
    _sysStatus(data.message ?? data.error ?? 'Done.', !!data.error);
  } catch (e) {
    _sysStatus(t('error_prefix') + e.message, true);
  }
}

async function sysShutdown() {
  const confirmed = document.getElementById('sys-confirm').checked;
  if (!confirmed) { _sysStatus('Check the confirmation box first.', true); return; }
  try {
    const res  = await fetch('/vyrii/system/shutdown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed }),
    });
    const data = await res.json();
    _sysStatus(data.message ?? data.error ?? 'Done.', !!data.error);
  } catch (e) {
    _sysStatus(t('error_prefix') + e.message, true);
  }
}

// the folder the person stands on: a selected folder, or the folder of a selected file
// khors: the md editor drawer (the khors package's Blueprint at /khors; documents in ~/.vyrii)
function khorsOpen(path) {
  if (!window.Khors) { showToast('khors is not installed (pip install khors)'); return; }
  state.khorsInChat = false;
  Khors.open({ path, base: '/khors', lang: state.lang, model: getModel(), authKey: 'vyrii_creds', onSaved: () => refreshFiles() })
    .then(_chatDocChanged);
}

// ── the chat's documents (khors's drawer beside the chat, a split screen) ──
// A chat holds any number of .md documents (history.db chat_docs: a link to a file under ~/.vyrii; the
// file's text never goes into the chat). "✎ Document" lists them and "+ New document"; a document is linked
// when it is first saved; Files → "📎 To chat" links any .md. The drawer's model reads the chat's last
// messages as background — what it writes goes into the document, never into the chat.
const KHORS_DOCS_DIR = 'documents/';

function _khorsCtx() {
  return state.chatMessages
    .filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && !(m.meta && m.meta.kind))
    .map(m => ({ role: m.role, content: m.content.replace(/<think>[\s\S]*?<\/think>/gi, '') }));
}

function _khorsDocBtn() {
  const b = document.getElementById('btn-khors-docs');
  if (b) b.textContent = state.chatDocs.length ? `✎ Documents (${state.chatDocs.length})` : '✎ Document';
}

async function _khorsLinkServer(path, method) {
  if (state.incognito) return;
  if (!state.chatId && method === 'POST') await _histEnsureChat('📄 ' + path.split('/').pop());
  if (!state.chatId) return;
  try {
    const r = await fetch(`/vyrii/history/chats/${state.chatId}/docs`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
    });
    const d = await r.json();
    if (d.error) showToast(d.error);
  } catch { /* best-effort, as the messages */ }
}

// link a document to the current chat (idempotent)
async function khorsLinkDoc(path) {
  if (!/\.(md|markdown|txt)$/i.test(path || '')) return;
  if (!state.chatDocs.includes(path)) { state.chatDocs.push(path); _khorsDocBtn(); }
  await _khorsLinkServer(path, 'POST');
}

async function khorsUnlinkDoc(path) {
  state.chatDocs = state.chatDocs.filter(p => p !== path);
  _khorsDocBtn();
  await _khorsLinkServer(path, 'DELETE');
}

// open a document of the chat (or a new one: path omitted) in the drawer beside the chat
function khorsChatOpen(path, then) {
  if (!window.Khors) { showToast('khors is not installed (pip install khors)'); return; }
  _khorsMenuClose();
  if (!path) {
    const d = new Date(), z = n => String(n).padStart(2, '0');
    path = `${KHORS_DOCS_DIR}document-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-`
         + `${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.md`;
  }
  if (Khors.isOpen() && Khors.path() === path) { state.khorsInChat = true; _chatDocChanged(); if (then) then(); return; }
  Khors.open({
    path, base: '/khors', lang: state.lang, model: getModel, push: true, context: _khorsCtx,
    authKey: 'vyrii_creds',
    onSaved: p => { khorsLinkDoc(p); if (state.filesLoaded) refreshFiles(); },
    onChange: _chatDocChanged,
    onClose: () => { state.khorsInChat = false; _chatDocChanged(); },
  }).then(() => { state.khorsInChat = Khors.isOpen(); _chatDocChanged(); if (then) then(); });
}

// ── the open document in the chat's requests (as 1bcoder's /watch) ──
// While khors's drawer is open beside the chat, every request carries the document's text as it is in the
// editor then (saved or not), in front of the last user message — in that same message (two user messages in a
// row break some chat templates). It is never stored: not in state.chatMessages, not in history.db, so no old
// copies pile up. A document over half the context is not sent; the line under the chat says so.
// The context: the field when fixed; in auto the smart context of the conversation itself (engine.smart_ctx:
// 2048, + 2048 while the text fills 70 %) — without the document, else the window would grow to hold any size.
const CHAT_DOC_SHARE = 0.5;
const CTX_START = 2048, CTX_STEP = 2048, CTX_FILL = 0.7;          // as engine.py

function _smartCtxFor(chars) {
  const tokens = Math.round(chars / 3);
  let ctx = CTX_START;
  while (tokens >= ctx * CTX_FILL) ctx += CTX_STEP;
  return ctx;
}

// {path, text, tokens, ctx, fits} of the document open beside the chat, or null;
// chars: the conversation the request carries (the chat so far, the role, the question being typed)
function _chatDoc(chars) {
  if (!window.Khors || !state.khorsInChat || !Khors.isOpen()) return null;
  const text = Khors.text();
  const tokens = Math.max(1, Math.round(text.length / 3));          // as the ctx indicator and smart_ctx count
  const ctx = state.smartCtx ? _smartCtxFor(chars) : state.fixedCtx;
  return { path: Khors.path() || '', text, tokens, ctx, fits: tokens <= ctx * CHAT_DOC_SHARE };
}

// what the next request would carry besides the document: the chat, the role and the typed question
function _chatChars() {
  const input = document.getElementById('chat-input');
  return state.chatMessages.reduce((s, m) => s + (m.content?.length || 0), 0)
    + (state.rolePrompt || '').length + (input ? input.value.length : 0);
}

function _withChatDoc(messages, doc) {
  const fence = doc.text.includes('```') ? '~~~~' : '```';
  const block = `[The document open beside this chat: ${doc.path || 'not saved yet'} — its current text, `
    + `sent again with every message. The user may ask about it.]\n${fence}markdown\n${doc.text}`
    + `${doc.text.endsWith('\n') ? '' : '\n'}${fence}`;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && typeof messages[i].content === 'string') {
      messages[i] = { ...messages[i], content: block + '\n\n' + messages[i].content };
      return;
    }
  }
  messages.push({ role: 'user', content: block });
}

// the line under the chat: the document goes with the messages, or it is too big for the context
function _chatDocNote(doc) {
  const el = document.getElementById('chat-doc-note');
  if (!el) return;
  if (!doc) { el.style.display = 'none'; return; }
  const name = (doc.path || t('chat_doc_unsaved')).split('/').pop();
  const vars = { name, n: doc.tokens, ctx: doc.ctx + (state.smartCtx ? ' ' + t('chat_doc_auto') : '') };
  let s = t(doc.fits ? 'chat_doc_in' : 'chat_doc_big');
  for (const [k, v] of Object.entries(vars)) s = s.replace('{' + k + '}', v);
  el.textContent = '📄 ' + s;
  el.classList.toggle('too-big', !doc.fits);
  el.style.display = '';
}

let _chatDocTimer = null;
function _chatDocChanged() {
  clearTimeout(_chatDocTimer);
  _chatDocTimer = setTimeout(() => { _chatDocNote(_chatDoc(_chatChars())); updateCtxIndicator(); }, 400);
}

// "✎ Document": no documents yet → a new one; else the list of the chat's documents + "New document"
function khorsChat() {
  if (!window.Khors) { showToast('khors is not installed (pip install khors)'); return; }
  if (!state.chatDocs.length) { khorsChatOpen(); return; }
  const btn = document.getElementById('btn-khors-docs');
  let menu = document.getElementById('khors-doc-menu');
  if (menu) { _khorsMenuClose(); return; }
  menu = document.createElement('div');
  menu.id = 'khors-doc-menu';
  menu.className = 'khors-doc-menu';
  const open = Khors.isOpen() ? Khors.path() : '';
  menu.innerHTML = state.chatDocs.map((p, i) => `
    <div class="kdm-row${p === open ? ' kdm-open' : ''}">
      <button class="kdm-doc" data-i="${i}" title="${escHtml(p)}">📄 ${escHtml(p.split('/').pop())}</button>
      <button class="kdm-x" data-x="${i}" title="Take it off this chat (the file stays)">×</button>
    </div>`).join('') + '<button class="kdm-new">＋ New document</button>';
  menu.addEventListener('click', e => {
    const d = e.target.closest('[data-i]'), x = e.target.closest('[data-x]');
    if (d) khorsChatOpen(state.chatDocs[+d.dataset.i]);
    else if (x) { khorsUnlinkDoc(state.chatDocs[+x.dataset.x]); _khorsMenuClose(); }
    else if (e.target.closest('.kdm-new')) khorsChatOpen();
  });
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  menu.style.top = (r.bottom + 4) + 'px';
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  setTimeout(() => document.addEventListener('click', _khorsMenuOutside), 0);
}
function _khorsMenuOutside(e) {
  if (!e.target.closest('#khors-doc-menu') && !e.target.closest('#btn-khors-docs')) _khorsMenuClose();
}
function _khorsMenuClose() {
  document.getElementById('khors-doc-menu')?.remove();
  document.removeEventListener('click', _khorsMenuOutside);
}

// Files → "📎 To chat": the document belongs to the current chat from now on
async function khorsAttachToChat(path) {
  await khorsLinkDoc(path);
  showToast(state.incognito ? '📎 Linked for this session (incognito: not saved)' : '📎 Linked to the current chat — Chat → ✎ Documents');
}

// a chat answer into the document at its cursor (opens the drawer when it is closed)
function khorsInsertMsg(i) {
  const msg = state.chatMessages[i];
  if (!msg || typeof msg.content !== 'string') return;
  const text = msg.content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const put = () => { if (!Khors.insert(text)) showToast('The document is busy (a proposal is open)'); };
  if (Khors.isOpen()) put();
  else khorsChatOpen(state.chatDocs[state.chatDocs.length - 1], put);   // the chat's last document, else a new one
}

function khorsNew() {
  const d = new Date(), z = n => String(n).padStart(2, '0');
  khorsOpen(`${_filesDir()}document-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}.md`);
}

function _filesDir() {
  const p = state.currentFilePath || '';
  if (!p || p.endsWith('/')) return p;
  return p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '';
}

async function uploadFiles(input) {
  if (!input.files.length) return;
  const dest = _filesDir();
  const form = new FormData();
  for (const f of input.files) form.append('files', f);
  try {
    const res  = await fetch('/vyrii/files/upload?dest=' + encodeURIComponent(dest), { method: 'POST', body: form });
    const data = await res.json();
    if (data.ok) {
      const n = (data.saved || []).length;
      showToast(`Uploaded ${n} → ~/.vyrii/${dest}`);
      if (data.errors?.length) showToast(JSON.stringify(data.errors));
      refreshFiles(dest);
    } else {
      showToast(JSON.stringify(data.error || t('api_error')));
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
  input.value = '';
}

// ── SSE HELPER (team/run) ─────────────────────────────
// Reads the SSE stream from /vyrii/team/run into a result box.
// Shows progress inline; writes final result when done.
async function _readTeamSSE(res, resultId, progressLogId) {
  const reader  = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      try {
        const item = JSON.parse(line.slice(6));
        if (item.type === 'progress') {
          if (progressLogId) {
            const log = document.getElementById(progressLogId);
            if (log) {
              const d = document.createElement('div');
              d.innerHTML = md(item.text);
              log.appendChild(d);
            }
          } else {
            const el = document.getElementById(resultId);
            if (el) el.innerHTML = `<span class="status-bar"><span class="status-dot"></span>${escHtml(item.text)}</span>`;
          }
        } else if (item.type === 'done') {
          setResultMd(resultId, item.text);
          if (progressLogId) {
            const wrap = document.getElementById(progressLogId)?.parentElement;
            if (wrap) wrap.style.display = 'none';
          }
        } else if (item.type === 'error') {
          setResult(resultId, 'Error: ' + item.text);
          if (progressLogId) {
            const wrap = document.getElementById(progressLogId)?.parentElement;
            if (wrap) wrap.style.display = 'none';
          }
        }
      } catch { /* ignore malformed SSE */ }
    }
  }
}

// ── DEEPAGENT TEAM HELPERS ────────────────────────────
function daTeamToggle() {
  const on = document.getElementById('da-team-chk').checked;
  document.getElementById('da-team-wrap').style.display = on ? 'flex' : 'none';
  if (on) daTeamRefresh();
}

async function daTeamRefresh() {
  const sel = document.getElementById('da-team-profile');
  try {
    const res  = await fetch('/vyrii/team/profiles');
    const data = await res.json();
    const cur  = sel.value;
    sel.innerHTML = '<option value="">— select profile —</option>'
      + (data.profiles || []).map(p =>
          `<option value="${escHtml(p.name)}"${p.name === cur ? ' selected' : ''}>${escHtml(p.name)}</option>`
        ).join('');
  } catch { /* ignore */ }
}

// ── PROFILE ───────────────────────────────────────────
let _profileList = [];

async function profileLoad() {
  try {
    const res  = await fetch('/vyrii/team/profiles');
    const data = await res.json();
    _profileList = data.profiles || [];
    _renderProfileList();
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

function _renderProfileList() {
  const el = document.getElementById('profile-list');
  if (!_profileList.length) {
    el.innerHTML = '<div class="placeholder-text" style="font-size:12px">No profiles</div>';
    return;
  }
  el.innerHTML = '';
  _profileList.forEach(p => {
    const btn = document.createElement('button');
    btn.className = 'btn btn-ghost btn-sm';
    btn.style.cssText = 'text-align:left;justify-content:flex-start;width:100%';
    btn.textContent = p.name;
    btn.addEventListener('click', () => profileSelect(p.name));
    el.appendChild(btn);
  });
}

function profileNew() {
  document.getElementById('prof-name').value    = '';
  document.getElementById('prof-comment').value = '';
  document.getElementById('prof-workers').innerHTML = '';
  profileAddWorker();
}

function profileSelect(name) {
  const p = _profileList.find(x => x.name === name);
  if (!p) return;
  document.getElementById('prof-name').value    = p.name    || '';
  document.getElementById('prof-comment').value = p.comment || '';
  const container = document.getElementById('prof-workers');
  container.innerHTML = '';
  (p.workers || []).forEach(w => profileAddWorker(w.host || '', w.model || '', w.provider || 'ollama'));
}

function profileAddWorker(host = '', model = '', provider = 'ollama') {
  const container = document.getElementById('prof-workers');
  const div = document.createElement('div');
  div.className = 'form-row worker-row';
  div.style.gap = '6px';
  div.innerHTML = `
    <input type="text" class="form-control" placeholder="localhost:11434"
           value="${escHtml(host)}" style="flex:2">
    <input type="text" class="form-control" placeholder="gemma3:1b"
           value="${escHtml(model)}" style="flex:2">
    <select class="form-control" style="flex:1">
      <option value="ollama"${provider === 'ollama' ? ' selected' : ''}>Ollama</option>
      <option value="openai"${provider === 'openai' ? ' selected' : ''}>OpenAI</option>
    </select>
    <button class="btn btn-danger btn-sm"
            onclick="this.closest('.worker-row').remove()" style="flex-shrink:0">✕</button>
  `;
  container.appendChild(div);
}

function _profileGetWorkers() {
  return Array.from(document.querySelectorAll('#prof-workers .worker-row')).map(row => {
    const inputs = row.querySelectorAll('input');
    const sel    = row.querySelector('select');
    return { host: inputs[0]?.value.trim() || '', model: inputs[1]?.value.trim() || '', provider: sel?.value || 'ollama' };
  }).filter(w => w.host && w.model);
}

async function profileSave() {
  const name = document.getElementById('prof-name').value.trim();
  if (!name) { showToast('Name is required'); return; }
  try {
    const res = await fetch('/vyrii/team/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        comment: document.getElementById('prof-comment').value.trim(),
        workers: _profileGetWorkers(),
      }),
    });
    const data = await res.json();
    if (data.ok) {
      const s = document.getElementById('profile-status');
      s.style.display = 'inline';
      setTimeout(() => { s.style.display = 'none'; }, 2000);
      profileLoad();
    } else {
      showToast(data.error || t('api_error'));
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function profileDelete() {
  const name = document.getElementById('prof-name').value.trim();
  if (!name) return;
  if (!confirm(`Delete profile "${name}"?`)) return;
  try {
    const res  = await fetch(`/vyrii/team/profile/${encodeURIComponent(name)}`, { method: 'DELETE' });
    const data = await res.json();
    if (data.ok) {
      document.getElementById('prof-name').value    = '';
      document.getElementById('prof-comment').value = '';
      document.getElementById('prof-workers').innerHTML = '';
      profileLoad();
    } else {
      showToast(data.error || t('api_error'));
    }
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

// ── TEAM ──────────────────────────────────────────────
async function teamLoadProfiles() {
  const sel = document.getElementById('team-profile');
  try {
    const res  = await fetch('/vyrii/team/profiles');
    const data = await res.json();
    const cur  = sel.value;
    sel.innerHTML = '<option value="">— select profile —</option>'
      + (data.profiles || []).map(p =>
          `<option value="${escHtml(p.name)}"${p.name === cur ? ' selected' : ''}>${escHtml(p.name)}</option>`
        ).join('');
  } catch { /* ignore */ }
}

async function teamLoadProfile() {
  const name      = document.getElementById('team-profile').value;
  const wrap      = document.getElementById('team-aspects-wrap');
  const container = document.getElementById('team-aspects');
  if (!name) { wrap.style.display = 'none'; return; }
  try {
    const res  = await fetch(`/vyrii/team/profile/${encodeURIComponent(name)}`);
    const prof = await res.json();
    const workers = prof.workers || [];
    container.innerHTML = '';
    workers.forEach(w => {
      const div = document.createElement('div');
      div.style.cssText = 'display:flex;align-items:center;gap:8px';
      div.innerHTML = `
        <span style="font-size:12px;color:var(--text-muted);width:180px;flex-shrink:0">
          ${escHtml(w.model || '')} @ ${escHtml(w.host || '')}
        </span>
        <input type="text" class="form-control aspect-input"
               placeholder="Aspect (optional)…" style="flex:1">
      `;
      container.appendChild(div);
    });
    wrap.style.display = workers.length ? 'block' : 'none';
  } catch { /* ignore */ }
}

async function runTeam() {
  const profile = document.getElementById('team-profile').value;
  const query   = document.getElementById('team-query').value.trim();
  if (!profile) { showToast('Select a profile'); return; }
  if (!query)   { showToast('Enter a query'); return; }

  const aspects      = Array.from(document.querySelectorAll('#team-aspects .aspect-input')).map(i => i.value.trim());
  const progressLog  = document.getElementById('team-progress-log');
  const progressWrap = document.getElementById('team-progress');
  progressLog.innerHTML = '';
  progressWrap.style.display = 'block';
  setResultLoading('team-result');

  try {
    const res = await fetch('/vyrii/team/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profile_name: profile,
        query,
        aspects,
        combine:  document.getElementById('team-combine').value,
        ctx_mode: document.getElementById('team-ctx').value,
        model:    getModel(),
        num_ctx:  4096,
        timeout:  300,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await _readTeamSSE(res, 'team-result', 'team-progress-log');
  } catch (e) {
    setResult('team-result', t('error_prefix') + e.message);
    progressWrap.style.display = 'none';
  }
}

// ── PROJECTS ──────────────────────────────────────────
async function projRefresh() {
  try {
    const data = await (await fetch('/vyrii/projects')).json();
    const list = document.getElementById('proj-list');
    if (!list) return;
    const projects = data.projects || [];
    if (!projects.length) {
      list.innerHTML = `<div style="font-size:13px;color:var(--text-muted)">${t('loading').replace('…','') + ' — none yet'}</div>`;
      return;
    }
    list.innerHTML = projects.map(p => `
      <div style="display:flex;align-items:center;gap:8px;padding:8px 10px;background:var(--input-bg);
                  border:1px solid var(--border);border-radius:6px">
        <div style="flex:1;min-width:0">
          <div style="font-weight:600;font-size:13px">${esc(p.name)}</div>
          <div style="font-size:11px;color:var(--text-muted);word-break:break-all">${esc(p.path)}</div>
          ${p.description ? `<div style="font-size:11px;color:var(--text-muted)">${esc(p.description)}</div>` : ''}
        </div>
        <button class="btn btn-danger btn-sm" onclick="projDelete('${esc(p.name)}')"
                style="flex-shrink:0" data-i18n="proj_delete_confirm">✕</button>
      </div>`).join('');
  } catch (e) { /* ignore */ }
}

async function projAdd() {
  const name = document.getElementById('proj-name').value.trim();
  const path = document.getElementById('proj-path').value.trim();
  const desc = document.getElementById('proj-desc').value.trim();
  if (!name || !path) { showToast('Name and path are required'); return; }
  await fetch('/vyrii/projects', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ name, path, description: desc }) });
  document.getElementById('proj-name').value = '';
  document.getElementById('proj-path').value = '';
  document.getElementById('proj-desc').value = '';
  projRefresh();
  loadProjectSelects();
}

async function projDelete(name) {
  await fetch(`/vyrii/projects/${encodeURIComponent(name)}`, { method: 'DELETE' });
  projRefresh();
  loadProjectSelects();
}

async function loadProjectSelects() {
  try {
    const data = await (await fetch('/vyrii/projects')).json();
    const projects = data.projects || [];
    const opts = `<option value="">— select project —</option>` +
      projects.map(p => `<option value="${esc(p.name)}">${esc(p.name)} — ${esc(p.path)}</option>`).join('');
    ['sim-project', 'svy-project'].forEach(id => {
      const el = document.getElementById(id);
      if (el) { const cur = el.value; el.innerHTML = opts; if (cur) el.value = cur; }
    });
  } catch { /* offline */ }
}

function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

// ── GENERIC CLI RUN HELPER ────────────────────────────
async function _runCmd(command, cwd, resultId, busyId, showStderr = true) {
  if (busyId) { const b = document.getElementById(busyId); if (b) b.style.display = ''; }
  const box = document.getElementById(resultId);
  if (box) box.innerHTML = `<span style="color:var(--text-muted)">${t('loading')}</span>`;
  try {
    const data = await (await fetch('/vyrii/run', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ command, cwd: cwd || '' }),
    })).json();
    if (busyId) { const b = document.getElementById(busyId); if (b) b.style.display = 'none'; }
    if (data.error) { if (box) box.textContent = 'Error: ' + data.error; return; }
    const out = (data.stdout || '') + (showStderr && data.stderr ? '\n[stderr]\n' + data.stderr : '');
    const status = data.returncode === 0
      ? t('run_ok').replace('{code}', data.returncode).replace('{dur}', data.duration_s)
      : t('run_error').replace('{code}', data.returncode);
    if (box) box.textContent = status + '\n\n' + out.trim();
  } catch (e) {
    if (busyId) { const b = document.getElementById(busyId); if (b) b.style.display = 'none'; }
    if (box) box.textContent = t('error_prefix') + e.message;
  }
}

function _getProject(selectId, infoId) {
  const sel = document.getElementById(selectId);
  if (!sel || !sel.value) { showToast('Select a project first'); return null; }
  return sel.value;
}

function _getProjectPath(selectId) {
  const sel = document.getElementById(selectId);
  if (!sel || !sel.value) return null;
  const opt = sel.options[sel.selectedIndex];
  // path is encoded in the option text after ' — '
  const text = opt ? opt.textContent : '';
  const idx = text.indexOf(' — ');
  return idx >= 0 ? text.slice(idx + 3) : null;
}

// ── SIMARGL ───────────────────────────────────────────
function simSubtab(name) {
  ['index','search','rrf'].forEach(n => {
    document.getElementById(`sim-pane-${n}`).style.display = n === name ? '' : 'none';
    document.getElementById(`sim-tab-${n}`).classList.toggle('subtab-active', n === name);
  });
}

function simProjectChanged() {
  const path = _getProjectPath('sim-project');
  const info = document.getElementById('sim-path-info');
  if (info) info.textContent = path ? path : '';
}

async function simRunRrf() {
  const path = _getProjectPath('sim-project');
  if (!path) { showToast('Select a project first'); return; }
  const query   = document.getElementById('rrf-query').value.trim();
  if (!query) { showToast('Enter a task description'); return; }
  const sources = document.getElementById('rrf-sources').value.trim() || 'task:default,file:default';
  const topn    = document.getElementById('rrf-topn').value    || '10';
  const topk    = document.getElementById('rrf-topk').value    || '10';
  const k       = document.getElementById('rrf-k').value       || '60';
  const sort    = document.getElementById('rrf-sort').value    || 'freq';
  const format  = document.getElementById('rrf-format').value  || 'text';
  const blend   = document.getElementById('rrf-blend').value   || '1.0';
  const showStderr = document.getElementById('rrf-stderr').checked;

  let cmd = `simargl rrf ${JSON.stringify(query)}`
    + ` --sources ${sources} --store-dir .simargl`
    + ` --top-n ${topn} --top-k ${topk} --k ${k}`
    + ` --sort ${sort} --format ${format}`;
  if (parseFloat(blend) !== 1.0) cmd += ` --score-blend ${blend}`;

  await _runCmd(cmd, path, 'sim-result', null, showStderr);
}

async function simRunIndex() {
  const name = _getProject('sim-project', 'sim-path-info');
  if (!name) return;
  const path = _getProjectPath('sim-project');
  const cmd = `simargl index files . --project ${name} --store .simargl`;
  await _runCmd(cmd, path, 'sim-result', null);
}

function simModeChanged() {
  const mode = document.getElementById('sim-mode').value;
  const isTask   = mode === 'task';
  const needsTopK = mode !== 'file';
  const el = (id) => document.getElementById(id);
  if (el('sim-sort-wrap'))     el('sim-sort-wrap').style.display     = isTask ? '' : 'none';
  if (el('sim-topk-wrap'))     el('sim-topk-wrap').style.display     = needsTopK ? '' : 'none';
}

async function simRunSearch() {
  const name = _getProject('sim-project', 'sim-path-info');
  if (!name) return;
  const path = _getProjectPath('sim-project');
  const query = document.getElementById('sim-query').value.trim();
  if (!query) { showToast('Enter a task description'); return; }

  const mode    = document.getElementById('sim-mode').value    || 'file';
  const format  = document.getElementById('sim-format').value  || 'text';
  const topn    = document.getElementById('sim-topn').value    || '10';
  const topk    = document.getElementById('sim-topk').value    || '10';
  const sort    = document.getElementById('sim-sort').value    || 'rank';
  const diff       = document.getElementById('sim-diff').checked;
  const noBH       = document.getElementById('sim-noblackholes').checked;
  const showStderr = document.getElementById('sim-stderr').checked;

  let cmd = `simargl search ${JSON.stringify(query)}`
    + ` --project ${name} --store-dir .simargl`
    + ` --mode ${mode} --format ${format} --top-n ${topn}`;
  if (mode !== 'file') cmd += ` --top-k ${topk}`;
  if (mode === 'task') cmd += ` --sort ${sort}`;
  if (diff)  cmd += ' --diff';
  if (noBH)  cmd += ' --no-blackholes';

  await _runCmd(cmd, path, 'sim-result', null, showStderr);
}

function _homeDir() {
  // best-effort: resolve ~ based on known API paths (not needed server-side)
  return '';
}

// ── SVITOVYD ──────────────────────────────────────────
function svySubtab(name) {
  ['index','find','trace','deps','sym','kw','idiff'].forEach(n => {
    document.getElementById(`svy-pane-${n}`).style.display = n === name ? '' : 'none';
    document.getElementById(`svy-tab-${n}`).classList.toggle('subtab-active', n === name);
  });
}

function svyProjectChanged() {
  const path = _getProjectPath('svy-project');
  const info = document.getElementById('svy-path-info');
  if (info) info.textContent = path ? path : '';
}

async function svyRun(op) {
  const name = _getProject('svy-project', 'svy-path-info');
  if (!name) return;
  const path = _getProjectPath('svy-project');
  let cmd = '';

  if (op === 'index') {
    const depth = document.getElementById('svy-depth').value || '2';
    cmd = `svitovyd index . ${depth} --stdout`;
  } else if (op === 'find') {
    const q = document.getElementById('svy-find-q').value.trim();
    if (!q) { showToast('Enter query tokens'); return; }
    cmd = `svitovyd find ${q}`;
  } else if (op === 'trace') {
    const id = document.getElementById('svy-trace-id').value.trim();
    if (!id) { showToast('Enter identifier'); return; }
    const depth = document.getElementById('svy-trace-depth').value || '8';
    cmd = `svitovyd trace ${id} --depth ${depth}`;
  } else if (op === 'deps') {
    const id = document.getElementById('svy-deps-id').value.trim();
    if (!id) { showToast('Enter identifier'); return; }
    const depth = document.getElementById('svy-deps-depth').value || '8';
    cmd = `svitovyd deps ${id} --depth ${depth}`;
  } else if (op === 'sym') {
    const k = document.getElementById('svy-sym-k').value || '5';
    cmd = `svitovyd sym --k ${k}`;
  } else if (op === 'kw') {
    const taskText = document.getElementById('svy-kw-task').value.trim();
    const k = document.getElementById('svy-kw-k').value || '50';
    const fuzzy = document.getElementById('svy-kw-fuzzy').checked ? ' -f' : '';
    if (taskText) {
      cmd = `svitovyd keywords extract ${JSON.stringify(taskText)}${fuzzy}`;
    } else {
      cmd = `svitovyd keywords --k ${k}`;
    }
  } else if (op === 'idiff') {
    const prev = document.getElementById('svy-idiff-prev').value.trim();
    if (!prev) { showToast('Enter previous map file path'); return; }
    cmd = `svitovyd idiff --prev ${prev}`;
  }

  await _runCmd(cmd, path, 'svy-result', 'svy-running');
}

// ── SCHEDULER ─────────────────────────────────────────
async function _schFetch(url, opts) {
  const res = await fetch(url, opts);
  return res.json();
}

function schTypeChanged() {
  const stype = document.getElementById('sch-stype').value;
  const timeRow = document.getElementById('sch-time-row');
  const dowWrap = document.getElementById('sch-dow-wrap');
  const intWrap = document.getElementById('sch-interval-wrap');
  const isInterval = stype.startsWith('interval_');
  if (timeRow) timeRow.style.display = isInterval ? 'none' : '';
  if (dowWrap) dowWrap.style.display = stype === 'weekly' ? '' : 'none';
  if (intWrap) intWrap.style.display = isInterval ? '' : 'none';
}

async function schRefresh() {
  try {
    const data = await _schFetch('/vyrii/scheduler/tasks');
    const tasks = data.tasks || [];
    const box = document.getElementById('sch-table');
    if (!box) return;
    if (data.need_auth) { box.innerHTML = `<b style="color:var(--danger,#c0453a)">${esc(t('sch_need_auth'))}</b>`; return; }
    if (!tasks.length) { box.textContent = 'No scheduled tasks yet.'; return; }
    const rows = tasks.map((task, i) => {
      const stype = task.schedule_type || 'daily';
      const h = String(task.hour || 9).padStart(2,'0');
      const m = String(task.minute || 0).padStart(2,'0');
      let sched = stype === 'daily' ? `Daily ${h}:${m}`
        : stype === 'weekly' ? `Weekly ${task.day_of_week || 'mon'} ${h}:${m}`
        : stype === 'monthly' ? `Monthly day ${task.interval_value||1} ${h}:${m}`
        : `Every ${task.interval_value||'?'} ${stype.split('_')[1]}`;
      const status = task.last_status || '—';
      const on = task.enabled !== false ? '✅' : '⏸';
      return `<div style="display:flex;align-items:center;gap:6px;padding:4px 0;border-bottom:1px solid var(--border)">
        <span style="font-size:11px;font-family:monospace;color:var(--text-muted);width:70px">${task.id.slice(0,8)}</span>
        <span style="flex:1;font-size:13px">${esc(task.name)}</span>
        <span style="font-size:11px;color:var(--text-muted);width:140px">${sched}</span>
        <span style="font-size:11px;width:60px">${status}</span>
        <span style="width:20px">${on}</span>
      </div>`;
    }).join('');
    box.innerHTML = rows;
  } catch (e) {
    const box = document.getElementById('sch-table');
    if (box) box.textContent = t('error_prefix') + e.message;
  }
}

async function schCreate() {
  const name    = document.getElementById('sch-name').value.trim();
  const command = document.getElementById('sch-command').value.trim();
  const stype   = document.getElementById('sch-stype').value;
  if (!name || !command) { showToast('Name and command required'); return; }
  const timeVal = document.getElementById('sch-time').value || '09:00';
  const [hh, mm] = timeVal.split(':').map(Number);
  const body = {
    name, command, schedule_type: stype,
    hour: hh || 9, minute: mm || 0,
    day_of_week: document.getElementById('sch-dow').value || 'mon',
    interval_value: parseInt(document.getElementById('sch-interval').value || '60'),
  };
  const data = await _schFetch('/vyrii/scheduler/tasks', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
  if (data.error) { showToast(data.error); return; }
  showToast('Task created');
  document.getElementById('sch-name').value = '';
  document.getElementById('sch-command').value = '';
  schRefresh();
}

function _schId() {
  const v = (document.getElementById('sch-task-id').value || '').trim();
  if (!v) { showToast('Enter task ID prefix'); return null; }
  return v;
}

async function schToggle() {
  const prefix = _schId(); if (!prefix) return;
  const tasks = (await _schFetch('/vyrii/scheduler/tasks')).tasks || [];
  const task = tasks.find(t => t.id.startsWith(prefix));
  if (!task) { showToast('Task not found'); return; }
  const data = await _schFetch(`/vyrii/scheduler/tasks/${task.id}/toggle`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
  showToast(data.enabled ? 'Enabled' : 'Disabled');
  schRefresh();
}

async function schRunNow() {
  const prefix = _schId(); if (!prefix) return;
  const tasks = (await _schFetch('/vyrii/scheduler/tasks')).tasks || [];
  const task = tasks.find(t => t.id.startsWith(prefix));
  if (!task) { showToast('Task not found'); return; }
  await _schFetch(`/vyrii/scheduler/tasks/${task.id}/run`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: '{}' });
  showToast('Running in background');
}

async function schDelete() {
  const prefix = _schId(); if (!prefix) return;
  const tasks = (await _schFetch('/vyrii/scheduler/tasks')).tasks || [];
  const task = tasks.find(t => t.id.startsWith(prefix));
  if (!task) { showToast('Task not found'); return; }
  await _schFetch(`/vyrii/scheduler/tasks/${task.id}`, { method: 'DELETE' });
  showToast('Deleted');
  document.getElementById('sch-task-id').value = '';
  schRefresh();
}

async function schLoadLogs() {
  const prefix = (document.getElementById('sch-log-id').value || '').trim();
  if (!prefix) { showToast('Enter task ID prefix'); return; }
  const tasks = (await _schFetch('/vyrii/scheduler/tasks')).tasks || [];
  const task = tasks.find(t => t.id.startsWith(prefix));
  if (!task) { showToast('Task not found'); return; }
  const data = await _schFetch(`/vyrii/scheduler/tasks/${task.id}/logs`);
  const sel = document.getElementById('sch-log-sel');
  if (!sel) return;
  sel.innerHTML = (data.logs || []).map(l =>
    `<option value="${esc(l.filename)}">${esc(l.filename)}</option>`
  ).join('');
  if (sel.options.length) schReadLog(sel.options[0].value);
}

async function schReadLog(filename) {
  if (!filename) return;
  const box = document.getElementById('sch-log-content');
  if (box) box.textContent = t('loading');
  try {
    const data = await _schFetch(`/vyrii/scheduler/log?filename=${encodeURIComponent(filename)}`);
    if (box) box.textContent = data.content || '(empty)';
  } catch (e) {
    if (box) box.textContent = t('error_prefix') + e.message;
  }
}

// ── PROMPT LIBRARY ────────────────────────────────────
let _prmAll = [];

async function prmRefresh() {
  try {
    const data = await (await fetch('/vyrii/prompts')).json();
    _prmAll = data.prompts || [];
    prmRender(document.getElementById('prm-filter')?.value || '');
  } catch { /* offline */ }
}

function prmRender(filter) {
  const list = document.getElementById('prm-list');
  if (!list) return;
  const q = (filter || '').toLowerCase();
  const items = q
    ? _prmAll.filter(p =>
        (p.name||'').toLowerCase().includes(q) ||
        (p.description||'').toLowerCase().includes(q) ||
        (p.model||'').toLowerCase().includes(q) ||
        (p.area||'').toLowerCase().includes(q) ||
        (p.prompt||'').toLowerCase().includes(q)
      )
    : _prmAll;
  if (!items.length) {
    list.innerHTML = `<div style="font-size:13px;color:var(--text-muted)">${t('prm_none')}</div>`;
    return;
  }
  list.innerHTML = items.map(p => `
    <div style="padding:10px 12px;background:var(--input-bg);border:1px solid var(--border);border-radius:8px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
        <span style="font-weight:600;font-size:13px;flex:1;min-width:80px">${esc(p.name)}</span>
        ${p.model ? `<span style="font-size:11px;padding:2px 8px;background:var(--accent-dim);color:var(--accent);border-radius:10px">${esc(p.model)}</span>` : ''}
        ${p.area  ? `<span style="font-size:11px;padding:2px 8px;background:var(--surface);color:var(--text-muted);border-radius:10px;border:1px solid var(--border)">${esc(p.area)}</span>` : ''}
      </div>
      ${p.description ? `<div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">${esc(p.description)}</div>` : ''}
      <div style="font-size:12px;font-family:monospace;background:var(--code-bg);border-radius:4px;padding:8px;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow-y:auto">${esc(p.prompt)}</div>
      <div style="display:flex;gap:6px;margin-top:8px;align-items:center">
        <button class="btn btn-primary btn-sm" onclick="prmAddToChat('${esc(p.id)}')" data-i18n="add_to_chat">Add to chat</button>
        <button class="btn btn-ghost btn-sm" onclick="prmCopy('${esc(p.id)}')" data-i18n="copy">Copy</button>
        <button class="btn btn-danger btn-sm" onclick="prmDelete('${esc(p.id)}')" style="margin-left:auto">✕</button>
      </div>
    </div>`).join('');
}

function prmFilter() {
  prmRender(document.getElementById('prm-filter')?.value || '');
}

async function prmAdd() {
  const name   = document.getElementById('prm-name').value.trim();
  const prompt = document.getElementById('prm-prompt').value.trim();
  if (!name || !prompt) { showToast('Name and prompt text are required'); return; }
  await fetch('/vyrii/prompts', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({
      name,
      prompt,
      description: document.getElementById('prm-desc').value.trim(),
      model:       document.getElementById('prm-model').value.trim(),
      area:        document.getElementById('prm-area').value.trim(),
    }),
  });
  ['prm-name','prm-desc','prm-model','prm-area','prm-prompt'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  prmRefresh();
}

async function prmDelete(id) {
  await fetch(`/vyrii/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  prmRefresh();
}

function prmAddToChat(id) {
  const p = _prmAll.find(x => x.id === id);
  if (!p) return;
  const inp = document.getElementById('chat-input');
  if (!inp) return;
  inp.value = inp.value ? inp.value + '\n\n' + p.prompt : p.prompt;
  autoResize(inp);
  switchTab('chat');
  inp.focus();
}

function prmCopy(id) {
  const p = _prmAll.find(x => x.id === id);
  if (!p) return;
  _copyText(p.prompt);
}

// ── ROLE (Role tab — CRUD; separate from the Prompts library above:
//    a Role is picked once at the start of a chat via the Role drawer/button
//    in Chat, not manually inserted) ─────────────────────────────────────
let _roleAll = [];

async function roleRefresh() {
  try {
    const data = await (await fetch('/vyrii/roles')).json();
    _roleAll = data.roles || [];
    roleRender();
  } catch { /* offline */ }
}

function roleRender() {
  const list = document.getElementById('role-list');
  if (!list) return;
  if (!_roleAll.length) {
    list.innerHTML = `<div style="font-size:13px;color:var(--text-muted)">${t('role_none')}</div>`;
    return;
  }
  list.innerHTML = _roleAll.map(r => `
    <div style="padding:10px 12px;background:var(--input-bg);border:1px solid var(--border);border-radius:8px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
        <span style="font-weight:600;font-size:13px;flex:1;min-width:80px">${esc(r.name)}</span>
        <span style="font-size:11px;padding:2px 8px;background:var(--surface);color:var(--text-muted);border-radius:10px;border:1px solid var(--border)" title="${t('role_badge_actual_title')}">${t('role_tok_count').replace('{n}', _estTokens(r.prompt))}</span>
        ${r.size ? `<span style="font-size:11px;padding:2px 8px;background:var(--accent-dim);color:var(--accent);border-radius:10px" title="${t('role_badge_reserved_title')}">${t('role_badge_reserved').replace('{n}', r.size)}</span>` : ''}
      </div>
      <div style="font-size:12px;font-family:monospace;background:var(--code-bg);border-radius:4px;padding:8px;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow-y:auto">${esc(r.prompt)}</div>
      <div style="display:flex;gap:6px;margin-top:8px;align-items:center">
        <button class="btn btn-ghost btn-sm" onclick="roleEdit('${esc(r.name)}')" style="margin-left:auto">${t('role_edit_btn')}</button>
        <button class="btn btn-danger btn-sm" onclick="roleDelete('${esc(r.name)}')">✕</button>
      </div>
    </div>`).join('');
}

// chars/4 estimate — same heuristic ctxwindow.py's apply_autocut uses server-side,
// so this stays consistent with what actually gets protected/cut.
function _estTokens(text) {
  return Math.ceil((text || '').length / 4);
}

// Reserved size (tokens) doubles as a live authoring cap: setting it to 500
// blocks typing past ~2000 characters (500*4) in the prompt textarea, so you
// can't accidentally overshoot the budget you're writing the role for. 0 = no cap.
function roleUpdateSizeLimit() {
  const sizeEl   = document.getElementById('role-size');
  const promptEl = document.getElementById('role-prompt');
  if (!sizeEl || !promptEl) return;
  const tokens = +sizeEl.value || 0;
  if (tokens > 0) {
    promptEl.maxLength = tokens * 4;
  } else {
    promptEl.removeAttribute('maxlength');
  }
  roleUpdatePromptSize();
}

function roleUpdatePromptSize() {
  const el       = document.getElementById('role-prompt-size');
  const promptEl = document.getElementById('role-prompt');
  if (!el || !promptEl) return;
  const cur = _estTokens(promptEl.value || '');
  const cap = +document.getElementById('role-size')?.value || 0;
  el.textContent = cap > 0
    ? t('role_tok_count_cap').replace('{n}', cur).replace('{cap}', cap)
    : t('role_tok_count').replace('{n}', cur);
}

async function roleAdd() {
  const name   = document.getElementById('role-name').value.trim();
  const prompt = document.getElementById('role-prompt').value.trim();
  if (!name || !prompt) { showToast('Name and prompt text are required'); return; }
  const declaredSize = +document.getElementById('role-size').value || 0;
  const actualSize   = _estTokens(prompt);

  await fetch('/vyrii/roles', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ name, prompt, size: declaredSize }),
  });

  // Autocut protects only the first `autocut_first` tokens from the start of
  // the message list — a role bigger than that budget isn't guaranteed to
  // survive being cut, even though it's always message #0. Compare the real
  // prompt size (declared `size` is just the user's own estimate/reservation,
  // it isn't enforced anywhere else) against the live autocut config.
  try {
    const cfg = await (await fetch('/vyrii/settings')).json();
    const first = +cfg.autocut_first || 0;
    if (cfg.autocut_enabled && first > 0 && Math.max(declaredSize, actualSize) > first) {
      showToast(t('role_warn_cut').replace('{name}', name).replace('{actual}', actualSize).replace('{first}', first));
    }
  } catch { /* offline — skip the check, saving already succeeded */ }

  ['role-name','role-size','role-prompt'].forEach(id => {
    const el = document.getElementById(id); if (el) el.value = '';
  });
  roleUpdateSizeLimit();
  roleRefresh();
}

async function roleDelete(name) {
  await fetch(`/vyrii/roles/${encodeURIComponent(name)}`, { method: 'DELETE' });
  roleRefresh();
}

// Loads an existing role into the Add-role form for editing. Saving afterwards
// (roleAdd) upserts by kebab(name) — same name overwrites in place; changing
// the name creates a new role and leaves the old one behind (not auto-renamed).
function roleEdit(name) {
  const r = _roleAll.find(x => x.name === name);
  if (!r) return;
  document.getElementById('role-name').value   = r.name;
  document.getElementById('role-size').value   = r.size || 0;
  document.getElementById('role-prompt').value = r.prompt;
  roleUpdateSizeLimit();
  const details = document.getElementById('role-form-details');
  if (details) details.open = true;
  document.getElementById('role-name')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ── Role picker drawer (Chat tab) — shown only before the first message of
//    a new chat; picking a role sets state.rolePrompt for the rest of it.
function toggleRoles() {
  const panel = document.getElementById('chat-role-panel');
  const opening = !panel.classList.contains('open');
  panel.classList.toggle('open');
  if (opening) loadRolePicker();
}

async function loadRolePicker() {
  const list = document.getElementById('crp-list');
  list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px">${t('loading')}</div>`;
  try {
    const data = await (await fetch('/vyrii/roles')).json();
    const roles = data.roles || [];
    if (!roles.length) {
      list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px" data-i18n="role_empty">No roles yet — create one in the Role tab</div>`;
      return;
    }
    list.innerHTML = roles.map(r => `
      <div class="chp-item" onclick="selectRole('${esc(r.name)}')">
        <div class="chp-item-body">
          <div class="chp-title">${esc(r.name)}</div>
          <div class="chp-date">${t('role_tok_count').replace('{n}', _estTokens(r.prompt))}</div>
        </div>
      </div>`).join('');
  } catch (e) {
    list.innerHTML = `<div class="placeholder-text" style="padding:16px 12px">${t('error_prefix') + e.message}</div>`;
  }
}

function selectRole(name) {
  const r = _roleAll.find(x => x.name === name);
  const apply = r || null;
  if (!apply) {
    // picker might be opened before roleRefresh() populated _roleAll (e.g.
    // Role tab never visited this session) — fetch fresh on demand
    fetch('/vyrii/roles').then(r => r.json()).then(data => {
      const found = (data.roles || []).find(x => x.name === name);
      if (found) {
        state.rolePrompt = found.prompt;
        state.roleName   = found.name;
        _showActiveRoleLabel(found.name);
      }
      _hideRolePicker();
    });
    return;
  }
  state.rolePrompt = apply.prompt;
  state.roleName   = apply.name;
  _showActiveRoleLabel(apply.name);
  _hideRolePicker();
}

function _showActiveRoleLabel(name) {
  const el = document.getElementById('active-role-label');
  if (!el) return;
  el.textContent = t('role_active_label').replace('{name}', name);
  el.style.display = '';
}

function _hideActiveRoleLabel() {
  const el = document.getElementById('active-role-label');
  if (el) el.style.display = 'none';
}

function _hideRolePicker() {
  document.getElementById('chat-role-panel')?.classList.remove('open');
  const btn = document.getElementById('btn-role');
  if (btn) btn.style.display = 'none';
}

function _showRolePicker() {
  const btn = document.getElementById('btn-role');
  if (btn) btn.style.display = '';
}

// ── CTXTIMER (Settings > Diagnostics) ─────────────────────────────────────

let _ctRunId = null;

async function ctxtimerRun() {
  const body = {
    mode:  document.getElementById('ct-mode').value,
    full:  document.getElementById('ct-full').checked,
    start: Number(document.getElementById('ct-start').value) || 1000,
    end:   document.getElementById('ct-end').value ? Number(document.getElementById('ct-end').value) : null,
    step:  Number(document.getElementById('ct-step').value) || 1000,
    model: getModel(),
  };
  document.getElementById('ctxtimer-progress-log').innerHTML = '';
  document.getElementById('ctxtimer-results').innerHTML = '';
  document.getElementById('ctxtimer-status').textContent = 'Running…';
  document.getElementById('ct-cancel-btn').style.display = 'inline-block';

  try {
    const res = await fetch('/vyrii/ctxtimer/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    await _readCtxtimerSSE(res);
  } catch (e) {
    document.getElementById('ctxtimer-status').textContent = t('error_prefix') + e.message;
  }
  document.getElementById('ct-cancel-btn').style.display = 'none';
  _ctRunId = null;
}

async function ctxtimerCancel() {
  if (!_ctRunId) return;
  try {
    await fetch('/vyrii/ctxtimer/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ run_id: _ctRunId }),
    });
  } catch { /* ignore */ }
}

async function _readCtxtimerSSE(res) {
  const reader  = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const rows = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let item;
      try { item = JSON.parse(line.slice(6)); } catch { continue; }

      if (item.type === 'started') {
        _ctRunId = item.run_id;
      } else if (item.type === 'progress') {
        rows.push(item);
        const log = document.getElementById('ctxtimer-progress-log');
        const d = document.createElement('div');
        d.textContent = `${item.tokens.toLocaleString()} tokens — ${item.status.toUpperCase()}`
                       + (item.error ? ` (${item.error})` : '');
        log.appendChild(d);
        log.scrollTop = log.scrollHeight;
      } else if (item.type === 'done') {
        _renderCtxtimerTable(rows);
        const maxOk = item.max_success_tokens;
        let msg = maxOk ? `Max safe context: ${maxOk.toLocaleString()} tokens` : 'All sizes failed.';
        if (item.cancelled) msg += ' (cancelled)';
        document.getElementById('ctxtimer-status').textContent = msg;
      } else if (item.type === 'error') {
        document.getElementById('ctxtimer-status').textContent = 'Error: ' + item.text;
      }
    }
  }
}

function _renderCtxtimerTable(rows) {
  let h = '<table class="ctxtimer-table"><thead><tr><th>Tokens</th><th>Status</th><th>Error</th></tr></thead><tbody>';
  rows.forEach(r => {
    h += `<tr><td>${r.tokens.toLocaleString()}</td><td>${r.status === 'ok' ? '✓ OK' : '✗ FAIL'}</td><td>${escHtml(r.error || '')}</td></tr>`;
  });
  h += '</tbody></table>';
  document.getElementById('ctxtimer-results').innerHTML = h;
}

async function ctxtimerReportShow() {
  try {
    const res  = await fetch('/vyrii/ctxtimer/report');
    const data = await res.json();
    const rows = data.rows || [];
    if (!rows.length) {
      document.getElementById('ctxtimer-report-table').innerHTML = '<div style="font-size:12px;color:var(--text-muted)">No results yet.</div>';
      return;
    }
    let h = '<table class="ctxtimer-table"><thead><tr><th>Time</th><th>Model</th><th>Provider</th>'
          + '<th>Timeout</th><th>Max ctx</th><th>Mode</th><th>Range</th></tr></thead><tbody>';
    rows.forEach(r => {
      h += `<tr><td>${escHtml(r.timestamp)}</td><td>${escHtml(r.model)}</td><td>${escHtml(r.provider)}</td>`
         + `<td>${escHtml(r.timeout_s)}</td><td>${escHtml(r.max_context_tokens)}</td><td>${escHtml(r.search_mode)}</td>`
         + `<td>${escHtml(r.start_tokens)}–${escHtml(r.end_tokens)}</td></tr>`;
    });
    h += '</tbody></table>';
    document.getElementById('ctxtimer-report-table').innerHTML = h;
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}

async function ctxtimerReportClear() {
  if (!document.getElementById('ct-clear-confirm').checked) {
    showToast('Check the confirmation box first.');
    return;
  }
  try {
    await fetch('/vyrii/ctxtimer/report', { method: 'DELETE' });
    document.getElementById('ctxtimer-report-table').innerHTML = '';
    showToast('Report cleared.');
  } catch (e) {
    showToast(t('error_prefix') + e.message);
  }
}


// ── PROCESS ───────────────────────────────────────────
// Files → Run starts one of the pantheon's UIs on the selected folder (inside
// ~/.vyrii only, fixed commands only); the Process tab lists what vyrii started.
let _procTimer = null;

function _procUrl(port) {
  return `${location.protocol}//${location.hostname}:${port}/`;
}

function _fileOpBox() {
  const box = document.getElementById('file-op-result');
  box.style.display = 'block';
  return box;
}

async function runMenu(path) {
  const box = _fileOpBox();
  box.innerHTML = `<span class="placeholder-text">${t('loading')}</span>`;
  try {
    const data = await (await fetch('/vyrii/process/tools')).json();
    if (data.error) { box.textContent = data.error; return; }
    const p = path.replace(/'/g, "\\'");
    box.innerHTML = `<div><b>${t('run_on')}</b> ${escHtml(path)}</div><div class="run-menu">` +
      (data.tools || []).map(tl => !tl.unavailable
        ? `<button class="btn btn-ghost btn-sm" onclick="runTool('${tl.name}','${p}')">▶ ${escHtml(tl.label)} <span class="placeholder-text">${tl.port ? ':' + tl.port : ''}</span></button>`
        : `<button class="btn btn-ghost btn-sm" disabled>${escHtml(tl.label)} — ${escHtml(tl.unavailable)}</button>`
      ).join('') + `</div><div class="placeholder-text" style="font-size:11px;margin-top:6px">${escHtml(data.source || '')}</div>`;
  } catch (e) { box.textContent = t('error_prefix') + e.message; }
}

async function runTool(tool, path, port) {
  const box = _fileOpBox();
  const p = path.replace(/'/g, "\\'");
  box.innerHTML = `<span class="placeholder-text">${t('run_starting')} ${tool}…</span>`;
  let data;
  try {
    const res = await fetch('/vyrii/process/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool, path, port: port || null }),
    });
    data = await res.json();
  } catch (e) { box.textContent = t('error_prefix') + e.message; return; }
  if (data.error) {
    box.innerHTML = `<div style="color:var(--danger,#c0453a)">${escHtml(data.error)}</div>`;
    return;
  }
  if (data.need_port) {
    const who = data.holder
      ? `${data.holder.tool} (${t('run_from_folder')} ${escHtml(data.holder.rel)})`
      : t('run_busy_other');
    box.innerHTML = `
      <div>${t('run_port_busy').replace('{port}', data.busy)} — ${who}.</div>
      <div class="form-row" style="margin-top:8px;align-items:flex-end">
        <div class="form-group">
          <label class="form-label">${t('run_port')}</label>
          <input id="run-port" type="number" class="form-control form-control-sm" min="1024" max="65535" value="${data.suggest}">
        </div>
        <button class="btn btn-primary btn-sm" onclick="runTool('${tool}','${p}',+document.getElementById('run-port').value)">${t('run_btn')}</button>
      </div>`;
    return;
  }
  const head = data.already ? t('run_already') : t('run_started');
  box.innerHTML = `<div>${head}: <b>${escHtml(data.tool)}</b> — ${escHtml(data.rel)}${data.port ? ' — :' + data.port : ''}</div>
    <div class="form-actions" style="margin-top:8px">
      ${data.port ? `<a class="btn btn-primary btn-sm" href="${_procUrl(data.port)}" target="_blank" rel="noopener">${t('open')}</a>` : ''}
      <button class="btn btn-ghost btn-sm" onclick="switchTab('process')">${t('tab_process')}</button>
    </div>`;
}

async function procRefresh() {
  const list = document.getElementById('proc-list');
  if (!list) return;
  let items = [];
  try {
    items = (await (await fetch('/vyrii/process/list')).json()).processes || [];
  } catch (e) { list.textContent = t('error_prefix') + e.message; return; }
  if (!items.length) {
    list.innerHTML = `<div class="placeholder-text">${t('proc_empty')}</div>`;
  } else {
    list.innerHTML = items.slice().reverse().map(p => {
      const st = p.status;
      const live = st !== 'exited';
      const started = new Date(p.started * 1000).toLocaleString();
      return `<div class="proc-row">
        <div><b>${escHtml(p.tool)}</b><div class="proc-status ${st.replace(' ', '-')}">● ${t('proc_' + st.replace(' ', '_'))}</div></div>
        <div class="proc-folder" title="${escHtml(p.folder)}">${escHtml(p.rel)}<div style="font-size:11px">${started} · pid ${p.pid}</div></div>
        <div>${p.port ? ':' + p.port : '—'}</div>
        <div style="font-size:11px">${escHtml(p.host)}</div>
        <div class="proc-actions">
          ${st === 'running' && p.port ? `<a class="btn btn-primary btn-sm" href="${_procUrl(p.port)}" target="_blank" rel="noopener">${t('open')}</a>` : ''}
          <button class="btn btn-ghost btn-sm" onclick="procLog('${p.id}','${escHtml(p.tool)}')">log</button>
          ${live ? `<button class="btn btn-danger btn-sm" onclick="procStop('${p.id}')">${t('proc_stop')}</button>`
                 : `<button class="btn btn-ghost btn-sm" onclick="procRemove('${p.id}')">${t('proc_remove')}</button>`}
        </div>
      </div>`;
    }).join('');
  }
  clearTimeout(_procTimer);
  if (state.activeTab === 'process') _procTimer = setTimeout(procRefresh, 4000);
}

async function _procPost(url, id) {
  const data = await (await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }),
  })).json();
  if (data.error) showToast(data.error);
  procRefresh();
}

function procStop(id)   { _procPost('/vyrii/process/stop', id); }
function procRemove(id) { _procPost('/vyrii/process/remove', id); }

async function procLog(id, tool) {
  const wrap = document.getElementById('proc-log-wrap');
  wrap.style.display = 'block';
  document.getElementById('proc-log-label').textContent = `log — ${tool}`;
  const data = await (await fetch('/vyrii/process/log?id=' + encodeURIComponent(id))).json();
  document.getElementById('proc-log').textContent = data.error || data.log || '(empty)';
}


// ── NETWORK EXPOSURE ──────────────────────────────────
// Without a password and reachable over Wi-Fi (or a network vyrii cannot name),
// say so in big letters — once per vyrii start in this browser. A console
// warning would never be seen on a headless mini-PC.
async function checkExposure() {
  let data;
  try { data = await (await fetch('/vyrii/system/exposure')).json(); } catch { return; }
  state.authOn = !!data.auth;
  const cb = document.getElementById('cfg-auth-on');
  if (cb) cb.checked = state.authOn;
  _showTrusted(data.trusted_ips || []);
  if (!data.warn) return;
  try { if (localStorage.getItem('vyrii_exposure_seen') === data.boot) return; } catch { /* private mode */ }
  const label = { ethernet: 'Ethernet', wifi: 'Wi-Fi', other: t('expo_other') };
  document.getElementById('exposure-list').innerHTML = (data.addresses || [])
    .filter(a => !a.trusted)
    .map(a => `<label style="display:flex;gap:8px;align-items:center;cursor:pointer">
      <input type="checkbox" class="form-check expo-ip" value="${escHtml(a.ip)}" checked>
      <span><b>${label[a.kind] || a.kind}</b>${a.iface ? ' (' + escHtml(a.iface) + ')' : ''}:
      <code>${escHtml(a.ip)}:${escHtml(data.port || '5000')}</code></span></label>`).join('');
  const ov = document.getElementById('exposure-overlay');
  ov.dataset.boot = data.boot;
  ov.style.display = 'flex';
}

function closeExposure(toSettings) {
  const ov = document.getElementById('exposure-overlay');
  try { localStorage.setItem('vyrii_exposure_seen', ov.dataset.boot || ''); } catch { /* private mode */ }
  ov.style.display = 'none';
  if (toSettings) switchTab('settings');
}

// "This is a private network": the ticked addresses stop warning while the machine
// keeps them; a new address (plugged into a router) warns again.
async function trustExposure() {
  const ips = [...document.querySelectorAll('.expo-ip:checked')].map(c => c.value);
  if (!ips.length) { closeExposure(false); return; }
  try {
    const data = await (await fetch('/vyrii/system/trust', { method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ ips }) })).json();
    _showTrusted(data.trusted_ips || []);
  } catch (e) { showToast(t('error_prefix') + e.message); }
  closeExposure(false);
}

function _showTrusted(ips) {
  const el = document.getElementById('trusted-ips');
  if (!el) return;
  el.innerHTML = ips.length
    ? ips.map(ip => `<div style="display:flex;align-items:center;gap:8px">
        <code>${escHtml(ip)}</code>
        <button class="btn btn-ghost btn-sm" onclick="forgetTrusted('${escHtml(ip)}')">${t('trust_remove')}</button>
      </div>`).join('')
    : `<span class="placeholder-text">${t('trust_none')}</span>`;
}

// one address at a time: an address added by mistake goes, the others stay
async function forgetTrusted(ip) {
  try {
    const data = await (await fetch('/vyrii/system/trust', { method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ remove: ip }) })).json();
    _showTrusted(data.trusted_ips || []);
    try { localStorage.removeItem('vyrii_exposure_seen'); } catch { /* private mode */ }
  } catch (e) { showToast(t('error_prefix') + e.message); }
}

async function saveAuthOn() {
  const on = document.getElementById('cfg-auth-on').checked;
  try {
    const data = await (await fetch('/vyrii/settings', { method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ auth: on }) })).json();
    if (data.error) { showToast(data.error); return; }
  } catch (e) { showToast(t('error_prefix') + e.message); return; }
  sysRestart();
}
