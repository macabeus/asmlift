// asmlift — the CROSS-RUN candidate-object cache.
//
// A candidate compile is a pure function of (translation-unit bytes, symbol) GIVEN a fixed
// toolchain — so the same TU compiled by a later run of the same toolchain can be served from
// disk instead of re-run. Within ONE run there is nothing to reuse (`rank.ts` dedups candidate
// sources by value before any compile); the reuse is ACROSS runs, because admitting a variation
// preserves the flag-off branch verbatim.
//
// Everything hard about this module is the word "GIVEN". A stored object served after the
// toolchain moved is a claim about a compiler that no longer produced it: it compiles, it
// scores, and it is silently wrong. Three devices keep that from happening, and not one of them
// is a version constant somebody has to remember to bump:
//
//   1. The NAMESPACE, supplied by the caller as a `stamp()` thunk — a MEASUREMENT of the whole
//      compile pipeline (binary bytes AND WHAT THOSE BINARIES DELEGATE TO, flags, every file the
//      command names, the harness code that shapes the compiler's input, and the object bytes the
//      pipeline produces for one fixed probe TU). Anything the stamp does not see is a hole;
//      `stamp()` may answer NOT_CACHEABLE and this module then refuses, loudly, for the process.
//   2. A per-KEY refusal for a TU whose object is not a function of its own bytes —
//      candcache-reads.ts: a TU that reads a file, hands its assembler one, or bakes its own path
//      or the wall clock into the object.
//   3. `verify` mode — compile anyway, compare stored against fresh IN BOTH DIRECTIONS (a stored
//      object against a fresh rejection is as wrong as differing bytes, and it is the direction
//      that silently drops a candidate), count and report. `on` mode runs that same comparison on
//      a SAMPLED fraction of the keys it serves, every run, because the two gates this project
//      trusts most compare OUTCOMES and a stale object is served identically on the base and on
//      the head: `bench regression` and `bench diff` both go green on a cache defect, so a serving
//      mode that never compiles anything is a mode nothing can audit.
//
// ON BY DEFAULT: unset means `on`. `ASMLIFT_CANDCACHE=1|on|true|yes` serves too; `=verify`
// compiles and compares; `0` / `off` / `false` / `no` — and a SET-BUT-EMPTY value — bypass the
// module entirely; and ANYTHING ELSE is refused out loud rather than quietly treated as "on".
import { CompilerRejection } from '@asmlift/core/compiler-diagnostics';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { platform, release, tmpdir, version } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';

import { shellProgramText } from './shell-text';

/** A `stamp()` that returns this is saying: the object this pipeline produces is NOT a pure
 *  function of its input bytes, so NOTHING may be cached for it. `ido7.1` bakes the absolute
 *  path of its input `.c` into the object; the probe measures that rather than listing it. */
export const NOT_CACHEABLE = ' NOT_CACHEABLE ';

export type CandCacheMode = 'off' | 'on' | 'verify';

const say = (msg: string): void => {
  process.stderr.write(`[candcache] ${msg}\n`);
};
/** What this module says about its own configuration, held until a cache is first asked for: a
 *  process that never builds one prints none of it. */
const configNotes: string[] = [];
const sayOnUse = (msg: string): void => {
  configNotes.push(msg);
};
const sayConfigNotes = (): void => {
  for (const msg of configNotes.splice(0)) {
    say(msg);
  }
};

// ---------------------------------------------------------------------------------------------
// MODE. The parse is deliberately closed: an unrecognised value is OFF and LOUD, never "on".
// The two ways an open parse goes wrong are both silent: `VERIFY` falling through to SERVE loses
// the audit mode to a capitalisation and reports `{"hit":…}` looking clean, and `false`/`no` — the
// two spellings a person reaches for to disable it — enabling it.
/** Every spelling that means OFF. Exported because a SECOND copy of this list is how a spelling
 *  this module calls off gets treated as something else somewhere that matters: a globalSetup that
 *  compares against `'0'` and `'off'` alone forces `verify` — which stores every key and appends to
 *  a SHARED `MISMATCHES.log` — for `false`, `no` and the set-and-empty state, all three of which
 *  the docs describe as "touches no disk". Reuse the list; do not restate it. */
export const OFF_WORDS = new Set(['', '0', 'off', 'false', 'no', 'n', 'disable', 'disabled']);
/** Every spelling that means SERVE. Same reason. */
export const ON_WORDS = new Set(['1', 'on', 'true', 'yes', 'y', 'enable', 'enabled']);
// UNSET and SET-BUT-EMPTY are two different states and mean two different things now.
//
//   UNSET is ON. That is this module's default, and the reason is that the variable was set in no
//   shell profile, no `.envrc` and no CI job on any machine this repo is developed on — so the
//   cache shipped inert for everyone. A default nobody turns on is a default of `off` written the
//   long way.
//
//   SET-BUT-EMPTY is OFF, and it SAYS SO once. `ASMLIFT_CANDCACHE=` arises two ways that point in
//   opposite directions — a deliberate one-shot bypass, and an unexpanded `$SOMETHING` — so either
//   reading is a guess. `off` is the guess whose cost is a cold start rather than a served object,
//   and the stderr line makes the surprise loud instead of leaving a reader to infer it from a
//   missing `[candcache]` line.
const RAW_ENV = process.env.ASMLIFT_CANDCACHE;
const UNSET = RAW_ENV === undefined;
const RAW = (RAW_ENV ?? '').trim();
const LOWER = RAW.toLowerCase();
// `ASMLIFT_BENCH_CACHE=0` is documented (apps/benchmark/src/cache.ts) as "bypass the benchmark's
// caches". It has to mean this one too, or a developer bisecting a suspect row bypasses half the
// caching in the harness and still gets candidate objects off disk.
const BENCH_CACHE_OFF = process.env.ASMLIFT_BENCH_CACHE === '0';
const MODE: CandCacheMode = ((): CandCacheMode => {
  if (UNSET) {
    return BENCH_CACHE_OFF ? 'off' : 'on';
  }
  if (LOWER === 'verify') {
    return BENCH_CACHE_OFF ? 'off' : 'verify';
  }
  if (OFF_WORDS.has(LOWER)) {
    return 'off';
  }
  if (ON_WORDS.has(LOWER)) {
    return BENCH_CACHE_OFF ? 'off' : 'on';
  }
  sayOnUse(
    `REFUSED reason=unrecognised-mode ASMLIFT_CANDCACHE=${JSON.stringify(RAW)} — the cache is OFF. ` +
      `Say 0/off to disable, 1/on to serve, verify to audit.`,
  );
  return 'off';
})();
if (!UNSET && LOWER === '') {
  sayOnUse(
    `ASMLIFT_CANDCACHE is SET AND EMPTY — the cache is OFF. Unset now means ON, so "set to nothing" ` +
      `is no longer the same state as "not set"; say 1/on to serve, verify to audit.`,
  );
}
// The bypass is only worth a line where it CHANGED the answer, and the test for that is whether
// ASMLIFT_CANDCACHE would have SERVED on its own — not whether it failed to say `off`. An
// unrecognised value already lands on `off` through the closed parse above, so a line blaming the
// bypass for it prints a second, WRONG cause beside the true one, and the wrong one is the
// actionable-looking one: unsetting ASMLIFT_BENCH_CACHE will not turn that cache on.
if (BENCH_CACHE_OFF && (UNSET || LOWER === 'verify' || ON_WORDS.has(LOWER))) {
  sayOnUse(
    `OFF because ASMLIFT_BENCH_CACHE=0 bypasses every cache in the harness, ` +
      `ASMLIFT_CANDCACHE=${UNSET ? '<unset, which means on>' : RAW} included`,
  );
}

/** The mode this process is running in — `on` unless ASMLIFT_CANDCACHE (or ASMLIFT_BENCH_CACHE=0)
 *  says otherwise. */
export const cacheMode = (): CandCacheMode => {
  sayConfigNotes();
  return MODE;
};

const STATS: Record<string, number> = Object.create(null) as Record<string, number>;
const bump = (k: string, n = 1): void => {
  STATS[k] = (STATS[k] ?? 0) + n;
};
/** Keys `get` withheld for an audit that has not come back yet, one set per live instance. Read
 *  at report time as `sampledPending`, which is what makes `sampled` reconcile in `cacheStats`. */
const pendingAudits = new Set<Set<string>>();

/** Counters for the run's `[candcache]` line: hit / failHit / miss / stored / failStored /
 *  sampled / verified / verifiedFail / mismatch / refused / refusedKeys / pruned*, plus the four
 *  that say a STORE declined the answer it was handed — putUnreadable / putEmpty / putUnstorable /
 *  failUnstorable, none of which fails anything and each of which otherwise leaves a store that
 *  never warms looking like one that was never asked to. Those four are outside the sampling
 *  identity below on purpose: they are about writing, not about auditing. `verified` and
 *  `verifiedFail` count audits that AGREED (a stored object, a stored rejection); a disagreement
 *  in either direction is `mismatch` and nothing else, so the three never have to be read against
 *  each other to learn whether the store was right. Empty object when nothing happened.
 *
 *  `sampled` COUNTS WITHHOLDINGS, NOT AUDITS, and the difference is not cosmetic: a withheld key
 *  whose fresh compile never arrives (a spawn failure, the 120 s timeout, a signal — the caller
 *  then stores nothing, because a transient stored as a rejection would drop that candidate on
 *  every future run) is a sample that was paid for and never compared. Read alone, `sampled: 700`
 *  claims 700 audits that did not happen, and the doc's survival arithmetic rests on that number.
 *  So the withholdings ACCOUNT FOR THEMSELVES, exactly:
 *
 *      sampled = verified + verifiedFail + mismatch + sampledStale + sampledAbandoned + sampledPending
 *
 *  `sampledStale` — the audit ran and the store had nothing left to compare (a sibling shard's
 *  prune); `sampledAbandoned` — the caller came back empty and took the withheld answer instead;
 *  `sampledPending` — still outstanding at the moment this is read. A gap between the two sides is
 *  a bug in this module, and a test asserts the identity rather than trusting it.
 *
 *  IN `on` MODE. `verified`/`verifiedFail`/`mismatch` also count `verify` mode's audit of EVERY
 *  key, where nothing is withheld and `sampled` is absent. And a store corruption caught on the
 *  `put` path is `objectCorrupt`, NOT `mismatch`, precisely so that it cannot break this identity:
 *  it is a disagreement (`cacheMismatches()` counts it, and the run fails) but it is not an audit
 *  of a withheld key. */
export const cacheStats = (): Record<string, number> => {
  sayConfigNotes();
  let pending = 0;
  for (const set of pendingAudits) {
    pending += set.size;
  }
  return pending === 0 ? { ...STATS } : { ...STATS, sampledPending: pending };
};
/** This process's lookups so far, as the two sums that say whether a compile ran a compiler:
 *  `served` (hit + failHit) is what a store answered, `compiled` (miss + sampled) what it left to
 *  the compiler — a key it does not hold, or one withheld for an audit. A compile that moves
 *  neither met no store at all (the mode is off, or its namespace was refused), so it compiled
 *  too. Workers' counters join at `absorbCacheStats`; read around one compile, the difference is
 *  that compile's. Reads only: unlike `cacheStats`, it prints nothing. */
export const cacheLookups = (): { served: number; compiled: number } => ({
  served: (STATS.hit ?? 0) + (STATS.failHit ?? 0),
  compiled: (STATS.miss ?? 0) + (STATS.sampled ?? 0),
});
/** Add another thread's counters to this one's — a worker thread compiling for this process keeps
 *  its own module state, and the run's `[candcache]` line and `cacheMismatches` gate are this
 *  thread's. */
export function absorbCacheStats(stats: Readonly<Record<string, number>>): void {
  if ((stats.sampledPending ?? 0) > 0) {
    throw new Error(`a compile thread ended with ${stats.sampledPending} sampled audit(s) still pending`);
  }
  for (const [k, n] of Object.entries(stats)) {
    bump(k, n);
  }
}

/** The sample seed this process audits with — handed to a compile thread so its selection is the
 *  one the `[candcache]` line's `seed=` replays. */
export const cacheSampleSeed = (): string => SAMPLE_SEED;
/** How many stored answers disagreed with the truth — `mismatch` from the sampled/verify AUDIT
 *  plus `objectCorrupt` from a `put` finding `objects/<sha>` holding bytes it is not named after.
 *  Both mean the store served (or would have served) bytes the compiler did not produce, and the
 *  gate that reads this must FAIL rather than print; they are counted apart because only the first
 *  is an audit, and `sampled` reconciles against the audits alone. */
export const cacheMismatches = (): number => (STATS.mismatch ?? 0) + (STATS.objectCorrupt ?? 0);
/** The exit status a stored-vs-fresh disagreement gets, from a `bench run` shard and from the
 *  orchestrator over those shards: a code of its own, so a run the store failed reads apart from a
 *  run that failed for any other reason. */
export const CACHE_MISMATCH_EXIT = 3;

