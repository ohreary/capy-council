---
name: council
description: >-
  Capy Council. Use when the user says "capy", "capy council", "run the council", or wants a
  complex task taken from idea to delivered code. The shape: a real INTERVIEW (reads the code
  before it asks anything, offers researched options instead of blank questions, challenges the
  answers it gets), then a BUILD SPEC with a cost estimate attached, then a SIGN-OFF GATE. Only
  after explicit approval does anything autonomous start — one background Workflow running
  Research -> Implement -> Cleanup with no further gates. Haiku (high effort) for parallel
  fan-out, Opus (low) for workers and judgment, Opus (medium) for the single plan-synthesis
  call. Live cost readout during the run, spend tracked against the approved estimate, and a
  spec auditor at the end that reports whether the user actually got what they signed off on.
  All state lives under ~/Documents/capy-council/{workflow-id}/.
version: 0.1.0
---

# Capy Council

**Interview first. Spec second. Sign-off third. Then it runs on its own.**

The premise: an autonomous agent run is only as good as the understanding it starts with, and
the expensive failure is not a bad implementation — it is a flawless implementation of the
wrong thing. So the whole interactive budget goes to the front: pin down what to build, write
it down, price it, get a yes. After that yes, there are no more gates and no more questions.

## What the interactive part must accomplish

You are not filling in a form. You are trying to reach the point where you could hand the spec
to a competent stranger and they would build the right thing without asking you anything. Four
rules make that work, and they apply to every question you ask:

1. **Read the code before you ask.** Never ask a question the repository already answers. Every
   such question spends the user's patience to buy something you could have looked up, and it
   tells them you have not looked.
2. **Offer options, not blanks.** A question like "how should errors be handled?" outsources
   your job. Research the two or three real choices, state the tradeoff of each, and let the
   user pick. Free text stays available through "Other" for the cases you did not anticipate.
3. **Challenge what you hear.** Users contradict themselves, skip edge cases, and describe
   solutions when they mean problems. Agreeing with everything is not helpfulness — it is how
   you end up building something that fails on the first real input.
4. **Scale to the work.** A typo fix does not get nine rounds. A greenfield service does not get
   three questions. Read the scope from the answers and stop the moment you could write an
   honest spec without guessing.

## Reasoning and honesty discipline

Never claim a phase passed without evidence — the workflow captures exact exit codes, so relay
those. Treat empty tool output as empty. When state is ambiguous, read the checkpoint instead
of inventing it. Cost figures come from the cost engine, never from your own estimate of what
tokens were used; you cannot see your own usage.

---

## The run shape

| Stage | Where | Model · effort | What happens |
|---|---|---|---|
| Recon | this session | session default | Reads the repo before asking anything |
| Interview | this session | session default | Adaptive rounds, options not blanks |
| Challenge pass | this session | session default | Contradictions, assumptions, edge cases, scope creep |
| Build spec | this session | session default | Written to disk, with a cost estimate |
| **Sign-off gate** | this session | — | **The one approval. Nothing autonomous runs before it.** |
| Scout | workflow | Opus · low | Sizes 3–12 research slices, each traced to a spec item |
| Librarian | workflow | Opus · low | Maps the repo once, so the fan-out does not each rediscover it |
| Research | workflow | Haiku · high | Parallel slices; surfaces spec-vs-reality conflicts |
| Reconciler | workflow | Opus · low | Merges overlaps, consolidates conflicts |
| Planner | workflow | **Opus · medium** | The one expensive call: contracts + ADRs + spec coverage map |
| Implementation | workflow | Opus · low (Haiku · high for boilerplate) | One agent per task, dependency-aware waves |
| Contract verifier | workflow | Haiku · high | `met`/`under`/`over`/`both` per diff. Never gates |
| Integrator | workflow | Opus · low | Reconciles, runs the project's real test/build/lint |
| Cleanup | workflow | Haiku · high | Six surgical passes under guardrails |
| Spec auditor | workflow | Haiku · high | Did the user get what they approved? Never gates |
| Finalizer | workflow | Opus · low | Scans, handoff, cost record |

