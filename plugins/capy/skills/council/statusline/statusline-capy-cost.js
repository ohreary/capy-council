#!/usr/bin/env node
'use strict';
/*
 * statusline-capy-cost.js — live, workflow-scoped per-model cost readout for
 * a running Capy Council workflow.
 *
 * Cost math lives in the shared capy-cost-lib.js (single source of truth; the
 * finalizer and the pre-run estimator use the same lib). This file only
 * handles: reading stdin, auto-discovering the active/most-recent run dir
 * under this session's subagents/workflows/, comparing spend against the
 * estimate that was approved at the sign-off gate, and rendering the bar.
 * Renders nothing when no capy run has ever run in this session.
 *
 * No sentinel file, no manual "mark done" step anywhere — this always
 * reflects reality by scanning disk on every render (refreshInterval:2 in
 * settings.json). The run with the freshest journal.jsonl mtime is "the" run;
 * LIVE vs DONE is purely a function of how recently that file was touched.
 *
 * Derived from canifi-plugins' statusline-council-cost.js
 * (MIT, (c) 2026 Andre Jones). The estimate-tracking line is new.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// Never crash the status bar on a broken/closed stdout or any error.
process.stdout.on('error', () => {});
process.on('uncaughtException', () => { try { process.exit(0); } catch (e) {} });

let lib;
try { lib = require(path.join(__dirname, 'capy-cost-lib.js')); }
catch (e) { process.stdout.write(''); process.exit(0); }
const { computeCost, formatMoney } = lib;

// ---- theme (tan/capybara accent — distinct from main's violet, agents' cyan) ----
const A = '\x1b[38;5;179m';
const DIM = '\x1b[2m';
const B = '\x1b[1m';
const OK = '\x1b[38;5;71m';    // green
const WARN = '\x1b[38;5;209m'; // amber — over the estimated range
const R = '\x1b[0m';
const DOT = '●';

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch (e) { return ''; }
}
function sessionDirFrom(input) {
  const tp = input && input.transcript_path;
  if (tp && tp.endsWith('.jsonl')) return tp.slice(0, -'.jsonl'.length);
  return null;
}

// Find the run dir (under {sessionDir}/subagents/workflows/wf_*) whose
// journal.jsonl was touched most recently. That is "the" active/last run —
// no sentinel file, no manual bookkeeping. Returns null if none exist.
function findLatestRunDir(sessionDir) {
  const workflowsDir = path.join(sessionDir, 'subagents', 'workflows');
  let entries;
  try { entries = fs.readdirSync(workflowsDir, { withFileTypes: true }); }
  catch (e) { return null; }

  let best = null;
  let bestMtime = -Infinity;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('wf_')) continue;
    const journalPath = path.join(workflowsDir, entry.name, 'journal.jsonl');
    let mtimeMs;
    try { mtimeMs = fs.statSync(journalPath).mtimeMs; }
    catch (e) { continue; }
    if (mtimeMs > bestMtime) {
      bestMtime = mtimeMs;
      best = { runId: entry.name, dir: path.join(workflowsDir, entry.name), journalMtimeMs: mtimeMs };
    }
  }
  return best;
}

/*
 * The estimate approved at the sign-off gate, if it applies to THIS run.
 *
 * The skill writes {CONFIG_DIR}/capy/active-estimate.json immediately before
 * launching a workflow. Two guards keep a stale file from mislabelling an
 * unrelated run:
 *   1. the estimate must have been written BEFORE the run started producing
 *      output (estimate mtime < journal mtime), and
 *   2. it must be recent (24h), so yesterday's approval never annotates
 *      today's run.
 * Either guard failing means we simply omit the comparison line — an absent
 * number is correct, a wrong one is not.
 */
function loadActiveEstimate(journalMtimeMs) {
  const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const fp = path.join(cfg, 'capy', 'active-estimate.json');
  let stat, parsed;
  try { stat = fs.statSync(fp); } catch (e) { return null; }
  try { parsed = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return null; }
  if (!parsed || typeof parsed.blended !== 'number' || parsed.blended <= 0) return null;
  if (stat.mtimeMs > journalMtimeMs) return null;                    // written after the run began
  if (Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) return null;  // stale
  return parsed;
}

function bar(fraction, width) {
  const filled = Math.max(0, Math.min(width, Math.round(fraction * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function main() {
  let input = {};
  try { input = JSON.parse(readStdin()); } catch (e) { input = {}; }

  const sessionDir = sessionDirFrom(input);
  if (!sessionDir) return process.stdout.write('');

  const latest = findLatestRunDir(sessionDir);
  if (!latest) return process.stdout.write('');

  const r = computeCost(latest.dir);
  if (!r.ok) return process.stdout.write('');

  const runShort = latest.runId.slice(0, 11);
  const isLive = (Date.now() - r.newestMtimeMs) < 8000;

  const badge = isLive
    ? `${OK}${DOT}${R} ${B}capy${R}  ${DIM}${runShort}${R}  ${OK}LIVE${R}  ${DIM}·${R}  ${r.agentsDone}/${r.agentFiles}`
    : `${DIM}${DOT} capy  ${runShort}  DONE  ${r.agentsDone}/${r.agentFiles}${R}`;

  // Cache hit-rate: fraction of all input-like tokens (fresh + cache-read +
  // cache-write) actually served from cache. High is good — repeated context
  // (task contracts, research files, prior turns) is being reused instead of
  // re-billed at full input price every turn.
  const cacheHitRatePct = r.cacheHitRatePct;

  const line2 =
    `${A}${B}${formatMoney(r.blendedTotal)}${R}` +
    `   ${DIM}vs opus${R} ${OK}${r.savedVsOpusPct.toFixed(0)}% ↓${R}` +
    `   ${DIM}vs fable${R} ${OK}${r.savedVsFablePct.toFixed(0)}% ↓${R}` +
    (cacheHitRatePct != null ? `   ${DIM}cache${R} ${OK}${cacheHitRatePct.toFixed(0)}%${R}` : '');

  const order = ['opus', 'fable', 'sonnet', 'haiku', 'other'];
  const parts = order
    .filter(k => r.perModel[k] && r.perModel[k].cost > 0)
    .map(k => `${DIM}${k}${R} ${formatMoney(r.perModel[k].cost)}`);
  const line3 = parts.length ? parts.join(`  ${DIM}·${R}  `) : `${DIM}—${R}`;

  const lines = [badge, line2, line3];

  // Spend against the estimate you approved at the sign-off gate.
  const est = loadActiveEstimate(latest.journalMtimeMs);
  if (est) {
    const frac = r.blendedTotal / est.blended;
    const over = est.high != null && r.blendedTotal > est.high;
    const color = over ? WARN : OK;
    const label = over ? 'OVER est range' : `${(frac * 100).toFixed(0)}% of est`;
    const range = (est.low != null && est.high != null)
      ? ` ${DIM}(${formatMoney(est.low)}–${formatMoney(est.high)})${R}`
      : '';
    lines.push(
      `${DIM}est${R} ${formatMoney(est.blended)}${range}  ${color}${bar(Math.min(1, frac), 12)}${R}  ${color}${label}${R}`
    );
  }

  process.stdout.write(lines.join('\n'));
}

main();
