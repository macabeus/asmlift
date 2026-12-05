// Run asmlift on one function and classify. asmlift never guesses silently: it runs in annotate
// mode, so an unmodelled construct becomes an inline ASMLIFT_ERROR marker (outcome "declined")
// rather than plausible-but-wrong C — the honest counterpart to m2c's M2C_ERROR glue. Gap-free
// output is compiled+scored exactly as the target was built.
import type { DecompilerResult } from '@asmlift/bench-schema';
import type { CandidateCompiler } from '@asmlift/cli/compile-command';
import { type RankOptions, type RankedResult, decompileRanked, decompileRankedParallel } from '@asmlift/cli/rank';
import type { MatchScore } from '@asmlift/cli/score';
import { cBackend } from '@asmlift/core/backend/c';
import { polishFactsOf, polished } from '@asmlift/core/l3/polish/index';
import type { SymbolRef } from '@asmlift/core/l3/symbol-refs';
import { decompile } from '@asmlift/core/pipeline';
import type { Prototypes } from '@asmlift/core/proto';
import type { ContextGlobals } from '@asmlift/core/proto-context';
import { NoScorableCandidateError, type NotCompiledCandidate } from '@asmlift/core/rank';
import type { SymbolInfo, SymbolMap } from '@asmlift/core/symbols';
import type { ResolvedTarget } from '@asmlift/core/target';
import { tallyFanVariations } from '@asmlift/core/variation-tokens';
import { createHash } from 'node:crypto';

import { cachedExtractAsmData } from '../cache';
import { type VendoredCalleeBodies, selectCalleeBodies } from '../cases/callee-bodies';
import { benchCompilerFor } from '../decomp-config';
import { scrub } from '../report/committed';
import type { Toolchain } from '../toolchains';
import { CompilePoolDied, type RowRef, compilePool, lazyWorker } from './compile-pool';
import { compilerErrorLines } from './outcome';
import { assessQuality } from './quality';

/** `declarations` is the fourth argument for the same reason the candidate compiler has one: a
 *  source that NAMES a project global must be compiled with that global declared, and the
 *  declaration belongs in the compiler's own prelude slot rather than glued onto the front of the
 *  source — the prelude already carries `C_TYPEDEFS`, so a hand-concatenated block redefines
 *  `s16`/`s32` and the compile fails for a reason that has nothing to do with the candidate.
 *  Optional: a scorer whose rows declare nothing ignores it. */
export type Scorer = (candC: string, sym: string, obj: string, declarations?: string) => Promise<MatchScore>;

/** THE INPUTS one benchmark row hands asmlift — the asm-data side table, the row's prototypes,
 *  the candidate compiler and the vendored symbol map — as the single options object both phases
 *  below are driven with.
 *
 *  Exported because `bench fan` re-enters the SAME ranked path for one row, and a fan enumerated
 *  under options assembled a second time is a fan of a different configuration: docs/ranked-repro.md
 *  documents a 112,896-vs-135,936 spread between two checkouts of one project, and a dropped
 *  `symbols` here reproduces exactly that class of discrepancy while printing the row's own id
 *  beside it. Built ONCE, here, and read by every driver that claims to show what the benchmark
 *  measured.
 *
 *  The return type is ANNOTATED rather than inferred, and that annotation is the guard the
 *  paragraph above asks for: an inferred object literal accepts a misspelled option silently, and
 *  a mistyped option is a dropped one. With `RankOptions` named, tsc answers "'symbolz' does not
 *  exist in type 'RankOptions'. Did you mean to write 'symbols'?".
 *
 *  `sym` is a REQUIRED parameter and not an optional one on the end, although the parameter list is
 *  what `bench sweep --base` calls across two trees (run/sweep.ts's floor note). An optional symbol
 *  would let a caller silently ask for a side table scoped to nothing, which on a CodeWarrior object
 *  is another function's jump table; a required one moves `Function.length` from 3 to 4, which is
 *  what run/sweep-driver.ts refuses a too-old base tree by. */
