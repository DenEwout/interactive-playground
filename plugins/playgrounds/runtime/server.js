#!/usr/bin/env node
/*
 * Playground server - implements PROTOCOL.md.
 * Zero dependencies, CommonJS, Node >= 14.
 * Change PROTOCOL.md first, then this file, then run scripts/smoke-test.js.
 */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var assembler = require('./assemble.js');

var MAX_BODY_BYTES = 65536;
var MAX_MESSAGES = 5000;
var NONCE_LRU_SIZE = 20;
var MAX_NOTE_CHARS = 300;
var MAX_CHOICES = 4;
var MAX_CHOICE_LABEL_CHARS = 60;
var MAX_CHOICE_ACTION_CHARS = 50;
var VALID_TYPES = ['user-input', 'action'];
var VALID_CLAUDE_STATES = ['working', 'idle'];

// Long-poll (PROTOCOL.md "Long-poll"): park /api/status?wait=1 responses until
// the state changes. PG_TEST_WAIT_MS shortens the park timeout in tests only.
var MAX_PARKED = 32;
var HTML_FLUSH_DEBOUNCE_MS = 150;
var WAIT_TIMEOUT_MS = (function () {
  var t = parseInt(process.env.PG_TEST_WAIT_MS || '', 10);
  return isNaN(t) ? 25000 : Math.max(50, t);
})();

function parseArgs(argv) {
  var args = { dir: null };
  for (var i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      args.dir = path.resolve(argv[i + 1]);
      i++;
    }
  }
  return args;
}

var args = parseArgs(process.argv);
if (!args.dir) {
  process.stderr.write('Usage: node server.js --dir <absolute session dir>\n');
  process.exit(1);
}

var DIR = args.dir;
var HTML_PATH = path.join(DIR, 'playground.html');
var CONTENT_PATH = path.join(DIR, 'content.html');
var SHELL_PATH = path.join(DIR, 'shell.html');
var MESSAGES_PATH = path.join(DIR, 'messages.jsonl');
var SERVER_JSON_PATH = path.join(DIR, 'server.json');

fs.mkdirSync(DIR, { recursive: true });

// Boot repair + id continuation (PROTOCOL.md): a crash mid-append can leave a
// trailing partial line - truncate it so the next append starts on a clean
// line, then continue ids from the highest *parseable* id (corrupt lines are
// skipped here exactly as the watcher skips them).
function repairAndCountMessages() {
  var raw;
  try {
    raw = fs.readFileSync(MESSAGES_PATH, 'utf8');
  } catch (e) {
    return 0;
  }
  if (raw.length > 0 && raw.charAt(raw.length - 1) !== '\n') {
    raw = raw.slice(0, raw.lastIndexOf('\n') + 1);
    fs.writeFileSync(MESSAGES_PATH, raw);
  }
  var highest = 0;
  var lines = raw.split('\n');
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/\r/g, '').trim();
    if (line === '') continue;
    try {
      var m = JSON.parse(line);
      if (m && typeof m.id === 'number' && m.id > highest) highest = m.id;
    } catch (e2) { /* corrupt line: ignored, the watcher skips it too */ }
  }
  return highest;
}

var lastMessageId = repairAndCountMessages();
var recentNonces = []; // LRU of last accepted nonces

// Per-session control token (PROTOCOL.md): authorizes /api/claude-status and
// /api/shutdown. Lives in server.json, never in the served page.
var TOKEN = crypto.randomBytes(16).toString('hex');

function checkToken(req, res) {
  var got = req.headers['x-pg-token'];
  var ok = false;
  if (typeof got === 'string' && got.length === TOKEN.length) {
    try {
      ok = crypto.timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(TOKEN, 'utf8'));
    } catch (e) {
      ok = false;
    }
  }
  if (ok) return true;
  sendJson(res, 403, { ok: false, error: 'bad_token' });
  return false;
}

// Transient Claude->browser status (PROTOCOL.md "Claude status channel").
// One latest-only object - not a chat log. In-memory: reset on boot, never persisted.
var claudeStatus = { state: 'idle', note: '', choices: [], seq: 0, ts: null };

