#!/usr/bin/env node
/*
 * Playground server - implements PROTOCOL.md.
 * Serves the page, accepts browser messages, holds the Claude status, and
 * assembles SESSION/content.(html|md) into playground.html whenever it changes.
 * Node >= 18, CommonJS, zero npm deps (pinned vendored single files only).
 * Loopback-only bind IS the security boundary - no tokens.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const marked = require('./vendor/marked.min.js');

const MAX_BODY_BYTES = 65536;
const MAX_MESSAGES = 5000;
const MAX_NOTE = 300;
const MAX_CHOICES = 4;
const MAX_LABEL = 60;
const MAX_ACTION = 50;
const TICK_MS = 300;
const DEBOUNCE_MS = 150;

const args = { dir: null, title: 'Playground' };
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--dir' && process.argv[i + 1]) args.dir = path.resolve(process.argv[++i]);
  else if (process.argv[i] === '--title' && process.argv[i + 1] !== undefined) args.title = process.argv[++i];
}
if (!args.dir) {
  console.error('Usage: node server.js --dir <abs session dir> [--title "<page title>"]');
  process.exit(1);
}

const DIR = args.dir;
const HTML_PATH = path.join(DIR, 'playground.html');
const CONTENT_HTML = path.join(DIR, 'content.html');
const CONTENT_MD = path.join(DIR, 'content.md');
const DIFF_PATH = path.join(DIR, 'diff.patch');
const MESSAGES_PATH = path.join(DIR, 'messages.jsonl');
const SERVER_JSON = path.join(DIR, 'server.json');

fs.mkdirSync(DIR, { recursive: true });

/* ---------- assembly (PROTOCOL.md "Assembly") ---------- */

// Shell, snippet and vendors are read once at boot; unreadable files or bad
// shell markers crash here, which start.js surfaces via the server.log tail.
const vendor = (f) => fs.readFileSync(path.join(__dirname, 'vendor', f), 'utf8');
const SHELL = fs.readFileSync(path.join(__dirname, 'shell.html'), 'utf8');
const SNIPPET = fs.readFileSync(path.join(__dirname, 'snippet.html'), 'utf8');
// The content-root opening tag doubles as the vendor-block anchor: vendors
// must sit OUTSIDE the morph boundary or every morph would re-diff (and the
// re-exec pass re-run) ~350 KB of libraries.
const CONTENT_ROOT_TAG = '<main id="pg-content-root">';
for (const marker of ['<!-- PG:CONTENT -->', '<!-- PG:SNIPPET -->', CONTENT_ROOT_TAG]) {
  if (SHELL.split(marker).length !== 2) throw new Error(`shell.html must contain exactly one ${marker}`);
}

const VENDOR_BLOCK = [
  ...['pico.classless.min.css', 'diff2html.min.css', 'highlight-theme.min.css']
    .map((f) => `<style>\n${vendor(f)}\n</style>`),
  ...['alpine.min.js', 'idiomorph.min.js', 'highlight.min.js', 'mermaid.min.js',
    'chart.umd.js', 'd3.v7.min.js', 'diff2html.min.js']
    .map((f) => `<script>\n${vendor(f)}\n</script>`)
].join('\n');

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function assemble(contentHtml, diffText) {
  let page = SHELL.replace('<!-- PG:SNIPPET -->', () => SNIPPET);
  // The exactly-once check covers shell + snippet only: content is free to
  // mention the runtime banner (e.g. a review of this repo).
  if (page.split('BEGIN PG RUNTIME').length !== 2) {
    throw new Error('shell + snippet do not contain the runtime block exactly once');
  }
  page = page.replace(CONTENT_ROOT_TAG, () => `${VENDOR_BLOCK}\n${CONTENT_ROOT_TAG}`);
  let filling = contentHtml;
  if (diffText) {
    // Inside the morph boundary (tiny, idempotent on re-exec); <-escaped so a
    // diff containing "</script>" cannot break out.
    filling = `<script>window.PG_DIFF=${JSON.stringify(diffText).replace(/</g, '\\u003c')}</script>\n${contentHtml}`;
  }
  page = page.replace('<!-- PG:CONTENT -->', () => filling);
  return page.replaceAll('<!-- PG:TITLE -->', escapeHtml(args.title));
}