export function rankOptionsFor(
  tc: Toolchain,
  codegen: ResolvedTarget,
  obj: string,
  sym: string,
  prototypes?: Prototypes,
  contextCompile?: CandidateCompiler,
  symbols?: SymbolMap,
  // Optional but with NO default, so `Function.length` counts it — which is how `bench sweep --base`
  // tells this signature from the one whose eighth place held the bare set of context aggregates
  // behind a default (length 7). A driver that passed one tree's argument to
  // the other would lift a side without the context its own rows read, and a moved `src` would
  // read as a decompiler change (run/sweep-driver.ts `contextArgument`).
  contextGlobals?: ContextGlobals,
  // THE BODIES THE CLI READS OFF THE LINKED ELF, frozen by `bench vendor` (cases/callee-bodies.ts),
  // with the asm the lift reads: the lift is handed the ones the CLI's own rule selects at these
  // prototypes, this map and this object's relocations (`selectCalleeBodies`), so a row publishes
  // what its repro script prints. Optional with no default, so `Function.length` counts it (9).
  elfBodies?: { asm: string; vendored: VendoredCalleeBodies },
): RankOptions {
  // Side-table: extract the data-section jump table + relocations from the SAME target object so a
  // dense MIPS/PPC switch can recover, reading the section that defines `sym` — a CodeWarrior object
  // gives a translation unit one `.text` per part, all at address 0, and a whole-object dump would
  // measure a jump table's base from whichever section happened to be printed last. Best-effort — a
  // missing/failed objdump (or agbcc, whose table is inline) yields `undefined`.
  let asmData;
  try {
    asmData = cachedExtractAsmData(obj, codegen.target, sym);
  } catch {
    asmData = undefined;
  }
  const compile = rowCompiler(tc, codegen, contextCompile);
  const calleeBodies =
    elfBodies &&
    selectCalleeBodies(elfBodies.asm, sym, codegen.target, prototypes, symbols, asmData?.relocs, elfBodies.vendored);
  return {
    ...(prototypes ? { prototypes } : {}),
    ...(asmData ? { asmData } : {}),
    compile,
    // the project's vendored symbol map (names + declaration shapes). The '/raw-globals'
    // ranked variation rides along, so a symbol-fed row can never score worse than without.
    ...(symbols ? { symbols } : {}),
    ...(contextGlobals ? { contextGlobals } : {}),
    ...(calleeBodies ? { calleeBodies } : {}),
    // the readability polish and the role names (core l3/polish/, l3/names.ts), as the CLI the repro
    // script runs prints them: print-only, so no candidate scores differently
    backend: polished(cBackend, polishFactsOf(codegen.target)),
  };
}

/** The compiler a row's candidates are ranked with — here and on every compile thread of its pool
 *  (compile-worker.ts). On the REAL tier, the project-context compile (headers + extern globals), so
 *  an emission referencing them scores in the same context m2c is scored in — symmetric, and exactly
 *  how a user's own project would recompile the decompiled function. On the synthetic tier (no
 *  context), the generated decomp.yaml compiler (the unconfigured user path; the pooled pair's is
 *  @asmlift/toolchains' own), at the row's flags. This is what lets recovered GLOBALS (a bare
 *  `gSym`) compile at all. */
export function rowCompiler(
  tc: Pick<Toolchain, 'id'>,
  codegen: Pick<ResolvedTarget, 'cflags'>,
  contextCompile?: CandidateCompiler,
): CandidateCompiler {
  return contextCompile ?? benchCompilerFor(tc.id, codegen.cflags);
}

/** Phase 2 alone: the row's WHOLE ranked fan, every candidate carrying its variations, its score and
 *  the source it was scored from (`Scored extends Candidate`).
 *
 *  `runAsmlift` publishes four facts out of this object — the winner's variations and source, the
 *  dropped list and the withheld list — and drops `candidates` on the floor. `bench fan` is the
 *  one supported way to read them. The harness ranks the same way with a big fan's compiles spread
 *  over threads (`rankRow`), and so publishes what this one-worker call would. */
export function asmliftFan(
  codegen: ResolvedTarget,
  sym: string,
  asm: string,
  obj: string,
  opts: ReturnType<typeof rankOptionsFor> & Pick<RankOptions, 'onProgress' | 'onEnumerationError'>,
): Promise<RankedResult> {
  return decompileRanked(sym, asm, codegen.target, obj, opts);
}

/** How many worker processes compile and score a big fan's candidates, and how big a fan must be to
 *  get them.
 *
 *  The tier's queue hands out its costliest rows first (run/queue.ts `claimOrder`), so a tier ends
 *  no sooner than its costliest row does, however many shards drain the rest. Workers shorten
 *  exactly those rows and add no compile: the same candidates compile, spread over more cores for
 *  the minutes the other shards are still busy with cheap rows. The size is where a worker's start
 *  (a module load and the row's case rebuilt) stops mattering beside the compiles it takes over; the
 *  count is what the other shards leave idle once they reach the tier's cheap tail, and what the
 *  workers may weigh: one that scores its objects holds about 40 MB more than one that only
 *  compiles, and three of those weigh no more than the four compile-only workers a big fan had
 *  (docs/bench-cost.md). */