// Returns the sanitized choices array, or null when the shape is invalid.
function sanitizeChoices(choices) {
  if (choices === undefined || choices === null) return [];
  if (!Array.isArray(choices) || choices.length > MAX_CHOICES) return null;
  var out = [];
  for (var i = 0; i < choices.length; i++) {
    var c = choices[i];
    if (!c || typeof c !== 'object' || typeof c.label !== 'string') return null;
    var hasAction = typeof c.action === 'string';
    var hasText = typeof c.text === 'string';
    if (hasAction === hasText) return null; // exactly one of action | text
    if (c.data !== undefined && (typeof c.data !== 'object' || c.data === null || Array.isArray(c.data))) return null;
    var clean = { label: c.label.slice(0, MAX_CHOICE_LABEL_CHARS) };
    if (hasAction) {
      clean.action = c.action.slice(0, MAX_CHOICE_ACTION_CHARS);
      if (c.data !== undefined) clean.data = c.data;
    } else {
      clean.text = c.text.slice(0, MAX_NOTE_CHARS);
    }
    out.push(clean);
  }
  return out;
}

function setClaudeStatus(state, note, choices) {
  claudeStatus = {
    state: state,
    note: typeof note === 'string' ? note.slice(0, MAX_NOTE_CHARS) : '',
    choices: choices || [],
    seq: claudeStatus.seq + 1,
    ts: new Date().toISOString()
  };
  // Wake parked long-polls right away: a seq bump is exactly what they wait on.
  flushChangedWaits();
}

function sendJson(res, status, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function notFound(res) {
  sendJson(res, 404, { ok: false, error: 'not_found' });
}

// In-memory copy of playground.html, invalidated by the same fs.watch that
// tracks htmlVersion. Only trusted while the watch is healthy; responses are
// byte-identical to a disk read (PROTOCOL.md Routes).
var htmlCache = null;

function serveHtmlBuffer(res, buf) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(buf);
}

function serveHtml(res) {
  if (htmlWatchOk && htmlCache) {
    serveHtmlBuffer(res, htmlCache);
    return;
  }
  fs.readFile(HTML_PATH, function (err, buf) {
    if (err) {
      res.writeHead(404, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><title>Playground</title>' +
        '<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;' +
        'display:flex;align-items:center;justify-content:center;height:100vh;margin:0}' +
        'div{text-align:center}</style></head><body><div>' +
        '<h1>No playground yet</h1>' +
        '<p>Claude has not generated the playground for this session yet.<br>' +
        'This page will work once <code>playground.html</code> exists &mdash; just refresh.</p>' +
        '</div></body></html>'
      );
      return;
    }
    if (htmlWatchOk) htmlCache = buf;
    serveHtmlBuffer(res, buf);
  });
}

function statHtmlVersion() {
  try {
    return fs.statSync(HTML_PATH).mtimeMs;
  } catch (e) {
    return 0;
  }
}

// Server-side assembly (PROTOCOL.md "Assembly"): wrap content.html in
// shell.html + snippet and publish playground.html atomically. Failures keep
// the previous page live and go to stderr (-> server.log).
function statMtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch (e) {
    return 0;
  }
}

function rebuild() {
  var contentText;
  try {
    contentText = fs.readFileSync(CONTENT_PATH, 'utf8');
  } catch (e) {
    return; // no content yet: nothing to assemble
  }
  // Torn-write guard: a truncate-then-write editor can expose an empty file
  // for a moment; the write event that follows schedules the real rebuild.
  if (contentText.replace(/\s/g, '') === '') return;
  var shellText;
  try {
    shellText = fs.readFileSync(SHELL_PATH, 'utf8');
  } catch (e) {
    process.stderr.write('ASSEMBLY SKIPPED: no shell.html in ' + DIR + ' (run start.js --shell)\n');
    return;
  }
  var result;
  try {
    result = assembler.assemble({ shellText: shellText, contentText: contentText });
  } catch (e) {
    process.stderr.write('ASSEMBLY FAILED: ' + e.message + ' (previous page kept)\n');
    return;
  }
  try {
    assembler.publish(HTML_PATH, result.page);
  } catch (e) {
    process.stderr.write('ASSEMBLY FAILED: cannot publish (' + e.message + ')\n');
  }
}

