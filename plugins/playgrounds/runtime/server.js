#!/usr/bin/env node
/*
 * Playground server - implements PROTOCOL.md v1.
 * Zero dependencies, CommonJS, Node >= 14.
 * Change PROTOCOL.md first, then this file, then run scripts/smoke-test.js.
 */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var MAX_BODY_BYTES = 65536;
var MAX_MESSAGES = 5000;
var NONCE_LRU_SIZE = 20;
var MAX_NOTE_CHARS = 300;
var MAX_CHOICES = 4;
var MAX_CHOICE_LABEL_CHARS = 60;
var MAX_CHOICE_ACTION_CHARS = 50;
var VALID_TYPES = ['feedback', 'action', 'answer', 'regenerate', 'done'];
var VALID_CLAUDE_STATES = ['working', 'idle'];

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
var MESSAGES_PATH = path.join(DIR, 'messages.jsonl');
var SERVER_JSON_PATH = path.join(DIR, 'server.json');

fs.mkdirSync(DIR, { recursive: true });

// Continue ids from an existing log (ids are 1-based line numbers).
function countMessages() {
  try {
    var raw = fs.readFileSync(MESSAGES_PATH, 'utf8');
    var n = 0;
    var lines = raw.split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].replace(/\r/g, '').trim() !== '') n++;
    }
    return n;
  } catch (e) {
    return 0;
  }
}

var lastMessageId = countMessages();
var recentNonces = []; // LRU of last accepted nonces

// Per-session control token (PROTOCOL.md): authorizes /api/claude-status and
// /api/shutdown. Lives in server.json, never in the served page.
var TOKEN = crypto.randomBytes(16).toString('hex');

function checkToken(req, res) {
  if (req.headers['x-pg-token'] === TOKEN) return true;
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

function serveHtml(res) {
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
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(buf);
  });
}

function statHtmlVersion() {
  try {
    return fs.statSync(HTML_PATH).mtimeMs;
  } catch (e) {
    return 0;
  }
}

// /api/status is polled once a second per tab: cache the mtime and refresh it
// from fs.watch instead of stat-ing on every request (PROTOCOL.md).
var cachedHtmlVersion = statHtmlVersion();
var htmlWatchOk = false;
try {
  fs.watch(DIR, function (evt, name) {
    if (!name || name.toString() === 'playground.html') {
      fs.stat(HTML_PATH, function (err, st) {
        cachedHtmlVersion = (err || !st) ? 0 : st.mtimeMs;
      });
    }
  });
  htmlWatchOk = true;
} catch (e) { /* fs.watch unavailable on this platform: stat per request */ }

function htmlVersion() {
  return htmlWatchOk ? cachedHtmlVersion : statHtmlVersion();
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
    if (msg.nonce && recentNonces.indexOf(msg.nonce) !== -1) {
      sendJson(res, 200, { ok: true, deduped: true });
      return;
    }
    if (lastMessageId >= MAX_MESSAGES) {
      sendJson(res, 429, { ok: false, error: 'too_many_messages' });
      return;
    }

    if (msg.nonce) {
      recentNonces.push(msg.nonce);
      if (recentNonces.length > NONCE_LRU_SIZE) recentNonces.shift();
    }

    lastMessageId++;
    msg.id = lastMessageId;
    msg.ts = new Date().toISOString();

    var line = JSON.stringify(msg);
    enqueueAppend(line, function (err) {
      if (err) {
        sendJson(res, 500, { ok: false, error: 'write_failed' });
        return;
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
    sendJson(res, 200, { ok: true, htmlVersion: htmlVersion(), lastMessageId: lastMessageId, claude: claudeStatus });
  } else if (req.method === 'GET' && url === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      app: 'playgrounds',
      protocol: 1,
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
