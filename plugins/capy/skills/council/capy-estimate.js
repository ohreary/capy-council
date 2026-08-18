#!/usr/bin/env node
'use strict';
/*
 * capy-estimate.js — pre-run cost estimate for a Capy Council run, and the
 * calibration loop that makes that estimate get better over time.
 *
 * WHY THIS EXISTS
 * The sign-off gate asks you to approve a spec before an autonomous run
 * starts. Approving without a price is approving blind. This prices the run
 * from its SHAPE — how many research slices and how many implementation
 * tasks the plan will have — before a single agent is spawned.
 *
 * HOW IT WORKS
 * The workflow's stage graph is fixed and known (see STAGES below): one
 * scout, one librarian, N research agents, one reconciler, one planner, T
 * implementation agents, T contract verifiers, one integrator, six cleaners,
 * one finalizer. Each stage has a per-invocation token prior. Multiply the
 * priors by the counts, price them through capy-cost-lib.js, done.
 *
 * HONESTY
 * The shipped priors are ESTIMATES, not measurements — order-of-magnitude
 * figures for a Claude Code agent doing that kind of work. They are wrong for
 * your repo on day one, and every output says so. That is what `record` is
 * for: after each real run the finalizer appends the ACTUAL measured cost and
 * the run's shape to a history file, and subsequent estimates are rescaled by
 * the median actual/predicted ratio of your own past runs. After ~3 runs the
 * estimate is calibrated to your codebase rather than to a guess.
 *
 * Never present the output as a quote. It is a range with a stated basis.
 *
 * CLI
 *   node capy-estimate.js estimate --slices 6 --tasks 8 [--haiku-tasks 2]
 *                                  [--history PATH] [--json]
 *   node capy-estimate.js record --run-dir DIR --slices 6 --tasks 8
 *                                [--haiku-tasks 2] [--workflow-id ID]
 *                                [--estimated 12.40] [--history PATH]
 *   node capy-estimate.js history [--history PATH] [--json]
 *
 * Default history path: $CLAUDE_CONFIG_DIR/capy/cost-history.json
 *                       (falls back to ~/.claude/capy/cost-history.json)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

let lib;
try { lib = require(path.join(__dirname, 'capy-cost-lib.js')); }
catch (e) {
  process.stderr.write('capy-estimate: cannot load capy-cost-lib.js (must sit next to this file)\n');
  process.exit(2);
}
const { computeCost, savingsOf, costOfDims, formatMoney, HAIKU_RATES, OPUS_RATES, FABLE_RATES } = lib;

// ---------------------------------------------------------------------------
// PRIORS
// Per-INVOCATION token dims for each stage of the workflow, by tier.
//   in  = fresh input tokens      cr  = cache-read tokens
//   out = output tokens           cw5 = 5-minute cache-write tokens
//
// Cache-read dominates because Claude Code agents re-send accumulated context
// every turn; that is also why the blended cost is far below a naive
// input-tokens-times-rate calculation.
//
// These are priors, not measurements. `record` calibrates them per-user.
// ---------------------------------------------------------------------------
const P = (inTok, out, cr, cw5) => ({ in: inTok, out, cr, cw5, cw1: 0 });

const STAGES = [
  // key            tier      count fn                        prior
  { key: 'scout',     tier: 'opus',  count: () => 1,                            prior: P(20e3, 6e3, 180e3, 25e3) },
  { key: 'librarian', tier: 'opus',  count: () => 1,                            prior: P(25e3, 10e3, 260e3, 30e3) },
  { key: 'research',  tier: 'haiku', count: s => s.slices,                      prior: P(30e3, 12e3, 320e3, 35e3) },
  { key: 'reconcile', tier: 'opus',  count: () => 1,                            prior: P(20e3, 8e3, 200e3, 25e3) },
  { key: 'planner',   tier: 'opus',  count: () => 1,                            prior: P(40e3, 25e3, 400e3, 45e3) },
  { key: 'impl-opus', tier: 'opus',  count: s => s.tasks - s.haikuTasks,        prior: P(35e3, 18e3, 400e3, 45e3) },
  { key: 'impl-haiku',tier: 'haiku', count: s => s.haikuTasks,                  prior: P(25e3, 12e3, 250e3, 30e3) },
  { key: 'verify',    tier: 'haiku', count: s => s.tasks,                       prior: P(15e3, 4e3, 150e3, 18e3) },
  { key: 'integrate', tier: 'opus',  count: () => 1,                            prior: P(30e3, 12e3, 350e3, 40e3) },
  { key: 'cleanup',   tier: 'haiku', count: () => 6,                            prior: P(20e3, 6e3, 200e3, 25e3) },
  { key: 'spec-audit',tier: 'haiku', count: () => 1,                            prior: P(25e3, 8e3, 260e3, 30e3) },
  { key: 'finalize',  tier: 'opus',  count: () => 1,                            prior: P(35e3, 15e3, 400e3, 45e3) },
];

const RATES = { haiku: HAIKU_RATES, opus: OPUS_RATES };

// Stages skipped when a run reuses research a previous run left on disk.
// Everything from the planner onward still runs.
const RESEARCH_STAGES = new Set(['scout', 'librarian', 'research', 'reconcile']);

// Spread of the range around the point estimate. Agent token use is genuinely
// high-variance — a task that needs three files read costs a fraction of one
// that needs thirty — so a single number would be false precision.
const RANGE_LO = 0.55;
const RANGE_HI = 1.9;

// ---------------------------------------------------------------------------
// History / calibration
// ---------------------------------------------------------------------------
function defaultHistoryPath() {
  const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(cfg, 'capy', 'cost-history.json');
}

function loadHistory(fp) {
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch (e) { return []; }
}

function saveHistory(fp, runs) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify({ version: 1, runs }, null, 2) + '\n');
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/*
 * Calibration factor = median over past runs of (actual blended cost) /
 * (what the uncalibrated priors would have predicted for that run's shape).
 *
 * Only runs that recorded their shape can calibrate. Fewer than 2 usable runs
 * -> no calibration, and the output says "uncalibrated".
 */
