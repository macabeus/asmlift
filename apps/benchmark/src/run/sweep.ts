// `pnpm bench sweep` — the CORPUS-WIDE, COMPILE-FREE differential re-lift: what does this tree
// decompile differently from another one, over every row, map-ful and map-less.
//
// WHY THIS IS A SUBCOMMAND. Twenty agents wrote this by hand across six rounds (census.ts,
// sweep.ts, fanhash.ts, det.mts, c3-census.mts, rowhash.mts, kcensus.mts…), 31 driver calls by 14
// agents, and a compile-free differential re-lift was reinvented in 37 rounds. Their scripts agree
// on the payload almost exactly — per row, the emitted C's hash, its diagnostic count, and
// optionally the enumerated fan's variations/source hash — and disagree on everything that is not the
// payload: where the script lives, how it resolves `@asmlift/*`, which tree it points at, whether
// it shards, and which rows it skips. That remainder is what got rewritten, not the idea. The
// three failure modes it produced, all measured in this project's own transcripts:
//
//   - `ERR_MODULE_NOT_FOUND` on the hand-built rig in 41 of 51 rounds. The repo root does not
//     depend on `@asmlift/core`, a script outside the repo resolves neither `@asmlift/core/*` nor
//     `@asmlift/cli/*`, and a script inside `apps/benchmark/` resolves both — so every round
//     rediscovered where the file has to sit, and half of them settled on a relative import that
//     only works from one directory (`./packages/core/src/pipeline`).
//   - an untracked probe script is CODE to `provenance.ts`, so a rig left behind stamps the next
//     `bench run` dirty and `bench:merge` refuses the result — after ~2,000 s.
//   - the hand rigs hardcode the OTHER tree's absolute path (`/private/tmp/wt-c3-rev-breaker-2`),
//     so the next round's rig is a copy with the path edited, and a stale copy silently measures
//     the wrong tree.
//
// WHAT DECIDES WHETHER THIS GETS USED. `bench fan` shipped for a real pain and four of the six
// rounds after it still hand-built the same probe, because it is ROW-SCOPED by construction and
// the rigs are not: they iterate the whole corpus, AND they iterate raw `.s` files out of project
// checkouts, on functions that are not benchmark rows at all. So the unit of iteration here is
// deliberately wider than a row — `--asm-dir` sweeps a tree of `.s`/`.inc` files under the same
// record shape and the same diff.
//
// WHAT IT COSTS is `docs/bench-cost.md` §1, dated and re-measured there and nowhere else — a
// second copy of that table drifts, and this header's did. The SHAPE of the price is the part that
// belongs here:
//
//   - the price of this command is the `--base` row, not the one-side row: a sweep with no base
//     compares nothing, and the base side does NOT amortize — the same provisioned base tree costs
//     the same ~170 s on its second comparison as on its first, while that tree sweeping ITSELF in
//     its own process is 58.3 s. Where the difference goes is NOT understood (it is not target
//     builds: on the real tier the base side is 40.0 s against a head side of 35.2 s with not one
//     cache file written). Scope with `--tier`/`--project` when the question is scoped.
//   - of a cold whole-corpus run, ~116 s is BUILDING the scoring targets and ~2.3 s is the 1,346
//     lifts. Lifting the whole corpus is free; everything else is the harness getting the row's own
//     configuration in front of it. That is why the default is lift-only and `--fan` is a flag:
//     enumeration is ~120× the lift and is where a corpus sweep stops being cheap.
//
// WHAT IT DOES NOT DO. It never compiles a candidate and never scores one, so it cannot tell you
// whether a row MATCHES — that is `bench run` (`docs/bench-cost.md` §1). It tells you which rows
// your branch SPELLS differently, which is the question a round asks twenty times before it asks
// the other one once.
import {
  ARTIFACT_INDEX,
  type ArtifactIndex,
  type Identifiable,
  LEGACY_ARTIFACT,
  artifactLayout,
  onlySelects,
  projectFile,
} from '@asmlift/bench-schema';
import { artifactFilesIn } from '@asmlift/bench-schema/artifact-fs';
import { canonicalFlagsOf, isToolchainId } from '@asmlift/core/target';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { realRowIdentities } from '../cases/manifests';
import { REPO_ROOT, RESULTS_DIR } from '../config';
import { readWorktreeArtifact, rekeyToCurrent } from '../report/committed';
import { TOOLCHAINS } from '../toolchains';
import { type AdmissionRequest, PEAK_BYTES } from './admission';
import { estimatedScoreTime, recordedRankRates, secondsPerCandidate } from './price';
import { MAP_MODES, type RecordClass, type SweepSelection, TREE_MODULES } from './sweep-driver';
import { dtkProjectRefusal } from './sweep-dtk';

/** One row, one map mode, in one tree. Every field is a fact a hand rig recorded, and the set is
 *  closed on purpose: a sweep whose payload each round extends is a rig with a stable filename,
 *  and the diff below has to know every field to compare it. */
export interface SweepRecord {
  /** `project:sym:toolchain` for a row, `asm:<path relative to --asm-dir>` for a file, or
   *  `dtk:<unit>:<sym>` for a function of a `--dtk` project's unit object */
  id: string;
  /** `harness` = the row's own configuration (`rankOptionsFor`); `nomap` = the same minus the
   *  symbol map. Both, because a symbol-fed row and the same row without one take different paths
   *  through naming and global recovery, and a change that moves only one of them is exactly the
   *  change a one-map-mode rig reports as inert. */
  mapMode: string;
  /** sha1/12 of the scrubbed asm this record was lifted FROM, and of the option object it was
   *  lifted WITH (`rankOptionsFor`'s result — prototypes, `asmData`, the symbol map). The INPUT,
   *  recorded because each side of a comparison loads its own tree's dataset and harness: without
   *  these two fields a dataset edit under a stable row id moves `src` and reads as a decompiler
   *  change. See `optsDigest` in sweep-driver.ts for the measurement. */
  asm?: string;
  opts?: string;
  /** sha1/12 of the emitted C. THE field: everything else is context for reading a move in it. */
  src?: string;
  /** the emitted C's length, so a hash move can be read as "one token" or "half the function" */
  len?: number;
  /** `decompile`'s diagnostics, at `onGap: 'annotate'` — the count that makes a row `declined` */
  diag?: number;
  /** `ASMLIFT_ERROR` markers in the emitted C (annotate mode's loud-fail, see annotate-mode) */
  marks?: number;
  /** the first line of what the lift threw, when it did */
  threw?: string;
  /** WHAT KIND OF ANSWER this record is (`RecordClass`): lifted, refused for the SHAPE of its input,
   *  declined by the decompiler, threw, or never lifted and why. The counts above cannot say it: a
   *  GNU-as `.s` handed to an objdump frontend comes back as an annotated stub, `diag` 1 and `marks`
   *  1, exactly like a function the decompiler read and declined, so a sweep of nothing but such stubs
   *  compares "0 moved" while measuring no decompiler at all. */
  cls?: RecordClass;
  /** the first diagnostic's reason (or the refusal's), first line, when the record is not `lifted` */
  reason?: string;
  /** `--fan` only: how many candidates enumeration produced (`enumerateRanked`) */
  fan?: number;
  /** `--fan` only: sha1/12 over (variations, source) pairs IN ENUMERATION ORDER, each name `/`-joined. Ordered and not
   *  sorted: the order is what the ranker consumes, so a reorder with the same set is a real
   *  change to what gets scored first, and `--repeat` exists to tell a reorder from a flake. */
  fanHash?: string;
  /** `--fan` only: sha1/12 over the candidates' sources alone, in enumeration order — see
   *  `fanDigests` in sweep-driver.ts for what each of the three fan hashes can see. */
  fanSourceHash?: string;
  /** `--fan` only: sha1/12 over the candidates' variations alone, each as its `/`-joined string,
   *  in enumeration order. */
  fanNamesHash?: string;
  /** `--fan` only: the first line of what enumeration threw. Not an error — `enumerateRanked` has
   *  no annotate mode, so every row that publishes `declined` throws here (234 of the 1,062 rows
   *  the artifact carries at bd7ad596), and the census must count them rather than stop at the
   *  first one. */
  fanThrew?: string;
  /** why this row produced nothing: `toolchain` (unavailable), `build` (target build failed),
   *  `fan-limit` (bigger than `SWEEP_FAN_LIMIT`, see below) */
  skipped?: string;
}

/** The fields the diff compares, in the order it prints them. The INPUT fields come first, because
 *  a line that opens `asm … -> …` is a different finding from one that opens `src … -> …`. A record
 *  field missing from this list is written to `--json` and never compared, so a sweep that gains a
 *  field gains it here too. */
export const FIELDS = [
  'asm',
  'opts',
  'src',
  'len',
  'diag',
  'marks',
  'threw',
  'cls',
  'reason',
  'fan',
  'fanHash',
  'fanSourceHash',
  'fanNamesHash',
  'fanThrew',
  'skipped',
] as const;

/** The fields a record carries only since sweeps classify their records (`cls`). Compared only
 *  between two records that both carry `cls`: `--compare` of a JSON an older tree wrote against one
 *  this tree wrote would otherwise move every record (`cls - -> lifted`) while nothing in the
 *  decompiler moved. */
const CLASS_FIELDS: ReadonlySet<string> = new Set(['cls', 'reason']);

/** Whether a record set says what kind of answer each of its records is: false for one an older
 *  tree's `--json` wrote, whose records carry no `cls`. An unmeasured record is classed by its
 *  `skipped` on either tree. */
export const classified = (records: readonly SweepRecord[]): boolean =>
  records.every((r) => r.cls !== undefined || unmeasured(r));

/** A record for which NOTHING was lifted: the row's toolchain is unavailable here, or its target
 *  would not build. `fan-limit` is deliberately not one of these — that row WAS lifted, the guard
 *  announced itself by name before paying, and only its enumeration is missing. */
