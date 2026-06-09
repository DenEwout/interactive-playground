#!/usr/bin/env node
/*
 * Smoke test for the playground runtime (PROTOCOL.md v1).
 * Boots server.js against a temp fixture dir, runs the request table,
 * then exercises watch.js (message delivery, idle timeout, dead server).
 * Zero dependencies, Node >= 14. Exit 0 = green.
 */
'use strict';

var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');
var childProcess = require('child_process');

var RUNTIME = path.join(__dirname, '..', 'plugins', 'playgrounds', 'runtime');
var SERVER_JS = path.join(RUNTIME, 'server.js');
var WATCH_JS = path.join(RUNTIME, 'watch.js');

var failures = 0;
var caseNo = 0;

function check(name, cond, detail) {
  caseNo++;
  if (cond) {
    console.log('  ok ' + caseNo + ' - ' + name);
  } else {
    failures++;
    console.error('  FAIL ' + caseNo + ' - ' + name + (detail ? ' :: ' + detail : ''));
  }
}

function request(port, method, reqPath, body, headers, tolerateReset) {
  return new Promise(function (resolve, reject) {
    var opts = {
      host: '127.0.0.1',
      port: port,
      method: method,
      path: reqPath,
      headers: headers || {}
    };
    var settled = false;
    function settle(value) { if (!settled) { settled = true; resolve(value); } }
    var req = http.request(opts, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        settle({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
      res.on('error', function () { settle({ status: res.statusCode, headers: res.headers, body: '' }); });
    });
    req.on('error', function (err) {
      // When the server destroys an oversize request mid-stream, the reset can
      // outrun the 413 - callers that expect that pass tolerateReset.
      if (tolerateReset) settle({ status: 0, headers: {}, body: '' });
      else if (!settled) reject(err);
    });
    if (body) req.write(body);
    req.end();
  });
}

function postJson(port, reqPath, obj, extraHeaders) {
  var body = JSON.stringify(obj);
  var headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  };
  if (extraHeaders) {
    for (var k in extraHeaders) {
      if (extraHeaders.hasOwnProperty(k)) headers[k] = extraHeaders[k];
    }
  }
  return request(port, 'POST', reqPath, body, headers);
}

function startServer(dir) {
  return new Promise(function (resolve, reject) {
    var proc = childProcess.spawn(process.execPath, [SERVER_JS, '--dir', dir]);
    var stdout = '';
    var resolved = false;
    proc.stdout.on('data', function (chunk) {
      stdout += chunk.toString('utf8');
      var m = stdout.match(/PLAYGROUND READY http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m && !resolved) {
        resolved = true;
        resolve({ proc: proc, port: parseInt(m[1], 10), getStdout: function () { return stdout; } });
      }
    });
    proc.stderr.on('data', function (c) { process.stderr.write(c); });
    proc.on('exit', function (code) {
      if (!resolved) reject(new Error('server exited early with code ' + code));
    });
    setTimeout(function () {
      if (!resolved) { proc.kill(); reject(new Error('server did not become ready in 5s')); }
    }, 5000);
  });
}

function runWatcher(dir, timeoutSeconds) {
  return new Promise(function (resolve) {
    var proc = childProcess.spawn(process.execPath, [WATCH_JS, '--dir', dir, '--timeout', String(timeoutSeconds)]);
    var stdout = '';
    proc.stdout.on('data', function (c) { stdout += c.toString('utf8'); });
    proc.on('exit', function (code) { resolve({ code: code, stdout: stdout }); });
  });
}

