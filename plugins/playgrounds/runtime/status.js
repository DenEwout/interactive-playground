#!/usr/bin/env node
/*
 * Playground status helper - implements PROTOCOL.md "Status helper".
 * Posts Claude status to a running session server (token handling and field
 * clamping live here so Claude never deals with either), and ends sessions:
 *
 *   node status.js --dir <abs> --state working --note "<one line>"
 *   node status.js --dir <abs> --end
 *
 * Also required by watch.js for its --note/--choices "reply, then wait" post.
 * Zero dependencies, CommonJS, Node >= 14.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var http = require('http');

var MAX_NOTE_CHARS = 300;
var MAX_CHOICES = 4;
var MAX_CHOICE_LABEL_CHARS = 60;
var MAX_CHOICE_ACTION_CHARS = 50;

function readServerInfo(dir) {
  var info = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'));
  if (!info || typeof info.port !== 'number' || typeof info.token !== 'string') {
    throw new Error('server.json is missing port/token');
  }
  return info;
}

function clampNote(note, warn) {
  if (typeof note !== 'string') return '';
  if (note.length > MAX_NOTE_CHARS) {
    if (warn) warn('note truncated to ' + MAX_NOTE_CHARS + ' chars');
    return note.slice(0, MAX_NOTE_CHARS);
  }
  return note;
}

// Client-side clamping (PROTOCOL.md): oversize fields degrade with a warning
// instead of bouncing off the server's validation.
function clampChoices(choices, warn) {
  if (!Array.isArray(choices)) return [];
  var out = [];
  for (var i = 0; i < choices.length; i++) {
    var c = choices[i];
    if (out.length >= MAX_CHOICES) {
      if (warn) warn('choices beyond the first ' + MAX_CHOICES + ' dropped');
      break;
    }
    if (!c || typeof c !== 'object' || typeof c.label !== 'string') {
      if (warn) warn('choice ' + i + ' dropped: needs a string label');
      continue;
    }
    var hasAction = typeof c.action === 'string';
    var hasText = typeof c.text === 'string';
    if (hasAction === hasText) {
      if (warn) warn('choice ' + i + ' dropped: needs exactly one of action | text');
      continue;
    }
    var clean = { label: c.label.slice(0, MAX_CHOICE_LABEL_CHARS) };
    if (hasAction) {
      clean.action = c.action.slice(0, MAX_CHOICE_ACTION_CHARS);
      if (c.data && typeof c.data === 'object' && !Array.isArray(c.data)) clean.data = c.data;
    } else {
      clean.text = c.text.slice(0, MAX_NOTE_CHARS);
    }
    out.push(clean);
  }
  return out;
}

function postJson(info, route, body, cb) {
  var data = JSON.stringify(body);
  var req = http.request({
    host: '127.0.0.1',
    port: info.port,
    method: 'POST',
    path: route,
    timeout: 3000,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
      'X-PG-Token': info.token
    }
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      var parsed = null;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* non-JSON */ }
      if (res.statusCode === 200 && parsed && parsed.ok === true) cb(null, parsed);
      else cb(new Error(route + ' replied ' + res.statusCode + ' ' + Buffer.concat(chunks).toString('utf8')));
    });
  });
  req.on('timeout', function () { req.destroy(new Error('timeout')); });
  req.on('error', function (err) { cb(err); });
  req.end(data);
}

// Post a Claude status object; clamps note/choices first. cb(err, seq).
function postStatus(dir, state, note, choices, cb) {
  var warn = function (msg) { process.stderr.write('STATUS ' + msg + '\n'); };
  var info;
  try {
    info = readServerInfo(dir);
  } catch (e) {
    cb(e);
    return;
  }
  var body = {
    state: state,
    note: clampNote(note, warn),
    choices: clampChoices(choices, warn)
  };
  postJson(info, '/api/claude-status', body, function (err, parsed) {
    if (err) cb(err);
    else cb(null, parsed.seq);
  });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, other user: alive
  }
}

// End the session (PROTOCOL.md): polite shutdown, short pid poll, hard kill
// fallback, server.json cleanup. cb(err) - err only when there was no
// server.json to act on.
function endSession(dir, cb) {
  var jsonPath = path.join(dir, 'server.json');
  var info;
  try {
    info = readServerInfo(dir);
  } catch (e) {
    cb(new Error('no usable server.json in ' + dir + ' - nothing to end'));
    return;
  }

  function finish() {
    try { fs.unlinkSync(jsonPath); } catch (e) { /* already gone */ }
    cb(null);
  }

  function waitForExit(deadline) {
    if (!pidAlive(info.pid)) { finish(); return; }
    if (Date.now() >= deadline) {
      try { process.kill(info.pid); } catch (e) { /* raced its own exit */ }
      setTimeout(finish, 100);
      return;
    }
    setTimeout(function () { waitForExit(deadline); }, 100);
  }

  postJson(info, '/api/shutdown', {}, function () {
    // A failed POST usually means the server is already gone; the pid poll
    // below settles it either way.
    waitForExit(Date.now() + 2000);
  });
}

module.exports = {
  readServerInfo: readServerInfo,
  clampNote: clampNote,
  clampChoices: clampChoices,
  postStatus: postStatus,
  endSession: endSession
};

if (require.main === module) {
  var args = { dir: null, state: 'working', note: '', choices: null, end: false };
  var argv = process.argv;
  for (var i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) { args.dir = path.resolve(argv[i + 1]); i++; }
    else if (argv[i] === '--state' && argv[i + 1]) { args.state = argv[i + 1]; i++; }
    else if (argv[i] === '--note' && argv[i + 1] !== undefined) { args.note = argv[i + 1]; i++; }
    else if (argv[i] === '--choices' && argv[i + 1] !== undefined) { args.choices = argv[i + 1]; i++; }
    else if (argv[i] === '--end') { args.end = true; }
  }
  if (!args.dir) {
    process.stderr.write('Usage: node status.js --dir <abs session dir> (--state working --note "..." [--choices \'[...]\'] | --end)\n');
    process.exit(1);
  }

  if (args.end) {
    endSession(args.dir, function (err) {
      if (err) {
        process.stderr.write('STATUS FAILED: ' + err.message + '\n');
        process.exit(1);
      }
      process.stdout.write('PLAYGROUND ENDED\n');
      process.exit(0);
    });
  } else {
    var choices = [];
    if (args.choices !== null) {
      try {
        choices = JSON.parse(args.choices);
      } catch (e) {
        process.stderr.write('STATUS FAILED: --choices is not valid JSON: ' + e.message + '\n');
        process.exit(1);
      }
    }
    postStatus(args.dir, args.state === 'idle' ? 'idle' : 'working', args.note, choices, function (err, seq) {
      if (err) {
        process.stderr.write('STATUS FAILED: ' + err.message + '\n');
        process.exit(1);
      }
      process.stdout.write('STATUS POSTED seq=' + seq + '\n');
      process.exit(0);
    });
  }
}
