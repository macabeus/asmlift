---
description: Bump the pinned m2c baseline, rerun the benchmark, attribute every moved row, and review upstream commits for portable ideas
argument-hint: [target-m2c-commit] (default: upstream master HEAD)
---

**Before anything else, check that this copy is current.** A slash command is loaded from the checkout
the session started in, which is routinely behind `origin/main`, so the text you are reading may be a
stale version of this command. In that checkout, run `git fetch -q origin`. If it fails, run it once
more; if it fails again, the check did not run: tell the user before going on. Then run:

```
git diff --quiet origin/main -- .claude/commands/update-m2c.md
```

- **Exit 0:** this copy is `origin/main`'s. Go on.
- **Exit 1, and `git diff --quiet "$(git merge-base HEAD origin/main)" -- .claude/commands/update-m2c.md` exits 1
  too:** the checkout carries its own edits to this file, committed or not. Ask the user which copy
  to follow.
- **Exit 1 otherwise:** the checkout is behind. Stop reading this copy and follow
  `git show origin/main:.claude/commands/update-m2c.md` instead.
- **Any other exit:** the check did not run (no remote, not a repository). Tell the user before going
  on.

Update the benchmark's pinned m2c to **$1** (if empty: latest upstream master). This is a
*measurement + intelligence* task, not just a version bump: every row that moves must be attributed
to a specific upstream commit, and the commit range must be mined for ideas asmlift can port.

Key facts about the setup (verified 2026-08-05):

- The ONE pin is `apps/benchmark/M2C_COMMIT` (plain text, full sha + trailing newline). It is
  enforced at run start by `assertM2cPinned()` against the live checkout — the pin file and the
  checkout must move together or `pnpm bench run` refuses to start.
- The checkout lives at the sibling dir `../m2c` (override: `ASMLIFT_M2C_DIR`). m2c is invoked as
  plain `python3 m2c.py …` — no Docker, no venv.
- The harness caches m2c results keyed by the m2c commit (`apps/benchmark/src/cache.ts`), so after
  a bump all rows recompute m2c automatically while reference builds stay cached. What a full run
  costs is [`docs/bench-cost.md`](../../docs/bench-cost.md) §1.
- asmlift's own column is never cached and must come out **byte-identical** — if any asmlift
  outcome moves, something is wrong with the run, not with m2c; stop and investigate.

## Phase 1 — Bump and rerun

1. `git ls-remote https://github.com/matt-kempster/m2c.git HEAD` for the target sha (or use `$1`).
   Read the current pin; record the range `OLD..NEW` and `git log --oneline OLD..NEW` in the m2c
   checkout after `git fetch origin`.
2. **Snapshot first**: copy the artifact (`apps/benchmark/results/index.json` + `projects/`) to the
   scratchpad as `results-old/` *before* anything reruns. The whole row-diff analysis depends on it. Snapshot
   the working tree's files, but check they are the committed ones: after any local `bench run` the
   "before" side is not what main published. `pnpm bench baseline <sym>` reads a single row straight
   from `origin/main`, and [`docs/baseline-freshness.md`](../../docs/baseline-freshness.md) is the
   rule for which of two numbers wins.
3. Write the new sha to `apps/benchmark/M2C_COMMIT`; `git -C ../m2c checkout <NEW>`. **`pnpm bench in-flight`
   first**: exit 1 means a bench is measuring this worktree, and any save — this file included —
   stamps its whole run dirty, stickily. Wait until it exits 0.
4. Smoke-test the new m2c under the local Python before the full run: `python3 m2c.py --help`
   (upstream occasionally breaks on newer Pythons; catch it in 2 seconds, not mid-run).