export const unmeasured = (r: SweepRecord): boolean => r.skipped === 'toolchain' || r.skipped === 'build';

/** How many records in a sweep measured nothing, by cause. */
export function unmeasuredCounts(records: readonly SweepRecord[]): { total: number; toolchain: number; build: number } {
  const toolchain = records.filter((r) => r.skipped === 'toolchain').length;
  const build = records.filter((r) => r.skipped === 'build').length;
  return { total: toolchain + build, toolchain, build };
}

/** The population a record belongs to, for the per-set counts: a dataset row's project, or the raw
 *  population (`asm`, `dtk`) it was read from — one `--asm-dir` or `--dtk` root per sweep. */
export const setOf = (id: string): string => id.slice(0, Math.max(0, id.indexOf(':'))) || id;

/** One population's denominator, off the records of ONE map mode (a function lifts once per map mode
 *  and is counted once). */
export interface SetCounts {
  set: string;
  /** records of this map mode: one per function (or row) the sweep found, save `no-function` ones */
  functions: number;
  lifted: number;
  /** `--asm-dir` files that define no function at all (`no-function`): not functions,
   *  so not in `functions` and not in `byClass` */
  noFunction: number;
  byClass: Partial<Record<RecordClass | 'unclassed', number>>;
}

export function setCounts(records: readonly SweepRecord[], mapMode: string): SetCounts[] {
  const sets = new Map<string, SetCounts>();
  for (const r of records) {
    if (r.mapMode !== mapMode) {
      continue;
    }
    const set = setOf(r.id);
    let c = sets.get(set);
    if (c === undefined) {
      c = { set, functions: 0, lifted: 0, noFunction: 0, byClass: {} };
      sets.set(set, c);
    }
    if (r.cls === 'no-function') {
      c.noFunction++;
      continue;
    }
    c.functions++;
    const cls = r.cls ?? (unmeasured(r) ? 'unmeasured' : 'unclassed');
    if (cls === 'lifted') {
      c.lifted++;
    }
    c.byClass[cls] = (c.byClass[cls] ?? 0) + 1;
  }
  return [...sets.values()].sort((a, b) => a.set.localeCompare(b.set));
}

/** One line per population: what was found, what lifted on each tree, and what did not and why —
 *  the DENOMINATOR a "0 moved" is read against: "0 moved" over a population in which no function
 *  reached a decompiler says nothing. */
export function setCountLines(
  head: readonly SweepRecord[],
  base: readonly SweepRecord[] | undefined,
  mapMode: string,
): string[] {
  const baseBySet = new Map((base === undefined ? [] : setCounts(base, mapMode)).map((c) => [c.set, c]));
  return setCounts(head, mapMode).map((c) => {
    const notLifted = Object.entries(c.byClass)
      .filter(([k]) => k !== 'lifted')
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k} ${n}`)
      .join(', ');
    const b = baseBySet.get(c.set);
    // a base whose records carry no `cls` (an older tree's `--json`) has no lifted count to print,
    // and "lifted 0 on the base" would say its decompiler lifted nothing
    const baseLifted =
      b !== undefined && (b.byClass.unclassed ?? 0) > 0 ? 'unknown (its records carry no cls)' : `${b?.lifted ?? 0}`;
    const lifted = base === undefined ? `${c.lifted} lifted` : `lifted ${baseLifted} on the base, ${c.lifted} here`;
    const apart = c.noFunction > 0 ? `; ${c.noFunction} file(s) define no function, not counted` : '';
    return `asmlift: [sweep] set ${c.set} (${mapMode}): ${c.functions} function(s), ${lifted}${notLifted ? `; not lifted here: ${notLifted}` : ''}${apart}`;
  });
}

/** The classes that say the SWEEP failed to hand the decompiler the function — its input's shape, a
 *  compiler asmlift has no target for, an object it could not cut — as opposed to the decompiler
 *  declining it. A population made of these measures no decompiler, whatever it compares. A
 *  `no-function` file is not among them: it is no function at all, so it is kept out of the
 *  population (`vacuity`) as it is kept out of the counts (`setCounts`). */
export const STRUCTURAL_CLASSES: readonly RecordClass[] = ['input-shape', 'unit-compiler-unknown', 'unsplit'];

/** At or above this share of one structural class, a population is vacuous. Not 1: a population of
 *  GNU-as files still holds the odd file the format check calls `unknown` and lets through. */
export const VACUOUS_SHARE = 0.95;

/** Why ONE tree's records measured nothing, or undefined when they measured something.
 *
 *  Over the MEASURED records of one map mode: a record nothing lifted (`unmeasured`) is the refusal
 *  above's to report (`unmeasuredRefusal`), and `--allow-unmeasured` keeps its meaning — save where
 *  EVERY record is unmeasured, which is vacuous here whatever that flag says: it keeps the rest of an
 *  answer, and a sweep with Docker down lifts no mwcc function at all. Otherwise vacuous is:
 *
 *  - one structural class (`STRUCTURAL_CLASSES`) holding `VACUOUS_SHARE` of them, or
 *  - not one record a decompiler ANSWERED — lifted or declined — over a selection of more than one
 *    function: what is left is structural refusals and throws, in whatever mix. A declined record is
 *    an answer, the one a round reads when it watches its declined targets' reasons move
 *    (`--only fcund` selects one row per toolchain, all declined), so a selection the decompiler read
 *    and declined whole is measured, not vacuous. ONE function that threw is still a question about
 *    that function, and the throw is its answer.
 *
 *  Records written before `cls` existed (an old `--json` side) carry none, and say nothing here. */
export function vacuity(records: readonly SweepRecord[], mapMode: string): string | undefined {
  const all = records.filter((r) => r.mapMode === mapMode);
  // a file defining no function is no function: out of the population whatever its share, and
  // vacuous only when it is ALL there is (a Splat subtree of rodata beside two functions is not)
  const mine = all.filter((r) => r.cls !== 'no-function');
  if (all.length > 0 && mine.length === 0) {
    return `all ${all.length} file(s) define no function, so no decompiler read them (e.g. ${all[0].id}: ${all[0].reason})`;
  }
  const measured = mine.filter((r) => !unmeasured(r) && r.cls !== 'unmeasured');
  if (measured.length === 0 && mine.length > 0) {
    // whatever `--allow-unmeasured` says: it keeps the REST of an answer, and here there is none
    return `all ${mine.length} function(s) were unmeasured — their toolchain is unavailable here or their target would not build — so nothing was lifted`;
  }
  if (measured.length === 0 || measured.some((r) => r.cls === undefined)) {
    return undefined;
  }
  for (const cls of STRUCTURAL_CLASSES) {
    const hit = measured.filter((r) => r.cls === cls);
    if (hit.length >= VACUOUS_SHARE * measured.length) {
      const what = `${hit.length} of ${measured.length} function(s) were refused as ${cls}`;
      return `${what}, so no decompiler read them${hit[0].reason ? ` (e.g. ${hit[0].id}: ${hit[0].reason})` : ''}`;
    }
  }
  if (measured.length > 1 && !measured.some((r) => r.cls === 'lifted' || r.cls === 'decline')) {
    const threw = measured.filter((r) => r.cls === 'threw').length;
    return `none of ${measured.length} function(s) was lifted or declined by a decompiler (${threw} threw, the rest were refused structurally)`;
  }
  return undefined;
}

/** Exit 2 when every tree the sweep lifted was vacuous (`vacuity`), naming the cause per tree; a
 *  comparison where only ONE side lifted nothing is an answer — its moves say so — and is left to
 *  them. */
function vacuityRefusal(
  trees: readonly { name: string; records: readonly SweepRecord[] }[],
  mapMode: string,
): number | undefined {
  const causes = trees.map((t) => ({ name: t.name, cause: vacuity(t.records, mapMode) }));
  if (causes.some((c) => c.cause === undefined)) {
    return undefined;
  }
  for (const c of causes) {
    note(`asmlift: [sweep] VACUOUS on ${c.name}: ${c.cause}.`);
  }
  const hint = causes.every((c) => c.cause?.includes('were unmeasured'))
    ? 'Check `which cpp` and the ASMLIFT_* env (round protocol trap #6); mwcc needs Docker.'
    : causes.every((c) => c.cause?.includes('define no function'))
      ? "Point --asm-dir at the tree of functions (a Splat project's asm/nonmatchings), not at its data."
      : '--asm-dir lifts, per file, the function the file is named after. A dtk project is swept with --dtk <project root>, which reads its unit objects; see docs/measurement-discipline.md.';
  note(`asmlift: [sweep] this sweep measured no decompiler, so its comparison is not an answer — exit 2. ${hint}`);
  return 2;
}

export interface RecordMove {
  id: string;
  mapMode: string;
  fields: { field: string; from: unknown; to: unknown }[];
}

export interface SweepDiff {
  moved: RecordMove[];
  baseOnly: string[];
  headOnly: string[];
  same: number;
  /** records that agree because NEITHER side lifted them. Counted apart from `same` because
   *  "identical" is a claim about two decompilers and this is the absence of one: with
   *  `ASMLIFT_AGBCC` unset — trap #6 of the round protocol, a login shell away — 618 of 1,620
   *  synthetic records were never lifted on either side and the summary called them identical. */
  notMeasured: number;
}

const key = (r: SweepRecord): string => `${r.id} ${r.mapMode}`;

/** BASE against HEAD, per row and per map mode. Both sides are produced by the SAME driver code (this
 *  tree's), differing only in which tree's decompiler it points at — the property every hand rig
 *  had by accident (one script, two invocations) and the one thing a base/head comparison cannot
 *  be correct without. */
export function compareSweeps(base: SweepRecord[], head: SweepRecord[]): SweepDiff {
  const b = new Map(base.map((r) => [key(r), r]));
  const h = new Map(head.map((r) => [key(r), r]));
  const moved: RecordMove[] = [];
  let same = 0;
  let notMeasured = 0;
  for (const [k, hr] of h) {
    const br = b.get(k);
    if (br === undefined) {
      continue;
    }
    // a record written before `cls` existed (an older tree's `--json`) says nothing about what
    // kind of answer it is, so the two class fields are compared only where BOTH records carry one
    const classed = br.cls !== undefined && hr.cls !== undefined;
    const fields = FIELDS.filter((f) => (classed || !CLASS_FIELDS.has(f)) && br[f] !== hr[f]).map((f) => ({
      field: f,
      from: br[f],
      to: hr[f],
    }));
    if (fields.length > 0) {
      moved.push({ id: hr.id, mapMode: hr.mapMode, fields });
    } else if (unmeasured(hr)) {
      notMeasured++;
    } else {
      same++;
    }
  }
  return {
    moved,
    baseOnly: [...b.keys()].filter((k) => !h.has(k)),
    headOnly: [...h.keys()].filter((k) => !b.has(k)),
    same,
    notMeasured,
  };
}

const show = (v: unknown): string => (v === undefined ? '-' : typeof v === 'string' ? v : String(v));

/** The lines a reader acts on. One per moved record, naming every field that moved — never a bare
 *  count, because "7 rows moved" is the input to the next twenty minutes of work and the row ids
 *  are the work. */
export function renderDiff(d: SweepDiff): string[] {
  const lines = d.moved.map(
    (m) =>
      `asmlift: [moved] ${m.id} ${m.mapMode} — ${m.fields.map((f) => `${f.field} ${show(f.from)} -> ${show(f.to)}`).join(', ')}`,
  );
  for (const k of d.baseOnly) {
    lines.push(`asmlift: [base-only] ${k} — the base tree produced this record and this tree did not`);
  }
  for (const k of d.headOnly) {
    lines.push(`asmlift: [head-only] ${k} — this tree produced this record and the base tree did not`);
  }
  return lines;
}

export interface NewlyRanked {
  id: string;
  fan: number;
  /** the ranked pass's price if every candidate compiles; `undefined` for a record that names no
   *  toolchain (`--asm-dir`) */
  seconds?: number;
}

/** Records whose enumeration THREW on the base and produced a fan on this tree: rows that declined
 *  there and will be RANKED by the next `bench run`. The `fan` move alone reads as a count, not as
 *  a price. Only the `harness` map mode, the one `bench run` ranks; the `nomap` record of the same
 *  row would count its price twice. */
export function newlyRanked(d: SweepDiff, rates: ReadonlyMap<string, number>): NewlyRanked[] {
  const out: NewlyRanked[] = [];
  for (const m of d.moved) {
    const fan = m.fields.find((f) => f.field === 'fan');
    const threw = m.fields.find((f) => f.field === 'fanThrew');
    // the base must have THROWN: a base swept without `--fan` has neither field, and its rows did
    // not decline
    if (
      m.mapMode !== 'harness' ||
      typeof fan?.to !== 'number' ||
      typeof threw?.from !== 'string' ||
      threw.to !== undefined
    ) {
      continue;
    }
    // matched as a suffix: identity.test.ts censuses every `:` cut of an id
    const toolchain = Object.keys(TOOLCHAINS).find((t) => m.id.endsWith(`:${t}`));
    const tier = m.id.startsWith('synthetic:') ? 'synthetic' : 'real';
    out.push({
      id: m.id,
      fan: fan.to,
      ...(toolchain !== undefined ? { seconds: fan.to * secondsPerCandidate(toolchain, tier, rates) } : {}),
    });
  }
  return out.sort((a, b) => (b.seconds ?? Infinity) - (a.seconds ?? Infinity) || b.fan - a.fan);
}

const priced = (s: number | undefined): string =>
  s === undefined ? 'unpriced (no toolchain)' : `up to ${estimatedScoreTime(1, s).replace(/^about /, '~')}`;

/** One line per newly ranked row, dearest first, and a total. "Up to", because a stillborn stop can
 *  end a fan before most of it compiles, and `fan` counts what enumeration produced. */
export function newlyRankedLines(rows: readonly NewlyRanked[], unreadable?: string): string[] {
  if (rows.length === 0) {
    return [];
  }
  const lines = rows.map(
    (r) => `asmlift: [newly-ranked] ${r.id} — declined on the base, fan ${r.fan} here, rank ${priced(r.seconds)}`,
  );
  const fan = rows.reduce((a, r) => a + r.fan, 0);
  const secs = rows.reduce((a, r) => a + (r.seconds ?? 0), 0);
  lines.push(
    `asmlift: [sweep] ${rows.length} row(s) newly ranked: ${fan} candidate(s), rank ${priced(secs)} — what the next \`bench run\` pays for them before one of them matches${
      unreadable ? ` (priced at the cold floor alone: ${unreadable})` : ''
    }`,
  );
  return lines;
}