Effort is the only dial separating planner from worker — they run the same model. Effort is set
per `agent()` call inside the workflow script, so a session-wide ultracode/xhigh setting never
leaks in and inflates the bill.

**Two verifiers, two different questions.** The contract verifier asks *did each task obey its
own contract?* The spec auditor asks *does the delivered result match what the user signed off
on?* A run can pass every contract and still miss the point; only the second one catches that.
Both are observability — they report, they never block, and the run always completes.

---

## Workflow identity

Every run gets its own identity so two councils never collide.

- **WORKFLOW_SLUG** — 2–4 word kebab-case slug from the request (lowercase, whitespace to `-`,
  strip to `a-z0-9-`, collapse hyphens, cap 40 chars). "Refactor our auth module" → `auth-refactor`.
- **TIMESTAMP** — `date +%Y%m%d-%H%M%S`.
- **WORKFLOW_ID** — `{slug}-{timestamp}`.
- **WORKFLOW_DIR** — `~/Documents/capy-council/{WORKFLOW_ID}/`.

State lives there and only there. Never write run state into the user's repo or under `.claude/`.
The **BUILD_DIR** — where code actually changes — is separate and is usually the session cwd.

### Resolving this plugin's own files

**Do not use shell commands for this.** `$CLAUDE_PLUGIN_ROOT` is not exported into the Bash tool,
and on native Windows without Git for Windows there is no Bash tool at all. Use **Glob**, which
behaves identically everywhere:

```
Glob  pattern: **/plugins/**/capy/**/skills/council/capy-cost-lib.js
```

If that returns nothing, widen to `**/skills/council/capy-cost-lib.js`. Take the match with the
highest version segment in its path (paths look like `.../plugins/cache/capy/capy/0.3.0/skills/...`;
compare **numerically**, so `0.10.0` beats `0.9.0` — never compare these as strings). `PLUGIN_ROOT`
is everything before `/skills/`. Join paths with `/` throughout; Claude Code's file tools accept
forward slashes on Windows.

If Glob finds nothing at all, stop and tell the user the install looks incomplete and to re-run
`/plugin install capy`. Never guess a path and never fall back to a hardcoded `~/.claude/...`,
which is wrong whenever `CLAUDE_CONFIG_DIR` is set.

**CONFIG_DIR** — the directory holding the user's `settings.json`. Glob for `**/.claude/settings.json`,
or use `CLAUDE_CONFIG_DIR` if the user mentions one.

---

## Step 0 — First-run status line offer (once, ever)

A capy run spends real money across three tiers and fourteen stages. The bundled status lines
make that visible while it happens, and the capy line tracks spend against the estimate the user
approved. Offer them **once**, then never ask again.

Do this before Step 1, and only if the marker file is absent. Use Read/Write/Glob only — never
shell commands, for the Windows reason above.

### 0.1 Check the marker
Glob for `**/capy/statusline-choice.json` under `CONFIG_DIR`. If it exists, say nothing about
status lines at all and go to Step 1. The decision is already made; do not re-raise it.

### 0.2 Read the current status line
Read `CONFIG_DIR/settings.json`. No file or no `statusLine` key means "none configured". Keep
whatever you find — you need it for 0.3.

### 0.3 Ask, with `AskUserQuestion`

**Question 1 — "Install the capy cost status lines?"**

| Option | Meaning |
| --- | --- |
| Capy only | `statusline-capy-cost.js` — live per-model spend for the running workflow, tracked against the approved estimate |
| Full stack | `statusline-combined.js` — main-thread spend (what the interview costs), capy spend, and plain Agent-tool spend, stacked |
| Not now | Nothing installed. **You will be asked again next run.** |
| Never ask again | Nothing installed, and never raised again |

