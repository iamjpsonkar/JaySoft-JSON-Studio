'use strict';

(() => {
  const JSS = window.JSS;
  const { pathKey, pathToString, getAt, walk, children, countNodes } = JSS.ast;
  const { serialize } = JSS.fmt;
  const { FORMAT_LABELS } = JSS.parser;
  const log = JSS.log;

  // Verbose logging: localStorage['jsstudio.logLevel'] = 'debug'. Only sizes/flags are logged, never document content.
  JSS.setLogLevel(localStorage.getItem('jsstudio.logLevel') || 'info');

  const $ = (id) => document.getElementById(id);
  const PREFS_KEY = 'jsstudio.prefs.v1';
  const SESSION_KEY = 'jsstudio.session.v1'; // sessionStorage: per tab, so several studio tabs never clash
  const RECOVER_KEY = 'jsstudio.recover.v1'; // localStorage, only when "keep my documents" is switched on
  const PENDING_PREFIX = 'js:pending:';
  // github.io user pages share one browser origin across every project hosted there, so anything stored here (localStorage, IndexedDB) is readable by those other pages.
  const SHARED_ORIGIN = /\.github\.io$/i.test(location.hostname);
  const IS_EXTENSION = location.protocol === 'chrome-extension:';
  const MAX_FILE_BYTES = 50 * 1024 * 1024;
  const TREE_BUDGET = 4000;
  const GUTTER_PX = 52; // room for the row-number gutter at the left of every tree row (matches .row::before in studio.css)
  const DIFF_BUDGET = 6000;
  const WORKER_MIN_CHARS = 200000;
  const VIEWS = ['raw', 'preview', 'tree', 'split'];
  const SIDES = ['a', 'b', 'c', 'd']; // pane letters, in display order; a pane takes the first free letter
  const MAX_PANES = SIDES.length;
  const isUntitled = (n) => /^Untitled( \d+)?$/.test(n);
  const PICKER_TYPES = [{
    description: 'JSON / text',
    accept: {
      'application/json': ['.json', '.jsonc', '.json5', '.ndjson', '.jsonl', '.geojson'],
      'text/plain': ['.txt', '.log', '.py', '.rb', '.php', '.js'],
    },
  }];

  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  }
  const debounce = (fn, ms) => { let t; const w = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; w.now = (...a) => { clearTimeout(t); fn(...a); }; return w; };
  const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  /** 2, 4 or 'tab' when the text is already indented that way, else null (so edits keep the document's own layout). */
  function detectIndent(text) {
    const m = /\n([ \t]+)\S/.exec(text.slice(0, 20000));
    if (!m) return null;
    return m[1][0] === '\t' ? 'tab' : m[1].length === 2 ? 2 : m[1].length === 4 ? 4 : null;
  }
  /** The line ending a file uses ('\r\n' when CRLF lines outnumber bare LF lines) and whether it mixes both. */
  function eolInfo(text) {
    const crlf = (text.match(/\r\n/g) || []).length;
    const lf = (text.match(/(?<!\r)\n/g) || []).length;
    return { eol: crlf > lf ? '\r\n' : '\n', mixed: crlf > 0 && lf > 0 };
  }
  /** Text areas hand out '\n' only; this puts the document's own line ending back when writing it out. */
  const withEol = (text, eol) => (eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text);
  function assertText(name, text) {
    if (text.includes('\u0000')) throw new Error(`${name} looks like a binary file, not text.`);
  }
  function depthOf(n) {
    const kids = children(n);
    let d = 0;
    for (const [, v] of kids) d = Math.max(d, depthOf(v));
    return kids.length ? d + 1 : 0;
  }
  const clampRatio = (v, dflt) => (Number.isFinite(Number(v)) && v !== null ? Math.min(0.85, Math.max(0.15, Number(v))) : dflt);
  const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

  let toastTimer;
  let statusTimer; // declared early: setActive() runs during start-up and may already ask for a status refresh
  function toast(msg, kind) {
    const t = $('toast');
    t.textContent = msg;
    t.className = `toast${kind === 'error' ? ' error' : ''}`;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 7000 : 2800);
  }
  const setStatus = (msg) => { $('status').textContent = msg || ''; };

  // ------------------------------------------------------------------ prefs
  const prefs = {
    theme: 'auto', mode: 'viewer', layout: 1, layoutChosen: false, wrap: true, outline: false, keepDocs: false, weights: null, pair: ['a', 'b'], stageSplit: 0.42, syncScroll: false, indent: '2', outStyle: 'auto', sort: false, depth: 2, ctab: 'tree',
    panes: Object.fromEntries(SIDES.map((x) => [x, { view: 'raw', picked: false }])),
    cmp: { order: true, array: 'index', arrayKey: 'id', ignore: '', tol: 0, caseI: false, trim: false, missing: false, collapse: true },
  };
  function loadPrefs() {
    let layoutChosen = false;
    try {
      const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      layoutChosen = p.layoutChosen === true;
      Object.assign(prefs, p, {
        cmp: Object.assign(prefs.cmp, p.cmp || {}),
        panes: Object.fromEntries(SIDES.map((x) => [x, Object.assign(prefs.panes[x], (p.panes || {})[x])])),
      });
      // sizes: one flex weight per pane. Older versions stored a single a|b split ratio.
      if (!p.weights && Number.isFinite(p.split)) { const r = clampRatio(p.split, 0.5); prefs.weights = { a: r, b: 1 - r }; }
    } catch (err) { log('warn', 'prefs-load-failed', { error: String(err) }); }
    if (!['viewer', 'compare', 'validate'].includes(prefs.mode)) prefs.mode = 'viewer';
    prefs.weights = Object.fromEntries(SIDES.map((x) => [x, prefs.weights && Number(prefs.weights[x]) > 0 ? Number(prefs.weights[x]) : 0.5]));
    delete prefs.split;
    prefs.pair = Array.isArray(prefs.pair) && prefs.pair.length === 2 && prefs.pair.every((x) => SIDES.includes(x)) && prefs.pair[0] !== prefs.pair[1] ? prefs.pair : ['a', 'b'];
    prefs.stageSplit = clampRatio(prefs.stageSplit, 0.42);
    prefs.syncScroll = prefs.syncScroll === true;
    prefs.wrap = prefs.wrap !== false;
    prefs.outline = prefs.outline === true;
    prefs.keepDocs = prefs.keepDocs === true && !SHARED_ORIGIN;
    prefs.layoutChosen = layoutChosen;
    prefs.layout = prefs.layoutChosen && Number(prefs.layout) === 2 ? 2 : 1;
    for (const side of SIDES) {
      if (!VIEWS.includes(prefs.panes[side].view) || prefs.panes[side].picked !== true) prefs.panes[side].view = 'raw';
    }
  }
  const savePrefs = () => {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (err) { log('warn', 'prefs-save-failed', { error: String(err) }); }
  };

  // ------------------------------------------------------------------ parser worker
  let worker = null, wseq = 0;
  const pendingJobs = new Map();
  function getWorker() {
    if (worker !== null) return worker;
    if (typeof Worker === 'undefined') return (worker = false);
    try {
      worker = new Worker('worker.js');
      worker.onmessage = (e) => {
        const done = pendingJobs.get(e.data.id);
        if (done) { pendingJobs.delete(e.data.id); done(e.data.result); }
      };
      worker.onerror = (ev) => {
        log('error', 'worker-failed', { message: ev.message });
        for (const done of pendingJobs.values()) done({ ok: false, steps: [], error: { message: `Parser worker failed: ${ev.message}`, line: 1, col: 1, pos: 0 } });
        pendingJobs.clear();
        worker = false;
      };
    } catch (err) {
      log('warn', 'worker-unavailable', { error: String(err) });
      worker = false;
    }
    return worker;
  }
  function loadText(text, opts) {
    const w = text.length >= WORKER_MIN_CHARS ? getWorker() : false;
    if (!w) return JSS.loader.load(text, opts);
    return new Promise((resolve) => { const id = ++wseq; pendingJobs.set(id, resolve); w.postMessage({ id, text, opts }); });
  }

  // ------------------------------------------------------------------ clipboard & files
  async function copyText(text, what) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = h('textarea', { style: 'position:fixed;left:-9999px' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      if (!ok) return toast('Could not copy to the clipboard.', 'error');
    }
    log('debug', 'copied', { what, chars: text.length });
    toast(`Copied ${what}`);
  }

  /** Hands `text` to the browser as a file download (used where a file cannot be written in place). */
  function downloadText(filename, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    log('info', 'downloaded', { name: filename, chars: text.length });
  }
  const MAX_PICK = 20;
  /** Reads one file object into {name, text, mtime}; rejects oversized and binary files. */
  async function readTextFile(file) {
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is too large (${fmtBytes(file.size)}, limit ${fmtBytes(MAX_FILE_BYTES)}).`);
    const text = await file.text();
    assertText(file.name, text);
    return { name: file.name, text, mtime: file.lastModified };
  }
  /** Opens the file picker (several files allowed) -> {files:[{handle,name,text,mtime}], errors:[message]} */
  let fallbackPick = null;
  /** Browsers without the File System Access API: a plain <input type=file>. The files have no handle, so Save downloads. */
  function pickFilesFallback() {
    if (fallbackPick) fallbackPick(null); // a second click abandons the first dialog
    const input = $('fileInput');
    return new Promise((resolve) => {
      const finish = async (list) => {
        input.removeEventListener('change', onChange);
        input.removeEventListener('cancel', onCancel);
        fallbackPick = null;
        const files = [], errors = [];
        for (const file of (list || []).slice(0, MAX_PICK)) {
          try { const f = await readTextFile(file); log('info', 'file-picked', { name: f.name, bytes: f.text.length, via: 'input' }); files.push(Object.assign({ handle: null }, f)); } catch (err) { errors.push(err.message || String(err)); }
        }
        if (list && list.length > MAX_PICK) errors.push(`Only the first ${MAX_PICK} files were opened.`);
        resolve({ files, errors });
      };
      const onChange = () => finish([...input.files]);
      const onCancel = () => finish(null);
      fallbackPick = finish;
      input.addEventListener('change', onChange);
      input.addEventListener('cancel', onCancel);
      input.value = '';
      input.click();
    });
  }
  async function pickFiles() {
    if (!window.showOpenFilePicker) return pickFilesFallback();
    const handles = await window.showOpenFilePicker({ types: PICKER_TYPES, excludeAcceptAllOption: false, multiple: true });
    const files = [], errors = [];
    for (const handle of handles.slice(0, MAX_PICK)) {
      try {
        const f = await readTextFile(await handle.getFile());
        log('info', 'file-picked', { name: f.name, bytes: f.text.length });
        files.push(Object.assign({ handle }, f));
      } catch (err) { errors.push(err.message || String(err)); }
    }
    if (handles.length > MAX_PICK) errors.push(`Only the first ${MAX_PICK} files were opened.`);
    return { files, errors };
  }

  async function ensurePermission(handle, mode) {
    try {
      if ((await handle.queryPermission({ mode })) === 'granted') return true;
      return (await handle.requestPermission({ mode })) === 'granted';
    } catch (err) { log('error', 'permission-failed', { error: String(err) }); return false; }
  }

  // ------------------------------------------------------------------ IndexedDB: recent files and per-document file handles
  // File handles are structured-cloneable, so they survive reloads. Without IndexedDB (or when it fails) everything lives in memory for the session.
  const RECENT_MAX = 12;
  const HANDLE_TTL_MS = 30 * 24 * 3600 * 1000;
  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
        const req = indexedDB.open('jsstudio', 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('recent')) db.createObjectStore('recent', { keyPath: 'name' });
          if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
        };
        req.onsuccess = () => { req.result.onversionchange = () => req.result.close(); resolve(req.result); };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('the database upgrade is blocked by another studio tab'));
      }).catch((err) => { dbPromise = null; throw err; });
    }
    return dbPromise;
  }
  async function idbRun(store, mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const out = fn(t.objectStore(store));
      t.oncomplete = () => resolve(out && out.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('transaction aborted'));
    });
  }
  const recents = (() => {
    let mem = [];
    return {
      async add(handle) {
        const entry = { name: handle.name, handle, ts: Date.now() };
        mem = [entry, ...mem.filter((e) => e.name !== entry.name)].slice(0, RECENT_MAX);
        try {
          await idbRun('recent', 'readwrite', (st) => st.put(entry));
          const all = await idbRun('recent', 'readonly', (st) => st.getAll());
          for (const old of all.sort((x, y) => y.ts - x.ts).slice(RECENT_MAX)) await idbRun('recent', 'readwrite', (st) => st.delete(old.name));
        } catch (err) { log('debug', 'recent-store-unavailable', { error: String(err) }); }
      },
      async list() {
        try { const all = await idbRun('recent', 'readonly', (st) => st.getAll()); return all.sort((x, y) => y.ts - x.ts); } catch { return mem; }
      },
      async clear() {
        mem = [];
        try { await idbRun('recent', 'readwrite', (st) => st.clear()); } catch (err) { log('debug', 'recent-clear-skipped', { error: String(err) }); }
      },
    };
  })();
  /** The file each open document is linked to, keyed by document id, so Save still targets the file after a reload. */
  const handleStore = (() => {
    const mem = new Map();
    return {
      async put(id, handle) {
        mem.set(id, handle);
        try { await idbRun('handles', 'readwrite', (st) => st.put({ handle, ts: Date.now() }, id)); } catch (err) { log('debug', 'handle-store-unavailable', { error: String(err) }); }
      },
      async get(id) {
        try { const r = await idbRun('handles', 'readonly', (st) => st.get(id)); if (r && r.handle) return r.handle; } catch (err) { log('debug', 'handle-read-unavailable', { error: String(err) }); }
        return mem.get(id) || null;
      },
      async remove(id) {
        mem.delete(id);
        try { await idbRun('handles', 'readwrite', (st) => st.delete(id)); } catch (err) { log('debug', 'handle-remove-skipped', { error: String(err) }); }
      },
      /** Drops links nobody has touched for 30 days (documents of studio tabs that were closed long ago). */
      async prune() {
        try {
          await idbRun('handles', 'readwrite', (st) => {
            const req = st.openCursor();
            req.onsuccess = () => { const c = req.result; if (c) { if (Date.now() - (c.value.ts || 0) > HANDLE_TTL_MS) c.delete(); c.continue(); } };
            return req;
          });
        } catch (err) { log('debug', 'handle-prune-skipped', { error: String(err) }); }
      },
    };
  })();
  const newId = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);

  /** A small popup menu anchored under `anchor`; closes on outside click or Escape. items: [{label, run}] */
  let openMenu = null;
  function showMenu(anchor, items, emptyText) {
    closeMenu();
    const r = anchor.getBoundingClientRect();
    const menu = h('div', { class: 'menu', role: 'menu', style: `left:${Math.max(4, Math.min(r.left, innerWidth - 240))}px;top:${r.bottom + 4}px` });
    if (!items.length) menu.append(h('div', { class: 'empty-item', text: emptyText }));
    for (const it of items) menu.append(it.sep ? h('div', { class: 'menu-sep', role: 'separator' }) : it.note ? h('div', { class: 'empty-item', text: it.label }) : h('button', { role: 'menuitem', title: it.title || null, text: it.label, onclick: () => { closeMenu(); it.run(); } }));
    document.body.append(menu);
    openMenu = menu;
    const first = menu.querySelector('button');
    if (first) first.focus();
    setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
    function outside(e) { if (!menu.contains(e.target)) closeMenu(); }
    menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); anchor.focus(); } });
    menu.outside = outside;
  }
  function closeMenu() {
    if (!openMenu) return;
    document.removeEventListener('mousedown', openMenu.outside, true);
    openMenu.remove();
    openMenu = null;
  }

  // ------------------------------------------------------------------ result info (chips, steps, errors)
  function resultInfo(res, ctx) {
    const box = h('div', { class: 'info' });
    if (!res) return box;
    if (!res.ok) {
      const e = res.error;
      const err = h('div', { class: 'err' }, h('strong', { text: `Line ${e.line}, column ${e.col}: ` }), e.message);
      if (e.snippet !== undefined) err.append(h('pre', { text: `${e.snippet}\n${' '.repeat(Math.max(0, e.snippetCol))}^` }));
      const acts = h('div', { class: 'actions' });
      if (ctx.goTo && e.pos !== undefined) acts.append(h('button', { class: 'tb', text: 'Go to error', onclick: () => ctx.goTo(e.pos) }));
      if (res.repairable && ctx.repair) acts.append(h('button', { class: 'tb accent', text: 'Try repair…', onclick: ctx.repair }));
      if (acts.childNodes.length) err.append(acts);
      box.append(err);
      return box;
    }
    const chips = h('div', { class: 'chips' }, h('span', { class: 'chip', text: res.label }));
    if (res.alternatives && res.alternatives.length) {
      chips.append(h('span', { class: 'chip warn', title: 'The text is also valid in these formats', text: `or ${res.alternatives.map((a) => FORMAT_LABELS[a] || a).join(' / ')}` }));
    }
    if (res.notStrict) chips.append(h('span', { class: 'chip warn', text: 'not strict JSON' }));
    if (res.warnings.length) chips.append(h('span', { class: 'chip warn', text: plural(res.warnings.length, 'warning') }));
    box.append(chips);
    if (res.steps.length) box.append(h('ol', { class: 'steps' }, res.steps.map((s) => h('li', { text: s.desc }))));
    if (res.candidates && res.candidates.length > 1 && ctx.pick) {
      box.append(h('label', { class: 'check' }, 'JSON candidates: ',
        h('select', { class: 'field', onchange: (ev) => ctx.pick(parseInt(ev.target.value, 10)) },
          res.candidates.map((c, i) => h('option', { value: String(i), selected: i === res.picked, text: `#${i + 1} (chars ${c.start + 1}–${c.end}) ${c.preview}` })))));
    }
    const loc = (x) => (x.line ? ` (line ${x.line}, col ${x.col})` : '');
    const rows = [];
    if (res.notStrict && res.features.length) rows.push(h('li', {}, h('strong', { text: 'Not strict JSON: ' }), res.features.map((f) => f.label + loc(f)).join('; ')));
    for (const w of res.warnings.slice(0, 30)) rows.push(h('li', { text: w.message + loc(w) }));
    if (rows.length) box.append(h('details', { class: 'more' }, h('summary', { text: 'Details' }), h('ul', {}, rows)));
    return box;
  }

  // ====================================================================== preview highlighting
  const HIGHLIGHT_MAX = 600000;
  const PREVIEW_MAX = 2000000;
  const TOKEN_RE = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')(\s*:)?|\b(?:true|false|null|True|False|None|undefined)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|NaN|-?Infinity/g;
  const HIGHLIGHT_SPECIAL_RE = /[{}\[\]()\n]/g;
  /** Colours tokens with spans built from text nodes (never innerHTML). Plain text beyond HIGHLIGHT_MAX. */
  function highlightFragment(text, baseDepth = 0) {
    const frag = document.createDocumentFragment();
    const stack = Array.from({ length: baseDepth }, () => '{');
    const appendText = (part) => {
      if (part) frag.append(part);
    };
    const appendPlain = (part) => {
      HIGHLIGHT_SPECIAL_RE.lastIndex = 0;
      let last = 0, token;
      while ((token = HIGHLIGHT_SPECIAL_RE.exec(part))) {
        appendText(part.slice(last, token.index));
        const c = token[0];
        if (c === '\n') {
          frag.append(c);
        } else if (c === '{' || c === '[' || c === '(') {
          const depth = stack.length;
          stack.push(c);
          frag.append(h('span', { class: `bracket-depth-${depth % 6 + 1}`, text: c }));
        } else {
          const expected = c === '}' ? '{' : c === ']' ? '[' : '(';
          const matches = stack[stack.length - 1] === expected;
          const depth = matches ? stack.length - 1 : Math.max(0, stack.length - 1);
          if (matches) stack.pop();
          frag.append(h('span', { class: `bracket-depth-${depth % 6 + 1}`, text: c }));
        }
        last = HIGHLIGHT_SPECIAL_RE.lastIndex;
      }
      appendText(part.slice(last));
    };
    let last = 0, m;
    TOKEN_RE.lastIndex = 0;
    while ((m = TOKEN_RE.exec(text))) {
      if (m.index > last) appendPlain(text.slice(last, m.index));
      const cls = m[1] ? (m[2] ? 'p-key' : 'p-str') : /^-?\d|Infinity|NaN/.test(m[0]) ? 'p-num' : 'p-kw';
      frag.append(h('span', { class: cls, text: m[1] || m[0] }));
      if (m[2]) appendPlain(m[2]);
      last = TOKEN_RE.lastIndex;
    }
    if (last < text.length) appendPlain(text.slice(last));
    return frag;
  }
  function highlightInto(pre, text) {
    pre.replaceChildren();
    if (text.length > HIGHLIGHT_MAX) { pre.textContent = text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}\n… truncated in this view. Copy, Download and Save formatted give the full text.` : text; return; }
    pre.append(highlightFragment(text));
  }

  /** A small modal form. Resolves to {name: value} on submit, or null when cancelled (Esc, click outside, Cancel). */
  function askForm(title, fields, submitLabel) {
    return new Promise((resolve) => {
      const prev = document.activeElement;
      const controls = {};
      const rows = fields.map((f) => {
        const c = f.type === 'select'
          ? h('select', { class: 'field' }, f.options.map(([v, l]) => h('option', { value: v, selected: v === f.value, text: l })))
          : h('input', { class: 'field', type: 'text', value: f.value || '', placeholder: f.placeholder || null, spellcheck: 'false', autocomplete: 'off' });
        controls[f.name] = c;
        return h('label', { class: 'modal-row' }, h('span', { text: f.label }), c, f.hint ? h('small', { class: 'meta', text: f.hint }) : null);
      });
      const done = (vals) => { overlay.remove(); if (prev && prev.focus && document.contains(prev)) prev.focus(); resolve(vals); };
      const form = h('form', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('h2', { text: title }), ...rows,
        h('div', { class: 'modal-actions' }, h('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => done(null) }), h('button', { type: 'submit', class: 'btn primary', text: submitLabel || 'OK' })));
      const overlay = h('div', { class: 'modal-overlay' }, form);
      form.addEventListener('submit', (e) => { e.preventDefault(); done(Object.fromEntries(Object.entries(controls).map(([k, c]) => [k, c.value]))); });
      overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); } });
      overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) done(null); });
      document.body.append(overlay);
      Object.values(controls)[0].focus();
    });
  }

  /** The Transform menu (also the palette's transform commands). Every entry rewrites the pane's document text. */
  function transformDefs(p) {
    const T = JSS.transform;
    const run = (label, fn) => () => p.runTransform(label, fn);
    return [
      { label: 'Sort keys A → Z', title: 'Alphabetical (natural: k2 before k10), at every depth', run: run('Sort keys', (n) => T.sortKeys(n, { order: 'asc' })) },
      { label: 'Sort keys Z → A', run: run('Sort keys', (n) => T.sortKeys(n, { order: 'desc' })) },
      { label: 'Sort arrays…', title: 'By a field (price, owner.name) or by value, ascending or descending', run: () => p.askSortArrays() },
      { sep: true },
      { label: 'Pretty-print (2 spaces)', run: run('Pretty-print', (n) => ({ node: n, changes: 1, indent: 2 })) },
      { label: 'Pretty-print (4 spaces)', run: run('Pretty-print', (n) => ({ node: n, changes: 1, indent: 4 })) },
      { label: 'Pretty-print (tabs)', run: run('Pretty-print', (n) => ({ node: n, changes: 1, indent: 'tab' })) },
      { label: 'Minify', title: 'Remove all whitespace', run: run('Minify', (n) => ({ node: n, changes: 1, indent: 0 })) },
      { sep: true },
      { label: 'Remove nulls and empty values', title: 'null, "", [] and {} (a container emptied by this is removed too)', run: run('Remove empty values', (n) => T.removeEmpty(n)) },
      { label: 'Remove duplicate array items', run: run('Remove duplicates', (n) => T.dedupe(n)) },
      { label: 'Flatten to dotted keys', title: '{"a": {"b": 1}} becomes {"a.b": 1}', run: run('Flatten', (n) => T.flatten(n)) },
      { label: 'Unflatten dotted keys', title: '{"a.b": 1} becomes {"a": {"b": 1}}', run: run('Unflatten', (n) => T.unflatten(n)) },
      { label: 'Stringify (escape as a JSON string)', run: run('Stringify', (n) => T.stringify(n)) },
      { label: 'Parse a JSON string (unescape)', title: 'Replace escaped / quoted JSON text with the document it contains', run: run('Parse string', (n) => (p.res.steps.some((st) => ['string', 'unescape', 'url', 'html'].includes(st.kind)) ? { node: n, changes: 1, note: 'the unwrapped document replaced the escaped text' } : T.unescape(n))) },
      { sep: true },
      { label: 'Convert to JSON', run: run('Convert to JSON', (n) => ({ node: n, changes: 1, style: 'json' })) },
      { label: 'Convert to Python', run: run('Convert to Python', (n) => ({ node: n, changes: 1, style: 'python' })) },
      { label: 'Convert to JavaScript', run: run('Convert to JavaScript', (n) => ({ node: n, changes: 1, style: 'js' })) },
    ];
  }

  // ====================================================================== code editor (line numbers, colours, find, brackets)
  const EDITOR_HL_MAX = 200000; // beyond this the colour layers are dropped and the textarea shows plain text
  const EDITOR_PAD_X = 14; // horizontal padding of the textarea and its layers (studio.css)
  const LINE_H = 20; // must match line-height in studio.css (.ed-gutter, .ed-hl, .editor textarea)

  /** Draws `ranges` ([{start,end,cls?}], sorted, non-overlapping) as <mark>s over a copy of `text` in `pre`. */
  function drawMarks(pre, text, ranges) {
    if (!ranges.length) { pre.replaceChildren(); return; }
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const r of ranges) {
      if (r.start > last) frag.append(text.slice(last, r.start));
      frag.append(h('mark', { class: r.cls || null, text: text.slice(r.start, r.end) }));
      last = r.end;
    }
    frag.append(text.slice(last));
    pre.replaceChildren(frag);
  }

  function foldSummaryButton(info, line, range) {
    const summary = JSS.folding.blockSummary(info.lines, line, range.end);
    const unit = summary ? (summary.kind === 'key' ? 'key' : 'item') : 'line';
    const remaining = summary ? Math.max(0, summary.count - 1) : 0;
    const button = h('button', {
      class: 'fold-summary', type: 'button', 'data-fold': String(line),
      title: `Expand block starting on line ${line + 1}; ${summary ? plural(summary.count, unit) : plural(range.count, 'line')} total`,
      'aria-label': `Expand block starting on line ${line + 1}`,
    });
    if (summary && summary.preview) button.append(h('span', { class: 'fold-summary-preview' }, highlightFragment(summary.preview, range.depth)));
    else button.append(h('span', { class: 'fold-summary-preview', text: plural(range.count, 'line') }));
    if (remaining) button.append(h('span', { class: 'fold-summary-count', text: `, +${plural(remaining, unit)}` }));
    return button;
  }

  /** Wraps `.editor` markup: a transparent textarea over coloured / find / bracket layers, plus a line-number gutter, all scrolled together. */
  class Editor {
    constructor(root, name) {
      this.root = root; this.name = name;
      this.ta = root.querySelector('textarea');
      this.hl = root.querySelector('.ed-hl');
      this.findLayer = root.querySelector('.ed-find');
      this.brkLayer = root.querySelector('.ed-brk');
      this.gutter = root.querySelector('.ed-gutter');
      this.foldGutter = root.querySelector('[data-fold-gutter]');
      this.layers = [this.hl, this.findLayer, this.brkLayer];
      this.text = null; this.lines = 0;
      this.foldButtons = [];
      this.find = { open: false, matches: [], idx: -1, regex: false, cs: false };
      this.releaseTab = false;
      this.onCaret = null; // set by the pane: the caret or selection moved (status bar)
      this.onText = null;
      this.wrap = false; this.rows = null; this.rowStart = null;
      this.probe = h('span', { class: 'ed-probe', 'aria-hidden': 'true', text: 'x'.repeat(50) });
      root.querySelector('.ed-main').append(this.probe);
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.relayout()).observe(this.ta);
      this.buildFindBar();
      this.ta.addEventListener('scroll', () => this.sync());
      this.ta.addEventListener('keydown', (e) => this.onKey(e));
      for (const ev of ['keyup', 'mouseup', 'focus', 'select']) this.ta.addEventListener(ev, () => { this.drawBracket(); if (this.onCaret) this.onCaret(); });
      this.ta.addEventListener('blur', () => { this.releaseTab = false; this.brkLayer.replaceChildren(); });
    }
    sync() {
      const top = this.ta.scrollTop, left = this.ta.scrollLeft;
      this.gutter.scrollTop = top;
      for (const l of this.layers) { l.scrollTop = top; l.scrollLeft = left; }
      if (this.foldGutter) {
        this.foldGutter.style.width = `${this.gutter.offsetWidth}px`;
        for (const b of this.foldButtons) {
          const row = this.rows ? this.rowStart[b.dataset.row - 1] : Number(b.dataset.row) - 1;
          b.style.top = `${12 + row * LINE_H - top}px`;
        }
      }
    }
    setFoldRanges(ranges, enabled) {
      if (!this.foldGutter) return;
      this.foldButtons = [];
      if (enabled) {
        const frag = document.createDocumentFragment();
        for (const [line, range] of ranges) {
          const button = h('button', {
            type: 'button', 'data-row': String(line + 1), 'data-raw-fold-line': String(line),
            'aria-label': `Collapse the block starting on line ${line + 1}`,
            title: `Collapse ${plural(range.count, 'line')}`, text: '▾',
          });
          this.foldButtons.push(button);
          frag.append(button);
        }
        this.foldGutter.replaceChildren(frag);
      } else this.foldGutter.replaceChildren();
      this.sync();
    }
    /** Re-colour and renumber from the textarea value; a no-op when the text did not change. */
    refresh() {
      const text = this.ta.value;
      if (text === this.text) return;
      this.text = text;
      this.renumber();
      if (this.onText) this.onText(text);
      const plain = text.length > EDITOR_HL_MAX;
      this.root.classList.toggle('plain', plain);
      if (plain) this.hl.replaceChildren(); else highlightInto(this.hl, text);
      if (this.find.open) this.runFind(false);
      this.drawBracket();
      this.sync();
      if (this.onCaret) this.onCaret();
    }
    // ------------------------------------------------------------ word wrap and line numbers
    setWrap(on) {
      this.wrap = on;
      this.root.dataset.wrap = on ? 'on' : 'off';
      this.ta.setAttribute('wrap', on ? 'soft' : 'off');
      this.relayout();
    }
    /** Characters per visual row (0 when not wrapping or not measurable, e.g. the view is hidden). */
    cols() {
      if (!this.wrap) return 0;
      const cw = this.probe.getBoundingClientRect().width / 50;
      const avail = this.ta.clientWidth - 2 * EDITOR_PAD_X;
      return cw > 0 && avail > 0 ? Math.max(1, Math.floor(avail / cw + 1e-6)) : 0;
    }
    /** Width or visibility changed: re-measure the scrollbar and renumber (wrapped lines take several rows). */
    relayout() {
      this.root.style.setProperty('--sbw', `${Math.max(0, this.ta.offsetWidth - this.ta.clientWidth)}px`);
      this.renumber();
      this.sync();
    }
    /** Line numbers: one per logical line; with wrap on, the continuation rows of a long line are left blank so numbers stay level with their text. */
    renumber() {
      const text = this.ta.value, cols = this.cols();
      if (cols) {
        const rows = JSS.editing.wrapRows(text, cols, 2);
        const same = this.rows && this.rows.length === rows.length && rows.every((r, i) => r === this.rows[i]);
        this.rows = rows;
        if (same) return;
        const start = new Array(rows.length);
        const parts = new Array(rows.length);
        let acc = 0;
        for (let i = 0; i < rows.length; i++) { start[i] = acc; acc += rows[i]; parts[i] = String(i + 1) + '\n'.repeat(rows[i] - 1); }
        this.rowStart = start;
        this.gutter.textContent = parts.join('\n');
        this.lines = -1;
        return;
      }
      let n = 1;
      for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
      if (n !== this.lines || this.rows) {
        this.lines = n;
        this.gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
      }
      this.rows = null; this.rowStart = null;
    }
    /** Visual row (0-based) of text position `pos`. */
    visualRow(pos) {
      const value = this.ta.value, line = this.lineOf(pos);
      if (!this.rows) return line - 1;
      const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
      const cols = this.cols() || 1;
      return this.rowStart[line - 1] + Math.floor(JSS.editing.displayWidth(value.slice(lineStart, pos), 2) / cols);
    }
    scrollToLine(line) {
      const row = this.rows ? this.rowStart[Math.min(line, this.rows.length) - 1] : line - 1;
      this.ta.scrollTop = Math.max(0, (row - 3) * LINE_H);
    }
    lineOf(pos) { let n = 1; for (let i = this.ta.value.indexOf('\n'); i !== -1 && i < pos; i = this.ta.value.indexOf('\n', i + 1)) n++; return n; }

    // ------------------------------------------------------------ brackets
    drawBracket() {
      const ta = this.ta, text = ta.value;
      if (text.length > EDITOR_HL_MAX || document.activeElement !== ta || ta.selectionStart !== ta.selectionEnd) { this.brkLayer.replaceChildren(); return; }
      const pair = JSS.editing.bracketPair(text, ta.selectionStart);
      if (!pair) { this.brkLayer.replaceChildren(); return; }
      drawMarks(this.brkLayer, text, [{ start: pair[0], end: pair[0] + 1 }, { start: pair[1], end: pair[1] + 1 }]);
    }

    // ------------------------------------------------------------ keys: Enter, Tab, find
    /** Replace [from,to) with `ins` through the browser's edit stack (keeps native undo), falling back to setRangeText. */
    insert(from, to, ins) {
      const ta = this.ta, prev = document.activeElement;
      // execCommand edits the focused element: with the focus in the Find box the replacement text went into that box
      if (prev !== ta) ta.focus({ preventScroll: true });
      ta.setSelectionRange(from, to);
      if (!(document.execCommand && document.execCommand('insertText', false, ins) && ta.value.slice(from, from + ins.length) === ins)) {
        ta.setRangeText(ins, from, to, 'end');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (prev && prev !== ta && prev.focus) prev.focus({ preventScroll: true });
    }
    onKey(e) {
      const ta = this.ta, mod = e.ctrlKey || e.metaKey;
      if (e.isComposing) return;
      if (mod && !e.altKey && e.key.toLowerCase() === 'f') { e.preventDefault(); this.openFind(); return; }
      if (e.key === 'Escape') { if (this.find.open) { this.closeFind(); e.stopPropagation(); } else this.releaseTab = true; return; }
      if (mod || e.altKey) return;
      const start = ta.selectionStart, end = ta.selectionEnd, value = ta.value;
      if (e.key === 'Enter' && !e.shiftKey && !ta.readOnly) {
        e.preventDefault();
        const r = JSS.editing.enter(value, start, end);
        const ins = r.text.slice(start, r.text.length - (value.length - end));
        this.insert(start, end, ins);
        ta.setSelectionRange(r.caret, r.caret);
        this.drawBracket();
      } else if (e.key === 'Tab' && !ta.readOnly) {
        if (this.releaseTab) { this.releaseTab = false; return; } // Esc then Tab leaves the editor (keyboard users are never trapped)
        e.preventDefault();
        const r = JSS.editing.tab(value, start, end, e.shiftKey);
        const from = value.slice(start, end).includes('\n') || e.shiftKey ? value.lastIndexOf('\n', start - 1) + 1 : start;
        const to = value.slice(start, end).includes('\n') || e.shiftKey ? end : end;
        this.insert(from, to, r.text.slice(from, r.text.length - (value.length - to)));
        ta.setSelectionRange(r.start, r.end);
      }
    }

    // ------------------------------------------------------------ find / replace
    buildFindBar() {
      const f = this.find;
      const term = h('input', { type: 'text', class: 'field', placeholder: 'Find', 'aria-label': 'Find', spellcheck: 'false' });
      const repl = h('input', { type: 'text', class: 'field', placeholder: 'Replace with', 'aria-label': 'Replace with', spellcheck: 'false' });
      const rx = h('input', { type: 'checkbox', 'aria-label': 'Regular expression' });
      const cs = h('input', { type: 'checkbox', 'aria-label': 'Match case' });
      const count = h('span', { class: 'meta', role: 'status' });
      const btn = (text, title, fn) => h('button', { class: 'tb', text, title, onclick: fn });
      this.fb = { term, repl, count };
      this.bar = h('div', { class: 'findbar', hidden: true },
        term, h('label', { class: 'check', title: 'Regular expression' }, rx, '.*'), h('label', { class: 'check', title: 'Match case' }, cs, 'Aa'), count,
        btn('↑', 'Previous match (Shift+Enter)', () => this.step(-1)), btn('↓', 'Next match (Enter)', () => this.step(1)),
        repl, btn('Replace', 'Replace the current match', () => this.replaceCurrent()), btn('All', 'Replace every match', () => this.replaceEvery()),
        btn('✕', 'Close (Esc)', () => this.closeFind()));
      this.root.before(this.bar);
      term.addEventListener('input', () => this.runFind(true));
      rx.addEventListener('change', () => { f.regex = rx.checked; this.runFind(true); });
      cs.addEventListener('change', () => { f.cs = cs.checked; this.runFind(true); });
      for (const el of [term, repl]) el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); if (el === repl) this.replaceCurrent(); else this.step(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeFind(); }
      });
    }
    openFind() {
      const sel = this.ta.value.slice(this.ta.selectionStart, this.ta.selectionEnd);
      this.find.open = true;
      this.bar.hidden = false;
      if (sel && !sel.includes('\n') && sel.length < 200) this.fb.term.value = sel;
      this.fb.term.focus();
      this.fb.term.select();
      this.runFind(true);
      log('debug', 'find-open', { editor: this.name });
    }
    closeFind() {
      this.find.open = false;
      this.bar.hidden = true;
      this.findLayer.replaceChildren();
      this.ta.focus();
    }
    runFind(jump) {
      const f = this.find, text = this.ta.value, termText = this.fb.term.value;
      const r = JSS.find.findAll(text, termText, { regex: f.regex, caseSensitive: f.cs });
      f.matches = r.matches;
      this.fb.term.classList.toggle('bad', Boolean(r.error));
      if (jump || f.idx >= f.matches.length || f.idx < 0) {
        const at = this.ta.selectionStart;
        const i = f.matches.findIndex((m) => m.start >= at);
        f.idx = f.matches.length ? (i === -1 ? 0 : i) : -1;
      }
      this.drawFind(jump && f.idx >= 0);
      this.fb.count.textContent = r.error ? 'invalid regex' : !termText ? '' : f.matches.length ? `${f.idx + 1} / ${f.matches.length}${r.truncated ? '+' : ''}` : 'no matches';
      log('debug', 'find-run', { editor: this.name, termLength: termText.length, matches: f.matches.length, regex: f.regex });
    }
    drawFind(reveal) {
      const f = this.find, text = this.ta.value;
      if (text.length > EDITOR_HL_MAX) this.findLayer.replaceChildren();
      else drawMarks(this.findLayer, text, f.matches.map((m, i) => ({ start: m.start, end: m.end, cls: i === f.idx ? 'cur' : null })));
      if (reveal && f.idx >= 0) {
        const m = f.matches[f.idx];
        this.ta.setSelectionRange(m.start, m.end);
        const top = this.visualRow(m.start) * LINE_H;
        if (top < this.ta.scrollTop || top > this.ta.scrollTop + this.ta.clientHeight - 3 * LINE_H) this.ta.scrollTop = Math.max(0, top - this.ta.clientHeight / 2);
      }
      this.sync();
    }
    step(d) {
      const f = this.find;
      if (!f.matches.length) return;
      f.idx = (f.idx + d + f.matches.length) % f.matches.length;
      this.drawFind(true);
      this.fb.count.textContent = `${f.idx + 1} / ${f.matches.length}`;
    }
    replaceCurrent() {
      const f = this.find;
      if (this.ta.readOnly || f.idx < 0 || !f.matches[f.idx]) return;
      const m = f.matches[f.idx];
      const r = JSS.find.replaceOne(this.ta.value, m, this.fb.term.value, this.fb.repl.value, { regex: f.regex, caseSensitive: f.cs });
      const ins = r.text.slice(m.start, r.caret);
      this.insert(m.start, m.end, ins);
      this.ta.setSelectionRange(r.caret, r.caret);
      this.refresh();
      this.runFind(true);
      log('info', 'find-replace-one', { editor: this.name });
    }
    replaceEvery() {
      const f = this.find;
      if (this.ta.readOnly) return toast('This view is a read-only export. Replace in Raw instead.', 'error');
      const r = JSS.find.replaceAll(this.ta.value, this.fb.term.value, this.fb.repl.value, { regex: f.regex, caseSensitive: f.cs });
      if (!r.count) return;
      this.insert(0, this.ta.value.length, r.text);
      this.refresh();
      this.runFind(true);
      toast(`Replaced ${r.count.toLocaleString()} ${r.count === 1 ? 'match' : 'matches'}${r.truncated ? ' (the first ' + JSS.find.MAX_MATCHES + ')' : ''}`);
      log('info', 'find-replace-all', { editor: this.name, count: r.count });
    }
  }

  // ====================================================================== DOCUMENT PANE (two instances: A and B)
  const trunc = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

  function valueSpan(n, open) {
    switch (n.t) {
      case 'str': {
        const full = JSON.stringify(n.v);
        return h('span', { class: 'val v-str', title: full.length > 300 ? trunc(n.v, 2000) : null, text: trunc(full, 300) });
      }
      case 'num': return h('span', { class: 'val v-num', text: n.raw });
      case 'bool': return h('span', { class: 'val v-bool', text: String(n.v) });
      case 'null': return h('span', { class: 'val v-null', text: n.tag === 'undefined' ? 'undefined' : 'null' });
      default: {
        const count = n.t === 'obj' ? n.entries.length : n.items.length;
        let text = n.t === 'obj' ? `{${count}}` : `[${count}]`;
        if (!open && n.t === 'obj' && count) text += ` { ${n.entries.slice(0, 4).map((e) => e.key).join(', ')}${count > 4 ? ', …' : ''} }`;
        return h('span', { class: 'v-sum', text });
      }
    }
  }
  function badges(n) {
    const out = [];
    if (n.tag && n.tag !== 'documents') out.push(h('span', { class: `badge${n.tag === 'repr' ? ' warn' : ''}`, title: n.tag === 'repr' ? 'Not a literal: kept as text' : null, text: n.tag }));
    if (n.embedded) out.push(h('span', { class: 'badge', title: 'Parsed from a JSON string', text: 'parsed from string' }));
    return out;
  }

  const panes = {};
  let activePane = null;
  let maxSide = null; // pane filling the whole row, or null
  let mobileFocus = null;

  class DocPane {
    constructor(side) {
      this.side = side;
      this.root = $('paneTpl').content.firstElementChild.cloneNode(true);
      this.root.dataset.pane = side;
      this.q('[data-label]').textContent = side.toUpperCase();
      this.input = this.q('[data-input]');
      this.pinput = this.q('[data-pinput]');
      this.rawEd = new Editor(this.q('[data-editor="raw"]'), `${side}:raw`);
      this.prevEd = new Editor(this.q('[data-editor="preview"]'), `${side}:preview`);
      this.rawEd.onCaret = this.prevEd.onCaret = () => updateStatus();
      Object.assign(this, {
        fold: { on: false, folded: new Set(), text: null, info: null }, // the read-only Fold view of the Preview
        rawFold: { enabled: true, folded: new Set(), text: null, info: null },
        docId: newId(), restoreView: null, maxDepth: null, eol: '\n', undo: [], redo: [], selKey: null, // per-document edit history (whole-document snapshots) and the keyboard-selected tree row
        tabs: [null], tab: 0, skipScroll: null, splitSkip: null, renaming: false,
        pvKeep: null, // text typed in the Preview editor; kept as shown (not re-formatted) while it equals the raw text
        pendingEdit: null,
        text: '', res: null, seq: 0, pick: undefined, view: prefs.panes[side].view, depth: prefs.depth,
        expanded: new Set(), collapsed: new Set(), limits: new Map(), term: '', matches: [], matchKeys: new Set(), visible: new Set(),
        idx: -1, curKey: null, filter: false, handle: null, name: 'Untitled', mtime: 0, dirty: false, embedded: 0, nodes: 0,
        query: null, queryOpen: false, repairInfo: null, fmtText: '', onResult: () => {},
      });
      this.rawEd.onText = (text) => this.updateRawFoldInfo(text);
      this.rowInfo = new WeakMap();
      this.rowEls = new Map();
      const conv = h('optgroup', { label: 'Export (read-only)' }, Object.entries(JSS.convert.CONVERTERS).map(([k, c]) => h('option', { value: k, text: c.label })));
      this.q('[data-f-style]').append(conv);
      this.scheduleReload = debounce(() => this.reload({ keepView: this.view === 'split' }), 250); // in Split the tree stays open while you type
      this.runSearchDebounced = debounce(() => this.runSearch(), 200);
      this.bind();
    }
    q(sel) { return this.root.querySelector(sel); }
    qa(sel) { return [...this.root.querySelectorAll(sel)]; }
    get ok() { return Boolean(this.res && this.res.ok); }
    label() { return this.side.toUpperCase(); }

    // ---------------------------------------------------------------- wiring
    bind() {
      this.input.addEventListener('input', () => { this.rawEd.refresh(); this.pick = undefined; this.repairInfo = null; this.dirty = true; this.scheduleReload(); persistSession(); });
      // editing the Preview edits the document: the text as shown becomes the raw text
      this.pinput.addEventListener('input', () => {
        this.input.value = this.pinput.value;
        this.pvKeep = this.pinput.value;
        this.prevEd.refresh(); this.rawEd.refresh();
        this.pick = undefined; this.repairInfo = null; this.dirty = true;
        log('debug', 'preview-edit', { pane: this.side, chars: this.pinput.value.length });
        this.scheduleReload(); persistSession();
      });
      this.root.addEventListener('focusin', () => setActive(this));
      this.root.addEventListener('mousedown', () => setActive(this));
      this.q('[data-views]').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) this.setView(b.dataset.view, true); });
      this.q('[data-tabs]').addEventListener('click', (e) => {
        const close = e.target.closest('[data-close]');
        if (close) { e.stopPropagation(); return this.closeTab(Number(close.dataset.close)); }
        const t = e.target.closest('[data-tab]');
        if (t) this.loadTab(Number(t.dataset.tab));
      });
      this.q('[data-tabs]').addEventListener('dblclick', (e) => {
        const t = e.target.closest('[data-tab]');
        if (t && !e.target.closest('[data-close]')) this.renameTab(Number(t.dataset.tab));
      });
      for (const [el, name] of [[this.input, 'raw'], [this.pinput, 'preview'], [this.q('[data-tree]'), 'tree']]) el.addEventListener('scroll', () => this.onScroll(el, name));
      this.q('[data-tree]').addEventListener('keydown', (e) => this.onTreeKey(e));
      this.root.addEventListener('click', (e) => {
        if (e.target.closest('[data-mobile-tools-toggle]')) { toggleMobileTools(this); return; }
        if (e.target.closest('[data-mobile-tools-close]')) { closeMobileTools(this); return; }
        if (e.target.closest('[data-mobile-focus-exit]')) { exitMobileFocus(); return; }
        if (e.target === this.q('[data-mobile-tools]')) { closeMobileTools(this); return; }
        const b = e.target.closest('[data-act]');
        if (!b) return;
        const actions = {
          open: () => this.open(), paste: () => this.paste(), clear: () => this.clear(),
          save: () => this.save(false), saveas: () => this.save(true), apply: () => this.applyFormat(),
          'copy-raw': () => this.input.value && copyText(this.input.value, 'raw text'),
          'copy-fmt': () => this.fmtText && copyText(this.fmtText, 'formatted output'),
          download: () => this.download(), 'save-fmt': () => this.saveFormatted(),
          'find-raw': () => this.rawEd.openFind(), 'find-preview': () => this.prevEd.openFind(),
          undo: () => this.undoEdit(), redo: () => this.redoEdit(),
          transform: () => showMenu(b, transformDefs(this), ''),
          wrap: () => toggleWrap(),
          outline: () => toggleOutline(),
          'focus-editor': () => enterMobileFocus(this),
          max: () => setMax(maxSide === this.side ? null : this.side),
          'close-pane': () => closePane(this.side),
          fold: () => this.toggleFold(), 'fold-collapse': () => this.foldAll(true), 'fold-expand': () => this.foldAll(false),
          'raw-fold': () => this.toggleRawFold(), 'raw-fold-collapse': () => this.rawFoldAll(true), 'raw-fold-expand': () => this.rawFoldAll(false),
          newtab: () => this.newTab(), recent: () => this.showRecent(b),
          prev: () => this.goToMatch(this.idx - 1), next: () => this.goToMatch(this.idx + 1),
          'expand-all': () => this.act_expand(),
          'collapse-all': () => this.act_collapse(),
          embedded: () => {
            const n = JSS.loader.expandEmbedded(this.res.node);
            toast(`Expanded ${plural(n, 'embedded value')}`);
            this.syncInputFromTree();
          },
        };
        if (actions[b.dataset.act]) actions[b.dataset.act]();
      });
      this.q('[data-fold-view]').addEventListener('click', (e) => {
        const b = e.target.closest('[data-fold]');
        if (!b) return;
        const line = Number(b.dataset.fold);
        if (this.fold.folded.has(line)) this.fold.folded.delete(line); else this.fold.folded.add(line);
        this.drawFold();
      });
      this.q('[data-fold-level]').addEventListener('change', (e) => { if (e.target.value) this.foldAll(true, Number(e.target.value)); });
      this.q('[data-raw-fold-view]').addEventListener('click', (e) => {
        const b = e.target.closest('[data-fold]');
        if (!b) return;
        const line = Number(b.dataset.fold);
        if (this.rawFold.folded.has(line)) this.rawFold.folded.delete(line); else this.rawFold.folded.add(line);
        this.renderRawFold();
      });
      this.q('[data-fold-gutter]').addEventListener('click', (e) => {
        const b = e.target.closest('[data-raw-fold-line]');
        if (!b) return;
        this.rawFold.folded.add(Number(b.dataset.rawFoldLine));
        this.renderRawFold();
      });
      this.q('[data-raw-fold-level]').addEventListener('change', (e) => { if (e.target.value) this.rawFoldAll(true, Number(e.target.value)); });
      this.q('[data-search]').addEventListener('input', () => this.runSearchDebounced());
      this.q('[data-search]').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (this.term) this.goToMatch(this.idx + (e.shiftKey ? -1 : 1)); } });
      this.q('[data-filter]').addEventListener('change', (e) => { this.filter = e.target.checked; this.render(); });
      this.q('[data-query]').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.runQuery(); } });
      this.q('[data-query]').addEventListener('input', (e) => { if (!e.target.value.trim()) this.runQuery(); });
      this.q('[data-depth]').addEventListener('change', (e) => { this.depth = Number(e.target.value); prefs.depth = this.depth; savePrefs(); this.collapsed.clear(); this.expanded.clear(); this.renderTree(); });
      this.q('[data-f-style]').addEventListener('change', (e) => { prefs.outStyle = e.target.value; savePrefs(); formatChanged(); });
      this.q('[data-f-indent]').addEventListener('change', (e) => { prefs.indent = e.target.value; savePrefs(); formatChanged(); });
      this.q('[data-f-sort]').addEventListener('change', (e) => { prefs.sort = e.target.checked; savePrefs(); formatChanged(); });

      const tree = this.q('[data-tree]');
      tree.addEventListener('click', (e) => this.onTreeClick(e));
      tree.addEventListener('dblclick', (e) => this.onTreeDblClick(e));
    }

    act_expand() { this.depth = 99; this.collapsed.clear(); this.expanded.clear(); this.q('[data-depth]').value = '99'; this.renderTree(); }
    act_collapse() { this.depth = 1; this.collapsed.clear(); this.expanded.clear(); this.q('[data-depth]').value = '1'; this.renderTree(); }

    // ---------------------------------------------------------------- loading
    async reload(opts) {
      opts = opts || {};
      const text = this.input.value;
      this.text = text;
      this.rawEd.refresh(); // colours + line numbers also for programmatic changes (open, paste, repair, tree edits)
      const seq = ++this.seq;
      if (!text.trim()) {
        this.res = null; this.nodes = 0; this.embedded = 0;
        this.resetView();
        this.render();
        this.onResult();
        this.applyRestoreView();
        return;
      }
      setStatus('Parsing…');
      const res = await loadText(text, { pick: this.pick });
      if (seq !== this.seq) { log('debug', 'stale-result-dropped', { pane: this.side, seq }); return; }
      setStatus('');
      this.res = res;
      this.nodes = res.ok ? countNodes(res.node) : 0;
      this.maxDepth = res.ok && this.nodes < 500000 ? depthOf(res.node) : null;
      this.embedded = res.ok && text.length < 3000000 ? JSS.loader.findEmbedded(res.node, 200).length : 0;
      if (!opts.keepView) this.resetView(); else if (this.term) this.runSearch(true);
      updateStatusNow();
      this.render();
      this.onResult();
      this.applyRestoreView();
    }

    resetView() {
      this.expanded.clear(); this.collapsed.clear(); this.limits.clear(); this.curKey = null; this.idx = -1;
      this.query = null; this.queryOpen = false;
      this.runSearch(true);
    }

    setFile(f) {
      if (this.input.value.trim()) this.pushBlankTab(); // keep the document that is already here; the file opens in its own tab
      this.input.value = f.text;
      const eol = eolInfo(f.text);
      this.eol = eol.eol;
      if (eol.mixed) { log('warn', 'mixed-eol', { pane: this.side, name: f.name }); toast(`${f.name} mixes CRLF and LF line endings. Save will write every line with ${eol.eol === '\r\n' ? 'CRLF' : 'LF'}.`); }
      if (f.handle) recents.add(f.handle);
      this.setHandle(f.handle || null); this.name = f.name; this.mtime = f.mtime || 0; this.dirty = false; this.pick = undefined; this.repairInfo = null;
      this.reload();
      persistSession();
    }

    // ---------------------------------------------------------------- tabs (several documents per pane)
    snapshot() {
      this.tabs[this.tab] = {
        id: this.docId, text: this.input.value, name: this.name, view: this.view, eol: this.eol, handle: this.handle, mtime: this.mtime, dirty: this.dirty, undo: this.undo, redo: this.redo,
        sel: [this.input.selectionStart, this.input.selectionEnd], scroll: this.activeScroller().scrollTop, // caret and scroll position come back with the tab
      };
    }
    applyDoc(d) {
      this.input.value = d.text; this.name = d.name; this.eol = d.eol === '\r\n' ? '\r\n' : '\n'; this.handle = d.handle; this.mtime = d.mtime; this.dirty = d.dirty;
      this.docId = d.id || newId();
      this.restoreView = d.sel || d.scroll ? { sel: d.sel, scroll: d.scroll } : null;
      this.undo = d.undo; this.redo = d.redo;
      // every tab keeps its own view: switching tabs switches Raw / Preview / Tree with it
      this.view = VIEWS.includes(d.view) ? d.view : 'raw';
      prefs.panes[this.side].view = this.view;
      this.pick = undefined; this.repairInfo = null; this.pvKeep = null; this.selKey = null;
    }
    blankDoc() { return { id: newId(), text: '', name: this.nextUntitled(), view: 'raw', eol: '\n', handle: null, mtime: 0, dirty: false, undo: [], redo: [] }; }
    /** Links (or unlinks) this document to a file on disk, remembered across reloads. */
    setHandle(handle) {
      this.handle = handle || null;
      if (handle) handleStore.put(this.docId, handle); else handleStore.remove(this.docId);
    }
    /** After a reload() has rendered: put back the caret and scroll position that came with the tab. */
    applyRestoreView() {
      const r = this.restoreView;
      if (!r) return;
      this.restoreView = null;
      const n = this.input.value.length;
      try { if (r.sel) this.input.setSelectionRange(Math.min(r.sel[0], n), Math.min(r.sel[1], n)); } catch (err) { log('debug', 'restore-selection-skipped', { error: String(err) }); }
      const sc = this.activeScroller();
      if (sc) sc.scrollTop = r.scroll || 0;
    }
    /** 'Untitled' for the first, then 'Untitled 2', 'Untitled 3'… (the lowest number not in use in this pane). */
    nextUntitled() {
      const used = new Set(this.tabs.map((d, i) => (i === this.tab ? this.name : d && d.name)));
      if (!used.has('Untitled')) return 'Untitled';
      for (let n = 2; ; n++) if (!used.has(`Untitled ${n}`)) return `Untitled ${n}`;
    }
    /** Inline rename of tab `i` (double-click the tab, or the palette). A tab linked to a file on disk is detached from it. */
    renameTab(i) {
      const strip = this.q('[data-tabs]');
      const btn = strip.querySelector(`[data-tab="${i}"]`);
      if (!btn || this.renaming) return;
      if (i !== this.tab) this.loadTab(i);
      const cur = this.q(`[data-tab="${i}"]`);
      const input = h('input', { class: 'field tab-edit', value: this.name, 'aria-label': 'Document name', maxlength: '80', size: String(Math.max(8, Math.min(30, this.name.length + 2))) });
      this.renaming = true;
      cur.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (commit) => {
        if (done) return;
        done = true;
        this.renaming = false;
        const name = input.value.trim().replace(/[\\/\u0000-\u001f]/g, '-');
        if (commit && name && name !== this.name) {
          if (this.handle && !confirm(`"${this.name}" is linked to a file on disk. Renaming detaches this tab from it: Save will ask where to save "${name}".\n\nContinue?`)) { this.renderTabs(); return; }
          log('info', 'tab-rename', { pane: this.side, detached: Boolean(this.handle) });
          this.name = name;
          if (this.handle) { this.setHandle(null); this.mtime = 0; }
          this.dirty = false;
          persistSession();
        }
        this.render();
      };
      input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
      input.addEventListener('blur', () => finish(true));
    }
    /** Adds an empty document and makes it current, without re-parsing (the caller fills it in). */
    pushBlankTab() {
      this.snapshot();
      this.tabs.push(this.blankDoc());
      this.tab = this.tabs.length - 1;
      this.applyDoc(this.tabs[this.tab]);
      log('info', 'tab-new', { pane: this.side, tabs: this.tabs.length });
    }
    newTab() { this.pushBlankTab(); this.reload(); persistSession(); if (this.view === 'raw') this.input.focus(); }
    loadTab(i) {
      if (i === this.tab || !this.tabs[i]) return;
      this.snapshot();
      this.tab = i;
      this.applyDoc(this.tabs[i]);
      log('debug', 'tab-switch', { pane: this.side, tab: i });
      this.reload();
      persistSession();
    }
    closeTab(i) {
      if (!this.tabs[i]) return;
      const d = i === this.tab ? { name: this.name, handle: this.handle, dirty: this.dirty } : this.tabs[i];
      if (d.dirty && d.handle && !confirm(`"${d.name}" has unsaved changes. Close it anyway?`)) return;
      handleStore.remove(i === this.tab ? this.docId : this.tabs[i].id);
      this.snapshot();
      this.tabs.splice(i, 1);
      if (!this.tabs.length) this.tabs.push(this.blankDoc());
      this.tab = Math.min(i < this.tab ? this.tab - 1 : this.tab, this.tabs.length - 1);
      log('info', 'tab-close', { pane: this.side, tabs: this.tabs.length });
      this.applyDoc(this.tabs[this.tab]);
      this.reload();
      persistSession();
    }
    stepTab(d) { if (this.tabs.length > 1) this.loadTab((this.tab + d + this.tabs.length) % this.tabs.length); }
    renderTabs() {
      if (this.renaming) return; // keep the name box alive while it is open
      const strip = this.q('[data-tabs]');
      strip.replaceChildren();
      this.tabs.forEach((doc, i) => {
        const cur = i === this.tab;
        const name = cur ? this.name : doc.name;
        const dirty = cur ? this.dirty && this.handle : doc.dirty && doc.handle;
        strip.append(h('button', { class: `tab${cur ? ' active' : ''}`, role: 'tab', 'aria-selected': String(cur), 'data-tab': String(i), title: `${name} (double-click to rename)` },
          trunc(name, 22) + (dirty ? ' ●' : ''), h('span', { class: 'x', 'data-close': String(i), title: 'Close', 'aria-label': `Close ${name}`, text: '×' })));
      });
      strip.append(h('button', { class: 'tab-add', 'data-act': 'newtab', title: 'New document in this pane', 'aria-label': 'New document', text: '+' }));
    }

    async showRecent(anchor) {
      const list = await recents.list();
      const items = list.map((e) => ({ label: e.name, title: 'Open in a new tab', run: () => this.openRecent(e) }));
      if (!list.length) items.push({ note: true, label: 'No recent files yet. Files you open or save appear here.' });
      if (list.length) items.push({ label: 'Clear recent files', run: () => recents.clear() });
      items.push({ sep: true }, { label: SHARED_ORIGIN ? 'Keep my documents between visits: not available here' : `Keep my documents between visits: ${prefs.keepDocs ? 'on' : 'off'}`, title: 'Stores the text of your open documents in this browser so they are back when you reopen the studio', run: () => setKeepDocs(!prefs.keepDocs) });
      showMenu(anchor, items, '');
    }
    async openRecent(entry) {
      try {
        if (!(await ensurePermission(entry.handle, 'read'))) return toast('Read permission was denied.', 'error');
        const f = await readTextFile(await entry.handle.getFile());
        log('info', 'recent-open', { pane: this.side, bytes: f.text.length });
        this.setFile(Object.assign({ handle: entry.handle }, f));
      } catch (err) {
        log('error', 'recent-open-failed', { pane: this.side, error: String(err) });
        toast(`Could not open ${entry.name}: ${err.message || err}`, 'error');
      }
    }

    // ---------------------------------------------------------------- edit history (undo / redo of whole-document edits)
    pushHistory() {
      const cur = this.input.value;
      if (this.undo[this.undo.length - 1] !== cur) this.undo.push(cur);
      if (this.undo.length > 100) this.undo.shift();
      this.redo.length = 0;
    }
    restoreText(text, what) {
      this.input.value = text;
      this.repairInfo = null; this.dirty = true; this.pick = undefined;
      log('info', what, { pane: this.side, undo: this.undo.length, redo: this.redo.length });
      this.reload({ keepView: true });
      persistSession();
    }
    undoEdit() {
      if (!this.undo.length) return toast('Nothing to undo in this document.');
      this.redo.push(this.input.value);
      this.restoreText(this.undo.pop(), 'history-undo');
    }
    redoEdit() {
      if (!this.redo.length) return toast('Nothing to redo.');
      this.undo.push(this.input.value);
      this.restoreText(this.redo.pop(), 'history-redo');
    }

    // ---------------------------------------------------------------- synced scrolling
    activeScroller() { return this.view === 'raw' || this.view === 'split' ? this.input : this.view === 'preview' ? this.pinput : this.q('[data-tree]'); }
    /** Split view: keep Raw and Tree at the same relative position (proportional; rows and lines do not map one to one). */
    onScroll(el, name) {
      if (this.splitSkip === el) { this.splitSkip = null; return; }
      if (this.view === 'split' && (name === 'raw' || name === 'tree')) {
        const to = name === 'raw' ? this.q('[data-tree]') : this.input;
        const max = el.scrollHeight - el.clientHeight, tmax = to.scrollHeight - to.clientHeight;
        const target = max > 0 ? Math.round((el.scrollTop / max) * Math.max(0, tmax)) : 0;
        if (Math.abs(to.scrollTop - target) > 1) { this.splitSkip = to; to.scrollTop = target; }
        return;
      }
      if (this.skipScroll === el) { this.skipScroll = null; return; }
      if (!prefs.syncScroll || this.view !== name) return;
      for (const other of orderedPanes()) {
        if (other === this) continue;
        const target = other.activeScroller();
        const t0 = target.scrollTop, l0 = target.scrollLeft;
        if (t0 === el.scrollTop && l0 === el.scrollLeft) continue;
        target.scrollTop = el.scrollTop; target.scrollLeft = el.scrollLeft;
        // a scroll event only follows when the position really changed; that echo must not bounce back
        if (target.scrollTop !== t0 || target.scrollLeft !== l0) other.skipScroll = target;
      }
    }

    setView(view, byUser) {
      this.view = view;
      this.pvKeep = null; // entering a view shows the freshly formatted text
      prefs.panes[this.side].view = view;
      if (byUser) prefs.panes[this.side].picked = true;
      savePrefs();
      this.render();
    }

    // ---------------------------------------------------------------- rendering
    converter() { return JSS.convert.CONVERTERS[prefs.outStyle] || null; }
    outputStyle() {
      if (prefs.outStyle !== 'auto' && !this.converter()) return prefs.outStyle;
      const f = this.res && this.res.format;
      return f === 'python' ? 'python' : f === 'javascript' || f === 'json5' ? 'js' : 'json';
    }
    indentOpt() { return prefs.indent === 'tab' ? 'tab' : Number(prefs.indent); }
    formattedOut() { return serialize(this.res.node, { style: this.outputStyle(), indent: this.indentOpt(), sortKeys: prefs.sort, nonFinite: 'keep' }); }

    render() {
      const ok = this.ok;
      const info = this.q('[data-info]');
      info.replaceChildren();
      if (this.repairInfo) {
        info.append(h('div', { class: 'info' }, h('div', { class: 'note-repair' },
          h('strong', { text: 'Repaired: ' }), this.repairInfo.changes.join('; '), ' ',
          h('button', { class: 'tb', text: 'Undo', onclick: () => this.undoRepair() }))));
      }
      if (this.res) {
        info.append(resultInfo(this.res, {
          goTo: (pos) => {
            if (this.view !== 'split') this.setView('raw', true);
            this.input.focus(); this.input.setSelectionRange(pos, pos);
            this.rawEd.scrollToLine(this.input.value.slice(0, pos).split('\n').length);
          },
          repair: () => this.doRepair(),
          pick: (i) => { this.pick = i; this.reload(); },
        }));
      }
      this.q('[data-name]').textContent = this.name + (this.dirty && this.handle ? ' ●' : '');
      this.qa('[data-views] button').forEach((b) => b.classList.toggle('active', b.dataset.view === this.view));
      const split = this.view === 'split', treeShown = this.view === 'tree' || split;
      this.q('.pane-body').toggleAttribute('data-split', split);
      this.q('[data-view-raw]').hidden = !(this.view === 'raw' || split);
      this.q('[data-view-preview]').hidden = this.view !== 'preview';
      this.q('[data-view-tree]').hidden = !treeShown;
      const meta = this.text ? `${fmtBytes(this.text.length)}${ok ? ` · ${plural(this.nodes, 'node')}` : ''}` : '';
      this.q('[data-meta-raw]').textContent = meta;
      this.q('[data-meta-tree]').textContent = meta;
      const emb = this.q('[data-act="embedded"]');
      emb.hidden = !ok || this.embedded === 0;
      emb.textContent = `Expand embedded JSON (${this.embedded}${this.embedded >= 200 ? '+' : ''})`;
      this.q('[data-act="apply"]').disabled = !ok;
      this.q('[data-act="save"]').disabled = !this.text;
      this.q('[data-act="saveas"]').disabled = !this.text;
      this.qa('[data-view-preview] .toolbar2 button, [data-view-preview] .toolbar2 select, [data-view-preview] .toolbar2 input').forEach((c) => { c.disabled = !ok; });
      this.qa('[data-tree-bar] button, [data-tree-bar] input, [data-tree-bar] select').forEach((c) => { if (c !== emb) c.disabled = !ok; });
      this.qa('[data-act="transform"]').forEach((c) => { c.disabled = !ok; });
      this.q('[data-act="undo"]').disabled = !ok || !this.undo.length;
      this.q('[data-act="redo"]').disabled = !ok || !this.redo.length;
      this.q('[data-act="max"]').setAttribute('aria-pressed', String(maxSide === this.side));
      this.renderTabs();
      updateStatus();
      if (treeShown) { if (this.queryOpen) this.renderQuery(); else this.renderTree(); } else if (this.view === 'preview') this.renderPreview();
      this.renderOutline();
      this.q('[data-act="outline"]').setAttribute('aria-pressed', String(prefs.outline));
      if (this.view === 'raw' || split) { this.renderRawFold(); this.rawEd.sync(); }
      syncMobileTools(this);
    }

    refreshPreview() { if (this.view === 'preview') this.renderPreview(); }

    // ---------------------------------------------------------------- Raw folding
    updateRawFoldInfo(text) {
      if (text !== this.rawFold.text) {
        this.rawFold.text = text;
        this.rawFold.info = JSS.folding.foldRanges(text);
        this.rawFold.folded.clear();
      }
      this.renderRawFold();
    }
    renderRawFold() {
      const collapsed = this.rawFold.folded.size > 0;
      this.q('[data-editor="raw"]').hidden = collapsed;
      this.q('[data-raw-fold-view]').hidden = !collapsed;
      this.q('[data-act="raw-fold"]').setAttribute('aria-pressed', String(this.rawFold.enabled));
      this.q('[data-act="find-raw"]').disabled = collapsed;
      this.rawEd.setFoldRanges(this.rawFold.info ? this.rawFold.info.ranges : new Map(), this.rawFold.enabled && !collapsed);
      if (collapsed) this.drawRawFold();
    }
    drawRawFold() {
      const view = this.q('[data-raw-fold-view]');
      const keep = view.scrollTop;
      const { info, folded } = this.rawFold;
      const rows = JSS.folding.visibleRows(info.lines.length, folded, info.ranges);
      const CAP = 20000;
      const frag = document.createDocumentFragment();
      for (const r of rows.slice(0, CAP)) {
        const range = info.ranges.get(r.line);
        const text = h('span', { class: 'fl-t' });
        text.append(highlightFragment(info.lines[r.line], r.folded ? range.depth - 1 : info.lineDepths[r.line]));
        if (r.folded) text.append(foldSummaryButton(info, r.line, range), highlightFragment(info.lines[r.end].trim(), range.depth));
        frag.append(h('div', { class: 'fl', role: 'treeitem', 'aria-expanded': range ? String(!r.folded) : null },
          h('span', { class: 'fl-n', text: String(r.line + 1) }),
          range ? h('button', { class: 'fold-arrow', type: 'button', 'data-fold': String(r.line), 'aria-label': `${r.folded ? 'Expand' : 'Collapse'} the block starting on line ${r.line + 1}`, title: r.folded ? 'Expand this block' : 'Collapse this block', text: r.folded ? '▸' : '▾' }) : h('span', { class: 'fold-sp' }),
          text));
      }
      if (rows.length > CAP) frag.append(h('div', { class: 'notice', text: `Showing the first ${CAP.toLocaleString()} lines. Collapse blocks to see the rest.` }));
      view.replaceChildren(frag);
      view.scrollTop = keep;
    }
    toggleRawFold() {
      this.rawFold.enabled = !this.rawFold.enabled;
      if (!this.rawFold.enabled) this.rawFold.folded.clear();
      this.renderRawFold();
    }
    rawFoldAll(collapse, level) {
      if (this.input.value !== this.rawFold.text) this.updateRawFoldInfo(this.input.value);
      const ranges = this.rawFold.info && this.rawFold.info.ranges;
      if (!ranges || !ranges.size) return toast('Nothing to fold: this text has no multi-line blocks.', 'error');
      this.rawFold.enabled = true;
      this.rawFold.folded = level ? JSS.folding.collapseToLevel(ranges, level) : collapse ? new Set(ranges.keys()) : new Set();
      this.renderRawFold();
    }

    // ---------------------------------------------------------------- fold view (collapse any block of the formatted preview; read-only)
    /** Shows the foldable view instead of the editable text when Fold is on (and the document is valid). */
    renderFold() {
      const on = this.fold.on && this.ok;
      this.q('[data-editor="preview"]').hidden = on;
      this.q('[data-fold-view]').hidden = !on;
      this.q('[data-act="fold"]').setAttribute('aria-pressed', String(on));
      for (const sel of ['[data-act="fold-collapse"]', '[data-act="fold-expand"]', '[data-fold-level]']) this.q(sel).hidden = !on;
      this.q('[data-act="find-preview"]').disabled = !this.ok || on;
      if (!on) return;
      const text = this.pinput.value;
      if (text !== this.fold.text) { this.fold.text = text; this.fold.folded = new Set(); this.fold.info = JSS.folding.foldRanges(text); } // other text: other lines, start open
      this.drawFold();
    }
    drawFold() {
      const view = this.q('[data-fold-view]'), { info, folded } = this.fold;
      const keep = view.scrollTop;
      const rows = JSS.folding.visibleRows(info.lines.length, folded, info.ranges);
      const CAP = 20000;
      const frag = document.createDocumentFragment();
      for (const r of rows.slice(0, CAP)) {
        const range = info.ranges.get(r.line);
        const text = h('span', { class: 'fl-t' });
        text.append(highlightFragment(info.lines[r.line], r.folded ? range.depth - 1 : info.lineDepths[r.line]));
        if (r.folded) {
          text.append(foldSummaryButton(info, r.line, range), highlightFragment(info.lines[r.end].trim(), range.depth));
        }
        frag.append(h('div', { class: 'fl', role: 'treeitem', 'aria-expanded': range ? String(!r.folded) : null },
          h('span', { class: 'fl-n', text: String(r.line + 1) }),
          range ? h('button', { class: 'fold-arrow', type: 'button', 'data-fold': String(r.line), 'aria-label': `${r.folded ? 'Expand' : 'Collapse'} the block starting on line ${r.line + 1}`, title: r.folded ? 'Expand this block' : 'Collapse this block', text: r.folded ? '▸' : '▾' }) : h('span', { class: 'fold-sp' }),
          text));
      }
      if (rows.length > CAP) frag.append(h('div', { class: 'notice', text: `Showing the first ${CAP.toLocaleString()} lines. Collapse blocks to see the rest, or use Copy / Download for the full text.` }));
      view.replaceChildren(frag);
      view.scrollTop = keep;
      this.q('[data-f-note]').textContent = `Fold view, read-only: ${folded.size ? plural(folded.size, 'block') + ' collapsed' : 'all blocks open'}. Click Fold again to edit.`;
    }
    toggleFold() {
      if (!this.ok) return toast('Fix the error shown above first: folding needs a valid document.', 'error');
      if (!this.fold.on && !JSS.folding.foldRanges(this.pinput.value).ranges.size) return toast('Nothing to fold: this text has no multi-line blocks. Choose a pretty-printed format (not Minified, YAML or CSV).');
      this.fold.on = !this.fold.on;
      log('info', 'fold-view', { pane: this.side, on: this.fold.on });
      this.renderFold();
    }
    /** Collapse (or expand) every block, or keep `level` levels open. */
    foldAll(collapse, level) {
      if (!this.fold.on || !this.fold.info) return;
      const { ranges } = this.fold.info;
      this.fold.folded = level ? JSS.folding.collapseToLevel(ranges, level) : collapse ? new Set(ranges.keys()) : new Set();
      this.drawFold();
    }

    renderPreview() { this.renderPreviewText(); this.renderFold(); }

    renderPreviewText() {
      this.q('[data-f-style]').value = prefs.outStyle; this.q('[data-f-indent]').value = prefs.indent; this.q('[data-f-sort]').checked = prefs.sort;
      const ta = this.pinput;
      const conv = this.converter();
      ta.readOnly = Boolean(conv && this.ok);
      this.q('[data-f-indent]').disabled = !this.ok || Boolean(conv);
      this.q('[data-f-sort]').disabled = !this.ok || Boolean(conv);
      const typed = !conv && this.pvKeep !== null && this.pvKeep === this.input.value; // the user is editing here: do not re-format under the caret
      if (!this.ok) {
        // nothing to format: show the raw text so it can be fixed right here (the error is listed above)
        if (!typed) ta.value = this.input.value;
        this.fmtText = ''; this.q('[data-f-note]').textContent = '';
        this.prevEd.refresh();
        return;
      }
      if (conv) {
        ta.value = conv.run(this.res.node);
        this.fmtText = ta.value;
        this.prevEd.refresh();
        this.q('[data-f-note]').textContent = 'Read-only export: pick a JSON, Python or JavaScript format to edit';
        return;
      }
      const out = this.formattedOut();
      if (!typed) ta.value = out.text;
      this.fmtText = ta.value;
      this.prevEd.refresh();
      this.q('[data-f-note]').textContent = out.warnings.join(' · ');
    }

    // ---------------------------------------------------------------- outline (top-level structure, click to jump)
    renderOutline() {
      const box = this.q('[data-outline]');
      const show = prefs.outline && this.ok && (this.view === 'tree' || this.view === 'split');
      box.hidden = !show;
      if (!show) return;
      box.replaceChildren(h('div', { class: 'outline-title', text: 'Outline' }));
      const frag = document.createDocumentFragment();
      const meta = (n) => (n.t === 'obj' || n.t === 'arr' ? JSS.ast.describe(n) : n.t === 'str' ? trunc(JSON.stringify(n.v), 16) : n.t === 'num' ? n.raw : n.t === 'bool' ? String(n.v) : 'null');
      const item = (path, key, n, depth) => frag.append(h('button', { class: 'ol-item', style: `padding-left:${10 + depth * 14}px`, title: pathToString(path, { root: true }), onclick: () => this.reveal(path) },
        h('span', { class: 'ol-key', text: typeof key === 'number' ? `[${key}]` : trunc(String(key), 28) }), h('span', { class: 'ol-meta', text: meta(n) })));
      const LIMIT = 300, SUB = 12;
      const top = children(this.res.node);
      top.slice(0, LIMIT).forEach(([k, v]) => {
        item([k], k, v, 0);
        if (v.t === 'obj' || v.t === 'arr') {
          const kids = children(v);
          kids.slice(0, SUB).forEach(([k2, v2]) => item([k, k2], k2, v2, 1));
          if (kids.length > SUB) frag.append(h('div', { class: 'ol-more', style: 'padding-left:24px', text: `… ${kids.length - SUB} more` }));
        }
      });
      if (top.length > LIMIT) frag.append(h('div', { class: 'ol-more', text: `… ${(top.length - LIMIT).toLocaleString()} more at the top level` }));
      if (!top.length) frag.append(h('div', { class: 'ol-more', text: this.res.node.t === 'obj' || this.res.node.t === 'arr' ? 'Empty' : 'A single value' }));
      box.append(frag);
    }

    // ---------------------------------------------------------------- tree
    isOpen(pk, depth) { return this.collapsed.has(pk) ? false : this.expanded.has(pk) ? true : depth < this.depth; }

    renderNode(parent, node, path, kinfo, depth, ctx) {
      if (ctx.budget <= 0) { ctx.over = true; return; }
      const pk = pathKey(path);
      if (this.filter && this.term && !this.visible.has(pk)) return;
      ctx.budget--;
      const container = node.t === 'obj' || node.t === 'arr';
      const open = container && this.isOpen(pk, depth);
      const row = h('div', { class: 'row', style: `padding-left:${GUTTER_PX + depth * 16}px` });
      row.dataset.pk = pk;
      if (this.matchKeys.has(pk)) row.classList.add('match');
      if (this.curKey === pk) row.classList.add('current');
      if (this.selKey === pk) row.classList.add('sel');
      row.append(h('span', { class: `caret${container ? '' : ' leaf'}`, text: container ? (open ? '▾' : '▸') : '' }));
      if (kinfo) {
        const label = kinfo.idx ? String(kinfo.text) : (kinfo.keyType === 'num' || kinfo.keyType === 'tuple' ? kinfo.text : JSON.stringify(trunc(kinfo.text, 120)));
        row.append(h('span', { class: `k${kinfo.idx ? ' idx' : ''}`, text: label }), h('span', { class: 'colon', text: ':' }));
      }
      row.append(valueSpan(node, open), ...badges(node));
      row.append(h('span', { class: 'acts' },
        h('button', { 'data-act': 'path', title: 'Copy path', text: 'path' }),
        h('button', { 'data-act': 'copy', title: container ? 'Copy this subtree as JSON' : 'Copy value', text: 'copy' }),
        container ? h('button', { 'data-act': 'add', title: node.t === 'obj' ? 'Add a key' : 'Append an item', text: '+ add' }) : h('button', { 'data-act': 'edit', title: 'Edit this value (or double-click it)', text: 'edit' }),
        kinfo ? h('button', { 'data-act': 'delete', class: 'danger', title: 'Delete this entry', text: 'delete' }) : null));
      parent.append(row);
      this.rowInfo.set(row, { node, path, parent: kinfo && kinfo.parent, index: kinfo && kinfo.index });
      this.rowEls.set(pk, row);
      if (open) this.renderChildren(parent, node, path, depth + 1, ctx, pk);
    }

    renderChildren(parent, node, path, depth, ctx, pk) {
      const list = children(node);
      const limit = this.limits.get(pk) || 200;
      const filtering = this.filter && this.term;
      let shown = 0, i = 0;
      for (; i < list.length; i++) {
        if (!filtering && shown >= limit) break;
        const [k, v] = list[i];
        const before = ctx.budget;
        this.renderNode(parent, v, path.concat(k), {
          text: k, idx: node.t === 'arr', keyType: node.t === 'obj' ? node.entries[i].keyType : undefined, parent: node, index: i,
        }, depth, ctx);
        if (ctx.budget !== before) shown++;
        if (ctx.budget <= 0) return;
      }
      if (!filtering && i < list.length) {
        const more = h('div', { class: 'more-row', style: `padding-left:${GUTTER_PX + depth * 16 + 18}px`, text: `… ${(list.length - i).toLocaleString()} more (click to show ${Math.min(200, list.length - i)} more)` });
        more.addEventListener('click', () => { this.limits.set(pk, limit + 200); this.renderTree(); });
        parent.append(more);
      }
    }

    renderTree() {
      const tree = this.q('[data-tree]');
      this.q('[data-query-box]').hidden = true;
      tree.hidden = false;
      this.rowEls.clear();
      tree.replaceChildren();
      if (!this.res) { tree.append(h('div', { class: 'empty', text: 'Nothing here yet. Use Open or Paste above, or type in Raw or Preview.' })); return; }
      if (!this.res.ok) { tree.append(h('div', { class: 'empty', text: 'Fix the error shown above to see the tree.' })); return; }
      const ctx = { budget: TREE_BUDGET, over: false };
      const frag = document.createDocumentFragment();
      const t0 = performance.now();
      this.renderNode(frag, this.res.node, [], null, 0, ctx);
      tree.append(frag);
      if (ctx.over) tree.append(h('div', { class: 'notice', text: `Showing the first ${TREE_BUDGET.toLocaleString()} rows to keep the page responsive. Collapse branches, lower the depth, or use search / JSONPath to reach the rest.` }));
      log('debug', 'tree-rendered', { pane: this.side, rows: TREE_BUDGET - ctx.budget, ms: Math.round(performance.now() - t0) });
      if (this.pendingEdit) { // a row was just added: open its key (objects) or value (arrays) for typing
        const { pk, what } = this.pendingEdit;
        this.pendingEdit = null;
        const row = this.rowEls.get(pk);
        const span = row && row.querySelector(what === 'key' ? '.k' : '.val');
        if (span) { row.scrollIntoView({ block: 'center' }); (what === 'key' ? this.editKey : this.editValue).call(this, row, span); }
      }
    }

    onTreeClick(e) {
      const row = e.target.closest('.row');
      if (e.target.closest('.more-row') || !row) return;
      const info = this.rowInfo.get(row);
      if (!info) return;
      this.setSel(row.dataset.pk, false);
      const act = e.target.closest('[data-act]');
      if (act) {
        if (act.dataset.act === 'path') copyText(pathToString(info.path), 'path');
        else if (act.dataset.act === 'copy') copyText(serialize(info.node, { style: 'json', indent: 2 }).text, info.node.t === 'obj' || info.node.t === 'arr' ? 'subtree' : 'value');
        else if (act.dataset.act === 'edit') { const span = row.querySelector('.val'); if (span) this.editValue(row, span); }
        else if (act.dataset.act === 'add') this.addChild(info);
        else if (act.dataset.act === 'delete') this.deleteEntry(info);
        return;
      }
      if (e.target.closest('input')) return;
      if (info.node.t === 'obj' || info.node.t === 'arr') {
        const pk = row.dataset.pk;
        if (this.isOpen(pk, info.path.length)) { this.collapsed.add(pk); this.expanded.delete(pk); } else { this.expanded.add(pk); this.collapsed.delete(pk); }
        this.renderTree();
      }
    }

    setSel(pk, scroll) {
      const prev = this.rowEls.get(this.selKey);
      if (prev) prev.classList.remove('sel');
      this.selKey = pk;
      const row = this.rowEls.get(pk);
      if (row) { row.classList.add('sel'); if (scroll) row.scrollIntoView({ block: 'nearest' }); }
      updateStatus();
    }

    toggleRow(pk, open, depth) {
      if (open === this.isOpen(pk, depth)) return;
      if (open) { this.expanded.add(pk); this.collapsed.delete(pk); } else { this.collapsed.add(pk); this.expanded.delete(pk); }
      this.renderTree();
    }

    /** Keyboard control of the tree: arrows move / fold, Enter edits or folds, F2 renames a key, Delete removes, Ctrl+Z undoes. */
    onTreeKey(e) {
      if (e.target.closest('input')) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && e.key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? this.redoEdit() : this.undoEdit(); }
      if (mod && !e.altKey && e.key.toLowerCase() === 'y') { e.preventDefault(); return this.redoEdit(); }
      if (mod || e.altKey || !this.ok) return;
      const rows = [...this.q('[data-tree]').querySelectorAll('.row')];
      if (!rows.length) return;
      let i = rows.findIndex((r) => r.dataset.pk === this.selKey);
      const select = (j) => { const r = rows[Math.max(0, Math.min(rows.length - 1, j))]; this.setSel(r.dataset.pk, true); };
      const row = i >= 0 ? rows[i] : null;
      const info = row && this.rowInfo.get(row);
      const container = info && (info.node.t === 'obj' || info.node.t === 'arr');
      const open = container && this.isOpen(row.dataset.pk, info.path.length);
      switch (e.key) {
        case 'ArrowDown': e.preventDefault(); select(i < 0 ? 0 : i + 1); break;
        case 'ArrowUp': e.preventDefault(); select(i < 0 ? 0 : i - 1); break;
        case 'Home': e.preventDefault(); select(0); break;
        case 'End': e.preventDefault(); select(rows.length - 1); break;
        case 'ArrowRight':
          e.preventDefault();
          if (!container) break;
          if (!open) this.toggleRow(row.dataset.pk, true, info.path.length); else select(i + 1);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (!info) break;
          if (open) this.toggleRow(row.dataset.pk, false, info.path.length);
          else if (info.path.length) this.setSel(pathKey(info.path.slice(0, -1)), true);
          break;
        case 'Enter': case ' ':
          e.preventDefault();
          if (!info) break;
          if (container) this.toggleRow(row.dataset.pk, !open, info.path.length);
          else if (e.key === 'Enter') { const span = row.querySelector('.val'); if (span) this.editValue(row, span); }
          break;
        case 'F2': { e.preventDefault(); const k = row && row.querySelector('.k'); if (k) this.editKey(row, k); break; }
        case 'Delete': case 'Backspace':
          if (info && info.parent) { e.preventDefault(); this.selKey = pathKey(info.path.slice(0, -1)); this.deleteEntry(info); }
          break;
        default: return;
      }
    }

    onTreeDblClick(e) {
      const row = e.target.closest('.row');
      if (!row || !this.rowInfo.get(row)) return;
      const val = e.target.closest('.val');
      if (val) return this.editValue(row, val);
      const key = e.target.closest('.k');
      if (key) this.editKey(row, key);
    }

    /** Replaces `span` with a text box; Enter commits, Escape or leaving the box cancels. */
    inlineEdit(span, initial, label, commit) {
      const input = h('input', { class: 'edit', value: initial, 'aria-label': label });
      span.replaceWith(input);
      input.focus();
      input.select();
      let finished = false;
      const finish = (ok) => {
        if (finished) return;
        finished = true;
        if (ok) commit(input.value); else this.renderTree();
      };
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); } else if (ev.key === 'Escape') finish(false);
      });
      input.addEventListener('blur', () => finish(false));
    }

    editValue(row, span) {
      const info = this.rowInfo.get(row);
      const n = info && info.node;
      if (!n || n.t === 'obj' || n.t === 'arr') return;
      const initial = n.t === 'str' ? JSON.stringify(n.v) : n.t === 'num' ? n.raw : n.t === 'bool' ? String(n.v) : 'null';
      this.inlineEdit(span, initial, 'Edit value', (text) => this.commitEdit(n, text));
    }

    /** Rename an object key (array indexes cannot be renamed). */
    editKey(row, span) {
      const info = this.rowInfo.get(row);
      if (!info || !info.parent || info.parent.t !== 'obj') return;
      const entry = info.parent.entries[info.index];
      this.inlineEdit(span, entry.key, 'Edit key', (text) => this.commitKey(info.parent, entry, text));
    }

    commitEdit(node, text) {
      const p = JSS.parser.tryParse(text.trim());
      const repl = p.ok && !(p.node.t === 'str' && p.node.tag === 'repr') ? p.node : JSS.ast.N.str(text);
      for (const k of Object.keys(node)) delete node[k];
      Object.assign(node, repl);
      log('info', 'tree-edit', { pane: this.side, newType: repl.t });
      this.syncInputFromTree();
    }

    commitKey(parent, entry, text) {
      if (text === entry.key) return this.renderTree();
      if (parent.entries.some((e) => e !== entry && e.key === text)) {
        toast(`The key "${trunc(text, 60)}" already exists in this object.`, 'error');
        log('warn', 'tree-rename-duplicate', { pane: this.side });
        return this.renderTree();
      }
      entry.key = text;
      delete entry.keyType; delete entry.keyRaw; // the new key is plain text
      log('info', 'tree-rename-key', { pane: this.side });
      this.syncInputFromTree();
    }

    /** Adds `null` to an object (under a unique key, which opens for renaming) or appends it to an array (value opens for typing). */
    addChild(info) {
      const node = info.node;
      let key;
      if (node.t === 'obj') {
        key = 'newKey';
        for (let i = 2; node.entries.some((e) => e.key === key); i++) key = `newKey${i}`;
        node.entries.push({ key, value: JSS.ast.N.nul() });
      } else {
        node.items.push(JSS.ast.N.nul());
        key = node.items.length - 1;
      }
      const childPath = info.path.concat(key);
      this.expandAncestors(childPath);
      this.pendingEdit = { pk: pathKey(childPath), what: node.t === 'obj' ? 'key' : 'value' };
      log('info', 'tree-add', { pane: this.side, into: node.t });
      this.syncInputFromTree();
    }

    deleteEntry(info) {
      const { parent, index } = info;
      if (!parent) return;
      if (parent.t === 'obj') parent.entries.splice(index, 1); else parent.items.splice(index, 1);
      log('info', 'tree-delete', { pane: this.side, from: parent.t });
      this.syncInputFromTree();
    }

    /** The document's own format ('json' | 'python' | 'js'), whatever the Preview happens to show. */
    sourceStyle() {
      const f = this.res && this.res.format;
      return f === 'python' ? 'python' : f === 'javascript' || f === 'json5' ? 'js' : 'json';
    }

    /**
     * Writes `node` back as the pane's text (own format unless o.style, o.indent overrides), with history and a re-parse.
     * With o.skipIfSame, returns null instead of rewriting when the text would not change.
     */
    writeNode(node, o) {
      o = o || {};
      const own = detectIndent(this.input.value);
      const indent = o.indent !== undefined ? o.indent : own !== null ? own : this.indentOpt() === 0 ? 2 : this.indentOpt();
      const out = serialize(node, { style: o.style || this.sourceStyle(), indent, sortKeys: false });
      if (o.skipIfSame && out.text.trim() === this.input.value.trim()) return null;
      this.pushHistory();
      this.input.value = out.text;
      this.repairInfo = null;
      this.dirty = true;
      persistSession();
      this.reload({ keepView: true });
      return out;
    }

    syncInputFromTree() { this.writeNode(this.res.node); }

    // ---------------------------------------------------------------- transforms (sort, minify, clean up, convert)
    runTransform(label, fn) {
      if (!this.ok) return toast('Fix the error shown above first: transforms need a valid document.', 'error');
      const t0 = performance.now();
      let r;
      try { r = fn(JSS.ast.clone(this.res.node)); } catch (err) {
        log('error', 'transform-failed', { pane: this.side, op: label, error: String(err) });
        return toast(`${label} failed: ${err.message || err}`, 'error');
      }
      if (r.error) { log('warn', 'transform-rejected', { pane: this.side, op: label }); return toast(r.error, 'error'); }
      if (!r.changes) return toast(`${label}: ${r.note || 'nothing to change'}`);
      const out = this.writeNode(r.node, { indent: r.indent, style: r.style, skipIfSame: true });
      log('info', 'transform', { pane: this.side, op: label, changes: r.changes, written: Boolean(out), ms: Math.round(performance.now() - t0) });
      if (!out) return toast(`${label}: nothing to change, the text is already like that.`);
      const warn = out.warnings && out.warnings.length ? ` (${out.warnings.slice(0, 2).join('; ')})` : '';
      toast(`${label}: ${r.note || plural(r.changes, 'change')}${warn}. Undo is in the Tree toolbar.`);
    }

    async askSortArrays() {
      if (!this.ok) return toast('Fix the error shown above first: transforms need a valid document.', 'error');
      const v = await askForm('Sort arrays', [
        { name: 'by', label: 'Sort by field', placeholder: 'e.g. price, owner.name, items[0].id', hint: 'Leave blank to sort the values themselves (numbers, then strings). Items without the field go last.', value: '' },
        { name: 'order', type: 'select', label: 'Order', value: 'asc', options: [['asc', 'Ascending (A → Z, 1 → 9)'], ['desc', 'Descending (Z → A, 9 → 1)']] },
        { name: 'scope', type: 'select', label: 'Apply to', value: 'all', options: [['all', 'Every array in the document'], ['top', 'Only the top-level array']] },
      ], 'Sort');
      if (!v) return;
      this.runTransform('Sort arrays', (n) => JSS.transform.sortArrays(n, { by: v.by, order: v.order, deep: v.scope === 'all' }));
    }

    // ---------------------------------------------------------------- search
    runSearch(silent) {
      this.term = this.q('[data-search]').value.trim().toLowerCase();
      this.matches = []; this.matchKeys = new Set(); this.visible = new Set(); this.idx = -1; this.curKey = null;
      const t = this.term;
      if (t && this.ok) {
        walk(this.res.node, (n, path) => {
          if (this.matches.length >= 5000) return false;
          const last = path[path.length - 1];
          let hit = typeof last === 'string' && last.toLowerCase().includes(t);
          if (!hit) {
            if (n.t === 'str') hit = n.v.toLowerCase().includes(t);
            else if (n.t === 'num') hit = n.raw.toLowerCase().includes(t);
            else if (n.t === 'bool') hit = String(n.v).includes(t);
            else if (n.t === 'null') hit = 'null'.includes(t);
          }
          if (hit) this.matches.push(path);
          return undefined;
        });
        for (const p of this.matches) for (let i = 0; i <= p.length; i++) this.visible.add(pathKey(p.slice(0, i)));
        for (const p of this.matches) this.matchKeys.add(pathKey(p));
        for (const p of this.matches.slice(0, 200)) this.expandAncestors(p); // open the first matches' branches so they are visible
      }
      this.q('[data-search-count]').textContent = !t ? '' : this.matches.length ? `${this.matches.length}${this.matches.length >= 5000 ? '+' : ''} matches` : 'no matches';
      log('debug', 'search', { pane: this.side, termLength: t.length, matches: this.matches.length });
      if (silent) return;
      if (this.matches.length) this.goToMatch(0); else this.render();
    }

    goToMatch(i) {
      if (!this.matches.length) return;
      this.idx = ((i % this.matches.length) + this.matches.length) % this.matches.length;
      const path = this.matches[this.idx];
      this.curKey = pathKey(path);
      this.q('[data-search-count]').textContent = `${this.idx + 1} / ${this.matches.length}${this.matches.length >= 5000 ? '+' : ''}`;
      this.reveal(path);
    }

    /** Opens every ancestor of `path` and widens paged arrays so the row exists in the tree. */
    expandAncestors(path) {
      const root = this.res.node;
      for (let i = 0; i < path.length; i++) {
        const anc = path.slice(0, i);
        const pk = pathKey(anc);
        this.expanded.add(pk); this.collapsed.delete(pk);
        const n = getAt(root, anc);
        if (n && n.t === 'arr' && typeof path[i] === 'number') this.limits.set(pk, Math.max(this.limits.get(pk) || 200, Math.ceil((path[i] + 1) / 200) * 200));
      }
    }

    reveal(path) {
      this.expandAncestors(path);
      this.queryOpen = false;
      if (this.view !== 'tree' && this.view !== 'split') this.view = 'tree';
      this.render();
      const row = this.rowEls.get(pathKey(path));
      if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('flash'); }
    }

    // ---------------------------------------------------------------- JSONPath
    runQuery() {
      const src = this.q('[data-query]').value.trim();
      if (!src) { this.query = null; this.queryOpen = false; this.render(); return; }
      if (!this.ok) return;
      const r = JSS.query.query(this.res.node, src);
      this.query = r;
      this.queryOpen = true;
      log('info', 'query', { pane: this.side, results: r.results.length, error: Boolean(r.error) });
      this.render();
    }

    renderQuery() {
      const box = this.q('[data-query-box]');
      this.q('[data-tree]').hidden = true;
      box.hidden = false;
      box.replaceChildren();
      const head = h('div', { class: 'q-head' },
        h('strong', { text: this.query && !this.query.error ? `${this.query.results.length}${this.query.truncated ? '+' : ''} result${this.query.results.length === 1 ? '' : 's'}` : 'Query' }),
        h('button', { class: 'tb', text: '← Back to tree', onclick: () => { this.queryOpen = false; this.render(); } }));
      box.append(head);
      if (!this.query) return;
      if (this.query.error) { box.append(h('div', { class: 'notice', text: `Query error: ${this.query.error}` })); return; }
      if (!this.query.results.length) { box.append(h('div', { class: 'empty', text: 'No results.' })); return; }
      const frag = document.createDocumentFragment();
      for (const r of this.query.results.slice(0, 2000)) {
        const preview = r.node.t === 'obj' || r.node.t === 'arr' ? JSS.ast.describe(r.node) : serialize(r.node, { style: 'json', indent: 0 }).text;
        const row = h('div', { class: 'q-row', title: 'Show in tree' }, h('span', { class: 'q-path', text: pathToString(r.path, { root: true }) }), h('span', { class: 'q-val', text: trunc(preview, 200) }));
        row.addEventListener('click', () => this.reveal(r.path));
        frag.append(row);
      }
      box.append(frag);
      if (this.query.results.length > 2000) box.append(h('div', { class: 'notice', text: 'Showing the first 2,000 results.' }));
    }

    // ---------------------------------------------------------------- repair
    doRepair() {
      const r = JSS.loader.repair(this.input.value);
      if (!r) return toast('No automatic repair is possible for this input.', 'error');
      this.pushHistory();
      this.repairInfo = { before: this.input.value, changes: r.changes };
      this.input.value = r.text;
      log('info', 'repair-applied', { pane: this.side, changes: r.changes.length });
      this.reload();
    }
    undoRepair() {
      if (!this.repairInfo) return;
      this.input.value = this.repairInfo.before;
      this.repairInfo = null;
      this.reload();
    }

    // ---------------------------------------------------------------- input actions
    clear() {
      this.pushHistory();
      this.input.value = ''; this.setHandle(null); this.name = 'Untitled'; this.dirty = false; this.repairInfo = null; this.pick = undefined;
      this.reload(); persistSession(); this.input.focus();
    }
    async paste() {
      try {
        const clip = await navigator.clipboard.readText();
        if (!this.input.value.trim()) this.eol = eolInfo(clip).eol;
        this.input.value = clip;
        this.dirty = true;
        this.reload();
        persistSession();
      } catch {
        this.setView('raw', true);
        this.input.focus();
        toast('Clipboard access was blocked. Press Ctrl/Cmd+V in the box instead.');
      }
    }
    applyFormat() {
      if (!this.ok) return;
      this.pushHistory();
      this.input.value = this.formattedOut().text;
      this.repairInfo = null; this.dirty = true;
      this.reload({ keepView: true });
      persistSession();
      toast('Raw text replaced with the formatted output');
    }

    // ---------------------------------------------------------------- files
    async open() {
      try {
        const { files, errors } = await pickFiles();
        files.forEach((f) => this.setFile(f)); // the first fills an empty tab, the others get a tab each
        if (errors.length) toast(errors.join(' '), 'error');
      } catch (err) {
        if (err.name === 'AbortError') return;
        log('error', 'open-failed', { pane: this.side, error: String(err) });
        toast(`Open failed: ${err.message || err}`, 'error');
      }
    }

    async save(as) {
      if (!this.input.value) return;
      try {
        let handle = this.handle;
        if (as || !handle) {
          if (!window.showSaveFilePicker) {
            const name = this.name.includes('.') ? this.name : `${this.name}.json`;
            downloadText(name, withEol(this.input.value, this.eol));
            this.dirty = false;
            toast(`Downloaded ${name}. This browser cannot save over the original file, so Save downloads a copy.`);
            this.render();
            persistSession();
            return;
          }
          handle = await window.showSaveFilePicker({ suggestedName: this.name.includes('.') ? this.name : `${this.name}.json`, types: PICKER_TYPES });
        } else {
          if (!(await ensurePermission(handle, 'readwrite'))) return toast('Write permission was denied.', 'error');
          const cur = await handle.getFile();
          if (this.mtime && cur.lastModified > this.mtime && !confirm(`"${this.name}" changed on disk after you opened it.\n\nOverwrite it with your version?`)) return;
        }
        await this.write(handle, withEol(this.input.value, this.eol));
        recents.add(handle);
        this.setHandle(handle); this.name = handle.name; this.mtime = (await handle.getFile()).lastModified; this.dirty = false;
        log('info', 'saved', { pane: this.side, name: this.name, bytes: this.input.value.length, eol: this.eol === '\r\n' ? 'crlf' : 'lf' });
        toast(`${this.label()}: saved ${this.name}`);
        this.render();
        persistSession();
      } catch (err) {
        if (err.name === 'AbortError') return;
        log('error', 'save-failed', { pane: this.side, error: String(err) });
        toast(`Save failed: ${err.message || err}`, 'error');
      }
    }

    async saveFormatted() {
      if (!this.fmtText) return;
      try {
        const ext = this.fmtExt();
        const base = this.name.replace(/\.[^.]*$/, '') || 'document';
        if (!window.showSaveFilePicker) { this.download(); return toast(`${this.label()}: downloaded ${base}.formatted.${ext}`); }
        const handle = await window.showSaveFilePicker({ suggestedName: `${base}.formatted.${ext}`, types: PICKER_TYPES });
        await this.write(handle, withEol(this.fmtText, this.eol));
        log('info', 'saved-formatted', { pane: this.side, bytes: this.fmtText.length });
        toast(`${this.label()}: saved ${handle.name}`);
      } catch (err) {
        if (err.name === 'AbortError') return;
        log('error', 'save-formatted-failed', { pane: this.side, error: String(err) });
        toast(`Save failed: ${err.message || err}`, 'error');
      }
    }

    fmtExt() { const c = this.converter(); return c ? c.ext : { json: 'json', python: 'py', js: 'js' }[this.outputStyle()]; }

    async write(handle, text) {
      const w = await handle.createWritable();
      try { await w.write(text); } catch (err) { await w.abort().catch(() => {}); throw err; }
      await w.close();
    }

    download() {
      if (!this.fmtText) return;
      const ext = this.fmtExt();
      const base = this.name.replace(/\.[^.]*$/, '') || 'document';
      downloadText(`${base}.formatted.${ext}`, withEol(this.fmtText, this.eol));
    }
  }

  function setActive(p) {
    if (mobileFocus && mobileFocus.pane !== p) exitMobileFocus();
    if (activePane === p) return;
    activePane = p;
    Object.values(panes).forEach((x) => x.root.classList.toggle('active', x === p));
    renderPaneChips();
    updateStatus();
  }

  loadPrefs();
  const orderedPanes = () => SIDES.filter((x) => panes[x]).map((x) => panes[x]);
  const firstPane = () => orderedPanes()[0];
  /** The panes on screen: all of them, or only the one being worked in when the layout is "1 pane". */
  const visiblePanes = () => (prefs.mode === 'viewer' && prefs.layout === 1 && orderedPanes().length > 1 ? [activePane && panes[activePane.side] ? activePane : firstPane()] : orderedPanes());

  function createPane(side) {
    const p = new DocPane(side);
    panes[side] = p;
    p.q('[data-depth]').value = String(p.depth);
    p.onResult = () => { if (prefs.mode === 'compare') scheduleCompare(); else if (prefs.mode === 'validate') scheduleValidate(); };
    return p;
  }

  // ====================================================================== resizing, maximise, synced scrolling
  function equalWeights() { const n = orderedPanes().length || 1; for (const x of SIDES) prefs.weights[x] = 1 / n; }
  function applyWeights() {
    for (const p of orderedPanes()) p.root.style.flex = `${prefs.weights[p.side]} 1 0`;
    for (const d of document.querySelectorAll('#paneRow .vsplit')) {
      const [l, r] = d.dataset.between.split(',');
      d.setAttribute('aria-valuenow', String(Math.round((100 * prefs.weights[l]) / (prefs.weights[l] + prefs.weights[r]))));
    }
  }
  function applyRatios() { applyWeights(); }
  function applyStage() {
    const row = $('paneRow'), split = $('stageSplit');
    const stacked = prefs.mode !== 'viewer';
    row.style.flex = stacked && !row.hidden ? `0 0 ${prefs.stageSplit * 100}%` : '';
    split.hidden = !stacked || row.hidden;
    split.setAttribute('aria-valuenow', String(Math.round(prefs.stageSplit * 100)));
  }
  /** Pointer drag plus arrow keys (Shift = bigger steps, Home / double-click = reset) for a separator element. */
  function makeSplitter(el, { ratioFrom, get, set, reset, dec, inc }) {
    let drag = false;
    const finish = () => { if (!drag) return; drag = false; el.classList.remove('drag'); document.body.classList.remove('resizing'); savePrefs(); log('debug', 'resize-done', { id: el.id, ratio: get() }); };
    el.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      drag = true; el.classList.add('drag'); document.body.classList.add('resizing');
      if (el.setPointerCapture && e.pointerId !== undefined) { try { el.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ } }
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => { if (drag) set(clampRatio(ratioFrom(e), get())); });
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('lostpointercapture', finish);
    el.addEventListener('dblclick', () => { reset(); savePrefs(); });
    el.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.1 : 0.02;
      if (e.key === dec) set(clampRatio(get() - step, get()));
      else if (e.key === inc) set(clampRatio(get() + step, get()));
      else if (e.key === 'Home') reset();
      else return;
      e.preventDefault();
      savePrefs();
    });
  }
  makeSplitter($('stageSplit'), {
    ratioFrom: (e) => { const r = $('stage').getBoundingClientRect(); return (e.clientY - r.top) / (r.height || 1); },
    get: () => prefs.stageSplit, set: (v) => { prefs.stageSplit = v; applyStage(); }, reset: () => { prefs.stageSplit = 0.42; applyStage(); }, dec: 'ArrowUp', inc: 'ArrowDown',
  });
  /** The draggable divider between two neighbouring panes: it moves size between those two only. */
  function makeDivider(l, r, index) {
    const d = h('div', { class: 'vsplit', id: `paneSplit${index ? index + 1 : ''}`, role: 'separator', 'aria-orientation': 'vertical', tabindex: '0', title: 'Drag to resize; double-click to reset', 'aria-label': `Resize panes ${l.toUpperCase()} and ${r.toUpperCase()}` });
    d.dataset.between = `${l},${r}`;
    const total = () => prefs.weights[l] + prefs.weights[r];
    makeSplitter(d, {
      ratioFrom: (e) => { const a = panes[l].root.getBoundingClientRect(), b = panes[r].root.getBoundingClientRect(); return (e.clientX - a.left) / ((b.right - a.left) || 1); },
      get: () => prefs.weights[l] / total(),
      set: (v) => { const t = total(); prefs.weights[l] = v * t; prefs.weights[r] = (1 - v) * t; applyWeights(); },
      reset: () => { const t = total(); prefs.weights[l] = prefs.weights[r] = t / 2; applyWeights(); },
      dec: 'ArrowLeft', inc: 'ArrowRight',
    });
    return d;
  }
  /** (Re)lays out the pane row: panes in letter order with a divider between each neighbouring pair. */
  function rebuildPaneRow() {
    const row = $('paneRow');
    for (const d of [...row.querySelectorAll('.vsplit')]) d.remove();
    const list = orderedPanes();
    list.forEach((p, i) => { row.append(p.root); if (i < list.length - 1) row.append(makeDivider(p.side, list[i + 1].side, i)); });
    applyWeights();
    applyLayout();
    fillPairSelects();
  }
  function renderPaneChips() {
    const box = $('paneChips'), list = orderedPanes();
    box.hidden = list.length < 2 || prefs.mode !== 'viewer';
    box.replaceChildren(...list.map((p) => h('button', { 'data-chip': p.side, class: p === activePane ? 'active' : null, title: `Go to pane ${p.label()}`, text: p.label(), onclick: () => {
      setActive(p);
      (p.view === 'raw' || p.view === 'split' ? p.input : p.view === 'preview' ? p.pinput : p.q('[data-tree]')).focus();
    } })));
  }

  // ---------------------------------------------------------------- adding and closing panes
  function addPane() {
    const side = SIDES.find((x) => !panes[x]);
    if (!side) { toast(`You can have up to ${MAX_PANES} panes.`); return null; }
    const p = createPane(side);
    equalWeights();
    if (prefs.mode === 'viewer' && prefs.layout === 1) { prefs.layout = 2; savePrefs(); } // "1 pane" would hide the new pane
    rebuildPaneRow();
    applyWrap();
    p.reload();
    setActive(p);
    p.input.focus();
    persistSession();
    log('info', 'pane-added', { pane: side, panes: orderedPanes().length });
    return p;
  }
  function closePane(side) {
    const p = panes[side];
    if (!p) return;
    if (orderedPanes().length < 2) return toast('At least one pane stays open.');
    p.snapshot();
    const docs = p.tabs.filter((d) => d && d.text.trim()).length;
    if (docs && !confirm(`Close pane ${p.label()}? Its ${plural(docs, 'document')} will be closed.`)) return;
    if (mobileFocus && mobileFocus.pane === p) exitMobileFocus(false);
    for (const d of p.tabs) if (d && d.handle) handleStore.remove(d.id); // forget the files these documents were linked to
    const wasActive = activePane === p;
    p.root.remove();
    delete panes[side];
    if (maxSide === side) setMax(null);
    if (wasActive) { activePane = null; setActive(firstPane()); }
    equalWeights();
    rebuildPaneRow();
    persistSession();
    if (prefs.mode === 'compare') runCompare(); else if (prefs.mode === 'validate') runValidate();
    log('info', 'pane-closed', { pane: side, panes: orderedPanes().length });
    toast(`Closed pane ${side.toUpperCase()}`);
  }
  $('btnAddPane').addEventListener('click', () => addPane());

  // ---------------------------------------------------------------- which two panes Compare and Validate use
  function cmpPair() {
    const ids = SIDES.filter((x) => panes[x]);
    let [l, r] = prefs.pair;
    if (!panes[l]) l = ids.find((x) => x !== r) || ids[0];
    if (!panes[r] || r === l) r = ids.find((x) => x !== l);
    return [panes[l] || null, r ? panes[r] : null];
  }
  function fillPairSelects() {
    const [L, R] = cmpPair();
    const label = (p) => `${p.label()}${isUntitled(p.name) ? '' : ` · ${trunc(p.name, 24)}`}`;
    for (const [id, chosen] of [['cLeft', L], ['cRight', R], ['vData', L], ['vSchemaPane', R]]) {
      const sel = $(id);
      sel.replaceChildren(...orderedPanes().map((p) => h('option', { value: p.side, selected: p === chosen, text: label(p) })));
      sel.disabled = orderedPanes().length < 2;
    }
  }
  function setPair(left, right) {
    const others = SIDES.filter((x) => panes[x]);
    if (left === right) { if (left === prefs.pair[0]) left = others.find((x) => x !== right); else right = others.find((x) => x !== left); }
    prefs.pair = [left, right];
    savePrefs();
    fillPairSelects();
    if (prefs.mode === 'compare') runCompare(); else if (prefs.mode === 'validate') runValidate();
  }
  for (const [id, which] of [['cLeft', 0], ['cRight', 1], ['vData', 0], ['vSchemaPane', 1]]) {
    $(id).addEventListener('change', (e) => { const [L, R] = cmpPair(); setPair(...(which === 0 ? [e.target.value, R && R.side] : [L && L.side, e.target.value])); });
  }
  function formatChanged() { for (const p of orderedPanes()) { p.pvKeep = null; p.refreshPreview(); } }

  function setMax(side) {
    maxSide = side;
    const row = $('paneRow');
    if (side) row.dataset.max = side; else delete row.dataset.max;
    for (const p of orderedPanes()) {
      p.root.classList.toggle('maxed', p.side === side);
      p.q('[data-act="max"]').setAttribute('aria-pressed', String(p.side === side));
    }
    log('info', 'maximise', { pane: side });
  }

  createPane('a');
  createPane('b');
  rebuildPaneRow();
  setActive(panes.a);

  function applyWrap() {
    for (const p of Object.values(panes)) { p.rawEd.setWrap(prefs.wrap); p.prevEd.setWrap(prefs.wrap); }
    for (const b of document.querySelectorAll('[data-act="wrap"]')) b.setAttribute('aria-pressed', String(prefs.wrap));
  }
  function toggleWrap() {
    prefs.wrap = !prefs.wrap;
    savePrefs();
    applyWrap();
    log('info', 'word-wrap', { on: prefs.wrap });
  }

  function toggleOutline() {
    prefs.outline = !prefs.outline;
    savePrefs();
    for (const p of Object.values(panes)) p.render();
    log('info', 'outline', { on: prefs.outline });
  }

  function applySync() {
    const b = $('btnSync');
    b.setAttribute('aria-pressed', String(prefs.syncScroll));
    b.textContent = `Sync scroll: ${prefs.syncScroll ? 'on' : 'off'}`;
  }
  $('btnSync').addEventListener('click', () => { prefs.syncScroll = !prefs.syncScroll; savePrefs(); applySync(); log('info', 'sync-scroll', { on: prefs.syncScroll }); });

  // ====================================================================== COMPARE (diff of pane A and pane B)
  const C = { result: null, tab: 'tree', open: new Set(), closed: new Set(), cur: -1, blocks: [], rows: new Map() };

  function cmpOptions() {
    return {
      ignoreKeyOrder: $('oOrder').checked,
      arrayMode: $('oArray').value,
      arrayKey: $('oArrayKey').value.trim() || 'id',
      ignorePaths: $('oIgnore').value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean),
      numberTolerance: Math.max(0, Number($('oTol').value) || 0),
      caseInsensitive: $('oCase').checked, trimStrings: $('oTrim').checked, missingEqualsNull: $('oMissing').checked,
    };
  }
  function syncOptionsToPrefs() {
    Object.assign(prefs.cmp, {
      order: $('oOrder').checked, array: $('oArray').value, arrayKey: $('oArrayKey').value, ignore: $('oIgnore').value,
      tol: Number($('oTol').value) || 0, caseI: $('oCase').checked, trim: $('oTrim').checked, missing: $('oMissing').checked, collapse: $('cCollapse').checked,
    });
    savePrefs();
  }
  const scheduleCompare = debounce(() => runCompare(), 200);

  function runCompare() {
    fillPairSelects();
    const [L, R] = cmpPair();
    const a = L && L.res, b = R && R.res;
    if (!(a && a.ok && b && b.ok)) { C.result = null; C.cur = -1; renderCompare(); return; }
    const t0 = performance.now();
    C.result = JSS.diff.compare(a.node, b.node, cmpOptions());
    C.cur = -1;
    const ms = Math.round(performance.now() - t0);
    log('info', 'compare-done', { ms, diffs: C.result.stats.total });
    if (C.result.errors.length) toast(C.result.errors[0], 'error');
    $('stLeft').textContent = `Compared in ${ms} ms`;
    renderCompare();
  }

  function renderCompare() {
    const r = C.result;
    $('cTabs').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.ctab === C.tab));
    const stats = $('cStats');
    stats.replaceChildren();
    if (r) {
      const st = r.stats;
      if (!st.total) stats.append(h('span', { class: 'chip ok', text: 'Identical' }));
      else {
        if (st.added) stats.append(h('span', { class: 'chip add', text: `+${st.added} added` }));
        if (st.removed) stats.append(h('span', { class: 'chip del', text: `−${st.removed} removed` }));
        if (st.changed) stats.append(h('span', { class: 'chip chg', text: `~${st.changed} changed` }));
        if (st.type) stats.append(h('span', { class: 'chip typ', text: `⇄${st.type} type` }));
        if (st.reordered) stats.append(h('span', { class: 'chip warn', text: 'key order differs' }));
      }
    }
    const has = Boolean(r && r.stats.total);
    ['cPrev', 'cNext', 'cCopyPaths', 'cCopyPatch'].forEach((id) => { $(id).disabled = !has; });
    $('cPos').textContent = C.cur >= 0 && r ? `${C.cur + 1} / ${C.tab === 'tree' ? r.diffs.length : C.blocks.length}` : '';
    if (C.tab === 'tree') renderDiffTree(); else renderTextDiff();
  }

  function cellFor(side, m, depth, container, open) {
    const n = side === 'a' ? m.a : m.b;
    const cell = h('div', { class: `cell ${side}`, style: `padding-left:${8 + depth * 16}px` });
    if (!n) return cell;
    cell.append(h('span', { class: `caret${container ? '' : ' leaf'}`, text: container ? (open ? '▾' : '▸') : '' }));
    if (m.key !== null && m.key !== undefined) {
      const arrayItem = typeof m.key === 'number';
      cell.append(h('span', { class: `k${arrayItem ? ' idx' : ''}`, text: arrayItem ? `${m.idLabel ? `[${m.idLabel}]` : m.key}` : JSON.stringify(trunc(String(m.key), 100)) }), h('span', { class: 'colon', text: ':' }));
    }
    cell.append(valueSpan(n, open), ...badges(n));
    if (side === 'b') cell.append(h('span', { class: 'tag-mark', text: { added: '+ added', removed: '− removed', changed: '~ changed', type: `⇄ ${m.a ? m.a.t : ''}→${m.b ? m.b.t : ''}` }[m.status] || '' }));
    return cell;
  }

  function plainRows(grid, node, path, depth, klass, sides, ctx) {
    if (depth > 8) return;
    const list = children(node);
    let i = 0;
    for (; i < list.length && i < 200; i++) {
      if (ctx.budget <= 0) { ctx.over = true; return; }
      ctx.budget--;
      const [k, v] = list[i];
      const container = v.t === 'obj' || v.t === 'arr';
      const m = { key: k, a: sides.includes('a') ? v : null, b: sides.includes('b') ? v : null, status: klass, path: path.concat(k) };
      grid.append(h('div', { class: `drow ${klass}` }, cellFor('a', m, depth, container, container), cellFor('b', m, depth, container, container)));
      if (container) plainRows(grid, v, path.concat(k), depth + 1, klass, sides, ctx);
    }
    if (i < list.length) grid.append(h('div', { class: 'drow' }, h('div', { class: 'cell', style: `padding-left:${8 + depth * 16}px`, text: `… ${list.length - i} more` }), h('div', { class: 'cell' })));
  }

  function renderMerged(grid, m, depth, ctx) {
    if (ctx.budget <= 0) { ctx.over = true; return; }
    ctx.budget--;
    const pk = pathKey(m.path);
    const sample = m.a || m.b;
    const container = sample && (sample.t === 'obj' || sample.t === 'arr') && (!m.a || !m.b || m.a.t === m.b.t);
    const hideSame = $('cCollapse').checked;
    let open = false;
    if (container) {
      if (m.status === 'changed' && m.children) open = !C.closed.has(pk);
      else if (m.status === 'same') open = C.open.has(pk) || (!hideSame && depth < 3);
      else open = C.open.has(pk);
    }
    const cls = m.status === 'changed' && m.children ? 'container-changed' : m.status;
    const row = h('div', { class: `drow ${cls}` }, cellFor('a', m, depth, container, open), cellFor('b', m, depth, container, open));
    row.dataset.pk = pk;
    ctx.rows.set(pk, row);
    if (container) {
      row.addEventListener('click', () => {
        if (m.status === 'changed' && m.children) { if (C.closed.has(pk)) C.closed.delete(pk); else C.closed.add(pk); }
        else if (C.open.has(pk)) C.open.delete(pk); else C.open.add(pk);
        renderDiffTree();
      });
      row.style.cursor = 'pointer';
    }
    grid.append(row);
    if (!open) return;
    if (m.children) {
      let hiddenSame = 0;
      for (const c of m.children) {
        if (hideSame && c.status === 'same' && m.status === 'changed') { hiddenSame++; continue; }
        renderMerged(grid, c, depth + 1, ctx);
      }
      if (hiddenSame) grid.append(h('div', { class: 'drow' }, h('div', { class: 'cell v-sum', style: `padding-left:${8 + (depth + 1) * 16}px`, text: `${plural(hiddenSame, 'unchanged item')} hidden` }), h('div', { class: 'cell' })));
    } else if (m.status === 'same') plainRows(grid, m.a, m.path, depth + 1, 'same', 'ab', ctx);
    else if (m.status === 'added') plainRows(grid, m.b, m.path, depth + 1, 'added', 'b', ctx);
    else if (m.status === 'removed') plainRows(grid, m.a, m.path, depth + 1, 'removed', 'a', ctx);
  }

  const headerRow = () => {
    const [L, R] = cmpPair();
    const head = (p) => (p ? `${p.label()}${!isUntitled(p.name) ? ` · ${p.name}` : ''}` : '—');
    return h('div', { class: 'hdr' }, h('div', { text: head(L) }), h('div', { text: head(R) }));
  };

  function renderDiffTree() {
    const body = $('cBody');
    body.replaceChildren();
    const r = C.result;
    if (!r) {
      const [L, R] = cmpPair();
      const neither = !(L && L.res) && !(R && R.res);
      body.append(h('div', { class: 'empty', text: !R ? 'Add a second pane (the + Pane button) to compare two documents.' : neither ? `Add a document to pane ${L.label()} and to pane ${R.label()} to compare them.` : 'Both panes need valid content before they can be compared.' }));
      return;
    }
    const ctx = { budget: DIFF_BUDGET, over: false, rows: new Map() };
    const grid = h('div', { class: 'dgrid' });
    body.append(headerRow(), grid);
    const t0 = performance.now();
    renderMerged(grid, r.root, 0, ctx);
    if (ctx.over) body.append(h('div', { class: 'notice', text: `Showing the first ${DIFF_BUDGET.toLocaleString()} rows. Turn on “hide unchanged”, collapse branches, or use the next/previous buttons to jump between differences.` }));
    C.rows = ctx.rows;
    log('debug', 'diff-tree-rendered', { rows: DIFF_BUDGET - ctx.budget, ms: Math.round(performance.now() - t0) });
    if (C.cur >= 0 && r.diffs[C.cur]) {
      const row = ctx.rows.get(pathKey(r.diffs[C.cur].path));
      if (row) { row.classList.add('current'); row.scrollIntoView({ block: 'center' }); }
    }
  }

  function pruneIgnored(n, test, path) {
    if (n.t === 'obj') {
      n.entries = n.entries.filter((e) => !test(path.concat(e.key)));
      n.entries.forEach((e) => pruneIgnored(e.value, test, path.concat(e.key)));
    } else if (n.t === 'arr') n.items.forEach((v, i) => pruneIgnored(v, test, path.concat(i)));
  }

  function renderTextDiff() {
    const body = $('cBody');
    body.replaceChildren();
    C.blocks = [];
    if (!C.result) { renderDiffTree(); return; }
    const o = cmpOptions();
    const ig = JSS.diff.compileIgnore(o.ignorePaths);
    const prep = (node) => { const c = JSS.ast.clone(node); if (ig.active) pruneIgnored(c, ig.test, []); return serialize(c, { style: 'json', indent: 2, sortKeys: o.ignoreKeyOrder }).text; };
    const [pl, pr] = cmpPair();
    const d = JSS.textdiff.diffLines(prep(pl.res.node), prep(pr.res.node));
    const hide = $('cCollapse').checked;
    const keep = new Array(d.rows.length).fill(!hide);
    if (hide) d.rows.forEach((r, i) => { if (r.kind !== 'eq') for (let j = Math.max(0, i - 3); j <= Math.min(d.rows.length - 1, i + 3); j++) keep[j] = true; });
    const grid = h('div', { class: 'tdiff' });
    let budget = 8000, skipped = 0, prevChange = false;
    const flush = () => { if (skipped) { grid.append(h('div', { class: 'trow' }, h('div', { class: 'n' }), h('div', { class: 't v-sum', text: `… ${plural(skipped, 'unchanged line')}` }), h('div', { class: 'n' }), h('div', { class: 't' }))); skipped = 0; } };
    for (let i = 0; i < d.rows.length; i++) {
      const r = d.rows[i];
      if (!keep[i]) { skipped++; prevChange = false; continue; }
      flush();
      if (budget-- <= 0) { grid.append(h('div', { class: 'notice', text: 'Output limited to 8,000 lines. Narrow the comparison with the ignore options.' })); break; }
      const row = h('div', { class: `trow ${r.kind}` }, h('div', { class: 'n', text: r.a ? r.a.n : '' }), h('div', { class: 't a', text: r.a ? r.a.text : '' }), h('div', { class: 'n', text: r.b ? r.b.n : '' }), h('div', { class: 't b', text: r.b ? r.b.text : '' }));
      if (r.kind !== 'eq') { if (!prevChange) { row.dataset.block = String(C.blocks.length); C.blocks.push(row); } prevChange = true; } else prevChange = false;
      grid.append(row);
    }
    flush();
    body.append(headerRow());
    if (d.truncated) body.append(h('div', { class: 'notice', text: 'The documents differ too much for a line-by-line alignment; the changed region is shown as replaced.' }));
    body.append(h('div', { class: 'notice', text: 'Text diff compares the formatted JSON. Case, trim, tolerance and array-mode options apply to the tree diff only.' }), grid);
    $('cPos').textContent = C.cur >= 0 ? `${C.cur + 1} / ${C.blocks.length}` : '';
  }

  function gotoDiff(delta) {
    const r = C.result;
    if (!r || !r.stats.total) return;
    const wrap = (cur, n) => ((((cur < 0 ? (delta > 0 ? -1 : 0) : cur) + delta) % n) + n) % n;
    if (C.tab === 'tree') {
      C.cur = wrap(C.cur, r.diffs.length);
      const path = r.diffs[C.cur].path;
      for (let i = 0; i < path.length; i++) C.closed.delete(pathKey(path.slice(0, i)));
      renderCompare();
    } else {
      if (!C.blocks.length) return;
      C.cur = wrap(C.cur, C.blocks.length);
      C.blocks.forEach((b) => b.classList.remove('current'));
      C.blocks[C.cur].classList.add('current');
      C.blocks[C.cur].scrollIntoView({ block: 'center' });
      $('cPos').textContent = `${C.cur + 1} / ${C.blocks.length}`;
    }
  }

  ['oOrder', 'oArray', 'oArrayKey', 'oIgnore', 'oTol', 'oCase', 'oTrim', 'oMissing'].forEach((id) => {
    $(id).addEventListener(id === 'oIgnore' || id === 'oArrayKey' || id === 'oTol' ? 'input' : 'change', () => {
      $('oArrayKey').hidden = $('oArray').value !== 'key';
      syncOptionsToPrefs();
      scheduleCompare();
    });
  });
  $('cCollapse').addEventListener('change', () => { syncOptionsToPrefs(); renderCompare(); });
  $('cTabs').addEventListener('click', (e) => { const b = e.target.closest('[data-ctab]'); if (b) { C.tab = b.dataset.ctab; prefs.ctab = C.tab; savePrefs(); C.cur = -1; renderCompare(); } });
  $('cNext').addEventListener('click', () => gotoDiff(1));
  $('cPrev').addEventListener('click', () => gotoDiff(-1));
  function swapPanes() {
    const [a, b] = cmpPair();
    if (!a || !b) return toast('Add a second pane to swap documents between panes.');
    for (const k of ['docId', 'name', 'handle', 'mtime', 'dirty', 'undo', 'redo', 'eol']) [a[k], b[k]] = [b[k], a[k]];
    [a.input.value, b.input.value] = [b.input.value, a.input.value];
    a.pvKeep = b.pvKeep = null; a.selKey = b.selKey = null;
    a.reload(); b.reload();
    persistSession();
  }
  function toggleInputs() {
    const row = $('paneRow');
    row.hidden = !row.hidden;
    for (const id of ['cToggleInputs', 'vToggleInputs']) $(id).textContent = row.hidden ? 'Show panes' : 'Hide panes';
    applyStage();
  }
  $('cSwap').addEventListener('click', swapPanes);
  $('vSwap').addEventListener('click', swapPanes);
  $('cToggleInputs').addEventListener('click', toggleInputs);
  $('vToggleInputs').addEventListener('click', toggleInputs);
  $('cCopyPaths').addEventListener('click', () => {
    if (!C.result) return;
    const lines = C.result.diffs.map((d) => {
      const pv = (n) => (n ? (n.t === 'obj' || n.t === 'arr' ? JSS.ast.describe(n) : serialize(n, { style: 'json', indent: 0 }).text) : '—');
      return `${d.kind}\t${pathToString(d.path, { root: true })}\tA=${trunc(pv(d.a), 80)}\tB=${trunc(pv(d.b), 80)}`;
    });
    copyText(lines.join('\n'), plural(lines.length, 'difference'));
  });
  $('cCopyPatch').addEventListener('click', () => {
    if (!C.result) return;
    // Check the option as selected now: the result itself is recomputed after a short debounce.
    if ($('oArray').value !== 'index') return toast('JSON Patch export needs the array mode “by index”: matched arrays do not map to patch indexes.', 'error');
    copyText(JSS.diff.toJsonPatch(C.result.diffs), 'JSON Patch');
  });

  // ====================================================================== VALIDATE (document A against the JSON Schema in B)
  const VAL = { result: null, note: '' };
  const scheduleValidate = debounce(() => runValidate(), 250);

  function runValidate() {
    fillPairSelects();
    const [L, R] = cmpPair();
    const a = L && L.res, b = R && R.res;
    const ln = L ? L.label() : 'A', rn = R ? R.label() : 'B';
    VAL.result = null;
    if (!R) {
      VAL.note = 'Add a second pane (the + Pane button): one holds the document, the other the JSON Schema.';
    } else if (!(a && a.ok && b && b.ok)) {
      VAL.note = !a && !b ? `Put the document in pane ${ln} and a JSON Schema in pane ${rn}.` : `Both panes need valid content before ${ln} can be validated against ${rn}.`;
    } else {
      let schema;
      try { schema = JSON.parse(serialize(b.node, { style: 'json', indent: 0, nonFinite: 'null' }).text); } catch (err) { schema = undefined; VAL.note = `Pane ${rn} cannot be used as a schema: ${err.message}`; }
      if (schema !== undefined) {
        if (schema === null || (typeof schema !== 'object' && typeof schema !== 'boolean')) VAL.note = 'A JSON Schema must be an object (or true / false).';
        else {
          const t0 = performance.now();
          VAL.result = JSS.schema.validate(a.node, schema);
          VAL.note = '';
          log('info', 'validate-done', { ms: Math.round(performance.now() - t0), errors: VAL.result.errors.length, ignored: VAL.result.ignored.length });
        }
      }
    }
    renderValidate();
  }

  function renderValidate() {
    const stats = $('vStats'), body = $('vBody');
    stats.replaceChildren(); body.replaceChildren();
    const r = VAL.result;
    const [vL, vR] = cmpPair();
    if (!r) { body.append(h('div', { class: 'empty', text: VAL.note || 'Put the document in one pane and a JSON Schema in another.' })); return; }
    stats.append(r.valid ? h('span', { class: 'chip ok', text: 'Valid' }) : h('span', { class: 'chip del', text: `${plural(r.errors.length, 'error')}${r.truncated ? '+' : ''}` }));
    if (r.ignored.length) stats.append(h('span', { class: 'chip warn', title: 'These keywords are not checked by this validator', text: `not checked: ${r.ignored.join(', ')}` }));
    if (r.valid) body.append(h('div', { class: 'empty', text: `${vL.label()} conforms to the schema in ${vR.label()}.` }));
    for (const e of r.errors) {
      const row = h('div', { class: 'v-row', title: `Show in the tree of ${vL.label()}` }, h('span', { class: 'v-path', text: pathToString(e.path, { root: true }) }), h('span', { class: 'chip typ', text: e.keyword }), h('span', { class: 'v-msg', text: e.message }));
      row.addEventListener('click', () => { vL.reveal(e.path); setActive(vL); });
      body.append(row);
    }
    if (r.truncated) body.append(h('div', { class: 'notice', text: 'Showing the first 500 errors.' }));
  }
  $('vInfer').addEventListener('click', () => {
    const [src, dst] = cmpPair();
    if (!dst) return toast('Add a second pane first: the schema is written there.', 'error');
    if (!src.ok) return toast(`Pane ${src.label()} needs valid content to infer a schema from.`, 'error');
    dst.setFile({ text: JSS.convert.toJsonSchema(src.res.node), name: 'schema.json' });
    toast(`Inferred a schema from ${src.label()} into ${dst.label()}. Tighten it (formats, minimums, enums) to make validation meaningful.`);
    log('info', 'schema-inferred', {});
  });

  // ====================================================================== mode, layout, theme, session
  function applyLayout() {
    const count = orderedPanes().length;
    const effective = prefs.mode !== 'viewer' ? 2 : prefs.layout;
    const row = $('paneRow');
    row.dataset.layout = String(effective);
    row.dataset.count = String(count);
    $('layoutSwitch').hidden = prefs.mode !== 'viewer' || count < 2;
    $('layoutSwitch').querySelector('[data-layout="2"]').textContent = `${Math.max(2, count)} panes`;
    $('layoutSwitch').querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.layout) === prefs.layout));
    for (const p of orderedPanes()) p.q('[data-act="close-pane"]').hidden = count < 2;
    const add = $('btnAddPane');
    add.disabled = count >= MAX_PANES;
    add.title = count >= MAX_PANES ? `Up to ${MAX_PANES} panes` : `Add another pane (up to ${MAX_PANES}), each with its own documents`;
    renderPaneChips();
  }
  function chooseLayout(layout) {
    prefs.layout = layout === 2 ? 2 : 1;
    prefs.layoutChosen = true;
    savePrefs();
    applyLayout();
  }
  function setMode(mode) {
    prefs.mode = mode;
    savePrefs();
    $('stage').dataset.mode = mode;
    $('cmpPanel').hidden = mode !== 'compare';
    $('valPanel').hidden = mode !== 'validate';
    $('paneRow').hidden = false;
    for (const id of ['cToggleInputs', 'vToggleInputs']) $(id).textContent = 'Hide panes';
    applyStage();
    $('modeSwitch').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    applyLayout();
    if (mode === 'compare') runCompare();
    if (mode === 'validate') runValidate();
    if (mobileFocus) syncMobileTools(mobileFocus.pane);
    log('info', 'mode', { mode });
    persistSession();
  }
  $('modeSwitch').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) setMode(b.dataset.mode); });
  $('layoutSwitch').addEventListener('click', (e) => { const b = e.target.closest('[data-layout]'); if (b) chooseLayout(Number(b.dataset.layout)); });
  $('btnMore').addEventListener('click', () => {
    const open = $('topbar').dataset.optionsOpen !== 'true';
    $('topbar').dataset.optionsOpen = String(open);
    $('btnMore').setAttribute('aria-expanded', String(open));
    $('btnMore').textContent = open ? 'Close' : 'Options';
  });

  function mobileViewport() { return matchMedia('(max-width: 600px)').matches; }
  function enterMobileFocus(p) {
    if (!mobileViewport() || mobileFocus) return;
    const sheet = p.q('[data-mobile-tools]');
    const content = p.q('[data-mobile-tools-content]');
    const topbar = $('topbar');
    const more = $('btnMore');
    const candidates = [
      { node: topbar },
      { node: p.q('.pane-head') },
      { node: p.q('[data-tabs]') },
      { node: p.q('[data-info]') },
      ...p.qa('.view .toolbar2').map((node) => ({ node, view: node.closest('.view').dataset.viewRaw !== undefined ? 'raw' : node.closest('.view').dataset.viewPreview !== undefined ? 'preview' : 'tree' })),
      { node: $('cOptions'), mode: 'compare' },
      { node: $('cBar'), mode: 'compare' },
      { node: $('#valPanel .cmp-options'), mode: 'validate' },
      { node: $('#valPanel .toolbar2'), mode: 'validate' },
      { node: $('statusbar') },
    ].filter((item) => item.node);
    const items = [];
    for (const item of candidates) {
      const node = item.node;
      items.push({ ...item, parent: node.parentNode, next: node.nextSibling, hidden: node.hidden });
      content.append(node);
    }
    mobileFocus = {
      pane: p,
      items,
      optionsOpen: topbar.dataset.optionsOpen,
      moreExpanded: more.getAttribute('aria-expanded'),
      moreText: more.textContent,
    };
    p.root.classList.add('mobile-focus');
    document.body.classList.add('mobile-focus');
    topbar.dataset.optionsOpen = 'true';
    more.setAttribute('aria-expanded', 'true');
    more.textContent = 'Options';
    p.q('[data-mobile-tools-toggle]').hidden = false;
    syncMobileTools(p);
  }
  function syncMobileTools(p) {
    if (!mobileFocus || mobileFocus.pane !== p) return;
    for (const item of mobileFocus.items) {
      if (item.view) {
        item.node.hidden = p.view === 'split' ? item.view !== 'raw' && item.view !== 'tree' : item.view !== p.view;
      } else if (item.mode) item.node.hidden = item.mode !== prefs.mode;
      else item.node.hidden = item.hidden;
    }
  }
  function toggleMobileTools(p) {
    if (!mobileFocus || mobileFocus.pane !== p) return;
    const sheet = p.q('[data-mobile-tools]');
    sheet.hidden = !sheet.hidden;
    sheet.setAttribute('aria-hidden', String(sheet.hidden));
    p.q('[data-mobile-tools-toggle]').setAttribute('aria-expanded', String(!sheet.hidden));
    if (!sheet.hidden) p.q('[data-mobile-tools-close]').focus();
  }
  function closeMobileTools(p) {
    if (!mobileFocus || mobileFocus.pane !== p) return;
    const sheet = p.q('[data-mobile-tools]');
    sheet.hidden = true;
    sheet.setAttribute('aria-hidden', 'true');
    p.q('[data-mobile-tools-toggle]').setAttribute('aria-expanded', 'false');
    p.q('[data-mobile-tools-toggle]').focus();
  }
  function exitMobileFocus(restoreFocus = true) {
    if (!mobileFocus) return;
    const state = mobileFocus;
    const p = state.pane;
    const sheet = p.q('[data-mobile-tools]');
    sheet.hidden = true;
    sheet.setAttribute('aria-hidden', 'true');
    for (const item of [...state.items].reverse()) {
      const before = item.next && item.next.parentNode === item.parent ? item.next : null;
      item.parent.insertBefore(item.node, before);
      item.node.hidden = item.hidden;
    }
    $('topbar').dataset.optionsOpen = state.optionsOpen;
    $('btnMore').setAttribute('aria-expanded', state.moreExpanded);
    $('btnMore').textContent = state.moreText;
    p.root.classList.remove('mobile-focus');
    p.q('[data-mobile-tools-toggle]').hidden = true;
    p.q('[data-mobile-tools-toggle]').setAttribute('aria-expanded', 'false');
    document.body.classList.remove('mobile-focus');
    mobileFocus = null;
    p.rawEd.relayout();
    p.prevEd.relayout();
    if (restoreFocus) {
      const target = p.view === 'preview' ? p.pinput : p.view === 'tree' ? p.q('[data-tree]') : p.input;
      target.focus({ preventScroll: true });
    }
  }
  window.addEventListener('resize', () => { if (mobileFocus && !mobileViewport()) exitMobileFocus(); });

  const THEMES = ['auto', 'light', 'dark'];
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const dark = prefs.theme === 'dark' || (prefs.theme === 'auto' && darkQuery.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    $('btnTheme').textContent = prefs.theme[0].toUpperCase() + prefs.theme.slice(1);
  }
  darkQuery.addEventListener('change', applyTheme);
  $('btnTheme').addEventListener('click', () => { prefs.theme = THEMES[(THEMES.indexOf(prefs.theme) + 1) % THEMES.length]; savePrefs(); applyTheme(); });

  const MAX_RECOVER_CHARS = 4500000; // stay well under the ~5 MB localStorage quota
  function persistSessionNow() {
    const cap = (t) => (t.length > 1500000 ? '' : t);
    const entry = (d) => ({
      id: d.id, text: cap(d.text), name: d.name, view: d.view, eol: d.eol, hasHandle: Boolean(d.handle), mtime: d.mtime || 0, dirty: Boolean(d.dirty),
      sel: d.sel || [0, 0], scroll: d.scroll || 0,
    });
    const payload = { ids: orderedPanes().map((p) => p.side) };
    for (const p of orderedPanes()) {
      p.snapshot();
      payload[p.side] = Object.assign(entry(p.tabs[p.tab]), { tab: p.tab, tabs: p.tabs.map(entry) });
    }
    const json = JSON.stringify(payload);
    try { sessionStorage.setItem(SESSION_KEY, json); } catch (err) { log('warn', 'session-persist-failed', { error: String(err) }); }
    if (prefs.keepDocs) {
      if (json.length > MAX_RECOVER_CHARS) { log('warn', 'recover-too-large', { chars: json.length }); return; }
      try { localStorage.setItem(RECOVER_KEY, json); } catch (err) { log('warn', 'recover-persist-failed', { error: String(err) }); }
    }
  }
  const persistSession = debounce(persistSessionNow, 500);

  /** Opt-in: also keep the open documents in localStorage, so they are back after the studio tab was closed. */
  const KEEP_BLOCKED = 'Not available on github.io: every project hosted under the same github.io account shares this browser storage, so your documents would be readable by those pages. Use the Chrome extension for this, or save your files.';
  function setKeepDocs(on) {
    if (on && SHARED_ORIGIN) { toast(KEEP_BLOCKED, 'error'); log('warn', 'keep-docs-blocked-shared-origin', {}); return; }
    prefs.keepDocs = on;
    savePrefs();
    if (on) { persistSessionNow(); toast('Your open documents are now kept in this browser and come back the next time you open the studio. Switch it off here to erase them.'); }
    else { try { localStorage.removeItem(RECOVER_KEY); } catch (err) { log('warn', 'recover-clear-failed', { error: String(err) }); } toast('Stopped keeping documents between visits; the stored copy was erased.'); }
    log('info', 'keep-docs', { on });
  }

  function toDoc(d) {
    const sel = Array.isArray(d.sel) && d.sel.length === 2 ? [Number(d.sel[0]) || 0, Number(d.sel[1]) || 0] : [0, 0];
    return {
      id: typeof d.id === 'string' && d.id ? d.id : newId(), text: String(d.text || ''), name: d.name || 'Untitled', view: VIEWS.includes(d.view) ? d.view : 'raw',
      eol: d.eol === '\r\n' ? '\r\n' : '\n', handle: null, hasHandle: Boolean(d.hasHandle), mtime: Number(d.mtime) || 0, dirty: Boolean(d.dirty), sel, scroll: Number(d.scroll) || 0, undo: [], redo: [],
    };
  }
  /** Rebuilds both panes (tabs, text, view, caret, scroll) from this tab's session, or from the kept copy when the tab is new. */
  function restoreSession() {
    try {
      let raw = sessionStorage.getItem(SESSION_KEY), source = 'session';
      if (!raw && prefs.keepDocs) { raw = localStorage.getItem(RECOVER_KEY); source = 'kept'; }
      const s = JSON.parse(raw || 'null');
      if (!s) return;
      // which panes this tab had (older sessions have just a and b)
      let ids = (Array.isArray(s.ids) ? s.ids : SIDES.filter((x) => s[x])).filter((x, i, arr) => SIDES.includes(x) && arr.indexOf(x) === i);
      if (!ids.length) ids = ['a', 'b'];
      const changed = ids.length !== orderedPanes().length || ids.some((x) => !panes[x]);
      for (const x of SIDES) { if (panes[x] && !ids.includes(x)) { panes[x].root.remove(); delete panes[x]; } }
      for (const x of ids) if (!panes[x]) createPane(x);
      if (changed) { equalWeights(); rebuildPaneRow(); applyWrap(); if (!panes[activePane && activePane.side]) setActive(firstPane()); }
      for (const side of ids) {
        const p = s[side] || {};
        const docs = (Array.isArray(p.tabs) && p.tabs.length ? p.tabs : [p]).map(toDoc);
        const pane = panes[side];
        pane.tabs = docs;
        pane.tab = Math.min(Math.max(0, Number(p.tab) || 0), docs.length - 1);
        const cur = docs[pane.tab];
        pane.input.value = cur.text; pane.name = cur.name; pane.eol = cur.eol; pane.view = cur.view; pane.docId = cur.id; pane.dirty = cur.dirty; pane.mtime = cur.mtime;
        pane.restoreView = { sel: cur.sel, scroll: cur.scroll };
      }
      log('info', 'session-restored', { source });
    } catch (err) { log('warn', 'session-restore-failed', { error: String(err) }); }
  }
  /** Re-attaches the file each restored document was linked to (the browser keeps the handles, the session only knows ids). */
  async function restoreHandles() {
    for (const pane of Object.values(panes)) {
      for (let i = 0; i < pane.tabs.length; i++) {
        const d = pane.tabs[i];
        if (!d || !d.hasHandle) continue;
        const handle = await handleStore.get(d.id);
        if (handle) { d.handle = handle; if (i === pane.tab) pane.handle = handle; } else {
          log('warn', 'handle-missing', { pane: pane.side, tab: i });
          d.hasHandle = false; d.mtime = 0;
          if (i === pane.tab) pane.mtime = 0;
        }
      }
    }
  }

  // ====================================================================== status bar (position, selection, path, document stats, line ending)
  function updateStatusNow() {
    const p = activePane || firstPane();
    const L = p.label();
    $('stLeft').textContent = !p.input.value.trim() ? '' : p.ok ? `${L}: ${p.res.label} · parsed in ${p.res.ms} ms` : `${L}: parse error`;
    // caret / selection of the editor in use
    let pos = '';
    if (p.view !== 'tree') {
      const ta = p.view === 'preview' ? p.pinput : p.input;
      const a = ta.selectionStart, b = ta.selectionEnd, before = ta.value.slice(0, a);
      let line = 1;
      for (let i = before.indexOf('\n'); i !== -1; i = before.indexOf('\n', i + 1)) line++;
      const col = a - (before.lastIndexOf('\n') + 1) + 1;
      pos = `${L} · Ln ${line.toLocaleString()}, Col ${col.toLocaleString()}${b > a ? ` (${(b - a).toLocaleString()} selected)` : ''}`;
    } else pos = L;
    $('stPos').textContent = pos;
    // the selected tree row
    const path = $('stPath');
    let pathText = '';
    if (p.selKey && p.ok && (p.view === 'tree' || p.view === 'split')) { try { pathText = pathToString(JSON.parse(p.selKey), { root: true }); } catch { pathText = ''; } }
    path.textContent = pathText;
    path.hidden = !pathText;
    // the document
    const len = p.input.value.length;
    $('stDoc').textContent = !len ? '' : p.ok ? `${p.res.label} · ${fmtBytes(len)} · ${plural(p.nodes, 'node')}${p.maxDepth !== null ? ` · depth ${p.maxDepth}` : ''}` : 'parse error';
    $('stEol').textContent = p.eol === '\r\n' ? 'CRLF' : 'LF';
  }
  function updateStatus() { clearTimeout(statusTimer); statusTimer = setTimeout(updateStatusNow, 40); }
  $('stEol').addEventListener('click', () => {
    const p = activePane || firstPane();
    p.eol = p.eol === '\r\n' ? '\n' : '\r\n';
    if (p.input.value) { p.dirty = true; p.render(); persistSession(); }
    log('info', 'eol-changed', { pane: p.side, eol: p.eol === '\r\n' ? 'crlf' : 'lf' });
    toast(`${p.label()}: lines will be saved with ${p.eol === '\r\n' ? 'CRLF' : 'LF'} endings`);
    updateStatusNow();
  });
  $('stPath').addEventListener('click', () => copyText($('stPath').textContent, 'path'));

  // ====================================================================== command palette (Ctrl/Cmd+K)
  const pal = { items: [], sel: 0, prev: null };
  function setFormat(partial) {
    Object.assign(prefs, partial);
    savePrefs();
    for (const p of Object.values(panes)) { p.pvKeep = null; p.refreshPreview(); }
  }
  function paletteCommands() {
    const p = activePane || firstPane();
    const L = p.label();
    const hasText = Boolean(p.input.value);
    const cmds = [];
    const add = (title, run, o) => cmds.push(Object.assign({ title, run }, o));
    for (const [v, name] of [['raw', 'Raw'], ['preview', 'Preview'], ['tree', 'Tree'], ['split', 'Split']]) add(`${L}: show ${name}`, () => p.setView(v, true), { hint: 'view', enabled: p.view !== v });
    add(`${L}: open file…`, () => p.open(), { hint: 'file' });
    add(`${L}: recent files…`, () => p.showRecent(p.q('[data-act="recent"]')), { hint: 'file' });
    add(`${L}: paste from clipboard`, () => p.paste(), { hint: 'file' });
    add(`${L}: save`, () => p.save(false), { hint: 'Ctrl/Cmd+S', enabled: hasText });
    add(`${L}: save as…`, () => p.save(true), { hint: 'file', enabled: hasText });
    add(`${L}: clear`, () => p.clear(), { hint: 'edit', enabled: hasText });
    for (const it of transformDefs(p)) if (!it.sep) add(`${L}: ${it.label}`, it.run, { hint: 'transform', enabled: p.ok });
    add(`${L}: apply format to raw text`, () => p.applyFormat(), { hint: 'edit', enabled: p.ok });
    add(`${L}: copy raw text`, () => copyText(p.input.value, 'raw text'), { hint: 'copy', enabled: hasText });
    add(`${L}: copy formatted output`, () => { if (p.view !== 'preview') p.setView('preview', true); copyText(p.fmtText, 'formatted output'); }, { hint: 'copy', enabled: p.ok });
    add(prefs.wrap ? 'Word wrap: turn off' : 'Word wrap: turn on', toggleWrap, { hint: 'view' });
    add(prefs.outline ? 'Outline: hide' : 'Outline: show', toggleOutline, { hint: 'view' });
    const toPreview = () => { if (p.view !== 'preview') p.setView('preview', true); };
    add(`${L}: fold view ${p.fold.on ? 'off (edit the preview)' : 'on (collapse blocks in the preview)'}`, () => { toPreview(); p.toggleFold(); }, { hint: 'preview', enabled: p.ok });
    add(`${L}: fold view: collapse all blocks`, () => { toPreview(); if (!p.fold.on) p.toggleFold(); p.foldAll(true); }, { hint: 'preview', enabled: p.ok });
    add(`${L}: fold view: expand all blocks`, () => { toPreview(); if (!p.fold.on) p.toggleFold(); p.foldAll(false); }, { hint: 'preview', enabled: p.ok });
    add(`${L}: find and replace`, () => { if (p.view === 'tree') p.setView('raw', true); (p.view === 'preview' ? p.prevEd : p.rawEd).openFind(); }, { hint: 'Ctrl/Cmd+F' });
    add(`${L}: undo edit`, () => p.undoEdit(), { hint: 'Ctrl/Cmd+Z in tree', enabled: p.undo.length > 0 });
    add(`${L}: redo edit`, () => p.redoEdit(), { hint: 'Ctrl/Cmd+Shift+Z', enabled: p.redo.length > 0 });
    add(`${L}: expand all`, () => { p.setView('tree', true); p.act_expand(); }, { hint: 'tree', enabled: p.ok });
    add(`${L}: collapse all`, () => { p.setView('tree', true); p.act_collapse(); }, { hint: 'tree', enabled: p.ok });
    add(`${L}: expand embedded JSON`, () => p.q('[data-act="embedded"]').click(), { hint: 'tree', enabled: p.ok && p.embedded > 0 });
    add(`${L}: new document tab`, () => p.newTab(), { hint: 'tabs' });
    add(`${L}: close document tab`, () => p.closeTab(p.tab), { hint: 'tabs' });
    add(`${L}: rename document tab`, () => p.renameTab(p.tab), { hint: 'tabs' });
    add(`${L}: next document tab`, () => p.stepTab(1), { hint: 'tabs', enabled: p.tabs.length > 1 });
    add(`${L}: previous document tab`, () => p.stepTab(-1), { hint: 'tabs', enabled: p.tabs.length > 1 });
    add(maxSide === p.side ? `${L}: restore size` : `${L}: maximise`, () => setMax(maxSide === p.side ? null : p.side), { hint: 'layout' });
    for (const [m, name] of [['viewer', 'Viewer'], ['compare', 'Compare'], ['validate', 'Validate against schema']]) add(`Mode: ${name}`, () => setMode(m), { hint: 'mode', enabled: prefs.mode !== m });
    const count = orderedPanes().length;
    add('Layout: one pane (the one you are in)', () => chooseLayout(1), { hint: 'layout', enabled: count > 1 && prefs.layout !== 1 });
    add(`Layout: all ${count} panes side by side`, () => chooseLayout(2), { hint: 'layout', enabled: count > 1 && prefs.layout !== 2 });
    add('Layout: reset pane sizes', () => { equalWeights(); prefs.stageSplit = 0.42; applyWeights(); applyStage(); savePrefs(); }, { hint: 'layout' });
    add('Add pane', addPane, { hint: 'panes', enabled: count < MAX_PANES });
    add(`Close pane ${p.label()}`, () => closePane(p.side), { hint: 'panes', enabled: count > 1 });
    for (const q of orderedPanes()) if (q !== p) add(`Go to pane ${q.label()}`, () => { setActive(q); }, { hint: 'panes' });
    add('Swap the two compared panes', swapPanes, { hint: 'panes', enabled: count > 1 });
    add(prefs.syncScroll ? 'Turn off synced scrolling' : 'Turn on synced scrolling', () => $('btnSync').click(), { hint: 'panes' });
    add(prefs.keepDocs ? 'Keep my documents between visits: turn off (erases the stored copy)' : 'Keep my documents between visits: turn on', () => setKeepDocs(!prefs.keepDocs), { hint: 'privacy' });
    add('Theme: cycle auto / light / dark', () => $('btnTheme').click(), { hint: 'theme' });
    for (const [k, name] of [['auto', 'same as input'], ['json', 'JSON'], ['python', 'Python'], ['js', 'JavaScript / JSON5'], ...Object.entries(JSS.convert.CONVERTERS).map(([key, c]) => [key, c.label])]) add(`Preview format: ${name}`, () => setFormat({ outStyle: k }), { hint: 'format', enabled: prefs.outStyle !== k });
    for (const [k, name] of [['2', '2 spaces'], ['4', '4 spaces'], ['tab', 'tab'], ['0', 'minified']]) add(`Preview indent: ${name}`, () => setFormat({ indent: k }), { hint: 'format', enabled: prefs.indent !== k });
    add(prefs.sort ? 'Preview: do not sort keys' : 'Preview: sort keys', () => setFormat({ sort: !prefs.sort }), { hint: 'format' });
    return cmds.filter((c) => c.enabled !== false);
  }
  function renderPalette() {
    const words = $('palInput').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    pal.items = paletteCommands()
      .map((c) => ({ c, hay: `${c.title} ${c.hint || ''}`.toLowerCase() }))
      .filter((x) => words.every((w) => x.hay.includes(w)))
      .sort((a, b) => (words.length ? a.hay.indexOf(words[0]) - b.hay.indexOf(words[0]) : 0))
      .map((x) => x.c);
    pal.sel = Math.min(pal.sel, Math.max(0, pal.items.length - 1));
    const list = $('palList');
    list.replaceChildren();
    if (!pal.items.length) list.append(h('li', { class: 'none', text: 'No matching command' }));
    pal.items.forEach((c, i) => {
      const li = h('li', { role: 'option', id: `pal-${i}`, 'aria-selected': String(i === pal.sel), class: i === pal.sel ? 'sel' : null }, h('span', { text: c.title }), h('span', { class: 'hint', text: c.hint || '' }));
      li.addEventListener('mousedown', (e) => { e.preventDefault(); runPalette(i); });
      list.append(li);
    });
    $('palInput').setAttribute('aria-activedescendant', pal.items.length ? `pal-${pal.sel}` : '');
    const cur = list.querySelector('.sel');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }
  function openPalette() {
    pal.prev = document.activeElement;
    pal.sel = 0;
    $('palette').hidden = false;
    $('palInput').value = '';
    renderPalette();
    $('palInput').focus();
    log('debug', 'palette-open', {});
  }
  function closePalette(refocus) {
    $('palette').hidden = true;
    if (refocus && pal.prev && pal.prev.focus && document.contains(pal.prev)) pal.prev.focus();
  }
  function runPalette(i) {
    const c = pal.items[i];
    if (!c) return;
    closePalette(true);
    log('info', 'palette-run', { command: c.title });
    try { c.run(); } catch (err) { log('error', 'palette-command-failed', { command: c.title, error: String(err) }); toast(`Command failed: ${err.message || err}`, 'error'); }
  }
  $('palInput').addEventListener('input', () => { pal.sel = 0; renderPalette(); });
  $('palInput').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (pal.items.length) { pal.sel = (pal.sel + (e.key === 'ArrowDown' ? 1 : -1) + pal.items.length) % pal.items.length; renderPalette(); } }
    else if (e.key === 'Enter') { e.preventDefault(); runPalette(pal.sel); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(true); }
  });
  $('palette').addEventListener('mousedown', (e) => { if (e.target === $('palette')) closePalette(true); });
  $('btnPalette').addEventListener('click', openPalette);

  // ====================================================================== drag & drop
  let dragDepth = 0;
  const hasFiles = (e) => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('dropOverlay').hidden = false; } });
  window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('dropOverlay').hidden = true; } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $('dropOverlay').hidden = true;
    const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file');
    const targetEl = e.target.closest ? e.target.closest('.docpane') : null;
    log('info', 'drop', { count: items.length, onPane: targetEl ? targetEl.dataset.pane : null });
    // File handles must be requested synchronously inside the event.
    const pending = items.map((i) => ({ handle: i.getAsFileSystemHandle ? i.getAsFileSystemHandle() : Promise.resolve(null), file: i.getAsFile() }));
    const loaded = [];
    for (const p of pending) {
      try {
        const handle = await p.handle;
        if (handle && handle.kind === 'directory') { toast('Folders are not supported, drop files instead.', 'error'); continue; }
        const file = handle ? await handle.getFile() : p.file;
        const f = await readTextFile(file);
        loaded.push(Object.assign({ handle: handle && handle.kind === 'file' ? handle : null }, f));
      } catch (err) { log('error', 'drop-failed', { error: String(err) }); toast(`Could not open the file: ${err.message || err}`, 'error'); }
    }
    if (!loaded.length) return;
    // dropped on a pane: that pane first; one file: the first empty visible pane; several: one pane each, the rest as extra tabs in the last pane
    const visible = visiblePanes();
    let order;
    if (targetEl && panes[targetEl.dataset.pane]) { const first = panes[targetEl.dataset.pane]; order = [first, ...orderedPanes().filter((p) => p !== first)]; }
    else if (loaded.length === 1) order = [visible.find((p) => !p.text.trim()) || visible[0]];
    else order = orderedPanes();
    loaded.forEach((f, i) => order[Math.min(i, order.length - 1)].setFile(f));
  });

  // ====================================================================== hand-off & boot
  function applyPending(data) {
    if (!data) return;
    if (data.error) { toast(data.error, 'error'); return; }
    if (typeof data.text === 'string') {
      log('info', 'handoff-received', { chars: data.text.length, source: data.source });
      firstPane().setFile({ text: data.text, name: data.name || 'From page' });
      toast(data.source === 'selection' ? 'Loaded the selected text' : 'Loaded the JSON from the page');
    }
  }
  async function openFromUrl(src) {
    let url;
    try { url = new URL(src); } catch { return toast('Invalid URL.', 'error'); }
    if (url.protocol !== 'file:') return toast('Only file:// URLs can be opened this way.', 'error');
    log('info', 'open-url', { protocol: url.protocol });
    try {
      const res = await fetch(src, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length > MAX_FILE_BYTES) throw new Error('File is larger than the 50 MB limit.');
      assertText('This file', text);
      firstPane().setFile({ text, name: decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || 'document.json') });
    } catch (err) {
      log('error', 'open-url-failed', { error: String(err) });
      const allowed = await (window.chrome && chrome.extension && chrome.extension.isAllowedFileSchemeAccess ? chrome.extension.isAllowedFileSchemeAccess() : Promise.resolve(undefined)).catch(() => undefined);
      toast(`Could not load the file: ${err.message || err}.${allowed === false ? ' Turn on “Allow access to file URLs” for JSON Studio in chrome://extensions, or use Open.' : ''}`, 'error');
    }
  }

  window.addEventListener('beforeunload', persistSessionNow);
  document.addEventListener('visibilitychange', () => { if (document.hidden) persistSessionNow(); });
  document.addEventListener('keydown', (e) => {
    const mod = (e.metaKey || e.ctrlKey) && !e.altKey;
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      (activePane || firstPane()).save(e.shiftKey);
    } else if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('palette').hidden) openPalette(); else closePalette(true);
    } else if (mod && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      const p = activePane || firstPane();
      p.setView(VIEWS[(VIEWS.indexOf(p.view) + 1) % VIEWS.length], true);
    } else if (e.key === 'Escape' && mobileFocus && $('palette').hidden && !openMenu) {
      if (mobileFocus.pane.q('[data-mobile-tools]').hidden) exitMobileFocus();
      else closeMobileTools(mobileFocus.pane);
    } else if (e.key === 'Escape' && maxSide && $('palette').hidden && !openMenu) setMax(null);
  });

  (async function boot() {
    log('info', 'boot', {});
    C.tab = prefs.ctab;
    const o = prefs.cmp;
    $('oOrder').checked = o.order; $('oArray').value = o.array; $('oArrayKey').value = o.arrayKey; $('oIgnore').value = o.ignore;
    $('oTol').value = o.tol; $('oCase').checked = o.caseI; $('oTrim').checked = o.trim; $('oMissing').checked = o.missing; $('cCollapse').checked = o.collapse;
    $('oArrayKey').hidden = o.array !== 'key';
    for (const p of Object.values(panes)) p.q('[data-depth]').value = String(p.depth);
    if (!IS_EXTENSION) $('linkExt').hidden = false;
    if (!window.showOpenFilePicker) for (const b of document.querySelectorAll('[data-act="recent"]')) b.hidden = true; // no file handles to remember here
    applyTheme();
    applyRatios();
    applySync();
    applyWrap();
    restoreSession();
    await restoreHandles();
    handleStore.prune();
    setMode(prefs.mode);

    const params = new URLSearchParams(location.search);
    const handoffId = params.get('h');
    const src = params.get('src');
    if (handoffId || src) history.replaceState(null, '', location.pathname);

    await Promise.all(orderedPanes().map((p) => p.reload()));
    updateStatusNow();

    if (handoffId && window.chrome && chrome.storage && chrome.storage.session) {
      try {
        const key = PENDING_PREFIX + handoffId;
        const got = await chrome.storage.session.get(key);
        await chrome.storage.session.remove(key);
        if (got[key]) applyPending(got[key]); else log('warn', 'handoff-missing', {});
      } catch (err) { log('error', 'handoff-read-failed', { error: String(err) }); }
    }
    if (src) await openFromUrl(src);
  })();
})();
