// asmlift — the cli's ranked decompile: enumerate candidates (the pure @asmlift/core half) and
// re-rank them by the objdiff score. The enumeration (signedness × branch-sense variations, dedup,
// the shared lift) lives in `@asmlift/core/rank`; this module supplies only the Node/objdiff scorer via
// `rankBy`'s injected scoreFn. The differ is the fitness function — types/branch-sense are
// differ-ranked variations, not asserted truths.
import { cBackend } from '@asmlift/core/backend/c';
import type { AsmData } from '@asmlift/core/frontend/asmdata';
import type { CalleeBodies } from '@asmlift/core/frontend/callee-body';
import type { LanguageBackend } from '@asmlift/core/l3/ast';
import { RewritePattern } from '@asmlift/core/pattern/engine';
import type { FnProto, Prototypes } from '@asmlift/core/proto';
import type { ContextGlobals } from '@asmlift/core/proto-context';
import {
  type Candidate,
  type RankedResult as CoreRankedResult,
  type Scored,
  enumerateCandidates,
  rankBy,
} from '@asmlift/core/rank';
import { type ProbeOutcome, defaultIsReadableRejection, probeIndices, stillbornVerdict } from '@asmlift/core/stillborn';
import type { SymbolMap } from '@asmlift/core/symbols';
import { type TargetDescription } from '@asmlift/core/target';

import type { CandidateCompileOptions, CandidateCompiler } from './compile-command';
import { renderDeclarations } from './declare';
import { type PhaseClock, timed, timedAsync } from './phase';
import { EngineFailedError, MatchScore, registeredCompiler, scoreObjects } from './score';
import { releaseScratch } from './scratch';

// The cli's candidate/result shapes are the core generics pinned to the objdiff MatchScore.
export type RankedCandidate = Scored<MatchScore>;
export type RankedResult = CoreRankedResult<MatchScore>;

export interface RankOptions {
  patterns?: RewritePattern[];
  backend?: LanguageBackend;
  prototypes?: Prototypes;
  asmData?: AsmData;
  /** address→symbol map (core symbols.ts) — same contract as DecompileOptions.symbols */
  symbols?: SymbolMap;
  /** same contract as DecompileOptions.contextGlobals */
  contextGlobals?: ContextGlobals;
  /** same contract as DecompileOptions.ownContextProto */
  ownContextProto?: FnProto;
  /** same contract as DecompileOptions.calleeBodies */
  calleeBodies?: CalleeBodies;
  /** same contract as DecompileOptions.asmIncludes */
  asmIncludes?: ReadonlyMap<string, string>;
  /** a project's own toolchain — overrides the compiler registry */
  compile?: CandidateCompiler;
  /** Liveness only, never a measurement: called once per candidate as it is scored, carrying the
   *  best score seen SO FAR — the whole `MatchScore`, not its numerator, so the line can PRINT the
   *  denominator that numerator was measured against. Ranking itself compares bare numerators and
   *  is right to: every candidate here is scored against the same target, so fewer differing rows
   *  is a better candidate whatever the alignment length. The ranking below decides the winner. */
  onProgress?: (done: number, total: number, bestSoFar: MatchScore | undefined) => void;
  /** Where this run's phase timings accumulate (phase.ts). Absent = no timing taken. */
  clock?: PhaseClock;
  /** A variation that THREW, rather than declining — core rank.ts's own channel, forwarded so the CLI
   *  can print it. Core's header states why the distinction matters ("a variation that never fires
   *  because it always throws is a defect, and without this it looks identical to a variation that
   *  correctly declined"). Only this CLI and `pnpm bench fan` supply one: `pnpm bench run` reaches
   *  `decompileRankedParallel` without it, so a whole pre-respell half of a row's fan can still vanish from
   *  a `pnpm bench run` with nothing printed. Read an absent `[threw]` line as a fact
   *  about the wiring before reading it as a fact about the variations. */
  onEnumerationError?: (variations: readonly string[], error: string) => void;
}

