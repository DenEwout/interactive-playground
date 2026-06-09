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

var MAX_BODY_BYTES = 65536;
var MAX_MESSAGES = 5000;
var NONCE_LRU_SIZE = 20;
var VALID_TYPES = ['feedback', 'action', 'answer', 'regenerate', 'done'];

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

function htmlVersion() {
  try {
    return fs.statSync(HTML_PATH).mtimeMs;
  } catch (e) {
    return 0;
  }
}

function handleMessage(req, res) {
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
    if (received > MAX_BODY_BYTES) { // hard cap, against lying headers
      rejected = true;
      sendJson(res, 413, { ok: false, error: 'too_large' });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', function () {
    if (rejected) return;
    var msg;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'bad_json' });
      return;
    }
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
    fs.appendFileSync(MESSAGES_PATH, line + '\n');
    process.stdout.write(line + '\n');
    sendJson(res, 200, { ok: true, id: msg.id });
  });
}

var server = http.createServer(function (req, res) {
  var url = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && url === '/') {
    serveHtml(res);
  } else if (req.method === 'GET' && url === '/api/status') {
    sendJson(res, 200, { ok: true, htmlVersion: htmlVersion(), lastMessageId: lastMessageId });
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
  } else if (req.method === 'POST' && url === '/api/shutdown') {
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
    dir: DIR.replace(/\\/g, '/')
  }, null, 2) + '\n');
  process.stdout.write('PLAYGROUND READY http://127.0.0.1:' + port + '/\n');
});