function waitForExit(proc, ms) {
  return new Promise(function (resolve) {
    var timer = setTimeout(function () { resolve(false); }, ms);
    proc.on('exit', function () { clearTimeout(timer); resolve(true); });
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function main() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-'));
  console.log('fixture dir: ' + dir);

  console.log('\n# server: request table');
  var s = await startServer(dir);
  var port = s.port;

  check('server.json written with matching port', (function () {
    try {
      var info = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'));
      return info.port === port && info.pid === s.proc.pid;
    } catch (e) { return false; }
  })());

  var token = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8')).token;
  var TOK = { 'X-PG-Token': token };
  check('server.json carries a 32-hex control token', /^[0-9a-f]{32}$/.test(token || ''));

  var r = await request(port, 'GET', '/');
  check('GET / without html -> 404 friendly page', r.status === 404 && r.body.indexOf('No playground yet') !== -1);

  fs.writeFileSync(path.join(dir, 'playground.html'), '<!doctype html><html><body><h1>pg-fixture</h1></body></html>');
  r = await request(port, 'GET', '/');
  check('GET / serves playground.html', r.status === 200 && r.body.indexOf('pg-fixture') !== -1);
  check('GET / sets no-store', (r.headers['cache-control'] || '') === 'no-store');

  r = await request(port, 'GET', '/api/status');
  var status = JSON.parse(r.body);
  check('GET /api/status', r.status === 200 && status.ok === true && status.htmlVersion > 0 && status.lastMessageId === 0);
  check('status starts with idle claude status', status.claude &&
    status.claude.state === 'idle' && status.claude.note === '' &&
    Array.isArray(status.claude.choices) && status.claude.choices.length === 0 &&
    status.claude.seq === 0 && status.claude.ts === null);

  r = await request(port, 'GET', '/api/health');
  var health = JSON.parse(r.body);
  check('GET /api/health', r.status === 200 && health.ok === true && health.app === 'playgrounds' &&
    health.protocol === 1 && health.pid === s.proc.pid && health.port === port);
  check('health dir uses forward slashes', health.dir.indexOf('\\') === -1);

  r = await postJson(port, '/api/message', { type: 'feedback', text: 'make it blue', nonce: 'nonce-1' });
  var msgRes = JSON.parse(r.body);
  check('POST /api/message happy path', r.status === 200 && msgRes.ok === true && msgRes.id === 1);
  await sleep(100);
  check('message echoed to stdout', s.getStdout().indexOf('"nonce":"nonce-1"') !== -1);
  check('message appended to messages.jsonl', (function () {
    var lines = fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n');
    var m = JSON.parse(lines[0]);
    return lines.length === 1 && m.id === 1 && m.type === 'feedback' && typeof m.ts === 'string';
  })());

  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('accepted message auto-sets claude status to working', status.claude &&
    status.claude.state === 'working' && status.claude.note === '' &&
    status.claude.seq === 1 && typeof status.claude.ts === 'string');

  r = await postJson(port, '/api/message', { type: 'feedback', text: 'make it blue', nonce: 'nonce-1' });
  check('duplicate nonce deduped', r.status === 200 && JSON.parse(r.body).deduped === true);
  check('dedup did not persist', fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').length === 1);
  r = await request(port, 'GET', '/api/status');
  check('deduped message did not bump claude seq', JSON.parse(r.body).claude.seq === 1);

  var big = JSON.stringify({ type: 'feedback', text: new Array(70000).join('x'), nonce: 'nonce-big' });
  r = await request(port, 'POST', '/api/message', big, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(big)
  }, true);
  check('oversize body -> 413 (reset tolerated)',
    (r.status === 413 && JSON.parse(r.body).error === 'too_large') || r.status === 0, 'status=' + r.status);

  // Lying client: chunked transfer, no honest Content-Length - the hard read
  // cap must reject mid-stream. The reply may be lost to the connection reset,
  // so the strong assertion is that nothing got persisted.
  var blob = new Array(8193).join('x');
  var chunkedBody = '';
  for (var ci = 0; ci < 10; ci++) chunkedBody += blob; // ~80 KB, no Content-Length
  r = await request(port, 'POST', '/api/message', chunkedBody, {
    'Content-Type': 'application/json',
    'Transfer-Encoding': 'chunked'
  }, true);
  check('chunked oversize (lying client) rejected mid-stream', r.status === 413 || r.status === 0, 'status=' + r.status);
  check('oversize requests never persisted',
    fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').length === 1);

  r = await request(port, 'POST', '/api/message', '{not json', {
    'Content-Type': 'application/json',
    'Content-Length': 9
  });
  check('malformed JSON -> 400', r.status === 400 && JSON.parse(r.body).error === 'bad_json');

  r = await postJson(port, '/api/message', { type: 'hack', nonce: 'nonce-2' });
  check('unknown type -> 400', r.status === 400 && JSON.parse(r.body).error === 'bad_type');

  console.log('\n# claude status channel');

  r = await postJson(port, '/api/claude-status', { state: 'working', note: 'sneaky' });
  check('claude-status without token -> 403', r.status === 403 && JSON.parse(r.body).error === 'bad_token');
  r = await postJson(port, '/api/claude-status', { state: 'working', note: 'sneaky' }, { 'X-PG-Token': 'wrong' });
  check('claude-status with wrong token -> 403', r.status === 403 && JSON.parse(r.body).error === 'bad_token');
  r = await postJson(port, '/api/shutdown', {});
  check('shutdown without token -> 403, server stays up', r.status === 403 &&
    (await request(port, 'GET', '/api/health')).status === 200);

  r = await postJson(port, '/api/claude-status', { state: 'working', note: 'restyling the header' }, TOK);
  check('POST /api/claude-status working -> 200', r.status === 200 && JSON.parse(r.body).ok === true && JSON.parse(r.body).seq === 2);
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('status reflects posted working note', status.claude.state === 'working' &&
    status.claude.note === 'restyling the header' && status.claude.seq === 2);

  r = await postJson(port, '/api/claude-status', { state: 'idle', note: new Array(400).join('y') }, TOK);
  check('POST /api/claude-status idle with long note -> 200', r.status === 200 && JSON.parse(r.body).ok === true);
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('status reflects idle, 300-char note cap', status.claude.state === 'idle' &&
    status.claude.note.length === 300 && status.claude.seq === 3);

  r = await postJson(port, '/api/claude-status', { state: 'sleeping', note: 'zzz' }, TOK);
  check('bad state -> 400', r.status === 400 && JSON.parse(r.body).error === 'bad_state');
  r = await request(port, 'GET', '/api/status');
  check('bad state did not bump seq', JSON.parse(r.body).claude.seq === 3);

  r = await postJson(port, '/api/claude-status', { state: 'idle', note: 'pick one', choices: [
    { label: 'Tweak the header', action: 'tweak-header', data: { level: 2 } },
    { label: 'Light theme', text: 'try a light theme' }
  ] }, TOK);
  check('POST /api/claude-status with choices -> 200', r.status === 200 && JSON.parse(r.body).seq === 4);
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('status carries the choices', status.claude.choices.length === 2 &&
    status.claude.choices[0].action === 'tweak-header' && status.claude.choices[0].data.level === 2 &&
    status.claude.choices[1].text === 'try a light theme');

  r = await postJson(port, '/api/claude-status', { state: 'idle', choices: [{ label: 'no action or text' }] }, TOK);
  check('choice without action/text -> 400 bad_choices', r.status === 400 && JSON.parse(r.body).error === 'bad_choices');
  r = await postJson(port, '/api/claude-status', { state: 'idle', choices: [
    { label: 'a', action: 'a' }, { label: 'b', action: 'b' }, { label: 'c', action: 'c' },
    { label: 'd', action: 'd' }, { label: 'e', action: 'e' }
  ] }, TOK);
  check('5 choices -> 400 bad_choices', r.status === 400 && JSON.parse(r.body).error === 'bad_choices');
  r = await request(port, 'GET', '/api/status');
  check('bad choices did not bump seq', JSON.parse(r.body).claude.seq === 4);

  r = await postJson(port, '/api/message', { type: 'action', data: { action: 'tweak-header' }, nonce: 'nonce-choice' });
  check('choice click accepted as message', r.status === 200 && JSON.parse(r.body).id === 2);
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('accepted message clears choices and flips working', status.claude.state === 'working' &&
    status.claude.choices.length === 0 && status.claude.seq === 5);

  check('claude status never persisted', fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').length === 2);

  r = await request(port, 'GET', '/../server.json');
  check('traversal /../server.json -> 404', r.status === 404 && r.body.indexOf('"port"') === -1);
  r = await request(port, 'GET', '/%2e%2e/server.json');
  check('traversal /%2e%2e/server.json -> 404', r.status === 404 && r.body.indexOf('"port"') === -1);
  r = await request(port, 'GET', '/messages.jsonl');
  check('no static serving of session files -> 404', r.status === 404 && r.body.indexOf('nonce') === -1);

  console.log('\n# watcher: delivery, timeout, dead server');

  // Messages 1-2 were never delivered: the watcher must catch up on backlog immediately.
  var w = await runWatcher(dir, 30);
  check('watcher delivers backlog and exits 0', w.code === 0 &&
    w.stdout.indexOf('make it blue') !== -1 && w.stdout.indexOf('"tweak-header"') !== -1, 'code=' + w.code);
  check('cursor advanced to 2', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '2');

  var watcherPromise = runWatcher(dir, 30);
  await sleep(700); // watcher is polling now
  await postJson(port, '/api/message', { type: 'action', data: { action: 'next-lesson' }, nonce: 'nonce-3' });
  w = await watcherPromise;
  check('watcher exits 0 on live message', w.code === 0, 'code=' + w.code);
  check('watcher prints the message', w.stdout.indexOf('"next-lesson"') !== -1);
  check('cursor advanced to 3', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '3');

  w = await runWatcher(dir, 2);
  check('watcher idle timeout -> exit 2', w.code === 2 && w.stdout.indexOf('WATCH IDLE_TIMEOUT') !== -1, 'code=' + w.code);

  console.log('\n# shutdown');
  r = await postJson(port, '/api/shutdown', {}, TOK);
  check('POST /api/shutdown with token -> 200', r.status === 200 && JSON.parse(r.body).ok === true);
  check('server process exits after shutdown', await waitForExit(s.proc, 2000));

  w = await runWatcher(dir, 30);
  check('watcher detects dead server -> exit 3', w.code === 3 && w.stdout.indexOf('WATCH SERVER_DEAD') !== -1, 'code=' + w.code);

  console.log('\n# snippet: browser helper logic (DOM stub)');

  var snippetHtml = fs.readFileSync(path.join(RUNTIME, 'snippet.html'), 'utf8');
  var snippetJs = (snippetHtml.match(/<script>([\s\S]*?)<\/script>/) || [])[1];
  check('snippet script block found', !!snippetJs);

  function makeDom(protocol) {
    function dummy() {
      return {
        className: '', textContent: '', innerHTML: '', style: {}, value: '',
        onclick: null, onkeydown: null, hidden: false, firstChild: null, parentNode: null,
        appendChild: function () {}, removeChild: function () {},
        setAttribute: function () {}, getAttribute: function () { return null; }
      };
    }
    var listeners = {};
    return {
      listeners: listeners,
      window: {},
      location: { protocol: protocol },
      navigator: {},
      document: {
        readyState: 'loading', // init only runs when we fire DOMContentLoaded
        hidden: false,
        addEventListener: function (evt, fn) { listeners[evt] = fn; },
        getElementById: function () { return dummy(); },
        createElement: function () { return dummy(); },
        querySelector: function () { return null; },
        querySelectorAll: function () { return []; },
        documentElement: { className: '' },
        body: { className: '', appendChild: function () {} }
      },
      XMLHttpRequest: function () {
        this.open = function () {};
        this.setRequestHeader = function () {};
        this.send = function () {}; // never completes: mode detection stays pending
      }
    };
  }

  function loadSnippet(dom) {
    new Function('document', 'window', 'location', 'navigator', 'XMLHttpRequest', snippetJs)(
      dom.document, dom.window, dom.location, dom.navigator, dom.XMLHttpRequest);
    return dom.window.pg;
  }

  var dom = makeDom('http:');
  var pgApi = loadSnippet(dom);
  var API_SURFACE = ['send', 'feedback', 'action', 'answer', 'regenerate', 'done', 'mode', 'takeText', 'formatForPrompt', 'highlight', 'theme'];
  check('snippet exposes the full pg API', !!pgApi && API_SURFACE.every(function (k) { return typeof pgApi[k] === 'function'; }));
  check('mode is null before init', pgApi.mode() === null);

  var block = pgApi.formatForPrompt({ type: 'feedback', text: 'hi there', target: 'w1', data: { a: 1 } });
  check('formatForPrompt builds the paste block', block.indexOf('[playground feedback]') === 0 &&
    block.indexOf('type: feedback') !== -1 && block.indexOf('text: hi there') !== -1 &&
    block.indexOf('target: w1') !== -1 && block.indexOf('"a":1') !== -1);

  var field = { value: '  trim me  ' };
  dom.document.getElementById = function (id) { return id === 'amend' ? field : null; };
  check('takeText trims and clears the field', pgApi.takeText('amend') === 'trim me' &&
    field.value === '' && pgApi.takeText('missing') === '');

  var codePre = {
    className: '', innerHTML: '',
    textContent: 'var x = 1; // one\n/* two\n   lines */ let s = "hi";',
    attrs: { 'data-pg-code': 'js' },
    getAttribute: function (k) { return this.attrs[k] || null; }
  };
  dom.document.querySelectorAll = function (sel) {
    return sel.indexOf('data-pg-code') !== -1 ? [codePre] : [];
  };
  pgApi.highlight();
  check('highlight tokenizes and numbers lines', codePre.className.indexOf('pg-code') !== -1 &&
    codePre.innerHTML.indexOf('pg-kw') !== -1 && codePre.innerHTML.indexOf('pg-cm') !== -1 &&
    codePre.innerHTML.indexOf('pg-str') !== -1 && codePre.innerHTML.indexOf('>3</span>') !== -1);
  check('multi-line comment re-wrapped per line',
    (codePre.innerHTML.match(/class="pg-cm"/g) || []).length === 3);

  var htmlPre = {
    className: '', innerHTML: '',
    textContent: '<a href="?a=1&b=2">x</a>',
    attrs: { 'data-pg-code': 'html' },
    getAttribute: function (k) { return this.attrs[k] || null; }
  };
  dom.document.querySelectorAll = function (sel) {
    return sel.indexOf('data-pg-code') !== -1 ? [htmlPre] : [];
  };
  pgApi.highlight();
  check('html tag with entity inside still highlighted', htmlPre.innerHTML.indexOf('pg-kw') !== -1);

  var domFile = makeDom('file:');
  var pgFile = loadSnippet(domFile);
  domFile.listeners['DOMContentLoaded'](); // fire init
  check('file mode marks body pg-file', domFile.document.body.className.indexOf('pg-file') !== -1);
  check('file mode falls back without a server probe', pgFile.mode() === 'fallback');

  pgFile.theme(true);
  var lightOn = domFile.document.documentElement.className.indexOf('pg-light') !== -1;
  pgFile.theme(false);
  var lightOff = domFile.document.documentElement.className.indexOf('pg-light') === -1;
  check('pg.theme toggles the pg-light class on html', lightOn && lightOff);

  console.log('\n' + (failures === 0 ? 'ALL GREEN (' + caseNo + ' checks)' : failures + ' FAILURE(S) of ' + caseNo));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(function (err) {
  console.error('smoke test crashed: ' + (err && err.stack || err));
  process.exit(1);
});