export const ROW_COMPILE_WORKERS = 3;
export const PARALLEL_FAN = 500;
/** How big a fan must be for its compiles to leave the shard at all, into ONE worker process, on a
 *  host where that pays: on Linux every spawn forks the shard and costs what the shard weighs, and
 *  from a small worker it does not (compile-pool.ts). Below it the shard compiles the row itself,
 *  as a one-worker ranking.
 *
 *  A fan this size and under PARALLEL_FAN starts in the shard too, and its worker starts only once
 *  the row has run a compiler WORKER_AFTER times (compile-pool.ts `lazyWorker`): a worker's start
 *  — a module load, the row's case rebuilt and a namespace stamp, about a second — is repaid by
 *  the spawns it takes over, and a candidate the store answers spawns nothing. So a row a warm
 *  store answers whole starts no worker, and a cold row, or one on a toolchain whose store is
 *  refused, starts its worker within its first candidates. */
export const WORKER_FAN = 16;
/** How many times a mid-sized fan runs a compiler in the shard before its worker starts. Past the
 *  audit sample of most rows the store answers (one key in fifty, recompiled to check the
 *  store), and no higher: each of these compiles spawns from the shard, which a row that compiles
 *  its whole fan pays on top of its worker's start (docs/bench-cost.md). */
export const WORKER_AFTER = 4;

/** WORKER_FAN where the band pays, PARALLEL_FAN elsewhere: macOS libuv starts children with
 *  posix_spawn, whose cost does not grow with the parent, so a mid-sized fan there would pay a
 *  worker's start for nothing. Exported so the choice is testable on either host. */
export const workerFanFor = (platform: string = process.platform): number =>
  platform === 'linux' ? WORKER_FAN : PARALLEL_FAN;

/** The ranked pass the harness publishes: `asmliftFan`'s ranking, with a big fan's compiles spread
 *  over `ROW_COMPILE_WORKERS` worker processes (compile-pool.ts), each scoring the objects it
 *  builds, and, on Linux, a mid-sized fan's compiles moved into one once the row has run a compiler
 *  `workerAfter` times (0: from its first candidate). The ranking orders the same memoized scores
 *  at any worker count and wherever a candidate compiled or was scored, so every published field
 *  is the same; only `rankSeconds` depends on the workers. Exported for the test that ranks one
 *  row both ways. */
export async function rankRow(
  codegen: ResolvedTarget,
  sym: string,
  asm: string,
  obj: string,
  opts: ReturnType<typeof rankOptionsFor> & Pick<RankOptions, 'onProgress'>,
  row: RowRef,
  workerAfter: number = WORKER_AFTER,
): Promise<RankedResult> {
  const compile = opts.compile!;
  let fanned = 0;
  const pool = compilePool(row);
  try {
    return await decompileRankedParallel(sym, asm, codegen.target, obj, {
      ...opts,
      jobs: (fan) => ((fanned = fan) >= PARALLEL_FAN ? ROW_COMPILE_WORKERS : 1),
      worker: () =>
        fanned >= PARALLEL_FAN
          ? pool.scorer()
          : fanned >= workerFanFor()
            ? lazyWorker(compile, pool.worker, workerAfter)
            : compile,
    });
  } finally {
    await pool.close();
  }
}

/** HOW BIG THIS ROW'S FAN WAS — every spelling enumeration emitted.
 *
 *  `rankBy` (core rank.ts) puts each enumerated candidate into EXACTLY ONE of four lists: scored,
 *  dropped (the scorer threw), withheld (it scored and was refused publication) or — on a fan it
 *  declared stillborn — not compiled. So the fan is their sum, and `candidates.length` alone is not
 *  it — on `kleod:ProcessInputAndUpdateEntities:agbcc` the refused half is 51,840 spellings. A
 *  ranked RESULT has no fourth list: a stillborn fan throws.
 *
 *  Free: four lengths off an object the ranked pass already returned. */
export function fanSize(r: {
  candidates: unknown[];
  dropped: unknown[];
  withheld: unknown[];
  notCompiled?: unknown[];
}): number {
  return r.candidates.length + r.dropped.length + r.withheld.length + (r.notCompiled?.length ?? 0);
}