Say plainly what gets written: scripts copied into `CONFIG_DIR/scripts/`, and `statusLine` in
`CONFIG_DIR/settings.json` pointed at one of them.

**Question 2 — only if 0.2 found an existing `statusLine`.** Show the command it currently runs,
verbatim, then ask: *Replace it (back up first)* / *Keep mine, just copy the scripts* / *Cancel*.

**Never overwrite an existing `statusLine` without an explicit answer to that question.** A status
line is something people tune; silently replacing it is not acceptable.

### 0.4 Act
- **Never ask again** → write the marker with `"choice": "declined"`, go to Step 1.
- **Not now**, or **Cancel** → write **no marker**, go to Step 1. No nagging, no explanation. The
  offer returns next run because no durable decision was made.
- **An install choice** → install, then write the marker.

To install, Read each file from `PLUGIN_ROOT` and Write it to `CONFIG_DIR/scripts/`. Write creates
parent directories. The scripts find each other by `__dirname`, so they must all land in the same
directory:

- `skills/council/capy-cost-lib.js` — always
- `skills/council/statusline/statusline-capy-cost.js` — always
- `skills/council/statusline/statusline-main-cost.js` — full stack only
- `skills/council/statusline/statusline-agents-cost.js` — full stack only
- `skills/council/statusline/statusline-combined.js` — full stack only

Then, unless they chose "keep mine": back up `settings.json` to `settings.json.bak` first if you
are replacing an existing line (tell them the path), then Read `settings.json` (or start from `{}`),
set **only** the `statusLine` key, and Write the whole object back. **Parse the JSON properly and
preserve every other setting** — never string-splice a config file.

```json
"statusLine": {
  "type": "command",
  "command": "node <CONFIG_DIR>/scripts/statusline-combined.js",
  "padding": 1,
  "refreshInterval": 2
}
```

Use `statusline-capy-cost.js` for the capy-only choice. Write `CONFIG_DIR` as a real absolute path
with forward slashes. It takes effect next session. **Node is required** — if the user has no Node,
say so plainly rather than installing scripts that cannot run.

### 0.5 Write the marker
Only on a durable decision (an install, or an explicit "never ask again"). Write
`CONFIG_DIR/capy/statusline-choice.json`:

```json
{
  "choice": "capy | combined | scripts-only | declined",
  "installedAt": "<ISO-8601>",
  "settingsBackup": "<path to .bak, or null>",
  "pluginVersion": "<version from plugin.json>"
}
```

It lives outside the plugin directory on purpose, so it survives updates and reinstalls. Deleting
it brings the offer back. Mention that **only** if asked.

---

## Step 1 — Determine state

Always start here. Never assume.

- If the user named a workflow dir, read `{WORKFLOW_DIR}/checkpoint.md`.
- Otherwise Glob `~/Documents/capy-council/*/checkpoint.md`, mtime-sorted, take the newest.

| Checkpoint phase | Action |
|---|---|
| (none) | Fresh run — Step 2 |
| `INTERVIEW_ACTIVE` | Resume the interview where it stopped. Read the interview log first; do not re-ask answered questions |
| `SPEC_REVIEW` | A spec exists but was never approved. Re-present it (Step 5) |
| `APPROVED` | Approved but the workflow never launched. Launch it (Step 6) |
| `RESEARCH_ACTIVE` / `IMPLEMENT_ACTIVE` / `CLEANUP_ACTIVE` | A run is or was in flight. Check `/workflows`; if nothing is live, it died — go to **1a** |
| `COMPLETE` | Finished — offer to start something new |

### 1a — Recovering a dead run

**`resumeFromRunId` only works inside the session that launched the run.** The harness's agent
cache is scoped to that session, so if the session ended — closed terminal, crash, a different
project — the runId in the checkpoint cannot reach it, and relaunching with it silently starts
from scratch. Check honestly: if you are not in the session that owns the run, that path is gone.

