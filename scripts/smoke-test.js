#!/usr/bin/env node
/*
 * Smoke test for the playground runtime (PROTOCOL.md).
 * Boots server.js against a temp fixture dir, runs the request table and the
 * long-poll contract, then exercises watch.js (reply-and-wait, delivery, idle
 * timeout, dead server, cycle check-in), assemble.js (wrap + d3 auto-detect),
 * server-side assembly (content.html -> playground.html), status.js
 * (progress + --end), start.js (bootstrap, --shell/--title) and snippet.html.
 * Zero dependencies, Node >= 14. Exit 0 = green.
 */
'use strict';

var http = require('http');
var fs = require('fs');
var os = require('os');
var path = require('path');
var childProcess = require('child_process');

var RUNTIME = path.join(__dirname, '..', 'plugins', 'playgrounds', 'runtime');
var SKILLS = path.join(__dirname, '..', 'plugins', 'playgrounds', 'skills');
var SERVER_JS = path.join(RUNTIME, 'server.js');
var WATCH_JS = path.join(RUNTIME, 'watch.js');
var ASSEMBLE_JS = path.join(RUNTIME, 'assemble.js');
var STATUS_JS = path.join(RUNTIME, 'status.js');
var START_JS = path.join(RUNTIME, 'start.js');

var FIXTURE_SHELL = '<!doctype html><html><head><meta charset="utf-8">' +
  '<title><!-- PG:TITLE --></title></head><body>\n' +
  '<!-- PG:CONTENT -->\n' +
  '<div id="pg-actions" hidden></div>\n' +
  '<!-- PG:SNIPPET -->\n' +
  '</body></html>\n';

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

