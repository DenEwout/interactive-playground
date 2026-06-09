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

function request(port, method, reqPath, body, headers) {
  return new Promise(function (resolve, reject) {
    var opts = {
      host: '127.0.0.1',
      port: port,
      method: method,
      path: reqPath,
      headers: headers || {}
    };
    var req = http.request(opts, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function postJson(port, reqPath, obj) {
  var body = JSON.stringify(obj);
  return request(port, 'POST', reqPath, body, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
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

  var r = await request(port, 'GET', '/');
  check('GET / without html -> 404 friendly page', r.status === 404 && r.body.indexOf('No playground yet') !== -1);

  fs.writeFileSync(path.join(dir, 'playground.html'), '<!doctype html><html><body><h1>pg-fixture</h1></body></html>');
  r = await request(port, 'GET', '/');
  check('GET / serves playground.html', r.status === 200 && r.body.indexOf('pg-fixture') !== -1);
  check('GET / sets no-store', (r.headers['cache-control'] || '') === 'no-store');

  r = await request(port, 'GET', '/api/status');
  var status = JSON.parse(r.body);
  check('GET /api/status', r.status === 200 && status.ok === true && status.htmlVersion > 0 && status.lastMessageId === 0);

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

  r = await postJson(port, '/api/message', { type: 'feedback', text: 'make it blue', nonce: 'nonce-1' });
  check('duplicate nonce deduped', r.status === 200 && JSON.parse(r.body).deduped === true);
  check('dedup did not persist', fs.readFileSync(path.join(dir, 'messages.jsonl'), 'utf8').trim().split('\n').length === 1);

  var big = JSON.stringify({ type: 'feedback', text: new Array(70000).join('x'), nonce: 'nonce-big' });
  r = await request(port, 'POST', '/api/message', big, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(big)
  });
  check('oversize body -> 413', r.status === 413 && JSON.parse(r.body).error === 'too_large');

  r = await request(port, 'POST', '/api/message', '{not json', {
    'Content-Type': 'application/json',
    'Content-Length': 9
  });
  check('malformed JSON -> 400', r.status === 400 && JSON.parse(r.body).error === 'bad_json');

  r = await postJson(port, '/api/message', { type: 'hack', nonce: 'nonce-2' });
  check('unknown type -> 400', r.status === 400 && JSON.parse(r.body).error === 'bad_type');

  r = await request(port, 'GET', '/../server.json');
  check('traversal /../server.json -> 404', r.status === 404 && r.body.indexOf('"port"') === -1);
  r = await request(port, 'GET', '/%2e%2e/server.json');
  check('traversal /%2e%2e/server.json -> 404', r.status === 404 && r.body.indexOf('"port"') === -1);
  r = await request(port, 'GET', '/messages.jsonl');
  check('no static serving of session files -> 404', r.status === 404 && r.body.indexOf('nonce') === -1);

  console.log('\n# watcher: delivery, timeout, dead server');

  // The happy-path message (id 1) was never delivered: the watcher must catch up on backlog immediately.
  var w = await runWatcher(dir, 30);
  check('watcher delivers backlog and exits 0', w.code === 0 && w.stdout.indexOf('make it blue') !== -1, 'code=' + w.code);
  check('cursor advanced to 1', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '1');

  var watcherPromise = runWatcher(dir, 30);
  await sleep(700); // watcher is polling now
  await postJson(port, '/api/message', { type: 'action', data: { action: 'next-lesson' }, nonce: 'nonce-3' });
  w = await watcherPromise;
  check('watcher exits 0 on live message', w.code === 0, 'code=' + w.code);
  check('watcher prints the message', w.stdout.indexOf('"next-lesson"') !== -1);
  check('cursor advanced to 2', fs.readFileSync(path.join(dir, 'cursor'), 'utf8').trim() === '2');

  w = await runWatcher(dir, 2);
  check('watcher idle timeout -> exit 2', w.code === 2 && w.stdout.indexOf('WATCH IDLE_TIMEOUT') !== -1, 'code=' + w.code);

  console.log('\n# shutdown');
  r = await postJson(port, '/api/shutdown', {});
  check('POST /api/shutdown -> 200', r.status === 200 && JSON.parse(r.body).ok === true);
  check('server process exits after shutdown', await waitForExit(s.proc, 2000));

  w = await runWatcher(dir, 30);
  check('watcher detects dead server -> exit 3', w.code === 3 && w.stdout.indexOf('WATCH SERVER_DEAD') !== -1, 'code=' + w.code);

  console.log('\n' + (failures === 0 ? 'ALL GREEN (' + caseNo + ' checks)' : failures + ' FAILURE(S) of ' + caseNo));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(function (err) {
  console.error('smoke test crashed: ' + (err && err.stack || err));
  process.exit(1);
});
