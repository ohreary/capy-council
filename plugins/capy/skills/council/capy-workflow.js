export const meta = {
  name: 'capy-council',
  description: 'Spec-bound Research -> Implement -> Cleanup pipeline. The build spec you signed off on is the binding contract for the whole run: every task must trace to a spec item, and a spec auditor checks the delivered result against it at the end. Haiku (high effort) for parallel fan-out, Opus (low) for workers and judgment, Opus (medium) for the single plan-synthesis call. No approval gates — approval already happened at the spec.',
  phases: [
    { title: 'Research', detail: 'scout sizes the fan-out from the spec (Opus low), parallel Haiku research, then Opus medium writes a plan where every task traces to a spec item and carries a minimal-sufficiency contract' },
    { title: 'Implement', detail: 'one agent per task — Haiku for boilerplate, Opus low for the rest, in dependency-aware waves; a Haiku contract-verifier checks each diff; then an Opus low integrator runs the real test/build/lint' },
    { title: 'Cleanup', detail: 'parallel Haiku cleaners over the touched files, a Haiku spec auditor checks delivery against the signed-off spec, then an Opus low finalizer verifies, scans, and writes the handoff + cost record' },
  ],
}

// ---------------------------------------------------------------------------
// Inputs (passed via Workflow `args` by the council skill).
//   args.workflowDir      absolute path to ~/Documents/capy-council/{id}/
//   args.workflowId       the {slug}-{timestamp} id
//   args.originalRequest  the user's verbatim request
//   args.spec             the FULL text of the approved build spec — binding
//   args.specPath         absolute path to build-spec.md
//   args.buildDir         absolute path where the code actually changes
//   args.costLib          absolute path to capy-cost-lib.js
//   args.estimator        absolute path to capy-estimate.js
//   args.estimatedBlended the dollar figure shown at the sign-off gate (number)
//   args.haikuModel       optional model id override for the Haiku tier
//   args.opusModel        optional model id override for the Opus tier
//
// The skill resolves costLib/estimator from the plugin root and passes literal
// absolute paths, because workflow scripts cannot read environment variables.
// ---------------------------------------------------------------------------

const ARGS = typeof args === 'string' ? JSON.parse(args) : (args ?? {})

const DIR = ARGS?.workflowDir
const WID = ARGS?.workflowId ?? 'unknown-workflow'
const REQUEST = ARGS?.originalRequest ?? '(no original request provided)'
const SPEC = ARGS?.spec ?? '(no spec text passed — read build-spec.md directly)'
const BUILD_DIR = ARGS?.buildDir ?? '(not provided — use the session cwd)'

const HAIKU_MODEL = ARGS?.haikuModel || 'claude-haiku-4-5-20251001'
const OPUS_MODEL = ARGS?.opusModel || 'claude-opus-5'

if (!DIR) {
  throw new Error('capy-workflow: args.workflowDir is required. Pass {workflowDir, workflowId, originalRequest, spec, specPath, buildDir, costLib, estimator}.')
}

const SPEC_PATH = ARGS?.specPath || `${DIR}/build-spec.md`
const PLAN = `${DIR}/plan.md`
const CHECKPOINT = `${DIR}/checkpoint.md`
const DECISIONS = `${DIR}/decisions.md`
const HANDOFF = `${DIR}/handoff.md`
const WALKTHROUGH = `${DIR}/walkthrough.md`
const ANALYZER_TOOLS = `${DIR}/static-analysis-tools.json`

// The knowledge base: navigable on-disk Markdown the agents write for each
// other. Indexes exist so a later agent can walk in progressively instead of
// swallowing every file at once.
const KB = `${DIR}/kb`
const KB_INDEX = `${KB}/index.md`
const KB_REPO = `${KB}/repo`
const KB_RESEARCH = `${KB}/research`
const KB_DECISIONS = `${KB}/decisions`
const KB_CONTRACTS = `${KB}/contracts`
const KB_HANDOFF = `${KB}/handoff`
const KB_COST = `${KB}/cost`

const COST_LIB = ARGS?.costLib || ''
const ESTIMATOR = ARGS?.estimator || ''
const ESTIMATED = Number(ARGS?.estimatedBlended) || 0

// ---------------------------------------------------------------------------
// RESEARCH REUSE — crash recovery that survives a dead session.
//
// The harness's own resumeFromRunId cache is same-session only, so a run whose
// session ended cannot reach it. But every research agent writes its findings
// to kb/ on disk, and disk outlives sessions. When the skill sees a previous
// run that got through reconciliation, it passes reuseResearch:true and this
// run skips scout, librarian, the research fan-out, and the reconciler
// entirely — the planner reads the knowledge base from disk instead, which it
// already does as step 1 of its own prompt.
//
// This is the difference between resumable-in-theory and resumable-when-it-
// actually-matters: the research phase is ~25% of a run's cost, and losing a
// session should not cost it twice.
// ---------------------------------------------------------------------------
const REUSE_RESEARCH = ARGS?.reuseResearch === true || ARGS?.reuseResearch === 'true'

// ---------------------------------------------------------------------------
// EFFORT LADDER (locked policy)
// Every tier runs at an explicit effort. We set effort per agent() call here,
// so a session-wide ultracode/xhigh setting never leaks in and inflates the
// bill. Worker and planner run the SAME model — effort is the only dial that
// separates them, and xhigh is never used (plan synthesis is bounded work;
// xhigh just burns thinking tokens on it).
//   haiku   (research, cleanup, contract verify, spec audit) : high
//   worker  (scout, librarian, reconciler, impl, integrator, finalizer) : low
//   planner (the single plan-synthesis call)                  : medium
// ---------------------------------------------------------------------------
const EFFORT = { haiku: 'high', worker: 'low', planner: 'medium' }

function tierOpts(model, tier, effortOverride) {
  const opts = {}
  if (model) opts.model = model
  const effort = effortOverride || EFFORT[tier]
  if (effort) opts.effort = effort
  return opts
}

function bulletList(items, emptyFallback = '') {
  return (items?.length ? items.map(i => `- ${i}`).join('\n') : emptyFallback) || ''
}

// Compact knowledge-base format. Kept deliberately short — every agent pays
// for this block in its prompt, so it states the rules and stops.
const KB_FORMAT = `## Knowledge base file format
Every knowledge-base file is Markdown with YAML frontmatter:

\`\`\`yaml
---
type: <repo-area | research | decision | contract | handoff | index>
title: <short human-readable title>
description: <one sentence>
tags: [<kebab-case>, ...]
timestamp: <ISO-8601 with timezone>
relates: [<relative paths to sibling files>]   # optional
---
\`\`\`

Body rules:
- Cite evidence as \`path/to/file.js:42\`. Only cite lines you actually opened.
- Cross-link with relative Markdown links: \`[title](../research/other.md)\`.
- Every directory has an \`index.md\` (type: index) listing its files as
  \`- [Title](./file.md) — one-line description\`, so a later agent can walk in
  progressively rather than loading the whole bundle.`