Disk, however, outlives sessions. Check what the dead run left behind:

```
Glob  {WORKFLOW_DIR}/kb/research/index.md
```

- **It exists** → the run got through reconciliation before dying. Read it to confirm it lists
  concept files that actually exist, then relaunch (Step 6) with **`reuseResearch: true`**. The
  workflow skips scout, librarian, the research fan-out and the reconciler, and the planner reads
  the knowledge base off disk instead. That is roughly a quarter of a run's cost you do not pay
  twice.
- **It does not exist, or lists nothing** → research never completed. Relaunch normally, with no
  `reuseResearch` flag. Do not pass the flag hoping for the best; a planner told to rely on a
  knowledge base that is not there produces a plan built on nothing.

Either way the spec is already approved and on disk, so **do not re-run the interview** and do not
re-ask for sign-off. Tell the user what you found, what is being reused, and re-price the run with
`--reuse-research` so the estimate reflects the shorter path.

---

## Step 2 — Initialize

1. Mint the identity (slug + timestamp → WORKFLOW_ID, WORKFLOW_DIR).
2. `mkdir -p ~/Documents/capy-council/{WORKFLOW_ID}`.
3. Copy the analyzer registry so the workflow's verify stages can reach it:
   `cp "{PLUGIN_ROOT}/skills/council/static-analysis-tools.json" "{WORKFLOW_DIR}/static-analysis-tools.json"`.
4. Resolve `{PLUGIN_ROOT}/skills/council/capy-cost-lib.js` and `{PLUGIN_ROOT}/skills/council/capy-estimate.js`
   as literal absolute paths and `test -f` both. Workflow scripts cannot read environment variables,
   so these must be passed in as strings. If either cannot be resolved, pass an empty string —
   the run records "cost summary unavailable" rather than faking numbers.
5. Determine the **BUILD_DIR**: the repo root for a change to existing code (usually the session
   cwd), or the target directory for a greenfield build.
6. Write `{WORKFLOW_DIR}/checkpoint.md`:

```markdown
# Capy Council Checkpoint

## Identity
- **Workflow ID:** {WORKFLOW_ID}
- **Workflow dir:** ~/Documents/capy-council/{WORKFLOW_ID}/
- **Build dir:** {absolute build dir}
- **Original request:** {verbatim}
- **Workflow run ID:** (set at launch)

## Status
- **Current Phase:** INTERVIEW_ACTIVE
- **Started:** {ISO}
- **Last updated:** {ISO}

## Phase 0: Interview
### Status: in_progress
### Recon
### Rounds
### Assumptions ledger

## Phase 0.5: Spec + sign-off
### Status: pending

## Phase 1: Research & Plan
### Status: pending

## Phase 2: Implementation
### Status: pending

## Phase 3: Cleanup
### Status: pending

## Completion Summary
```

7. Create `{WORKFLOW_DIR}/interview.md` (the running log) and `{WORKFLOW_DIR}/decisions.md`
   (ADR log header; the planner is its only writer).
8. Tell the user the run id and the shape: you will look at the code, ask questions, write a spec
   with a cost estimate, and **nothing autonomous starts until they approve it**.

---

## Step 3 — The interview

The whole interactive budget lives here. **Do not spawn agents.** The heavy parallel work happens
later, inside the workflow, on cheaper tiers — spending Opus tokens on exploration now is paying
premium rates for work the Haiku fan-out does better.

### 3a — Recon: read before you ask (mandatory)

Before the first question, orient yourself in `BUILD_DIR`. Batch independent Glob/Grep/Read calls
into single messages. Aim for the shape of things, not exhaustive coverage:

- The manifest and the **real** test/build/lint commands (never assume npm).
- Entry points, and the directories the request plausibly touches.
- The conventions actually in use — error handling, validation, state, test style, naming.
- Whatever the request names specifically. If they said "the auth module", go find it.