// Debounced rebuild: coalesces an editor's truncate+write pair and rapid edit
// bursts; the publish it produces is then picked up by the html machinery
// below (cache invalidation, htmlVersion bump, long-poll wake).
var rebuildTimer = null;

function scheduleRebuild() {
  if (rebuildTimer) return;
  rebuildTimer = setTimeout(function () {
    rebuildTimer = null;
    rebuild();
  }, HTML_FLUSH_DEBOUNCE_MS);
}

// /api/status is polled once a second per tab: cache the mtime and refresh it
// from fs.watch instead of stat-ing on every request (PROTOCOL.md).
var cachedHtmlVersion = statHtmlVersion();
var htmlWatchOk = false;
try {
  var htmlWatcher = fs.watch(DIR, function (evt, name) {
    var n = name ? name.toString() : '';
    if (!name || n === 'content.html' || n === 'shell.html') {
      scheduleRebuild();
    }
    if (!name || n === 'playground.html') {
      htmlCache = null;
      fs.stat(HTML_PATH, function (err, st) {
        var v = (err || !st) ? 0 : st.mtimeMs;
        if (v !== cachedHtmlVersion) {
          cachedHtmlVersion = v;
          scheduleHtmlFlush();
        }
      });
    }
  });
  // The FSWatcher can error asynchronously (session dir deleted/renamed);
  // without a listener that is an uncaught exception that kills the server.
  htmlWatcher.on('error', function () { htmlWatchOk = false; });
  htmlWatchOk = true;
} catch (e) { /* fs.watch unavailable on this platform: stat per request */ }

// Boot-time assembly (crash/resume recovery): content newer than the
// published page means the last rebuild never happened.
(function () {
  var contentM = statMtime(CONTENT_PATH);
  if (contentM === 0) return;
  var htmlM = statHtmlVersion();
  if (htmlM === 0 || contentM > htmlM || statMtime(SHELL_PATH) > htmlM) rebuild();
})();

// When fs.watch is unavailable, a 500 ms mtime poll on the assembly sources
// replaces the event trigger (PROTOCOL.md Assembly).
if (!htmlWatchOk) {
  var lastSourceStamp = String(statMtime(CONTENT_PATH)) + ':' + String(statMtime(SHELL_PATH));
  setInterval(function () {
    var stamp = String(statMtime(CONTENT_PATH)) + ':' + String(statMtime(SHELL_PATH));
    if (stamp !== lastSourceStamp) {
      lastSourceStamp = stamp;
      scheduleRebuild();
    }
  }, 500).unref();
}

function htmlVersion() {
  return htmlWatchOk ? cachedHtmlVersion : statHtmlVersion();
}

function statusBody() {
  return { ok: true, htmlVersion: htmlVersion(), lastMessageId: lastMessageId, claude: claudeStatus };
}

// Parked long-poll responses (PROTOCOL.md "Long-poll"). Each entry waits for
// the html version or the Claude seq to move away from its `since` values;
// a per-entry timer answers with the unchanged status after WAIT_TIMEOUT_MS.
var parkedWaits = [];

function removeWait(w) {
  var i = parkedWaits.indexOf(w);
  if (i !== -1) parkedWaits.splice(i, 1);
}

function respondWait(w) {
  clearTimeout(w.timer);
  sendJson(w.res, 200, statusBody());
}

function flushChangedWaits() {
  if (parkedWaits.length === 0) { syncWaitFallbackTicker(); return; }
  var hv = String(htmlVersion());
  var ready = [];
  for (var i = 0; i < parkedWaits.length; i++) {
    var w = parkedWaits[i];
    if (hv !== w.sinceHtml || claudeStatus.seq !== w.sinceSeq) ready.push(w);
  }
  for (var j = 0; j < ready.length; j++) {
    removeWait(ready[j]);
    respondWait(ready[j]);
  }
  syncWaitFallbackTicker();
}

function flushAllWaits() {
  var all = parkedWaits.splice(0, parkedWaits.length);
  for (var i = 0; i < all.length; i++) respondWait(all[i]);
  syncWaitFallbackTicker();
}