// Atomic publish: the browser must never poll into a half-written page. On
// Windows, renaming over an open file can transiently EPERM - retry briefly,
// then fall back to a plain write.
function publish(page) {
  const tmp = HTML_PATH + '.tmp';
  fs.writeFileSync(tmp, page);
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.renameSync(tmp, HTML_PATH);
      return;
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') break;
      const until = Date.now() + 20;
      while (Date.now() < until) { /* brief sync wait */ }
    }
  }
  fs.writeFileSync(HTML_PATH, page);
  try { fs.unlinkSync(tmp); } catch { /* best effort */ }
}

const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
const readOr = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

function rebuild() {
  const md = readOr(CONTENT_MD); // .md wins when both exist (PROTOCOL.md)
  const html = md === null ? readOr(CONTENT_HTML) : null;
  const source = md ?? html;
  if (source === null || source.trim() === '') return; // nothing yet / torn write
  try {
    publish(assemble(md !== null ? marked.parse(md) : html, readOr(DIFF_PATH)));
  } catch (e) {
    process.stderr.write(`ASSEMBLY FAILED: ${e.message} (previous page kept)\n`);
  }
}

// One ticker is the whole change-detection mechanism (no fs.watch): stamp the
// sources every 300 ms, debounce 150 ms to coalesce editor truncate+write.
const sourceStamp = () => `${mtime(CONTENT_HTML)}:${mtime(CONTENT_MD)}:${mtime(DIFF_PATH)}`;
let lastStamp = sourceStamp();
let rebuildTimer = null;

setInterval(() => {
  const stamp = sourceStamp();
  if (stamp !== lastStamp) {
    lastStamp = stamp;
    if (!rebuildTimer) {
      rebuildTimer = setTimeout(() => { rebuildTimer = null; rebuild(); }, DEBOUNCE_MS);
    }
  }
}, TICK_MS).unref();

// Boot-time assembly (crash/resume recovery + runtime upgrades): any input
// newer than the published page - content sources, but also the shell and
// snippet themselves - means the page on disk is stale.
if (Math.max(
  mtime(CONTENT_HTML), mtime(CONTENT_MD), mtime(DIFF_PATH),
  mtime(path.join(__dirname, 'shell.html')), mtime(path.join(__dirname, 'snippet.html'))
) > mtime(HTML_PATH)) rebuild();

/* ---------- messages + Claude status ---------- */

// Boot repair: truncate a partial trailing line (crash mid-append) and
// continue ids from the highest parseable id.
function repairAndCountMessages() {
  const raw = readOr(MESSAGES_PATH);
  if (raw === null) return 0;
  if (raw.length > 0 && !raw.endsWith('\n')) {
    fs.writeFileSync(MESSAGES_PATH, raw.slice(0, raw.lastIndexOf('\n') + 1));
  }
  let highest = 0;
  for (const line of raw.split('\n')) {
    try {
      const m = JSON.parse(line);
      if (m && typeof m.id === 'number' && m.id > highest) highest = m.id;
    } catch { /* corrupt line: the watcher skips it too */ }
  }
  return highest;
}

let lastMessageId = repairAndCountMessages();

// Latest-only Claude->browser status - not a chat. In-memory, reset on boot.
let claudeStatus = { state: 'idle', note: '', choices: [], seq: 0, ts: null };

function setClaudeStatus(state, note = '', choices = []) {
  claudeStatus = {
    state,
    note: typeof note === 'string' ? note.slice(0, MAX_NOTE) : '',
    choices,
    seq: claudeStatus.seq + 1,
    ts: new Date().toISOString()
  };
}

// Sanitize-not-reject (PROTOCOL.md): invalid entries are dropped, fields
// truncated. The server is the only clamping site.
function sanitizeChoices(choices) {
  if (!Array.isArray(choices)) return [];
  const out = [];
  for (const c of choices) {
    if (out.length >= MAX_CHOICES) break;
    if (!c || typeof c !== 'object' || typeof c.label !== 'string') continue;
    const hasAction = typeof c.action === 'string';
    if (hasAction === (typeof c.text === 'string')) continue; // exactly one of action | text
    const clean = { label: c.label.slice(0, MAX_LABEL) };
    if (hasAction) {
      clean.action = c.action.slice(0, MAX_ACTION);
      if (c.data && typeof c.data === 'object' && !Array.isArray(c.data)) clean.data = c.data;
    } else {
      clean.text = c.text.slice(0, MAX_NOTE);
    }
    out.push(clean);
  }
  return out;
}

