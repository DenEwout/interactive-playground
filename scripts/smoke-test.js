#!/usr/bin/env node
/*
 * Smoke test for the playground runtime (PROTOCOL.md).
 * Covers: the server request table + 2-type wire, the claude-status channel
 * (sanitize-not-reject), server-side assembly (content.md/html, vendor block,
 * PG_DIFF, torn-write guard), the playground.js CLI (start/watch/end, cycles
 * check-in), and static shell/snippet contract checks.
 * Node >= 18, zero deps. Exit 0 = green.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const RUNTIME = path.join(__dirname, '..', 'plugins', 'playgrounds', 'runtime');
const SERVER_JS = path.join(RUNTIME, 'server.js');
const CLI_JS = path.join(RUNTIME, 'playground.js');

let failures = 0;
let caseNo = 0;

function check(name, cond, detail) {
  caseNo++;
  if (cond) console.log(`  ok ${caseNo} - ${name}`);
  else {
    failures++;
    console.error(`  FAIL ${caseNo} - ${name}${detail ? ' :: ' + detail : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readOr = (p, fb = '') => { try { return fs.readFileSync(p, 'utf8'); } catch { return fb; } };
const tmpdir = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `pg-smoke-${tag}-`));

async function waitFor(fn, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(50);
  }
  return fn();
}

async function api(port, route, body, raw) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { status: res.status, body: raw ? await res.text() : await res.json().catch(() => null) };
}

function startServer(dir, extra = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SERVER_JS, '--dir', dir, ...extra]);
    let out = '';
    let done = false;
    proc.stdout.on('data', (c) => {
      out += c;
      const m = out.match(/PLAYGROUND READY http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m && !done) { done = true; resolve({ proc, port: +m[1], getStdout: () => out }); }
    });
    proc.stderr.on('data', (c) => process.stderr.write(c));
    proc.on('exit', (code) => { if (!done) reject(new Error(`server exited early (${code})`)); });
    setTimeout(() => { if (!done) { proc.kill(); reject(new Error('server not ready in 8s')); } }, 8000);
  });
}

const runCli = (cliArgs) => {
  const r = spawnSync(process.execPath, [CLI_JS, ...cliArgs]);
  return { code: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
};

const runCliAsync = (cliArgs) => new Promise((resolve) => {
  const proc = spawn(process.execPath, [CLI_JS, ...cliArgs]);
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (c) => (stdout += c));
  proc.stderr.on('data', (c) => (stderr += c));
  proc.on('exit', (code) => resolve({ code, stdout, stderr }));
});

const waitForExit = (proc, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve(false), ms);
  proc.on('exit', () => { clearTimeout(t); resolve(true); });
});

async function waitForDead(port, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(500) }); }
    catch { return true; }
    await sleep(100);
  }
  return false;
}

async function main() {
  /* ================= server: request table + wire ================= */
  console.log('\n# server: request table + 2-type wire');
  const dirA = tmpdir('srv');
  const s = await startServer(dirA);
  const port = s.port;

  const info = JSON.parse(readOr(path.join(dirA, 'server.json'), '{}'));
  check('server.json carries {port, pid, dir} and nothing else',
    info.port === port && info.pid === s.proc.pid && typeof info.dir === 'string' &&
    Object.keys(info).sort().join() === 'dir,pid,port');

  let r = await api(port, '/', undefined, true);
  check('GET / without page -> plain-text 404', r.status === 404 && r.body.includes('No playground yet'));

  fs.writeFileSync(path.join(dirA, 'playground.html'), '<!doctype html><html><body>fixture</body></html>');
  r = await api(port, '/', undefined, true);
  check('GET / serves playground.html', r.status === 200 && r.body.includes('fixture'));

  r = await api(port, '/api/status');
  check('status carries app/pid/dir/htmlVersion/lastMessageId/claude', r.status === 200 &&
    r.body.app === 'playgrounds' && r.body.pid === s.proc.pid && !r.body.dir.includes('\\') &&
    r.body.htmlVersion > 0 && r.body.lastMessageId === 0 &&
    r.body.claude.state === 'idle' && r.body.claude.seq === 0);

  r = await api(port, '/api/message', { type: 'user-input', text: 'make it blue' });
  check('user-input accepted without a nonce', r.status === 200 && r.body.id === 1);
  await sleep(100);
  check('message echoed to stdout + persisted', s.getStdout().includes('make it blue') &&
    readOr(path.join(dirA, 'messages.jsonl')).trim().split('\n').length === 1);
  r = await api(port, '/api/status');
  check('accepted message flips claude status to working', r.body.claude.state === 'working' && r.body.claude.seq === 1);

  r = await api(port, '/api/message', { type: 'action', action: 'z'.repeat(100), data: { n: 1 } });
  check('action accepted, name stored truncated to 50', r.status === 200 && r.body.id === 2 &&
    JSON.parse(readOr(path.join(dirA, 'messages.jsonl')).trim().split('\n')[1]).action.length === 50);

  for (const [name, body, err] of [
    ['unknown type', { type: 'hack' }, 'bad_type'],
    ['retired type feedback', { type: 'feedback', text: 'x' }, 'bad_type'],
    ['user-input without text', { type: 'user-input' }, 'bad_text'],
    ['user-input with empty text', { type: 'user-input', text: '' }, 'bad_text'],
    ['action without action', { type: 'action' }, 'bad_action'],
    ['action with non-string action', { type: 'action', action: 7 }, 'bad_action']
  ]) {
    r = await api(port, '/api/message', body);
    check(`${name} -> 400 ${err}`, r.status === 400 && r.body.error === err);
  }
  r = await api(port, '/api/message', '{not json');
  check('malformed JSON -> 400', r.status === 400 && r.body.error === 'bad_json');
  r = await api(port, '/api/message', { type: 'user-input', text: 'x'.repeat(70000) });
  check('oversize body -> 413', r.status === 413 && r.body.error === 'too_large');
  check('rejects never persisted', readOr(path.join(dirA, 'messages.jsonl')).trim().split('\n').length === 2);

  console.log('\n# claude status channel (sanitize, not reject)');
  r = await api(port, '/api/claude-status', { state: 'working', note: 'thinking hard' });
  check('working note accepted', r.status === 200 && r.body.seq === 3);
  r = await api(port, '/api/claude-status', { state: 'sleeping' });
  check('bad state -> 400 (the only rejection)', r.status === 400 && r.body.error === 'bad_state');
  r = await api(port, '/api/claude-status', {
    state: 'idle',
    note: 'y'.repeat(400),
    choices: [
      { label: 'L'.repeat(100), action: 'a'.repeat(100), data: { lvl: 2 } },
      { label: 'b', text: 't'.repeat(400) },
      { label: 'no action or text' },
      { label: 'c', action: 'c' }, { label: 'd', action: 'd' }, { label: 'e', action: 'e' }
    ]
  });
  check('oversize/invalid choices sanitized, not rejected', r.status === 200);
  r = await api(port, '/api/status');
  {
    const c = r.body.claude;
    check('note truncated to 300; 4 valid choices kept; fields clamped',
      c.note.length === 300 && c.choices.length === 4 &&
      c.choices[0].label.length === 60 && c.choices[0].action.length === 50 && c.choices[0].data.lvl === 2 &&
      c.choices[1].text.length === 300 && c.choices[2].action === 'c');
  }
  r = await api(port, '/api/message', { type: 'action', action: 'pick-me' });
  check('choice click clears choices and flips working', r.body.id === 3 &&
    (await api(port, '/api/status')).body.claude.choices.length === 0);

  r = await api(port, '/../server.json', undefined, true);
  check('traversal -> 404', r.status === 404 && !r.body.includes('"port"'));
  r = await api(port, '/messages.jsonl', undefined, true);
  check('no static serving -> 404', r.status === 404 && !r.body.includes('make it blue'));

  /* ================= watcher (via playground.js) ================= */
  console.log('\n# playground.js watch: reply-and-wait, delivery, cycles');

  let w = await runCliAsync(['watch', '--dir', dirA, '--timeout', '30']);
  check('backlog delivered, exit 0', w.code === 0 && w.stdout.includes('make it blue') && w.stdout.includes('pick-me'));
  check('cursor advanced to 3', readOr(path.join(dirA, 'cursor')).trim() === '3');
  check('cycles counted', readOr(path.join(dirA, 'cycles')).trim() === '1');

  const bigChoices = JSON.stringify([
    { label: 'Q'.repeat(100), action: 'a1' }, { label: 'b', text: 'as typed' },
    { label: 'c', action: 'c' }, { label: 'd', action: 'd' }, { label: 'e', action: 'e' }
  ]);
  const watching = runCliAsync(['watch', '--dir', dirA, '--timeout', '30', '--note', 'tweaked the header', '--choices', bigChoices]);
  await sleep(700);
  r = await api(port, '/api/status');
  check('watch --note posts the idle status (server-sanitized choices)',
    r.body.claude.state === 'idle' && r.body.claude.note === 'tweaked the header' &&
    r.body.claude.choices.length === 4 && r.body.claude.choices[0].label.length === 60);
  const tPost = Date.now();
  await api(port, '/api/message', { type: 'user-input', text: 'roundtrip' });
  w = await watching;
  check('reply-and-wait delivers the live message', w.code === 0 && w.stdout.includes('roundtrip'));
  console.log(`  info: live delivery in ${Date.now() - tPost} ms`);

  w = await runCliAsync(['watch', '--dir', dirA, '--timeout', '5', '--choices', '{not json']);
  check('invalid --choices -> exit 1 WATCH ERROR', w.code === 1 && w.stderr.includes('WATCH ERROR'));

  fs.writeFileSync(path.join(dirA, 'cycles'), '29\n');
  fs.appendFileSync(path.join(dirA, 'messages.jsonl'),
    JSON.stringify({ id: 5, type: 'user-input', text: 'cycle-30' }) + '\n');
  w = await runCliAsync(['watch', '--dir', dirA, '--timeout', '30']);
  check('30th cycle appends WATCH CHECKIN after the messages', w.code === 0 &&
    w.stdout.includes('cycle-30') && w.stdout.indexOf('WATCH CHECKIN') > w.stdout.indexOf('cycle-30'));
  check('cycles reset after check-in', readOr(path.join(dirA, 'cycles')).trim() === '0');

  w = await runCliAsync(['watch', '--dir', dirA, '--timeout', '2']);
  check('idle timeout -> exit 2, self-describing', w.code === 2 && w.stdout.includes('WATCH IDLE_TIMEOUT'));

  console.log('\n# playground.js end');
  let e = runCli(['end', '--dir', dirA]);
  check('end prints PLAYGROUND ENDED', e.code === 0 && e.stdout.includes('PLAYGROUND ENDED'), e.stderr);
  check('server is dead and server.json gone', (await waitForDead(port, 3000)) && !fs.existsSync(path.join(dirA, 'server.json')));
  check('server process exited', s.proc.exitCode !== null || await waitForExit(s.proc, 2000));
  w = await runCliAsync(['watch', '--dir', dirA, '--timeout', '30']);
  check('watcher on a dead session -> exit 3', w.code === 3 && w.stdout.includes('WATCH SERVER_DEAD'));
  e = runCli(['end', '--dir', dirA]);
  check('end with nothing to end -> exit 1', e.code === 1 && e.stderr.includes('END FAILED'));

  /* ================= assembly (server-side) ================= */
  console.log('\n# assembly: content.md/html, vendor block, PG_DIFF');
  const proj = tmpdir('proj');
  fs.mkdirSync(path.join(proj, '.git'));
  const dirB = path.join(proj, '.playground');
  fs.mkdirSync(dirB);
  fs.writeFileSync(path.join(dirB, 'content.md'),
    '# Lesson\n\nSome **bold** prose mentioning BEGIN PG RUNTIME freely.\n\n```js\nconst x = 1;\n```\n\n```mermaid\ngraph LR\nA-->B\n```\n\n<div class="pg-quiz" id="q1"><button class="pg-quiz-opt" data-q="q1" data-choice="A" data-correct="true">A</button></div>\n');

  const st1 = runCli(['start', '--dir', dirB, '--title', 'Demo & Co']);
  check('start -> PLAYGROUND READY', st1.code === 0 && st1.stdout.includes('PLAYGROUND READY'), st1.stderr);
  check('.gitignore gained .playground/', readOr(path.join(proj, '.gitignore')).includes('.playground/'));
  const infoB = JSON.parse(readOr(path.join(dirB, 'server.json'), '{}'));
  const pageB = path.join(dirB, 'playground.html');

  check('boot assembly rendered the markdown', await waitFor(() => readOr(pageB).includes('<strong>bold</strong>'), 4000));
  const page = readOr(pageB);
  check('title filled and escaped', page.includes('<title>Demo &amp; Co</title>'));
  check('content may mention the runtime banner - assembly still publishes (mention + the real banner both present)',
    page.includes('mentioning BEGIN PG RUNTIME freely') && page.split('BEGIN PG RUNTIME').length === 3);
  check('fenced code became language-js', page.includes('language-js'));
  check('mermaid fence preserved for the glue', page.includes('language-mermaid'));
  for (const lib of ['Alpine', 'Idiomorph', 'Diff2Html', 'hljs', 'mermaid', 'Chart']) {
    check(`vendor inlined: ${lib}`, page.includes(lib));
  }
  check('vendor block sits OUTSIDE the morph boundary',
    page.indexOf('idiomorph') < page.indexOf('<main id="pg-content-root">'));
  check('quiz markup passed through markdown', page.includes('pg-quiz-opt'));

  r = await api(infoB.port, '/api/status');
  const v1 = r.body.htmlVersion;
  fs.appendFileSync(path.join(dirB, 'content.md'), '\nMore prose, **edited**.\n');
  check('content edit republished within poll+debounce bounds',
    await waitFor(() => readOr(pageB).includes('<strong>edited</strong>'), 3000));
  r = await api(infoB.port, '/api/status');
  check('htmlVersion bumped', r.body.htmlVersion !== v1);

  fs.writeFileSync(path.join(dirB, 'content.html'), '<p id="htmlwins">raw html twin</p>');
  await sleep(800);
  check('content.md wins when both exist', !readOr(pageB).includes('htmlwins'));
  fs.unlinkSync(path.join(dirB, 'content.md'));
  check('falling back to content.html after the twin is deleted',
    await waitFor(() => readOr(pageB).includes('htmlwins'), 3000));

  fs.writeFileSync(path.join(dirB, 'diff.patch'),
    'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1,2 @@\n cont\n+<script>alert(1)</script>\n');
  check('diff.patch injected as PG_DIFF', await waitFor(() => readOr(pageB).includes('window.PG_DIFF='), 3000));
  {
    const p = readOr(pageB);
    const seg = p.slice(p.indexOf('window.PG_DIFF='), p.indexOf('window.PG_DIFF=') + 400);
    check('PG_DIFF escapes < so </script> cannot break out',
      !seg.includes('</script>alert') && seg.includes('\\u003c'));
  }

  fs.writeFileSync(path.join(dirB, 'content.html'), '');
  await sleep(800);
  check('empty content keeps the previous page (torn-write guard)', readOr(pageB).includes('htmlwins'));

  console.log('\n# playground.js start: reuse + stale recovery');
  fs.writeFileSync(path.join(dirB, 'cycles'), '7\n');
  const st2 = runCli(['start', '--dir', dirB]);
  check('second start reuses (same port)', st2.code === 0 &&
    st2.stdout.includes('PLAYGROUND REUSED') && st2.stdout.includes(`:${infoB.port}/`), st2.stderr);
  check('bootstrap resets cycles', !fs.existsSync(path.join(dirB, 'cycles')));
  check('.gitignore not duplicated', (readOr(path.join(proj, '.gitignore')).match(/\.playground\//g) || []).length === 1);

  runCli(['end', '--dir', dirB]);
  await waitForDead(infoB.port, 3000);
  fs.writeFileSync(path.join(dirB, 'content.html'), '<p id="fresh">fresh boot content</p>');
  fs.writeFileSync(path.join(dirB, 'server.json'), JSON.stringify({ port: infoB.port, pid: infoB.pid, dir: infoB.dir }));
  const st3 = runCli(['start', '--dir', dirB]);
  const infoB2 = JSON.parse(readOr(path.join(dirB, 'server.json'), '{}'));
  check('stale server.json -> fresh boot', st3.code === 0 && st3.stdout.includes('PLAYGROUND READY') && infoB2.pid !== infoB.pid, st3.stderr);
  check('reuse keeps the default title on the fresh boot', await waitFor(() => readOr(pageB).includes('<title>Playground</title>'), 4000));
  runCli(['end', '--dir', dirB]);
  await waitForDead(infoB2.port, 3000);

  /* ================= static contract checks ================= */
  console.log('\n# static contract checks');
  const shell = readOr(path.join(RUNTIME, 'shell.html'));
  check('shell has exactly one PG:CONTENT / PG:SNIPPET / PG:TITLE / content-root',
    shell.split('<!-- PG:CONTENT -->').length === 2 && shell.split('<!-- PG:SNIPPET -->').length === 2 &&
    shell.includes('<!-- PG:TITLE -->') && shell.split('<main id="pg-content-root">').length === 2);
  check('shell has #pg-actions with the generic buttons',
    shell.includes('id="pg-actions"') && shell.includes('data-pg-action="regenerate"') && shell.includes('data-pg-action="done"'));
  const snippet = readOr(path.join(RUNTIME, 'snippet.html'));
  check('snippet carries the runtime banner once', snippet.split('BEGIN PG RUNTIME').length === 2);
  check('snippet hides data-pg-action/claude in file mode',
    snippet.includes('body.pg-file [data-pg-action]') && snippet.includes('body.pg-file [data-pg-claude]'));
  check('LOOP.md teaches the playground.js commands',
    readOr(path.join(RUNTIME, 'LOOP.md')).includes('playground.js" start') &&
    readOr(path.join(RUNTIME, 'LOOP.md')).includes('playground.js" watch'));
  for (const f of ['alpine.min.js', 'idiomorph.min.js', 'pico.classless.min.css', 'marked.min.js',
    'diff2html.min.js', 'diff2html.min.css', 'mermaid.min.js', 'highlight.min.js',
    'highlight-theme.min.css', 'chart.umd.js', 'd3.v7.min.js']) {
    check(`vendor present: ${f}`, fs.existsSync(path.join(RUNTIME, 'vendor', f)));
  }

  console.log('\n' + (failures === 0 ? `ALL GREEN (${caseNo} checks)` : `${failures} FAILURE(S) of ${caseNo}`));
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('smoke test crashed: ' + (err?.stack || err));
  process.exit(1);
});