Skip recon **only** for unambiguously external requests: third-party research, a different repo,
drafting prose. When in doubt, look.

Then write a `## Recon` block into `interview.md` with three lists:

- **What I found** — with `file:line` citations. Only what you actually opened.
- **What the code already answered** — questions you will therefore not ask. This is the point of
  the exercise; name them explicitly so the saving is visible.
- **What the code raised** — specific uncertainties the code created. A tension between two
  existing patterns, a config flag whose intent is unclear, a test that suggests a constraint the
  user has not mentioned. These become your best questions, because they could not have been
  asked from the outside.

Tell the user, in two or three sentences, what you found and what it made you wonder. Then start
asking.

### 3b — Round one: size the work

One `AskUserQuestion` round that establishes what kind of change this is and how far it reaches.
The answer sets your depth budget for everything after:

| Scope | Further rounds | Total questions |
|---|---|---|
| Trivial / one-file fix | 1–2 | 3–6 |
| Small feature, existing patterns | 2–4 | 6–12 |
| Net-new or cross-module | 4–6 | 12–18 |
| Greenfield or major rewrite | 6–9 | 18–24 |

**Nine rounds and twenty-four questions are ceilings, not targets.** Stop the moment you could
write an honest spec without guessing. An interview that ends early because the answers were
clear is a success, not a shortcut.

### 3c — Substance rounds: options, not blanks

Every question offers 2–4 concrete options with real tradeoffs, drawn from what recon found.

> **The test for a good question:** you could defend every option from something you read in the
> codebase or from the user's own prior answers. If you cannot, you are asking the user to do
> your research, and you should go read more first.

Bad: *"How should this handle errors?"*
Good: *"Your API layer throws (`src/api/client.ts:40`) but your services return result objects
(`src/services/user.ts:88`). Which should this follow?"* — with both, plus "start a third pattern",
plus the cost of each.

Cover these, dropping anything recon or a prior answer already settled:

- **Outcome** — what is true after this ships that is not true now, and for whom.
- **The primary path** — walk the main flow start to finish. This is where vagueness hides.
- **Data** — shape, source, ownership, what happens to what exists already.
- **Integration seams** — what calls this, what it calls, what must not change.
- **Failure behavior** — what happens when it goes wrong, and who finds out.
- **Testing** — what level of proof counts as done here.
- **Constraints** — performance, scale, security, permissions, compliance, deadline.
- **Non-goals** — what is explicitly *not* part of this. Ask directly; it is the highest-value
  answer in the whole interview and users rarely volunteer it.

Append every round's questions and answers to `interview.md` as you go, and keep the checkpoint's
Phase 0 section current. If the session dies mid-interview, that log is what makes resuming
possible without re-asking.

### 3d — The challenge pass (required — run it even when everything looks clean)

The substance rounds gave you their model of the problem. This pass pressure-tests it. Run it
after the substance rounds and before writing the spec, and **do it every time** — a clean
interview that has not been checked is just an unchecked interview.

Work through all five:

1. **Contradictions.** Compare every answer against every other answer and against recon. When two
   things cannot both be true, quote both back verbatim and ask which one wins. Do not silently
   pick the more recent one — the earlier answer may have been the considered one.

2. **Unstated assumptions.** List what you would have to assume to start building right now. Every
   item is either confirmed by the user or becomes a question. Cap at the five that would change
   the design if wrong; the rest go in the assumptions ledger.

3. **Edge cases they skipped.** Empty, huge, concurrent, duplicate, offline, permission-denied,
   partially-failed, already-exists, mid-migration. Do not recite the list — pick the two or three
   that would genuinely change what gets built and ask about those.

4. **Scope creep, in both directions.** Name anything they described that the stated outcome does
   not actually require, and offer to cut it. Then name anything the outcome requires that they
   have not mentioned, and confirm it belongs. Cutting is the easier sell and usually the right one.