/** A compiler that also SCORES the object it built, where it built it: a compile worker process
 *  (the benchmark's compile-pool.ts) diffs its own object against the target, so a big fan's scores
 *  run on the workers instead of queueing on this thread behind one another. The score is the one
 *  `scoreObjects(targetObj, obj, symbol)` gives here — the same engine over the same two files —
 *  and a failure rejects as it would have thrown here: a compile's refusal as itself, a dead engine
 *  as an `EngineFailedError`, any other scorer throw as an Error with the same message. `scoreMs`
 *  is what the score alone took, for the phase clock. */
export interface CandidateScorer {
  compileAndScore: (
    targetObj: string,
    source: string,
    symbol: string,
    backendId: string,
    declarations?: string,
    options?: CandidateCompileOptions,
  ) => Promise<{ score: MatchScore; scoreMs: number }>;
}

// Self-declaring candidates: a candidate that names map-derived symbols carries their refs
// (Candidate.symbolRefs) — rendered here into its per-candidate declaration block. The
// compiler seam decides whether the block is USED (probed self-declared world) or ignored
// (headers world / context-injecting compilers) — see compile-command.ts.
const declarationsOf = (cand: Candidate): string | undefined =>
  cand.symbolRefs?.length ? renderDeclarations(cand.symbolRefs) : undefined;

// ONE enumeration for the ranked driver below.
//
// EXPORTED because a second caller must not drift from it: `bench fan --enumerate` lists a row's
// fan without compiling anything, and a fan listed by a second mapping of `RankOptions` onto
// `enumerateCandidates` (forgetting `backend`, say, or `symbols`) would be a different fan wearing
// the same name — which is the failure docs/ranked-repro.md is entirely about. One function, two
// callers.
export const enumerateRanked = (name: string, asm: string, target: TargetDescription, opts: RankOptions): Candidate[] =>
  enumerateCandidates(name, asm, target, {
    patterns: opts.patterns,
    backend: opts.backend ?? cBackend,
    prototypes: opts.prototypes,
    asmData: opts.asmData,
    symbols: opts.symbols,
    ...(opts.contextGlobals ? { contextGlobals: opts.contextGlobals } : {}),
    ...(opts.ownContextProto ? { ownContextProto: opts.ownContextProto } : {}),
    ...(opts.calleeBodies ? { calleeBodies: opts.calleeBodies } : {}),
    ...(opts.asmIncludes ? { asmIncludes: opts.asmIncludes } : {}),
    ...(opts.onEnumerationError ? { onEnumerationError: opts.onEnumerationError } : {}),
    ...perSiteSenseProbe(),
  });

/** `ASMLIFT_PERSITE_SENSE=<n>` — the branch-sense decidability probe: fork the two per-function
 *  branch-sense booleans into one bit per site over the first `n` sites, multiplying the whole fan
 *  by 2^n. Read here rather than in core, which is browser-pure. Off (and free) unless set.
 *
 *  BOUNDED, and LOUDLY: 2^n is the whole point of the probe, so a value that would enumerate
 *  millions of points is a typo rather than a request, and an unbounded one dies in the allocator
 *  with nothing said. `kleod:CountCollectedGems` has 16 sense sites and the full fork there is
 *  65536× — already unaffordable, which is a finding the probe is meant to REPORT. */
const PERSITE_SENSE_MAX_BITS = 12;
const perSiteSenseProbe = (): { perSiteSenseBits?: number } => {
  const raw = process.env.ASMLIFT_PERSITE_SENSE;
  if (raw === undefined || raw === '') {
    return {};
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PERSITE_SENSE_MAX_BITS) {
    throw new Error(
      `ASMLIFT_PERSITE_SENSE must be an integer 1..${PERSITE_SENSE_MAX_BITS} (2^n candidates per structure setting), got '${raw}'`,
    );
  }
  return { perSiteSenseBits: n };
};

