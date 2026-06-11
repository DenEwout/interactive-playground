#!/usr/bin/env node
/*
 * Playground bootstrap - one call replaces: node version check, gitignore
 * hygiene, shell copy (+ title fill), cycle-counter reset, healthy-server
 * reuse, detached server spawn and readiness wait.
 * Prints PLAYGROUND READY|REUSED <url> on success.
 * Lifecycle orchestration per LOOP.md; the wire protocol lives in PROTOCOL.md.
 * Zero dependencies, CommonJS, Node >= 14.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var http = require('http');
var spawn = require('child_process').spawn;

var READY_POLL_MS = 50;
var READY_TIMEOUT_MS = 5000;

function fail(msg) {
  process.stderr.write('START FAILED: ' + msg + '\n');
  process.exit(1);
}

var major = parseInt(process.version.slice(1), 10);
if (isNaN(major) || major < 14) fail('Node >= 14 required, found ' + process.version);

function parseArgs(argv) {
  var args = { dir: null, shell: null, title: null };
  for (var i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      args.dir = path.resolve(argv[i + 1]);
      i++;
    } else if (argv[i] === '--shell' && argv[i + 1]) {
      args.shell = path.resolve(argv[i + 1]);
      i++;
    } else if (argv[i] === '--title' && argv[i + 1] !== undefined) {
      args.title = argv[i + 1];
      i++;
    }
  }
  return args;
}

var args = parseArgs(process.argv);
if (!args.dir) {
  process.stderr.write('Usage: node start.js --dir <absolute session dir> [--shell <abs path to shell.html>] [--title "<page title>"]\n');
  process.exit(1);
}

var DIR = args.dir;
var SERVER_JSON_PATH = path.join(DIR, 'server.json');
var SHELL_PATH = path.join(DIR, 'shell.html');
var CYCLES_PATH = path.join(DIR, 'cycles');
var LOG_PATH = path.join(DIR, 'server.log');
var SERVER_JS = path.join(__dirname, 'server.js');
var TITLE_MARKER = '<!-- PG:TITLE -->';

function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Shell copy (PROTOCOL.md Bootstrap): --shell overwrites SESSION/shell.html
// (how a second skill takes over a reused server) with PG:TITLE filled at copy
// time. Without --shell an existing copy is kept - the resume case.
function ensureShell() {
  fs.mkdirSync(DIR, { recursive: true });
  if (args.shell) {
    var shell;
    try {
      shell = fs.readFileSync(args.shell, 'utf8');
    } catch (e) {
      fail('cannot read --shell ' + args.shell + ' (' + e.message + ')');
    }
    var title = escapeHtml(args.title || 'Playground');
    while (shell.indexOf(TITLE_MARKER) !== -1) {
      shell = shell.replace(TITLE_MARKER, function () { return title; });
    }
    fs.writeFileSync(SHELL_PATH, shell);
  } else if (!fs.existsSync(SHELL_PATH)) {
    fail('no --shell given and ' + SHELL_PATH + ' does not exist - pass --shell "<skill>/shell.html"');
  }
  // Fresh bootstrap = fresh check-in window for the watcher (PROTOCOL.md).
  try { fs.unlinkSync(CYCLES_PATH); } catch (e) { /* none to reset */ }
}

// Conventional layout only: <project>/.playground/ next to <project>/.git
// gets a gitignore line; any other session dir is left alone.
function ensureGitignore() {
  if (path.basename(DIR) !== '.playground') return;
  var project = path.dirname(DIR);
  if (!fs.existsSync(path.join(project, '.git'))) return;
  var giPath = path.join(project, '.gitignore');
  var gi = '';
  try { gi = fs.readFileSync(giPath, 'utf8'); } catch (e) { /* no .gitignore yet */ }
  var lines = gi.split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (l === '.playground/' || l === '.playground' || l === '/.playground/' || l === '/.playground') return;
  }
  try {
    var sep = gi === '' || /\n$/.test(gi) ? '' : '\n';
    fs.appendFileSync(giPath, sep + '.playground/\n');
  } catch (e) { /* unwritable .gitignore is not fatal to the session */ }
}

function readServerJson() {
  try {
    var info = JSON.parse(fs.readFileSync(SERVER_JSON_PATH, 'utf8'));
    if (info && typeof info.port === 'number' && info.port > 0) return info;
  } catch (e) { /* missing or partial */ }
  return null;
}

function healthCheck(port, cb) {
  var req = http.get({ host: '127.0.0.1', port: port, path: '/api/health', timeout: 1000 }, function (res) {
    var body = '';
    res.on('data', function (c) { body += c; });
    res.on('end', function () {
      try {
        var h = JSON.parse(body);
        cb(res.statusCode === 200 && h && h.ok === true && h.app === 'playgrounds' ? h : null);
      } catch (e) {
        cb(null);
      }
    });
  });
  req.on('timeout', function () { req.destroy(); });
  req.on('error', function () { cb(null); });
}

function sameDir(healthDir) {
  if (typeof healthDir !== 'string') return false;
  var a = path.resolve(healthDir); // health reports forward slashes; resolve normalizes
  var b = path.resolve(DIR);
  if (process.platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  return a === b;
}

function succeed(verb, info) {
  process.stdout.write('PLAYGROUND ' + verb + ' http://127.0.0.1:' + info.port + '/\n');
  process.exit(0);
}

function tailLog() {
  try {
    var log = fs.readFileSync(LOG_PATH, 'utf8');
    var lines = log.split('\n');
    return lines.slice(Math.max(0, lines.length - 10)).join('\n');
  } catch (e) {
    return '(no server.log)';
  }
}

function spawnServer() {
  try { fs.unlinkSync(SERVER_JSON_PATH); } catch (e) { /* none to delete */ }

  // Windows-safe detach: stdio to a file handle (inherit/pipes would keep this
  // process alive), unref, and close the parent's copy of the handle.
  var fd = fs.openSync(LOG_PATH, 'a');
  var child = spawn(process.execPath, [SERVER_JS, '--dir', DIR], {
    detached: true,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', fd, fd]
  });
  child.on('error', function (e) { fail('cannot spawn server: ' + e.message); });
  child.unref();
  fs.closeSync(fd);

  var deadline = Date.now() + READY_TIMEOUT_MS;
  function poll() {
    var info = readServerJson();
    if (info && info.pid === child.pid) {
      healthCheck(info.port, function (h) {
        if (h) succeed('READY', info);
        else if (Date.now() < deadline) setTimeout(poll, READY_POLL_MS);
        else fail('server wrote server.json but never became healthy.\n--- server.log ---\n' + tailLog());
      });
      return;
    }
    if (Date.now() < deadline) {
      setTimeout(poll, READY_POLL_MS);
    } else {
      fail('server did not become ready within ' + (READY_TIMEOUT_MS / 1000) + 's.\n--- server.log ---\n' + tailLog());
    }
  }
  poll();
}

ensureGitignore();
ensureShell();

var existing = readServerJson();
if (existing) {
  healthCheck(existing.port, function (h) {
    if (h && sameDir(h.dir)) succeed('REUSED', existing);
    else spawnServer(); // stale or foreign server.json: replace it
  });
} else {
  spawnServer();
}