const CONTEXT = `## Run context
- Workflow ID: ${WID}
- Workflow dir (state ONLY — never write code here): ${DIR}
- Build dir (where code changes happen): ${BUILD_DIR}
- Approved spec: ${SPEC_PATH}
- Plan: ${PLAN}
- Decisions log (ADRs): ${DECISIONS}
- Checkpoint: ${CHECKPOINT}
- Knowledge base: ${KB}/ (entry point ${KB_INDEX})

## Original request (verbatim)
${REQUEST}

## THE APPROVED BUILD SPEC — this is binding
The user was interviewed, read this spec, and explicitly signed off on it
before this run started. It is the authority on what gets built. Nothing in
it is optional, and nothing outside it was approved.

- If the spec says something is IN scope, it gets built.
- If the spec says something is OUT of scope, it does not get built — not as a
  bonus, not as a convenience, not "while I was in there".
- If the spec is silent on something you need, follow the spec's stated
  Assumptions. If those do not cover it, pick the smallest choice consistent
  with the spec and record it as an open question. Do NOT expand scope.
- If you find the spec is factually wrong about the codebase, do not silently
  work around it: implement what still holds, and record the contradiction so
  it surfaces in the handoff.

${SPEC}

## Honesty rules (every agent, no exceptions)
- Cite exact file paths and line numbers for every claim.
- If you did not open a file, do not describe its contents.
- Treat empty tool output as empty — never synthesize content to fill a gap.
- Prefer an explicit "I did not find X" over a plausible guess.
- Never claim a command passed without quoting its actual exit code and output.`

// ===========================================================================
// PHASE 1 — RESEARCH
// ===========================================================================
phase('Research')

if (REUSE_RESEARCH) {
  log('Reusing the knowledge base already on disk — skipping scout, librarian, research fan-out, and reconciler. The planner reads kb/ directly.')
}

const SCOUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['slices', 'rationale'],
  properties: {
    rationale: { type: 'string', description: 'one sentence on why this many slices fit THIS spec' },
    slices: {
      type: 'array',
      minItems: 3,
      maxItems: 12,
      description: 'the research slices this spec actually needs — no padding, no fixed floor',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'focus', 'why', 'specRef'],
        properties: {
          key: { type: 'string', description: 'short kebab-case slug, e.g. data-models' },
          focus: { type: 'string', description: 'what this research agent should investigate' },
          why: { type: 'string', description: 'why this slice matters for the spec' },
          specRef: { type: 'string', description: 'which spec item(s) this slice serves — quote the heading or item number' },
        },
      },
    },
  },
}

if (!REUSE_RESEARCH) log('Scout (Opus, low): sizing research against the approved spec...')
const scout = REUSE_RESEARCH ? null : await agent(
  `${CONTEXT}

You are the RESEARCH SCOUT. Do a quick orienting pass over ${BUILD_DIR} (light Glob/Grep/Read — not the deep dive) and read the spec above. Decide the research slices actually needed to build what the spec says, and nothing else.

Every slice must name the spec item it serves in \`specRef\`. If you find yourself proposing a slice that no spec item needs, drop it — that is scope creep entering through the research door.

Calibrate honestly:
- A one-file fix may need only 3 slices (repro path, root cause, regression risk).
- A feature may need 6-9 (structure, related features, data models, APIs, tests, config, edge cases).
- A cross-module or greenfield build may need up to 12.

Do NOT pad to hit a number, and do NOT collapse below what the spec needs.`,
  { label: 'scout', phase: 'Research', agentType: 'Explore', schema: SCOUT_SCHEMA, ...tierOpts(OPUS_MODEL, 'worker') }
)

const slices = scout?.slices ?? []
if (!REUSE_RESEARCH) log(`Scout chose ${slices.length} slice(s): ${slices.map(s => s.key).join(', ')}`)

const LIBRARIAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['repoDigestPath', 'kbRepoIndexPath', 'concepts'],
  properties: {
    repoDigestPath: { type: 'string' },
    kbRepoIndexPath: { type: 'string' },
    concepts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'kbPath'],
        properties: {
          key: { type: 'string' },
          kbPath: { type: 'string' },
        },
      },
    },
  },
}

if (!REUSE_RESEARCH) log('Librarian (Opus, low): mapping the repo before anything fans out...')
const librarian = REUSE_RESEARCH ? null : await agent(
  `${CONTEXT}

${KB_FORMAT}

You are the LIBRARIAN. You run once, before the research fan-out, so that ${slices.length} parallel agents do not each independently rediscover the shape of this repo.

The scout picked these slices:
${JSON.stringify(slices, null, 2)}

1. Create the knowledge-base directories in one bash call:
   \`mkdir -p ${KB} ${KB_REPO} ${KB_RESEARCH} ${KB_DECISIONS} ${KB_HANDOFF}\`

2. Do a LIGHT orientation pass over ${BUILD_DIR} — do not duplicate the deep slice research. Read the README, the manifest (package.json / go.mod / Cargo.toml / pyproject.toml), list top-level directories, and spot-read up to 3 entry-point files. Note the project's REAL test/build/lint commands if you can see them; downstream agents need them and guessing npm is a common failure.

3. Write \`${KB_REPO}/{key}.md\` for each slice (type: repo-area) describing what lives in that area, with file:line citations from your pass. If you have no evidence for a slice, write that explicitly — never fabricate structure.

4. Write \`${KB_REPO}/index.md\` (type: index) linking each file above.

5. Write \`${KB_INDEX}\` (type: index) as the root, linking the sub-bundles. Mark research / decisions / contracts / handoff / cost as "not yet written".

6. Write a flat \`${DIR}/repo-digest.md\` for agents that will not walk the KB: project overview, structure, key files, observed patterns, real tooling commands. Cite every claim.

Everything you write is ADVISORY. Downstream agents must verify any load-bearing claim against raw source. Say so at the top of the digest.`,
  { label: 'librarian', phase: 'Research', agentType: 'Explore', schema: LIBRARIAN_SCHEMA, ...tierOpts(OPUS_MODEL, 'worker') }
)
if (!REUSE_RESEARCH) log(`Librarian wrote ${librarian?.concepts?.length ?? 0} repo concept(s); digest at ${librarian?.repoDigestPath ?? 'unknown'}.`)

const RESEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['key', 'findings', 'files', 'concerns'],
  properties: {
    key: { type: 'string' },
    findings: { type: 'array', items: { type: 'string' }, description: 'evidence-backed findings, each citing file:line' },
    files: { type: 'array', items: { type: 'string' } },
    patterns: { type: 'array', items: { type: 'string' }, description: 'conventions the implementation should follow' },
    concerns: { type: 'array', items: { type: 'string' }, description: 'risks, gaps, and explicit "did not find X" notes' },
    specConflicts: { type: 'array', items: { type: 'string' }, description: 'anything in the codebase that CONTRADICTS the approved spec — the spec was written before this research, so say so plainly if it turns out to be wrong' },
    kbPath: { type: 'string' },
  },
}

const research = REUSE_RESEARCH ? [] : (await parallel(
  slices.map(slice => () =>
    agent(
      `${CONTEXT}

${KB_FORMAT}

You are a RESEARCH agent on slice "${slice.key}".
Focus: ${slice.focus}
Why it matters: ${slice.why}
Spec item(s) this serves: ${slice.specRef}

Explore ${BUILD_DIR} thoroughly for THIS slice only. Batch independent Read/Grep/Glob calls into single messages. Start from \`${KB_REPO}/${slice.key}.md\` if it exists (advisory — verify against raw source).

Report evidence-backed findings with file:line citations, the relevant files, the conventions implementation should follow, and your concerns and gaps. If the slice yields thin findings, say so — do not pad.

**Spec conflicts matter.** The spec was approved before this research existed. If what you find contradicts it — the API it assumes does not exist, the pattern it describes was refactored away, the constraint it states is not true — put that in \`specConflicts\` in plain language. It is far cheaper to surface that now than to have the implementation quietly build the wrong thing.

Then write your findings to \`${KB_RESEARCH}/${slice.key}.md\` (run \`mkdir -p ${KB_RESEARCH}\` first; type: research; tags include \`${slice.key}\`; relate to \`../repo/${slice.key}.md\` if it exists) and return \`kbPath: "kb/research/${slice.key}.md"\`.`,
      { label: `research:${slice.key}`, phase: 'Research', agentType: 'Explore', schema: RESEARCH_SCHEMA, ...tierOpts(HAIKU_MODEL, 'haiku') }
    )
  )
)).filter(Boolean)

const specConflicts = research.flatMap(r => r?.specConflicts ?? [])
if (!REUSE_RESEARCH) log(`Research complete: ${research.length}/${slices.length} slice(s) reported, ${specConflicts.length} spec conflict(s) raised.`)

const RECONCILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reconciledPaths', 'mergedSummary'],
  properties: {
    reconciledPaths: { type: 'array', items: { type: 'string' } },
    mergedSummary: { type: 'string' },
    disagreements: { type: 'array', items: { type: 'string' }, description: 'factual contradictions between slices' },
    specConflicts: { type: 'array', items: { type: 'string' }, description: 'consolidated, deduplicated spec-vs-reality conflicts' },
  },
}

if (!REUSE_RESEARCH) log('Reconciler (Opus, low): merging overlapping research, consolidating conflicts...')
const reconciliation = REUSE_RESEARCH ? null : await agent(
  `${CONTEXT}

${KB_FORMAT}

You are the RECONCILER. The parallel research agents have finished and written their files. Their structured results:

${JSON.stringify(research, null, 2)}

1. Run \`mkdir -p ${KB_RESEARCH}\`. For each result with a \`kbPath\`, the absolute path is \`${DIR}/\` + that relative value. Open and read each one.
2. Find topics two or more agents investigated from different angles. For each, write \`${KB_RESEARCH}/{key}-reconciled.md\` (type: research, title "Reconciled: <topic>") merging them, keeping the file:line evidence, and listing any contradictions under a \`## Disagreements\` heading. Cross-link every source file it merges.
3. Consolidate every \`specConflicts\` entry across all slices into one deduplicated list. Drop ones that turn out to be the same finding stated twice; keep anything where the codebase genuinely contradicts the approved spec. This list goes to the planner and into the handoff — it is how the user learns their signed-off spec had a wrong assumption in it.
4. Write \`${KB_RESEARCH}/index.md\` (type: index) linking every research file — originals first, then reconciled.

Never gate the run: return your result even if you wrote zero reconciled files. Do not invent findings that are not in the source files.`,
  { label: 'reconciler', phase: 'Research', schema: RECONCILE_SCHEMA, ...tierOpts(OPUS_MODEL, 'worker') }
)

const consolidatedConflicts = reconciliation?.specConflicts?.length ? reconciliation.specConflicts : specConflicts
if (!REUSE_RESEARCH) log(`Reconciler: ${reconciliation?.reconciledPaths?.length ?? 0} merged file(s), ${reconciliation?.disagreements?.length ?? 0} disagreement(s), ${consolidatedConflicts.length} spec conflict(s).`)

const PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['approach', 'tasks', 'filesToCreate', 'filesToModify', 'specCoverage'],
  properties: {
    approach: { type: 'string', description: 'high-level implementation strategy' },
    risks: { type: 'array', items: { type: 'string' } },
    specCoverage: {
      type: 'object',
      additionalProperties: false,
      required: ['covered', 'unaddressed'],
      description: 'the audit trail from the signed-off spec to this plan',
      properties: {
        covered: {
          type: 'array',
          description: 'one entry per IN-SCOPE spec item, mapped to the task(s) that deliver it',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['specItem', 'taskIds'],
            properties: {
              specItem: { type: 'string', description: 'the spec item, quoted or closely paraphrased' },
              taskIds: { type: 'array', items: { type: 'integer' } },
            },
          },
        },
        unaddressed: { type: 'array', items: { type: 'string' }, description: 'in-scope spec items NO task delivers, each with the reason. Empty is the expected answer — a non-empty entry is a promise being broken and will be surfaced to the user.' },
      },
    },
    tasks: {
      type: 'array',
      minItems: 1,
      description: 'ordered implementation tasks; independent ones run in parallel',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'description', 'files', 'dependsOn', 'tier', 'acceptanceCriteria', 'outOfScope', 'specRef'],
        properties: {
          id: { type: 'integer', description: '1-based task id' },
          title: { type: 'string' },
          description: { type: 'string', description: 'the single outcome this task exists to produce, then what to do' },
          specRef: { type: 'string', description: 'the spec item this task delivers, quoted. Every task traces to the spec — a task that traces to nothing is scope creep and must not exist.' },
          files: { type: 'array', items: { type: 'string' }, description: 'CONTRACT — the exact allowlist of paths this task may create or edit' },
          acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'CONTRACT floor — concrete verifiable done-conditions. Where the spec states acceptance criteria for this item, these must satisfy them.' },
          outOfScope: { type: 'array', items: { type: 'string' }, description: 'CONTRACT ceiling — the specific traps for THIS task: adjacent refactors, new abstractions, renames, dep bumps, extra scaffolding' },
          integrationNote: { type: 'string', description: 'the 1-2 seams this task must respect so parallel outputs reconcile' },
          dependsOn: { type: 'array', items: { type: 'integer' }, description: 'task ids that must finish first ([] if independent)' },
          tier: { type: 'string', enum: ['haiku', 'opus'], description: 'haiku for pure boilerplate/config/trivial wiring; opus for everything else' },
          patternRefs: { type: 'array', items: { type: 'string' }, description: 'CONTRACT — research already done: kb paths and file:line refs the worker CITES instead of re-exploring' },
        },
      },
    },
    filesToCreate: { type: 'array', items: { type: 'string' } },
    filesToModify: { type: 'array', items: { type: 'string' } },
  },
}

