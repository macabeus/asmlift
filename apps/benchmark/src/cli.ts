// THE entry point: one argv parser, one subcommand dispatch. Every path the harness offers is a
// subcommand here — there are no other executable scripts.
//
//   pnpm bench run [--jobs N] [--tier synthetic|real|both] [--only s] [--project p]
//                  [--serial] [--toolchain id] [--no-lock] [--resume] [--detach]
//                                        # --resume continues the last fanned run that did not
//                                        # finish (same HEAD, same filters), measuring only the
//                                        # rows it had not; --detach runs it in the background,
//                                        # logging to results/run-<time>.log (docs/bench-cost.md §5)
//   pnpm bench in-flight                 # is a `bench run` measuring this worktree RIGHT NOW?
//                                        # exit 1 if so, naming the record, its pid, argv and age.
//                                        # Run it before ANY phase that edits the tree: the
//                                        # provenance sampler is sticky, so one mid-run save costs
//                                        # the whole run (see run/lock.ts)
//   pnpm bench repro <sym|id> [--out <dir>] [--tool asmlift|m2c] [--run]
//                                        # THE vehicle that reproduces one published row: writes
//                                        # the row's own generated script with this machine's
//                                        # paths filled in, under the gitignored .local/repro/,
//                                        # and with --run executes it and reports `[ranked]`
//   pnpm bench target <id> --out <dir>   # repro-script pre-step: target object + decomp.yaml
//   pnpm bench fan <row> [--show <variations>] [--enumerate] [--force] [--base <ref>] [--whole]
//   pnpm bench fan <sym> --asm <file.s> --toolchain <id>
//                                        # ONE row's whole candidate fan — every spelling's variations
//                                        # and score, not just the winner's — in the harness's own
//                                        # configuration; --show prints a candidate's SOURCE and
//                                        # --enumerate lists the fan without compiling anything;
//                                        # --base <ref> adds the fan multiplier vs that artifact
//                                        # (on a declined row, the count that LEFT), and --asm
//                                        # prices a .s that is not a row, no scoring. --toolchain
//                                        # belongs to --asm alone: a row names its own in its id.
//                                        # --whole compiles the rest of a fan the stillborn stop
//                                        # ended, whatever its size, and exits 0 only when the
//                                        # compiler refused all of it
//   pnpm bench sweep [--base <ref>|--base-dir <path>] [--tier t] [--only s] [--project p]
//                    [--map-modes harness,nomap] [--fan] [--force] [--repeat N]
//                    [--json <f>] [--compare <base.json> <head.json>] [--asm-dir <d> --toolchain <id>]
//                    [--dtk <dtk project root>] [--allow-unmeasured]
//                                        # THE CORPUS A/B: re-lift every row in this tree and in
//                                        # another one, map-ful and map-less, and print the rows
//                                        # whose emitted C (or enumerated fan, with --fan) differs.
//                                        # Compile-free: about a minute over 1,062 rows for ONE
//                                        # side and twice that for the --base A/B, against a full
//                                        # `bench run` (docs/bench-cost.md §1) — so it answers "did
//                                        # my branch change anything" many times per round, and
//                                        # scoped with --tier/--project it is seconds. --repeat asks
//                                        # the same question of this tree against ITSELF
//                                        # (determinism). Exit 1 when anything moved, like `diff`;
//                                        # exit 2 when a row could not be lifted here at all
//   pnpm bench gates --pass <id> [--only <row>] [--toolchain id]
//                                        # the per-id REFUSAL CENSUS of an l3/gates.ts table, off a
//                                        # real enumeration: which rule refused, how many times, in
//                                        # the harness's own configuration. Replaces the
//                                        # edit-instrument-revert loop for a tabled pass whose
//                                        # caller-side seam is reachable (`--pass` with no value
//                                        # lists them)
//   pnpm bench setup [--project p] [--build]
//                                        # materialize the BENCH-OWNED project checkouts
//                                        # (apps/benchmark/checkouts/: clone + baseroms + prepare;
//                                        # --build runs each project's full verified build) + fetch
//                                        # bench-owned toolchains; non-bench-owned checkouts are
//                                        # only reported, never touched
//   pnpm bench fidelity [--jobs N] [--project p] [--only s]
//                                        # pre-publish gate: re-run BOTH repro scripts, every function
//   pnpm bench merge                     # tiers → results/{index.json,projects/}, then publish
//   pnpm bench publish                   # re-stage the merged artifact into the web app
//   pnpm bench baseline <sym> [--base ref]
//                                        # the COMMITTED number for a row, plus whether anything
//                                        # since can have moved it — what a round opens with,
//                                        # instead of inheriting a brief's number
//   pnpm bench stale-check [--base ref]  # committed vs fresh results (measurement-level)
//   pnpm bench regression [--base ref]   # committed vs fresh MATCH gate: exit 1 on any lost match
//   pnpm bench diff [--base ref]         # committed vs fresh per-ROW, per-FIELD: exit 1 on any move
//                                        #   exit 2 = nothing compared (no run behind it)
//   pnpm bench smoke                     # one trivial fn through every available toolchain
//   pnpm bench verify <manifest.json>    # compile-check loop for authoring real manifests
//   pnpm bench vendor [--project p] [--symbols-only | --callee-bodies-only] [--objdump bin]
//                                        # freeze the real tier's preprocessed TUs (needs
//                                        # checkouts); --symbols-only rewrites just the ELF-derived
//                                        # symbol maps and the provider inputs they were derived
//                                        # with, --callee-bodies-only just the callee bodies
//                                        # read off the ELF (--objdump: the binary that reads them)
//   pnpm bench flags [--project p] [--only s] [--write] [--toolchain id]
//                                        # every real unit's flags derived from its project's build
//                                        # (needs checkouts): stored-flags status, unclassified words,
//                                        # and whether each row's target is the ROM's function
//
// `run` fans shard child processes by default (see run/orchestrate.ts); `--serial` runs
// in-process — the debugging path. A shard child is `run --tier <t> --claim <gen> --shard i/N`,
// which takes rows off the tier's queue (run/queue.ts); nobody types it.
import { type FunctionResult, moduleOf, resolveRow } from '@asmlift/bench-schema';
import { artifactLayoutIn, readArtifactDir } from '@asmlift/bench-schema/artifact-fs';
import {
  CACHE_MISMATCH_EXIT,
  MISMATCH_LOG,
  cacheMismatches,
  cacheMode,
  cacheSampleNote,
  cacheStats,
} from '@asmlift/cli/candcache';
import { loadedCodeArgv } from '@asmlift/cli/loaded-code';
import { shellJoinFlags } from '@asmlift/core/codegen-flags';
import { macroDefinesUsedBy } from '@asmlift/core/macros';
import { symbolMapToJson } from '@asmlift/core/symbols';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { projectObjdump } from './cases/callee-bodies-elf';
import { loadCompleteManifests, loadManifests, resolveProjectRoot } from './cases/manifests';
import { resolveProjectElf } from './cases/project-elf';
import { realCases } from './cases/real';
import { syntheticCases } from './cases/synthetic';
import { caseIdentity } from './cases/types';
import { resolveScoringPrelude, richestRung, scoringLadder } from './compile/real';
import { REPO_ROOT, RESULTS_DIR } from './config';
import { materializeScoringContext, writeScoreConfig } from './decomp-config';
import { merge } from './report/merge';
import { publish } from './report/publish';
import { type AdmissionRequest, PEAK_BYTES, admissionRefusal, runRequest } from './run/admission';
import { defaultJobs } from './run/default-jobs';
import { acquireBenchLock, benchLockStatus, concurrentSweepRefusal, readBenchLock, registerHeavyJob } from './run/lock';
import { type Tier, emptySelectionError, orchestrate, tierIsFiltered } from './run/orchestrate';
import { preflightRefusals, runIsWholeTier, runTakesTheBenchLock } from './run/preflight';
import { claimer, partPath, planCases, runDir, selectionHoldsBigFan } from './run/queue';
import { parseShard, runCases } from './run/runner';
import { smoke } from './run/smoke';
import { verify } from './run/verify';
import type { ToolchainId } from './toolchains';

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    jobs: { type: 'string' },
    tier: { type: 'string', default: 'both' },
    only: { type: 'string' },
    project: { type: 'string' },
    toolchain: { type: 'string' },
    shard: { type: 'string' },
    serial: { type: 'boolean', default: false },
    // run only: the sanctioned way past the concurrent-run refusal (run/lock.ts). It skips the
    // verdict AND the record, so this run is invisible to the next one — which is the price, said
    // out loud on stderr. It exists so that the way past a refusal is not `rm`ing a record someone
    // else's live run depends on.
    'no-lock': { type: 'boolean', default: false },
    // run only: continue the tier's unfinished queue (run/queue.ts), and run in the background.
    // `--claim <gen>` is what the orchestrator hands its shard children; nobody types it.
    resume: { type: 'boolean', default: false },
    detach: { type: 'boolean', default: false },
    claim: { type: 'string' },
    build: { type: 'boolean', default: false },
    out: { type: 'string' },
    'project-root': { type: 'string' },
    // which committed artifact the comparison gates read. HEAD by default; a branch that has
    // already committed its own artifact must name its branch point (origin/main), or it
    // compares itself against itself and every gate passes vacuously.
    base: { type: 'string' },
    // flags only: store the derived units, and each row's unit, in the manifest
    write: { type: 'boolean', default: false },
    // vendor only: rewrite just the derived symbol maps, leaving the preprocessed TUs, index.json
    // and PROVENANCE.json exactly as committed (see cases/vendor.ts).
    'symbols-only': { type: 'boolean', default: false },
    // vendor only: rewrite just the callee bodies read off the linked ELF (cases/callee-bodies.ts),
    // and the objdump that disassembles a listing body
    'callee-bodies-only': { type: 'boolean', default: false },
    objdump: { type: 'string' },
    // repro only: which of the row's two scripts, and whether to execute it here.
    tool: { type: 'string' },
    run: { type: 'boolean', default: false },
    // fan only: which candidate's source to print, listing the fan without compiling it, and the
    // override for the fan-size refusal. `--asm` swaps the dataset row for a raw `.s` file (with
    // `--toolchain` for the target and the positional read as the SYMBOL); the fan-vs-a-base
    // comparison rides on the `--base` flag above rather than a second word for one ref.
    show: { type: 'string' },
    enumerate: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    whole: { type: 'boolean', default: false },
    asm: { type: 'string' },
    // gates only: which tabled pass to census (see run/gate-census.ts's drivers).
    pass: { type: 'string' },
    // sweep only: the corpus-wide differential re-lift (run/sweep.ts). `--base`/`--base-dir` name
    // the OTHER tree; `--map-modes` which map modes to lift each row in; `--fan` adds enumeration
    // (120x the lift); `--repeat` asks this tree whether it agrees with itself; `--json` and
    // `--compare` split a comparison into two runs that need not happen on the same machine.
    // `--asm-dir` swaps dataset rows for a tree of raw `.s`/`.inc` files, which is the corpus the
    // hand-built rigs swept that `bench fan` cannot reach; `--allow-unmeasured` downgrades the
    // refusal a row whose toolchain is missing here earns.
    //
    // ONE FLAG SPELLING, TWO NOUNS, on adjacent subcommands: `bench sweep --base <ref>` PROVISIONS
    // A WORKTREE at that ref and re-lifts in it, while `bench diff --base <ref>` READS THE
    // PUBLISHED ARTIFACT at that ref. `sweep` needs the base revision's CODE, and no artifact
    // carries it.
    'base-dir': { type: 'string' },
    'map-modes': { type: 'string', default: 'harness,nomap' },
    'allow-unmeasured': { type: 'boolean', default: false },
    fan: { type: 'boolean', default: false },
    repeat: { type: 'string' },
    json: { type: 'string' },
    // `--compare <base.json> <head.json>`: the second file is a POSITIONAL. `multiple: true` would
    // need `--compare a --compare b`, which nobody types and which silently compared one file
    // against `undefined` when they did not.
    compare: { type: 'string' },
    'asm-dir': { type: 'string' },
    'asm-project': { type: 'string' },
    // `--dtk <project root>`: a dtk project's unit objects, every function at its unit's own compiler
    // and flags (run/sweep-dtk.ts) — the PowerPC population `--asm-dir` cannot read.
    dtk: { type: 'string' },
  },
});