function parkWait(res, sinceHtml, sinceSeq) {
  var w = { res: res, sinceHtml: sinceHtml, sinceSeq: sinceSeq, timer: null };
  w.timer = setTimeout(function () {
    removeWait(w);
    respondWait(w);
    syncWaitFallbackTicker();
  }, WAIT_TIMEOUT_MS);
  res.on('close', function () {
    clearTimeout(w.timer);
    removeWait(w);
    syncWaitFallbackTicker();
  });
  parkedWaits.push(w);
  syncWaitFallbackTicker();
}

// Html changes normally wake parked waits via fs.watch. When fs.watch is
// unavailable, a 500 ms ticker (only while something is parked) keeps the
// long-poll honest instead of letting it sleep through edits.
var waitFallbackTicker = null;

function syncWaitFallbackTicker() {
  var need = !htmlWatchOk && parkedWaits.length > 0;
  if (need && !waitFallbackTicker) {
    waitFallbackTicker = setInterval(flushChangedWaits, 500);
  } else if (!need && waitFallbackTicker) {
    clearInterval(waitFallbackTicker);
    waitFallbackTicker = null;
  }
}

// Debounced wake on html change: coalesces the tmp+rename double event of an
// atomic publish and rapid consecutive Edits into one browser reload.
var htmlFlushTimer = null;

function scheduleHtmlFlush() {
  if (htmlFlushTimer) return;
  htmlFlushTimer = setTimeout(function () {
    htmlFlushTimer = null;
    flushChangedWaits();
  }, HTML_FLUSH_DEBOUNCE_MS);
}

function handleStatus(req, res) {
  var qs = (req.url || '').split('?')[1] || '';
  if (/(^|&)wait=1(&|$)/.test(qs) && parkedWaits.length < MAX_PARKED) {
    var m = /(^|&)since=([^&]*)/.exec(qs);
    var since = m ? decodeURIComponent(m[2]) : '';
    var cut = since.lastIndexOf(':');
    if (cut > 0 && cut < since.length - 1) {
      var sinceHtml = since.slice(0, cut);
      var sinceSeq = parseInt(since.slice(cut + 1), 10);
      if (!isNaN(sinceSeq) && String(htmlVersion()) === sinceHtml && claudeStatus.seq === sinceSeq) {
        parkWait(res, sinceHtml, sinceSeq);
        return;
      }
    }
    // absent/garbage `since` or already-changed state: answer immediately
  }
  sendJson(res, 200, statusBody());
}

// Appends are async but serialized through this queue so file order always
// matches id order - the watcher's cursor depends on that (PROTOCOL.md).
var appendQueue = [];
var appending = false;

function enqueueAppend(line, cb) {
  appendQueue.push({ line: line, cb: cb });
  drainAppends();
}

function drainAppends() {
  if (appending || appendQueue.length === 0) return;
  appending = true;
  var batch = appendQueue.splice(0, appendQueue.length);
  var data = '';
  for (var i = 0; i < batch.length; i++) data += batch[i].line + '\n';
  fs.appendFile(MESSAGES_PATH, data, function (err) {
    appending = false;
    for (var j = 0; j < batch.length; j++) batch[j].cb(err);
    drainAppends();
  });
}