function calibrationFrom(runs) {
  const ratios = [];
  for (const r of runs) {
    if (!r || !r.actualBlended || !r.shape) continue;
    const base = pointEstimate(normalizeShape(r.shape));
    if (base.blended > 0) ratios.push(r.actualBlended / base.blended);
  }
  const m = median(ratios);
  if (ratios.length < 2 || m == null || !isFinite(m) || m <= 0) {
    return { factor: 1, basis: 'uncalibrated', samples: ratios.length };
  }
  // Clamp: a couple of freak runs should nudge the estimate, not invert it.
  const factor = Math.min(4, Math.max(0.25, m));
  return { factor, basis: 'calibrated', samples: ratios.length };
}

// ---------------------------------------------------------------------------
// The estimate itself
// ---------------------------------------------------------------------------
function normalizeShape(shape) {
  const slices = Math.max(0, Math.round(Number(shape.slices) || 0));
  const tasks = Math.max(0, Math.round(Number(shape.tasks) || 0));
  const haikuTasks = Math.min(tasks, Math.max(0, Math.round(Number(shape.haikuTasks) || 0)));
  const reuseResearch = shape.reuseResearch === true || shape.reuseResearch === 'true';
  return { slices, tasks, haikuTasks, reuseResearch };
}

function pointEstimate(shape) {
  const grand = { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 };
  const perModelDims = { haiku: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }, opus: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 } };
  const perStage = [];
  let agents = 0;

  for (const stage of STAGES) {
    if (shape.reuseResearch && RESEARCH_STAGES.has(stage.key)) continue;
    const n = Math.max(0, stage.count(shape));
    if (!n) continue;
    agents += n;
    const dims = {};
    for (const f of ['in', 'out', 'cr', 'cw5', 'cw1']) {
      dims[f] = stage.prior[f] * n;
      grand[f] += dims[f];
      perModelDims[stage.tier][f] += dims[f];
    }
    perStage.push({
      stage: stage.key,
      tier: stage.tier,
      agents: n,
      cost: costOfDims(dims, RATES[stage.tier]),
    });
  }

  const perModel = {};
  let blended = 0;
  for (const tier of ['opus', 'haiku']) {
    const cost = costOfDims(perModelDims[tier], RATES[tier]);
    if (cost > 0) perModel[tier] = { tokens: perModelDims[tier], cost };
    blended += cost;
  }

  return { grand, perModel, perStage, blended, agents };
}

