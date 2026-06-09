#!/usr/bin/env node
/*
 * Playground watcher - implements PROTOCOL.md v1.
 * Blocks until a new message appears in messages.jsonl, prints it, exits 0.
 * Exit 2: idle timeout. Exit 3: server dead.
 * Zero dependencies, CommonJS, Node >= 14.
 */
'use strict';

var fs = require('fs');
var path = require('path');

var POLL_MS = 500;
var LIVENESS_EVERY_MS = 5000;

function parseArgs(argv) {
  var args = { dir: null, timeout: 600 };
  for (var i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      args.dir = path.resolve(argv[i + 1]);
      i++;
    } else if (argv[i] === '--timeout' && argv[i + 1]) {
      args.timeout = parseInt(argv[i + 1], 10) || 600;
      i++;
    }
  }
  return args;
}

var args = parseArgs(process.argv);
if (!args.dir) {
  process.stderr.write('Usage: node watch.js --dir <absolute session dir> [--timeout <seconds>]\n');
  process.exit(1);
}

var DIR = args.dir;
var MESSAGES_PATH = path.join(DIR, 'messages.jsonl');
var CURSOR_PATH = path.join(DIR, 'cursor');
var SERVER_JSON_PATH = path.join(DIR, 'server.json');

function readCursor() {
  try {
    var n = parseInt(fs.readFileSync(CURSOR_PATH, 'utf8').trim(), 10);
    return isNaN(n) ? 0 : n;
  } catch (e) {
    return 0;
  }
}

function readMessagesAfter(cursor) {
  var raw;
  try {
    raw = fs.readFileSync(MESSAGES_PATH, 'utf8');
  } catch (e) {
    return [];
  }
  var out = [];
  var lines = raw.split('\n');
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/\r/g, '').trim();
    if (line === '') continue;
    var msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      continue; // skip torn/partial writes; complete line picked up next poll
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

function tick() {
  var now = Date.now();

  if (now >= nextLivenessCheck) {
    nextLivenessCheck = now + LIVENESS_EVERY_MS;
    if (!serverAlive()) {
      process.stdout.write('WATCH SERVER_DEAD\n');
      process.exit(3);
    }
  }

  var cursor = readCursor();
  var fresh = readMessagesAfter(cursor);
  if (fresh.length > 0) {
    var highest = cursor;
    for (var i = 0; i < fresh.length; i++) {
      process.stdout.write(JSON.stringify(fresh[i]) + '\n');
      if (fresh[i].id > highest) highest = fresh[i].id;
    }
    fs.writeFileSync(CURSOR_PATH, String(highest) + '\n');
    process.exit(0);
  }

  if (now >= deadline) {
    process.stdout.write('WATCH IDLE_TIMEOUT\n');
    process.exit(2);
  }

  setTimeout(tick, POLL_MS);
}

tick();
