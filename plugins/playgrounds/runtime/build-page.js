#!/usr/bin/env node
/*
 * Playground page assembler - implements PROTOCOL.md "Page assembly".
 * Splices runtime/snippet.html (and optionally vendor/d3) into a draft so
 * Claude never reads or emits those bytes itself.
 * Zero dependencies, CommonJS, Node >= 14.
 */
'use strict';

var fs = require('fs');
var path = require('path');

var SNIPPET_MARKER = '<!-- PG:SNIPPET -->';
var D3_MARKER = '<!-- PG:VENDOR:D3 -->';
var SNIPPET_PATH = path.join(__dirname, 'snippet.html');
var D3_PATH = path.join(__dirname, 'vendor', 'd3.v7.min.js');

function fail(msg) {
  process.stderr.write('BUILD FAILED: ' + msg + '\n');
  process.exit(1);
}

function parseArgs(argv) {
  var args = { dir: null, draft: null };
  for (var i = 2; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) {
      args.dir = path.resolve(argv[i + 1]);
      i++;
    } else if (argv[i] === '--draft' && argv[i + 1]) {
      args.draft = path.resolve(argv[i + 1]);
      i++;
    }
  }
  return args;
}

var args = parseArgs(process.argv);
if (!args.dir) {
  process.stderr.write('Usage: node build-page.js --dir <absolute session dir> [--draft <path>]\n');
  process.exit(1);
}

var DRAFT_PATH = args.draft || path.join(args.dir, 'draft.html');
var OUT_PATH = path.join(args.dir, 'playground.html');
var TMP_PATH = OUT_PATH + '.tmp';

function countOccurrences(haystack, needle) {
  var n = 0;
  var at = haystack.indexOf(needle);
  while (at !== -1) {
    n++;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

var draft;
try {
  draft = fs.readFileSync(DRAFT_PATH, 'utf8');
} catch (e) {
  fail('cannot read draft ' + DRAFT_PATH + ' (' + e.message + ')');
}

var snippetCount = countOccurrences(draft, SNIPPET_MARKER);
if (snippetCount === 0) fail('draft has no ' + SNIPPET_MARKER + ' marker');
if (snippetCount > 1) fail('draft has ' + snippetCount + ' ' + SNIPPET_MARKER + ' markers, expected exactly 1');

var snippet;
try {
  snippet = fs.readFileSync(SNIPPET_PATH, 'utf8');
} catch (e) {
  fail('cannot read ' + SNIPPET_PATH + ' (' + e.message + ')');
}

var page = draft.replace(SNIPPET_MARKER, function () { return snippet; });

var usesD3 = draft.indexOf(D3_MARKER) !== -1;
if (usesD3) {
  var d3;
  try {
    d3 = fs.readFileSync(D3_PATH, 'utf8');
  } catch (e) {
    fail('draft requests d3 but ' + D3_PATH + ' is unreadable (' + e.message + ')');
  }
  // replace every occurrence defensively, though one is the documented use
  while (page.indexOf(D3_MARKER) !== -1) {
    page = page.replace(D3_MARKER, function () { return '<script>\n' + d3 + '\n</script>'; });
  }
}

if (countOccurrences(page, 'BEGIN PG RUNTIME') !== 1) {
  fail('assembled page does not contain the runtime block exactly once');
}

// Atomic publish: the browser's live reload must never read a half-written
// page, and the mtime should bump exactly once. On Windows, renaming over a
// file the server (or antivirus) has open can transiently EPERM - retry
// briefly, then fall back to a plain write.
fs.writeFileSync(TMP_PATH, page);
var published = false;
for (var attempt = 0; attempt < 10 && !published; attempt++) {
  try {
    fs.renameSync(TMP_PATH, OUT_PATH);
    published = true;
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') break;
    var until = Date.now() + 20;
    while (Date.now() < until) { /* brief sync busy-wait: this CLI has no event loop to yield to */ }
  }
}
if (!published) {
  try {
    fs.writeFileSync(OUT_PATH, page);
    try { fs.unlinkSync(TMP_PATH); } catch (e2) { /* best effort */ }
    published = true;
  } catch (e) {
    fail('cannot publish ' + OUT_PATH + ' (' + e.message + ')');
  }
}

try { fs.unlinkSync(DRAFT_PATH); } catch (e) { /* consumed-draft delete is best effort */ }

process.stdout.write('PAGE BUILT ' + OUT_PATH + ' (' + Buffer.byteLength(page, 'utf8') +
  ' bytes, d3: ' + (usesD3 ? 'yes' : 'no') + ')\n');
