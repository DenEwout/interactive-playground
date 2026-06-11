#!/usr/bin/env node
/*
 * Playground page assembler - implements PROTOCOL.md "Assembly (server-side)".
 * Wraps SESSION/content.html in SESSION/shell.html, splices in the browser
 * runtime (snippet.html) and auto-injects vendored d3 when the content's
 * <script> blocks use it. Required by server.js; also runnable standalone
 * (tests, manual export): node assemble.js --dir <abs session dir>
 * Zero dependencies, CommonJS, Node >= 14.
 */
'use strict';

var fs = require('fs');
var path = require('path');

var CONTENT_MARKER = '<!-- PG:CONTENT -->';
var SNIPPET_MARKER = '<!-- PG:SNIPPET -->';
var TITLE_MARKER = '<!-- PG:TITLE -->';
var DEFAULT_TITLE = 'Playground';
var SNIPPET_PATH = path.join(__dirname, 'snippet.html');
var D3_PATH = path.join(__dirname, 'vendor', 'd3.v7.min.js');

function countOccurrences(haystack, needle) {
  var n = 0;
  var at = haystack.indexOf(needle);
  while (at !== -1) {
    n++;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return n;
}

// d3 auto-detection (PROTOCOL.md Assembly rule 3): only the content's <script>
// blocks count, so prose like "d3.js is great" never triggers injection.
function contentUsesD3(contentText) {
  var re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(contentText)) !== null) {
    if (/\bd3\s*\./.test(m[1])) return true;
  }
  return false;
}

/*
 * Pure-ish assembly: throws Error on any contract violation, returns
 * { page, usedD3 } on success. snippetPath/d3Path default to the runtime's
 * own files; they are parameters only so tests can substitute fixtures.
 */
function assemble(opts) {
  var shell = opts.shellText;
  var content = opts.contentText;

  var contentCount = countOccurrences(shell, CONTENT_MARKER);
  if (contentCount !== 1) {
    throw new Error('shell has ' + contentCount + ' ' + CONTENT_MARKER + ' markers, expected exactly 1');
  }
  var snippetCount = countOccurrences(shell, SNIPPET_MARKER);
  if (snippetCount !== 1) {
    throw new Error('shell has ' + snippetCount + ' ' + SNIPPET_MARKER + ' markers, expected exactly 1');
  }

  var snippet = fs.readFileSync(opts.snippetPath || SNIPPET_PATH, 'utf8');

  var usedD3 = contentUsesD3(content);
  var filling = content;
  if (usedD3) {
    var d3 = fs.readFileSync(opts.d3Path || D3_PATH, 'utf8');
    // d3 goes immediately before the content so `d3` is defined when content
    // scripts run.
    filling = '<script>\n' + d3 + '\n</script>\n' + content;
  }

  // Function replacements: the payloads may contain `$&`-style patterns.
  var page = shell.replace(SNIPPET_MARKER, function () { return snippet; });

  // Runtime-block check BEFORE the content goes in (PROTOCOL.md rule 6):
  // content may legitimately mention the banner text (e.g. a review of this
  // repo); only the shell + snippet must carry it exactly once.
  if (countOccurrences(page, 'BEGIN PG RUNTIME') !== 1) {
    throw new Error('shell + snippet do not contain the runtime block exactly once');
  }

  page = page.replace(CONTENT_MARKER, function () { return filling; });

  // start.js fills PG:TITLE at shell-copy time; a leftover (old shell, manual
  // setup) would render as literal text inside <title>, so default it here.
  while (page.indexOf(TITLE_MARKER) !== -1) {
    page = page.replace(TITLE_MARKER, function () { return DEFAULT_TITLE; });
  }

  return { page: page, usedD3: usedD3 };
}

/*
 * Atomic publish (PROTOCOL.md Assembly rule 7): the browser's live reload must
 * never read a half-written page, and the mtime should bump exactly once. On
 * Windows, renaming over a file the server (or antivirus) has open can
 * transiently EPERM - retry briefly, then fall back to a plain write.
 */
function publish(outPath, page) {
  var tmpPath = outPath + '.tmp';
  fs.writeFileSync(tmpPath, page);
  for (var attempt = 0; attempt < 10; attempt++) {
    try {
      fs.renameSync(tmpPath, outPath);
      return;
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EACCES') break;
      var until = Date.now() + 20;
      while (Date.now() < until) { /* brief sync busy-wait: no event loop to yield to here */ }
    }
  }
  fs.writeFileSync(outPath, page);
  try { fs.unlinkSync(tmpPath); } catch (e2) { /* best effort */ }
}

/*
 * Assemble straight from a session dir: reads shell.html + content.html.
 * Throws on missing inputs or contract violations.
 */
function assembleDir(dir) {
  var shellText = fs.readFileSync(path.join(dir, 'shell.html'), 'utf8');
  var contentText = fs.readFileSync(path.join(dir, 'content.html'), 'utf8');
  return assemble({ shellText: shellText, contentText: contentText });
}

module.exports = {
  assemble: assemble,
  assembleDir: assembleDir,
  publish: publish,
  contentUsesD3: contentUsesD3,
  CONTENT_MARKER: CONTENT_MARKER,
  SNIPPET_MARKER: SNIPPET_MARKER,
  TITLE_MARKER: TITLE_MARKER
};

if (require.main === module) {
  var dir = null;
  for (var i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--dir' && process.argv[i + 1]) {
      dir = path.resolve(process.argv[i + 1]);
      i++;
    }
  }
  if (!dir) {
    process.stderr.write('Usage: node assemble.js --dir <absolute session dir>\n');
    process.exit(1);
  }
  var result;
  try {
    result = assembleDir(dir);
  } catch (e) {
    process.stderr.write('BUILD FAILED: ' + e.message + '\n');
    process.exit(1);
  }
  var outPath = path.join(dir, 'playground.html');
  try {
    publish(outPath, result.page);
  } catch (e) {
    process.stderr.write('BUILD FAILED: cannot publish ' + outPath + ' (' + e.message + ')\n');
    process.exit(1);
  }
  process.stdout.write('PAGE BUILT ' + outPath + ' (' + Buffer.byteLength(result.page, 'utf8') +
    ' bytes, d3: ' + (result.usedD3 ? 'yes' : 'no') + ')\n');
}
