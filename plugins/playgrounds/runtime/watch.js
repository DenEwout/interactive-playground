#!/usr/bin/env node
/*
 * Playground watcher - implements PROTOCOL.md "Watcher".
 * The standard "reply, then wait" turn ending: optionally posts Claude's idle
 * note + choices first (--note/--choices), then blocks until a new message
 * appears in messages.jsonl, prints it, exits 0 (appending WATCH CHECKIN every
 * 30 deliveries). Exit 2: idle timeout. Exit 3: server dead. Exit 1: usage.
 * Zero dependencies, CommonJS, Node >= 14.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var status = require('./status.js');

var POLL_MS = 500;
var LIVENESS_EVERY_MS = 5000;
var CHECKIN_EVERY_CYCLES = 30;

function usageFail(msg) {
  process.stderr.write('WATCH ERROR ' + msg + '\n');
  process.exit(1);
}

function parseArgs(argv) {
  var args = { dir: null, timeout: 600, note: null, choices: null };
  for (var i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      args.dir = path.resolve(argv[i + 1]);
      i++;
    } else if (argv[i] === '--timeout' && argv[i + 1]) {
      var t = parseInt(argv[i + 1], 10);
      args.timeout = isNaN(t) ? 600 : Math.max(1, t); // explicit 0/negative clamp to 1s, not the default
      i++;
    } else if (argv[i] === '--note' && argv[i + 1] !== undefined) {
      args.note = argv[i + 1];
      i++;
    } else if (argv[i] === '--choices' && argv[i + 1] !== undefined) {
      args.choices = argv[i + 1];
      i++;
    }
  }
  return args;
}

var args = parseArgs(process.argv);
if (!args.dir) {
  usageFail('missing --dir. Usage: node watch.js --dir <abs session dir> [--timeout <seconds>] [--note "..."] [--choices \'[...]\']');
}

var DIR = args.dir;
var MESSAGES_PATH = path.join(DIR, 'messages.jsonl');
var CURSOR_PATH = path.join(DIR, 'cursor');
var CYCLES_PATH = path.join(DIR, 'cycles');
var SERVER_JSON_PATH = path.join(DIR, 'server.json');

// "Reply, then wait" (PROTOCOL.md Watcher): the idle status post happens here
// so one command ends Claude's turn. Unparseable --choices is a usage error
// (nothing posted, nothing watched); a failed post merely warns - the
// liveness check below is the authority on a dead server.
if (args.note !== null || args.choices !== null) {
  var choices = [];
  if (args.choices !== null) {
    try {
      choices = JSON.parse(args.choices);
    } catch (e) {
      usageFail('--choices is not valid JSON: ' + e.message);
    }
  }
  status.postStatus(DIR, 'idle', args.note || '', choices, function (err) {
    if (err) process.stderr.write('WATCH status post failed: ' + err.message + '\n');
  });
}

function readCursor() {
  try {
    var n = parseInt(fs.readFileSync(CURSOR_PATH, 'utf8').trim(), 10);
    return isNaN(n) ? 0 : n;
  } catch (e) {
    return 0;
  }
}

// Runaway accounting (PROTOCOL.md): the watcher owns the cycle count so Claude
// never tracks it across turns. start.js resets the file per bootstrap.
function bumpCycles() {
  var n = 0;
  try {
    n = parseInt(fs.readFileSync(CYCLES_PATH, 'utf8').trim(), 10);
    if (isNaN(n)) n = 0;
  } catch (e) { /* fresh session */ }
  n++;
  var checkin = n >= CHECKIN_EVERY_CYCLES;
  try {
    fs.writeFileSync(CYCLES_PATH, String(checkin ? 0 : n) + '\n');
  } catch (e) {
    process.stderr.write('WATCH cycles write failed: ' + e.message + '\n');
  }
  return checkin;
}