// WHERE THE STORE LIVES. `??` catches only `undefined`, and an empty string is a PATH — a relative
// one, meaning the CURRENT DIRECTORY. Taken at face value `ASMLIFT_CANDCACHE_DIR=` puts `ns/`,
// `objects/` and `MISMATCHES.log` wherever the process happens to be standing; the pruner then
// walks and DELETES from a two-level `objects/<dir>/<file>` layout that is a very ordinary build-output
// shape (measured: a planted 200 KB build artifact removed by one `prunedObjects`). It is the same
// unexpanded-`$SOMETHING` shape `ASMLIFT_CANDCACHE=` is guarded against, and it is live whenever
// the mode serves — which, unset, it does. A non-empty value is resolved ONCE, here, so a relative
// store cannot mean two directories in one process.
const DEFAULT_ROOT = join(tmpdir(), 'asmlift-candcache');
const RAW_ROOT = process.env.ASMLIFT_CANDCACHE_DIR;
const ROOT = ((): string => {
  if (RAW_ROOT === undefined) {
    return DEFAULT_ROOT;
  }
  if (RAW_ROOT.trim() === '') {
    sayOnUse(
      `ASMLIFT_CANDCACHE_DIR is SET AND EMPTY — an empty path is the CURRENT DIRECTORY, which is ` +
        `never what that means. Using the default store ${DEFAULT_ROOT}; say a path to move it.`,
    );
    return DEFAULT_ROOT;
  }
  return resolve(RAW_ROOT);
})();
const OBJECTS = join(ROOT, 'objects');
/** Where `verify` mode records a stored-vs-fresh disagreement, so a GATE IN ANOTHER PROCESS can
 *  read it. The stderr line is for a human watching a run; this file is what
 *  `pnpm test:matching`'s teardown fails on, and the counters live only in the process that
 *  compiled (vitest runs its tests in a forked worker, its globalSetup in the parent). */
export const mismatchLogFor = (root: string): string => join(root, 'MISMATCHES.log');
export const MISMATCH_LOG = mismatchLogFor(ROOT);

/** A stored answer disagreed with the truth, in any direction. The loudest thing this module can
 *  say, and the only record that reaches a GATE IN ANOTHER PROCESS: it bumps `mismatch` (every bench
 *  shard turns a nonzero one into a failing run), writes the stderr line for
 *  whoever is watching, and appends to `MISMATCH_LOG` for `pnpm test:matching`'s teardown.
 *
 *  Module-level rather than per-instance because `linkInto` is the other caller: a
 *  content-addressed entry whose bytes are not the ones it is named after is exactly this fact,
 *  found on the store's hot path rather than inside an audit. */
function report(line: string, counter: 'mismatch' | 'objectCorrupt' = 'mismatch'): void {
  bump(counter);
  say(line);
  try {
    mkdirSync(ROOT, { recursive: true });
    appendFileSync(MISMATCH_LOG, `${line}\n`);
  } catch {
    /* the stderr line is the primary record; an unwritable store must not mask it */
  }
}

// ---------------------------------------------------------------------------------------------
// The CAP. It bounds what the store COSTS, which is not what `objects/` weighs: most of a store's
// ENTRIES are cached REJECTIONS, written straight into `ns/` — 21,027 of the 29,244 one full
// `pnpm bench run` writes, 72% — and on APFS a 200-byte `.fail` costs a whole allocation block. Measured on one full-bench store: `objects/` 7.57 MB
// against `du -sm` 156 MB — a cap counting only the first sees 4.9% of the cost and fires after
// roughly 540 bench runs. So the cost is the distinct object bytes PLUS one block per `ns/` entry.
//
// THE DEFAULT IS 20 GB, BECAUSE ONE TREE'S FULL BENCH NO LONGER FITS IN 4. Measured on a shared
// store after a parallel run's benches (2026-11-19, this module's own accounting): the real tier's
// agbcc namespace alone is 124k distinct objects, 3,884 MB, plus 408k entries, 1,595 MB — 5.5 GB —
// and the whole store, every synthetic namespace with it, 6.5 GB. Under a 4 GB cap that store is
// over the cap on every open, so every open prunes, and the real tier ran cold (5,900-7,450 s
// against 2,670-3,258 s warm) on 5 of the 8 full benches an audit of that run tabulated. 20 GB holds three such trees (a base and two heads beside
// it); past that the prune trims the least recently used entries, not whole namespaces.
const BLOCK_BYTES = 4096;
const DEFAULT_CAP_MB = 20480;
const RAW_CAP = process.env.ASMLIFT_CANDCACHE_MAX_MB;
const CAP_MB = ((): number => {
  if (RAW_CAP === undefined || RAW_CAP.trim() === '') {
    return DEFAULT_CAP_MB;
  }
  const n = Number(RAW_CAP);
  if (!Number.isFinite(n) || n < 0) {
    // NaN silently disabled BOTH the prune and its own over-cap warning: the store then grew
    // without bound with no output at all.
    sayOnUse(
      `ignoring ASMLIFT_CANDCACHE_MAX_MB=${JSON.stringify(RAW_CAP)} — want a non-negative number of MB; using ${DEFAULT_CAP_MB}`,
    );
    return DEFAULT_CAP_MB;
  }
  return n;
})();
const CAP_BYTES = CAP_MB * 1024 * 1024;

/** The one content hash this seam speaks. Exported because the namespace STAMP
 *  (`compile-command.ts`) hashes toolchain files and probe objects into the same key space, and a
 *  second definition of "the sha256 of these bytes" is a definition that can drift. */
export const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------------------------------------
// SAMPLED VERIFICATION — what licenses serving at all.
//
// `bench regression` and `bench diff` are the two gates this project trusts most, and both compare
// OUTCOMES: a stale object is served identically on the base and on the head, so BOTH GO GREEN on
// a cache defect. Nothing that measures an outcome can catch one. Only compiling anyway and
// comparing can, and that is `verify` mode — which costs the entire speedup.
//
// So `on` mode does it for a FRACTION of the keys it serves, every run, forever. That does not
// eliminate the residual `apps/benchmark/README.md` publishes (a driver's built-in search
// directories); it bounds how long one survives. A staleness that touches every key is caught
// in the FIRST run that serves more than a handful; a staleness that touches exactly one key
// survives on average 1/rate runs.
//
// THE RATE IS 2%, AND A MEASUREMENT PICKED IT — the largest rate whose wall lands INSIDE the
// audit-off arms' own spread. Nine runs on one warm LoadBGTilemapData store (68,352 candidates,
// one bundle, interleaved `0 25 0 10 0 5 0 2` so a drifting load cannot be read as a rate): the
// four audit-off arms ran 167.4 / 173.1 / 176.2 / 192.7 s, 2% ran 186.2 s, and 5% ran 222.6 s —
// 30 s above the slowest arm it could hide behind. 10% is 238.9 s and 25% is 287.0 s, against
// 740.9 s for the same command with the cache off. So the audit is not free as a function of
// rate: read off the separable arms it costs 6-13 ms of wall per sampled compile, falling as the
// count rises because a warm run's six workers are otherwise idle. Below ~2% on this fan that
// disappears into the noise, and 95% of the 4.18x survives.
const DEFAULT_SAMPLE_PCT = 2;
const RAW_SAMPLE = process.env.ASMLIFT_CANDCACHE_SAMPLE;
const SAMPLE_PCT = ((): number => {
  if (RAW_SAMPLE === undefined || RAW_SAMPLE.trim() === '') {
    return DEFAULT_SAMPLE_PCT;
  }
  const n = Number(RAW_SAMPLE);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    // Same shape as the cap's malformed-value guard, and for the same reason: a NaN threshold
    // compares false against everything, which would disable the audit with no output at all.
    sayOnUse(
      `ignoring ASMLIFT_CANDCACHE_SAMPLE=${JSON.stringify(RAW_SAMPLE)} — want a percentage in [0,100]; ` +
        `using ${DEFAULT_SAMPLE_PCT}`,
    );
    return DEFAULT_SAMPLE_PCT;
  }
  return n;
})();
/** A per-RUN seed, and it has to be one. Random per-CALL sampling makes a run unreproducible;
 *  hashing the key alone is reproducible but audits the SAME keys forever, so the rest of the
 *  store is never looked at however many runs go by. The seed is PRINTED on the `[candcache]`
 *  line and `ASMLIFT_CANDCACHE_SAMPLE_SEED` replays a run's exact selection. */
//  SET AND EMPTY is the failure this guard exists for, and `??` does not catch it: an empty seed
//  is a perfectly usable string, so `isSampled` degenerates into a pure function of the key and
//  the SAME fixed 2% of every store is audited in perpetuity — the exact "audits the same keys
//  forever" design the paragraph above rejects, on every machine, with a trailing `seed=` on the
//  line as the only tell. Its two siblings (the cap, the rate) both guard it; this one did not.
const RAW_SEED = process.env.ASMLIFT_CANDCACHE_SAMPLE_SEED;
const SEED_IS_EMPTY = RAW_SEED !== undefined && RAW_SEED.trim() === '';
const SAMPLE_SEED = RAW_SEED === undefined || SEED_IS_EMPTY ? randomBytes(8).toString('hex') : RAW_SEED;
const SAMPLE_THRESHOLD = Math.round((SAMPLE_PCT / 100) * 2 ** 32);
// Only where it CHANGED the answer: with the audit off there is no selection for a seed to pin.
if (SEED_IS_EMPTY && MODE === 'on' && SAMPLE_THRESHOLD > 0) {
  sayOnUse(
    `ASMLIFT_CANDCACHE_SAMPLE_SEED is SET AND EMPTY — an empty seed pins the audit to one fixed ` +
      `subset of every store forever. Using a fresh random seed ${SAMPLE_SEED}.`,
  );
}
const isSampled = (id: string): boolean =>
  SAMPLE_THRESHOLD > 0 && parseInt(sha(`${SAMPLE_SEED} ${id}`).slice(0, 8), 16) < SAMPLE_THRESHOLD;

/** What the `[candcache]` line says about the audit, so an AUDITED run is distinguishable from an
 *  unaudited one at a glance — including the run that deliberately turned the audit off. Empty
 *  outside `on` mode: `verify` audits every key and `off` serves nothing. */
export const cacheSampleNote = (): string => {
  sayConfigNotes();
  return MODE !== 'on' ? '' : SAMPLE_THRESHOLD > 0 ? ` sample=${SAMPLE_PCT}%/seed=${SAMPLE_SEED}` : ' sample=off';
};

const saidKeyRefusals = new Set<string>();
/** Say a per-key refusal ONCE per reason and COUNT every one. The reason is a fact about the
 *  emitter, not about this candidate, so 65,280 lines would say nothing the first says; but a
 *  refusal nobody counts is Hole 2's whole protection reporting nothing — a run where an emitter
 *  change arms `#include` prints one line in one shard's log and no number anywhere. */
export function noteKeyRefused(label: string, reason: string): void {
  bump('refusedKeys');
  const seen = `${label} ${reason}`;
  if (saidKeyRefusals.has(seen)) {
    return;
  }
  saidKeyRefusals.add(seen);
  say(`REFUSED-KEY label=${label} reason=${reason}`);
}

/** The compile ENVIRONMENT a compile reads by value whether or not a command line names it: the
 *  locale picks a message's language and its quote marks, the others its colours, links, fix-it
 *  lines and the width of a quoted source line, `SOURCE_DATE_EPOCH` the date a compile may write,
 *  and `MACOSX_DEPLOYMENT_TARGET` the version a macOS preprocessor predefines
 *  (`__ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__`), which a clang also reads off the SDK that
 *  `SDKROOT` or `DEVELOPER_DIR` picks (`SDK_ENV`). ONE list: every pipeline compiles with the
 *  same compilers, and two copies of the answer is how the tenth variable gets added to one of
 *  them. */
const COMPILE_ENV = [
  'LIBRARY_PATH',
  'SOURCE_DATE_EPOCH',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'GCC_COLORS',
  'GCC_URLS',
  'TERM_URLS',
  'GCC_EXTRA_DIAGNOSTIC_OUTPUT',
  'COLUMNS',
  'MACOSX_DEPLOYMENT_TARGET',
];

/** The variables that name an SDK a macOS compile reads, and where each one's `SDKSettings.json`
 *  lies under the real path it names: the SDK itself, or a Command Line Tools or Xcode developer
 *  directory's macOS SDK. */
const SDK_ENV: Readonly<Record<string, readonly string[]>> = {
  SDKROOT: ['SDKSettings.json'],
  DEVELOPER_DIR: [
    'SDKs/MacOSX.sdk/SDKSettings.json',
    'Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk/SDKSettings.json',
  ],
};

/** `SDK_ENV`'s variables by what they name, not by their words: one path is a link that an SDK
 *  update repoints (`MacOSX.sdk` from 14.5 to 15.5 moves a clang's predefined version), so each is
 *  its real path and the content of the `SDKSettings.json` there. */
function sdkEnvironment(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(SDK_ENV).map(([v, settings]) => {
    const value = env[v];
    if (value === undefined) {
      return `env:${v}=`;
    }
    let real: string;
    try {
      real = realpathSync(value);
    } catch {
      return `env:${v}=${value} (names nothing)`;
    }
    const read = settings.map((f) => {
      const p = join(real, f);
      return existsSync(p) ? `${f}:${sha(readFileSync(p))}` : `${f}:absent`;
    });
    return [`env:${v}=${value} -> ${real}`, ...read].join(' ');
  });
}