const command = positionals[0];
const tiers: Tier[] = opts.tier === 'both' ? ['synthetic', 'real'] : [opts.tier as Tier];
if (opts.tier !== 'both' && opts.tier !== 'synthetic' && opts.tier !== 'real') {
  console.error(`unknown --tier ${opts.tier}`);
  process.exit(2);
}

/** The published WINNING source for one real row — but only when asmlift's outcome was actually
 *  SCORED (a declined/noncompile/failed row's stored text compiles nowhere, so it pins nothing).
 *  `bench target` replays the scoring ladder over it to recover the context rung the harness
 *  used.
 *
 *  The committed artifact first, because that is what every checkout has — a user running a
 *  published reproduction script must land on the same rung the benchmark did. Read whole
 *  (bench-schema `readArtifact`; an incomplete artifact throws) rather than by the project an id
 *  starts with, because a row reference is resolved by identity and former names (`resolveRow`),
 *  never by cutting the id (identity.test.ts). The gitignored per-tier `real.json` is read ONLY for a row the artifact does not carry
 *  at all, so a local `bench run --tier real --only <sym>` that moves a PUBLISHED row does not
 *  refresh the rung — the reproduction stays frozen at the published one. Right for a reader
 *  reproducing a published row, wrong for an author iterating: the author's confirm is `bench
 *  run`, not this. Neither has the row, or the row is unscored ⇒ undefined, and the caller takes
 *  the richest rung — the behavior before the rung was derived at all. */