/** …and the fan of a row whose ranking THREW, which is where the artifact's `noncompile` rows come
 *  from. `rankBy` throws `NoScorableCandidateError` when every spelling was refused, carrying both
 *  refusal lists — so the fan is known there, and a row whose WHOLE fan failed would otherwise be
 *  exactly the row with no price recorded.
 *
 *  `undefined` for anything else, deliberately. The same `catch` also sees scorer infrastructure
 *  errors, and a 0 published there would read as "this row enumerates nothing" — a claim about the
 *  row, where the truth is that nobody counted. */
export function fanSizeOfError(e: unknown): number | undefined {
  const fan = refusedFan(e);
  return fan === undefined ? undefined : fanSize(fan);
}

/** The whole fan of a row whose every candidate was refused, as ranking's partition with nothing
 *  scored — `undefined` for any other throw, for the reason `fanSizeOfError` gives. */
function refusedFan(e: unknown): RefusedFan | undefined {
  return e instanceof NoScorableCandidateError
    ? { candidates: [], dropped: e.dropped, withheld: e.withheld, notCompiled: e.notCompiled }
    : undefined;
}

/** WHAT A STOP BET ON, as one short value: the not-compiled candidates' sources in enumeration
 *  order, scratch paths scrubbed (a cold run re-mints them in embedded asm comments). The count
 *  reads only the roster, so a re-lift that keeps the variation names keeps it too while every text
 *  under the stop changes; this is what moves then. */
export function notCompiledDigest(notCompiled: readonly NotCompiledCandidate[]): string {
  // `cache.ts`'s `sha` of the scrubbed sources joined by NUL, fed a source at a time: the joined
  // string of a 51,000-candidate stillborn fan was a ~440 MB transient at the row's memory peak.
  const h = createHash('sha256');
  notCompiled.forEach((n, i) => {
    if (i > 0) {
      h.update('\0');
    }
    h.update(scrub(n.source));
  });
  return h.digest('hex').slice(0, 16);
}

type RefusedFan = Pick<RankedResult, 'candidates' | 'dropped' | 'withheld'> & {
  notCompiled: NotCompiledCandidate[];
};

/** The text a row's markers are cut from: the compiler's, which is the CAUSE of a ranking that
 *  threw — `rankBy` composes its own sentences around it (on a stillborn fan, opening on the
 *  verdict) and a marker is a compiler line, not one of ours. Any other throw is its own text. */
function compilerText(e: unknown): string {
  return e instanceof NoScorableCandidateError && e.cause instanceof Error
    ? e.cause.message
    : String((e as Error).message ?? e);
}

/** Wall seconds since `t0`, at the resolution a cost is read at. Two decimals: the fastest rows
 *  rank in tens of milliseconds and a whole-second field would publish `0` for most of the
 *  synthetic tier. */
const secondsSince = (t0: number): number => Number(((Date.now() - t0) / 1000).toFixed(2));