// Reads a JSON request body, enforcing the 64 KiB cap (declared length AND a
// hard read cap, against lying headers). Replies 413/400 itself; calls
// onObject(parsed) only on success.
function readJsonBody(req, res, onObject) {
  var declared = parseInt(req.headers['content-length'] || '0', 10);
  if (declared > MAX_BODY_BYTES) {
    sendJson(res, 413, { ok: false, error: 'too_large' });
    req.destroy();
    return;
  }

  var chunks = [];
  var received = 0;
  var rejected = false;

  req.on('data', function (chunk) {
    if (rejected) return;
    received += chunk.length;
    if (received > MAX_BODY_BYTES) {
      rejected = true;
      sendJson(res, 413, { ok: false, error: 'too_large' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', function () {
    if (rejected) return;
    var obj;
    try {
      obj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'bad_json' });
      return;
    }
    onObject(obj);
  });
}

function handleMessage(req, res) {
  readJsonBody(req, res, function (msg) {
    if (!msg || typeof msg !== 'object' || VALID_TYPES.indexOf(msg.type) === -1) {
      sendJson(res, 400, { ok: false, error: 'bad_type' });
      return;
    }
    if (msg.type === 'user-input' && (typeof msg.text !== 'string' || msg.text === '')) {
      sendJson(res, 400, { ok: false, error: 'bad_text' });
      return;
    }
    if (msg.type === 'action') {
      if (typeof msg.action !== 'string' || msg.action === '') {
        sendJson(res, 400, { ok: false, error: 'bad_action' });
        return;
      }
      msg.action = msg.action.slice(0, MAX_CHOICE_ACTION_CHARS);
    }
    if (typeof msg.nonce !== 'string' || msg.nonce === '') {
      sendJson(res, 400, { ok: false, error: 'bad_nonce' });
      return;
    }
    if (recentNonces.indexOf(msg.nonce) !== -1) {
      sendJson(res, 200, { ok: true, deduped: true });
      return;
    }
    if (lastMessageId >= MAX_MESSAGES) {
      sendJson(res, 429, { ok: false, error: 'too_many_messages' });
      return;
    }

    lastMessageId++;
    msg.id = lastMessageId;
    msg.ts = new Date().toISOString();

    var line = JSON.stringify(msg);
    enqueueAppend(line, function (err) {
      if (err) {
        // The nonce is NOT recorded on failure: the LRU holds *accepted*
        // nonces only (PROTOCOL.md), so a client retry with the same nonce
        // is persisted instead of being silently "deduped" away. The id gap
        // left by the failed message is fine - ids only need to increase.
        sendJson(res, 500, { ok: false, error: 'write_failed' });
        return;
      }
      if (msg.nonce) {
        recentNonces.push(msg.nonce);
        if (recentNonces.length > NONCE_LRU_SIZE) recentNonces.shift();
      }
      process.stdout.write(line + '\n');
      // The browser shows its progress indicator right away; Claude posts idle
      // via /api/claude-status when it finishes the batch.
      setClaudeStatus('working', '');
      sendJson(res, 200, { ok: true, id: msg.id });
    });
  });
}

function handleClaudeStatus(req, res) {
  readJsonBody(req, res, function (body) {
    if (!body || typeof body !== 'object' || VALID_CLAUDE_STATES.indexOf(body.state) === -1) {
      sendJson(res, 400, { ok: false, error: 'bad_state' });
      return;
    }
    var choices = sanitizeChoices(body.choices);
    if (choices === null) {
      sendJson(res, 400, { ok: false, error: 'bad_choices' });
      return;
    }
    setClaudeStatus(body.state, body.note, choices);
    sendJson(res, 200, { ok: true, seq: claudeStatus.seq });
  });
}

var server = http.createServer(function (req, res) {
  var url = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && url === '/') {
    serveHtml(res);
  } else if (req.method === 'GET' && url === '/api/status') {
    handleStatus(req, res);
  } else if (req.method === 'GET' && url === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      app: 'playgrounds',
      pid: process.pid,
      port: server.address().port,
      dir: DIR.replace(/\\/g, '/')
    });
  } else if (req.method === 'POST' && url === '/api/message') {
    handleMessage(req, res);
  } else if (req.method === 'POST' && url === '/api/claude-status') {
    if (!checkToken(req, res)) return;
    handleClaudeStatus(req, res);
  } else if (req.method === 'POST' && url === '/api/shutdown') {
    if (!checkToken(req, res)) return;
    sendJson(res, 200, { ok: true });
    // Parked long-polls get the final state instead of a connection reset.
    flushAllWaits();
    setTimeout(function () { process.exit(0); }, 250);
  } else {
    notFound(res);
  }
});

server.listen(0, '127.0.0.1', function () {
  var port = server.address().port;
  fs.writeFileSync(SERVER_JSON_PATH, JSON.stringify({
    port: port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    dir: DIR.replace(/\\/g, '/'),
    token: TOKEN
  }, null, 2) + '\n');
  process.stdout.write('PLAYGROUND READY http://127.0.0.1:' + port + '/\n');
});