/** Rows whose recorded fan is larger than this are SKIPPED by `--fan` and named, unless `--force`.
 *
 *  Not a wall-clock guard, because a wall-clock guard cannot pre-empt: enumerating one row is a
 *  single call that returns when it returns. So the guard reads the committed artifact's own
 *  `fanSize` for the row and refuses BEFORE paying, the way `bench fan`'s `FAN_SCORE_LIMIT`
 *  refuses before compiling.
 *
 *  WHAT IT EXCLUDES, off the committed artifact at bd7ad596 — checked, not assumed, because every
 *  hand rig hardcoded `LoadBGTilemapData|ProcessInputAndUpdateEntities` and only one of those two
 *  is a benchmark row at all (`LoadBGTilemapData` is a klonoa function this project prices in
 *  docs/ranked-repro.md at 225,792 spellings and over five hours; the dataset does not carry it,
 *  so a SKIP regex naming it protects the corpus sweep from nothing):
 *
 *    kleod:ProcessInputAndUpdateEntities:agbcc   77,760   EXCLUDED
 *    kleod:UpdateCameraScroll:agbcc              13,728   admitted, measured 25.1 s
 *    kleod:CountCollectedGems:agbcc               9,192   admitted, measured 83.0 s — the slowest
 *
 *  20,000 sits between the one giant and the largest row a round actually enumerates. Lower would
 *  exclude `CountCollectedGems`, which is this project's most-enumerated row and therefore the
 *  sweep's best customer; higher admits a row whose price nobody has measured.
 *
 *  AFTER THE 2026-09-13 KLEOD SWAP the rows above are retired (dataset/retired-rows.json), and the
 *  bracket was re-measured on the rows now at those addresses — `pnpm bench fan <row> --enumerate`,
 *  wall clock including the target build, compile-free:
 *
 *    kleod:PauseMenuScreenHandler:agbcc               27,360   over the limit, 91.2 s
 *    kleod:AthleticChallengeScrollUpdate:agbcc         8,416   16.6 s
 *    kleod:WorldMapScreenCheckNewWorldUnlocked:agbcc   3,600   50.5 s
 *
 *  The artifact of 2026-09-19 moves the giant and only the giant: PauseMenuScreenHandler is
 *  recorded at 30,240 there, the other two unchanged at 8,416 and 3,600, and it is still the only
 *  row in the corpus over the limit. 20,000 still sits between them. The giant is a third of the
 *  old one and the tier's cost profile moved with it: the NEXT artifact, not these numbers, is
 *  what prices the corpus.
 *
 *  A row the artifact does not carry has no recorded count and IS enumerated: the guard protects
 *  against the known giants and says so, rather than pretending to bound an unmeasured row. */
export const SWEEP_FAN_LIMIT = 20000;

type RecordedRow = Identifiable & { asmlift?: { fanSize?: number } };

/** The artifact's recorded fans, keyed by the CURRENT dataset's row ids — joined by row identity
 *  (bench-schema `joinArtifacts`), never by the id the artifact happened to publish.
 *
 *  Keyed by the artifact's own ids, this guard failed OPEN across the kleod source swap, and loudly
 *  in the wrong direction: `ProcessInputAndUpdateEntities` (77,760) was still "skipped" by name
 *  although no longer selected, six unrelated rows that kept their names made the artifact look like
 *  it priced the selection, and `PauseMenuScreenHandler` — the row now at that address, a different
 *  decompilation's source — was enumerated unguarded. Through the join, a renamed row keeps its
 *  recorded price, a row of another decompilation at the same address has none, and a real row the
 *  dataset no longer carries prices nothing. Synthetic rows are keyed by id on both sides. */
export function rekeyFans(recorded: readonly RecordedRow[], current: readonly Identifiable[]): Map<string, number> {
  const priced = recorded.filter((r) => typeof r.asmlift?.fanSize === 'number');
  return new Map([...rekeyToCurrent(priced, current)].map(([id, r]) => [id, r.asmlift!.fanSize!]));
}

/** sym → the fan the committed artifact recorded, for the `--fan` guard. Read off the COMMITTED
 *  artifact in this worktree rather than through `git show`: the guard's job is to keep a
 *  diagnostic from becoming an overnight job, and a ref that will not resolve must not be able to
 *  turn the guard off. A row the artifact does not carry (a new dataset row) has no recorded
 *  count and is enumerated — the guard protects against the known giants, and says so. */