/** ONE candidate compiled and scored outside a ranking, with the compiler and the declarations
 *  `decompileRanked` scores it with — `bench fan --whole` compiles a stillborn fan's
 *  rest through this, and a check that compiled a candidate another way would check another text. */
export const scoreCandidate = async (
  cand: Candidate,
  name: string,
  target: TargetDescription,
  targetObj: string,
  opts: RankOptions,
): Promise<MatchScore> => {
  const compile = opts.compile ?? registeredCompiler(target);
  const obj = await compile(cand.source, name, (opts.backend ?? cBackend).id, declarationsOf(cand));
  try {
    return scoreObjects(targetObj, obj, name);
  } finally {
    releaseScratch(obj);
  }
};

/** Enumerate each type/branch-sense candidate, recompile + objdiff-score it, and rank by the score:
 *  `decompileRankedParallel` with one worker, compiling through `opts.compile` or the compiler
 *  registered for the target. */
export function decompileRanked(
  name: string,
  asm: string,
  target: TargetDescription,
  targetObj: string,
  opts: RankOptions = {},
): Promise<RankedResult> {
  const compile = opts.compile ?? registeredCompiler(target);
  return decompileRankedParallel(name, asm, target, targetObj, {
    ...opts,
    jobs: 1,
    worker: () => compile,
  });
}

/** The same ranking with the candidate COMPILES run `jobs` at a time.
 *
 *  A ranked run is mostly subprocess, by one to two ORDERS OF MAGNITUDE: a candidate compile
 *  forks a whole toolchain while a score is a wasm call over two objects already in memory. The
 *  committed LoadBGTilemapData baseline (docs/lbg-attribution-evidence/baseline/run-summary.json)
 *  charged compile 47272s against score 619s over 225792 candidates; any run's own `[phase]` line
 *  (phase.ts) is where a current figure comes from. Each worker (compile-command.ts `worker()`)
 *  takes the next unclaimed candidate and scores its object the moment it lands; the score runs on
 *  the main thread and overlaps the other workers' subprocesses. On a fan a warm candidate store
 *  answers, that one thread of scoring is what is left to wait for, so a worker may be a
 *  `CandidateScorer` instead and score in its own process.
 *
 *  ONLY the compile moves. The ordering is still core's `rankBy` over the same enumeration, run
 *  afterwards against the memoized scores — so the winner, every tie-break and the `dropped` list
 *  are the same at any `jobs` and wherever a candidate was scored, and a published measurement that
 *  runs through this driver depends on no scheduler. */
