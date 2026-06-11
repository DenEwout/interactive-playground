#!/usr/bin/env node
/*
 * Playground CLI - implements PROTOCOL.md "CLI". One entry point:
 *   node playground.js start --dir <abs> [--title "<page title>"]
 *   node playground.js watch --dir <abs> [--timeout <s>] [--note "..."] [--choices '<json>']
 *   node playground.js end   --dir <abs>
 * Node >= 18, CommonJS, zero deps.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const POLL_MS = 500;
const LIVENESS_EVERY_MS = 5000;
const CHECKIN_EVERY_CYCLES = 30;
const READY_POLL_MS = 50;
const READY_TIMEOUT_MS = 5000;

const cmd = process.argv[2];
const args = { dir: null, title: 'Playground', timeout: 600, note: null, choices: null };
for (let i = 3; i < process.argv.length; i++) {
  const a = process.argv[i];
  const v = process.argv[i + 1];
  if (a === '--dir' && v) { args.dir = path.resolve(v); i++; }
  else if (a === '--title' && v !== undefined) { args.title = v; i++; }
  else if (a === '--timeout' && v) { args.timeout = Math.max(1, parseInt(v, 10) || 600); i++; }
  else if (a === '--note' && v !== undefined) { args.note = v; i++; }
  else if (a === '--choices' && v !== undefined) { args.choices = v; i++; }
}

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}
if (!['start', 'watch', 'end'].includes(cmd) || !args.dir) {
  fail('Usage: node playground.js <start|watch|end> --dir <abs session dir> [--title "..."] [--timeout <s>] [--note "..."] [--choices \'<json>\']');
}

const DIR = args.dir;
const SERVER_JSON = path.join(DIR, 'server.json');
const MESSAGES_PATH = path.join(DIR, 'messages.jsonl');
const CURSOR_PATH = path.join(DIR, 'cursor');
const CYCLES_PATH = path.join(DIR, 'cycles');
const LOG_PATH = path.join(DIR, 'server.log');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readOr = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readInt = (p) => { const n = parseInt(readOr(p) ?? '', 10); return Number.isNaN(n) ? 0 : n; };

function readServerJson() {
  try {
    const info = JSON.parse(fs.readFileSync(SERVER_JSON, 'utf8'));
    return info && typeof info.port === 'number' && typeof info.pid === 'number' ? info : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, other user: alive
  }
}

async function api(info, route, body) {
  const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
    signal: AbortSignal.timeout(3000),
    ...(body !== undefined && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
  });
  const data = await res.json();
  if (!res.ok || data.ok !== true) throw new Error(`${route} -> ${res.status}`);
  return data;
}

/* ---------- start ---------- */

// Conventional layout only: <project>/.playground next to <project>/.git
// gets a gitignore line; any other session dir is left alone.
function ensureGitignore() {
  if (path.basename(DIR) !== '.playground') return;
  const project = path.dirname(DIR);
  if (!fs.existsSync(path.join(project, '.git'))) return;
  const giPath = path.join(project, '.gitignore');
  const gi = readOr(giPath) ?? '';
  if (gi.split(/\r?\n/).some((l) => /^\/?\.playground\/?$/.test(l.trim()))) return;
  try {
    fs.appendFileSync(giPath, (gi === '' || gi.endsWith('\n') ? '' : '\n') + '.playground/\n');
  } catch { /* unwritable .gitignore is not fatal */ }
}

function sameDir(reported) {
  if (typeof reported !== 'string') return false;
  let [a, b] = [path.resolve(reported), path.resolve(DIR)];
  if (process.platform === 'win32') [a, b] = [a.toLowerCase(), b.toLowerCase()];
  return a === b;
}

const tailLog = () => (readOr(LOG_PATH) ?? '(no server.log)').split('\n').slice(-10).join('\n');