function publishedAsmliftSource(rowId: string): string | undefined {
  const sources: (() => FunctionResult[])[] = [
    () => (artifactLayoutIn(RESULTS_DIR) === 'none' ? [] : readArtifactDir(RESULTS_DIR).results),
    () => {
      try {
        return (JSON.parse(readFileSync(join(RESULTS_DIR, 'real.json'), 'utf8')) as { results: FunctionResult[] })
          .results;
      } catch {
        return [];
      }
    },
  ];
  for (const read of sources) {
    const row = resolveRow(read(), rowId);
    if (row) {
      return row.asmlift.outcome === 'match' || row.asmlift.outcome === 'nonmatch' ? row.asmlift.source : undefined;
    }
  }
  return undefined;
}

function casesFor(tier: Tier) {
  return tier === 'synthetic'
    ? syntheticCases({ only: opts.only, toolchain: opts.toolchain as ToolchainId | undefined })
    : realCases({ project: opts.project, only: opts.only });
}

/** What the cross-run candidate-object cache did in THIS process, when it did anything — a shard
 *  child's or a `--serial` run's. */
function reportCandCache(): void {
  // Gate E ("run the whole workload in verify mode and count") reads these lines; a shard
  // that prints `mismatch` has served bytes a fresh compile disagrees with, and the store's
  // whole namespace is suspect. An `on` shard reports the same way: it compiles a sampled
  // fraction of the keys it serves anyway and audits them, and the `sample=…%/seed=…` field
  // says at what rate — a bench run is where the negative half of the store (84% of what this
  // run's shards were served, and 0 of the LoadBGTilemapData fan) gets sampled at all. Absent
  // only when the cache is off, which is not the default — an unset ASMLIFT_CANDCACHE serves,
  // so a shard with no line here was turned off on purpose (ASMLIFT_CANDCACHE=0/off/empty,
  // ASMLIFT_BENCH_CACHE=0, or a refusal).
  if (cacheMode() !== 'off') {
    const stats = cacheStats();
    if (Object.keys(stats).length > 0) {
      console.log(`[candcache] ${cacheMode()}${cacheSampleNote()} ${JSON.stringify(stats)}`);
    }
    // A mismatch FAILS THE SHARD, with a code of its own. Printing is not enough: one
    // line among sixteen shard logs and a zero exit makes a "0 differing" result rest on a
    // human's grep — and a throw here would exit 1, which on this path is also what an
    // ordinary build failure exits, so the status would carry no more than the grep did.
    // `process.exitCode` rather than `process.exit`: the parent reads this child's stdout
    // through a pipe, and exiting outright can truncate the very lines that say why.
    if (cacheMismatches() > 0) {
      console.error(
        `[candcache] ${cacheMismatches()} stored answer(s) disagreed with a fresh compile — the store is ` +
          `serving objects this toolchain no longer produces. See ${MISMATCH_LOG}, then drop the store ` +
          `(ASMLIFT_CANDCACHE_DIR).`,
      );
      process.exitCode = CACHE_MISMATCH_EXIT;
    }
  }
}

/** The memory admission check (run/admission.ts), answered here and now: a refusal prints its text
 *  and exits with `code`, the command's own "did not start" status. */
function admitOrExit(req: AdmissionRequest | undefined, code: number): void {
  if (req === undefined) {
    return;
  }
  const refusal = admissionRefusal(req);
  if (refusal !== undefined) {
    console.error(refusal);
    process.exit(code);
  }
}

/** Admit a heavy command that takes no run or sweep record, and then record what it was admitted
 *  with as a `kind: 'job'` record for as long as this process lives (run/lock.ts's header): a job
 *  that promises nothing is invisible to every heavy job started after it. */
function admitAndRegister(req: AdmissionRequest | undefined, code: number): void {
  admitOrExit(req, code);
  if (req !== undefined) {
    registerHeavyJob(`bench ${process.argv.slice(2).join(' ')}`, req.needBytes);
  }
}

