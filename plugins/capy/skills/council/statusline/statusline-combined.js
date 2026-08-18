#!/usr/bin/env node
'use strict';
/*
 * statusline-combined.js — runs all three bundled cost statuslines and stacks
 * their output, main thread on top: statusline-main-cost.js (this session's
 * own direct turns — where the interview and the spec gate happen),
 * statusline-capy-cost.js (workflow-scoped, one capy council run, with spend
 * tracked against the approved estimate), statusline-agents-cost.js
 * (session-wide plain Agent-tool calls) below.
 *
 * Each sub-script already renders nothing when it has no relevant data, so
 * this just concatenates whatever they produce, with a blank line between
 * blocks when more than one is present.
 *
 * settings.json only supports a single statusLine.command — this file is that
 * single entry point when you want all three readouts. All three underlying
 * scripts stay independently runnable/editable at their own paths (this is a
 * thin wrapper, not a re-implementation).
 *
 * Derived from canifi-plugins (MIT, (c) 2026 Andre Jones).
 */

const { execFileSync } = require('child_process');
const path = require('path');

process.stdout.on('error', () => {});
process.on('uncaughtException', () => { try { process.exit(0); } catch (e) {} });

function readStdin() {
  const fs = require('fs');
  try { return fs.readFileSync(0, 'utf8'); } catch (e) { return ''; }
}

function run(scriptName, stdinData) {
  try {
    return execFileSync('node', [path.join(__dirname, scriptName)], {
      input: stdinData,
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
  } catch (e) {
    return '';
  }
}

function main() {
  const stdinData = readStdin();
  const mainLine = run('statusline-main-cost.js', stdinData);
  const capy = run('statusline-capy-cost.js', stdinData);
  const agents = run('statusline-agents-cost.js', stdinData);

  const blocks = [mainLine, capy, agents].filter(Boolean);
  process.stdout.write(blocks.join('\n\n'));
}

main();