// Incremental reader (PROTOCOL.md): only bytes appended since the last poll
// are read and parsed; an idle poll costs one stat. A trailing line without
// its newline yet is buffered in `partial` until the rest arrives.
var fileOffset = 0;
var partial = '';

function readMessagesAfter(cursor) {
  var st;
  try {
    st = fs.statSync(MESSAGES_PATH);
  } catch (e) {
    return [];
  }
  if (st.size < fileOffset) { fileOffset = 0; partial = ''; } // truncated: rescan
  if (st.size === fileOffset) return [];

  var fd, read;
  var buf = Buffer.alloc(st.size - fileOffset);
  try {
    fd = fs.openSync(MESSAGES_PATH, 'r');
    read = fs.readSync(fd, buf, 0, buf.length, fileOffset);
  } catch (e) {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (e2) { /* ignore */ }
  }
  fileOffset += read;

  var lines = (partial + buf.slice(0, read).toString('utf8')).split('\n');
  partial = lines.pop(); // incomplete tail (or '') waits for its newline

  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/\r/g, '').trim();
    if (line === '') continue;
    var msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      continue; // corrupt line: skip it for good
    }
    if (msg && typeof msg.id === 'number' && msg.id > cursor) out.push(msg);
  }
  return out;
}

function serverAlive() {
  var info;
  try {
    info = JSON.parse(fs.readFileSync(SERVER_JSON_PATH, 'utf8'));
  } catch (e) {
    return false;
  }
  if (!info || typeof info.pid !== 'number') return false;
  try {
    process.kill(info.pid, 0);
    return true;
  } catch (e) {
    // EPERM means the pid exists but belongs to another user: alive.
    return e.code === 'EPERM';
  }
}

var deadline = Date.now() + args.timeout * 1000;
var nextLivenessCheck = 0;
var cursor = readCursor(); // read once: only this process writes it, at exit
var pollTimer = null;

// Fast path (PROTOCOL.md Watcher): fs.watch turns an append into an immediate
// tick instead of waiting out the 500 ms poll. The poll stays as the
// normative fallback; a duplicate event just costs one extra stat.
try {
  var dirWatcher = fs.watch(DIR, function (evt, name) {
    if (!name || name.toString() === 'messages.jsonl') {
      if (pollTimer) clearTimeout(pollTimer);
      tick();
    }
  });
  // Without an error listener, an async watcher error (session dir deleted)
  // would be an uncaught exception outside the 0/2/3 exit contract.
  dirWatcher.on('error', function () { /* poll fallback keeps working */ });
} catch (e) { /* fs.watch unavailable: 500 ms poll only */ }

function tick() {
  var now = Date.now();

  if (now >= nextLivenessCheck) {
    nextLivenessCheck = now + LIVENESS_EVERY_MS;
    if (!serverAlive()) {
      process.stdout.write('WATCH SERVER_DEAD - tell the user; offer to restart or finish\n');
      process.exit(3);
    }
  }

  var fresh = readMessagesAfter(cursor);
  if (fresh.length > 0) {
    var highest = cursor;
    for (var i = 0; i < fresh.length; i++) {
      process.stdout.write(JSON.stringify(fresh[i]) + '\n');
      if (fresh[i].id > highest) highest = fresh[i].id;
    }
    try {
      fs.writeFileSync(CURSOR_PATH, String(highest) + '\n');
    } catch (e) {
      // Messages were already printed: report on stderr but keep the exit
      // inside the 0/2/3 contract. The next run may re-deliver (at-least-once).
      process.stderr.write('WATCH cursor write failed: ' + e.message + '\n');
    }
    if (bumpCycles()) {
      process.stdout.write('WATCH CHECKIN ' + CHECKIN_EVERY_CYCLES + ' cycles - ask the user before continuing\n');
    }
    process.exit(0);
  }

  if (now >= deadline) {
    process.stdout.write('WATCH IDLE_TIMEOUT - ask the user: keep watching or finish\n');
    process.exit(2);
  }

  pollTimer = setTimeout(tick, POLL_MS);
}

tick();