log('Planner (Opus, medium — the one expensive call): turning the spec into contracts...')
const plan = await agent(
  `${CONTEXT}

${KB_FORMAT}

You are a SENIOR ARCHITECT turning an approved spec into an implementation plan. This is the highest-leverage call in the run: every worker after you is prompt-bound, so the quality of what you write here IS the quality of the output.

## Step 1 — Walk the knowledge base
Open \`${KB_INDEX}\`, then \`${KB_RESEARCH}/index.md\`. For each entry prefer the \`*-reconciled.md\` variant if one exists. Read progressively, following cross-links only when they add material context. Skim \`${KB_REPO}/index.md\` (advisory — verify load-bearing claims against raw source). Keep note of the paths you actually relied on; you will cite them in patternRefs.

${REUSE_RESEARCH
  ? `**The knowledge base IS your research.** This run reused research a previous run already wrote
to disk, so there are no in-memory structured results to hand you — the kb files under
\`${KB_RESEARCH}/\` and \`${KB_REPO}/\` are the complete record, and walking them is not optional.

Read \`${KB_RESEARCH}/index.md\` first and open every entry it lists (preferring \`*-reconciled.md\`
where one exists). If that index is missing or lists nothing, say so plainly and plan only from
what you can verify by reading the repo yourself — do NOT invent findings to fill the gap, and
record the missing research as a risk in the plan.`
  : `Structured research results:
${JSON.stringify(research, null, 2)}`}

${consolidatedConflicts.length ? `## Conflicts between the approved spec and the actual codebase
Research surfaced these. The spec was signed off BEFORE this research existed, so where the spec is factually wrong, plan against reality — but write an ADR for each such deviation, because the user approved the other thing:
${bulletList(consolidatedConflicts)}
` : '## No spec-vs-codebase conflicts were raised by research.\n'}
## Step 2 — Decompose, and trace EVERY task to the spec
Produce an ordered task list. Independent tasks (dependsOn: []) run in parallel, so make dependencies explicit and accurate.

Every task carries a \`specRef\` quoting the spec item it delivers. This is the rule that keeps an autonomous run honest: **a task that cannot name the spec item it serves does not belong in the plan.** Delete it.

Set tier "haiku" ONLY for pure boilerplate, config additions, trivial renaming, or copy-paste wiring with no logic decisions. Default to "opus".

## Step 3 — Write a MINIMAL-SUFFICIENCY CONTRACT for every task
Each contract is a FLOOR (do all of it) and a CEILING (nothing beyond it). A cheap worker held to a tight contract beats an expensive worker left to roam, and costs a fraction as much. Every task needs:
- \`files\` — the exact allowlist, as narrow as the task truly needs.
- \`acceptanceCriteria\` — a checkable list, not a vibe. "export fn X with signature S; suite T still green", not "implement X well". Where the spec states acceptance criteria for this item, yours must satisfy them.
- \`outOfScope\` — the specific traps for THIS task, named. Not generic boilerplate.
- \`integrationNote\` — the 1-2 seams that keep parallel outputs from colliding.
- \`patternRefs\` — 2-6 kb paths / file:line refs so the worker cites instead of re-explores. Omit refs you did not consult.

Decompose aggressively. Smaller, sharper tasks with tighter contracts is the entire reason a low-effort worker is reliable here. A loose allowlist or a vague criterion defeats the design — the worker reverts to over-exploring and gold-plating, and you pay for both.

## Step 4 — Fill in specCoverage
Walk the spec's in-scope list item by item. For each, name the task ids that deliver it. Anything in scope with no task goes in \`unaddressed\` WITH ITS REASON. Do not quietly drop a promise: the user signed off on that list, and every unaddressed item is surfaced to them at the end.

## Step 5 — Write the ADRs
For every real architectural decision, append to ${DECISIONS}:

\`\`\`
## ADR-NNN: {short imperative title}
**Date:** {ISO}
**Status:** Accepted
### Context
{1-2 sentences}
### Decision
{what we chose}
### Rejected Alternatives (>=2 required)
1. **{option}** — rejected because {reason}
2. **{option}** — rejected because {reason}
### Consequences
{positive AND negative}

---
\`\`\`

Two rejected alternatives are mandatory. If you cannot name two real ones, you did not make a decision — do not write the ADR. Any deviation from the approved spec MUST get an ADR.

Then \`mkdir -p ${KB_DECISIONS}\` and mirror each ADR to \`${KB_DECISIONS}/adr-{n}-{slug}.md\` (type: decision, same sections), and write \`${KB_DECISIONS}/index.md\`.

## Step 6 — Persist every contract
\`mkdir -p ${KB_CONTRACTS}\`. For each task write \`${KB_CONTRACTS}/task-{id}-{slug}.md\` (type: contract) reproducing the contract VERBATIM under these headings — it must not diverge from the structured plan you return:

\`\`\`
## Goal
## Spec item this delivers
## Files (allowlist — the ONLY paths this task may create/edit)
## Acceptance criteria (floor — done when ALL satisfied, not before)
## Out of scope (ceiling — explicitly NOT permitted)
## Integration note
## Research already done (do not re-explore — cite these)
## Hard ceiling
Do only this. Do not gold-plate. Do not spawn extra work or subagents. Do not re-explore what research already covered. If you finish the acceptance criteria, stop and report — do not look for more to do. If the task is under-specified or blocked, report back instead of guessing scope.
\`\`\`

Write \`${KB_CONTRACTS}/index.md\`, then refresh \`${KB_INDEX}\` so research / decisions / contracts no longer read "not yet written". Preserve its other lines.

## Step 7 — Write the plan and advance the checkpoint
Write the research summary and the plan into ${PLAN} under "# Phase 1: Research & Plan". Update ${CHECKPOINT}: Current Phase RESEARCH_COMPLETE then IMPLEMENT_ACTIVE, Phase 1 complete. Return the structured plan.`,
  { label: 'plan', phase: 'Research', schema: PLAN_SCHEMA, ...tierOpts(OPUS_MODEL, 'planner') }
)