switch (command) {
  case 'run': {
    // `--claim` and `--shard` are the shard child's argv (orchestrate.ts), and only together: a
    // `--shard` anywhere else would name a slice no path reads, while the argv looked like the one
    // the preflight exempts.
    if ((opts.claim === undefined) !== (opts.shard === undefined) || (opts.claim !== undefined && tiers.length !== 1)) {
      console.error("--claim <gen> --shard i/N is the shard child's argv (orchestrate.ts), with one --tier.");
      process.exit(2);
    }
    if (opts.resume && opts.serial) {
      console.error("--resume continues a FANNED run's queue; --serial has none. Drop one of them.");
      process.exit(2);
    }
    // BEFORE anything that costs: the conditions that make a run's numbers worthless — or that
    // make starting it at all a mistake — are all decidable in under a second. ONE options object,
    // read by every verdict and by the record below, because two hand-kept copies of it drift.
    // See run/preflight.ts.
    const runOpts = {
      tiers,
      only: opts.only,
      project: opts.project,
      toolchain: opts.toolchain,
      claim: opts.claim,
    };
    const preflight = preflightRefusals(runOpts, { ignoreLock: opts['no-lock'] });
    for (const w of preflight.warnings) {
      console.error(`${w}\n`);
    }
    if (preflight.refusals.length > 0) {
      console.error(preflight.refusals.join('\n\n'));
      process.exit(1);
    }
    // Does the selection hold a big fan (run/queue.ts `BIG_FAN`)? Its shard is priced above the
    // others. Asked only by a run that prices itself: a shard child's parent did. A scoped run
    // counts its rows for it, which costs the case load `orchestrate` pays anyway.
    const pricesItself = runTakesTheBenchLock(runOpts);
    const scopedCases =
      !pricesItself || tiers.some((t) => !tierIsFiltered(t, opts)) ? undefined : tiers.flatMap((t) => casesFor(t));
    const bigFan =
      pricesItself &&
      selectionHoldsBigFan(
        tiers,
        scopedCases?.map((c) => c.id),
      );
    // How many shards, read ONCE: `defaultJobs` reads available memory, and the admission below and
    // the orchestrator must agree on the count it priced.
    const jobs = opts.serial
      ? 1
      : Number(opts.jobs ?? defaultJobs(undefined, undefined, undefined, pricesItself ? bigFan : true));
    // what the admission check priced this run at, carried into its record so that a job started
    // after it subtracts what this one has not taken yet
    let runNeed: number | undefined;
    // MEMORY, for the run as a whole — a shard child is exempt like every verdict above, because its
    // parent priced it. A scoped run starts as many shards as it has rows, up to `jobs`.
    if (pricesItself && Number.isInteger(jobs) && jobs >= 1) {
      const req = runRequest(jobs, scopedCases?.length, undefined, bigFan);
      runNeed = req.needBytes;
      admitOrExit(req, 1);
    }
    // DETACHED: the same argv minus `--detach`, in its own process group with its output in a log.
    // After the preflight, so a refusal is still answered here and now. This process returns only
    // once the detached run's record is in the register — the record `pnpm bench in-flight` answers
    // from, so a waiter that starts polling the moment this returns cannot see "no run" — or once
    // the run has already exited, whose log tail it then prints.
    if (opts.detach) {
      if (opts['no-lock']) {
        console.error(
          '--detach with --no-lock: a detached run is waited on through its record, and --no-lock takes none.',
        );
        process.exit(2);
      }
      mkdirSync(RESULTS_DIR, { recursive: true });
      const log = join(RESULTS_DIR, `run-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
      const fd = openSync(log, 'a');
      const t0 = Date.now();
      const argv = process.argv.slice(2).filter((a) => a !== '--detach');
      const child = spawn(process.execPath, [...loadedCodeArgv(), import.meta.filename, ...argv], {
        cwd: process.cwd(),
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      let exit: number | null | undefined;
      child.on('exit', (code) => (exit = code));
      child.on('error', (e) => {
        console.error(`bench run could not be started detached: ${e.message}`);
        process.exit(1);
      });
      for (;;) {
        await new Promise((r) => setTimeout(r, 250));
        const state = readBenchLock();
        const mine =
          state.state === 'held'
            ? // this argv's own record: a run of another tier may take one at this root meanwhile
              state.records.find(
                (r) =>
                  r.root === REPO_ROOT &&
                  r.command === `bench ${argv.join(' ')}` &&
                  Date.parse(r.startedAt) >= t0 - 1000,
              )
            : undefined;
        if (mine) {
          child.unref();
          // `detached` made the wrapper a process-group leader and every shard inherits the group,
          // so one signal to the group stops the run and all of its children.
          console.log(
            `bench run detached: pid ${mine.pid} (process group ${child.pid}), log ${log}\n` +
              `  follow:  tail -f ${log}\n` +
              `  running? pnpm bench in-flight   (exit 0 once it is gone)\n` +
              `  stop:    kill -9 -- -${child.pid}   (a fanned run then continues with --resume)`,
          );
          process.exit(0);
        }
        if (exit !== undefined) {
          console.error(
            `bench run exited ${exit} before it took its record:\n${readFileSync(log, 'utf8').split('\n').slice(-20).join('\n')}`,
          );
          process.exit(exit ?? 1);
        }
      }
    }
    // Then record that this worktree is being measured, so the phases that EDIT it — and the next
    // `bench run` on this machine — can tell. Taking the record is a WRITE and not a verdict,
    // which is why it is here and the refusal is in preflight.ts; which invocations are exempt is
    // that file's `runTakesTheBenchLock`.
    if (runTakesTheBenchLock(runOpts)) {
      if (opts['no-lock']) {
        console.error(
          '[bench lock] --no-lock: this run takes NO record, so nothing will stop an agent editing\n' +
            '             the tree under it, and the next `bench run` cannot see it. You said so.\n',
        );
      } else {
        acquireBenchLock(`bench ${process.argv.slice(2).join(' ')}`, {
          tiers,
          whole: runIsWholeTier(runOpts),
          ...(runNeed !== undefined ? { needBytes: runNeed } : {}),
        });
      }
    }
    // Deliberately NOT folded into `preflightRefusals`: each of that function's verdicts is gated
    // on a predicate (takes-a-record / whole-tier / touches-real), while the m2c pin applies to
    // EVERY run, shard children and `--only` included, and throws its own remediation line.
    const { assertM2cPinned } = await import('./eval/m2c');
    assertM2cPinned();
    if (opts.claim !== undefined) {
      // A shard child of a fanned run: rows come off the tier's shared queue, in the plan's order.
      const shard = parseShard(opts.shard!);
      const [tier] = tiers;
      const dir = runDir(tier);
      const out = partPath(dir, Number(opts.claim), shard.idx);
      const n = (
        await runCases(planCases(dir, casesFor(tier)), out, {
          claimer: claimer(dir, `pid ${process.pid} shard ${shard.idx}`),
          tag: ` s${shard.idx}`,
        })
      ).length;
      console.log(`\nWrote ${n} ${tier} results → ${out}`);
      reportCandCache();
    } else if (opts.serial) {
      mkdirSync(RESULTS_DIR, { recursive: true });
      // The same empty-selection verdict the fanned-out path takes, because this path writes
      // <tier>.json DIRECTLY: `--tier synthetic --only <typo> --toolchain agbcc --serial` — the
      // per-toolchain smoke shape /attribute-function instructs — replaced a 594-row
      // synthetic.json with an empty one and exited 0, and the next `bench merge` published the
      // other tier alone.
      let selected: number | null = null;
      const untouched: Tier[] = [];
      for (const tier of tiers) {
        const out = join(RESULTS_DIR, `${tier}.json`);
        const filtered = tierIsFiltered(tier, opts);
        const cases = casesFor(tier);
        if (filtered && cases.length === 0) {
          selected = selected ?? 0;
          untouched.push(tier);
          console.log(`\nNo ${tier} row selected — ${out} left unchanged`);
          continue;
        }
        const n = (await runCases(cases, out, { writeEmpty: !filtered })).length;
        if (filtered) {
          selected = (selected ?? 0) + n;
        }
        // A row that is SELECTED and then SKIPPED (its toolchain is unavailable) reaches here
        // with n === 0 and cases.length > 0 — the guard above cannot see it, and the write is
        // suppressed by `writeEmpty` rather than by that guard. Say so, and add the tier to
        // `untouched` so the verdict below names a file instead of a blank.
        if (filtered && n === 0) {
          untouched.push(tier);
          console.log(`\nNo ${tier} row was MEASURED — ${out} left unchanged`);
          continue;
        }
        console.log(`\nWrote ${n} ${tier} results → ${out}`);
      }
      if (selected === 0) {
        throw emptySelectionError(opts, untouched);
      }
      reportCandCache();
    } else {
      if (!Number.isInteger(jobs) || jobs < 1) {
        console.error(`bad --jobs ${opts.jobs}; want a positive integer`);
        process.exit(2);
      }
      await orchestrate({
        jobs,
        tiers,
        only: opts.only,
        project: opts.project,
        toolchain: opts.toolchain,
        resume: opts.resume,
        caseIds: (tier) => casesFor(tier).map((c) => c.id),
      });
    }
    break;
  }
  case 'in-flight': {
    // The read every tree-EDITING phase makes: is a bench measuring this worktree right now?
    // Exits 1 while one is, naming the record. Not called `lock`, because it takes nothing and
    // holds nothing — `bench run` is what writes a record, and a reader who typed a verb would
    // reasonably expect this to reserve the tree for them. See run/lock.ts.
    process.exit(benchLockStatus());
    break;
  }
  case 'repro': {
    // The reproduce-one-row command both function briefs point at. `bench target` is its step 1,
    // not this: run alone it prints no `[score]` and writes no input `.s`.
    const sym = positionals[1];
    if (!sym) {
      console.error('usage: pnpm bench repro <sym|project:sym:toolchain> [--out <dir>] [--tool asmlift|m2c] [--run]');
      process.exit(2);
    }
    const { repro } = await import('./report/repro');
    try {
      process.exit(await repro(sym, { out: opts.out, tool: opts.tool, run: opts.run }));
    } catch (e) {
      console.error(`repro: ${e instanceof Error ? e.message : e}`);
      process.exit(2);
    }
    break;
  }
  case 'target': {
    // target <rowId> --out <dir> [--project-root <dir>] — the repro scripts' pre-step: build
    // this function's target object (content-cached) and write a decomp.yaml whose compile
    // command is the benchmark's own toolchain invocation, so `asmlift --config decomp.yaml
    // --score-against target.o` scores exactly what the benchmark scored. Symbol-fed rows
    // additionally graft the project checkout's tools.asmlift.elf (the symbol-map source) into
    // that decomp.yaml — --project-root names the checkout (default: the same resolution the
    // harness uses); a missing checkout/ELF warns LOUDLY and degrades to a map-less config.
    const rowId = positionals[1];
    const out = opts.out;
    if (!rowId || !out) {
      console.error('usage: pnpm bench target <project:sym:toolchain> --out <dir> [--project-root <dir>]');
      process.exit(2);
    }
    // resolved the way every row reference is (bench-schema resolveRow): a published repro script
    // names the row by the id it had at publication, and an upstream rename since must not break it
    const c = resolveRow(
      // the identity fields alone: a spread would read every row's lazy inputs (cases/real.ts)
      [...syntheticCases(), ...realCases()].map((x) => ({ ...caseIdentity(x), c: x })),
      rowId,
    )?.c;
    if (!c) {
      console.error(`no such function: ${rowId}`);
      process.exit(2);
    }
    mkdirSync(out, { recursive: true });
    const { obj } = c.build();
    copyFileSync(obj, join(out, 'target.o'));
    let elf: string | undefined;
    let objdump: string | undefined;
    let symbolsFile: string | undefined;
    if (c.symbols && c.tier === 'synthetic') {
      // A SYNTHETIC row's map is AUTHORED in the dataset, not derived from any ELF, so there is
      // no checkout to graft and nothing for --project-root to point at. Write the same map the
      // harness fed the row, in the CLI's `tools.asmlift.symbols` JSON shape, beside target.o.
      // Without this the script would run map-less and reproduce a DIFFERENT source than the
      // row it claims to reproduce — a `/no-bitfield` or `/no-ptr-elem` row's whole content is
      // the spelling the map licenses.
      writeFileSync(join(out, 'symbols.json'), `${JSON.stringify(symbolMapToJson(c.symbols), null, 2)}\n`);
      symbolsFile = 'symbols.json';
    } else if (c.symbols) {
      // the row was MEASURED with the project's symbol map — resolve the checkout's derived
      // symbols ELF so the CLI loads the same map the benchmark fed this function
      const man = loadCompleteManifests().find((m) => m.project === c.project);
      const root = opts['project-root'] ?? (man ? resolveProjectRoot(man) : undefined);
      const mapless = (why: string): void =>
        console.error(
          `WARN: ${c.project}: ${why} — decomp.yaml written WITHOUT tools.asmlift.elf (the ` +
            `symbol map); output may differ from the published row`,
        );
      if (root === undefined || !existsSync(root)) {
        mapless(`project checkout not found${root ? ` at ${root}` : ''} (set PROJECT_PATH / --project-root)`);
      } else {
        const res = resolveProjectElf(c.project, root);
        if (res.elf !== null) {
          elf = res.elf;
          // the objdump `bench vendor` read the row's callee bodies off that ELF with, so the CLI
          // reads the bodies the harness handed the row (cases/callee-bodies-elf.ts)
          objdump = projectObjdump(root, c.codegen.target);
        } else {
          mapless(`symbol map unavailable (${res.reason})`);
        }
      }
    }
    // REAL rows are scored down a LADDER of contexts (compile/real.ts) — materialize the rung the
    // harness actually scored this row's source in, so the generated compile command grades the
    // candidate in the same world the benchmark did. Usually the first, richest rung, but not
    // always: a project context can reject what bare typedefs accept (its prototype vs. an
    // implicitly-declared call), and the row's published source is the evidence of which rung
    // compiled it — so replay the ladder against it. (Synthetic rows have no context: they are
    // scored bare, config stays bare.)
    let ctxFile: string | undefined;
    let ctxRung = '';
    // The dialect the row's CANDIDATE was scored in, which is not the dialect its TARGET was built
    // in: a synthetic row's candidates all go through benchScorer, which compiles them as C whatever
    // the target's language, and only the real tier's ladder below can land on C++.
    let ctxLanguage: 'c' | 'c++' = 'c';
    // …and the dialect the harness EMITTED the row's candidates in, which the command's `-lang` must
    // state because the CLI reads its emission dialect off it: the row's flags decide it, not the
    // row's language — a synthetic C++ row's flags state no `-lang`, so it is emitted as C.
    const emitted = c.codegen.target.dialect ?? 'c';
    if (c.tier === 'real') {
      const man = loadManifests().find((m) => m.project === c.project);
      if (man) {
        const { ctxI } = man.vendored(c.sym);
        const source = publishedAsmliftSource(rowId);
        const ladder = scoringLadder(man.tu, ctxI, c.sym);
        // Address-cast macro defines the published source NAMES. Every rung needs them (the
        // scoring compile prepends them too), and the reproduction context must carry them or
        // the published script cannot build the source the benchmark published.
        const symbols = man.symbolsFor(moduleOf(c.addr));
        const macros = source && symbols ? macroDefinesUsedBy(symbols, source) : '';
        // Only a SCORED row's source pins a rung. declined/noncompile/failed rows have no source
        // that compiles anywhere (a marker stub, an error string), so replaying would just burn a
        // compile per rung (and per dialect) to land on the richest rung — take it directly.
        const picked = source
          ? resolveScoringPrelude(c.toolchain.id, c.codegen.cflags, man.tu, ctxI, c.sym, source, c.language, macros)
          : { rung: richestRung(ladder), language: c.language };
        ctxRung = picked.rung.name;
        ctxLanguage = picked.language;
        // a C++ unit's candidate that only compiled as C: the command keeps the unit's `-lang=c++`
        // (the CLI's emission dialect), and CodeWarrior's own pragma compiles the rest as C — the
        // object is byte-identical to a `-lang=c` compile, which `bench fidelity`'s replay of every
        // scored row's script is what holds
        const asC = picked.language === 'c' && emitted === 'c++' ? '#pragma cplusplus off\n' : '';
        ctxFile = materializeScoringContext(asC + picked.rung.prelude + macros, out);
      }
    }
    writeScoreConfig(c.toolchain.id, c.codegen.cflags, out, {
      elf,
      objdump,
      ctxFile,
      symbolsFile,
      language: ctxLanguage,
      unitLanguage: emitted,
    });
    console.log(
      `Wrote ${join(out, 'target.o')} + decomp.yaml (${c.toolchain.id} ${shellJoinFlags(c.codegen.cflags)}${
        c.tier === 'real' ? `, the flags of ${c.unit}` : ''
      }${elf ? ' + symbol-map ELF' : ''}${
        symbolsFile ? ' + authored symbol map' : ''
      }${ctxFile ? ` + scoring context (ladder rung: ${ctxRung})` : ''})`,
    );
    break;
  }
  case 'fan': {
    // fan <row> [--show <variations>] [--enumerate] [--force] [--base <ref>] [--whole] — print the ranked
    // candidate fan the harness computes for this row and then discards (run/fan.ts). ROW-SCOPED
    // by construction, and that is the point rather than an omission: a tier-wide form would write
    // tens of thousands of sources to answer a question that is always about one function.
    //
    // `--base <ref>` adds one line: this row's fan against the count the artifact at that ref
    // recorded — the multiplier a round reports before merging a variation, without a bench run.
    //
    // `--asm <file.s> --toolchain <id>` swaps the row for a raw `.s`, and then the positional is
    // the SYMBOL rather than a row id. Enumeration only: scoring needs a target object, which is
    // exactly what a row carries and a bare `.s` does not.
    const rowId = positionals[1];
    const usage =
      'usage: pnpm bench fan <sym|project:sym:toolchain> [--show <variations>] [--enumerate] [--force] [--base <ref>] [--whole]\n' +
      '   or: pnpm bench fan <sym> --asm <file.s> --toolchain <id> [--show <variations>]';
    if (!rowId) {
      console.error(usage);
      process.exit(2);
    }
    // one row ranked (or enumerated) in one process, which is what a shard does with it
    admitAndRegister(
      {
        command: 'bench fan',
        needBytes: PEAK_BYTES.fan,
        need: `one row's fan, budgeted as one shard (${(PEAK_BYTES.fan / 1e9).toFixed(1)} GB)`,
      },
      2,
    );
    const { fan, fanOfAsm } = await import('./run/fan');
    // `!== undefined` and not truthiness: `--base=` parses as the EMPTY STRING, and dropping it
    // ran the whole command with no comparison at exit 0 — the same silence the refusals here
    // exist to end. An empty ref reaches `readCommitted` and is refused there, by name.
    //
    // `toolchain`/`asmPath` go to BOTH paths, and only so `optionRefusal` can see the pair:
    // `--toolchain` without `--asm` was accepted and ignored, pricing whichever toolchain the row
    // id resolved to.
    const fanOpts = {
      ...(opts.show ? { show: opts.show } : {}),
      ...(opts.base !== undefined ? { base: opts.base } : {}),
      ...(opts.toolchain !== undefined ? { toolchain: opts.toolchain } : {}),
      ...(opts.asm !== undefined ? { asmPath: opts.asm } : {}),
      enumerateOnly: opts.enumerate,
      force: opts.force,
      whole: opts.whole,
    };
    if (opts.asm) {
      if (!opts.toolchain) {
        console.error(`--asm needs --toolchain: a .s file does not say which target lifted it.\n${usage}`);
        process.exit(2);
      }
      process.exit(fanOfAsm(rowId, opts.asm, opts.toolchain, fanOpts));
    }
    process.exit(await fan(rowId, fanOpts));
    break;
  }
  case 'sweep': {
    // sweep [--base <ref>|--base-dir <path>] [--tier t] [--only s] [--project p] [--map-modes a,b]
    //       [--fan] [--force] [--repeat N] [--json f] [--compare <base.json> <head.json>]
    //       [--asm-dir d --toolchain t | --dtk <dtk project root>] [--allow-unmeasured]
    //
    // The corpus A/B twenty agents hand-built. CORPUS-WIDE and affordable for the same reason
    // `bench gates` is and `bench fan` is not: nothing here is COMPILED — all 1,062 available rows
    // lift in both map modes in about a minute. `--base <ref>` lifts the corpus TWICE and pays that
    // twice over, every time and not only the first; `--fan` adds enumeration and is several times
    // the lift, which is why it is a flag. Scope it with `--tier`/`--project`/`--only` when the
    // question is scoped. The figures are dated rows of `docs/bench-cost.md` §1 and live only
    // there; run/sweep.ts's header carries the SHAPE of the price.
    const { sweep, sweepIsWholeCorpus, sweepRequest } = await import('./run/sweep');
    const sweepOpts = {
      tiers,
      ...(opts.only !== undefined ? { only: opts.only } : {}),
      ...(opts.project !== undefined ? { project: opts.project } : {}),
      ...(opts.compare !== undefined ? { compare: [opts.compare, ...positionals.slice(1)] } : {}),
      ...(opts['asm-dir'] !== undefined ? { asmDir: opts['asm-dir'] } : {}),
      ...(opts.dtk !== undefined ? { dtk: opts.dtk } : {}),
      ...(opts.base !== undefined ? { base: opts.base } : {}),
      ...(opts['base-dir'] !== undefined ? { baseDir: opts['base-dir'] } : {}),
    };
    // A WHOLE-CORPUS sweep is a full bench for the machine-wide register (run/lock.ts): refused
    // beside a whole-tier run or another whole sweep, and recorded so that they are refused beside
    // it. `--no-lock` is the same door it is for `bench run`. Then memory, for every sweep that lifts.
    if (sweepIsWholeCorpus(sweepOpts)) {
      if (opts['no-lock']) {
        console.error(
          '[bench lock] --no-lock: this whole-corpus sweep takes NO record and checks none. You said so.\n',
        );
      } else {
        const refusal = concurrentSweepRefusal(readBenchLock());
        if (refusal !== undefined) {
          console.error(refusal);
          process.exit(2);
        }
      }
    }
    const sweepNeed = sweepRequest({
      mapModes: [],
      ...sweepOpts,
      fan: opts.fan,
      ...(opts.repeat !== undefined ? { repeat: Number(opts.repeat) } : {}),
    });
    if (!sweepIsWholeCorpus(sweepOpts)) {
      admitAndRegister(sweepNeed, 2);
    } else {
      admitOrExit(sweepNeed, 2);
      if (!opts['no-lock']) {
        acquireBenchLock(`bench ${process.argv.slice(2).join(' ')}`, {
          tiers,
          whole: true,
          kind: 'sweep',
          ...(sweepNeed !== undefined ? { needBytes: sweepNeed.needBytes } : {}),
        });
      }
    }
    process.exit(
      await sweep({
        ...sweepOpts,
        mapModes: opts['map-modes'].split(',').filter((a) => a !== ''),
        allowUnmeasured: opts['allow-unmeasured'],
        fan: opts.fan,
        force: opts.force,
        ...(opts.repeat !== undefined ? { repeat: Number(opts.repeat) } : {}),
        ...(opts.json !== undefined ? { json: opts.json } : {}),
        ...(opts.toolchain !== undefined ? { toolchain: opts.toolchain } : {}),
        ...(opts['asm-project'] !== undefined ? { asmProject: opts['asm-project'] } : {}),
      }),
    );
    break;
  }
  case 'gates': {
    // gates --pass <id> [--only <row>] [--toolchain id] — the refusal census of a tabled pass.
    // CORPUS-WIDE by default and that is affordable, unlike `fan`: nothing is COMPILED here, the
    // enumeration alone answers the question (~10 s over the agbcc synthetic tier).
    const { CENSUSABLE_PASSES, gateCensus } = await import('./run/gate-census');
    if (!opts.pass) {
      console.error(`usage: pnpm bench gates --pass <${CENSUSABLE_PASSES.join('|')}> [--only <row>] [--toolchain id]`);
      process.exit(2);
    }
    process.exit(
      gateCensus({
        pass: opts.pass,
        ...(opts.only ? { only: opts.only } : {}),
        ...(opts.toolchain ? { toolchain: opts.toolchain } : {}),
      }),
    );
    break;
  }
  case 'fidelity': {
    const jobs = Number(opts.jobs ?? defaultJobs());
    if (!Number.isInteger(jobs) || jobs < 1) {
      console.error(`bad --jobs ${opts.jobs}`);
      process.exit(2);
    }
    admitAndRegister(
      {
        command: 'bench fidelity',
        needBytes: jobs * PEAK_BYTES.fidelityScript,
        need: `${jobs} script${jobs === 1 ? '' : 's'} at once × ${(PEAK_BYTES.fidelityScript / 1e9).toFixed(1)} GB`,
        instead: 'run fewer at once (`--jobs`)',
      },
      1,
    );
    const { fidelity } = await import('./run/fidelity');
    await fidelity(jobs, { project: opts.project, only: opts.only });
    break;
  }
  case 'setup': {
    const { setup } = await import('./cases/setup');
    await setup(opts.project, { build: opts.build });
    break;
  }
  case 'merge':
    merge();
    publish();
    break;
  case 'publish':
    publish();
    break;
  case 'baseline': {
    // Phase 0 of every round: what does the PUBLISHED benchmark say about this row, and is that
    // still the answer. `docs/baseline-freshness.md` is the argument; this is the command.
    //
    // `--base origin/main` by default and not HEAD, unlike the comparison gates: the question is
    // what the published baseline says, and a branch that has committed its own artifact would
    // otherwise be asked about itself. An unfetched `origin/main` throws out of `readCommitted`
    // carrying the fetch instruction, rather than reading as "this symbol has no row".
    const sym = positionals[1];
    if (!sym) {
      console.error(
        'usage: bench baseline <sym> [--base ref]   # <sym> is a substring, or a full project:sym:toolchain id',
      );
      process.exit(2);
    }
    const { baseline } = await import('./report/baseline');
    try {
      process.exit(baseline(sym, opts.base ?? 'origin/main'));
    } catch (e) {
      // The message, not a stack: what reaches here is an unreadable ref, whose text from
      // `readCommitted` already says what to do about it (`git fetch origin`).
      console.error(`baseline: ${e instanceof Error ? e.message : e}`);
      process.exit(2);
    }
    break;
  }
  case 'stale-check': {
    // exit 0 either way; a thrown safety refusal (shrunk coverage / dirty provenance) exits 1.
    // Emits `stale=true|false` for GitHub Actions when GITHUB_OUTPUT is set.
    const { staleCheck } = await import('./report/stale-check');
    const verdict = staleCheck(opts.base);
    console.log(`stale=${verdict === 'stale'}`);
    if (process.env.GITHUB_OUTPUT) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_OUTPUT, `stale=${verdict === 'stale'}\n`);
    }
    break;
  }
  case 'regression': {
    // The refactor/feature gate `run` deliberately isn't: exit 1 on any match→non-match flip or
    // any committed row missing from the fresh run. Needs a merged artifact in results/.
    const { regressionGate } = await import('./report/regression');
    process.exit(regressionGate(opts.base));
  }
  case 'diff': {
    // The NEUTRALITY gate: exit 1 if any published field of a row moved, or if the row set
    // changed. `report/diff.ts`'s FIELDS owns which fields those are, per side. What a refactor,
    // a harness change or a tooling change has to prove, and what `regression` (outcome only) and
    // `stale-check` (one word, no row named) each answer half of.
    const { diffGate } = await import('./report/diff');
    process.exit(diffGate(opts.base));
  }
  case 'smoke':
    await smoke();
    break;
  case 'vendor': {
    const { vendor } = await import('./cases/vendor');
    await vendor(opts.project, {
      symbolsOnly: opts['symbols-only'],
      calleeBodiesOnly: opts['callee-bodies-only'],
      objdump: opts.objdump,
    });
    break;
  }
  case 'flags': {
    const { flagsReport } = await import('./run/flags');
    const { isToolchainId } = await import('@asmlift/core/target');
    if (opts.toolchain !== undefined && !isToolchainId(opts.toolchain)) {
      console.error(`unknown --toolchain ${JSON.stringify(opts.toolchain)}`);
      process.exit(2);
    }
    process.exit(
      flagsReport({ project: opts.project, only: opts.only, write: opts.write, toolchain: opts.toolchain }) ? 0 : 1,
    );
  }
  case 'verify': {
    const manifest = positionals[1];
    if (!manifest) {
      console.error('usage: bench verify <manifest.json>');
      process.exit(2);
    }
    verify(manifest);
    break;
  }
  default:
    console.error(
      `usage: bench <run|in-flight|repro|target|fan|sweep|gates|setup|fidelity|merge|publish|baseline|stale-check|regression|diff|smoke|verify|vendor|flags> — got ${JSON.stringify(command)}`,
    );
    process.exit(2);
}