function startServer(dir, env) {
  return new Promise(function (resolve, reject) {
    var proc = childProcess.spawn(process.execPath, [SERVER_JS, '--dir', dir],
      env ? { env: Object.assign({}, process.env, env) } : undefined);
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

function runWatcher(dir, timeoutSeconds, extraArgs) {
  return new Promise(function (resolve) {
    var args = [WATCH_JS, '--dir', dir, '--timeout', String(timeoutSeconds)].concat(extraArgs || []);
    var proc = childProcess.spawn(process.execPath, args);
    var stdout = '';
    var stderr = '';
    proc.stdout.on('data', function (c) { stdout += c.toString('utf8'); });
    proc.stderr.on('data', function (c) { stderr += c.toString('utf8'); });
    proc.on('exit', function (code) { resolve({ code: code, stdout: stdout, stderr: stderr }); });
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

async function waitFor(fn, ms) {
  var deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(50);
  }
  return fn();
}

function runScript(scriptPath, scriptArgs) {
  var res = childProcess.spawnSync(process.execPath, [scriptPath].concat(scriptArgs));
  return {
    code: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || '')
  };
}

// For servers that are not our child processes (start.js detaches them):
// dead means /api/health stops answering.
async function waitForDead(port, ms) {
  var deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      await request(port, 'GET', '/api/health');
    } catch (e) {
      return true;
    }
    await sleep(100);
  }
  return false;
}

function readFileOr(p, fallback) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return fallback; }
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
    health.pid === s.proc.pid && health.port === port);
  check('health dir uses forward slashes', health.dir.indexOf('\\') === -1);

  r = await postJson(port, '/api/message', { type: 'user-input', text: 'make it blue', nonce: 'nonce-1' });
  var msgRes = JSON.parse(r.body);
  check('POST /api/message user-input happy path', r.status === 200 && msgRes.ok === true && msgRes.id === 1);
  await sleep(100);
  check('message echoed to stdout', s.getStdout().indexOf('"nonce":"nonce-1"') !== -1);
  check('message appended to messages.jsonl', (function () {
    var lines = fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n');
    var m = JSON.parse(lines[0]);
    return lines.length === 1 && m.id === 1 && m.type === 'user-input' && typeof m.ts === 'string';
  })());

  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('accepted message auto-sets claude status to working', status.claude &&
    status.claude.state === 'working' && status.claude.note === '' &&
    status.claude.seq === 1 && typeof status.claude.ts === 'string');

  r = await postJson(port, '/api/message', { type: 'user-input', text: 'make it blue', nonce: 'nonce-1' });
  check('duplicate nonce deduped', r.status === 200 && JSON.parse(r.body).deduped === true);
  check('dedup did not persist', fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').length === 1);
  r = await request(port, 'GET', '/api/status');
  check('deduped message did not bump claude seq', JSON.parse(r.body).claude.seq === 1);

  var big = JSON.stringify({ type: 'user-input', text: new Array(70000).join('x'), nonce: 'nonce-big' });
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
  check('unknown type -> 400 bad_type', r.status === 400 && JSON.parse(r.body).error === 'bad_type');
  r = await postJson(port, '/api/message', { type: 'feedback', text: 'old wire format', nonce: 'nonce-old1' });
  check('retired type feedback -> 400 bad_type', r.status === 400 && JSON.parse(r.body).error === 'bad_type');
  r = await postJson(port, '/api/message', { type: 'done', nonce: 'nonce-old2' });
  check('retired type done -> 400 bad_type', r.status === 400 && JSON.parse(r.body).error === 'bad_type');

  r = await postJson(port, '/api/message', { type: 'user-input', nonce: 'nonce-nt1' });
  check('user-input without text -> 400 bad_text', r.status === 400 && JSON.parse(r.body).error === 'bad_text');
  r = await postJson(port, '/api/message', { type: 'user-input', text: '', nonce: 'nonce-nt2' });
  check('user-input with empty text -> 400 bad_text', r.status === 400 && JSON.parse(r.body).error === 'bad_text');
  r = await postJson(port, '/api/message', { type: 'action', nonce: 'nonce-na1' });
  check('action without action -> 400 bad_action', r.status === 400 && JSON.parse(r.body).error === 'bad_action');
  r = await postJson(port, '/api/message', { type: 'action', action: 42, nonce: 'nonce-na2' });
  check('action with non-string action -> 400 bad_action', r.status === 400 && JSON.parse(r.body).error === 'bad_action');

  r = await postJson(port, '/api/message', { type: 'user-input', text: 'no nonce' });
  check('missing nonce -> 400 bad_nonce', r.status === 400 && JSON.parse(r.body).error === 'bad_nonce');
  r = await postJson(port, '/api/message', { type: 'user-input', text: 'numeric nonce', nonce: 42 });
  check('non-string nonce -> 400 bad_nonce', r.status === 400 && JSON.parse(r.body).error === 'bad_nonce');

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

  r = await postJson(port, '/api/claude-status', { state: 'idle', choices: [
    { label: new Array(100).join('L'), action: new Array(100).join('a') },
    { label: 'b', text: new Array(400).join('t') }
  ] }, TOK);
  check('overlong choice fields accepted', r.status === 200 && JSON.parse(r.body).seq === 5);
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('choice label/action/text truncated to 60/50/300 chars',
    status.claude.choices[0].label.length === 60 && status.claude.choices[0].action.length === 50 &&
    status.claude.choices[1].text.length === 300);

  r = await postJson(port, '/api/message', { type: 'action', action: 'tweak-header', data: { level: 2 }, nonce: 'nonce-choice' });
  check('choice click accepted as action message', r.status === 200 && JSON.parse(r.body).id === 2);
  await sleep(100);
  check('action stored with top-level action field', (function () {
    var lines = fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n');
    var m = JSON.parse(lines[1]);
    return m.id === 2 && m.type === 'action' && m.action === 'tweak-header' && m.data.level === 2;
  })());
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('accepted message clears choices and flips working', status.claude.state === 'working' &&
    status.claude.choices.length === 0 && status.claude.seq === 6);

  check('claude status never persisted', fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').length === 2);

  r = await request(port, 'GET', '/../server.json');
  check('traversal /../server.json -> 404', r.status === 404 && r.body.indexOf('"port"') === -1);
  r = await request(port, 'GET', '/%2e%2e/server.json');
  check('traversal /%2e%2e/server.json -> 404', r.status === 404 && r.body.indexOf('"port"') === -1);
  r = await request(port, 'GET', '/messages.jsonl');
  check('no static serving of session files -> 404', r.status === 404 && r.body.indexOf('nonce') === -1);

  console.log('\n# watcher: reply-and-wait, delivery, cycles, timeout, dead server');

  // Messages 1-2 were never delivered: the watcher must catch up on backlog immediately.
  var w = await runWatcher(dir, 30);
  check('watcher delivers backlog and exits 0', w.code === 0 &&
    w.stdout.indexOf('make it blue') !== -1 && w.stdout.indexOf('"tweak-header"') !== -1, 'code=' + w.code);
  check('cursor advanced to 2', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '2');
  check('cycles counted the delivery', readFileOr(path.join(dir, 'cycles'), '').trim() === '1');

  var watcherPromise = runWatcher(dir, 30);
  await sleep(700); // watcher is polling now
  var tPost = Date.now();
  await postJson(port, '/api/message', { type: 'action', action: 'next-lesson', nonce: 'nonce-3' });
  w = await watcherPromise;
  var liveLatencyMs = Date.now() - tPost;
  check('watcher exits 0 on live message', w.code === 0, 'code=' + w.code);
  check('watcher prints the message', w.stdout.indexOf('"next-lesson"') !== -1);
  check('cursor advanced to 3', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '3');
  // The fs.watch fast path lands well under the 500 ms poll on local disks;
  // only the poll interval is normative, so the assert stays generous.
  console.log('  info: live message -> watcher exit in ' + liveLatencyMs + ' ms');
  check('live delivery within the poll fallback bound', liveLatencyMs < 5000, liveLatencyMs + ' ms');

  // Reply-and-wait: --note/--choices post the idle status (clamped client-side)
  // before the watcher blocks. One command = Claude's whole turn ending.
  var bigChoices = JSON.stringify([
    { label: new Array(100).join('Q'), action: 'a1' },
    { label: 'b', text: 'as typed' },
    { label: 'c', action: 'c' },
    { label: 'd', action: 'd' },
    { label: 'e', action: 'e' }
  ]);
  watcherPromise = runWatcher(dir, 30, ['--note', 'tweaked the header', '--choices', bigChoices]);
  await sleep(700);
  r = await request(port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('watcher --note posts the idle status', status.claude.state === 'idle' &&
    status.claude.note === 'tweaked the header');
  check('watcher clamps choices client-side (first 4, label 60)',
    status.claude.choices.length === 4 && status.claude.choices[0].label.length === 60 &&
    status.claude.choices[1].text === 'as typed');
  await postJson(port, '/api/message', { type: 'user-input', text: 'reply-wait roundtrip', nonce: 'nonce-4' });
  w = await watcherPromise;
  check('reply-and-wait watcher still delivers and exits 0', w.code === 0 &&
    w.stdout.indexOf('reply-wait roundtrip') !== -1, 'code=' + w.code);

  w = await runWatcher(dir, 5, ['--choices', '{not json']);
  check('invalid --choices JSON -> exit 1 WATCH ERROR, nothing watched', w.code === 1 &&
    w.stderr.indexOf('WATCH ERROR') !== -1, 'code=' + w.code);

  // Cycle check-in: the watcher owns the runaway counter. Prime it to 29 and
  // deliver one more message -> CHECKIN line + reset to 0.
  fs.writeFileSync(path.join(dir, 'cycles'), '29\n');
  fs.appendFileSync(path.join(dir, 'messages.jsonl'),
    JSON.stringify({ id: 5, type: 'user-input', text: 'cycle-30', nonce: 'nonce-5m' }) + '\n');
  w = await runWatcher(dir, 30);
  check('30th cycle appends WATCH CHECKIN after the messages', w.code === 0 &&
    w.stdout.indexOf('cycle-30') !== -1 &&
    w.stdout.indexOf('WATCH CHECKIN') > w.stdout.indexOf('cycle-30'), 'code=' + w.code);
  check('cycles reset to 0 after check-in', readFileOr(path.join(dir, 'cycles'), '').trim() === '0');

  // Truncation rescan: the same watcher process must reset its incremental
  // offset when the log shrinks, then deliver what the rewritten log holds.
  watcherPromise = runWatcher(dir, 30);
  await sleep(700); // watcher has read to EOF (5 messages, none fresh)
  fs.writeFileSync(path.join(dir, 'messages.jsonl'),
    JSON.stringify({ id: 6, type: 'user-input', text: 'after-truncate', nonce: 'nonce-6m' }) + '\n');
  w = await watcherPromise;
  check('watcher rescans a truncated log -> exit 0', w.code === 0 &&
    w.stdout.indexOf('after-truncate') !== -1, 'code=' + w.code);
  check('cursor advanced to 6', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '6');

  w = await runWatcher(dir, 2);
  check('watcher idle timeout -> exit 2 with self-describing line', w.code === 2 &&
    w.stdout.indexOf('WATCH IDLE_TIMEOUT') !== -1 && w.stdout.indexOf('ask the user') !== -1, 'code=' + w.code);

  console.log('\n# shutdown');
  r = await postJson(port, '/api/shutdown', {}, TOK);
  check('POST /api/shutdown with token -> 200', r.status === 200 && JSON.parse(r.body).ok === true);
  check('server process exits after shutdown', await waitForExit(s.proc, 2000));

  w = await runWatcher(dir, 30);
  check('watcher detects dead server -> exit 3 with self-describing line', w.code === 3 &&
    w.stdout.indexOf('WATCH SERVER_DEAD') !== -1 && w.stdout.indexOf('offer to restart') !== -1, 'code=' + w.code);

  console.log('\n# boot repair (crash mid-append)');
  fs.appendFileSync(path.join(dir, 'messages.jsonl'), '{"id":9,"type":"user-'); // partial line, no newline
  var s2 = await startServer(dir);
  var log = fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8');
  check('boot truncates the trailing partial line', /\n$/.test(log) && log.indexOf('"id":9') === -1);
  r = await postJson(s2.port, '/api/message', { type: 'user-input', text: 'post-repair', nonce: 'nonce-7' });
  check('id continues from highest parseable id', r.status === 200 && JSON.parse(r.body).id === 7);
  r = await postJson(s2.port, '/api/message', { type: 'action', action: new Array(100).join('z'), nonce: 'nonce-8' });
  check('overlong action name accepted', r.status === 200 && JSON.parse(r.body).id === 8);
  await sleep(100);
  check('action name stored truncated to 50 chars', (function () {
    var lines = fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n');
    var m = JSON.parse(lines[lines.length - 1]);
    return m.id === 8 && m.action.length === 50;
  })());
  var TOK2 = { 'X-PG-Token': JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8')).token };
  r = await postJson(s2.port, '/api/shutdown', {}, TOK2);
  check('repaired server shuts down cleanly', r.status === 200 && await waitForExit(s2.proc, 2000));

  console.log('\n# long-poll (GET /api/status?wait=1&since=...)');

  var lpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-lp-'));
  fs.writeFileSync(path.join(lpDir, 'playground.html'), '<!doctype html><html><body>lp</body></html>');
  var s3 = await startServer(lpDir, { PG_TEST_WAIT_MS: '600' });
  var TOK3 = { 'X-PG-Token': JSON.parse(fs.readFileSync(path.join(lpDir, 'server.json'), 'utf8')).token };

  function sinceOf(st) {
    return encodeURIComponent(String(st.htmlVersion) + ':' + st.claude.seq);
  }

  r = await request(s3.port, 'GET', '/api/status');
  var lpSt = JSON.parse(r.body);

  var t0 = Date.now();
  r = await request(s3.port, 'GET', '/api/status?wait=1&since=' + encodeURIComponent('0:0'));
  check('stale since answers immediately', r.status === 200 && Date.now() - t0 < 300,
    (Date.now() - t0) + ' ms');

  t0 = Date.now();
  r = await request(s3.port, 'GET', '/api/status?wait=1&since=garbage');
  check('garbage since answers immediately', r.status === 200 && Date.now() - t0 < 300,
    (Date.now() - t0) + ' ms');
  t0 = Date.now();
  r = await request(s3.port, 'GET', '/api/status?wait=1');
  check('wait without since answers immediately', r.status === 200 && Date.now() - t0 < 300,
    (Date.now() - t0) + ' ms');

  t0 = Date.now();
  var parked = request(s3.port, 'GET', '/api/status?wait=1&since=' + sinceOf(lpSt));
  await sleep(150); // give the request time to park
  await postJson(s3.port, '/api/claude-status', { state: 'idle', note: 'woken' }, TOK3);
  r = await parked;
  var lpDt = Date.now() - t0;
  check('parked poll woken by claude-status', r.status === 200 &&
    JSON.parse(r.body).claude.note === 'woken' && lpDt < 1000, lpDt + ' ms');

  r = await request(s3.port, 'GET', '/api/status');
  lpSt = JSON.parse(r.body);
  t0 = Date.now();
  parked = request(s3.port, 'GET', '/api/status?wait=1&since=' + sinceOf(lpSt));
  await sleep(150);
  fs.writeFileSync(path.join(lpDir, 'playground.html'), '<!doctype html><html><body>lp v2</body></html>');
  r = await parked;
  lpDt = Date.now() - t0;
  check('parked poll woken by html change (within debounce + margin)', r.status === 200 &&
    JSON.parse(r.body).htmlVersion !== lpSt.htmlVersion && lpDt < 2000, lpDt + ' ms');

  r = await request(s3.port, 'GET', '/api/status');
  lpSt = JSON.parse(r.body);
  t0 = Date.now();
  r = await request(s3.port, 'GET', '/api/status?wait=1&since=' + sinceOf(lpSt));
  lpDt = Date.now() - t0;
  check('untouched park returns the unchanged status on timeout', r.status === 200 &&
    JSON.parse(r.body).claude.seq === lpSt.claude.seq && lpDt >= 500 && lpDt < 2500, lpDt + ' ms');

  r = await request(s3.port, 'GET', '/api/status');
  lpSt = JSON.parse(r.body);
  parked = request(s3.port, 'GET', '/api/status?wait=1&since=' + sinceOf(lpSt));
  await sleep(150);
  r = await postJson(s3.port, '/api/shutdown', {}, TOK3);
  var flushed = await parked;
  check('shutdown flushes parked polls with 200', r.status === 200 && flushed.status === 200);
  check('long-poll server exits after shutdown', await waitForExit(s3.proc, 2000));

  console.log('\n# assemble.js: wrap + d3 auto-detect (CLI)');

  var d3Head = fs.readFileSync(path.join(RUNTIME, 'vendor', 'd3.v7.min.js'), 'utf8').slice(0, 60);
  var bpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-bp-'));
  fs.writeFileSync(path.join(bpDir, 'shell.html'), FIXTURE_SHELL);
  fs.writeFileSync(path.join(bpDir, 'content.html'), '<main>content</main>');
  var b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  var built = fs.readFileSync(path.join(bpDir, 'playground.html'), 'utf8');
  check('assemble exits 0 and prints PAGE BUILT', b.code === 0 && b.stdout.indexOf('PAGE BUILT') === 0, b.stderr);
  check('content wrapped, runtime block exactly once',
    built.split('BEGIN PG RUNTIME').length === 2 && built.indexOf('<main>content</main>') !== -1);
  check('leftover PG:TITLE defaulted, marker stripped',
    built.indexOf('<!-- PG:TITLE -->') === -1 && built.indexOf('<title>Playground</title>') !== -1);
  check('content.html not consumed', fs.existsSync(path.join(bpDir, 'content.html')));
  check('no leftover tmp file', !fs.existsSync(path.join(bpDir, 'playground.html.tmp')));

  fs.writeFileSync(path.join(bpDir, 'content.html'),
    '<main>d3 page</main><script>var sel = d3.select("body");</script>');
  b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  built = fs.readFileSync(path.join(bpDir, 'playground.html'), 'utf8');
  check('d3 use in a script block auto-inlines the vendored build', b.code === 0 &&
    b.stdout.indexOf('d3: yes') !== -1 && built.indexOf('<script>\n' + d3Head) !== -1);
  check('d3 injected before the content', built.indexOf(d3Head) < built.indexOf('<main>d3 page</main>'));

  fs.writeFileSync(path.join(bpDir, 'content.html'),
    '<p>I love d3.js - d3.select() is great prose</p>');
  b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  built = fs.readFileSync(path.join(bpDir, 'playground.html'), 'utf8');
  check('d3 in prose only does NOT inject', b.code === 0 &&
    b.stdout.indexOf('d3: no') !== -1 && built.indexOf(d3Head) === -1);

  // Content may mention the runtime banner (a review of this repo, a lesson
  // about the runtime) - the exactly-once check covers shell + snippet only.
  fs.writeFileSync(path.join(bpDir, 'content.html'),
    '<pre>diff: +BEGIN PG RUNTIME and another BEGIN PG RUNTIME mention</pre>');
  b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  built = fs.readFileSync(path.join(bpDir, 'playground.html'), 'utf8');
  check('content mentioning BEGIN PG RUNTIME still assembles', b.code === 0 &&
    built.indexOf('another BEGIN PG RUNTIME mention') !== -1, b.stderr);

  fs.writeFileSync(path.join(bpDir, 'shell.html'), '<html><body><!-- PG:CONTENT --></body></html>');
  b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  check('shell missing PG:SNIPPET -> exit 1, page untouched', b.code === 1 &&
    fs.readFileSync(path.join(bpDir, 'playground.html'), 'utf8').indexOf('another BEGIN PG RUNTIME mention') !== -1, b.stderr);

  fs.writeFileSync(path.join(bpDir, 'shell.html'),
    '<html><body><!-- PG:CONTENT --><!-- PG:CONTENT --><!-- PG:SNIPPET --></body></html>');
  b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  check('duplicate PG:CONTENT -> exit 1', b.code === 1, 'code=' + b.code);

  fs.writeFileSync(path.join(bpDir, 'shell.html'), FIXTURE_SHELL);
  fs.unlinkSync(path.join(bpDir, 'content.html'));
  b = runScript(ASSEMBLE_JS, ['--dir', bpDir]);
  check('missing content.html -> exit 1', b.code === 1, 'code=' + b.code);

  console.log('\n# server-side assembly (content.html -> playground.html)');

  var asmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-asm-'));
  fs.writeFileSync(path.join(asmDir, 'shell.html'), FIXTURE_SHELL);
  fs.writeFileSync(path.join(asmDir, 'content.html'), '<h1 id="asm">asm-one</h1>');
  var s4 = await startServer(asmDir, { PG_TEST_WAIT_MS: '5000' });
  var asmPage = path.join(asmDir, 'playground.html');

  check('boot-time assembly publishes playground.html', await waitFor(function () {
    return readFileOr(asmPage, '').indexOf('asm-one') !== -1;
  }, 3000));
  built = fs.readFileSync(asmPage, 'utf8');
  check('boot assembly contains the runtime block once', built.split('BEGIN PG RUNTIME').length === 2);
  r = await request(s4.port, 'GET', '/');
  check('GET / serves the assembled page', r.status === 200 && r.body.indexOf('asm-one') !== -1);

  r = await request(s4.port, 'GET', '/api/status');
  var asmSt = JSON.parse(r.body);
  t0 = Date.now();
  parked = request(s4.port, 'GET', '/api/status?wait=1&since=' +
    encodeURIComponent(String(asmSt.htmlVersion) + ':' + asmSt.claude.seq));
  await sleep(150);
  fs.writeFileSync(path.join(asmDir, 'content.html'), '<h1 id="asm">asm-two</h1>');
  r = await parked;
  lpDt = Date.now() - t0;
  check('content edit rebuilds and wakes the parked long-poll', r.status === 200 &&
    JSON.parse(r.body).htmlVersion !== asmSt.htmlVersion && lpDt < 3000, lpDt + ' ms');
  check('rebuilt page carries the new content', await waitFor(function () {
    return readFileOr(asmPage, '').indexOf('asm-two') !== -1;
  }, 2000));

  fs.writeFileSync(path.join(asmDir, 'shell.html'), FIXTURE_SHELL.replace('<body>', '<body data-shell="v2">'));
  check('shell replacement rebuilds (skill switch on a reused server)', await waitFor(function () {
    var p = readFileOr(asmPage, '');
    return p.indexOf('data-shell="v2"') !== -1 && p.indexOf('asm-two') !== -1;
  }, 3000));

  fs.writeFileSync(path.join(asmDir, 'content.html'),
    '<svg id="chart"></svg><script>d3.select("#chart");</script>');
  check('d3 content hot-injects the vendored build', await waitFor(function () {
    return readFileOr(asmPage, '').indexOf(d3Head) !== -1;
  }, 3000));

  fs.writeFileSync(path.join(asmDir, 'content.html'), '');
  await sleep(700); // debounce + margin
  check('empty content write keeps the previous page (torn-write guard)',
    readFileOr(asmPage, '').indexOf(d3Head) !== -1);

  fs.writeFileSync(path.join(asmDir, 'shell.html'),
    '<html><body><!-- PG:CONTENT --><!-- PG:CONTENT --><!-- PG:SNIPPET --></body></html>');
  fs.writeFileSync(path.join(asmDir, 'content.html'), '<p>should not publish</p>');
  await sleep(700);
  check('broken shell keeps the previous page, server stays up',
    readFileOr(asmPage, '').indexOf(d3Head) !== -1 &&
    (await request(s4.port, 'GET', '/api/health')).status === 200);

  console.log('\n# status.js: progress posts + --end');

  var st = runScript(STATUS_JS, ['--dir', asmDir, '--state', 'working', '--note', 'busy now']);
  check('status.js posts a working note', st.code === 0 && st.stdout.indexOf('STATUS POSTED seq=') === 0, st.stderr);
  r = await request(s4.port, 'GET', '/api/status');
  status = JSON.parse(r.body);
  check('working note visible in /api/status', status.claude.state === 'working' && status.claude.note === 'busy now');

  st = runScript(STATUS_JS, ['--dir', asmDir, '--state', 'working', '--note', new Array(400).join('n')]);
  check('status.js clamps the note client-side', st.code === 0 && st.stderr.indexOf('truncated') !== -1);
  r = await request(s4.port, 'GET', '/api/status');
  check('clamped note arrives at 300 chars', JSON.parse(r.body).claude.note.length === 300);

  st = runScript(STATUS_JS, ['--dir', asmDir, '--end']);
  check('status.js --end prints PLAYGROUND ENDED', st.code === 0 && st.stdout.indexOf('PLAYGROUND ENDED') !== -1, st.stderr);
  check('--end killed the server', await waitForDead(s4.port, 3000));
  check('--end deleted server.json', !fs.existsSync(path.join(asmDir, 'server.json')));
  st = runScript(STATUS_JS, ['--dir', asmDir, '--end']);
  check('--end with nothing to end -> exit 1', st.code === 1 && st.stderr.indexOf('STATUS FAILED') !== -1);

  console.log('\n# start.js: bootstrap (--shell/--title)');

  var fixtureShellPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-shell-')), 'shell.html');
  fs.writeFileSync(fixtureShellPath, FIXTURE_SHELL);

  var proj = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-proj-'));
  fs.mkdirSync(path.join(proj, '.git'));
  var session = path.join(proj, '.playground');

  var st0 = runScript(START_JS, ['--dir', session]);
  check('fresh dir without --shell -> exit 1', st0.code === 1 && st0.stderr.indexOf('--shell') !== -1);

  var st1 = runScript(START_JS, ['--dir', session, '--shell', fixtureShellPath, '--title', 'Demo & Co']);
  check('fresh dir -> PLAYGROUND READY', st1.code === 0 &&
    st1.stdout.indexOf('PLAYGROUND READY') !== -1, st1.stderr);
  check('start.js no longer prints the token', st1.stdout.indexOf('TOKEN') === -1);
  var copiedShell = readFileOr(path.join(session, 'shell.html'), '');
  check('shell copied with PG:TITLE filled and escaped',
    copiedShell.indexOf('<title>Demo &amp; Co</title>') !== -1 && copiedShell.indexOf('PG:TITLE') === -1);
  var info1 = JSON.parse(fs.readFileSync(path.join(session, 'server.json'), 'utf8'));
  r = await request(info1.port, 'GET', '/api/health');
  check('detached server is healthy', r.status === 200 && JSON.parse(r.body).ok === true);
  check('.gitignore gained .playground/',
    fs.readFileSync(path.join(proj, '.gitignore'), 'utf8').indexOf('.playground/') !== -1);

  fs.writeFileSync(path.join(session, 'cycles'), '7\n');
  var st2 = runScript(START_JS, ['--dir', session, '--shell', fixtureShellPath, '--title', 'Second']);
  check('second start reuses the healthy server', st2.code === 0 &&
    st2.stdout.indexOf('PLAYGROUND REUSED') !== -1 && st2.stdout.indexOf(':' + info1.port + '/') !== -1, st2.stderr);
  check('reuse overwrites the shell (new title)',
    readFileOr(path.join(session, 'shell.html'), '').indexOf('<title>Second</title>') !== -1);
  check('bootstrap resets the cycle counter', !fs.existsSync(path.join(session, 'cycles')));
  check('.gitignore line not duplicated',
    (fs.readFileSync(path.join(proj, '.gitignore'), 'utf8').match(/\.playground\//g) || []).length === 1);

  await postJson(info1.port, '/api/shutdown', {}, { 'X-PG-Token': info1.token });
  check('detached server dies on shutdown', await waitForDead(info1.port, 2000));
  var st3 = runScript(START_JS, ['--dir', session]); // stale server.json + existing shell: resume case
  var info2 = JSON.parse(fs.readFileSync(path.join(session, 'server.json'), 'utf8'));
  check('stale server.json -> fresh boot, kept shell (no --shell needed)', st3.code === 0 &&
    st3.stdout.indexOf('PLAYGROUND READY') !== -1 && info2.pid !== info1.pid &&
    readFileOr(path.join(session, 'shell.html'), '').indexOf('<title>Second</title>') !== -1, st3.stderr);
  await postJson(info2.port, '/api/shutdown', {}, { 'X-PG-Token': info2.token });
  await waitForDead(info2.port, 2000);

  var proj2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-smoke-proj2-'));
  var session2 = path.join(proj2, '.playground');
  var st4 = runScript(START_JS, ['--dir', session2, '--shell', fixtureShellPath]);
  var info3 = JSON.parse(fs.readFileSync(path.join(session2, 'server.json'), 'utf8'));
  check('start.js works outside a git repo', st4.code === 0 && st4.stdout.indexOf('PLAYGROUND READY') !== -1, st4.stderr);
  check('no .gitignore without a .git dir', !fs.existsSync(path.join(proj2, '.gitignore')));
  check('default title is Playground',
    readFileOr(path.join(session2, 'shell.html'), '').indexOf('<title>Playground</title>') !== -1);
  await postJson(info3.port, '/api/shutdown', {}, { 'X-PG-Token': info3.token });
  await waitForDead(info3.port, 2000);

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
  var API_SURFACE = ['send', 'input', 'action', 'mode', 'takeText', 'formatForPrompt', 'highlight', 'theme'];
  check('snippet exposes the 1:1 wire API', !!pgApi && API_SURFACE.every(function (k) { return typeof pgApi[k] === 'function'; }));
  var REMOVED = ['feedback', 'answer', 'regenerate', 'done'];
  check('removed sugar is gone', REMOVED.every(function (k) { return typeof pgApi[k] === 'undefined'; }));
  check('mode is null before init', pgApi.mode() === null);

  var block = pgApi.formatForPrompt({ type: 'user-input', text: 'hi there', target: 'w1', data: { a: 1 } });
  check('formatForPrompt builds the paste block', block.indexOf('[playground feedback]') === 0 &&
    block.indexOf('type: user-input') !== -1 && block.indexOf('text: hi there') !== -1 &&
    block.indexOf('target: w1') !== -1 && block.indexOf('"a":1') !== -1);
  block = pgApi.formatForPrompt({ type: 'action', action: 'do-it', data: { a: 1 } });
  check('formatForPrompt carries the action name', block.indexOf('action: do-it') !== -1);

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
  check('file-mode CSS hides data-pg-action and data-pg-claude',
    snippetHtml.indexOf('body.pg-file [data-pg-action]') !== -1 &&
    snippetHtml.indexOf('body.pg-file [data-pg-claude]') !== -1);

  pgFile.theme(true);
  var lightOn = domFile.document.documentElement.className.indexOf('pg-light') !== -1;
  pgFile.theme(false);
  var lightOff = domFile.document.documentElement.className.indexOf('pg-light') === -1;
  check('pg.theme toggles the pg-light class on html', lightOn && lightOff);

  // API mode + long-poll loop: the stub answers the probe and the first poll,
  // then leaves the next request parked - exactly one in flight, carrying
  // wait=1&since=<htmlVersion>:<seq> and the 35 s client timeout.
  var domApi = makeDom('http:');
  var apiRequests = [];
  var stubStatus = JSON.stringify({ ok: true, htmlVersion: 123.45, lastMessageId: 0,
    claude: { state: 'idle', note: '', choices: [], seq: 0, ts: null } });
  domApi.XMLHttpRequest = function () {
    var self = this;
    this.url = null;
    this.method = null;
    this.sentBody = null;
    this.timeout = 0;
    this.ontimeout = null;
    this.open = function (method, u) { self.method = method; self.url = u; apiRequests.push(self); };
    this.setRequestHeader = function () {};
    this.send = function (payload) {
      self.sentBody = payload || null;
      if (self.method !== 'GET') return; // POSTs stay pending: body capture is the point
      if (apiRequests.length > 2) return; // later polls stay parked, like the real server
      self.readyState = 4;
      self.status = 200;
      self.responseText = stubStatus;
      if (self.onreadystatechange) self.onreadystatechange();
    };
  };
  var pgApi2 = loadSnippet(domApi);
  domApi.listeners['DOMContentLoaded']();
  await sleep(50); // let the 0 ms re-issue timers run
  check('api mode detected from the probe', pgApi2.mode() === 'api');
  check('visible tab re-issues a long-poll immediately', apiRequests.length >= 3);
  check('poll carries wait=1&since=<htmlVersion>:<seq>', apiRequests.length >= 2 &&
    apiRequests[1].url.indexOf('/api/status?wait=1&since=') === 0 &&
    apiRequests[1].url.indexOf('123.45%3A0') !== -1, apiRequests[1] && apiRequests[1].url);
  check('long-poll sets the 35 s client timeout with ontimeout wired', apiRequests.length >= 2 &&
    apiRequests[1].timeout === 35000 && typeof apiRequests[1].ontimeout === 'function');

  function lastMessagePost() {
    for (var i = apiRequests.length - 1; i >= 0; i--) {
      if (apiRequests[i].url === '/api/message') return apiRequests[i];
    }
    return null;
  }

  pgApi2.input('hello there', 'w1');
  var sent = lastMessagePost();
  check('pg.input posts a user-input wire body', !!sent &&
    sent.sentBody.indexOf('"type":"user-input"') !== -1 &&
    sent.sentBody.indexOf('"text":"hello there"') !== -1 &&
    sent.sentBody.indexOf('"target":"w1"') !== -1 &&
    sent.sentBody.indexOf('"nonce"') !== -1, sent && sent.sentBody);

  pgApi2.action('remix', { variant: 'B' });
  sent = lastMessagePost();
  check('pg.action posts an action wire body with top-level action', !!sent &&
    sent.sentBody.indexOf('"type":"action"') !== -1 &&
    sent.sentBody.indexOf('"action":"remix"') !== -1 &&
    sent.sentBody.indexOf('"variant":"B"') !== -1, sent && sent.sentBody);

  // Declarative delegate: a click on (or inside) a [data-pg-action] element
  // sends the action with parsed data-pg-data - no inline JS in content.
  var actionNode = {
    className: '', parentNode: null,
    getAttribute: function (k) {
      if (k === 'data-pg-action') return 'my-act';
      if (k === 'data-pg-data') return '{"v":2}';
      return null;
    }
  };
  var innerNode = { className: '', parentNode: actionNode, getAttribute: function () { return null; } };
  domApi.listeners['click']({ target: innerNode });
  sent = lastMessagePost();
  check('data-pg-action delegate sends the action (nearest ancestor wins)', !!sent &&
    sent.sentBody.indexOf('"action":"my-act"') !== -1 &&
    sent.sentBody.indexOf('"v":2') !== -1, sent && sent.sentBody);

  var badDataNode = {
    className: '', parentNode: null,
    getAttribute: function (k) {
      if (k === 'data-pg-action') return 'broken-data';
      if (k === 'data-pg-data') return '{oops';
      return null;
    }
  };
  domApi.listeners['click']({ target: badDataNode });
  sent = lastMessagePost();
  check('invalid data-pg-data JSON degrades to no data, still sends', !!sent &&
    sent.sentBody.indexOf('"action":"broken-data"') !== -1 &&
    sent.sentBody.indexOf('"data"') === -1, sent && sent.sentBody);

  console.log('\n# shells: static contract checks');

  var skillNames = ['interactive-playground', 'teach-me', 'pr-playground', 'design-playground'];
  for (var si = 0; si < skillNames.length; si++) {
    var shellPath = path.join(SKILLS, skillNames[si], 'shell.html');
    var shell = readFileOr(shellPath, '');
    check(skillNames[si] + ': shell has exactly one PG:CONTENT and one PG:SNIPPET',
      shell.split('<!-- PG:CONTENT -->').length === 2 && shell.split('<!-- PG:SNIPPET -->').length === 2);
    check(skillNames[si] + ': shell has PG:TITLE and #pg-actions',
      shell.indexOf('<!-- PG:TITLE -->') !== -1 && shell.indexOf('id="pg-actions"') !== -1);
    check(skillNames[si] + ': shell uses no removed pg API',
      !/pg\.(feedback|answer|regenerate|done)\s*\(/.test(shell));
  }

  console.log('\n' + (failures === 0 ? 'ALL GREEN (' + caseNo + ' checks)' : failures + ' FAILURE(S) of ' + caseNo));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(function (err) {
  console.error('smoke test crashed: ' + (err && err.stack || err));
  process.exit(1);
});