const tasks = plan?.tasks ?? []
const unaddressed = plan?.specCoverage?.unaddressed ?? []
log(`Plan ready: ${tasks.length} task(s), ${plan?.specCoverage?.covered?.length ?? 0} spec item(s) covered.`)
if (unaddressed.length) {
  log(`WARNING: ${unaddressed.length} in-scope spec item(s) have NO task: ${unaddressed.join(' | ')}`)
}
const untraced = tasks.filter(t => !t.specRef || !String(t.specRef).trim())
if (untraced.length) {
  log(`WARNING: ${untraced.length} task(s) do not trace to a spec item: ${untraced.map(t => `#${t.id}`).join(', ')}`)
}

// ===========================================================================
// PHASE 2 — IMPLEMENT
// ===========================================================================
phase('Implement')

const IMPL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['taskId', 'status', 'filesTouched', 'summary'],
  properties: {
    taskId: { type: 'integer' },
    status: { type: 'string', enum: ['done', 'partial', 'blocked'] },
    filesTouched: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
    followups: { type: 'array', items: { type: 'string' }, description: 'out-of-scope items discovered; report them, never silently absorb them' },
    verification: { type: 'string', description: 'exact command output if anything was run, else "not verified"' },
  },
}

function implPrompt(task) {
  const dependsOn = task.dependsOn ?? []
  const deps = dependsOn.length
    ? `Depends on tasks ${dependsOn.join(', ')} — their work is already applied to the tree.`
    : 'No prerequisites.'
  const researchDone = task.patternRefs?.length
    ? `\n### Research already done (do NOT re-explore — cite these, do not re-derive)\n${bulletList(task.patternRefs)}\n`
    : ''
  const integrationNote = task.integrationNote
    ? `\n### Integration note (the seam you must respect)\n${task.integrationNote}\n`
    : ''
  return `${CONTEXT}

You are an IMPLEMENTATION agent working in ${BUILD_DIR}. Read ${PLAN} for shared context. ${DECISIONS} is READ-ONLY for you — reference ADRs by number, never append.

## Task #${task.id}: ${task.title}
${task.description}

**Spec item this delivers:** ${task.specRef || '(none recorded — flag this in followups)'}

## ═══ MINIMAL-SUFFICIENCY CONTRACT ═══
A floor (do all of it) AND a ceiling (nothing beyond it). A separate verifier checks your diff against this. Spend exactly the tokens the task requires — neither under- nor over-working.

### Files (allowlist — the ONLY paths you may create or edit)
${bulletList(task.files, '- (infer from the plan — but stay minimal)')}
Touching any file not on this list is a contract violation. If you need a file that is missing from the list, STOP and report it in followups. Do not expand scope.

### Acceptance criteria (the floor — done when ALL are satisfied, and not before)
${bulletList(task.acceptanceCriteria, '- (satisfy the task description exactly)')}

### Out of scope (the ceiling — explicitly do NOT do these)
${bulletList(task.outOfScope, '- no refactors, abstractions, renames, dep bumps, or docs/tests beyond the criteria')}
${integrationNote}${researchDone}
### HARD CEILING (obey exactly)
Do only this. Do not gold-plate. Do not spawn extra work or subagents. Do not re-explore what research already covered. If you finish the acceptance criteria, STOP and report — do not look for more to do. If the task is under-specified or blocked, report back instead of guessing scope.

## ${deps}

## Knowledge base (read-only)
Navigate from \`${KB_INDEX}\` for research and decisions. Your own contract is at \`${KB_CONTRACTS}/\`. Write no knowledge-base files. Verify load-bearing claims against raw source.

## Discipline
- Prefer Edit over Write; do not rewrite files wholesale.
- No placeholder code, no TODOs — implement fully.
- Minimize new dependencies. If one is genuinely required, prefer a well-established, actively-maintained package and flag it in followups so the finalizer scans it. Refuse anything malware-shaped (typosquat, install-script abuse, network or shell access during install, eval, unmaintained with known CVEs) and report it instead.
- Never craft a bypass for a blocked safety check — surface it.

Return your structured result.`
}

const completedTasks = new Map()
function runTask(task) {
  const isHaiku = task.tier === 'haiku'
  return agent(implPrompt(task), {
    label: `impl:#${task.id}-${(task.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}`,
    phase: 'Implement',
    schema: IMPL_SCHEMA,
    ...tierOpts(isHaiku ? HAIKU_MODEL : OPUS_MODEL, isHaiku ? 'haiku' : 'worker'),
  }).then(res => { completedTasks.set(task.id, res); return res })
}

const implResults = []
const remaining = [...tasks]
while (remaining.length) {
  let ready = remaining.filter(task => (task.dependsOn ?? []).every(d => completedTasks.has(d)))
  if (!ready.length) {
    log(`WARN: ${remaining.length} task(s) have unsatisfiable deps; running them in one wave.`)
    ready = remaining.slice()
  }
  const wave = await parallel(ready.map(task => () => runTask(task)))
  implResults.push(...wave.filter(Boolean))
  for (const task of ready) remaining.splice(remaining.indexOf(task), 1)
}

const touched = [...new Set(implResults.flatMap(r => r?.filesTouched ?? []))]
const haikuCount = tasks.filter(t => t.tier === 'haiku').length
const opusCount = tasks.filter(t => t.tier !== 'haiku').length
log(`Implementation complete: ${implResults.length} task(s) — ${haikuCount} haiku, ${opusCount} opus; ${touched.length} file(s) touched.`)

// ---------------------------------------------------------------------------
// CONTRACT VERIFIER (Haiku — observability only, never gates)
// One agent per task, checking the diff against the contract the planner
// wrote. It never blocks, retries, or edits: the run always completes, and
// every verdict is surfaced in the handoff so drift is visible rather than
// silently absorbed.
// ---------------------------------------------------------------------------
const CONTRACT_VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['taskId', 'verdict', 'reason'],
  properties: {
    taskId: { type: 'integer' },
    verdict: { type: 'string', enum: ['met', 'under', 'over', 'both'], description: 'met = floor and ceiling both satisfied; under = an acceptance criterion unmet; over = out-of-scope work, a non-allowlisted file, or gold-plating; both = under AND over' },
    reason: { type: 'string', description: 'one or two sentences naming the SPECIFIC criterion missed and/or the specific out-of-scope change (name the file). "contract met" if met.' },
    offendingFiles: { type: 'array', items: { type: 'string' } },
    unmetCriteria: { type: 'array', items: { type: 'string' } },
  },
}

