#!/usr/bin/env node
'use strict';
/*
 * statusline-agents-cost.js — live cost readout for plain Agent-tool calls in
 * the CURRENT session (sibling of the workflow-scoped statusline-capy-cost.js,
 * but scoped to subagents/agent-<id>.jsonl files rather than
 * subagents/workflows/wf_<id>/ directories).
 *
 * Reuses capy-cost-lib.js for all rate/pricing/parsing math — this file only
 * discovers agent transcript files for this session, decides which are "live",
 * and renders the bar. No sentinel file, no manual bookkeeping — every render
 * re-scans disk (refreshInterval:2 in settings.json).
 *
 * Derived from canifi-plugins (MIT, (c) 2026 Andre Jones).
 */

const fs = require('fs');
const path = require('path');

process.stdout.on('error', () => {});
process.on('uncaughtException', () => { try { process.exit(0); } catch (e) {} });

let lib;
try { lib = require(path.join(__dirname, 'capy-cost-lib.js')); }
catch (e) { process.stdout.write(''); process.exit(0); }
const { parseAgentFile, costOfDims, ratesFor, formatMoney, savingsOf } = lib;
if (!parseAgentFile || !costOfDims) { process.stdout.write(''); process.exit(0); }

// ---- theme (cyan accent, distinct from capy's tan and main's violet) ----
const A = '\x1b[38;5;44m';
const DIM = '\x1b[2m';
const B = '\x1b[1m';
const OK = '\x1b[38;5;71m';
const R = '\x1b[0m';
const DOT = '●';
// 8s (the workflow-agent window) is too tight here. Plain Agent tool calls
// often run long, uninstrumented shell commands — a full test suite can block
// 20-45 min with ZERO transcript writes in between, and an 8s window would
// flicker LIVE/DONE on every render even though the agent never stopped. 10
// minutes covers realistic single-tool-call gaps while still flipping to DONE
// promptly once an agent actually finishes.
const LIVE_WINDOW_MS = 10 * 60 * 1000;

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch (e) { return ''; }
}
function sessionDirFrom(input) {
  const tp = input && input.transcript_path;
  if (tp && tp.endsWith('.jsonl')) return tp.slice(0, -'.jsonl'.length);
  return null;
}

// Discover every subagents/agent-<id>.jsonl for this session (plain Agent
// tool calls — NOT subagents/workflows/wf_*/, that's the capy statusline's
// territory).
function findAgentFiles(sessionDir) {
  const subagentsDir = path.join(sessionDir, 'subagents');
  let entries;
  try { entries = fs.readdirSync(subagentsDir, { withFileTypes: true }); }
  catch (e) { return []; }

  const out = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith('agent-') || !entry.name.endsWith('.jsonl')) continue;
    const id = entry.name.slice('agent-'.length, -'.jsonl'.length);
    const fp = path.join(subagentsDir, entry.name);
    let mtimeMs;
    try { mtimeMs = fs.statSync(fp).mtimeMs; } catch (e) { continue; }
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(subagentsDir, `agent-${id}.meta.json`), 'utf8')); }
    catch (e) { /* meta is optional */ }
    out.push({ id, fp, mtimeMs, meta });
  }
  return out;
}

function formatElapsed(ms) {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60}m`;
}

function main() {
  let input = {};
  try { input = JSON.parse(readStdin()); } catch (e) { input = {}; }

  const sessionDir = sessionDirFrom(input);
  if (!sessionDir) return process.stdout.write('');

  const files = findAgentFiles(sessionDir);
  if (!files.length) return process.stdout.write('');

  const now = Date.now();
  const perModelDims = {};
  let liveCount = 0;
  let newestMtimeMs = 0;
  const liveDescriptions = [];

  for (const f of files) {
    const dims = parseAgentFile(f.fp);
    for (const k of Object.keys(dims)) {
      const t = perModelDims[k] || (perModelDims[k] = { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 });
      for (const field of ['in', 'out', 'cr', 'cw5', 'cw1']) t[field] += dims[k][field];
    }
    newestMtimeMs = Math.max(newestMtimeMs, f.mtimeMs);
    if ((now - f.mtimeMs) < LIVE_WINDOW_MS) {
      liveCount++;
      if (f.meta && f.meta.description) liveDescriptions.push(f.meta.description);
    }
  }

  if (!Object.keys(perModelDims).length) return process.stdout.write('');

  let blendedTotal = 0;
  const grand = { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 };
  const perModelCost = {};
  for (const k of Object.keys(perModelDims)) {
    const d = perModelDims[k];
    for (const field of ['in', 'out', 'cr', 'cw5', 'cw1']) grand[field] += d[field];
    const rates = ratesFor(k, now) || [0, 0, 0, 0, 0];
    const cost = costOfDims(d, rates);
    perModelCost[k] = cost;
    blendedTotal += cost;
  }

  const sav = savingsOf(grand, blendedTotal);
  const anyLive = liveCount > 0;
  // The $ total only moves when a new assistant turn lands in some agent's
  // transcript (cost is billed per-turn, not continuously) — a long single
  // tool call can hold the number still for a while. Surface "updated Ns ago"
  // so a static number reads as current-and-waiting, not frozen.
  const updatedAgo = formatElapsed(now - newestMtimeMs);
  const badge = anyLive
    ? `${OK}${DOT}${R} ${B}agents${R}  ${OK}LIVE${R} ${liveCount} running ${DIM}(${files.length} total this session)${R}  ${DIM}· updated ${updatedAgo} ago${R}`
    : `${DIM}${DOT} agents  DONE  ${files.length} total  ·  idle ${updatedAgo}${R}`;

  const line2 =
    `${A}${B}${formatMoney(blendedTotal)}${R}` +
    `   ${DIM}vs opus${R} ${OK}${sav.savedVsOpusPct.toFixed(0)}% ↓${R}` +
    `   ${DIM}vs fable${R} ${OK}${sav.savedVsFablePct.toFixed(0)}% ↓${R}` +
    (sav.cacheHitRatePct != null ? `   ${DIM}cache${R} ${OK}${sav.cacheHitRatePct.toFixed(0)}%${R}` : '');

  const order = ['opus', 'fable', 'sonnet', 'haiku', 'other'];
  const parts = order
    .filter(k => perModelCost[k] > 0)
    .map(k => `${DIM}${k}${R} ${formatMoney(perModelCost[k])}`);
  const line3 = parts.length ? parts.join(`  ${DIM}·${R}  `) : `${DIM}—${R}`;

  const lines = [badge, line2, line3];
  if (anyLive && liveDescriptions.length) {
    const shown = liveDescriptions.slice(0, 3).map(d => d.length > 40 ? d.slice(0, 37) + '...' : d);
    lines.push(`${DIM}▸ ${shown.join('  ·  ')}${R}`);
  }

  process.stdout.write(lines.join('\n'));
}

main();
