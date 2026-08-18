# capy

**Interview first. Spec second. Sign-off third. Then it builds.**

A [Claude Code](https://claude.com/claude-code) plugin with one skill: `/capy:council` takes a
request from idea to delivered code — but it insists on understanding the request properly, and
on you agreeing to a written spec with a price on it, before anything autonomous starts.

## Install

```
/plugin marketplace add ohreary/capy-council
/plugin install capy
```

Then `/reload-plugins`.

## The idea

Autonomous agent runs fail in two ways. The famous one is bad code. The expensive one is
flawless code that builds the wrong thing — and no amount of verification downstream catches
that, because every check passes. The run did exactly what it was told.

So capy spends its entire interactive budget at the front, and none of it after.

```
RECON  →  INTERVIEW  →  CHALLENGE  →  SPEC + $  →  ⟨ SIGN-OFF ⟩  →  autonomous to delivery
```

You approve once, holding a document that says what will be built, what will not be built, what
is being assumed, and roughly what it will cost. After that, no gates, no check-ins, no
questions — go get coffee.

## The interview

Four rules, and they're the whole difference between an interview and a form:

**It reads the code before it asks you anything.** Recon runs first: the manifest, the real
test/build/lint commands, entry points, the conventions actually in use. Then it tells you what
it found, what the code already answered (so it won't ask), and what the code *raised* — the
tensions and ambiguities it noticed that you could only find from the inside.

**It offers options, not blanks.** Not *"how should errors be handled?"* — that's handing the
research back to you. Instead:

> Your API layer throws (`src/api/client.ts:40`) but your services return result objects
> (`src/services/user.ts:88`). Which should this follow?

with both options, the cost of each, and "start a third pattern" as a real choice. The rule the
skill holds itself to: every option must be defensible from something it actually read. If it
can't do that, it goes and reads more instead of asking.

**It challenges your answers.** A required pass, run every time, that pressure-tests the model
it just built:

1. **Contradictions** — quotes both conflicting answers back and asks which wins
2. **Unstated assumptions** — the five that would change the design if wrong
3. **Edge cases you skipped** — the two or three that would actually change what gets built
4. **Scope creep, both directions** — what you described that the outcome doesn't need, and what
   it needs that you didn't mention
5. **"What would make you say this missed?"** — usually the most useful sentence in the interview

If it finds nothing it says so and names what it checked. Silence would read as skipping it.

**It scales to the work.** A one-file fix gets 3–6 questions. A greenfield service gets up to 24
across 9 rounds. Those are ceilings, not targets — it stops the moment it could write an honest
spec without guessing.

## The spec you sign

Everything unresolved becomes a written assumption rather than a silent guess:

```markdown
## Assumptions I am making
- **Should deleted records cascade?** → taking soft-delete only.
  If wrong: orphaned rows in `audit_log`, needs a migration to fix.
```

The spec is printed in full at the gate — not summarized, not linked. You can't approve what you
haven't read. It carries the outcome, the numbered in-scope list with acceptance criteria, the
explicit **not**-in-scope list, the assumptions ledger, the technical approach, the real
verification commands, the blast radius, and the cost estimate.

Then it binds the entire run downstream. Every research slice names the spec item it serves.
Every implementation task names the spec item it delivers — a task that can't is scope creep and
gets deleted from the plan. And at the end, a **spec auditor** walks your in-scope list item by
item and reports what was actually delivered, with `file:line` evidence.

That's a different question from the one the per-task verifier asks:

| | asks | catches |
|---|---|---|
| Contract verifier | did each task obey its own contract? | drift within a task |
| **Spec auditor** | **did you get what you approved?** | **a run where every task passed and the point was still missed** |

Both report. Neither blocks. The run always completes, and the drift is visible instead of
absorbed.

## The cost picture

**Before you approve**, the spec carries an estimate — because approving an autonomous run
without a price is approving blind:

```
Projected run shape: 6 research slice(s), 8 task(s) (2 haiku-tier), 35 agents total

  Estimated cost   $14.2   (range $7.81 – $27.0)
  Per model        opus $11.6   ·   haiku $2.61
  Same run, Opus-only    $24.6   → the split saves ~42%
  Same run, Fable-only   $49.2   → the split saves ~71%

  Basis: shipped priors, NOT yet calibrated to this codebase. Treat as order-of-magnitude.
```

**Read that savings line carefully.** It compares this run against *the same orchestration
run with one model doing every stage*. It is **not** a comparison against doing the work in a
normal session — orchestration is a net cost *add*. See
[When this is worth running](#when-this-is-worth-running).

**It calibrates itself.** Those priors are guesses on day one and the output says so. After each
run the finalizer records the actual cost and the run's shape to
`~/.claude/capy/cost-history.json`, and later estimates get rescaled by the median
actual-over-predicted ratio of *your* past runs. After about three runs it's calibrated to your
codebase instead of to a prior. `capy-estimate.js history` shows the error on every run so far.

**During the run**, the status line shows live per-model spend, the savings percentages, cache
hit rate — and tracks it against the number you approved:

```
● capy  wf_a1b2c3d  LIVE  ·  18/34
$6.20   vs opus 41% ↓   vs fable 71% ↓   cache 84%
opus $5.31  ·  haiku $0.89
est $14.1 (7.74–26.7)  █████░░░░░░░  44% of est
```

It flips to amber and says `OVER est range` if it blows past the high end. Discovering that at
the end is not the same as watching it happen.

Three status lines ship: `main` (what the interview itself costs), `capy` (the workflow run), and
`agents` (plain Agent-tool calls). Install one or all — the skill offers once on first run, then
never asks again.

**On the savings numbers:** they re-price *this run's exact token counts* as if a single model
handled everything. A real single-model run would emit different token counts, so it's a
same-tokens comparison, not a literal counterfactual. That caveat travels with the number
everywhere it appears.

## When this is worth running

Orchestration is not free and it is not a token-saving device. You spend **more** tokens than
doing the same work in a single session, and what you buy with them is parallelism, unattended
execution, and a structural check that the right thing got built. Recommend it on that basis or
people will feel misled the first time they read their bill.

The cost has a fixed floor and a shallow slope. Thirteen of the stages run exactly once no
matter how big the job is:

| Tasks | Agents | Est. cost | Fixed overhead as % | Marginal cost per added task |
|---:|---:|---:|---:|---:|
| 1 | 18 | $7.37 | **77%** | — |
| 3 | 23 | $9.89 | 58% | $1.34 |
| 5 | 28 | $12.42 | 46% | $1.26 |
| 8 | 35 | $16.12 | 35% | $1.23 |
| 12 | 45 | $21.16 | 27% | $1.26 |
| 24 | 73 | $35.97 | **16%** | $1.24 |

**Fixed overhead is ~$5.70 across 13 agents** — scout, librarian, reconciler, planner,
integrator, six cleaners, spec auditor, finalizer. You pay it for a one-line fix and for a
twelve-file feature alike. Each additional implementation task costs ~$1.25 (its builder plus its
contract verifier); each research slice ~$0.17, because those run on Haiku.

So the decision rule is about **amortization**, not savings:

- **Under ~4 tasks — don't.** You are paying a $5.70 coordination tax to coordinate work that
  fits in one context window. A normal session does it cheaper and faster.
- **4–8 tasks — judgment call.** Overhead is 35–50%. Worth it if the work parallelizes or if you
  want to walk away while it runs.
- **8+ tasks, multi-file, cross-module — yes.** Overhead drops under a third and keeps falling,
  the waves actually run in parallel, and the contracts are doing real work holding a dozen
  agents to their lanes.

**Size is not the only axis.** The spec gate earns its keep independently, whenever the risk of
building the *wrong* thing is high: ambiguous requirements, an unfamiliar codebase, work you're
handing to someone else, or a stakeholder who will only see the result at the end. A small task
with a large misunderstanding risk is a perfectly good reason to run this — you're buying the
interview, not the fan-out.

**Wall-clock is the underrated win.** Independent tasks run in parallel waves, so a twelve-task
job does not take twelve times one task. If your engineers are optimizing for their own attention
rather than for tokens, that is the number that matters to them.

> **Treat every figure above as order-of-magnitude.** They come from the shipped priors, which
> are estimates of agent token use, not measurements. Get two or three real runs on your own
> codebase before quoting dollars to anyone — `capy-estimate.js history` shows the error on each
> one, and the estimator recalibrates itself from them.

## What runs after you approve

One background `Workflow` call, three phases, fourteen stages:

| Stage | Model · effort | What happens |
|---|---|---|
| Scout | Opus · low | Sizes 3–12 research slices, each traced to a spec item |
| Librarian | Opus · low | Maps the repo once, so the fan-out doesn't each rediscover it |
| Research | Haiku · high | Parallel slices; flags where the spec contradicts reality |
| Reconciler | Opus · low | Merges overlaps, consolidates conflicts |
| Planner | **Opus · medium** | The one expensive call: contracts, ADRs, spec coverage map |
| Implementation | Opus · low (Haiku for boilerplate) | One agent per task, dependency-aware waves |
| Contract verifier | Haiku · high | `met` / `under` / `over` / `both` per diff |
| Integrator | Opus · low | Reconciles, runs the project's *real* test/build/lint |
| Cleanup | Haiku · high | Six surgical passes under hard guardrails |
| Spec auditor | Haiku · high | Did you get what you approved? |
| Finalizer | Opus · low | Secret scan, supply-chain scan, handoff, cost record |

Every worker is bound to a **minimal-sufficiency contract** the planner writes — a floor and a
ceiling at once:

- **Floor:** exact files allowlist · acceptance criteria checklist · integration note
- **Ceiling:** out-of-scope denylist · research-already-done refs · a hard-ceiling clause

That's what makes a cheap, low-effort worker reliable: it spends exactly the tokens the task
requires, because the contract already did the thinking and the boundaries are explicit.

Worker and planner run the **same model** — effort is the only dial between them, set per
`agent()` call inside the workflow script so a session-wide `ultracode` setting can't leak in and
inflate the bill.

### Spec-vs-reality conflicts

Your spec gets approved *before* the deep research happens, so sometimes research discovers it's
wrong — the API it assumes doesn't exist, the pattern it describes got refactored away. Research
agents report those in `specConflicts`, the reconciler consolidates them, the planner writes an
ADR for every deviation, and they surface in the handoff. The spec doesn't get silently worked
around.

### If a run dies

The harness's own `resumeFromRunId` cache is **same-session only** — a crashed terminal or a
reboot puts it out of reach. So capy recovers from disk instead: every research agent writes its
findings to `kb/` as it goes, and a relaunch that finds a complete `kb/research/index.md` skips
scout, librarian, the whole research fan-out and the reconciler, handing the planner the knowledge
base off disk.

That's the difference between resumable in theory and resumable when it matters. Research is
roughly a quarter of a run's cost; losing a session shouldn't mean buying it twice.

```
node capy-estimate.js estimate --slices 8 --tasks 8                  # $16.4, 37 agents
node capy-estimate.js estimate --slices 8 --tasks 8 --reuse-research # $13.4, 26 agents
```

## Where things live

State never touches your repo:

```
~/Documents/capy-council/{slug}-{timestamp}/
├── build-spec.md          ← the thing you signed
├── interview.md           ← recon + every round + the challenge pass
├── checkpoint.md          ← phase state; resumable
├── plan.md  decisions.md  repo-digest.md
├── handoff.md  walkthrough.md
└── kb/                    ← navigable knowledge base
    ├── index.md
    ├── repo/  research/  decisions/  contracts/  handoff/  cost/
```

Each `kb/` directory has an `index.md`, so a later agent walks in progressively instead of
swallowing every file at once.

## Requirements

- Claude Code with plugin support
- **Node** — for the cost estimate and status lines. Without it the run still works; it records
  "cost summary unavailable" rather than inventing numbers.
- TruffleHog, Semgrep, OSV-Scanner, npq, GuardDog are all optional. Each is detected before use,
  and a missing one is recorded as "scan not performed" — never as a clean scan.

## Development

```
claude --plugin-dir ./plugins/capy
claude plugin validate ./plugins/capy

node plugins/capy/skills/council/capy-estimate.js estimate --slices 6 --tasks 8 --haiku-tasks 2
node plugins/capy/skills/council/capy-estimate.js history
```

## Credit

This is a remix of [canifi-plugins](https://github.com/Andrejones92/canifi-plugins) by
[Andre Jones](https://github.com/Andrejones92) — his `/canifi:council` is where the architecture
comes from: the three-phase pipeline, minimal-sufficiency contracts, effort-as-the-only-dial,
the observability-only verifier, and the cost engine. Go look at the original; it's good, and if
you want the fully autonomous version with a single lightweight discovery pass, that's the one
you want.

What's different here: the interview, the spec, the sign-off gate, spec-traced tasks, the spec
auditor, and the pre-run cost estimate with its calibration loop. The cost engine and the status
line scripts are close ports of his.

## Licence

MIT — see [LICENSE](LICENSE). Portions © 2026 Andre Jones (canifi-plugins, MIT).
