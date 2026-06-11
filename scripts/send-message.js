#!/usr/bin/env node
/*
 * Dev helper: simulate a browser message to a running playground server.
 * Zero dependencies, CommonJS, Node >= 14. Works on every platform.
 *
 *   node scripts/send-message.js --type user-input --text "make the header blue"
 *   node scripts/send-message.js --type action --action next-lesson --dir ../my-project/.playground
 */
'use strict';

var http = require('http');
var fs = require('fs');
var path = require('path');

var VALID_TYPES = ['user-input', 'action'];

function parseArgs(argv) {
  var args = { dir: path.join(process.cwd(), '.playground') };
  for (var i = 2; i < argv.length; i++) {
    var key = argv[i];
    var val = argv[i + 1];
    if (key === '--type') { args.type = val; i++; }
    else if (key === '--text') { args.text = val; i++; }
    else if (key === '--target') { args.target = val; i++; }
    else if (key === '--action') { args.action = val; i++; }
    else if (key === '--data') { args.data = val; i++; }
    else if (key === '--dir') { args.dir = path.resolve(val); i++; }
  }
  return args;
}

var args = parseArgs(process.argv);
if (VALID_TYPES.indexOf(args.type) === -1) {
  process.stderr.write('Usage: node send-message.js --type <' + VALID_TYPES.join('|') + '> [--text "..."] [--target "..."] [--action <name>] [--data \'{"k":"v"}\'] [--dir <session dir>]\n');
  process.exit(1);
}

var server;
try {
  server = JSON.parse(fs.readFileSync(path.join(args.dir, 'server.json'), 'utf8'));
} catch (e) {
  process.stderr.write('No server.json found in ' + args.dir + ' - is the playground server running?\n');
  process.exit(1);
}

var msg = {
  type: args.type,
  nonce: 'cli-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
};
if (args.text) msg.text = args.text;
if (args.target) msg.target = args.target;
if (args.action) msg.action = args.action;
if (args.data) {
  try {
    msg.data = JSON.parse(args.data);
  } catch (e) {
    process.stderr.write('--data is not valid JSON: ' + e.message + '\n');
    process.exit(1);
  }
}

var body = JSON.stringify(msg);
process.stderr.write('POST http://127.0.0.1:' + server.port + '/api/message\n' + body + '\n');

var req = http.request({
  host: '127.0.0.1',
  port: server.port,
  method: 'POST',
  path: '/api/message',
  headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
}, function (res) {
  var chunks = [];
  res.on('data', function (c) { chunks.push(c); });
  res.on('end', function () {
    process.stdout.write(Buffer.concat(chunks).toString('utf8') + '\n');
    process.exit(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1);
  });
});
req.on('error', function (err) {
  process.stderr.write('Request failed: ' + err.message + '\n');
  process.exit(1);
});
req.end(body);