export async function decompileRankedParallel(
  name: string,
  asm: string,
  target: TargetDescription,
  targetObj: string,
  opts: RankOptions & {
    /** how many workers compile at once — a count, or a count chosen from the fan's size once it is
     *  enumerated, asked once and before the first `worker()` */
    jobs: number | ((fan: number) => number);
    /** mints one INDEPENDENT async compiler per worker (compile-command.ts `worker()`), or one
     *  that scores its own objects */
    worker: () => CandidateCompiler | CandidateScorer;
  },
): Promise<RankedResult> {
  const backend = opts.backend ?? cBackend;
  const clock = opts.clock;
  const candidates = timed(clock, 'enumerate', () => enumerateRanked(name, asm, target, opts));
  const jobs = Math.max(1, typeof opts.jobs === 'number' ? opts.jobs : opts.jobs(candidates.length));
  if (clock) {
    clock.workers = jobs;
  }
  // keyed by source, which core's enumeration has already deduped on — so it identifies a candidate
  const scored = new Map<string, MatchScore | Error>();
  let done = 0;
  let best: MatchScore | undefined;
  const workers = Array.from({ length: jobs }, () => opts.worker());
  // `rankBy` records every throw as a dropped candidate; a dead engine fails every later score, so
  // it ends the ranking instead.
  let engineFailure: unknown;
  /** One candidate through a worker that scores its own object. The clock is charged the score
   *  the worker timed and, as `compile`, the rest of the round trip; a candidate that rejects is
   *  all `compile`, whichever half refused it. */
  const scoredElsewhere = async (cand: Candidate, worker: CandidateScorer, attemptsUnread: boolean) => {
    const t0 = performance.now();
    let scoreMs = 0;
    try {
      const r = await worker.compileAndScore(targetObj, cand.source, name, backend.id, declarationsOf(cand), {
        attemptsUnread,
      });
      scoreMs = r.scoreMs;
      clock?.charge('score', scoreMs);
      return r.score;
    } finally {
      clock?.charge('compile', performance.now() - t0 - scoreMs);
    }
  };
  const score = async (
    cand: Candidate,
    compile: CandidateCompiler | CandidateScorer,
    attemptsUnread: boolean,
  ): Promise<void> => {
    if (engineFailure) {
      return;
    }
    let result: MatchScore | Error;
    try {
      if (typeof compile === 'function') {
        const obj = await timedAsync(clock, 'compile', () =>
          compile(cand.source, name, backend.id, declarationsOf(cand), { attemptsUnread }),
        );
        try {
          result = timed(clock, 'score', () => scoreObjects(targetObj, obj, name));
        } finally {
          // the object's directory, once scored (scratch.ts): a compile left one per candidate
          releaseScratch(obj);
        }
      } else {
        result = await scoredElsewhere(cand, compile, attemptsUnread);
      }
      best = best === undefined || result.score < best.score ? result : best;
    } catch (e) {
      if (e instanceof EngineFailedError) {
        engineFailure ??= e;
        return;
      }
      // recorded, not thrown: `rankBy` below is what decides whether a refused candidate is
      // survivable (a sibling scored) or fatal (every one failed)
      result = e instanceof Error ? e : new Error(String(e));
    }
    scored.set(cand.source, result);
    opts.onProgress?.(++done, candidates.length, best);
  };
  /** every worker takes the next unclaimed index until `indices` is spent */
  const pool = async (indices: readonly number[], attemptsUnread = false): Promise<void> => {
    let next = 0;
    await Promise.all(
      workers.map(async (compile) => {
        for (;;) {
          const i = next++;
          if (i >= indices.length) {
            return;
          }
          await score(candidates[indices[i]], compile, attemptsUnread);
        }
      }),
    );
    if (engineFailure) {
      throw engineFailure;
    }
  };
  const outcomeOf = (i: number): ProbeOutcome | undefined => {
    const r = scored.get(candidates[i].source);
    return r === undefined ? undefined : r instanceof Error ? { thrown: r } : 'compiled';
  };
  // THE DEFAULT ALONE, THEN THE PROBES, THEN THE REST — the stillborn rule (core stillborn.ts)
  // is asked over a finished probe phase, so the pool's scheduling cannot reach the verdict.
  // `rankBy` asks the same rule over the same memoized outcomes and never reaches an unscored
  // candidate: a fan the rule stops here, it stops there.
  if (candidates.length > 0) {
    await pool([0]);
    let rest = candidates.map((_, i) => i).slice(1);
    if (defaultIsReadableRejection(outcomeOf(0)!)) {
      const probes = probeIndices(candidates);
      await pool(probes);
      const tried = new Set(probes);
      if (stillbornVerdict(candidates, outcomeOf) === null) {
        rest = rest.filter((i) => !tried.has(i));
      } else {
        rest = [];
        opts.onProgress?.(done, done, best);
      }
    }
    // ATTEMPTS UNREAD: the rule reads only the default and the probes, and `rest` holds a probe only
    // when the default is no readable rejection, where the rule reads nothing past the default.
    await pool(rest, true);
  }
  return timed(clock, 'rank', () =>
    rankBy(candidates, name, (source) => {
      const r = scored.get(source);
      if (r === undefined) {
        throw new Error(`internal: a candidate reached ranking unscored (${source.length} bytes)`);
      }
      if (r instanceof Error) {
        throw r;
      }
      return r;
    }),
  );
}