log('Contract verifier (Haiku): checking each diff against its contract (observability only)...')
const contractVerdicts = (await parallel(
  implResults.map(result => {
    const task = tasks.find(t => t.id === result?.taskId)
    if (!task) return null
    return () => agent(
      `${CONTEXT}

You are a CONTRACT VERIFIER. You do not fix, edit, or run anything. You read one task's contract and its worker's result, and judge strictly whether the worker did exactly what the contract required — nothing more, nothing less. The run proceeds regardless of your verdict; your job is to make drift visible, not to stop it.

## The contract for Task #${task.id}: ${task.title}
Goal: ${task.description}
Spec item: ${task.specRef || '(none)'}

### Allowlist (the ONLY files this task could create/edit)
${bulletList(task.files, '- (none specified)')}

### Acceptance criteria (the floor — ALL must be satisfied)
${bulletList(task.acceptanceCriteria, '- (none specified)')}

### Out of scope (the ceiling — none of these were permitted)
${bulletList(task.outOfScope, '- (none specified)')}

## What the worker reported
- status: ${result?.status ?? 'unknown'}
- filesTouched: ${JSON.stringify(result?.filesTouched ?? [])}
- summary: ${result?.summary ?? '(none)'}
- followups: ${JSON.stringify(result?.followups ?? [])}

## Your job
Open the touched files and check against raw source — do not trust the self-report alone; cite file:line for anything load-bearing. Then decide:
- **under** — an acceptance criterion is not satisfied. List them in unmetCriteria.
- **over** — a non-allowlisted file was touched, something on the denylist was done, or the worker gold-plated past the criteria. List files in offendingFiles, describe the overreach in reason.
- **both** — under and over.
- **met** — floor satisfied, ceiling respected.

Be strict and specific: name the exact criterion or the exact out-of-scope change. Edit nothing.`,
      { label: `contract:#${task.id}`, phase: 'Implement', schema: CONTRACT_VERDICT_SCHEMA, ...tierOpts(HAIKU_MODEL, 'haiku') }
    )
  }).filter(Boolean)
)).filter(Boolean)

const contractViolations = contractVerdicts.filter(v => v && v.verdict !== 'met')
log(`Contract verifier: ${contractVerdicts.length} checked, ${contractViolations.length} violation(s) — ${contractViolations.map(v => `#${v.taskId}:${v.verdict}`).join(', ') || 'all met'}.`)

const INTEGRATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['allPassed', 'files', 'verification'],
  properties: {
    allPassed: { type: 'boolean' },
    files: { type: 'array', items: { type: 'string' }, description: 'final canonical list of created + modified files' },
    verification: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode'],
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'integer' },
          tail: { type: 'string' },
        },
      },
    },
    notes: { type: 'string' },
  },
}

log('Integrator (Opus, low): reconciling tasks and running the project\'s real tooling...')
const integration = await agent(
  `${CONTEXT}

You are the INTEGRATOR, working in ${BUILD_DIR}. The implementation agents produced:

${JSON.stringify(implResults, null, 2)}

The knowledge base at \`${KB_INDEX}\` is available read-only for context when reconciling.

1. Reconcile conflicts and gaps between tasks so the pieces actually work together.
2. Detect the project's REAL tooling — read package.json / Makefile / pyproject.toml / Cargo.toml / go.mod, and check \`${DIR}/repo-digest.md\` for what the librarian found. Do NOT assume npm. Prefer the project's own scripts; otherwise consult ${ANALYZER_TOOLS} (per-language analyzer registry: match file extensions against its \`languages\` map, run each entry's \`detect\` before its \`check\`). Run the available test, build, and lint commands and capture each exact exit code and output tail. Never fabricate a pass — if a tool is unavailable, record exitCode -1 with "tool not available".
3. Write the canonical "Files Created" / "Files Modified" lists and a Phase 2 summary into ${PLAN} under "# Phase 2: Implementation". These exact paths become the cleanup whitelist.
4. Update ${CHECKPOINT}: Current Phase IMPLEMENT_COMPLETE then CLEANUP_ACTIVE, Phase 2 complete, with the validation results.

allPassed is true ONLY if every verification command exited 0.`,
  { label: 'integrate', phase: 'Implement', schema: INTEGRATE_SCHEMA, ...tierOpts(OPUS_MODEL, 'worker') }
)

const finalFiles = integration?.files?.length ? integration.files : touched
log(`Integration ${integration?.allPassed ? 'PASSED' : 'reported issues'}; whitelist = ${finalFiles.length} file(s).`)

// ===========================================================================
// PHASE 3 — CLEANUP
// ===========================================================================
phase('Cleanup')

const GUARDRAILS = `## Hard scope (whitelist — the ONLY files you may edit)
${bulletList(finalFiles, '- (none — report a no-op)')}

## Guardrails (non-negotiable)
- Scope lock: touch only whitelisted files.
- API lock: no changes to exported names, signatures, or types — internal renames only.
- Test lock: do NOT add, remove, skip, or weaken tests.
- Behavior lock: no algorithm or semantic changes — collapse and tighten only.
- No new dependencies. No new files (unless extracting a helper strictly inside the whitelist).
- No silent edits: every deletion or rename appears in your diff summary.
- No bypass-crafting: if a safety check blocks you, stop and report.`

const CLEAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['focus', 'changes'],
  properties: {
    focus: { type: 'string' },
    changes: {
      type: 'array',
      description: 'one entry per edit; an empty array means "no changes", which is a valid outcome',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'lines', 'reason'],
        properties: {
          file: { type: 'string' },
          lines: { type: 'string' },
          before: { type: 'string' },
          after: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
}

const CLEAN_FOCI = [
  { key: 'dedupe', focus: 'Dedupe and collapse near-duplicate helpers, repeated literals, and copy-pasted blocks — but only where the extraction genuinely reads better.' },
  { key: 'deadcode', focus: 'Remove dead code: unreachable branches, unused imports, commented-out blocks, non-public unused exports.' },
  { key: 'naming', focus: 'Improve names of locals, private helpers, and internal types ONLY. Never rename anything exported.' },
  { key: 'types', focus: 'Tighten types: narrow any/unknown, sharpen generics, precise shapes. Preserve every exported signature exactly.' },
  { key: 'indirection', focus: 'Inline single-use wrappers and trivial factories. Leave abstractions that earn their cost.' },
  { key: 'flow', focus: 'Strip stale comments, resolved TODOs, and noisy logs; simplify nested conditionals while preserving behavior exactly.' },
]

const cleanResults = (await parallel(
  CLEAN_FOCI.map(f => () =>
    agent(
      `${CONTEXT}

You are a CLEANUP agent working in ${BUILD_DIR}. Read ${PLAN} for context. This is a SURGICAL pass over freshly-written code, not a rewrite. \`${KB_INDEX}\` is available read-only; write no knowledge-base files.

## Your focus
${f.focus}

${GUARDRAILS}

Report a precise diff summary: file, line range, before, after, one-sentence reason. If you changed nothing, return \`changes: []\` — that is a valid and often correct outcome.`,
      { label: `cleanup:${f.key}`, phase: 'Cleanup', schema: CLEAN_SCHEMA, ...tierOpts(HAIKU_MODEL, 'haiku') }
    )
  )
)).filter(Boolean)

const totalEdits = cleanResults.reduce((sum, r) => sum + (r?.changes?.length ?? 0), 0)
log(`Cleanup complete: ${totalEdits} edit(s) across ${cleanResults.length} foci.`)

// ---------------------------------------------------------------------------
// SPEC AUDITOR (Haiku — observability only)
// The contract verifier asks "did each task obey its own contract?". This
// asks the different and more important question: "does the thing that got
// built match the spec the user actually signed off on?" A run can pass every
// individual contract and still miss what was promised.
// ---------------------------------------------------------------------------
const SPEC_AUDIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'verdict'],
  properties: {
    verdict: { type: 'string', enum: ['delivered', 'partial', 'diverged'], description: 'delivered = every in-scope item is present and meets its criteria; partial = something in scope is missing or incomplete; diverged = something outside the spec was built, or an out-of-scope item was implemented' },
    items: {
      type: 'array',
      description: 'one entry per in-scope spec item',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['specItem', 'status', 'evidence'],
        properties: {
          specItem: { type: 'string' },
          status: { type: 'string', enum: ['delivered', 'partial', 'missing'] },
          evidence: { type: 'string', description: 'file:line proof it is there and works as specified, or a plain statement of what is missing' },
        },
      },
    },
    outOfSpecWork: { type: 'array', items: { type: 'string' }, description: 'anything built that the spec did not ask for, or explicitly excluded' },
    notes: { type: 'string' },
  },
}