function estimate(shape, opts = {}) {
  const norm = normalizeShape(shape);
  const base = pointEstimate(norm);
  const cal = opts.calibration || { factor: 1, basis: 'uncalibrated', samples: 0 };

  const scale = cal.factor;
  const grand = {};
  for (const f of ['in', 'out', 'cr', 'cw5', 'cw1']) grand[f] = base.grand[f] * scale;

  const perModel = {};
  for (const k of Object.keys(base.perModel)) {
    const t = {};
    for (const f of ['in', 'out', 'cr', 'cw5', 'cw1']) t[f] = base.perModel[k].tokens[f] * scale;
    perModel[k] = { tokens: t, cost: base.perModel[k].cost * scale };
  }

  const blended = base.blended * scale;
  const sav = savingsOf(grand, blended);

  return {
    ok: true,
    shape: norm,
    agents: base.agents,
    calibration: cal,
    blended,
    low: blended * RANGE_LO,
    high: blended * RANGE_HI,
    perModel,
    perStage: base.perStage.map(s => ({ ...s, cost: s.cost * scale })),
    grandTokens: grand,
    ...sav,
    caveat:
      'Estimate, not a quote. Priors are per-agent token averages scaled by the ' +
      'planned run shape; real agent token use varies widely with how much of ' +
      'the repo each task has to read. The single-model comparisons re-price ' +
      'these same projected tokens as if one model did everything — a real ' +
      'single-model run would emit different token counts.',
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderEstimate(e) {
  const L = [];
  const { slices, tasks, haikuTasks, reuseResearch } = e.shape;
  L.push(reuseResearch
    ? `Projected run shape: research REUSED from disk (scout, librarian, ${slices} slice(s) and reconciler all skipped), ${tasks} task(s) (${haikuTasks} haiku-tier), ${e.agents} agents total`
    : `Projected run shape: ${slices} research slice(s), ${tasks} task(s) (${haikuTasks} haiku-tier), ${e.agents} agents total`);
  L.push('');
  L.push(`  Estimated cost   ${formatMoney(e.blended)}   (range ${formatMoney(e.low)} – ${formatMoney(e.high)})`);

  const parts = [];
  for (const k of ['opus', 'haiku']) {
    if (e.perModel[k]) parts.push(`${k} ${formatMoney(e.perModel[k].cost)}`);
  }
  if (parts.length) L.push(`  Per model        ${parts.join('   ·   ')}`);

  L.push(`  Same run, Opus-only    ${formatMoney(e.opusOnly)}   → the split saves ~${e.savedVsOpusPct.toFixed(0)}%`);
  L.push(`  Same run, Fable-only   ${formatMoney(e.fableOnly)}   → the split saves ~${e.savedVsFablePct.toFixed(0)}%`);
  L.push('');
  L.push(e.calibration.basis === 'calibrated'
    ? `  Basis: calibrated on ${e.calibration.samples} of your past run(s) (×${e.calibration.factor.toFixed(2)} vs shipped priors).`
    : `  Basis: shipped priors, NOT yet calibrated to this codebase (${e.calibration.samples} usable past run(s); needs 2). Treat as order-of-magnitude.`);
  L.push('');
  L.push('  ' + e.caveat.replace(/\s+/g, ' '));
  return L.join('\n');
}

function renderHistory(runs) {
  if (!runs.length) return 'No recorded runs yet.';
  const L = ['| when | workflow | slices | tasks | estimated | actual | error |',
             '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const r of runs.slice(-20)) {
    const est = r.estimatedBlended != null ? formatMoney(r.estimatedBlended) : '—';
    const act = r.actualBlended != null ? formatMoney(r.actualBlended) : '—';
    let err = '—';
    if (r.estimatedBlended > 0 && r.actualBlended != null) {
      const pct = ((r.actualBlended - r.estimatedBlended) / r.estimatedBlended) * 100;
      err = `${pct >= 0 ? '+' : ''}${pct.toFixed(0)}%`;
    }
    L.push(`| ${(r.at || '').slice(0, 16)} | ${r.workflowId || '—'} | ${r.shape?.slices ?? '—'} | ${r.shape?.tasks ?? '—'} | ${est} | ${act} | ${err} |`);
  }
  return L.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'estimate';
  const a = parseArgs(argv);
  const historyPath = a.history && a.history !== true ? String(a.history) : defaultHistoryPath();

  if (cmd === 'estimate') {
    const shape = {
      slices: a.slices,
      tasks: a.tasks,
      haikuTasks: a['haiku-tasks'] ?? a.haikuTasks ?? 0,
      reuseResearch: a['reuse-research'] ?? a.reuseResearch ?? false,
    };
    if (!shape.slices || !shape.tasks) {
      process.stderr.write('usage: node capy-estimate.js estimate --slices N --tasks N [--haiku-tasks N] [--reuse-research] [--json]\n');
      process.exit(2);
    }
    const result = estimate(shape, { calibration: calibrationFrom(loadHistory(historyPath)) });
    process.stdout.write(a.json ? JSON.stringify(result, null, 2) + '\n' : renderEstimate(result) + '\n');
    return;
  }

  if (cmd === 'record') {
    const runDir = a['run-dir'] || a.runDir;
    if (!runDir || runDir === true) {
      process.stderr.write('usage: node capy-estimate.js record --run-dir DIR --slices N --tasks N [--haiku-tasks N] [--workflow-id ID] [--estimated N]\n');
      process.exit(2);
    }
    const actual = computeCost(String(runDir));
    if (!actual.ok) {
      // Recording is best-effort: a missing transcript must never fail a run.
      process.stdout.write(JSON.stringify({ ok: false, error: actual.error, recorded: false }) + '\n');
      return;
    }
    const entry = {
      at: new Date().toISOString(),
      workflowId: a['workflow-id'] && a['workflow-id'] !== true ? String(a['workflow-id']) : null,
      shape: normalizeShape({ slices: a.slices, tasks: a.tasks, haikuTasks: a['haiku-tasks'] ?? a.haikuTasks ?? 0 }),
      estimatedBlended: a.estimated && a.estimated !== true ? Number(a.estimated) : null,
      actualBlended: actual.blendedTotal,
      actualAgents: actual.agentFiles,
      perModel: Object.fromEntries(Object.entries(actual.perModel).map(([k, v]) => [k, v.cost])),
      savedVsOpusPct: actual.savedVsOpusPct,
      cacheHitRatePct: actual.cacheHitRatePct,
    };
    const runs = loadHistory(historyPath);
    runs.push(entry);
    try { saveHistory(historyPath, runs.slice(-100)); }
    catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, error: 'could not write ' + historyPath, recorded: false }) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify({ ok: true, recorded: true, historyPath, entry }, null, 2) + '\n');
    return;
  }

  if (cmd === 'history') {
    const runs = loadHistory(historyPath);
    process.stdout.write(a.json ? JSON.stringify({ historyPath, runs }, null, 2) + '\n' : renderHistory(runs) + '\n');
    return;
  }

  process.stderr.write('unknown command: ' + cmd + '\nexpected: estimate | record | history\n');
  process.exit(2);
}

module.exports = { estimate, pointEstimate, calibrationFrom, loadHistory, defaultHistoryPath, STAGES };

if (require.main === module) main();