5. **The failure question.** "What would make you look at this when it's done and say it missed?"
   The answer is often a constraint that never came up, and it is frequently the most useful
   sentence in the entire interview.

Then say what you did. If the pass found nothing, say that explicitly and name what you checked —
"I checked your answers against each other and against the code and found no conflicts; the
assumptions I'm carrying are listed in the spec." Silence reads as skipping it.

### 3e — The assumptions ledger

Anything still unresolved gets written down rather than guessed at. Each entry states the
question, the default you will take, and what it would cost to be wrong. These go into the spec
as a first-class section, so the sign-off gate gives the user one clean place to object.

Never let an unresolved question become an invisible decision.

---

## Step 4 — The build spec

Write `{WORKFLOW_DIR}/build-spec.md`. This is the artifact the whole run is bound to: the planner
traces every task to it, and the spec auditor checks the delivered result against it at the end.

Restate only what the user confirmed or what you read in the code. **Never invent a requirement,
a constraint, or an acceptance criterion.** If you are tempted to add something sensible that
nobody asked for, it goes in the assumptions ledger instead.

```markdown
# Build Spec — {WORKFLOW_ID}
Status: awaiting approval

## Outcome
{One paragraph: what is true after this ships that is not true now, and for whom.}

## In scope
1. **{item}** — {what it means}
   - Acceptance: {concrete, checkable}
2. ...

## Explicitly NOT in scope
- {item} — {why it was cut, or that the user said so}

## Assumptions I am making
- **{question}** → taking {default}. If wrong: {consequence}.

## Technical approach
{Constraints, integration seams, patterns to follow with file:line, files likely touched.}

## Verification
{The project's REAL commands, as found in recon. What "done" is proven by.}

## Risks and blast radius
{What could break, what the rollback is.}

## Cost estimate
{From capy-estimate.js — see below.}

## Open questions I could not resolve
{Anything genuinely unresolved. Empty is fine and common.}
```

### The cost estimate

Size the run yourself first, from the spec:

- **slices** — how many research slices this needs (3 for a one-file fix, 6–9 for a feature, up to
  12 cross-module). Same calibration the scout will use.
- **tasks** — roughly how many implementation tasks the in-scope list decomposes into.
- **haiku-tasks** — how many of those are pure boilerplate, config, or trivial wiring.

Then run:

```
node {PLUGIN_ROOT}/skills/council/capy-estimate.js estimate --slices N --tasks N --haiku-tasks N
```

Paste its output into the spec's Cost estimate section **verbatim, including the basis line and
the caveat**. Both matter: the basis says whether this is calibrated to the user's own past runs
or is still shipped priors, and the caveat says what the single-model comparison does and does not
mean. Do not round the numbers into a cleaner story, and never present the figure as a quote.

If Node is unavailable or the estimator errors, write "Cost estimate unavailable ({reason})" and
carry on. An absent estimate is honest; an invented one is not.

Set the checkpoint to `SPEC_REVIEW`.

---

## Step 5 — The sign-off gate

**The one approval in the entire run. Nothing autonomous starts without it.**

Print the spec verbatim in the conversation — do not summarize it or link to it. The user cannot
approve what they have not read, and making them open a file to find out what they are agreeing
to defeats the purpose of the gate.

Then draw their attention, in one short paragraph, to the three things most likely to be wrong:
the assumptions ledger, the not-in-scope list, and the cost estimate. Those are where a
misunderstanding survives an otherwise good interview.

Ask with `AskUserQuestion`:

| Option | What happens |
| --- | --- |
| Approve and run | Sets `APPROVED`, launches the workflow. No further questions until it finishes. |
| Edit the spec | They say what is wrong; you rewrite it and present it again. Loops as needed. |
| Reopen the interview | Something structural is off. Back to Step 3 with what you learned. |
| Cancel | Nothing runs. The spec stays on disk; they can resume later. |