export function recordedFans(): {
  fans: Map<string, number>;
  unreadable?: string;
  path?: string;
  rows?: number;
  /** the CURRENT dataset's real rows — what a selection can name, priced or not (see fanGuard) */
  current?: readonly Pick<Identifiable, 'id' | 'project' | 'aliases'>[];
} {
  // NO ARTIFACT AT ALL is this guard's documented open case: a checkout that has never published
  // one prices no row, every row enumerates, and the header says so. AN ARTIFACT THAT WILL NOT
  // PARSE must not read as the same thing — a truncated file mid-`bench merge`, or a shape change.
  // Swallowing that into an empty map turns the guard off with NO OUTPUT AT ALL: measured by
  // deleting the top-level `results` key, `--fan --only ProcessInputAndUpdateEntities` printed
  // nothing and was still enumerating 77,760 spellings at 120 s, against 0.3 s to refuse with the
  // artifact intact. A guard that disappears without a word is worse than no guard, so the caller
  // refuses instead.
  const { path, results, unreadable } = readWorktreeArtifact();
  if (unreadable !== undefined) {
    return { fans: new Map(), path, unreadable };
  }
  if (results === undefined) {
    return { fans: new Map() };
  }
  const current = realRowIdentities();
  return { fans: rekeyFans(results, current), path, rows: results.length, current };
}

/** Does this selection name that row? The same three filters `collect` applies, over a row ID
 *  instead of a `Case` — `synthetic:<sym>:<toolchain>` or `<project>:<sym>:<toolchain>`, where
 *  `--only` is a substring of the SYM or of a former name (`syntheticCases`/`realCases` both filter
 *  through bench-schema `onlySelects`, not the id) and the synthetic tier is the rows whose project
 *  is `synthetic`. Pass the row's `aliases`, or a renamed row reads as unselected here while
 *  `collect` sweeps it.
 *
 *  `--project` narrows the REAL tier only, because that is all `collect` passes it to
 *  (`realCases`): `--project sa3` with both tiers lifts every synthetic row too — 1,882 of the 1,932
 *  it lifted on 2026-10-20.
 *
 *  Exported because it is what lets the `--fan` guard say how much of its own selection the
 *  artifact could price, which is the difference between "no giants here" and "I cannot see". */
export function selectsRow(
  o: Pick<SweepOptions, 'tiers' | 'only' | 'project'>,
  id: string,
  aliases?: readonly string[],
): boolean {
  const parts = id.split(':');
  if (parts.length < 3) {
    return false;
  }
  const project = parts[0];
  const sym = parts.slice(1, -1).join(':');
  if (!o.tiers.includes(project === 'synthetic' ? 'synthetic' : 'real')) {
    return false;
  }
  // an EMPTY `--project` filters nothing, as `cases/real.ts` reads it (`!filter.project`)
  if (o.project && project !== 'synthetic' && project !== o.project) {
    return false;
  }
  return onlySelects(o.only, sym, aliases);
}

export interface SweepOptions extends SweepSelection {
  /** write the records to this file instead of (well, as well as) printing a summary */
  json?: string;
  /** compare two record files written by earlier runs, running nothing */
  compare?: readonly string[];
  /** a git ref: provision a worktree at it under `.local/` and sweep it as the base */
  base?: string;
  /** a worktree that already exists: sweep it as the base, provisioning nothing */
  baseDir?: string;
  /** run the selection this many times in ONE process (alternating direction) and report any
   *  record that disagreed with itself */
  repeat?: number;
  /** report rows whose toolchain is unavailable (or whose target will not build) and carry on,
   *  instead of exiting 2. For a machine that genuinely lacks a toolchain — mwcc needs Docker. */
  allowUnmeasured?: boolean;
}

function note(s: string): void {
  console.error(s);
}

/** Where `--base <ref>` puts the tree it provisions, named by the base's sha so a second sweep
 *  against the same revision reuses it.
 *
 *  `.local/` is the repo's sanctioned name for per-worktree local state and is gitignored, so a
 *  provisioned base can neither make this tree dirty nor reach `bench run`'s preflight — which
 *  matters, because an untracked file anywhere else under the repo is CODE to `provenance.ts` and
 *  voids the next full run after ~2,000 s. That was one of the three standing hazards of the hand
 *  rigs this replaces.
 *
 *  IT IS STILL A GIT WORKTREE, registered in the shared `.git`. Provisioning one is the same act a
 *  round's own setup performs, and it is cleaned up the same way: `git worktree remove <path>`, or
 *  `git worktree prune` once the directory is gone with the round's worktree. Nothing here removes
 *  it automatically — a base tree costs a `pnpm install` to rebuild and is reused by every later
 *  sweep against that revision, so deleting it after one comparison would be the expensive
 *  choice. */
export const BASE_TREES_DIR = join(REPO_ROOT, '.local', 'sweep-base');

function git(args: string[], cwd = REPO_ROOT): { ok: boolean; out: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

/** Materialize (or reuse) a worktree at `ref` and make it runnable.
 *
 *  WHAT A BASE TREE NEEDS, and it is less than the round protocol asks for: `node_modules`, and
 *  nothing else. `cases/real.ts` reads VENDORED preprocessed TUs rather than project checkouts, so
 *  the `checkouts/` and `toolchains/` symlinks a round's worktree needs for `pnpm test:matching`
 *  are not needed here — verified by sweeping all 252 real rows in a tree that had neither.
 *
 *  Returns the path, or an error STRING naming the step that failed. Never a throw: every refusal
 *  in this command prints a sentence and exits 2. */
function provisionBase(ref: string): { dir: string } | { error: string } {
  const sha = git(['rev-parse', `${ref}^{commit}`]);
  if (!sha.ok) {
    return {
      error: `--base ${JSON.stringify(ref)}: git cannot resolve that ref here. ${
        ref.startsWith('origin/') ? 'Run `git fetch origin` first.' : 'Name a branch, tag or sha this checkout has.'
      }`,
    };
  }
  const dir = join(BASE_TREES_DIR, sha.out.trim().slice(0, 12));
  if (!existsSync(dir)) {
    mkdirSync(BASE_TREES_DIR, { recursive: true });
    const add = git(['worktree', 'add', '--detach', dir, sha.out.trim()]);
    if (!add.ok) {
      return { error: `--base ${ref}: git worktree add failed:\n${add.out}` };
    }
    note(`asmlift: [sweep] provisioned base worktree ${dir} at ${sha.out.trim().slice(0, 12)} (${ref})`);
  }
  // THE FLOOR IS CHECKED BEFORE THE INSTALL, because it reads files out of the checkout and needs
  // no `node_modules`: otherwise a ref below the floor pays a whole `pnpm install` and is only then
  // told it could never have been swept. Same rule as the base-ref resolution below — take the
  // refusal before anything is paid for.
  const old = moduleFloorRefusal(dir);
  if (old !== undefined) {
    return { error: old };
  }
  if (!existsSync(join(dir, 'node_modules'))) {
    note(`asmlift: [sweep] pnpm install in the base tree (once per base revision, ~2 s)`);
    const r = spawnSync('pnpm', ['install', '--silent'], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) {
      return { error: `--base ${ref}: pnpm install failed in ${dir}:\n${(r.stderr ?? '').slice(0, 2000)}` };
    }
  }
  return { dir };
}

/** Sweep a tree that is not this one, through THIS tree's driver. The driver is spawned rather
 *  than imported so that the base tree's modules never share a process with this tree's — see
 *  sweep-driver.ts's header for why the dynamic-import-by-root shape is safe and what it assumes. */
/** Is this tree one THIS driver can sweep — and if not, which part of it is missing?
 *
 *  HOW FAR BACK `--base` REACHES, as a sentence instead of a raw `ERR_MODULE_NOT_FOUND` stack out
 *  of `tsx`'s resolver, and BEFORE the head sweep is paid for. The driver loads the NINE modules of
 *  `TREE_MODULES` from the tree under test and they are the harness's internals, which move: the
 *  newest by creation date is `apps/benchmark/src/asm-scrub.ts` (85f81116, 2026-09-09), so that
 *  commit is the floor — `packages/core/src/symbols.ts` (ed33699c, 2026-08-02) is the next one
 *  down, and the other seven date to 3b82f953 (2026-07-21). Against `2bb1cde6` (2026-08-22) the
 *  failure arrives as an unhandled stack and the word `ERR_MODULE_NOT_FOUND`, which is failure mode
 *  #1 of the hand rigs this command replaces.
 *
 *  WHAT IT CANNOT CATCH, said out loud: a module that still EXISTS with a CHANGED SIGNATURE.
 *  `rankOptionsFor`'s parameter list changed at ed33699c (it gained the symbol map) and again at
 *  85f81116, and a base on the other side of such a change lifts with DIFFERENT OPTIONS rather than
 *  with none — which is what each record's `opts` digest makes visible instead of silent.
 *
 *  AND THAT COMPENSATING CONTROL IS ONLY AS GOOD AS THE DIGEST: it holds for exactly the option
 *  shapes `canon` in sweep-driver.ts can render, and ed33699c's own change — a `rankOptionsFor`
 *  that builds a DIFFERENT symbol map rather than dropping the key — is one a digest that cannot
 *  see inside a `Map` reports as unchanged. Read that header before trusting this against a new
 *  option shape. */
function moduleFloorRefusal(dir: string): string | undefined {
  const missing = TREE_MODULES.filter((p) => !existsSync(join(dir, p)));
  if (missing.length > 0) {
    return `base tree ${dir} is older than this command's floor: it has no ${missing.join(', ')}. \`--base\` reaches back to 85f81116 (2026-09-09) for a whole-corpus sweep; compare against a newer revision, or use \`bench diff\` against the published artifact.`;
  }
  return undefined;
}

function baseTreeRefusal(dir: string): string | undefined {
  if (!existsSync(join(dir, 'node_modules'))) {
    return `base tree ${dir} has no node_modules — run \`pnpm install\` there, or use --base <ref>`;
  }
  return moduleFloorRefusal(dir);
}

/** One tree's pass, run by the driver in a CHILD process, which hands back only its records. The base
 *  side always runs this way (it needs that tree's modules), and so does the head side of a `--base`
 *  comparison, so the two passes' heaps are never alive at once: a head pass in the parent keeps
 *  its ~2 GB live through the base pass (docs/bench-cost.md §5 has the sweep's peak both ways). */
function collectInChild(
  dir: string,
  sel: SweepSelection,
  side: string,
): { records: SweepRecord[] } | { error: string } {
  const out = join(tmpdir(), `asmlift-sweep-${side === 'base' ? 'base' : 'head'}-${process.pid}.json`);
  const driver = join(import.meta.dirname, 'sweep-driver.ts');
  const tsx = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
  const r = spawnSync(tsx, [driver, dir, out, JSON.stringify(sel)], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'inherit', 'inherit'],
    maxBuffer: 1 << 28,
  });
  if (r.status !== 0) {
    rmSync(out, { force: true });
    return { error: `the ${side} sweep exited ${r.status ?? 'on a signal'} — nothing was compared` };
  }
  try {
    return { records: JSON.parse(readFileSync(out, 'utf8')) as SweepRecord[] };
  } catch (e) {
    return { error: `the ${side} sweep wrote no readable records: ${e instanceof Error ? e.message : e}` };
  } finally {
    // The handoff file is the transport, not an artifact — a leaked `$TMPDIR/asmlift-sweep-<side>-
    // <pid>.json` per run is how a scratch directory becomes unreadable.
    rmSync(out, { force: true });
  }
}