5. `pnpm bench run` (background it), then `pnpm bench merge` — `run` only writes the per-tier
   files; `merge` produces the artifact (`results/index.json` + one `results/projects/<project>.json`
   per project) and republishes the web data. Both steps are required.
   What that costs, how to background and wait on it, and why you never kill one you have not
   proven hung: [`docs/bench-cost.md`](../../docs/bench-cost.md), dated — never quote a bench
   timing from memory. The laws every number here is held to are
   [`docs/measurement-discipline.md`](../../docs/measurement-discipline.md).
   While that run is in flight the tree is not yours to edit: `pnpm bench in-flight` before you
   touch a file, and if you edit anyway the run prints `[provenance] THE TREE WENT DIRTY MID-RUN`
   within ~2 s — that means it is already lost, so stop it rather than finish it.

## Phase 2 — Attribute every moved row

Diff old vs new artifact per row id, comparing THREE things for the m2c column: `outcome`,
`score`, and the full `source` **text**. The text diff is the honesty check — it tells you
which rows the upstream commits touched at all, and proves the rest of the range inert on the
dataset. Report the outcome-tally table (match/nonmatch/noncompile/declined/failed, old → new).

For each moved row:

1. Read the old and new m2c `source` side by side; identify the mechanism (e.g. a hard-failure
   message that disappeared).
2. Find the candidate commit: grep the m2c checkout for the error message / touched behavior,
   match against the commit list.
3. **Bisect-verify** — do not attribute on vibes. Dump the row's `targetAsm` from its project file
   (`apps/benchmark/results/projects/<project>.json`)
   to a scratch `.s` file, then in the m2c checkout run
   `python3 m2c.py -t <target> -f <sym> <file.s>` at `<commit>~1` and at `<commit>` and confirm
   the flip. Target strings: agbcc → `arm-gcc-c`; MIPS/PPC rows were fed *normalized* asm, so
   `targetAsm` works the same way. **Always `git checkout <NEW>` in the m2c dir afterwards** — a
   drifted checkout makes every later `pnpm bench run` fail the pin assert.
4. For each moved row also record asmlift's outcome on it — a row both tools decline is an open
   differential opportunity and belongs in the findings.

Distinguish honestly between "moved" (outcome/score changed) and "changed but equivalent" (text
churn, same classification). `failed → declined` is not a threat; a new m2c `match` is.

## Phase 3 — Review the commit range for portable ideas

m2c's architecture (per-arch `Arch` classes, asm/IR pattern rewrites over a flow graph) is very
different from asmlift's raising tower — port **ideas, never code**.

- Triage by relevance first: the benchmark is agbcc/ARM + ido & gcc2.7.2/MIPS + mwcc/PPC. Commits
  purely for other ISAs (e.g. the 2026 SH2/Saturn series) cannot move rows — skim them only for
  generalizable mechanisms, and say so explicitly rather than analyzing each.
- The generic files are where sleeper changes hide: `evaluate.py`, `translate.py`,
  `flow_graph.py`, `asm_file.py`, `ir_pattern.py`. An "sh2:"-titled commit that touches these can
  still affect our arches — read those hunks.
- For each potentially portable commit, classify: **worth porting** (name the asmlift module it
  would land in), **nice-to-have**, **already covered by asmlift**, or **not applicable** — with
  one sentence of why. Where a claim is checkable cheaply, check it (e.g. scan `targetAsm` across
  rows for the instruction shape a new m2c pattern matches — "zero bench rows have this shape" is
  a far stronger statement than "low priority").
- Watch for reverted experiments inside the range (a commit added then backed out): the lesson in
  the revert is often the most portable finding.

## Phase 4 — Write up, commit, push

1. Research doc at `research/m2c-bump-<shortsha>-<date>.md` with: the tally table, every moved row
   + verified attribution, the commit-by-commit portability review, and a ranked follow-up list
   for asmlift. `research/` is **gitignored — never cite its paths in the commit message or
   anything that leaves this machine.**
2. Commit `apps/benchmark/M2C_COMMIT`, the artifact (`git add -A apps/benchmark/results`: the index
   and every project file), and the republished `apps/web/src/data/summary.json` +
   `apps/web/src/pages/benchmark/data/` together,
   on the current branch. Message: headline numbers, what moved and the verified why, one line.
   Push.
3. Final report to the user: headline (moved or held), the moved rows with attribution, and the
   top portable ideas — lead with whatever changes what we build next.