// asmlift runs in its differ-ranked production mode (`rankRow`): genuinely-ambiguous variations
// (param signedness, divergent-if branch sense) become candidates and the objdiff score picks the
// winner — single-shot `decompile` would under-score what asmlift can match. Every candidate
// compiles with the row's compiler (`rowCompiler`) and is scored against the row's target object.
export async function runAsmlift(
  tc: Toolchain,
  codegen: ResolvedTarget,
  sym: string,
  asm: string,
  obj: string,
  row: RowRef,
  prototypes?: Prototypes,
  contextCompile?: CandidateCompiler,
  symbols?: SymbolMap,
  onProgress?: RankOptions['onProgress'],
  contextGlobals?: ContextGlobals,
  calleeBodies?: VendoredCalleeBodies,
): Promise<DecompilerResult> {
  const opts = rankOptionsFor(
    tc,
    codegen,
    obj,
    sym,
    prototypes,
    contextCompile,
    symbols,
    contextGlobals,
    calleeBodies && { asm, vendored: calleeBodies },
  );
  // Phase 1 — single-shot decompile in annotate mode: every detected gap becomes an inline
  // ASMLIFT_ERROR marker plus a structured diagnostic. Gapped ⇒ outcome "declined", never
  // scored (the marker could compile via an implicit declaration and grade meaningless code).
  // Gap-free ⇒ proceed to ranked scoring.
  // Run exactly ONCE, with the map: the core lowering spells every known map-induced escape
  // legally (the addr-intify and the comparison-path rules), so a map can no longer turn a
  // clean function into a decline — there is no never-worse fallback pass to arbitrate.
  let annotated: string;
  const usedSymbols = Boolean(symbols);
  try {
    const dec = decompile(sym, asm, codegen.target, { ...opts, onGap: 'annotate' });
    if (dec.diagnostics.length > 0) {
      return {
        decompiler: 'asmlift',
        ...(usedSymbols ? { symbolMap: true as const } : {}),
        outcome: 'declined',
        source: dec.source,
        score: null,
        maxScore: null,
        compileErrors: null,
        quality: assessQuality(dec.source),
        errorMarkers: dec.diagnostics.map((d) => `${d.stage}: ${firstLine(d.reason)}`),
      };
    }
    annotated = dec.source;
  } catch (e) {
    // Backstop: annotate mode is designed not to throw; anything that still does produced no
    // usable output — the honest "failed".
    const msg = compilerText(e);
    return {
      decompiler: 'asmlift',
      ...(usedSymbols ? { symbolMap: true as const } : {}),
      outcome: 'failed',
      source: msg,
      score: null,
      maxScore: null,
      compileErrors: null,
      quality: assessQuality(''),
      errorMarkers: [firstLine(msg)],
    };
  }

  // Phase 2 — rank candidates (compile + objdiff-score each) and take the differ-picked best.
  // CLOCKED, from here: this is the ranked pass and nothing else — not the target build, not the
  // phase-1 annotate, not m2c. The runner's per-row `(12.3s)` log line is the whole row and is
  // published nowhere; this is the part that scales with the fan.
  //
  // ONLY THE RANKING sits inside the `try`, because only its throw is a verdict. The fan tally
  // parses every candidate's variations and throws on a name the registry does not hold, or whose
  // parts are not signedness first and in kind order (`variationsDefect`): that is a harness
  // defect, and caught here it would publish a match as `noncompile`. It propagates instead, from
  // both paths below, and the runner reports the row as missing.
  const rankT0 = Date.now();
  let ranked: RankedResult;
  try {
    ranked = await rankRow(codegen, sym, asm, obj, { ...opts, ...(onProgress ? { onProgress } : {}) }, row);
  } catch (e) {
    if (e instanceof CompilePoolDied) {
      throw e;
    }
    // A throw here is recorded as noncompile with the phase-1 source: usually a candidate
    // compile failure (a real emitter defect — core's assertDerefsTyped guards the deref
    // family), but this also catches scorer infrastructure errors; the diagnostics say which.
    const msg = compilerText(e);
    // The seconds were spent whichever throw this is, so they are recorded either way; the fan is
    // recorded only when the error actually carries it (`refusedFan`), which is the
    // every-spelling-refused case and not a scorer that died.
    const fan = refusedFan(e);
    return {
      decompiler: 'asmlift',
      ...(usedSymbols ? { symbolMap: true as const } : {}),
      outcome: 'noncompile',
      ...(fan === undefined ? {} : { fanSize: fanSize(fan), fanVariations: tallyFanVariations(fan) }),
      // …and how much of that fan was never compiled — a stillborn fan's cost is what it did NOT
      // spend, and `fanSize` alone would read as if every one of those had been.
      ...(fan === undefined || fan.notCompiled.length === 0
        ? {}
        : { fanNotCompiled: fan.notCompiled.length, fanNotCompiledDigest: notCompiledDigest(fan.notCompiled) }),
      rankSeconds: secondsSince(rankT0),
      source: annotated,
      score: null,
      maxScore: null,
      compileErrors: countCompileErrors(msg),
      quality: assessQuality(annotated),
      errorMarkers: compilerErrorLines(msg),
    };
  }
  const best = ranked.winner;
  const s = best.score;
  return {
    decompiler: 'asmlift',
    ...(usedSymbols ? { symbolMap: true as const } : {}),
    // Provenance of the WINNER: which candidate spelling the differ picked, and (map rows)
    // which map symbols its output references — best.symbolRefs is derived in core from the
    // exact tree the winning source was emitted from (post-DCE value refs only; call targets
    // excluded). A raw-globals winner names nothing ⇒ the honest empty list.
    winnerVariations: best.variations,
    // …and WHAT THE FAN COST, which is the row's own share of what a `bench run` spends. The
    // count is every spelling enumerated (the two refusal lists below are the rest of it); the
    // seconds are this machine's price for that count, cache state included.
    fanSize: fanSize(ranked),
    // …and which variations that count is made of, so the candidates that lost are published as
    // counts beside the winner that did not.
    fanVariations: tallyFanVariations({ ...ranked, notCompiled: [] }),
    rankSeconds: secondsSince(rankT0),
    // Spellings that FAILED TO BUILD. rankBy drops them so a broken sibling cannot sink a
    // candidate that compiles — but dropping them SILENTLY published a clean win over a
    // hidden failure, which is exactly what a scoring harness must not do.
    ...(ranked.dropped.length ? { droppedCandidates: ranked.dropped } : {}),
    // Spellings that BUILT and were then withheld for want of a byte-exact proof. Same rule as
    // above and a different fact: nothing failed, so folding the two would make `[dropped]`
    // report compile errors that never happened.
    ...(ranked.withheld.length ? { withheldCandidates: ranked.withheld } : {}),
    ...(usedSymbols ? { symbolsUsed: symbolsUsedFrom(best.symbolRefs) } : {}),
    outcome: s.match ? 'match' : 'nonmatch',
    source: best.source,
    score: s.score,
    maxScore: s.rows,
    compileErrors: null,
    breakdown: s.breakdown,
    quality: assessQuality(best.source),
  };
}