/** Does this sweep lift a WHOLE tier? Then it takes a sweep record in `run/lock.ts`'s register like a
 *  full `bench run`, and is refused beside one. `--tier` alone does not scope it — a whole tier is
 *  most of the price — and `--compare` runs nothing. Nor does `--project` while the synthetic tier
 *  is swept: it narrows the real tier only (`selectsRow`), so `--project pokeemerald` lifts 1,950
 *  of 2,303 rows. Only `--only`, `--asm-dir`, or `--project` with `--tier
 *  real` scope a sweep — and an EMPTY `--only=` or `--project=` scopes nothing: `collect` passes
 *  each on only when it is non-empty (`sweep-driver.ts`), and `bench run`'s `tierIsFiltered` reads
 *  them the same way, so `--only=` lifts the whole corpus and is whole here too. */
export function sweepIsWholeCorpus(
  o: Pick<SweepOptions, 'tiers' | 'only' | 'project' | 'asmDir' | 'dtk' | 'compare'>,
): boolean {
  return (
    o.compare === undefined &&
    !o.only &&
    o.asmDir === undefined &&
    o.dtk === undefined &&
    (!o.project || o.tiers.includes('synthetic'))
  );
}

/** Where `sweepRequest` reads which rows a scoped selection names, each read only when the price
 *  needs it: the committed artifact's row ids (for the synthetic share) and the current dataset's
 *  real rows (for the projects touched, former names included, as `collect` reads them). */
export interface SweepPriceRows {
  artifactIds: () => readonly string[] | undefined;
  realRows: () => readonly Pick<Identifiable, 'id' | 'project' | 'aliases'>[];
}

const DEFAULT_PRICE_ROWS: SweepPriceRows = { artifactIds: () => artifactRowIds(), realRows: realRowIdentities };

/** What this sweep asks `admission.ts` for, or undefined when it lifts nothing (`--compare`).
 *
 *  ONE PASS AT A TIME: the passes of `--base` run in children one after the other (`collectInChild`)
 *  and `--repeat`'s run in this process one after the other, so the peak is one pass plus the
 *  records already held. Those records are what `--base` adds — the parent holds both sides' while
 *  a child lifts, which is the measured difference between `sweepBase` and `sweepPass` — and what
 *  `--repeat` adds: the first pass's records stay alive through every later pass, `sweepRepeat`.
 *
 *  A SCOPED pass (`--only`, or `--project`) is priced by what it lifts, in two parts, and never
 *  above the whole pass nor below the floor (`sweepScopedBasedPass` with a base, whose parent and
 *  child are alive at once): the synthetic rows it selects, as their share of the
 *  committed artifact's rows times the whole figure; and, for every real project it lifts a row of,
 *  that project's measured figure (`PEAK_BYTES.sweepRealProject`). A real row is not priced by its
 *  share: 68 pokeemerald rows (3% of the rows) peaked at 1.55–1.63 GB against a share of 0.07 GB,
 *  because a real row's cost is its project's context and symbol map. `--base` and
 *  `--repeat` scale the project part by their whole figure over one pass's. `--asm-dir` names no
 *  dataset row and is priced whole; so is a synthetic selection over an artifact that cannot be
 *  read. `--fan` adds one row's enumeration, budgeted as `bench fan` is. docs/bench-cost.md §5 has
 *  each figure against its price. */
export function sweepRequest(o: SweepOptions, rows: SweepPriceRows = DEFAULT_PRICE_ROWS): AdmissionRequest | undefined {
  if (o.compare !== undefined) {
    return undefined;
  }
  const gb = (b: number): string => `${(b / 1e9).toFixed(1)} GB`;
  const based = o.base !== undefined || o.baseDir !== undefined;
  const repeated = !based && o.repeat !== undefined;
  const whole: number = based ? PEAK_BYTES.sweepBase : repeated ? PEAK_BYTES.sweepRepeat : PEAK_BYTES.sweepPass;
  const passes = based
    ? "one lift pass at a time, both sides' records held,"
    : repeated
      ? "one lift pass at a time, the first pass's records held,"
      : 'one lift pass';
  let pass = whole;
  let what = `${passes} over the whole corpus (${gb(pass)})`;
  if ((o.only || o.project) && o.asmDir === undefined && o.dtk === undefined) {
    const parts: string[] = [];
    let synthetic = 0;
    // `--project` narrows the real tier only (`selectsRow`), so the synthetic tier is read in full
    // under it: whole, not a share — which is also what an unreadable artifact gives
    if (o.tiers.includes('synthetic')) {
      const ids = o.only ? rows.artifactIds() : undefined;
      if (ids === undefined || ids.length === 0) {
        synthetic = whole;
        parts.push('every synthetic row');
      } else {
        const n = ids.filter((id) => id.startsWith('synthetic:') && selectsRow(o, id)).length;
        synthetic = Math.ceil((whole * n) / ids.length);
        if (n > 0) {
          parts.push(`${n} synthetic of ${ids.length} rows (${gb(synthetic)})`);
        }
      }
    }
    let real = 0;
    if (o.tiers.includes('real')) {
      let projects: string[];
      try {
        projects = !o.only
          ? [o.project!]
          : [
              ...new Set(
                rows
                  .realRows()
                  .filter((r) => selectsRow(o, r.id, r.aliases))
                  .map((r) => r.project),
              ),
            ];
      } catch {
        // a dataset this cannot read prices every project: what `collect` would have met is unknown
        projects = Object.keys(PEAK_BYTES.sweepRealProject);
      }
      const scale = whole / PEAK_BYTES.sweepPass;
      for (const p of projects.sort()) {
        const fig = Math.ceil((PEAK_BYTES.sweepRealProject[p] ?? PEAK_BYTES.sweepRealProjectUnmeasured) * scale);
        real += fig;
        parts.push(`${p}'s real rows (${gb(fig)})`);
      }
    }
    const floor = based ? PEAK_BYTES.sweepScopedBasedPass : PEAK_BYTES.sweepScopedPass;
    pass = Math.min(whole, Math.max(floor, synthetic + real));
    what = `${passes} over ${parts.length > 0 ? parts.join(' + ') : 'no row'} (${gb(pass)})`;
  }
  const fan = o.fan === true ? PEAK_BYTES.fan : 0;
  return {
    command: 'bench sweep',
    needBytes: pass + fan,
    need: fan > 0 ? `${what} + one row's enumeration (${gb(fan)})` : what,
    instead: sweepIsWholeCorpus(o)
      ? 'scope it with `--only`, or `--project` with `--tier real`'
      : 'narrow the selection',
  };
}

/** The row ids of this worktree's committed artifact, for `sweepRequest`'s synthetic share;
 *  undefined when it cannot be read, which prices the synthetic tier whole. READ, NOT PARSED: the
 *  artifact is ~100 MB, and `JSON.parse` of it in a sweep's parent made a one-row sweep peak at
 *  0.41–0.45 GB against 0.21–0.29 GB without it. Decoding it to text in chunks cost as much, in
 *  garbage the heap had not yet collected (0.38–0.43 GB). So this parses only the small index
 *  (bench-schema ./artifact: `meta` and the project list), then searches each listed project
 *  file's BYTES (`idsIn`) for the row ids, and answers only when it found as many as
 *  `meta.counts.total` says: a missing, truncated or reshaped file reads as unreadable. A
 *  directory still holding the single pre-split `results.json` is searched the same way. */
export function artifactRowIds(dir: string = RESULTS_DIR): string[] | undefined {
  const files = artifactFilesIn(dir);
  const layout = artifactLayout(files);
  if (layout === 'none') {
    return undefined;
  }
  let total: number | undefined;
  let paths: string[];
  if (layout === 'legacy') {
    paths = [join(dir, LEGACY_ARTIFACT)];
  } else {
    let index: ArtifactIndex;
    try {
      index = JSON.parse(readFileSync(join(dir, ARTIFACT_INDEX), 'utf8')) as ArtifactIndex;
    } catch {
      return undefined;
    }
    // the same refusals bench-schema `readArtifact` makes, as "unreadable": a listed project with
    // no file, a project file the index does not list, and a stale single file beside the index
    const listed = Array.isArray(index.projects) ? index.projects.map(projectFile) : undefined;
    const onDisk = files.filter((f) => f !== ARTIFACT_INDEX && f !== LEGACY_ARTIFACT);
    if (
      listed === undefined ||
      files.includes(LEGACY_ARTIFACT) ||
      listed.some((f) => !files.includes(f)) ||
      onDisk.some((f) => !listed.includes(f))
    ) {
      return undefined;
    }
    total = index.meta?.counts?.total;
    paths = index.projects.map((p) => join(dir, projectFile(p)));
  }
  const ids: string[] = [];
  for (const path of paths) {
    const found = idsIn(path);
    if (found === undefined) {
      return undefined;
    }
    total ??= found.total;
    ids.push(...found.ids);
  }
  return total !== undefined && ids.length === total ? ids : undefined;
}