/** Variable prefixes read by value too: the C library allocator's settings, which decide what a
 *  compiler reading memory it never wrote finds there. */
const COMPILE_ENV_PREFIXES = ['MALLOC_', 'Malloc', 'GLIBC_TUNABLES'];

let macosBuild: string | undefined;
/** `sw_vers`: the macOS version, its build and any Rapid Security Response suffix. */
function readMacosBuild(): string {
  if (macosBuild === undefined) {
    const r = spawnSync('/usr/bin/sw_vers', [], { encoding: 'utf8', timeout: 20_000 });
    if (r.status !== 0 || !/BuildVersion:/.test(r.stdout ?? '')) {
      throw new Error(`cannot read the macOS build: sw_vers ${r.error?.message ?? r.stderr}`);
    }
    macosBuild = r.stdout.trim().replace(/\s+/g, ' ');
  }
  return macosBuild;
}

/** What a stamp hashes for the environment a compile runs in: each `COMPILE_ENV` value, each
 *  variable of a `COMPILE_ENV_PREFIXES` prefix, and the host's operating system and release. A
 *  host preprocessor predefines macros from the release (macOS: the major version, where
 *  `MACOSX_DEPLOYMENT_TARGET` is unset). On macOS it adds the OS build: the system libraries every
 *  program loads ship in the dyld shared cache, which has no file of theirs on disk to hash and
 *  which an OS update can replace without a new kernel. Linux's libraries are files, hashed by
 *  content in each program's chain (`linuxLibraries`). */
export function compileEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  const prefixed = Object.keys(env)
    .filter((v) => env[v] !== undefined && COMPILE_ENV_PREFIXES.some((p) => v.startsWith(p)))
    .sort();
  return [
    ...COMPILE_ENV.map((v) => `env:${v}=${env[v] ?? ''}`),
    ...sdkEnvironment(env),
    ...prefixed.map((v) => `env:${v}=${env[v]}`),
    `host:${platform()} ${release()} ${version()} ${process.arch}`,
    ...(platform() === 'darwin' ? [`os:${readMacosBuild()}`] : []),
  ].join('\n');
}

/** The variables that change what a compile runs or reads with a value that names none of it:
 *  - an exported shell function (`BASH_FUNC_<name>%%`, any variable of that prefix) replaces the
 *    program `<name>` in every shell a compile starts;
 *  - `BASH_ENV` and `ENV` name a file a shell may read before it runs a script, `SHELLOPTS` and
 *    `BASHOPTS` set a bash's options when it starts (`xtrace` runs `PS4`, command substitutions
 *    included, before every command; `BASH_XTRACEFD` says where its trace goes), `BASH_COMPAT`
 *    and `POSIXLY_CORRECT` change how it reads the command (and `POSIXLY_CORRECT` how every GNU
 *    program parses its options), `EXECIGNORE` which file a name runs, `GLOBIGNORE` what a
 *    pattern expands to and `CDPATH` where a `cd` goes;
 *  - `DYLD_*` (macOS) and `LD_*` (Linux) load libraries into a program, or move where it finds
 *    them;
 *  - `CCC_OVERRIDE_OPTIONS` edits every clang command line;
 *  - `GCC_EXEC_PREFIX` and `COMPILER_PATH` move where a GCC driver finds its `cc1`, `as` and
 *    `specs`;
 *  - `CPATH`, `C_INCLUDE_PATH`, `CPLUS_INCLUDE_PATH` and `OBJC_INCLUDE_PATH` add directories a
 *    preprocessor searches, even under `-nostdinc`, and `DEPENDENCIES_OUTPUT` and
 *    `SUNPRO_DEPENDENCIES` make it write a file. */
const UNKEYED_ENV = [
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'BASH_XTRACEFD',
  'BASH_COMPAT',
  'POSIXLY_CORRECT',
  'EXECIGNORE',
  'GLOBIGNORE',
  'CDPATH',
  'CCC_OVERRIDE_OPTIONS',
  'GCC_EXEC_PREFIX',
  'COMPILER_PATH',
  'CPATH',
  'C_INCLUDE_PATH',
  'CPLUS_INCLUDE_PATH',
  'OBJC_INCLUDE_PATH',
  'DEPENDENCIES_OUTPUT',
  'SUNPRO_DEPENDENCIES',
];
const UNKEYED_ENV_PREFIXES = ['BASH_FUNC_', 'DYLD_', 'LD_'];

/** Throws while any `UNKEYED_ENV` variable, or one of an `UNKEYED_ENV_PREFIXES` prefix, is set —
 *  even empty: a namespace stamp calls it first, and `candCache` refuses a stamp that threw. */
export function refuseUnkeyedEnv(env: NodeJS.ProcessEnv = process.env): void {
  const set = Object.keys(env)
    .filter(
      (v) => env[v] !== undefined && (UNKEYED_ENV.includes(v) || UNKEYED_ENV_PREFIXES.some((p) => v.startsWith(p))),
    )
    .sort();
  if (set.length > 0) {
    throw new Error(
      `${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set, which changes what a compile runs or ` +
        `reads through a value that names none of it, so nothing is cached`,
    );
  }
}