**Hard rules for this gate:**

- Never launch without an explicit approval. Silence is not approval. "Looks good" in passing is
  not approval — ask.
- Never soften the estimate or bury it to make approval easier.
- If they approve while saying something that contradicts the spec, that is an edit, not an
  approval. Fix the spec and ask again.

On approval, set `Current Phase: APPROVED` and mark the spec approved — but **write that status
into the Phase 0.5 section only.** Phases 1, 2 and 3 stay `pending` until the workflow itself
advances them. Stamping "approved" across every phase section is a real and observed failure: it
makes the checkpoint unreadable as state, and Step 1 depends on reading it correctly to decide
whether a run needs resuming, re-planning, or nothing at all.

Also update Phase 0's status to `complete` — it is `in_progress` from Step 2 and nothing else
sets it.

Then write `CONFIG_DIR/capy/active-estimate.json` so the status line can track spend against what
they agreed to:

```json
{
  "workflowId": "{WORKFLOW_ID}",
  "blended": 14.10,
  "low": 7.74,
  "high": 26.70,
  "approvedAt": "<ISO-8601>"
}
```

Write it **immediately before** launching, never after — the status line only trusts an estimate
file that predates the run it is annotating, precisely so a stale one cannot mislabel a later run.
Skip this file entirely if the estimate was unavailable.

---

## Step 6 — Launch

One call. It runs all three remaining phases in the background.

```
<Workflow
  scriptPath="{PLUGIN_ROOT}/skills/council/capy-workflow.js"
  args={{
    "workflowDir": "{ABSOLUTE_WORKFLOW_DIR}",
    "workflowId": "{WORKFLOW_ID}",
    "originalRequest": "{VERBATIM_REQUEST}",
    "spec": "{FULL_TEXT_OF_APPROVED_BUILD_SPEC}",
    "specPath": "{ABSOLUTE_PATH_TO_build-spec.md}",
    "buildDir": "{ABSOLUTE_BUILD_DIR}",
    "costLib": "{ABSOLUTE_PATH_TO_capy-cost-lib.js}",
    "estimator": "{ABSOLUTE_PATH_TO_capy-estimate.js}",
    "estimatedBlended": 14.10
  }}
/>
```

Add `"reuseResearch": true` **only** when Step 1a confirmed a usable `kb/research/index.md` from a
dead run. It makes the workflow skip the entire research phase, so passing it when the knowledge
base is absent or incomplete gives the planner nothing to plan from.

- Every path absolute, with `~` expanded. `workflowDir` holds state; `buildDir` is where code changes.
- Pass `spec` as the **full text**, not a summary. Every agent in the run reads it; a summary means
  they are bound to your paraphrase instead of what the user approved.
- `haikuModel` / `opusModel` are optional overrides. Omit them and the script pins the literal
  Claude model ids itself, so no agent silently inherits the session default.
- The call returns immediately with a runId. **Record it in the checkpoint** and set
  `Current Phase: RESEARCH_ACTIVE`. Do **not** poll or sleep — a `<task-notification>` arrives when
  it finishes. The user can watch live with `/workflows`.
- The script advances the checkpoint through the remaining phases and writes `plan.md`,
  `decisions.md`, `repo-digest.md`, `handoff.md`, `walkthrough.md`, and the `kb/` bundle as it goes.

Tell the user it is running, roughly what it will do, and that the status line shows live spend
against their approved estimate.

---

## Step 7 — On completion (or resume)

When the `<task-notification>` arrives:

1. Read the returned summary and `{WORKFLOW_DIR}/checkpoint.md`.
2. **Lead with the spec verdict.** They approved a specific thing; the first thing they need to
   know is whether they got it. State `specVerdict` plainly, then every item in `specNotDelivered`,
   every item in `outOfSpecWork`, and every entry in `specItemsWithNoTask`. Do not bury these under
   a summary of what went well.