/** Every row id in one artifact file, by searching its bytes 1 MiB at a time for each `"id": "`
 *  key as `JSON.stringify(…, null, 2)` writes it, decoding only the id and keeping those shaped
 *  like a row id; plus the `meta.counts.total` the file's head carries, when it is a pre-split
 *  `results.json` that has one. Undefined when the file cannot be opened or read. */
function idsIn(path: string): { ids: string[]; total?: number } | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return undefined;
  }
  try {
    const KEY = Buffer.from('"id": "');
    const QUOTE = 0x22;
    const CHUNK = 1 << 20;
    const KEEP = 4096;
    const buf = Buffer.alloc(CHUNK + KEEP);
    const ids: string[] = [];
    let total: number | undefined;
    let kept = 0;
    let first = true;
    for (;;) {
      const n = readSync(fd, buf, kept, CHUNK, null);
      const view = buf.subarray(0, kept + n);
      if (first) {
        const t = /"counts":\s*\{[^}]*?"total":\s*(\d+)/.exec(view.toString('utf8', 0, Math.min(view.length, KEEP)));
        total = t ? Number(t[1]) : undefined;
        first = false;
      }
      let done = 0;
      for (let at = view.indexOf(KEY); at >= 0; at = view.indexOf(KEY, done)) {
        const end = view.indexOf(QUOTE, at + KEY.length);
        if (end < 0) {
          break;
        }
        const id = view.toString('utf8', at + KEY.length, end);
        // a row id has at least three `:`-separated segments (a REL row's has four)
        if (/^[^:]+:.+:[^:]+$/.test(id)) {
          ids.push(id);
        }
        done = end + 1;
      }
      if (n === 0) {
        break;
      }
      // a key cut by the chunk edge is read whole next time; one already read is not read again
      const from = Math.max(done, view.length - KEEP);
      buf.copy(buf, 0, from, view.length);
      kept = view.length - from;
    }
    return { ids, total };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Every way this command refuses to run, in one place and before anything is paid for. */
export function sweepRefusal(o: SweepOptions): string | undefined {
  if (o.compare !== undefined && (o.base !== undefined || o.baseDir !== undefined)) {
    return '--compare reads two files that already exist; --base/--base-dir produce them. Pick one.';
  }
  if (o.compare !== undefined && o.json !== undefined) {
    return '--compare reads two record files and runs nothing, so there is nothing for --json to write. Drop one.';
  }
  if (o.compare !== undefined && o.compare.length !== 2) {
    // `--compare a.json b.json` reads as one flag and one POSITIONAL, so `cli.ts` pairs
    // `--compare` with `positionals[1]` and hands both here. The count can still be wrong — a
    // missing second file — and then it has to be refused rather than compared against
    // `undefined`, which is how a rig reports "0 moved" over an empty side.
    return `--compare needs two record files: \`bench sweep --compare <base.json> <head.json>\` — got ${o.compare.length}`;
  }
  if (o.base !== undefined && o.baseDir !== undefined) {
    return '--base names a git ref to provision, --base-dir a tree that already exists. Pick one.';
  }
  if (o.repeat !== undefined && (!Number.isInteger(o.repeat) || o.repeat < 2)) {
    return `--repeat runs the selection N times and compares them, so N must be an integer ≥ 2 — got ${o.repeat}`;
  }
  if (o.repeat !== undefined && (o.base !== undefined || o.baseDir !== undefined)) {
    return '--repeat asks whether THIS tree agrees with itself; --base asks whether it agrees with another. Run them separately, so a disagreement has one cause.';
  }
  if (o.dtk !== undefined) {
    // THE POPULATION NAMES ITS OWN TARGETS: each unit says which compiler and flags build it, and
    // every flag below that would pick one for it is accepted-then-ignored, refused as such.
    const clash = [
      o.asmDir !== undefined && '--asm-dir',
      o.toolchain !== undefined && '--toolchain',
      o.asmProject !== undefined && '--asm-project',
      o.only && '--only',
      o.project && '--project',
      // the dtk population is neither tier, so a --tier that narrows to one is ignored here too
      o.tiers.length !== 2 && `--tier ${o.tiers.join(',')}`,
    ].filter((x): x is string => typeof x === 'string');
    if (clash.length > 0) {
      return `--dtk sweeps every function of the project's unit objects, each at its unit's own compiler and flags from objdiff.json, so it takes no ${clash.join(', ')}.`;
    }
    const project = dtkProjectRefusal(o.dtk);
    if (project !== undefined) {
      return project;
    }
    if (o.fan === true && o.force !== true) {
      return '--fan over --dtk has no size guard: the limit is read off the committed artifact, which prices dataset rows only. Sweep without --fan, or pass --force.';
    }
  }
  if (o.asmDir !== undefined && o.toolchain === undefined) {
    return '--asm-dir needs --toolchain: a .s file does not say which target lifted it.';
  }
  if (o.toolchain !== undefined && o.asmDir === undefined) {
    return '--toolchain belongs to --asm-dir alone — a dataset row names its toolchain in its own id, and --only selects it.';
  }
  if (o.asmProject !== undefined && o.asmDir === undefined) {
    return '--asm-project belongs to --asm-dir alone (a dataset row carries its own symbol map).';
  }
  if (o.asmDir !== undefined && o.toolchain !== undefined && !(o.toolchain in TOOLCHAINS)) {
    // Refused HERE rather than left to throw from inside the driver, where an unknown toolchain
    // arrives as a raw node stack on exit 1 — this command's "rows moved" code.
    return `unknown --toolchain ${JSON.stringify(o.toolchain)} — have: ${Object.keys(TOOLCHAINS).join(', ')}`;
  }
  if (
    o.asmDir !== undefined &&
    o.toolchain !== undefined &&
    isToolchainId(o.toolchain) &&
    canonicalFlagsOf(o.toolchain) === undefined
  ) {
    // REFUSED BEFORE ANY LIFT. A `.s` file names no flags, so `--asm-dir` lifts every file at the
    // toolchain's canonical ones — and a real-tier-only build has none (core target.ts): lifting there
    // throws out of `parseFlags(undefined)` and lands on exit 1, this command's "rows moved" code. These builds compile dtk projects, whose units each name their own flags.
    return `--toolchain ${o.toolchain} has no canonical flags (it is a real-tier-only build), so a raw .s file gives nothing to lift it at. A dtk project is swept with --dtk <project root>, which reads each unit's own compiler and flags from objdiff.json.`;
  }
  if (o.asmDir !== undefined && !existsSync(o.asmDir)) {
    return `--asm-dir ${o.asmDir} does not exist`;
  }
  if (o.asmDir !== undefined && o.fan === true && o.force !== true) {
    // THE GUARD CANNOT REACH THIS POPULATION. `SWEEP_FAN_LIMIT` is read off the committed
    // artifact's `fanSize`, which exists for dataset rows only, so `--asm-dir --fan`
    // enumerates every file unbounded — and the tree this flag exists to sweep,
    // `checkouts/<project>/asm/nonmatchings`, is where the five-hour functions live. Measured on
    // this branch: one 1.6 KB klonoa `.s` in a directory of its own had not finished enumerating
    // at 120 s, while the only line printed named a dataset row the invocation never iterated.
    return '--fan over --asm-dir has no size guard: the limit is read off the committed artifact, which prices dataset rows only, and this population includes functions priced at over five hours. Sweep a directory you have measured and pass --force.';
  }
  const bad = o.mapModes.filter((a) => !(MAP_MODES as readonly string[]).includes(a));
  if (bad.length > 0) {
    return `unknown --map-modes ${bad.join(', ')} — the map modes are 'harness' (the row's own configuration) and 'nomap' (that, minus the symbol map)`;
  }
  if (o.mapModes.length === 0) {
    return '--map-modes selected nothing';
  }
  if (new Set(o.mapModes).size !== o.mapModes.length) {
    // The duplicate collapses in `compareSweeps`' Map, so `--map-modes harness,harness` lifts twice and
    // reports one record — accepted-then-ignored, the class every other pair here is refused for.
    return `--map-modes names ${o.mapModes.join(',')} — each map mode at most once`;
  }
  return undefined;
}

/** Is this parsed file a side of a comparison — and if not, which part of it is not?
 *
 *  EXIT 1 IS THIS COMMAND'S "ROWS MOVED" CODE, so a crash landing there is a wrong ANSWER and not
 *  merely an ugly one: `bench sweep --compare a b; [ $? -eq 1 ] && report` reads it as a finding.
 *  The `try/catch` above wraps `JSON.parse` alone, so a file that PARSES and is not an array of
 *  records reached `compareSweeps` and died on `base.map is not a function` as a raw node stack —
 *  and the realistic input is a reader pointing `--compare` at a file of `apps/benchmark/results/`
 *  (the artifact), which is a JSON OBJECT and belongs to `bench diff`.
 *
 *  An EMPTY side is refused for the reason an empty selection is (`head.length === 0` below): it
 *  compares clean against anything, and `bench sweep --compare … && echo clean` is the gate this
 *  command is for. Reproduced: two `[]` files printed `0 record(s) moved … 0 identical` at exit 0. */
export function recordFileRefusal(file: string, parsed: unknown): string | undefined {
  if (!Array.isArray(parsed)) {
    return `${file} is not a sweep record file: it parses to ${parsed === null ? 'null' : typeof parsed}, and \`--json\` writes a JSON ARRAY of records. (\`apps/benchmark/results/\` holds \`bench run\`'s artifact — \`bench diff\` reads that one.)`;
  }
  if (parsed.length === 0) {
    return `${file} holds no records, so it compares clean against anything — the run that wrote it swept nothing, or was interrupted mid-write`;
  }
  const bad = (parsed as unknown[]).findIndex(
    (r) =>
      r === null ||
      typeof r !== 'object' ||
      typeof (r as SweepRecord).id !== 'string' ||
      typeof (r as SweepRecord).mapMode !== 'string',
  );
  if (bad >= 0) {
    return `${file} is not a sweep record file: entry ${bad} has no \`id\`/\`mapMode\` pair, which is what a comparison keys on`;
  }
  return undefined;
}

const selectionOf = (o: SweepOptions): SweepSelection => ({
  tiers: o.tiers,
  ...(o.only !== undefined ? { only: o.only } : {}),
  ...(o.project !== undefined ? { project: o.project } : {}),
  mapModes: o.mapModes,
  ...(o.fan !== undefined ? { fan: o.fan } : {}),
  ...(o.force !== undefined ? { force: o.force } : {}),
  ...(o.overLimit !== undefined ? { overLimit: o.overLimit } : {}),
  ...(o.asmDir !== undefined ? { asmDir: o.asmDir } : {}),
  // absolute: the base side's driver runs in a child, and its census line names the root it read
  ...(o.dtk !== undefined ? { dtk: resolve(o.dtk) } : {}),
  ...(o.toolchain !== undefined ? { toolchain: o.toolchain } : {}),
  ...(o.asmProject !== undefined ? { asmProject: o.asmProject } : {}),
});

/** The rows `--fan` will skip, and why the caller has to compute them: the limit is read off THIS
 *  tree's committed artifact and handed to BOTH sides, so a base whose artifact prices a row
 *  differently still skips the same rows — otherwise the giant appears as a `head-only` record and
 *  the comparison has silently paid five hours to produce one. */
function overLimitRows(o: SweepOptions): { over: Record<string, number>; unreadable?: string } {
  // `--asm-dir` is excluded rather than merely empty: the guard keys on a DATASET row id, a raw
  // `.s` has no recorded count, and printing "`--fan` skips kleod:ProcessInputAndUpdateEntities"
  // over a selection that never iterates a dataset row told a reader a guard had fired when none
  // could. `sweepRefusal` refuses that combination; this keeps the note off the other paths too.
  if (o.fan !== true || o.force === true || o.asmDir !== undefined || o.dtk !== undefined) {
    return { over: {} };
  }
  return fanGuard(o, recordedFans());
}

/** The guard itself, over an artifact that has ALREADY been read — the pure half, because the CI
 *  mirror runs where the committed artifact is the repo's own and a test cannot perturb it. */
export function fanGuard(
  o: Pick<SweepOptions, 'tiers' | 'only' | 'project'>,
  artifact: ReturnType<typeof recordedFans>,
): { over: Record<string, number>; unreadable?: string } {
  const { fans, unreadable, path, rows, current } = artifact;
  if (unreadable !== undefined) {
    return { over: {}, unreadable };
  }
  const aliasesOf = new Map((current ?? []).map((r) => [r.id, r.aliases]));
  const over: Record<string, number> = {};
  let priced = 0;
  const pricedProjects = new Set<string>();
  for (const [id, n] of fans) {
    if (!selectsRow(o, id, aliasesOf.get(id))) {
      continue;
    }
    priced++;
    pricedProjects.add(id.slice(0, id.indexOf(':')));
    if (n > SWEEP_FAN_LIMIT) {
      over[id] = n;
    }
  }
  // AN ARTIFACT THAT PRICES NONE OF THE SELECTION IS UNREADABLE, not "no giants here" — the case
  // that fails OPEN and SILENTLY one level below the JSON error above. With `results: []` — a shard
  // that wrote no rows, or a checkout mid-`bench merge` — the loop adds nothing and nothing is over
  // the limit: measured that way, `--fan --only ProcessInputAndUpdateEntities` printed NOTHING and
  // was still enumerating 77,760 spellings when it was killed at 25 s, against 0.9 s to refuse with
  // the artifact intact. Renaming the `asmlift` key on all 1,062 results — the schema move this
  // guard's own comment names as its trigger — did the same at 30 s. The count is SELECTION-SCOPED
  // and not corpus-wide, because a whole-corpus artifact that prices no `kleod` row bounds a
  // `--project kleod --fan` run exactly as little as an empty one does.
  //
  // THE PRICE, said out loud: a selection of rows the artifact does not carry — a dataset row this
  // branch ADDS — is refused rather than enumerated. That is the right default for a flag whose
  // population contains five-hour functions, and `--force` is one word.
  if (path !== undefined && priced === 0) {
    return {
      over: {},
      unreadable:
        fans.size === 0
          ? `${path} prices no row at all — 0 of its ${rows ?? 0} result(s) carry an \`asmlift.fanSize\`, which is what a schema move under that key, or an artifact from a shard that wrote no rows, looks like`
          : `${path} prices ${fans.size} row(s) and not one of the rows this selection names, so it bounds nothing here`,
    };
  }
  // AND PER PROJECT, because the count above is selection-wide: five priced projects masked one
  // unpriced one. Measured on the kleod source swap with the pre-swap artifact: `--project kleod
  // --fan` refused (0 priced), while `--tier real --fan` found 114 priced rows in the other five
  // projects (af 10, marioparty3 24, pokeemerald 35, sa3 35, snowboardkids2 10) and 0 in kleod, so
  // `over` came back empty and PauseMenuScreenHandler — 27,360 spellings in the artifact of that
  // day, 30,240 in the artifact of 2026-09-19 — would have enumerated unguarded. Every re-pin of a
  // project's source reopens exactly this until the artifact is regenerated. Only the real tier
  // can be checked this way — `current` is the dataset's REAL
  // rows — so a synthetic-only hole is still covered by the selection-wide count alone.
  if (path !== undefined && current !== undefined) {
    const unpriced = [...new Set(current.filter((r) => selectsRow(o, r.id, r.aliases)).map((r) => r.project))].filter(
      (p) => !pricedProjects.has(p),
    );
    if (unpriced.length > 0) {
      return {
        over: {},
        unreadable: `${path} prices no row of ${unpriced.join(', ')} that this selection names, so it bounds nothing there — regenerate the artifact, narrow the selection, or pass --force`,
      };
    }
  }
  return { over };
}

export async function sweep(o: SweepOptions): Promise<number> {
  const refusal = sweepRefusal(o);
  if (refusal !== undefined) {
    note(`asmlift: [sweep] ${refusal}`);
    return 2;
  }

  if (o.compare !== undefined) {
    const sides: SweepRecord[][] = [];
    for (const f of o.compare) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(f, 'utf8'));
      } catch (e) {
        note(`asmlift: [sweep] cannot read ${f}: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
        return 2;
      }
      const bad = recordFileRefusal(f, parsed);
      if (bad !== undefined) {
        note(`asmlift: [sweep] ${bad}`);
        return 2;
      }
      sides.push(parsed as SweepRecord[]);
    }
    // NEITHER SIDE'S RECORDS ARE THIS PROCESS'S. `--json`/`--compare` exist to split a comparison
    // across two machines, so both files were written by a run this one did not watch. A pair with
    // no key in common was not swept over the same selection — a truncated write, two different
    // `--only`s, one side's `--map-modes` — and comparing them reports every record as base-only or
    // head-only, which is arithmetic, not an answer.
    const shared = new Set(sides[0].map((r) => `${r.id} ${r.mapMode}`));
    const overlap = sides[1].filter((r) => shared.has(`${r.id} ${r.mapMode}`)).length;
    if (overlap === 0) {
      note(
        `asmlift: [sweep] ${o.compare[0]} and ${o.compare[1]} share no record: ${sides[0].length} and ${sides[1].length} record(s) and not one id+map mode in common, so nothing was compared. Sweep both sides over the same --tier/--only/--project/--map-modes.`,
      );
      return 2;
    }
    return reportDiff(compareSweeps(sides[0], sides[1]), `${o.compare[0]} -> ${o.compare[1]}`, o, sides[0], sides[1]);
  }

  const { over, unreadable } = overLimitRows(o);
  if (unreadable !== undefined) {
    note(
      `asmlift: [sweep] --fan needs the committed artifact to size what it is about to enumerate, and it does not: ${unreadable}`,
    );
    note(
      `asmlift: [sweep] --force enumerates every row anyway, including any over SWEEP_FAN_LIMIT ${SWEEP_FAN_LIMIT}.`,
    );
    return 2;
  }
  const sel = selectionOf({ ...o, overLimit: over });
  if (o.asmDir !== undefined && o.asmProject === undefined && o.mapModes.includes('harness')) {
    // ACCEPTED, and said out loud: with no project there is no symbol map, so the `harness` map mode is
    // the `nomap` map mode under another name. The record is still emitted under both (a rectangular
    // record set is what makes the row-set arithmetic readable), but a reader must not read two
    // identical map modes as evidence that the map changed nothing.
    note(
      `asmlift: [sweep] --asm-dir without --asm-project: there is no symbol map, so the 'harness' map mode IS the 'nomap' map mode here.`,
    );
  }
  if (o.dtk !== undefined && o.mapModes.includes('harness')) {
    // the same disclosure: a unit object carries no project symbol map here, and no context
    note(`asmlift: [sweep] --dtk: there is no symbol map, so the 'harness' map mode IS the 'nomap' map mode here.`);
  }
  for (const [id, n] of Object.entries(over)) {
    note(
      `asmlift: [sweep] --fan skips ${id}: its recorded fan of ${n} candidates is over SWEEP_FAN_LIMIT ${SWEEP_FAN_LIMIT} (--force to enumerate it anyway)`,
    );
  }

  // THE BASE TREE IS RESOLVED BEFORE THE HEAD SWEEP IS PAID FOR, and not where it reads naturally
  // — after the head side, just before it is needed. Measured there, `bench sweep --base
  // no/such/ref` printed `1062 row(s) ... 59.6 s` and THEN "git cannot resolve that ref". A refusal
  // a minute after the mistake is a refusal the reader has already stopped watching for, and
  // `run/fan.ts` states the same rule about its own `optionRefusal`: take the refusal before
  // anything is paid for.
  let baseTree: string | undefined;
  if (o.baseDir !== undefined) {
    // RESOLVED, because the driver is loaded as `import(`${root}/apps/...`)` and a bare relative
    // root is not a module specifier: `--base-dir .local/sweep-base/<sha>` passed `existsSync`,
    // reached the base subprocess and died there on `ERR_INVALID_MODULE_SPECIFIER`. Relative is
    // what a reader types.
    const dir = resolve(o.baseDir);
    if (!existsSync(dir)) {
      note(`asmlift: [sweep] --base-dir ${o.baseDir} does not exist`);
      return 2;
    }
    baseTree = dir;
  } else if (o.base !== undefined) {
    const p = provisionBase(o.base);
    if ('error' in p) {
      note(`asmlift: [sweep] ${p.error}`);
      return 2;
    }
    baseTree = p.dir;
  }
  if (baseTree !== undefined) {
    const bad = baseTreeRefusal(baseTree);
    if (bad !== undefined) {
      note(`asmlift: [sweep] ${bad}`);
      return 2;
    }
  }

  const { collect } = await import('./sweep-driver');
  const t0 = Date.now();
  // A `--base` comparison lifts this tree in a child too, so this process holds records, never a
  // pass's heap, while the base pass runs (`collectInChild`). `--repeat` stays in-process: its
  // passes run one after the other here, and it is the in-process state it exists to test.
  let head: SweepRecord[];
  if (baseTree !== undefined && o.repeat === undefined) {
    const mine = collectInChild(REPO_ROOT, sel, 'this tree');
    if ('error' in mine) {
      note(`asmlift: [sweep] ${mine.error}`);
      return 2;
    }
    head = mine.records;
  } else {
    head = await collect(REPO_ROOT, sel);
  }
  const secs = (t: number): string => ((Date.now() - t) / 1000).toFixed(1);
  const un = unmeasuredCounts(head);
  note(
    `asmlift: [sweep] this tree: ${head.length} record(s) over ${new Set(head.map((r) => r.id)).size} row(s), ${o.mapModes.join('+')}${o.fan ? ', +fan' : ''} — ${secs(t0)} s${
      un.total > 0 ? `; ${un.total} NOT MEASURED (toolchain ${un.toolchain}, build ${un.build})` : ''
    }`,
  );
  // AN EMPTY SELECTION IS NOT A CLEAN BILL OF HEALTH. `bench sweep --base main && echo clean` is
  // the gate this command is for, and a typo'd `--only`/`--project`/`--asm-dir` passed it: 0
  // record(s), 0 moved, exit 0. `run/gate-census.ts` refuses the same condition at exit 2.
  if (head.length === 0) {
    note(`asmlift: [sweep] no rows selected — nothing was swept, so nothing was compared`);
    return 2;
  }
  if (o.json !== undefined) {
    writeFileSync(o.json, JSON.stringify(head));
    note(`asmlift: [sweep] wrote ${o.json}`);
  }

  if (o.repeat !== undefined) {
    // DETERMINISM, which every hand rig that asked this question answered with 0 disagreements —
    // the result worth having cheaply rather than the result worth skipping. Alternating direction
    // is the point: a pass that carries state between rows (a module-level cache, a counter)
    // disagrees under REORDERING and not under repetition, and a repeat-only check is blind to
    // exactly that.
    let disagreed = 0;
    for (let i = 1; i < o.repeat; i++) {
      const again = await collect(REPO_ROOT, { ...sel, reverse: i % 2 === 1 } as SweepSelection);
      const d = compareSweeps(head, again);
      for (const m of d.moved) {
        disagreed++;
        note(`asmlift: [nondet] run ${i + 1} ${m.id} ${m.mapMode} — ${m.fields.map((f) => f.field).join(', ')}`);
      }
      for (const k of [...d.baseOnly, ...d.headOnly]) {
        disagreed++;
        note(`asmlift: [nondet] run ${i + 1} ${k} — present in one run and not the other`);
      }
    }
    console.log(
      `asmlift: [sweep] determinism: ${head.length} record(s) × ${o.repeat} run(s) (alternating direction), ${disagreed} disagreement(s)`,
    );
    const mode = head[0].mapMode;
    for (const line of setCountLines(head, undefined, mode)) {
      console.log(line);
    }
    return (
      unmeasuredRefusal(un.total, o) ??
      vacuityRefusal([{ name: 'this tree', records: head }], mode) ??
      (disagreed === 0 ? 0 : 1)
    );
  }

  if (baseTree === undefined) {
    const mode = head[0].mapMode;
    for (const line of setCountLines(head, undefined, mode)) {
      console.log(line);
    }
    console.log(`asmlift: [sweep] ${head.length} record(s); no base given, so nothing was compared`);
    return unmeasuredRefusal(un.total, o) ?? vacuityRefusal([{ name: 'this tree', records: head }], mode) ?? 0;
  }

  const dir = baseTree;
  const t1 = Date.now();
  const base = collectInChild(dir, sel, 'base');
  if ('error' in base) {
    note(`asmlift: [sweep] ${base.error}`);
    return 2;
  }
  note(`asmlift: [sweep] base tree: ${base.records.length} record(s) — ${secs(t1)} s`);
  return reportDiff(compareSweeps(base.records, head), `${dir} -> this tree`, o, base.records, head);
}

/** A sweep that could not lift part of its own selection did not answer the question, and exits 2
 *  saying which part — the code `bench gates` uses for the same condition.
 *
 *  WHY IT IS A REFUSAL AND NOT A WARNING. The gate a round writes is `bench sweep --base main &&
 *  echo clean`, and the environment this project loses most often is a toolchain: trap #6 of the
 *  round protocol is a LOGIN shell shadowing the `cpp` shim, which turned 44 matches into
 *  `noncompile` while the run reported ✓. With `ASMLIFT_AGBCC` unset, this command reported 618 of
 *  1,620 synthetic records as "identical" and exited 0. Measured on a correctly wired machine, the
 *  whole corpus sweeps with 0 of 2,124 records unmeasured, so this refusal costs a correct setup
 *  nothing; `--allow-unmeasured` is for the setup that genuinely lacks a toolchain (mwcc needs
 *  Docker) and wants the rest of the answer. */
function unmeasuredRefusal(total: number, o: SweepOptions, moved = 0): number | undefined {
  if (total === 0 || o.allowUnmeasured === true) {
    return undefined;
  }
  // THE ENVIRONMENT CODE MASKS THE ANSWER CODE, and only one number fits in an exit status. 2 wins
  // because a sweep that could not lift part of its selection did not answer the question — but a
  // sweep with REAL moves must not read as "environment broken" and nothing else, so the count is
  // in the line. The `[moved]` lines are printed above this one either way.
  note(
    `asmlift: [sweep] ${total} record(s) were NOT MEASURED — their toolchain is unavailable here or their target would not build, so this sweep did not answer the question for them${
      moved > 0
        ? ` (and ${moved} record(s) DID move — those lines are above, and --allow-unmeasured exits 1 on them)`
        : ''
    }. Check \`which cpp\` and the ASMLIFT_* env (round protocol trap #6), or pass --allow-unmeasured.`,
  );
  return 2;
}

/** Print the comparison. Exit 1 when anything moved, matching `bench diff`'s contract: a
 *  comparison gate that exits 0 whatever it found is a gate nobody can put in a script. */
function reportDiff(
  d: SweepDiff,
  what: string,
  o: SweepOptions,
  base: readonly SweepRecord[],
  head: readonly SweepRecord[],
): number {
  for (const line of renderDiff(d)) {
    console.log(line);
  }
  // every comparison: `--compare` reads two record files whatever flag wrote them, and a sweep
  // without fans moves no `fan` field, so this prints nothing there
  const { rates, unreadable } = recordedRankRates();
  for (const line of newlyRankedLines(newlyRanked(d, rates), unreadable)) {
    console.log(line);
  }
  const moved = d.moved.length + d.baseOnly.length + d.headOnly.length;
  console.log(
    `asmlift: [sweep] ${what}: ${d.moved.length} record(s) moved, ${d.baseOnly.length} base-only, ${d.headOnly.length} head-only, ${d.same} identical${
      d.notMeasured > 0 ? `, ${d.notMeasured} NOT MEASURED on either side` : ''
    }`,
  );
  const mode = head[0]?.mapMode ?? base[0]?.mapMode ?? '';
  for (const line of setCountLines(head, base, mode)) {
    console.log(line);
  }
  const trees = [
    { name: 'the base tree', records: base },
    { name: 'this tree', records: head },
  ];
  // A SIDE WHOSE RECORDS CARRY NO `cls` (an older tree's `--json`) cannot say whether it was vacuous.
  // Where nothing moved its records equal the other side's, so the other side answers for both;
  // where something moved, the moves are the answer.
  const unclassed = trees.filter((t) => !classified(t.records));
  if (unclassed.length > 0) {
    note(
      `asmlift: [sweep] ${unclassed.map((t) => t.name).join(' and ')}'s records carry no cls (written before sweeps classified their records), so cls and reason were not compared and ${unclassed.length > 1 ? 'their' : 'its'} lifted count is unknown — re-sweep that side for the per-set denominator.`,
    );
  }
  const judged = trees.filter((t) => classified(t.records));
  return (
    unmeasuredRefusal(d.notMeasured, o, moved) ??
    (judged.length > 0 && (unclassed.length === 0 || moved === 0) ? vacuityRefusal(judged, mode) : undefined) ??
    (moved === 0 ? 0 : 1)
  );
}