const isExecutableFile = (p: string): boolean => {
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

/**
 * The file a spawn of the bare name `name` runs under `env`: the first executable regular file of
 * that name in a PATH directory, or undefined. A relative PATH entry (an empty one is `.`) is
 * searched from the working directory of whoever spawns, so it is looked in from each place a
 * compile or a lookup starts — this process's working directory, the root (the bench's agbcc runs
 * there) and `cwds`; a compile's own scratch directory holds only the files the compile writes.
 * Throws when a relative entry ahead of the answer holds `name` from one of them: which program the
 * name runs then depends on where it is started.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  cwds: readonly string[] = [],
): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (isAbsolute(dir)) {
      const p = join(dir, name);
      if (isExecutableFile(p)) {
        return p;
      }
      continue;
    }
    const held = [process.cwd(), '/', ...cwds].map((cwd) => join(resolve(cwd, dir), name)).find(isExecutableFile);
    if (held !== undefined) {
      throw new Error(
        `PATH's relative entry ${dir === '' ? '(empty)' : dir} holds ${name} at ${held}: which ${name} runs ` +
          `depends on where it is started, so nothing is cached`,
      );
    }
  }
  return undefined;
}

/** The fixed TU every pipeline's stamp probe compiles — twice, in two different directories, so
 *  the compiler itself answers whether its object is a pure function of its input. */
export const STAMP_PROBE = 'int asmlift_candcache_stamp(int x) { return x * 3 + 1; }\n';

// ---------------------------------------------------------------------------------------------
// WHAT A NAMESPACE MUST FOLLOW — the delegate chain.
//
// Hashing "the file a command name resolves to" stops one level short. On the machine this was
// found on, `cpp` resolves to a 208-byte `#!/bin/sh` shim that `exec`s Homebrew's `cpp-14`; the
// namespace hashed the shim, and repointing the Cellar symlink served a stale object while the
// shim stayed byte-identical. `arm-none-eabi-cpp` is the same shape one level down: a driver
// binary that execs `libexec/gcc/arm-none-eabi/14.2.1/cc1`.
//
// So an executable is expanded into the CHAIN of files that actually run, and where the chain
// cannot be followed the cache REFUSES rather than hashing a stand-in:
//   • a script is hashed AND followed — its interpreter, and every token naming a file or
//     resolving on $PATH — when its interpreter is a flagless `#!/bin/sh`; under any other it is a
//     refusal, since an interpreter may read startup files no token names;
//   • a script that names its delegate through a VARIABLE (`exec "$MYCPP" "$@"` — the ccache /
//     distcc / toolchain-wrapper shape, and the commonest one there is) has that variable's VALUE
//     measured into the chain and followed if it names a file. A syntax list would have to call
//     `"$MYCPP"` un-followable while calling `$(cat x)` un-followable for the same reason; the
//     value is the answer to the actual question, and it is one holding two different compilers
//     apart under a byte-identical wrapper;
//   • a script that COMPUTES its delegate (`$(...)`, backticks, `eval`) is a refusal — there is no
//     value to read without running it;
//   • a gcc-style driver is asked where its sub-program is (`-print-prog-name=cc1`);
//   • too deep, or too wide, is a refusal.
//
// AND EVERY ONE OF THOSE READINGS IS OF THE SCRIPT'S PROGRAM, NEVER ITS PROSE. `sh` drops from an
// unquoted `#` to the end of the line, so a comment names no delegate, reads no file and computes
// nothing; scanning it is not conservatism, it is a different question. `compile-command.ts`
// settled this for the compile TEMPLATE already and for the same reasons (a `# …docker…` comment
// refused a project outright, a `# remember to clean build` put the project's output tree in the
// namespace).
//
// WHAT THE TWO SHARE is exactly one rule — `shell-text.ts` `stripShellComments`, so the template
// and the scripts it names agree on which bytes are the program. WHAT THIS SIDE ADDS ON TOP is the
// heredoc guard (`shellProgramText`), and it is this side's ALONE: a script's heredoc body is fed
// to a running command, where a leading `#` is body text and an unquoted body still substitutes,
// so the comment reading is not decidable and such a script is scanned as written. A template's
// heredoc body is written to a FILE the compile then reads, which the namespace measures by
// content rather than by reading it as shell — so the template scan has no such case to refuse.
// Making it heredoc-aware anyway would only widen `containerRuntimeNamedBy`'s refusal reach, and
// that is deliberately not done here.
//
// WHAT A CHAIN DOES NOT HOLD: the file a script OPENS, since the chain follows what a script EXECS.
// Measured, a wrapper reading `ELF="${3:-game.elf}"` was served with `game.elf` in no chain. So the
// command path keys no script that does more than `exec <program> "$@"` (candcache-bench.ts), and
// this reading decides what the namespace hashes for such a shim and for the bench's own host
// commands. `packages/cli/test/offline/candcache-refusals.test.ts` pins both.
//
// The VERDICT is a SYNTAX test over the program text, and it over-refuses on purpose. A `$(…)`
// computing a PATH refuses; so does one computing an INTEGER; so does an escaped backtick inside
// an English diagnostic that happens to sit in code. None of those can name a program, and
// narrowing the test to values that reach an EXEC POSITION is static analysis of shell, declined.
// The one exclusion that looks free is not: `$((` is NOT reliably arithmetic — measured, `bash`,
// macOS `/bin/sh` and `zsh` all run `echo $((cd /tmp) && pwd)` as a command substitution round a
// subshell (only `dash` rejects it), so dropping `$((` from the pattern would be a hole.
//
// The asymmetry is kept where the answer is genuinely ambiguous: inside a HEREDOC a leading `#` is
// body text, not a comment, and an unquoted heredoc still substitutes — so a script containing one
// is scanned RAW, the refusing side. That marker is tested on the STRIPPED text and on a heredoc's
// actual shape, because a `<<` in a COMMENT is not a heredoc and reading it as one let prose decide
// the reading after all. An unterminated quote keeps the rest of the text for the same reason.
// Nothing is lost by dropping a comment: the script's whole bytes are hashed as a chain entry
// regardless, so editing a comment still re-namespaces.
const SCRIPT_COMPUTES_ITS_DELEGATE = /\$\(|`|(^|[\s;&|])eval[\s]/;
/**
 * WHERE a script computes its delegate — for the refusal message, never for the verdict.
 *
 * A refusal that names only the file is a dead end: the reader is told their cache is off and left
 * to find which of sixty lines said so, and the answer was two lines out of ten matches. The
 * verdict stays the whole-file test (`(^|[\s;&|])eval[\s]` can straddle a line break, and a
 * per-line answer would be a SECOND, weaker predicate deciding the same question). This walks the
 * same text only to quote what it found.
 */
function computedDelegateSites(scan: string): string[] {
  const out: string[] = [];
  const lines = scan.split('\n');
  for (let i = 0; i < lines.length && out.length < 4; i++) {
    if (SCRIPT_COMPUTES_ITS_DELEGATE.test(lines[i])) {
      out.push(`line ${i + 1}: ${lines[i].trim().slice(0, 100)}`);
    }
  }
  return out;
}
/** `$NAME` / `${NAME}`. Positional and special parameters (`$@`, `$1`, `$?`) do not match: they
 *  carry the caller's arguments, never the program's identity. */
const SHELL_VAR = /\$\{?([A-Za-z_]\w*)\}?/g;
/** An entry of a chain that is a MEASUREMENT rather than a file to read: `UNRESOLVED:<cmd>` (the
 *  command is on no `$PATH` here) and `ENV:<name>=<value>` (a script chooses its delegate through
 *  that variable). Callers hash the string itself. */
export const isChainMeasurement = (entry: string): boolean =>
  entry.startsWith('UNRESOLVED:') || entry.startsWith('ENV:');
const GCC_DRIVER = /(^|[-/])(cpp|gcc|cc|g\+\+)(-[\d.]+)?$/;
const CHAIN_MAX_DEPTH = 8;
const CHAIN_MAX_FILES = 64;

const looksBinary = (p: string): boolean => {
  const fd = openSync(p, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
};

/** The file `/bin/sh` runs for the command name `cmd`, or undefined for a builtin, a keyword or a
 *  name on no PATH directory. Throws as `findOnPath` does. */
const resolveOnPath = (cmd: string): string | undefined => {
  findOnPath(cmd);
  const r = spawnSync('/bin/sh', ['-c', `command -v '${cmd.replaceAll("'", `'\\''`)}'`], { encoding: 'utf8' });
  const p = (r.stdout ?? '').trim();
  return p !== '' && isAbsolute(p) && existsSync(p) ? p : undefined;
};

/** Where macOS's `/bin/sh` finds the shell it runs. */
const SH_SELECTION = '/private/var/select/sh';

/** Where a library's path names no file: the macOS system libraries, which live in the dyld shared
 *  cache and are keyed through the OS build (`compileEnvironment`). */
const OS_LIBRARY = /^\/(?:usr\/lib|System)\//;

/** The library every `xcrun` trampoline loads (`/usr/bin/cpp`, `/usr/bin/cc`, `/usr/bin/xcrun`). */
const XCSELECT = '/usr/lib/libxcselect.dylib';

/** The library every dynamic macOS program loads. */
const LIBSYSTEM = '/usr/lib/libSystem.B.dylib';

/**
 * The libraries an `otool -L` listing of `program` names, as dyld finds them. `ids` are the
 * program's own install names (`otool -D`), which a library's listing names first and which it
 * does not load. A path that starts at `@loader_path` is `program`'s directory and one that starts
 * at `@executable_path` is `executable`'s, the main program that loaded it. A path that names no
 * file is the measurement `UNRESOLVED:<name>`. Throws for `@rpath`, which this does not follow, for
 * an `xcrun` trampoline: the tool it runs is chosen by `xcode-select`, `DEVELOPER_DIR`, `SDKROOT`
 * and `TOOLCHAINS`, and the SDK it picks moves what a compile predefines; and for a listing that
 * names no `libSystem`, which every dynamic program loads: such a listing was not read right.
 */
export function otoolLibraries(
  listing: string,
  program: string,
  executable: string,
  ids: readonly string[] = [],
): string[] {
  const out: string[] = [];
  let system = false;
  for (const m of listing.matchAll(/^\t(.+?) \(compatibility version /gm)) {
    const name = m[1];
    system ||= name === LIBSYSTEM;
    if (ids.includes(name)) {
      continue;
    }
    if (name === XCSELECT) {
      throw new Error(
        `${program} is an xcrun trampoline: the tool it runs is chosen by xcode-select, DEVELOPER_DIR, ` +
          `SDKROOT and TOOLCHAINS, so nothing is cached — put a GNU program of that name ahead of it on PATH`,
      );
    }
    if (OS_LIBRARY.test(name)) {
      continue;
    }
    if (name.startsWith('@rpath/')) {
      throw new Error(`${program} loads ${name} through its run path, which this does not follow`);
    }
    const lib = name
      .replace(/^@loader_path(?=\/)/, dirname(program))
      .replace(/^@executable_path(?=\/)/, dirname(executable));
    out.push(existsSync(lib) ? lib : `UNRESOLVED:${name}`);
  }
  if (!system) {
    throw new Error(
      `cannot read the libraries ${program} loads: otool -L names no ${LIBSYSTEM}, which every macOS ` +
        `program loads, so nothing is cached`,
    );
  }
  return out;
}

/** The libraries `program` loads on Linux, as the `ldd` first on `env.PATH` lists them. A
 *  statically linked program loads none. Throws where the libraries cannot be listed. */
export function linuxLibraries(program: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const r = spawnSync('ldd', [program], { encoding: 'utf8', timeout: 20_000, env: { PATH: env.PATH } });
  const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (/^\s*(?:not a dynamic executable|statically linked)\s*$/m.test(text)) {
    return [];
  }
  if (r.status !== 0) {
    throw new Error(`cannot list the libraries ${program} loads: ldd ${r.error?.message ?? text.trim()}`);
  }
  return lddLibraries(text);
}

/** The libraries an `ldd` listing names: each resolved path, and `UNRESOLVED:<name>` for one the
 *  dynamic linker did not find. The kernel's vDSO is no file. */
export function lddLibraries(listing: string): string[] {
  const out: string[] = [];
  for (const line of listing.split('\n')) {
    const found = /^\s*(\S+) => (\S+) \(0x[0-9a-f]+\)\s*$/.exec(line);
    const missing = /^\s*(\S+) => not found\s*$/.exec(line);
    const direct = /^\s*(\/\S+) \(0x[0-9a-f]+\)\s*$/.exec(line);
    if (found !== null) {
      out.push(found[2]);
    } else if (missing !== null) {
      out.push(`UNRESOLVED:${missing[1]}`);
    } else if (direct !== null) {
      out.push(direct[1]);
    }
  }
  return out;
}

/**
 * The libraries the native program `p` loads, as the dynamic linker finds them: `otool -L` on macOS
 * (`otoolLibraries`; `executable` is the main program, `p` itself unless `p` is a library),
 * `ldd` on Linux (`linuxLibraries`). Throws where the libraries cannot be listed.
 */
function loadedLibraries(p: string, executable: string): string[] {
  if (process.platform === 'darwin') {
    const otool = (flag: string): string => {
      const r = spawnSync('/usr/bin/otool', [flag, p], { encoding: 'utf8', timeout: 20_000 });
      if (r.status !== 0) {
        throw new Error(`cannot list the libraries ${p} loads: otool ${flag} ${r.error?.message ?? r.stderr}`);
      }
      return r.stdout;
    };
    const ids = otool('-D')
      .split('\n')
      .filter((l) => l !== '' && !l.endsWith(':'));
    return otoolLibraries(otool('-L'), p, executable, ids);
  }
  if (process.platform === 'linux') {
    return linuxLibraries(p);
  }
  throw new Error(`cannot list the libraries ${p} loads on ${process.platform}`);
}

/**
 * Ask a gcc-style driver where its COMPILER PROPER lives. `arm-none-eabi-cpp` is a driver binary
 * that execs `libexec/gcc/arm-none-eabi/14.2.1/cc1`; hashing the driver alone stops one level
 * short of the program that reads the TU.
 *
 * `cc1` and only `cc1`, deliberately. A driver also knows an `as` and an `ld`, but it execs them
 * only in modes this seam's templates do not use — both agbcc templates preprocess with the driver
 * and name their assembler themselves — and asking for them OVER-reaches into programs that never
 * run: on this machine `cpp-14 -print-prog-name=as` answers Apple's `/Library/Developer/…/as`, a
 * zsh script that computes its delegate through `$(realpath)`, which would refuse a whole
 * namespace over an assembler no candidate compile invokes. THE RESIDUAL, said out loud: a
 * template that assembles THROUGH the driver (`gcc -c x.c -o x.o`) reaches an assembler this
 * chain does not name — unless a `-B` operand names a DIRECTORY, which the compile template's
 * token scan then hashes by content. `-B /opt/tc/arm-` used as a filename PREFIX names nothing
 * that exists, so it contributes nothing and the residual stands.
 *
 * An answer that names no file here is the measurement `UNRESOLVED:<answer>`; only names that look
 * like a driver are asked at all (agbcc IS a cc1 and takes no such flag), stdin is closed and the
 * probe is bounded.
 */
const driverSubprograms = (p: string): string[] => {
  if (!GCC_DRIVER.test(basename(p))) {
    return [];
  }
  const r = spawnSync(p, ['-print-prog-name=cc1'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 20_000,
  });
  const ans = (r.stdout ?? '').trim();
  if (ans === '') {
    return [];
  }
  if (isAbsolute(ans)) {
    return existsSync(ans) ? [ans] : [`UNRESOLVED:${ans}`];
  }
  // A driver that finds no `cc1` of its own answers the bare name, and runs whatever `cc1` is on
  // $PATH (`posix_spawnp`). Clang answers it too, and runs none.
  const onPath = resolveOnPath(ans);
  return [onPath ?? `UNRESOLVED:${ans}`];
};

/** `seen` holds each program expanded, and each library with the main program it was expanded for;
 *  `executable` is set when `p` is a library: the main program that loads it. */
function expandExecutable(p: string, out: Set<string>, seen: Set<string>, depth: number, executable?: string): void {
  let real: string;
  try {
    real = realpathSync(p);
  } catch {
    throw new Error(`namespace input cannot be resolved: ${p}`);
  }
  const visit = executable === undefined ? real : `${real}\0${executable}`;
  if (seen.has(visit)) {
    return;
  }
  seen.add(visit);
  if (depth > CHAIN_MAX_DEPTH) {
    throw new Error(`namespace delegate chain deeper than ${CHAIN_MAX_DEPTH} at ${real}`);
  }
  out.add(real);
  if (out.size > CHAIN_MAX_FILES) {
    throw new Error(`namespace delegate chain wider than ${CHAIN_MAX_FILES} files at ${real}`);
  }
  if (looksBinary(real)) {
    if (real === realpathSync('/bin/sh') && existsSync(SH_SELECTION)) {
      expandExecutable(SH_SELECTION, out, seen, depth + 1);
    }
    // The libraries first: an `xcrun` trampoline refuses there, before it is run to answer a
    // driver's question.
    const main = executable ?? real;
    const libraries = loadedLibraries(real, main);
    for (const lib of libraries) {
      if (isChainMeasurement(lib)) {
        out.add(lib);
      } else {
        expandExecutable(lib, out, seen, depth + 1, main);
      }
    }
    for (const sub of driverSubprograms(real)) {
      if (isChainMeasurement(sub)) {
        out.add(sub);
      } else {
        expandExecutable(sub, out, seen, depth + 1);
      }
    }
    return;
  }
  // A text executable is a script: what it EXECS is the compiler, and the script's own bytes are
  // not that compiler. `text` is the bytes (hashed by the caller, and the shebang is read off it);
  // `scan` is the program those bytes describe, which is what every reading below is about.
  const text = readFileSync(real, 'utf8');
  // Only a flagless `#!/bin/sh` is followed. An interpreter reads startup files no chain names —
  // zsh reads `.zshenv` for every script, bash `$BASH_ENV`, `sh -l` `.profile` — while `/bin/sh`
  // without a flag reads none running a script (`refuseUnkeyedEnv` refuses `ENV` and `BASH_ENV`),
  // and a file with no `#!` line runs under whichever shell runs it.
  const first = text.split('\n', 1)[0] ?? '';
  if (!/^#!\/bin\/sh[ \t]*$/.test(first)) {
    throw new Error(
      `${real} runs under ${first.startsWith('#!') ? first.slice(2).trim() : 'no #! line'}, not a flagless ` +
        `/bin/sh, so what its interpreter reads first cannot be hashed — the cache refuses rather than hash a stand-in`,
    );
  }
  const scan = shellProgramText(text);
  if (SCRIPT_COMPUTES_ITS_DELEGATE.test(scan)) {
    const where = computedDelegateSites(scan);
    throw new Error(
      `${real} computes the program it runs (a command substitution or eval), so its delegate ` +
        `cannot be hashed — the cache refuses rather than hash a stand-in` +
        (where.length === 0 ? '' : ` [${where.join(' | ')}]`),
    );
  }
  // A variable the script does not itself assign is an EXTERNAL input choosing what runs. Its
  // value joins the chain as a measurement, and if it names a file that file is followed —
  // `exec "$MYCPP" "$@"` under a byte-constant wrapper otherwise reads as one namespace for two
  // different compilers.
  const assigned = new Set<string>();
  for (const m of scan.matchAll(/^\s*(?:export\s+)?([A-Za-z_]\w*)=/gm)) {
    assigned.add(m[1]);
  }
  for (const m of scan.matchAll(SHELL_VAR)) {
    const name = m[1];
    if (assigned.has(name)) {
      continue;
    }
    const val = process.env[name] ?? '';
    out.add(`ENV:${name}=${val}`);
    if (out.size > CHAIN_MAX_FILES) {
      throw new Error(`namespace delegate chain wider than ${CHAIN_MAX_FILES} entries at ${real}`);
    }
    if (val && isAbsolute(val) && existsSync(val) && statSync(val).isFile()) {
      expandExecutable(val, out, seen, depth + 1);
    }
  }
  // `/bin/sh` itself joins the chain: the stripper — correctly, for every other line — has removed
  // the `#!` line it is named on.
  const tokens = ['/bin/sh', ...scan.split(/[\s"'<>|;&()=]+/)];
  for (const tok of tokens) {
    if (!tok || tok.length > 300) {
      continue;
    }
    if (isAbsolute(tok)) {
      if (existsSync(tok) && statSync(tok).isFile()) {
        expandExecutable(tok, out, seen, depth + 1);
      }
      continue;
    }
    if (/^[A-Za-z][\w.+-]*$/.test(tok)) {
      const r = resolveOnPath(tok);
      if (r) {
        expandExecutable(r, out, seen, depth + 1);
      }
    }
  }
}

/**
 * Every FILE that actually runs when `cmd` is invoked — the resolved program, whatever it
 * delegates to, and so on. `cmd` may be a path or a bare name resolved on `$PATH`.
 *
 * Entries satisfying `isChainMeasurement` are not paths: `UNRESOLVED:<cmd>` when the command is on
 * no `$PATH` here, `ENV:<name>=<value>` for a variable a script in the chain reads. Both ARE the
 * measurement, and a caller hashes the string. THROWS when the chain cannot be followed — a throw
 * reaches `candCache` as a loud refusal, which is the only sound answer: a namespace that guesses
 * at a delegate it cannot read is a namespace that serves stale objects.
 */
export function toolchainFileChain(cmd: string): string[] {
  const out = new Set<string>();
  let start: string | undefined;
  if (cmd.includes('/')) {
    // A PATH the caller named explicitly and that is not there is a broken configuration, not a
    // measurement: refuse loudly rather than hash a marker for the compiler nobody can read.
    if (!existsSync(cmd)) {
      throw new Error(`namespace input does not exist: ${cmd}`);
    }
    start = resolve(cmd);
  } else {
    // A bare NAME that resolves nowhere on this $PATH IS the measurement: the command is absent,
    // and it will be absent identically for every candidate this namespace serves.
    start = resolveOnPath(cmd);
    if (start === undefined) {
      return [`UNRESOLVED:${cmd}`];
    }
  }
  expandExecutable(start, out, new Set(), 0);
  return [...out];
}

// ---------------------------------------------------------------------------------------------
// The store:
//
//   objects/<ab>/<sha256 of the object bytes>   content-addressed, immutable, deduped
//   ns/<ns16>/<ab>/<key>.o                      a HARDLINK to the object above
//   ns/<ns16>/<ab>/<key>.fail                   a negative entry (`rejectionBody`)
//   ns/<ns16>/.live/<pid>-<rand>                a LEASE: this namespace has a live reader
//   pruning/<ns16>/<pid>-<rand>                 a MARK: a pruner is deleting in that namespace
//   trash/<ns16>-<pid>-<rand>                   a namespace a prune emptied, moved away to delete
//
// Two levels because the redundancy is 4.51x on LBG and 2.53x on the bench: the same object is
// reached by many keys. Hardlinks make the second level free, and let a prune that deletes one
// key's link leave every other key's answer intact.

function writeAtomic(path: string, data: Buffer | string): void {
  const tmp = `${path}.tmp${process.pid}.${(seq += 1)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}
let seq = 0;

/** Put the bytes into `objects/` (deduping) and hardlink them at `dest`. Falls back to a copy
 *  when the link cannot be made (EXDEV / EMLINK) — correctness never depends on the link. Note
 *  that `objects/` and `ns/` are both under ROOT, so EXDEV is unreachable and the copy path is
 *  near-dead code; on a filesystem with no hardlinks at all correctness survives (the `ns/` copy
 *  serves) but `reapUnlinked`'s `nlink === 1` test then deletes every `objects/` entry at the next
 *  prune, so dedup silently vanishes and the cap under-counts. Nothing on this machine is such a
 *  filesystem; if that changes, the cap is what to re-measure first.
 *
 *  The replacement is ATOMIC — link to a temp name, rename over `dest`. The obvious spelling
 *  (`rmSync(dest)` then `linkSync`) DELETES THE ANSWER before replacing it, and a sibling process
 *  reading that path in the window gets ENOENT on a key that is permanently in the store: 13
 *  throws and 34 failed reads in 15,000 concurrent lookups, measured.
 *
 *  EXISTENCE IS NOT CONTENT, and treating it as content was a silent wrong answer with no audit
 *  over it at all. `objects/<sha>` can hold bytes that are not the ones it is named after — a disk
 *  error, an external edit, a write THROUGH one of its hardlinks, or a store living in a directory
 *  the project's own build writes to — and then EVERY key that dedups onto it serves those bytes.
 *  What the sampled audit cannot reach is the RUN IN WHICH EVERY KEY MISSES: sampling is reached
 *  from `get`, so it withholds only keys the store can already ANSWER, and a `put` dedupping onto a
 *  pre-existing corrupt entry is a miss by construction. Once such a key can be served the audit
 *  does compare it and does report — that half is not the hole, and calling it one would license
 *  this comparison on a premise that is false. MEASURED end to end: a run in which every key
 *  missed, every candidate compiled freshly and correctly, and the audit was at 100% published a
 *  NONMATCH as a byte-exact MATCH with exit 0 and wrote no `MISMATCHES.log`.
 *
 *  So a `put` compares. It costs one read of a file the dedup path was about to hardlink anyway,
 *  and only on a key that is being STORED — a key served off the store never reaches here at all.
 *  MEASURED at the cold LBG fan's own shape (53,228 dedup-hit puts against 15,124 distinct
 *  objects): stat 267 ms, read-and-compare 1,729 ms, so +1.5 s on a 683-905 s run. The truth is in
 *  hand, so the entry is repaired with it, and the run FAILS rather than publishing off a store
 *  that lied once.
 *
 *  THE REPAIR IS WRITTEN THROUGH THE INODE, and that is the difference between repairing one key
 *  and repairing the store. Every `ns/<ns>/<ab>/<key>.o` that deduped onto this object is a
 *  HARDLINK to it, so `writeAtomic` — which renames a NEW inode over the name — would leave every
 *  one of those keys serving the bytes just reported as corrupt, and a warm run is all hits and
 *  never reaches this comparison again. An in-place write repairs all of them at once. A fresh
 *  object is still written atomically: no key links to it yet, and a sibling shard may be reading
 *  another of the same content.
 *
 *  ONE PATH, no opt-out. An audit's repair comes through here too, and it does not get to say
 *  "trust me, rewrite it": what it reported was a disagreement about the KEY, while the entry this
 *  call touches is `objects/<sha of the FRESH bytes>` — a different file, and its being wrong is a
 *  different fact, reaching every other key that dedups onto it. */
function linkInto(objBytes: Buffer, dest: string): void {
  const h = sha(objBytes);
  const objDir = join(OBJECTS, h.slice(0, 2));
  const objPath = join(objDir, h);
  mkdirSync(objDir, { recursive: true });
  let held: Buffer | undefined;
  try {
    held = readFileSync(objPath);
  } catch {
    held = undefined; // absent, or reaped between here and now — either way, write it
  }
  if (held === undefined) {
    writeAtomic(objPath, objBytes);
  } else if (!held.equals(objBytes)) {
    report(
      `OBJECT STORE CORRUPT object=${h.slice(0, 16)} held=${sha(held).slice(0, 16)}:${held.length} ` +
        `truth=${h.slice(0, 16)}:${objBytes.length} — an entry is not the bytes it is named after, ` +
        `so every key that dedups onto it was served those bytes; the inode is repaired in place`,
      // NOT `mismatch`: this is a disagreement the run must fail on (`cacheMismatches()` counts
      // it) but it is not an audit of a withheld key, and folding it into `mismatch` would break
      // the reconciliation `sampled` is read against.
      'objectCorrupt',
    );
    writeFileSync(objPath, objBytes);
  }
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.link${process.pid}.${(seq += 1)}`;
  try {
    try {
      linkSync(objPath, tmp);
    } catch {
      copyFileSync(objPath, tmp);
    }
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// LIVENESS. A prune runs in ONE process and deletes files EVERY process can be reading: `put`
// hands the caller a path in `ns/` that the scorer opens later, and `pnpm bench run` forks 8–16
// shards over one store (the default ROOT is one directory shared by every asmlift process on the
// box). A wall-clock grace window alone is not liveness — a run longer than the window, and the
// `/match-function` ladder is hours, is unprotected. So a process CLAIMS the namespace it is
// about to use with a lease file, and a pruner treats a namespace with a live lease as untouchable.
// A worker thread loads its own copy of this module — its own lease list — so its lease names its
// thread, and no copy in this process can tell whether a sibling thread's lease is still held.
const LEASE = `${process.pid}-${isMainThread ? '' : `t${threadId}-`}${randomBytes(4).toString('hex')}`;
const threadLease = (name: string): boolean => /^\d+-t\d+-/.test(name);
const PRUNE_GRACE_MS = 60 * 60 * 1000;
/** WALL-CLOCK BUDGET for one prune, and the reason there is one. `pruneOnce` runs in EVERY
 *  process that resolves a namespace — both halves of a ~1800 s `pnpm bench run` included — and
 *  NOTHING above it on that path has a timeout. Its two eviction loops each re-walk the whole
 *  store (`storeCost()` after every deleted namespace, and after every 512 deleted keys), so the
 *  work is super-linear in a store that is far over cap: the failure mode is not a slow prune, it
 *  is a run that produces no output for as long as the walk takes and cannot be told apart from a
 *  hang. Over budget the prune stops where it is and SAYS so. That is the right trade in both
 *  directions — an over-cap store costs disk, a stalled bench run costs the round — and it is safe
 *  because a partial prune is just a prune: every delete it did make is complete, and the next
 *  process runs the cap check again. `ASMLIFT_CANDCACHE_PRUNE_MS` overrides it, parsed the same
 *  closed way as the cap — 0 means "check the cap, evict nothing", which is what pins the budget
 *  in a test. */
const RAW_PRUNE_MS = process.env.ASMLIFT_CANDCACHE_PRUNE_MS;
const PRUNE_BUDGET_MS = ((): number => {
  if (RAW_PRUNE_MS === undefined || RAW_PRUNE_MS.trim() === '') {
    return 30 * 1000;
  }
  const n = Number(RAW_PRUNE_MS);
  if (!Number.isFinite(n) || n < 0) {
    sayOnUse(
      `ignoring ASMLIFT_CANDCACHE_PRUNE_MS=${JSON.stringify(RAW_PRUNE_MS)} — want a non-negative number of ms; using 30000`,
    );
    return 30 * 1000;
  }
  return n;
})();
/** How long an `objects/` entry is presumed to be mid-`put` in another process. `linkInto` writes
 *  the content-addressed file and links it a moment later, and in that window the object has
 *  `nlink === 1` and looks like garbage to a reaper in a sibling shard. Microseconds of exposure,
 *  five minutes of margin — short enough that a store filled and evicted in the same round still
 *  reclaims its bytes, which an hour-long window would not. */
const REAP_GRACE_MS = 5 * 60 * 1000;
const leases: string[] = [];

const pidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Claim this namespace for the life of the process, and sweep the leases of processes that are
 *  gone. There is deliberately NO exit handler: a lease outliving its process is not a leak, it is
 *  a file whose pid no longer answers, and `namespaceIsLive` reads it that way — which is the same
 *  test that has to work after a `kill -9`, when no handler would have run anyway. */
function claimNamespace(nsDir: string): void {
  const live = join(nsDir, '.live');
  mkdirSync(live, { recursive: true });
  namespaceIsLive(nsDir); // sweeps dead leases; the answer is not the point here
  const p = join(live, LEASE);
  writeFileSync(p, `${process.pid}\n`);
  if (!leases.includes(p)) {
    leases.push(p);
  }
}

const heldByUs = (name: string): boolean => leases.some((l) => basename(l) === name);

/** Is any process still holding this namespace? A lease whose pid is gone is swept — and so is a
 *  lease carrying OUR OWN pid that this module is not actually holding, which is either a recycled
 *  pid or a previous module registry in the same process (what `vi.resetModules()` produces). Our
 *  own live leases cover every `candCache` instance in this process, because the module is a
 *  singleton and they share the list. */
function namespaceIsLive(nsDir: string, ignoreOwn = false): boolean {
  const live = join(nsDir, '.live');
  let names: string[];
  try {
    names = readdirSync(live);
  } catch {
    return false;
  }
  let anyLive = false;
  for (const n of names) {
    const mine = heldByUs(n);
    if (mine) {
      if (!ignoreOwn) {
        anyLive = true;
      }
      continue;
    }
    const pid = Number(n.split('-')[0]);
    if ((pid !== process.pid && pidAlive(pid)) || (pid === process.pid && (threadLease(n) || !isMainThread))) {
      // another live process, or a thread of this one — which no copy of this module can see held
      anyLive = true;
      continue;
    }
    try {
      rmSync(join(live, n), { force: true });
    } catch {
      /* someone else swept it first */
    }
  }
  return anyLive;
}

/** Delete every `objects/` entry no key links to any more, and return the surviving byte total.
 *  Hardlinks mean deleting an `ns/` link alone frees nothing: `nlink === 1` is the test — but a
 *  `put` in ANOTHER process writes `objects/<sha>` and links it a moment later, so an object
 *  younger than the grace window is left alone rather than reaped out of that window. */
function reapUnlinked(): number {
  const cutoff = Date.now() - REAP_GRACE_MS;
  let total = 0;
  for (const ab of readdirSync(OBJECTS, { withFileTypes: true })) {
    if (!ab.isDirectory()) {
      continue;
    }
    for (const f of readdirSync(join(OBJECTS, ab.name))) {
      const p = join(OBJECTS, ab.name, f);
      const st = statSync(p, { throwIfNoEntry: false });
      if (st === undefined) {
        continue;
      }
      if (st.nlink === 1 && st.mtimeMs < cutoff) {
        rmSync(p, { force: true });
        bump('prunedObjects');
      } else {
        total += st.size;
      }
    }
  }
  return total;
}

/** What the store costs on disk: the distinct object bytes plus one allocation block per `ns/`
 *  entry. The `.fail` half is most of the entries and weighs nothing logically — it is inodes and
 *  blocks, and that is what runs a disk out. */
function storeCost(): { bytes: number; entries: number } {
  let bytes = 0;
  let entries = 0;
  try {
    for (const ab of readdirSync(OBJECTS, { withFileTypes: true })) {
      if (!ab.isDirectory()) {
        continue;
      }
      for (const f of readdirSync(join(OBJECTS, ab.name))) {
        bytes += statSync(join(OBJECTS, ab.name, f), { throwIfNoEntry: false })?.size ?? 0;
      }
    }
  } catch {
    /* no objects yet */
  }
  // `trash/` too: a namespace moved there still holds hardlinks, and while it does its objects
  // are not reapable, so a store with an abandoned one in it costs what it would have in `ns/`.
  for (const top of ['ns', 'trash']) {
    try {
      for (const ns of readdirSync(join(ROOT, top), { withFileTypes: true })) {
        if (!ns.isDirectory()) {
          continue;
        }
        for (const ab of readdirSync(join(ROOT, top, ns.name), { withFileTypes: true })) {
          if (!ab.isDirectory() || ab.name.startsWith('.')) {
            continue;
          }
          entries += readdirSync(join(ROOT, top, ns.name, ab.name)).length;
        }
      }
    } catch {
      /* no namespaces yet */
    }
  }
  return { bytes: bytes + entries * BLOCK_BYTES, entries };
}

// ---------------------------------------------------------------------------------------------
// PRUNE MARKS: the other half of the lease. A lease says "a reader is here"; a mark under
// `pruning/<ns16>/` says "a pruner is deleting here". The marks live OUTSIDE the namespace, so that
// writing one does not touch the namespace directory's mtime — the grace fence reads that as "a
// process resolved this recently" — and so that one outlives a prune moving the directory away. The two are written in opposite orders,
// and that order is the whole argument:
//
//   pruner: write its MARK, THEN read the leases — and delete only if it saw none
//   reader: write its LEASE, THEN read the marks — and serve only once it sees none live
//
// Whichever of the two writes lands second, its writer's read sees the other's file. So a pruner
// never deletes in a namespace a reader has started serving from, and a reader never serves from
// a namespace a pruner is deleting in: it WAITS, and the pruner, which re-reads the leases of the
// namespaces it holds every PRUNE_RECHECK_MS, lets go of that one as soon as the lease appears.
// A pruner never waits for anything, so the two cannot deadlock.
//
// A mark names its pid, and a mark whose pid is gone is swept by whoever reads it — that is the
// test that has to work after a `kill -9` mid-prune. A mark older than STALE_MARK_MS is swept too:
// a pid can be recycled, and no prune holds a mark for longer than its wall-clock budget (every
// delete is behind `outOfBudget`, so even a pruner resumed from a suspend stops at its next one).
const marksOf = (nsDir: string): string => join(ROOT, 'pruning', basename(nsDir));
const MARK = `${process.pid}-${randomBytes(4).toString('hex')}`;
const PRUNE_RECHECK_MS = 25;
/** Sleep this thread without spinning: `namespace()` is synchronous all the way up. */
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** A mark (or a `trash/` entry) older than this is abandoned whatever its pid says: a pid can be
 *  recycled, and no prune holds either for longer than its wall-clock budget. */
const staleMarkBefore = (): number => Date.now() - Math.max(24 * 60 * 60 * 1000, 2 * PRUNE_BUDGET_MS);

/** Is a pruner OTHER than this module copy deleting in this namespace? Sweeps dead marks. */
function prunerHolds(nsDir: string): boolean {
  const dir = marksOf(nsDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  const staleBefore = staleMarkBefore();
  let held = false;
  for (const n of names) {
    if (n === MARK) {
      continue; // our own prune is synchronous and over by the time this module reads a namespace
    }
    const st = statSync(join(dir, n), { throwIfNoEntry: false });
    if (st === undefined) {
      continue;
    }
    const pid = Number(n.split('-')[0]);
    // Our own pid from a WORKER THREAD is the main thread's prune, which may be running right
    // now; from the main thread it is a module copy that is gone (`vi.resetModules()`).
    const alive = pid === process.pid ? !isMainThread : pidAlive(pid);
    if (alive && st.mtimeMs >= staleBefore) {
      held = true;
      continue;
    }
    try {
      rmSync(join(dir, n), { force: true });
    } catch {
      /* someone else swept it first */
    }
  }
  return held;
}

/** How long a reader waits for a pruner before giving the store up for the process. A pruner lets
 *  go of a namespace within PRUNE_RECHECK_MS of a lease appearing in it, so the bound is never
 *  reached by a pruner that is running; past it the store is REFUSED (a cold store), never read. */
const PRUNER_WAIT_MS = PRUNE_BUDGET_MS + 60 * 1000;

/** The reader's half of the protocol. Hold a lease, then serve only once no live pruner has a mark
 *  here AND the lease is still where it was written — a pruner that emptied this namespace may
 *  have moved the directory away, lease and all, between the two reads. */
function enterNamespace(nsDir: string): void {
  const deadline = Date.now() + PRUNER_WAIT_MS;
  for (;;) {
    claimNamespace(nsDir);
    if (!prunerHolds(nsDir) && existsSync(join(nsDir, '.live', LEASE))) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(`a pruner has held ${nsDir} for over ${PRUNER_WAIT_MS / 1000}s`);
    }
    sleepSync(PRUNE_RECHECK_MS);
  }
}

/** The pruner's half: write the mark, then read the leases. False — and no mark left behind —
 *  when a reader is already here. `ignoreOwn` is for the namespace this process is about to use,
 *  whose lease it already holds. */
function holdForPrune(nsDir: string, ignoreOwn: boolean): boolean {
  const dir = marksOf(nsDir);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, MARK), `${process.pid}\n`);
  } catch {
    return false;
  }
  if (namespaceIsLive(nsDir, ignoreOwn)) {
    releasePrune(nsDir);
    return false;
  }
  return true;
}

function releasePrune(nsDir: string): void {
  try {
    rmSync(join(marksOf(nsDir), MARK), { force: true });
    rmdirSync(marksOf(nsDir)); // only if no other pruner's mark is in it: ENOTEMPTY otherwise
  } catch {
    /* another pruner's mark is still there, or the directory is already gone */
  }
}

/** Every key file in the namespaces given, with its mtime — which a SERVE refreshes (SERVE_TOUCH_MS),
 *  so it is the last time a run used the entry, not the time one first wrote it. */
function entriesOf(nsDirs: readonly string[]): { ns: number; rel: string; at: number }[] {
  const out: { ns: number; rel: string; at: number }[] = [];
  nsDirs.forEach((nsDir, ns) => {
    let abs: string[];
    try {
      abs = readdirSync(nsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name);
    } catch {
      return;
    }
    for (const ab of abs) {
      let files: string[];
      try {
        files = readdirSync(join(nsDir, ab));
      } catch {
        continue;
      }
      for (const f of files) {
        const st = statSync(join(nsDir, ab, f), { throwIfNoEntry: false });
        if (st?.isFile()) {
          out.push({ ns, rel: join(ab, f), at: st.mtimeMs });
        }
      }
    }
  });
  return out;
}

/** A namespace a pruner moved to `trash/` and did not live to delete: its pid is gone, or the
 *  entry is older than any prune runs (the pruner stamps it when it moves it — a rename keeps the
 *  namespace's own, old, mtime), which is what catches a pid that was recycled. */
function sweepTrash(): void {
  const trash = join(ROOT, 'trash');
  let names: string[];
  try {
    names = readdirSync(trash);
  } catch {
    return;
  }
  const staleBefore = staleMarkBefore();
  for (const n of names) {
    const pid = Number(n.split('-')[1]);
    const at = statSync(join(trash, n), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if ((pid === process.pid ? isMainThread : !pidAlive(pid)) || at < staleBefore) {
      rmSync(join(trash, n), { recursive: true, force: true });
    }
  }
}

// Run ONCE per process, at the first namespace resolution — AFTER this process claims its lease,
// so a sibling opening the same namespace sees it — and NEVER while candidates are in flight.
//
// THE UNIT IS AN ENTRY, AND THE ORDER IS LAST USE, ACROSS EVERY NAMESPACE. The unit used to be a
// whole namespace, oldest-resolved first, and on a store shared by parallel worktrees that is the
// wrong unit twice over. Over the cap, ANY open — a bench shard, a one-off five-compile probe —
// deleted every idle namespace until the store was under 80% of the cap, so the real tier's one
// namespace (124k objects and 408k entries, ~5.5 GB by this module's own accounting, measured on a
// parallel run's store) went whole the first time anyone else opened the store after it went idle,
// and the next bench on the same tree ran cold: 5,900-7,450 s against 2,670-3,258 s warm, on trees
// whose output did not change. And when the opener's own namespace was what was left, its keys went
// OLDEST-WRITTEN first — which on a store that is hit and never rewritten are exactly the keys
// every run still asks for. A serve now refreshes the entry it serves, so an entry's mtime is the
// last time a run USED it; the prune deletes the least recently used entries of every namespace no
// one holds, and only as many as it takes to reach 80% of the cap. A namespace a recent run used
// keeps what that run used; a namespace left empty is removed.
//
// What makes eviction SAFE is not age, it is the protocol above: a namespace with a live lease is
// never touched, a namespace is deleted in only while this process holds its mark, and a reader
// waits for the mark to go. `get` is miss-on-race, and `reapUnlinked` leaves objects younger than
// its own grace window alone. The PRUNE_GRACE_MS window on OTHER namespaces stays as a second
// fence — one resolved within it is not touched at all. Against a process running an OLDER copy
// of this module on the same store, which writes no mark and claims its lease only after its own
// prune, neither of those holds: the window is read once, at the listing, and that process may
// open the namespace a moment later. What holds there is that every copy stamps the namespace
// directory before it serves anything, and this prune re-reads that stamp immediately before
// every unlink (`moved`).
//
// A compile worker never prunes: it runs beside sibling workers serving compiles from the store,
// and the process that started them is where a prune belongs. A worker THREAD is told by
// `isMainThread`; a worker PROCESS (the benchmark's row compile pool) is a main thread of its own,
// so it says so with `neverPrune()` before its first compile.
let pruned = !isMainThread;

/** A TEST SEAM, and nothing else: run between the prune's marks going down and its first unlink —
 *  the window an opener running an older copy of this module stamps a namespace in — so a test can
 *  put a stamp there deterministically rather than by timing. */
let afterMarks: (() => void) | undefined;
export function setPruneTestHook(hook: (() => void) | undefined): void {
  afterMarks = hook;
}

/** This process never prunes the store: it is a compile worker started by a process that does. */
export function neverPrune(): void {
  pruned = true;
}
function pruneOnce(keepNs: string): void {
  if (pruned) {
    return;
  }
  pruned = true;
  const held: string[] = [];
  try {
    const startedAt = Date.now();
    let overBudget = false;
    const outOfBudget = (): boolean => {
      overBudget ||= Date.now() - startedAt >= PRUNE_BUDGET_MS;
      return overBudget;
    };
    sweepTrash();
    let cost = storeCost().bytes;
    if (cost <= CAP_BYTES) {
      return;
    }
    // ONE line before the walk begins. A prune that says nothing is indistinguishable from a
    // hang, which is exactly how this path was first read. It costs a run that never prunes
    // nothing, because it is reached only once the cap has already been exceeded.
    say(
      `store costs ${(cost / 1048576).toFixed(0)} MB over a ${CAP_MB} MB cap — pruning ` +
        `(${PRUNE_BUDGET_MS / 1000}s budget)`,
    );
    const target = CAP_BYTES * 0.8;
    const nsRoot = join(ROOT, 'ns');
    const cutoff = Date.now() - PRUNE_GRACE_MS;
    let heldBack = 0;
    let tooYoung = 0;
    let keepHeld = false;
    // Which namespaces may be deleted in. The opener's own is one of them unless ANOTHER process
    // holds it: its lease is this process's, and nothing here has been served yet.
    const candidates: string[] = [];
    // Each candidate's directory mtime as listed. Every opener — this code and every older copy
    // of it — stamps the directory (`utimesSync` in `namespace()`) BEFORE it claims a lease or
    // serves anything, so a stamp that has moved since the listing is a process opening that
    // namespace now. See `moved` below.
    const stamps: number[] = [];
    for (const d of readdirSync(nsRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) {
        continue;
      }
      const dir = join(nsRoot, d.name);
      const at = statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (d.name === keepNs) {
        if (namespaceIsLive(dir, true)) {
          keepHeld = true;
        } else {
          candidates.push(dir);
          stamps.push(at);
        }
        continue;
      }
      // A namespace resolved within the window may belong to a process that has not claimed its
      // lease yet: a second fence beside the marks and the re-stamp test below.
      if (at >= cutoff) {
        tooYoung += 1;
        continue;
      }
      if (namespaceIsLive(dir)) {
        heldBack += 1;
        continue;
      }
      candidates.push(dir);
      stamps.push(at);
    }
    // Read before any mark is written, so no reader waits through the walk. An entry a reader
    // touches after this read is still deleted in the order read here — that costs a hit, never
    // an answer, and only if the reader has gone again by the time the mark is written.
    const entries = entriesOf(candidates).sort((a, b) => a.at - b.at);
    const usable = candidates.map((dir) => {
      const ok = holdForPrune(dir, dir === join(nsRoot, keepNs));
      if (ok) {
        held.push(dir);
      } else if (dir === join(nsRoot, keepNs)) {
        keepHeld = true;
      } else {
        heldBack += 1;
      }
      return ok;
    });
    afterMarks?.();
    const left = candidates.map(() => 0);
    for (const e of entries) {
      left[e.ns] += 1;
    }
    let lastCheck = Date.now();
    const letGo = (n: number): void => {
      usable[n] = false;
      releasePrune(candidates[n]);
      if (candidates[n] === join(nsRoot, keepNs)) {
        keepHeld = true;
      } else {
        heldBack += 1;
      }
    };
    /** Let go of every namespace a reader has arrived in since the mark went down. */
    const recheck = (): void => {
      lastCheck = Date.now();
      candidates.forEach((dir, n) => {
        if (usable[n] && namespaceIsLive(dir, dir === join(nsRoot, keepNs))) {
          letGo(n);
        }
      });
    };
    /** Has a process stamped this namespace since the listing? Asked IMMEDIATELY before every
     *  unlink, not once at the listing and not on the recheck's clock, because a process running
     *  an older copy of this module writes no lease until after its own prune and never reads a
     *  mark: the stamp is the only thing it does before serving. Asked here, the stamp lands
     *  either before the question — and this prune lets go before deleting anything more — or
     *  after it, when the one unlink in flight precedes that process's whole prune, claim and
     *  lookup, so what it meets is a miss, never a served path that then vanishes. Measured
     *  without it: 374 paths served to older-code readers and then unlinked, over 150 readers. */
    const moved = (n: number): boolean =>
      (statSync(candidates[n], { throwIfNoEntry: false })?.mtimeMs ?? -1) !== stamps[n];
    const reapAfter = Date.now() - REAP_GRACE_MS;
    let i = 0;
    while (cost > target && i < entries.length && !outOfBudget()) {
      // The estimate: one block per entry, and the object's bytes once its last key goes. It is
      // corrected against a fresh walk whenever it says the target is reached.
      for (; i < entries.length && cost > target && !outOfBudget(); i += 1) {
        if (Date.now() - lastCheck >= PRUNE_RECHECK_MS) {
          recheck();
        }
        const e = entries[i];
        if (!usable[e.ns]) {
          continue;
        }
        if (moved(e.ns)) {
          letGo(e.ns);
          continue;
        }
        const p = join(candidates[e.ns], e.rel);
        const st = statSync(p, { throwIfNoEntry: false });
        if (st === undefined) {
          left[e.ns] -= 1;
          continue;
        }
        rmSync(p, { force: true });
        bump('prunedKeys');
        left[e.ns] -= 1;
        cost -= BLOCK_BYTES;
        // An `.o` is a hardlink into `objects/`: with `nlink === 2` this was the last key on it,
        // and its bytes go at the reap below unless it is younger than the reap window.
        if (e.rel.endsWith('.o') && st.nlink === 2 && st.mtimeMs < reapAfter) {
          cost -= st.size;
        }
      }
      cost = reapUnlinked() + storeCost().entries * BLOCK_BYTES;
    }
    // A namespace this prune emptied goes too — but MOVED away under the mark first, and only with
    // no lease in it, so a reader that claimed it in between finds its lease gone and claims again
    // (`enterNamespace`) instead of serving from a directory about to be deleted.
    candidates.forEach((dir, n) => {
      if (!usable[n] || left[n] > 0 || dir === join(nsRoot, keepNs) || namespaceIsLive(dir) || moved(n)) {
        return;
      }
      const trash = join(ROOT, 'trash', `${basename(dir)}-${MARK}`);
      try {
        mkdirSync(dirname(trash), { recursive: true });
        renameSync(dir, trash);
        const now = new Date();
        utimesSync(trash, now, now); // the rename kept the namespace's old mtime; `sweepTrash` ages by this
      } catch {
        /* not moved, or moved and not stamped: the rm below takes it either way, and a sweep ages it out */
      }
      if (!existsSync(trash)) {
        return;
      }
      rmSync(trash, { recursive: true, force: true });
      bump('prunedNamespaces');
    });
    if (cost > CAP_BYTES) {
      // Say which reason actually applied. A message that asserts a reason it did not measure is
      // a report nobody can act on.
      const why = [
        overBudget ? `the prune stopped at its ${PRUNE_BUDGET_MS / 1000}s budget` : '',
        keepHeld ? 'another process holds the namespace this run is using' : '',
        heldBack > 0 ? `${heldBack} other namespace(s) held by a live process` : '',
        tooYoung > 0
          ? `${tooYoung} other namespace(s) resolved within the ${PRUNE_GRACE_MS / 60000}-minute grace window`
          : '',
      ].filter(Boolean);
      say(
        `store costs ${(cost / 1048576).toFixed(0)} MB over a ${CAP_MB} MB cap and it could not be pruned below it` +
          `${why.length > 0 ? ' — ' + why.join(', ') : ''}. Drop it by hand with: rm -rf ${ROOT}`,
      );
    }
  } catch {
    /* an unreadable store is a cold store, never an error */
  } finally {
    for (const dir of held) {
      releasePrune(dir);
    }
  }
}

/** A negative entry's bytes: the message the seam publishes and, after a NUL, the compiler's whole
 *  diagnostic where that is more than the message. Both halves, because a served rejection must
 *  be the rejection a fresh compile would have thrown: the stillborn rule (core stillborn.ts)
 *  compares DIAGNOSTICS, and a store that kept only the bounded message would make a warm run
 *  decide on less than a cold one read. */
const rejectionBody = (r: CompilerRejection): string =>
  r.diagnostic === r.message ? r.message : `${r.message}\0${r.diagnostic}`;
const rejectionFrom = (body: string): CompilerRejection => {
  const cut = body.indexOf('\0');
  return cut < 0 ? new CompilerRejection(body) : new CompilerRejection(body.slice(0, cut), body.slice(cut + 1));
};

export interface CandCache {
  /** `off` once this cache has REFUSED — every call site tests it before doing anything. */
  readonly mode: CandCacheMode;
  /** Resolve the namespace NOW. Call it before the first candidate compiles: the stamp probe
   *  runs the real compile pipeline, and resolving it lazily (from inside `verify`, say) makes
   *  it run AFTER a candidate, which with a shared scratch slot overwrites that candidate's
   *  object. That exact ordering poisoned 8 keys and flipped 2 benchmark rows once already. */
  warm(): void;
  /** The stored answer: an object PATH, a stored deterministic rejection, or
   *  undefined for a miss. A store racing with another process is a MISS, never a throw. */
  get(key: string, symbol: string): string | CompilerRejection | undefined;
  /** Store `objPath`'s bytes and return the path to serve — the STORE's path, so a warm run and
   *  a cold run hand the caller the same kind of stable read-only path. */
  put(key: string, symbol: string, objPath: string): string;
  /** Store a DETERMINISTIC rejection (the compiler ran and said no). Never a spawn failure, a
   *  timeout or a signal: a transient stored as a rejection drops that candidate on every future
   *  run. */
  putFail(key: string, symbol: string, rejection: CompilerRejection): void;
  /** The caller got NEITHER an object nor a storable rejection for this key — a spawn failure, a
   *  timeout, a signal — so there is no fresh answer to audit against. Give back whatever was
   *  WITHHELD for the audit (an object path, a stored rejection, or undefined for a key that was
   *  never withheld), and count the abandonment.
   *
   *  This exists because sampling must never be worse than not sampling. A warm run had ZERO
   *  exposure to a transient compile failure — it never compiled — and withholding a sampled
   *  fraction hands that fraction straight back to the hazard, deleting a spelling under a RANDOM
   *  per-run seed. Falling back to the stored answer is exactly what an unaudited run would have
   *  been served, and it is counted so the audit's own shortfall is visible. */
  abandonAudit(key: string, symbol: string): string | CompilerRejection | undefined;
  /** verify mode only, fresh compile SUCCEEDED: compare the stored answer against it. Differing
   *  bytes are a mismatch; so is a stored REJECTION, which would have dropped this candidate. */
  verify(key: string, symbol: string, objPath: string): void;
  /** verify mode only, fresh compile was a DETERMINISTIC REJECTION: a stored OBJECT for this key
   *  is a mismatch — it would have been scored as a candidate that no longer compiles. This is
   *  the half of the store that dominates what a warm run is SERVED: 30,332 of 36,025 answers,
   *  84%, on one full `pnpm bench run`. */
  verifyFail(key: string, symbol: string, rejection: CompilerRejection): void;
}

/** A stored answer as `lookup` finds it, with the entry's mtime — the last time a run used it. */
type Found = { obj: string; at: number } | { fail: string; path: string; at: number };

/** How old an entry's mtime may be before a SERVE refreshes it. The prune evicts least recently
 *  USED first, across namespaces, and an entry's mtime is the only record of use it has: a store
 *  that is hit and never rewritten otherwise keeps the time the entry was first written, and its
 *  hottest keys look like its coldest. Refreshed at most once an hour per entry — one `utimes` per
 *  served entry per run at most, and far less than that within one — and an hour is also the
 *  grace window below which a namespace is not touched at all, so finer order would buy nothing.
 *  An `.o` is a hardlink, so this also refreshes its `objects/` inode, which only keeps it out of
 *  `reapUnlinked` for longer. Best-effort: a store this process cannot write still serves. */
const SERVE_TOUCH_MS = 60 * 60 * 1000;
const refresh = (path: string, at: number): void => {
  const now = Date.now();
  if (now - at < SERVE_TOUCH_MS) {
    return;
  }
  try {
    utimesSync(path, now / 1000, now / 1000);
  } catch {
    /* an entry pruned or unwritable under us keeps its old age; serving is unaffected */
  }
};

/** The inert cache: every call site tests `mode` first, so this is what a REFUSAL and an opt-out
 *  both collapse to. */
const OFF: CandCache = {
  mode: 'off',
  warm() {},
  get: () => undefined,
  put: (_k, _s, o) => o,
  putFail() {},
  abandonAudit: () => undefined,
  verify() {},
  verifyFail() {},
};

/** What an audit did, from the point of view of a caller holding a fresh answer and deciding what
 *  to hand back. `absent` — there was nothing stored to compare against (a sibling shard pruned the
 *  entry between the `get` and the `put`), so the caller stores normally. `sound` — the store
 *  agrees with the fresh compile, or was repaired until it did. `unrepaired` — it disagreed and the
 *  repair did not land, so NOTHING in the store may be served for this key: the fresh answer in the
 *  caller's hand is the only correct one left. */
type AuditVerdict = 'absent' | 'sound' | 'unrepaired';

/**
 * One cache instance for one compile pipeline.
 *
 * `label` names the pipeline in the counters and in a refusal. `stamp` is called AT MOST ONCE
 * and must return a hex digest over every input the object depends on — or NOT_CACHEABLE.
 */
export function candCache(label: string, stamp: () => string): CandCache {
  sayConfigNotes();
  if (MODE === 'off') {
    return OFF;
  }
  let ns: string | undefined;
  let refused = false;

  const namespace = (): string | undefined => {
    if (ns !== undefined || refused) {
      return ns;
    }
    let s: string;
    try {
      s = stamp();
    } catch (e) {
      refused = true;
      bump('refused');
      say(`REFUSED label=${label} reason=stamp-threw: ${(e as Error).message}`);
      return undefined;
    }
    if (s === NOT_CACHEABLE || !/^[0-9a-f]{16,}$/.test(s)) {
      refused = true;
      bump('refused');
      say(
        s === NOT_CACHEABLE
          ? `REFUSED label=${label} reason=object-is-not-a-pure-function-of-its-input (the stamp probe failed, or compiled to different bytes in two directories)`
          : `REFUSED label=${label} reason=stamp-is-not-a-digest: ${JSON.stringify(s).slice(0, 80)}`,
      );
      return undefined;
    }
    const resolved = s.slice(0, 16);
    if (process.env.ASMLIFT_CANDCACHE_TRACE) {
      say(`ns label=${label} ns=${resolved}`);
    }
    // A STORE THIS PROCESS CANNOT PREPARE IS A COLD STORE, never a compile failure: a throw out of
    // `get`/`put`/`warm` reaches the candidate compile, whose callers read any exception as "this
    // spelling does not compile" and drop it from the fan. The default ROOT under `$TMPDIR`, on a
    // shared `/tmp` or a CI runner, belongs to whoever ran first — and ENOSPC, a read-only mount
    // and a store copied with `cp -a` all land here too.
    try {
      const nsDir = join(ROOT, 'ns', resolved);
      mkdirSync(nsDir, { recursive: true });
      mkdirSync(OBJECTS, { recursive: true });
      utimesSync(nsDir, new Date(), new Date());
      claimNamespace(nsDir);
      pruneOnce(resolved);
      enterNamespace(nsDir);
    } catch (e) {
      refused = true;
      bump('refused');
      say(`REFUSED label=${label} reason=store-unusable: ${(e as Error).message}`);
      return undefined;
    }
    ns = resolved;
    return ns;
  };

  // The key is over the namespace TOO, so a stored answer can never be read under a different
  // toolchain even if the directory layout were tampered with.
  const keyId = (n: string, key: string, symbol: string): string => sha(`${label} ${n} ${symbol} ${key}`);
  const pathFor = (n: string, key: string, symbol: string, ext: 'o' | 'fail'): string => {
    const k = keyId(n, key, symbol);
    return join(ROOT, 'ns', n, k.slice(0, 2), `${k}.${ext}`);
  };

  /** Keys this instance WITHHELD from a serve so the caller would compile them (`auditing`), and
   *  keys whose audit is FINISHED — done, abandoned or stale (`audited`, so a later lookup of the
   *  same key is served normally rather than withheld again). Both hold only sampled keys, so both
   *  stay small. `auditing` is registered module-wide so `cacheStats()` can report what is still
   *  outstanding; without that, an abandoned withholding is invisible on the `[candcache]` line. */
  const auditing = new Set<string>();
  const audited = new Set<string>();
  pendingAudits.add(auditing);

  /** What the store would SERVE for this key: an object first — and only a non-empty regular file
   *  counts — a stored rejection second, otherwise nothing. `get` and both halves of `verify` ask
   *  through this one reader, so verify mode audits the answer a serve would actually get rather
   *  than the store's raw contents; asked separately, the precedence between an `.o` and a `.fail`
   *  for one key is outside the audit's reach by construction. */
  const lookup = (n: string, key: string, symbol: string): Found | undefined => {
    try {
      const o = pathFor(n, key, symbol, 'o');
      const st = statSync(o, { throwIfNoEntry: false });
      if (st !== undefined && st.isFile() && st.size > 0) {
        return { obj: o, at: st.mtimeMs };
      }
    } catch {
      /* a store being rewritten under us is a MISS: recompiling is always correct */
    }
    try {
      const f = pathFor(n, key, symbol, 'fail');
      const at = statSync(f).mtimeMs;
      return { fail: readFileSync(f, 'utf8'), path: f, at };
    } catch {
      /* no negative entry, or it vanished — either way, a miss */
    }
    return undefined;
  };

  /** An audit's REPAIR is best-effort; its REPORT is not, and the two must not share a fate. A
   *  store that has gone unwritable or is being pruned under us would otherwise turn a
   *  disagreement into a thrown exception, and BOTH call sites read an exception out of a
   *  candidate compile as "this spelling does not compile" and delete it from the fan — the same
   *  loud-failure-traded-for-a-silent-wrong-answer shape `namespace()` was fixed for. The
   *  `mismatch` counter and `MISMATCHES.log` have already been written by the time this runs. */
  const repair = (what: () => void): boolean => {
    try {
      what();
      return true;
    } catch (e) {
      say(`could not repair a mismatched entry (the mismatch is still reported): ${(e as Error).message}`);
      return false;
    }
  };

  /** A repair that did not land leaves the entry the audit just PROVED WRONG sitting in the store,
   *  where the next run serves it and only another sampling draw would look at it again. So drop the
   *  key's own entries: a miss recompiles, which is always correct. Best-effort in turn — the store
   *  may be unwritable, which is one way the repair failed — but `ns/` and `objects/` are separate
   *  directories, so the shape that produced this (an unwritable `objects/` under a writable `ns/`)
   *  is cleaned by exactly this even though the rewrite could not be. */
  const discard = (n: string, key: string, symbol: string): void => {
    for (const ext of ['o', 'fail'] as const) {
      try {
        rmSync(pathFor(n, key, symbol, ext), { force: true });
      } catch {
        /* the disagreement is reported either way; an unwritable store cannot be cleaned here */
      }
    }
  };

  /** One place turns "did the repair land?" into the verdict, so both audits answer it the same
   *  way and neither can forget the drop. */
  const settle = (n: string, key: string, symbol: string, repaired: boolean): AuditVerdict => {
    if (repaired) {
      return 'sound';
    }
    discard(n, key, symbol);
    return 'unrepaired';
  };

  /** The stored-vs-fresh comparison for a SUCCESSFUL compile, without the mode test — `verify`
   *  mode runs it for every key, `on` mode runs it from `put` for a sampled one. ONE comparison,
   *  not two: a second copy is a second place for the two directions to drift, and the OUTCOME
   *  direction — a stored rejection against a fresh object — is the one that silently drops a
   *  candidate rather than mis-scoring it.
   *
   *  The verdict is what a caller holding the fresh answer needs: whether there was anything to
   *  audit, and — because the repair is best-effort — whether the store may still be served for
   *  this key. A fresh compile is always the right answer, whatever the store did or did not
   *  hold. */
  const auditObject = (n: string, key: string, symbol: string, objPath: string): AuditVerdict => {
    let fresh: Buffer;
    try {
      fresh = readFileSync(objPath);
    } catch {
      return 'absent';
    }
    const found = lookup(n, key, symbol);
    if (found === undefined) {
      return 'absent';
    }
    const stored = pathFor(n, key, symbol, 'o');
    if ('fail' in found) {
      // The direction nothing was auditing: the store says this candidate does not compile and
      // it does. Served under `on`, that spelling is silently dropped from the row's fan.
      report(
        `OUTCOME MISMATCH label=${label} ns=${n} symbol=${symbol} stored=rejection fresh=object:${sha(fresh).slice(0, 16)}:${fresh.length}`,
      );
      return settle(
        n,
        key,
        symbol,
        repair(() => {
          rmSync(pathFor(n, key, symbol, 'fail'), { force: true });
          linkInto(fresh, stored);
        }),
      );
    }
    let a: Buffer;
    try {
      a = readFileSync(found.obj);
    } catch {
      return 'absent'; // the entry vanished between the lookup and the read: the fresh compile is the answer
    }
    if (!a.equals(fresh)) {
      report(
        `BYTE MISMATCH label=${label} ns=${n} symbol=${symbol} stored=${sha(a).slice(0, 16)}:${a.length} fresh=${sha(fresh).slice(0, 16)}:${fresh.length}`,
      );
      // the fresh bytes are the truth, whatever the store holds
      return settle(
        n,
        key,
        symbol,
        repair(() => linkInto(fresh, stored)),
      );
    }
    bump('verified');
    return 'sound';
  };

  /** The same for a fresh DETERMINISTIC REJECTION — 84% of what a warm bench store serves. */
  const auditRejection = (n: string, key: string, symbol: string, rejection: CompilerRejection): AuditVerdict => {
    const found = lookup(n, key, symbol);
    if (found === undefined) {
      return 'absent';
    }
    if ('obj' in found) {
      // The store holds an OBJECT for a TU that no longer compiles: served under `on` it would
      // be scored as a candidate the toolchain now rejects.
      report(
        `OUTCOME MISMATCH label=${label} ns=${n} symbol=${symbol} stored=object fresh=rejection: ${rejection.message.split('\n')[0].slice(0, 120)}`,
      );
      return settle(
        n,
        key,
        symbol,
        repair(() => {
          rmSync(found.obj, { force: true });
          writeAtomic(pathFor(n, key, symbol, 'fail'), rejectionBody(rejection));
        }),
      );
    }
    // The OUTCOME is what is compared, not the diagnostic text: a compiler's message can carry
    // a scratch path or a line the harness reformats, and neither is the answer the cache
    // serves. Agreement here is what makes the negative half of the store audited at all.
    bump('verifiedFail');
    return 'sound';
  };

  /** Hand a found entry back the way this store answers: an object path, or the stored rejection
   *  as an Error. The counter is bumped HERE, so the two paths that serve an entry (`get`, and
   *  `abandonAudit` taking a withheld answer back) cannot come to count a serve differently. */
  const serve = (found: Found): string | CompilerRejection => {
    refresh('obj' in found ? found.obj : found.path, found.at);
    if ('obj' in found) {
      bump('hit');
      return found.obj;
    }
    bump('failHit');
    return rejectionFrom(found.fail);
  };

  /** Is this key one `get` withheld for an audit? Claims it, so the audit runs exactly once and a
   *  later lookup in the same run is served. `Set.prototype.delete` returns a boolean (unlike
   *  `add`, which returns the Set), and this is the only place that distinction may be relied on. */
  const claimAudit = (id: string): boolean => {
    if (!auditing.delete(id)) {
      return false;
    }
    audited.add(id);
    return true;
  };

  return {
    get mode(): CandCacheMode {
      return refused ? 'off' : MODE;
    },
    warm(): void {
      namespace();
    },
    get(key, symbol) {
      const n = namespace();
      if (n === undefined) {
        return undefined;
      }
      const found = lookup(n, key, symbol);
      if (found === undefined) {
        bump('miss');
        return undefined;
      }
      // Only a key the store CAN answer is sampled: a miss is already going to be compiled, and
      // there would be nothing to compare the result against.
      const id = keyId(n, key, symbol);
      // WITHHELD AT MOST ONCE, which is why `audited` exists beside `auditing`. Re-asserting the
      // withholding on every later lookup turns one transient compile failure into a permanent
      // miss for that key for the rest of the process — strictly worse than the uncached run the
      // doc compares against, which at least has no correct answer sitting on disk.
      // `Set.prototype.add` returns the Set, not a boolean, so the `has` must be its own test.
      if (MODE === 'on' && !audited.has(id) && !auditing.has(id) && isSampled(id)) {
        auditing.add(id);
        bump('sampled');
        return undefined;
      }
      // The lookup above, never a second one: re-reading here would reopen a window between the
      // withholding decision and the answer it decided about.
      return serve(found);
    },
    put(key, symbol, objPath) {
      const n = namespace();
      if (n === undefined) {
        return objPath;
      }
      // A SAMPLED key's fresh object goes to the COMPARISON, never to a plain store. Storing it
      // first is the hazard that makes sampling worse than nothing: it overwrites the very bytes
      // the sample was withheld to compare against, the mismatch is never reported, and the store
      // heals itself into a clean-looking audit of the defect it exists to find.
      if (claimAudit(keyId(n, key, symbol))) {
        const verdict = auditObject(n, key, symbol, objPath);
        if (verdict !== 'absent') {
          // Serve the STORE's path where the store holds the truth, so a sampled key is
          // indistinguishable downstream from a served one — and the CALLER'S OWN object where it
          // does not. A repair is best-effort: when it fails, `dest` still holds the bytes this
          // call has just reported as wrong, and handing them back would score the fan on a lie
          // the module had already caught. `objPath` is the fresh compile, in hand, correct.
          const dest = pathFor(n, key, symbol, 'o');
          return verdict === 'sound' && existsSync(dest) ? dest : objPath;
        }
        // The audit was claimed and there was nothing left to compare it against — a sibling
        // shard pruned the entry between the get and the put. Counted so `sampled` reconciles;
        // the fresh object still stores normally below.
        bump('sampledStale');
      }
      // A store that cannot take this object is not a failure of the RUN — the caller's own object
      // is the answer either way — but it is not nothing, and each of the three ways it happens is
      // counted rather than returned silently. A store that never warms otherwise looks exactly
      // like a store that was never asked to.
      let bytes: Buffer;
      try {
        bytes = readFileSync(objPath);
      } catch {
        bump('putUnreadable');
        return objPath; // the caller's own object is the answer; storing it is best-effort
      }
      if (bytes.length === 0) {
        bump('putEmpty');
        return objPath; // an empty object is not an answer; the caller's own guards speak
      }
      const dest = pathFor(n, key, symbol, 'o');
      try {
        linkInto(bytes, dest);
      } catch {
        bump('putUnstorable');
        return objPath;
      }
      bump('stored');
      return dest;
    },
    putFail(key, symbol, rejection) {
      const n = namespace();
      if (n === undefined) {
        return;
      }
      if (claimAudit(keyId(n, key, symbol))) {
        if (auditRejection(n, key, symbol, rejection) !== 'absent') {
          return;
        }
        bump('sampledStale');
      }
      const dest = pathFor(n, key, symbol, 'fail');
      try {
        mkdirSync(dirname(dest), { recursive: true });
        writeAtomic(dest, rejectionBody(rejection));
        bump('failStored');
      } catch {
        bump('failUnstorable'); // a store that cannot be written is a cold store, and says so
      }
    },
    abandonAudit(key, symbol) {
      const n = namespace();
      if (n === undefined) {
        return undefined;
      }
      if (!claimAudit(keyId(n, key, symbol))) {
        return undefined; // this key was never withheld; the caller's failure is its own
      }
      bump('sampledAbandoned');
      const found = lookup(n, key, symbol);
      return found === undefined ? undefined : serve(found);
    },
    verify(key, symbol, objPath) {
      if (MODE !== 'verify') {
        return;
      }
      const n = namespace();
      if (n !== undefined) {
        auditObject(n, key, symbol, objPath);
      }
    },
    verifyFail(key, symbol, rejection) {
      if (MODE !== 'verify') {
        return;
      }
      const n = namespace();
      if (n !== undefined) {
        auditRejection(n, key, symbol, rejection);
      }
    },
  };
}