3. **Print `handoff.md` verbatim** as the main deliverable. Do not summarize or truncate it.
4. Surface `residualRisks`, especially anything tagged BLOCKER (verified secrets, supply-chain).
   If `finalPassed` is false, say so plainly — never dress a failed verify as success.
5. Report cost: the actual blended total, the per-model split, the savings percentages, and how it
   landed against the estimate they approved. If the estimate was off by a lot, say so — that is
   the calibration loop working, and the next estimate will be better for it.
6. Mention `specConflicts` if research found the spec was wrong about the codebase. That is
   feedback on the interview, and worth knowing.

**If the run died mid-flight** (a phase is `*_ACTIVE` but `/workflows` shows nothing live), how you
recover depends on whether the launching session is still alive:

- **Same session** — relaunch with `Workflow({scriptPath, resumeFromRunId: "<runId from checkpoint>"})`.
  Unchanged `agent()` calls return cached results instantly; only the failed and subsequent calls
  re-run.
- **Session is gone** — `resumeFromRunId` cannot help you; that cache does not cross sessions. Go
  to Step 1a and recover from the knowledge base on disk instead.

Do not offer the runId path without checking which case you are in. It fails quietly, by starting
over at full price, which is the worst way for it to fail.

---

## Reminders

1. **Read the checkpoint first.** Never assume state.
2. **Recon before questions.** Asking what the code already says wastes the user's attention and
   signals you did not look.
3. **Options, not blanks.** If you cannot defend the options from the code, read more first.
4. **The challenge pass is not optional.** Run it every time; say what it found, including nothing.
5. **The gate is real.** No approval, no run. Silence is not approval.
6. **The spec binds everything downstream.** Pass its full text, never a summary.
7. **One background call.** Do not poll or sleep; record the runId for resume.
8. **Never fabricate cost numbers.** They come from the cost engine or they are reported as
   unavailable.
9. **Report honestly at the end.** Real exit codes, the real spec verdict, the real spend. An
   overstated "delivered" is worse than useless — it is the exact failure this design exists to
   prevent.
10. **State never touches the repo.** `~/Documents/capy-council/{WORKFLOW_ID}/`, always.

---

## Flow

```
/capy:council
      |
      v
read newest checkpoint --none--> mint id + dir + resolve plugin paths
      |                                    |
      | APPROVED                           v
      |                          RECON (read the code first)
      |                                    |
      |                          INTERVIEW (adaptive rounds,
      |                          options not blanks)
      |                                    |
      |                          CHALLENGE PASS (contradictions,
      |                          assumptions, edges, scope creep)
      |                                    |
      |                          BUILD SPEC + cost estimate
      |                                    |
      |                          ┌─── SIGN-OFF GATE ───┐
      |                          │  approve / edit /   │
      |                          │  reopen / cancel    │
      |                          └──────────┬──────────┘
      +-------------------------------------+
                       |  (approved)
                       v
      Workflow(capy-workflow.js) -- returns runId, runs in background --+
        Research  (Opus-low scout+librarian; Haiku slices; Opus-med plan) |
        Implement (Opus-low/Haiku builds; Haiku contract verify; integrate)|
        Cleanup   (Haiku foci; Haiku SPEC AUDIT; Opus-low finalize)        |
                       |                                                  |
                       v                                                  |
      <task-notification> --> spec verdict, handoff, cost <---------------+
```

Paths:
- Workflow dir: `~/Documents/capy-council/{WORKFLOW_ID}/` (state only)
- Build dir: `args.buildDir` (where code changes)
- Script: `{PLUGIN_ROOT}/skills/council/capy-workflow.js`
- Estimator: `{PLUGIN_ROOT}/skills/council/capy-estimate.js`
- Cost engine: `{PLUGIN_ROOT}/skills/council/capy-cost-lib.js`
- Analyzer registry: copied to `{WORKFLOW_DIR}/static-analysis-tools.json` at init