async function start() {
  if (parseInt(process.version.slice(1), 10) < 18) {
    fail(`START FAILED: Node >= 18 required, found ${process.version}`);
  }
  fs.mkdirSync(DIR, { recursive: true });
  ensureGitignore();
  try { fs.unlinkSync(CYCLES_PATH); } catch { /* fresh check-in window */ }

  const existing = readServerJson();
  if (existing) {
    try {
      const st = await api(existing, '/api/status');
      if (st.app === 'playgrounds' && sameDir(st.dir)) {
        console.log(`PLAYGROUND REUSED http://127.0.0.1:${existing.port}/`);
        return;
      }
    } catch { /* stale or foreign server.json: replace it */ }
  }

  try { fs.unlinkSync(SERVER_JSON); } catch { /* none */ }
  // Windows-safe detach: stdio to a file handle, unref, close our copy.
  const fd = fs.openSync(LOG_PATH, 'a');
  const child = spawn(process.execPath,
    [path.join(__dirname, 'server.js'), '--dir', DIR, '--title', args.title],
    { detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
  child.on('error', (e) => fail(`START FAILED: cannot spawn server: ${e.message}`));
  child.unref();
  fs.closeSync(fd);

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const info = readServerJson();
    if (info && info.pid === child.pid) {
      try {
        await api(info, '/api/status');
        console.log(`PLAYGROUND READY http://127.0.0.1:${info.port}/`);
        return;
      } catch { /* not listening yet */ }
    }
    await sleep(READY_POLL_MS);
  }
  fail(`START FAILED: server did not become ready within ${READY_TIMEOUT_MS / 1000}s.\n--- server.log ---\n${tailLog()}`);
}

/* ---------- watch ---------- */

// Full read + filter each tick: messages.jsonl is capped and tiny, so no
// offset bookkeeping. A torn/corrupt line is skipped and re-read next tick
// (cursor only advances on delivery - at-least-once).
function messagesAfter(cursor) {
  const out = [];
  for (const line of (readOr(MESSAGES_PATH) ?? '').split('\n')) {
    try {
      const m = JSON.parse(line);
      if (m && typeof m.id === 'number' && m.id > cursor) out.push(m);
    } catch { /* skip */ }
  }
  return out;
}

async function watch() {
  if (args.note !== null || args.choices !== null) {
    let choices = [];
    if (args.choices !== null) {
      try {
        choices = JSON.parse(args.choices);
      } catch (e) {
        fail(`WATCH ERROR --choices is not valid JSON: ${e.message}`);
      }
    }
    const info = readServerJson();
    if (info) {
      // Raw values: the server sanitizes (PROTOCOL.md). A failed post only
      // warns - the liveness check below is the authority on a dead server.
      api(info, '/api/claude-status', { state: 'idle', note: args.note ?? '', choices })
        .catch((e) => process.stderr.write(`WATCH status post failed: ${e.message}\n`));
    } else {
      process.stderr.write('WATCH status post failed: no server.json\n');
    }
  }

  const cursor = readInt(CURSOR_PATH);
  const deadline = Date.now() + args.timeout * 1000;
  let nextLiveness = 0;

  for (;;) {
    const now = Date.now();
    if (now >= nextLiveness) {
      nextLiveness = now + LIVENESS_EVERY_MS;
      const info = readServerJson();
      if (!info || !pidAlive(info.pid)) {
        console.log('WATCH SERVER_DEAD - tell the user; offer to restart or finish');
        process.exit(3);
      }
    }
    const fresh = messagesAfter(cursor);
    if (fresh.length > 0) {
      let highest = cursor;
      for (const m of fresh) {
        console.log(JSON.stringify(m));
        if (m.id > highest) highest = m.id;
      }
      try { fs.writeFileSync(CURSOR_PATH, `${highest}\n`); }
      catch (e) { process.stderr.write(`WATCH cursor write failed: ${e.message}\n`); }
      const cycles = readInt(CYCLES_PATH) + 1; // watcher-owned runaway counter
      const checkin = cycles >= CHECKIN_EVERY_CYCLES;
      try { fs.writeFileSync(CYCLES_PATH, `${checkin ? 0 : cycles}\n`); } catch { /* non-fatal */ }
      if (checkin) console.log(`WATCH CHECKIN ${CHECKIN_EVERY_CYCLES} cycles - ask the user before continuing`);
      process.exit(0);
    }
    if (now >= deadline) {
      console.log('WATCH IDLE_TIMEOUT - ask the user: keep watching or finish');
      process.exit(2);
    }
    await sleep(POLL_MS);
  }
}

/* ---------- end ---------- */

async function end() {
  const info = readServerJson();
  if (!info) fail(`END FAILED: no usable server.json in ${DIR} - nothing to end`);
  try { await api(info, '/api/shutdown', {}); } catch { /* probably already dead */ }
  const deadline = Date.now() + 2000;
  while (pidAlive(info.pid) && Date.now() < deadline) await sleep(100);
  if (pidAlive(info.pid)) {
    try { process.kill(info.pid); } catch { /* raced its own exit */ }
    await sleep(100);
  }
  try { fs.unlinkSync(SERVER_JSON); } catch { /* already gone */ }
  console.log('PLAYGROUND ENDED');
}

({ start, watch, end })[cmd]().catch((e) => fail(`${cmd.toUpperCase()} FAILED: ${e.message}`));