/* ---------- http ---------- */

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// Reads a JSON body under the 64 KiB cap (declared length AND a hard read
// cap). Replies itself and returns undefined on any rejection.
async function readJsonBody(req, res) {
  if (parseInt(req.headers['content-length'] || '0', 10) > MAX_BODY_BYTES) {
    sendJson(res, 413, { ok: false, error: 'too_large' });
    req.destroy();
    return undefined;
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        sendJson(res, 413, { ok: false, error: 'too_large' });
        req.destroy();
        return undefined;
      }
      chunks.push(chunk);
    }
  } catch {
    return undefined; // destroyed mid-stream
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    sendJson(res, 400, { ok: false, error: 'bad_json' });
    return undefined;
  }
}

async function handleMessage(req, res) {
  const msg = await readJsonBody(req, res);
  if (msg === undefined) return;
  if (!msg || typeof msg !== 'object' || !['user-input', 'action'].includes(msg.type)) {
    return sendJson(res, 400, { ok: false, error: 'bad_type' });
  }
  if (msg.type === 'user-input' && (typeof msg.text !== 'string' || msg.text === '')) {
    return sendJson(res, 400, { ok: false, error: 'bad_text' });
  }
  if (msg.type === 'action') {
    if (typeof msg.action !== 'string' || msg.action === '') {
      return sendJson(res, 400, { ok: false, error: 'bad_action' });
    }
    msg.action = msg.action.slice(0, MAX_ACTION);
  }
  if (lastMessageId >= MAX_MESSAGES) return sendJson(res, 429, { ok: false, error: 'too_many_messages' });

  msg.id = ++lastMessageId;
  msg.ts = new Date().toISOString();
  const line = JSON.stringify(msg);
  try {
    fs.appendFileSync(MESSAGES_PATH, line + '\n'); // sync: trivially ordered
  } catch {
    lastMessageId--;
    return sendJson(res, 500, { ok: false, error: 'write_failed' });
  }
  process.stdout.write(line + '\n');
  setClaudeStatus('working'); // indicator starts before Claude does anything
  sendJson(res, 200, { ok: true, id: msg.id });
}

async function handleClaudeStatus(req, res) {
  const body = await readJsonBody(req, res);
  if (body === undefined) return;
  if (!body || typeof body !== 'object' || !['working', 'idle'].includes(body.state)) {
    return sendJson(res, 400, { ok: false, error: 'bad_state' });
  }
  setClaudeStatus(body.state, body.note, sanitizeChoices(body.choices));
  sendJson(res, 200, { ok: true, seq: claudeStatus.seq });
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && url === '/') {
    fs.readFile(HTML_PATH, (err, buf) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('No playground yet - Claude has not generated this page. Refresh once it has.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  } else if (req.method === 'GET' && url === '/api/status') {
    sendJson(res, 200, {
      ok: true,
      app: 'playgrounds',
      pid: process.pid,
      dir: DIR.replaceAll('\\', '/'),
      htmlVersion: mtime(HTML_PATH),
      lastMessageId,
      claude: claudeStatus
    });
  } else if (req.method === 'POST' && url === '/api/message') {
    handleMessage(req, res);
  } else if (req.method === 'POST' && url === '/api/claude-status') {
    handleClaudeStatus(req, res);
  } else if (req.method === 'POST' && url === '/api/shutdown') {
    sendJson(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 250);
  } else {
    sendJson(res, 404, { ok: false, error: 'not_found' });
  }
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.writeFileSync(SERVER_JSON, JSON.stringify({ port, pid: process.pid, dir: DIR.replaceAll('\\', '/') }, null, 2) + '\n');
  process.stdout.write(`PLAYGROUND READY http://127.0.0.1:${port}/\n`);
});