function firstLine(s: string): string {
  return s.split('\n')[0].slice(0, 200);
}

/** The report's human spelling of one map symbol's declaration shape ("struct Unk_03004C20
 *  (24 B)", "u16[]", "scalar u8", "code") — pre-formatted HERE so the schema and the web UI
 *  never learn SymbolInfo's field vocabulary. Name-only symbols (no shape facts) get none. */
export function symbolShape(info: SymbolInfo): string | undefined {
  if (info.kind === 'code') {
    return 'code';
  }
  switch (info.shape) {
    case 'struct': {
      const size = info.size !== undefined ? ` (${info.size} B)` : '';
      return `struct ${info.structName ?? '?'}${size}`;
    }
    case 'array':
      if (info.elemSize === undefined) {
        return 'array';
      }
      // Only a genuine scalar width spells an int type — a struct-element array (e.g. 28 B
      // elements) must not masquerade as a `u224[]`.
      return SCALAR_BYTES.has(info.elemSize)
        ? `${intType(info.elemSize, info.elemSigned ?? false)}[]`
        : `array (${info.elemSize} B/elem)`;
    case 'scalar':
      if (info.size === undefined) {
        return 'scalar';
      }
      return SCALAR_BYTES.has(info.size)
        ? `scalar ${intType(info.size, info.signed ?? false)}`
        : `scalar (${info.size} B)`;
    case 'pointer':
      return 'pointer';
    default:
      return undefined;
  }
}

const SCALAR_BYTES = new Set([1, 2, 4, 8]);
const intType = (bytes: number, signed: boolean): string => `${signed ? 's' : 'u'}${bytes * 8}`;

/** The winning candidate's map references as the schema's provenance rows — name plus the
 *  pre-formatted shape, sorted by name, uncapped. Absent refs (a '/raw-globals' winner names
 *  nothing) become the honest empty list: the map was in scope, the winner used none of it.
 *
 *  SYNTHESIZED refs are excluded, and that is what keeps this field meaning what it says. Since
 *  the map-less declaration round, `Candidate.symbolRefs` is the union of the map's symbols and
 *  the names read out of the asm's own pool (core rank.ts) — a name the map never knew carries
 *  `synthesized: true`. This field answers "which MAP symbols did the winner use", the question
 *  the symbolMap A/B is about, so a synthesized name would be a different fact under the same
 *  key. Measured by re-enumerating the dataset outside the harness: of the 160 real rows that
 *  enumerate standalone (the other 92 decline without the harness's asmData/prototypes), 7 name
 *  a pool symbol their own project's vendored map does not know — 17 distinct names, from
 *  pokeemerald's `BattleScript_*` labels to sa3's `ewram_end`. Without the filter those would
 *  appear as map provenance the A/B never granted. */
export function symbolsUsedFrom(refs: SymbolRef[] | undefined): { name: string; shape?: string }[] {
  return (refs ?? [])
    .filter((r) => !r.synthesized)
    .map((r) => {
      const shape = symbolShape(r.info);
      return { name: r.name, ...(shape ? { shape } : {}) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Best-effort count of distinct compiler diagnostics in a captured error string. */
export function countCompileErrors(stderr: string): number {
  const errs = (stderr.match(/\berror:/gi) ?? []).length;
  return errs > 0 ? errs : 1;
}