log('Spec auditor (Haiku): checking the delivered result against the signed-off spec...')
const specAudit = await agent(
  `${CONTEXT}

You are the SPEC AUDITOR. You edit nothing and run nothing. You answer one question the per-task verifiers cannot: **does what actually got built match the spec the user signed off on?**

Every task can pass its own contract while the delivery as a whole still misses a promise or grows a limb nobody asked for. That is what you are looking for.

Files that were created or modified in this run:
${bulletList(finalFiles, '- (none)')}

The plan's own claimed spec coverage (written before implementation — verify it, do not trust it):
${JSON.stringify(plan?.specCoverage ?? {}, null, 2)}

## Your job
1. Walk the approved spec's in-scope list item by item. For each, open the relevant files and find the evidence. Status \`delivered\` requires you to have SEEN the code that does it and to cite file:line. If you cannot find it, status is \`missing\` — say so plainly rather than assuming it is somewhere you did not look.
2. Check the spec's stated acceptance criteria and success criteria against what is actually there.
3. Check the spec's OUT-of-scope list. Anything on it that got built anyway goes in \`outOfSpecWork\`, as does anything substantial the spec never mentioned.
4. Set the verdict: \`delivered\` only if every in-scope item is present and meets its criteria; \`partial\` if anything in scope is missing or incomplete; \`diverged\` if out-of-scope work happened.

Be specific and be honest. An overstated "delivered" is worse than useless here — this verdict is what the user reads to decide whether they got what they approved.`,
  { label: 'spec-audit', phase: 'Cleanup', schema: SPEC_AUDIT_SCHEMA, ...tierOpts(HAIKU_MODEL, 'haiku') }
)

const missingItems = (specAudit?.items ?? []).filter(i => i.status !== 'delivered')
log(`Spec audit: ${specAudit?.verdict ?? 'unknown'} — ${missingItems.length} item(s) not fully delivered, ${specAudit?.outOfSpecWork?.length ?? 0} piece(s) of out-of-spec work.`)

const FINAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verification', 'allPassed', 'residualRisks'],
  properties: {
    allPassed: { type: 'boolean' },
    verification: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'exitCode'],
        properties: {
          command: { type: 'string' },
          exitCode: { type: 'integer' },
          tail: { type: 'string' },
        },
      },
    },
    residualRisks: { type: 'array', items: { type: 'string' } },
    costSummary: { type: 'string', description: 'one-line blended total + savings, or "unavailable" with the reason' },
  },
}

const recordCmd = ESTIMATOR
  ? `node ${ESTIMATOR} record --run-dir "$RUNDIR" --slices ${slices.length} --tasks ${tasks.length} --haiku-tasks ${haikuCount} --workflow-id ${WID}${ESTIMATED > 0 ? ` --estimated ${ESTIMATED}` : ''}`
  : ''

const finalize = await agent(
  `${CONTEXT}

You are the FINALIZER: last verification pass, security scan, handoff author, and cost recorder. Work in ${BUILD_DIR}.

Cleanup agents reported:
${JSON.stringify(cleanResults, null, 2)}

Whitelist (touched files):
${bulletList(finalFiles, '- (none)')}

Contract verdicts (observability only — these did NOT gate the run; surface them, do not act on them):
${JSON.stringify(contractVerdicts, null, 2)}

Spec audit verdict (this is the headline result for the user — they approved a spec and this says whether they got it):
${JSON.stringify(specAudit, null, 2)}

${unaddressed.length ? `In-scope spec items the PLANNER never assigned to any task:\n${bulletList(unaddressed)}\n` : ''}${consolidatedConflicts.length ? `Conflicts research found between the approved spec and the codebase:\n${bulletList(consolidatedConflicts)}\n` : ''}
Do all of the following:

1. **Re-verify.** Run the project's real typecheck/lint/test/build commands (detect tooling — do NOT assume npm; prefer the project's own scripts, else use ${ANALYZER_TOOLS} matching file extensions to its \`languages\` map, running \`detect\` before \`check\`). If no tooling exists for the touched files, record that plainly (exitCode -1, "no applicable tooling") rather than fabricating a pass. Capture exact exit codes and output tails. If something fails, make the MINIMAL revert within the whitelist to restore green; three strikes on the same failure means stop and record it as a residual risk. Never bypass a check.

2. **Secret scan.** Run \`trufflehog filesystem <path1> <path2> ... --only-verified --json\` with the whitelist files (or their parent dir) as POSITIONAL arguments. Do not use \`--paths-from-file\` (it does not exist in current versions and errors with "unknown long flag"). Run \`trufflehog --version\` first; if it is not installed, record "secret scan not performed" as a residual risk rather than claiming a clean scan. VERIFIED secrets are a BLOCKER — record them flagged BLOCKER and do not claim success. Redact any echoed credential as first6...last4.

3. **Supply chain.** If the whitelist contains package manifests or lockfiles, run whichever keyless scanners are available over the added/changed dependencies (npq, GuardDog, OSV-Scanner — detect each before running). Malware-class findings and critical/high known vulnerabilities are BLOCKER residual risks. If none of the scanners are available, record "supply-chain scan not performed" rather than claiming clean.

4. **Write the handoff.** ${HANDOFF} is engineer-facing with these sections: Spec Verdict (lead with the spec audit — what was promised vs what was delivered) / What Changed / Why / Architecture Decisions / Deviations From The Approved Spec / PR-Review Questions / Residual Risks. Then ${WALKTHROUGH}, author-facing narrative, <=600 words, drawn only from ${PLAN}, ${DECISIONS} and the handoff.

   The Deviations section is mandatory and must be honest: every unaddressed spec item, every out-of-spec piece of work, every spec-vs-codebase conflict, and every non-\`met\` contract verdict goes there in plain language. The user approved a specific thing; anything they did not get, or got but did not ask for, is the single most important thing this document says. Never soften it.

5. **Mirror the handoff into the knowledge base.** \`mkdir -p ${KB_HANDOFF}\`, then write \`what-changed.md\`, \`spec-verdict.md\`, \`risks.md\`, \`walkthrough.md\` and an \`index.md\` linking them (frontmatter per the format the other agents used: type, title, description, tags, timestamp). A failed knowledge-base write is a residual risk, not a failure of the run.

6. **Record the cost.** Do NOT hand-sum tokens — you cannot see your own usage and an LLM tally always drifts. Use the shared engine:
   a. Find this run's transcript dir. \`CLAUDE_CODE_SESSION_ID\` is set in every bash call; the session dir is the directory under \`~/.claude/projects/*/\` named with that id, and this run is whichever \`subagents/workflows/wf_*/\` under it has the freshest mtime (you are its finalizer, so it is the live one):
      \`SESSDIR=$(find "$HOME/.claude/projects" -maxdepth 2 -type d -name "$CLAUDE_CODE_SESSION_ID" 2>/dev/null | head -1); RUNDIR=$(ls -dt "$SESSDIR"/subagents/workflows/wf_*/ 2>/dev/null | head -1); echo "$RUNDIR"\`
   b. ${COST_LIB ? `Run \`node ${COST_LIB} "$RUNDIR"\`. It prints JSON: { ok, agentFiles, agentsDone, perModel:{<model>:{tokens,cost}}, grandTokens, blendedTotal, opusOnly, fableOnly, savedVsOpusPct, savedVsFablePct, cacheHitRatePct }. Use these numbers VERBATIM — they are the same figures the live status line showed. If it fails or returns ok:false, record "cost summary unavailable" as a residual risk and skip to step 7. Never fabricate numbers, and never block allPassed on this.` : 'No cost engine path was passed to this run. Record "cost summary unavailable (no cost engine configured)" as a residual risk and skip to step 7.'}
   c. \`mkdir -p ${KB_COST}\` and write \`${KB_COST}/summary.md\` (type: cost) reproducing the engine's numbers exactly: a "## Blended total" line with the dollar figure and agentsDone/agentFiles; a "## Per-model breakdown" table (model | input | output | cache-read | cache-write-5m | cache-write-1h | cost) with a TOTAL row; a "## Cache hit rate" line using the engine's \`cacheHitRatePct\`; a "## Savings vs single-model" section with the opusOnly and fableOnly figures and both percentages; ${ESTIMATED > 0 ? `an "## Estimate vs actual" line comparing the $${ESTIMATED.toFixed(2)} estimate shown at the sign-off gate against the actual blended total, with the percentage error;` : ''} and this caveat verbatim: "The savings figures re-price THIS run's exact token counts as if a single model handled everything. A real single-model run would emit different token counts, so this is a same-tokens estimate, not a literal counterfactual." Then write \`${KB_COST}/index.md\`.
   d. ${recordCmd ? `Append this run to the cost history that calibrates future estimates:\n      \`${recordCmd}\`\n      This is best-effort. If it fails, note it and move on — it must never fail the run.` : 'No estimator path was passed; skip history recording.'}
   e. Append a compact "## Cost" section to the ${CHECKPOINT} Completion Summary: blended total, per-model split, both savings percentages, cache hit rate${ESTIMATED > 0 ? ', and estimate-vs-actual' : ''}. If the engine was unavailable, write "Cost summary unavailable" instead.

7. **Close out.** Append "# Phase 3: Cleanup Summary" to ${PLAN} with the consolidated changelog and verification results. Update ${CHECKPOINT}: Current Phase CLEANUP_COMPLETE then COMPLETE, Phase 3 complete. In the Completion Summary add a "## Spec Verdict" section (the audit result, every not-fully-delivered item, and every piece of out-of-spec work) and a "## Contract Compliance" section listing every non-\`met\` verdict with its specifics — or "All tasks met their contract" if there were none.

allPassed is true ONLY if every verification command exited 0 AND no verified secrets or supply-chain blockers were found. The spec-audit verdict and contract verdicts do NOT affect allPassed — they are reported, not enforced.`,
  { label: 'finalize', phase: 'Cleanup', schema: FINAL_SCHEMA, ...tierOpts(OPUS_MODEL, 'worker') }
)

return {
  workflowId: WID,
  researchSlices: slices.length,
  researchReused: REUSE_RESEARCH,
  tasks: tasks.length,
  haikuTasks: haikuCount,
  opusTasks: opusCount,
  filesTouched: finalFiles,
  implementationPassed: integration?.allPassed ?? false,
  cleanupEdits: totalEdits,
  finalPassed: finalize?.allPassed ?? false,
  residualRisks: finalize?.residualRisks ?? [],
  costSummary: finalize?.costSummary ?? 'unavailable',

  // Did the user get what they signed off on? This is the headline.
  specVerdict: specAudit?.verdict ?? 'unknown',
  specItems: specAudit?.items ?? [],
  specNotDelivered: missingItems,
  outOfSpecWork: specAudit?.outOfSpecWork ?? [],
  specItemsWithNoTask: unaddressed,
  specConflicts: consolidatedConflicts,

  contractVerdicts,
  contractViolations,
  contractCompliance: contractViolations.length === 0
    ? 'all tasks met their minimal-sufficiency contract'
    : `${contractViolations.length} of ${contractVerdicts.length} task(s) broke contract: ${contractViolations.map(v => `#${v.taskId} (${v.verdict}) — ${v.reason}`).join(' | ')}`,

  artifacts: { spec: SPEC_PATH, plan: PLAN, decisions: DECISIONS, handoff: HANDOFF, walkthrough: WALKTHROUGH, checkpoint: CHECKPOINT },
  kb: {
    index: KB_INDEX,
    repo: `${KB_REPO}/index.md`,
    research: `${KB_RESEARCH}/index.md`,
    decisions: `${KB_DECISIONS}/index.md`,
    contracts: `${KB_CONTRACTS}/index.md`,
    handoff: `${KB_HANDOFF}/index.md`,
    cost: `${KB_COST}/index.md`,
  },
}
