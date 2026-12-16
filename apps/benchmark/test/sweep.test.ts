// `pnpm bench sweep` (src/run/sweep.ts) — the corpus-wide compile-free differential re-lift.
//
// WHAT IS WORTH PINNING HERE. Not the lifting: the driver hands `decompile` the row's own
// `rankOptionsFor` options and hashes what comes back, and core's own suites own whether that text
// is right. What can go wrong is everything AROUND it, and each of these was a defect in one of
// the twenty hand-built rigs this command replaces:
//
//   - a comparison that reports "nothing moved" because the two sides were keyed differently, or
//     because one side is a PREFIX of the other and the extra rows were silently dropped;
//   - a flag pair that is accepted and then ignored, so the run measures a configuration nobody
//     asked for (`--toolchain` without `--asm-dir` was exactly this defect in `bench fan`, fixed
//     in #194 by `optionRefusal`);
//   - a `--fan` guard that lets the corpus's one 77,760-spelling row through and turns a 437 s
//     diagnostic into an overnight job;
//   - a census that counts a row NOBODY LIFTED — its toolchain missing from this shell — in the
//     same word as a row both trees spelled identically.
//
// The CI mirror gate (`vitest run apps/benchmark/test`) runs where no compiler is available, so
// nothing here builds a target. That is why the PRODUCER is pinned through the pure functions
// `collect` is assembled from (`mapModesFor`, `optsDigest`) rather than by calling `collect`: every
// assertion on a hand-built record is blind to what the producer actually emits, so a sweep that
// collapsed its two map modes onto one key would pass a suite made only of those.
import type { BenchOutput } from '@asmlift/bench-schema';
import { writeArtifactDir } from '@asmlift/bench-schema/artifact-fs';
import { processScratchDir } from '@asmlift/cli/scratch';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { rankOptionsFor } from '../src/eval/asmlift';
import { PEAK_BYTES } from '../src/run/admission';
import {
  FIELDS,
  SWEEP_FAN_LIMIT,
  type SweepOptions,
  type SweepRecord,
  artifactRowIds,
  compareSweeps,
  fanGuard,
  newlyRanked,
  newlyRankedLines,
  recordFileRefusal,
  rekeyFans,
  renderDiff,
  selectsRow,
  sweepIsWholeCorpus,
  sweepRefusal,
  sweepRequest,
  unmeasuredCounts,
} from '../src/run/sweep';
import {
  LEGACY_RANK_OPTIONS_ARITY,
  PRE_ELF_BODIES_RANK_OPTIONS_ARITY,
  RANK_OPTIONS_ARITY,
  contextArgument,
  fanDigests,
  mapModesFor,
  optsDigest,
  stable,
} from '../src/run/sweep-driver';

const rec = (over: Partial<SweepRecord> & Pick<SweepRecord, 'id' | 'mapMode'>): SweepRecord => ({
  src: 'aaaaaaaaaaaa',
  len: 100,
  diag: 0,
  marks: 0,
  ...over,
});

const base = () => [
  rec({ id: 'synthetic:a:agbcc', mapMode: 'harness' }),
  rec({ id: 'synthetic:a:agbcc', mapMode: 'nomap' }),
  rec({ id: 'kleod:B:agbcc', mapMode: 'harness' }),
];

describe('the sweep comparison', () => {
  it('reports a row identical in both trees as identical, and names nothing', () => {
    const d = compareSweeps(base(), base());
    expect(d.same).toBe(3);
    expect(d.moved).toEqual([]);
    expect(renderDiff(d)).toEqual([]);
  });

  it('keys on the ROW AND THE MAP MODE, so a change in one map mode is not attributed to the other', () => {
    // The defect this pins: a rig keyed by row id alone reports the map-ful and map-less records
    // of one row as a single moved row, and a change that moves ONLY the map-less map mode — which is
    // most naming and global-recovery work — then reads as "the benchmark configuration moved".
    const head = base().map((r) => (r.mapMode === 'nomap' ? { ...r, src: 'bbbbbbbbbbbb' } : r));
    const d = compareSweeps(base(), head);
    expect(d.moved).toHaveLength(1);
    expect(d.moved[0]).toMatchObject({ id: 'synthetic:a:agbcc', mapMode: 'nomap' });
    expect(d.same).toBe(2);
  });

  it('names every field that moved, not just the source hash', () => {
    const head = base().map((r) =>
      r.id === 'kleod:B:agbcc' ? { ...r, src: 'cccccccccccc', len: 140, diag: 1, marks: 2 } : r,
    );
    const d = compareSweeps(base(), head);
    const line = renderDiff(d)[0];
    expect(line).toContain('kleod:B:agbcc harness');
    expect(line).toContain('src aaaaaaaaaaaa -> cccccccccccc');
    expect(line).toContain('len 100 -> 140');
    expect(line).toContain('diag 0 -> 1');
    expect(line).toContain('marks 0 -> 2');
  });

  it('reports a record only one side produced instead of dropping it', () => {
    // A sweep whose two sides have different ROW SETS is the normal case after a dataset commit,
    // and it is the case a `for (const h of head) { const b = byId[h.id]; if (!b) continue; }` rig
    // reports as "0 moved" — the most convincing wrong answer this command can give.
    const head = [
      ...base().filter((r) => r.id !== 'kleod:B:agbcc'),
      rec({ id: 'synthetic:new:agbcc', mapMode: 'harness' }),
    ];
    const d = compareSweeps(base(), head);
    expect(d.baseOnly).toEqual(['kleod:B:agbcc harness']);
    expect(d.headOnly).toEqual(['synthetic:new:agbcc harness']);
    expect(renderDiff(d).join('\n')).toContain('[base-only] kleod:B:agbcc harness');
    expect(renderDiff(d).join('\n')).toContain('[head-only] synthetic:new:agbcc harness');
  });

  it('treats a throw and a lift as different, both ways', () => {
    const head = base().map((r) =>
      r.id === 'kleod:B:agbcc' ? { id: r.id, mapMode: r.mapMode, threw: 'no frontend for this target' } : r,
    );
    const d = compareSweeps(base(), head);
    expect(d.moved[0].fields.map((f) => f.field).sort()).toEqual(['diag', 'len', 'marks', 'src', 'threw']);
    // and the reverse direction is a move too — a row that STOPPED throwing is the whole point of
    // most of this project's rounds, and a diff that only notices new throws misses every fix.
    expect(compareSweeps(head, base()).moved).toHaveLength(1);
  });

  it('compares the fan fields when --fan recorded them', () => {
    const b = [rec({ id: 'r:s:agbcc', mapMode: 'harness', fan: 32, fanHash: '111111111111' })];
    const h = [rec({ id: 'r:s:agbcc', mapMode: 'harness', fan: 64, fanHash: '222222222222' })];
    const line = renderDiff(compareSweeps(b, h))[0];
    expect(line).toContain('fan 32 -> 64');
    expect(line).toContain('fanHash 111111111111 -> 222222222222');
  });

  it('reports a fan that is the same SIZE and a different SET', () => {
    // The move a count-only census cannot see, and the reason the record carries a hash of the
    // candidate SOURCES and not just `fanSize`: a variation that swaps one spelling for another
    // leaves the count identical and is exactly the kind of change a round ships.
    const b = [rec({ id: 'r:s:agbcc', mapMode: 'harness', fan: 32, fanHash: '111111111111' })];
    const h = [rec({ id: 'r:s:agbcc', mapMode: 'harness', fan: 32, fanHash: '222222222222' })];
    const d = compareSweeps(b, h);
    expect(d.moved[0].fields).toEqual([{ field: 'fanHash', from: '111111111111', to: '222222222222' }]);
  });
});

describe('a row that declined on the base and ranks here is priced', () => {
  const CARD = 'pikmin:getCardStatus__10MemoryCardFi:mwcc_233_163n';
  const rates = new Map([
    ['mwcc_233_163n real', 0.5],
    ['agbcc real', 0.012],
  ]);
  const rec = (id: string, mapMode: string, extra: Partial<SweepRecord>): SweepRecord => ({
    id,
    mapMode,
    src: 'x',
    ...extra,
  });

  it('prices the harness record of a row whose enumeration threw on the base, dearest first', () => {
    const baseSide = [
      rec(CARD, 'harness', { fanThrew: 'declined: X' }),
      rec(CARD, 'nomap', { fanThrew: 'declined: X' }),
      rec('kleod:small:agbcc', 'harness', { fanThrew: 'declined: Y' }),
      rec('kleod:grew:agbcc', 'harness', { fan: 4 }),
      rec('asm:foo.s', 'harness', { fanThrew: 'declined: Z' }),
    ];
    const headSide = [
      rec(CARD, 'harness', { fan: 1408 }),
      rec(CARD, 'nomap', { fan: 1408 }),
      rec('kleod:small:agbcc', 'harness', { fan: 50 }),
      rec('kleod:grew:agbcc', 'harness', { fan: 8 }),
      rec('asm:foo.s', 'harness', { fan: 3 }),
    ];
    const rows = newlyRanked(compareSweeps(baseSide, headSide), rates);
    expect(rows.map((r) => r.id)).toEqual(['asm:foo.s', CARD, 'kleod:small:agbcc']);
    expect(rows[1]!.seconds).toBeCloseTo(704);
    // agbcc's warm rate is under the cold floor, so the floor prices it
    expect(rows[2]!.seconds).toBeCloseTo(50 * 0.085);
    const lines = newlyRankedLines(rows, 'results.json: Unexpected end of JSON input');
    expect(lines[0]).toContain('unpriced (no toolchain)');
    expect(lines[1]).toContain('fan 1408 here, rank up to ~12 min');
    expect(lines.at(-1)).toMatch(/3 row\(s\) newly ranked: 1461 candidate\(s\), rank up to ~12 min .*cold floor alone/);
  });

  it('prints nothing when no row newly ranks', () => {
    expect(newlyRankedLines(newlyRanked(compareSweeps(base(), base()), rates))).toEqual([]);
  });

  it('prices nothing against a base swept without --fan, whose rows never threw', () => {
    const noFan = [rec(CARD, 'harness', {})];
    expect(newlyRanked(compareSweeps(noFan, [rec(CARD, 'harness', { fan: 1408 })]), rates)).toEqual([]);
  });
});

describe('the three fan hashes', () => {
  // A field outside `FIELDS` is written to `--json` and never compared, so a proof built on it passes
  // whatever the two trees did. Each fan hash must be able to move a record on its own.
  it.each(['fanHash', 'fanSourceHash', 'fanNamesHash'] as const)(
    'records differing only in %s yield exactly one move naming it',
    (field) => {
      expect(FIELDS).toContain(field);
      const b = [rec({ id: 'r:s:agbcc', mapMode: 'harness', [field]: '111111111111' })];
      const h = [rec({ id: 'r:s:agbcc', mapMode: 'harness', [field]: '222222222222' })];
      const d = compareSweeps(b, h);
      expect(d.moved).toHaveLength(1);
      expect(d.moved[0].fields).toEqual([{ field, from: '111111111111', to: '222222222222' }]);
    },
  );

  const fan = [
    { variations: ['unsigned'], source: 'a;' },
    { variations: ['unsigned', 'defsite'], source: 'b;' },
    { variations: ['signed'], source: 'c;' },
  ];
  const joined = (c: { variations: string[] }): string => c.variations.join('/');

  it('a renamed variation moves the name hash and the pair hash, never the source hash', () => {
    const renamed = fan.map((c) =>
      joined(c) === 'unsigned/defsite' ? { ...c, variations: ['unsigned', 'anchored'] } : c,
    );
    const [was, now] = [fanDigests(fan), fanDigests(renamed)];
    expect(now.fanSourceHash).toBe(was.fanSourceHash);
    expect(now.fanNamesHash).not.toBe(was.fanNamesHash);
    expect(now.fanHash).not.toBe(was.fanHash);
    expect(now.fan).toBe(was.fan);
  });

  it('a changed source moves the source hash and the pair hash, never the name hash', () => {
    const respelled = fan.map((c) => (joined(c) === 'signed' ? { ...c, source: 'd;' } : c));
    const [was, now] = [fanDigests(fan), fanDigests(respelled)];
    expect(now.fanSourceHash).not.toBe(was.fanSourceHash);
    expect(now.fanNamesHash).toBe(was.fanNamesHash);
    expect(now.fanHash).not.toBe(was.fanHash);
  });

  it('a reorder moves all three: score ties break by enumeration order', () => {
    const reordered = [fan[1], fan[0], fan[2]];
    const [was, now] = [fanDigests(fan), fanDigests(reordered)];
    expect(now.fanSourceHash).not.toBe(was.fanSourceHash);
    expect(now.fanNamesHash).not.toBe(was.fanNamesHash);
    expect(now.fanHash).not.toBe(was.fanHash);
  });

  it('the name is hashed as its `/` join, never as the serialized list', () => {
    const sha = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 12);
    expect(fanDigests(fan).fanNamesHash).toBe(sha(fan.map((c) => `${joined(c)}\0`).join('')));
    expect(fanDigests(fan).fanNamesHash).not.toBe(sha(fan.map((c) => `${JSON.stringify(c.variations)}\0`).join('')));
  });

  it('every fan record carries all three hashes, over an empty fan too', () => {
    for (const d of [fanDigests(fan), fanDigests([])]) {
      expect(Object.keys(d).sort()).toEqual(['fan', 'fanHash', 'fanNamesHash', 'fanSourceHash']);
      for (const h of [d.fanHash, d.fanSourceHash, d.fanNamesHash]) {
        expect(h).toMatch(/^[0-9a-f]{12}$/);
      }
    }
  });
});

describe('a record neither tree lifted is not "identical"', () => {
  const skipped = (id: string, why: string): SweepRecord => ({ id, mapMode: 'harness', skipped: why });

  it('counts a row whose toolchain is missing apart from a row both trees spelled the same way', () => {
    // MEASURED DEFECT. With `ASMLIFT_AGBCC` unset — one login shell away, trap #6 of the round
    // protocol — a whole synthetic-tier A/B against a real decompiler change reported
    // `1002 record(s) moved ... 618 identical`, and 618 of those 1,620 records had never been
    // lifted on either side. The two sides' records are field-for-field equal, so only the
    // `skipped` cause tells them apart.
    const side = [
      rec({ id: 'synthetic:a:agbcc', mapMode: 'harness' }),
      skipped('synthetic:b:mwcc_242_81', 'toolchain'),
    ];
    const d = compareSweeps(side, side);
    expect(d.same).toBe(1);
    expect(d.notMeasured).toBe(1);
  });

  it('counts a build failure as not measured, and the announced fan-limit skip as measured', () => {
    // `fan-limit` is the one `skipped` cause that is NOT a hole: the guard named the row and its
    // recorded spelling count before paying, and the row was still LIFTED — only its enumeration
    // is missing. Reading it as "not measured" would make `--fan` refuse on the corpus's one giant
    // every time.
    const side = [
      skipped('synthetic:c:agbcc', 'build'),
      rec({ id: 'kleod:ProcessInputAndUpdateEntities:agbcc', mapMode: 'harness', skipped: 'fan-limit' }),
    ];
    const d = compareSweeps(side, side);
    expect(d.notMeasured).toBe(1);
    expect(d.same).toBe(1);
    expect(unmeasuredCounts(side)).toEqual({ total: 1, toolchain: 0, build: 1 });
  });
});

describe('the record carries its INPUT, not only its output', () => {
  it('reads a changed dataset row as a changed input rather than a changed decompiler', async () => {
    // MEASURED DEFECT, and the reason `asm`/`opts` are fields at all: `collect` loads the tree
    // under test's OWN dataset and harness, so the base side lifts the BASE tree's rows. Changing
    // one string in `dataset/synthetic.ts` — and no line of `packages/` — moved 6 records, every
    // one of them reading as a decompiler change. `baseOnly`/`headOnly` catches a row that appears
    // or vanishes; a row whose INPUT moved under a stable id was invisible.
    const b = [rec({ id: 'synthetic:mini:agbcc', mapMode: 'harness', asm: 'aaaaaaaaaaaa', opts: 'oooooooooooo' })];
    const h = [
      rec({
        id: 'synthetic:mini:agbcc',
        mapMode: 'harness',
        asm: 'bbbbbbbbbbbb',
        opts: 'oooooooooooo',
        src: 'zzzzzzzzzzzz',
      }),
    ];
    const line = renderDiff(compareSweeps(b, h))[0];
    expect(line).toContain('asm aaaaaaaaaaaa -> bbbbbbbbbbbb');
    expect(line.indexOf('asm ')).toBeLessThan(line.indexOf('src '));
  });

  it('knows how many arguments the tree it drives takes, so a base on the other side is refused', () => {
    // The driver calls the tree under test's OWN `rankOptionsFor` positionally, and a base tree
    // declaring fewer parameters would read one of this call's arguments as a different option —
    // lifting the whole base side under a configuration nobody chose. `treeModules` refuses on
    // `Function.length`, so the constant it compares against must be THIS tree's own arity: add a
    // parameter without moving the constant and every base, an identical checkout included, is
    // refused.
    expect(rankOptionsFor.length).toBe(RANK_OPTIONS_ARITY);
  });

  it('hands each tree the eighth argument its own cases carry, so a base side keeps its context', () => {
    // The eighth position meant the bare set of context aggregates (`aggregateGlobals`, length 7)
    // before it meant `ContextGlobals` (`contextGlobals`, length 8). Handed this tree's field, a
    // base tree lifts every row without the aggregates it reads, and its moved `src` reads as a
    // decompiler change. An old driver handed this tree refuses on the count instead.
    const aggregates = new Set(['gInfo']);
    const contextGlobals = { aggregates, volatiles: new Set<string>(), pointeeVolatiles: new Set<string>() };
    expect(contextArgument(LEGACY_RANK_OPTIONS_ARITY, { aggregateGlobals: aggregates })).toBe(aggregates);
    expect(contextArgument(RANK_OPTIONS_ARITY, { contextGlobals, aggregateGlobals: aggregates })).toBe(contextGlobals);
    // the tree before the callee bodies' ninth parameter carries `contextGlobals` in the eighth too
    expect(contextArgument(PRE_ELF_BODIES_RANK_OPTIONS_ARITY, { contextGlobals, aggregateGlobals: aggregates })).toBe(
      contextGlobals,
    );
    expect(LEGACY_RANK_OPTIONS_ARITY).not.toBe(RANK_OPTIONS_ARITY);
    expect(PRE_ELF_BODIES_RANK_OPTIONS_ARITY).toBe(RANK_OPTIONS_ARITY - 1);
  });

  it('digests the option object without depending on key order, and ignores the compiler closure', () => {
    // `rankOptionsFor` builds its result by conditional spread, so the key ORDER is a property of
    // which options exist and not of their values; and `compile` is a closure that cannot be
    // compared across two processes at all.
    const a = optsDigest({ symbols: { a: 1, b: 2 }, compile: () => 'x' });
    const b = optsDigest({ compile: () => 'y', symbols: { b: 2, a: 1 } });
    expect(a).toBe(b);
    expect(optsDigest({ symbols: { a: 1 } })).not.toBe(a);
    // and an option that APPEARS is a move: a row that gains a symbol map lifts differently
    expect(optsDigest({})).not.toBe(optsDigest({ symbols: {} }));
  });

  it('digests a symbol MAP by its contents — the shape `rankOptionsFor` actually returns', () => {
    // THE DEFECT THIS PINS, and the reason the input is a `Map` and not the plain object a test
    // reaches for: `JSON.stringify(new Map(...))` is `{}`, so `opts.symbols` (`SymbolMap =
    // Map<number, SymbolInfo[]>`) and `AsmData`'s two maps — the real tier's whole vendored input —
    // digest identically no matter what is in them. Measured that way, renaming all 1,784 symbols
    // in `dataset/real/tu/kleod/symbols.json.gz` and no line of `packages/` moved 25 records
    // reading `src`/`len` ALONE, which is verbatim the sentence `asm`/`opts` exist to prevent.
    // A test whose input is not a shape the producer emits pins nothing.
    const mapA = new Map<number, unknown>([[0x1000, [{ name: 'gFoo' }]]]);
    const mapB = new Map<number, unknown>([[0x2000, [{ name: 'gCompletelyDifferent' }]]]);
    expect(optsDigest({ symbols: mapA })).not.toBe(optsDigest({ symbols: mapB }));
    expect(optsDigest({ symbols: mapA })).not.toBe(optsDigest({ symbols: new Map() }));
    // insertion order is the loader's, not the map's contents: two sides must agree
    expect(
      optsDigest({
        symbols: new Map([
          [1, 'a'],
          [2, 'b'],
        ]),
      }),
    ).toBe(
      optsDigest({
        symbols: new Map([
          [2, 'b'],
          [1, 'a'],
        ]),
      }),
    );
  });

  it('digests a Set and a typed array by contents too — `asmData.sections` is bytes', () => {
    expect(optsDigest({ s: new Set(['a']) })).not.toBe(optsDigest({ s: new Set(['b']) }));
    // nested one level down, which is where `AsmData` keeps them
    const asm = (b: number[], addr: number) => ({
      sections: new Map([['.rodata', new Uint8Array(b)]]),
      symbols: new Map([['jt', { addr }]]),
    });
    expect(optsDigest({ asmData: asm([0, 0, 0, 0x34], 0) })).not.toBe(
      optsDigest({ asmData: asm([9, 9, 9, 0x99], 64) }),
    );
    expect(optsDigest({ asmData: asm([1, 2], 0) })).toBe(optsDigest({ asmData: asm([1, 2], 0) }));
  });

  it('renders a container the same way whether or not it was digested before', () => {
    // The serializer caches on container IDENTITY (a project's symbol map is one object digested
    // once per row per map mode; `serialized`'s header carries what that A/B measured). A cache that
    // returned a different string on the second call would make a record's `opts` depend on where
    // it sat in the corpus, which is the one thing `--repeat` cannot tell from a real move.
    const m = new Map([[1, { a: [1, 2, 3] }]]);
    expect(stable(m)).toBe(stable(m));
    expect(stable(m)).toBe(stable(new Map([[1, { a: [1, 2, 3] }]])));
  });

  it('marks a cycle instead of following it', () => {
    // A hang inside a digest would be worse than a collision, and `opts` is whatever a producer
    // put in it.
    const a: Record<string, unknown> = { name: 'a' };
    a.self = a;
    expect(stable(a)).toContain('[cycle]');
  });
});

describe('the two map modes', () => {
  it('asks for two DIFFERENT computations when the row has a symbol map', () => {
    // THE ABLATION THIS PINS: `key: 'nomap'` for both map modes collapses them onto one computation and
    // makes the sweep blind to every symbol-map change — half of what the map modes exist for, and the
    // half that covers most naming and global-recovery work. The map modes genuinely differ on 25 of 42
    // `kleod` rows, so this is not a theoretical distinction.
    const seen: boolean[] = [];
    const runs = mapModesFor(['harness', 'nomap'], true, (withMap) => {
      seen.push(withMap);
      return withMap ? { symbols: {} } : {};
    });
    expect(runs.map((a) => a.key)).toEqual(['harness', 'nomap']);
    expect(seen).toEqual([true, false]);
    expect(runs[0].opts).not.toEqual(runs[1].opts);
  });

  it('asks for ONE computation when the row has no map, and still reports it under both names', () => {
    // 810 of the 1,062 rows are synthetic and almost none carries a map, so lifting them twice
    // would double the only expensive part of the command. The record set stays rectangular.
    const seen: boolean[] = [];
    const runs = mapModesFor(['harness', 'nomap'], false, (withMap) => {
      seen.push(withMap);
      return {};
    });
    expect(runs.map((a) => a.mapMode)).toEqual(['harness', 'nomap']);
    expect(runs.map((a) => a.key)).toEqual(['nomap', 'nomap']);
    expect(seen).toEqual([false]);
  });
});

describe('the sweep refusals', () => {
  const ok = { tiers: ['synthetic'] as const, mapModes: ['harness'] };

  it('accepts the ordinary selection', () => {
    expect(sweepRefusal(ok)).toBeUndefined();
  });

  it('refuses --toolchain without --asm-dir instead of silently pricing another target', () => {
    expect(sweepRefusal({ ...ok, toolchain: 'mwcc_242_81' })).toContain('--asm-dir alone');
  });

  it('refuses --asm-dir without --toolchain, because a .s does not say which target lifted it', () => {
    expect(sweepRefusal({ ...ok, asmDir: '/tmp/asm' })).toContain('--toolchain');
  });

  it('refuses --base together with --base-dir rather than picking one', () => {
    expect(sweepRefusal({ ...ok, base: 'origin/main', baseDir: '/tmp/x' })).toContain('Pick one');
  });

  it('refuses --repeat beside a base: two different questions, one exit code', () => {
    expect(sweepRefusal({ ...ok, repeat: 3, base: 'origin/main' })).toContain('agrees with itself');
  });

  it('refuses a --repeat that cannot compare anything', () => {
    expect(sweepRefusal({ ...ok, repeat: 1 })).toContain('≥ 2');
    expect(sweepRefusal({ ...ok, repeat: Number.NaN })).toContain('≥ 2');
  });

  it('refuses an unknown map mode by name, and lists the map modes', () => {
    const r = sweepRefusal({ ...ok, mapModes: ['harness', 'symbolz'] });
    expect(r).toContain('symbolz');
    expect(r).toContain('nomap');
  });

  it('refuses --compare that is not exactly two files', () => {
    // `--compare a.json b.json` is one flag plus one positional, so a missing second file arrives
    // here as a one-element list. Refused by NAME: compared against `undefined` instead, the
    // command prints "0 record(s) moved" over an empty side, which is the most convincing wrong
    // answer a differential tool can give.
    expect(sweepRefusal({ ...ok, compare: ['a.json'] })).toContain('<base.json> <head.json>');
    expect(sweepRefusal({ ...ok, compare: ['a.json', 'b.json', 'c.json'] })).toContain('two record files');
    expect(sweepRefusal({ ...ok, compare: ['a.json', 'b.json'] })).toBeUndefined();
  });

  it('refuses --compare beside a base — one of them would have to be ignored', () => {
    expect(sweepRefusal({ ...ok, compare: ['a.json', 'b.json'], base: 'origin/main' })).toContain('Pick one');
  });

  it('refuses --compare beside --json, which it silently ignored', () => {
    expect(sweepRefusal({ ...ok, compare: ['a.json', 'b.json'], json: 'out.json' })).toContain('nothing for --json');
  });

  it('refuses a repeated map mode instead of collapsing it in the diff Map', () => {
    expect(sweepRefusal({ ...ok, mapModes: ['harness', 'harness'] })).toContain('at most once');
  });

  it('refuses an unknown --toolchain by name instead of throwing a node stack on exit 1', () => {
    // Exit 1 is this command's "rows moved" code, so a crash landing there is a wrong ANSWER, not
    // just an ugly one: `--asm-dir <dir> --toolchain nosuch` threw out of the driver.
    const r = sweepRefusal({ ...ok, asmDir: '/tmp', toolchain: 'nosuch' });
    expect(r).toContain('unknown --toolchain');
    expect(r).toContain('agbcc');
  });

  it('refuses --asm-dir under a build with no canonical flags before any lift, instead of a parseFlags TypeError', async () => {
    // lifting these at canonical flags throws in parseFlags(undefined) <- targetFor <- canonicalCodegen,
    // exit 1 — this command's "rows moved" code.
    for (const toolchain of ['mwcc_233_163n', 'mwcc_247_107']) {
      const r = sweepRefusal({ ...ok, asmDir: '/tmp', toolchain });
      expect(r).toContain(`--toolchain ${toolchain} has no canonical flags`);
      expect(r).toContain('--dtk <project root>');
    }
    expect(sweepRefusal({ ...ok, asmDir: '/tmp', toolchain: 'mwcc_242_81' })).toBeUndefined();
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await sweep({ ...ok, asmDir: '/tmp', toolchain: 'mwcc_233_163n' })).toBe(2);
    } finally {
      err.mockRestore();
    }
  });

  it('refuses --dtk beside any flag that would pick a target for it, and a root with no objdiff.json', () => {
    const both = { tiers: ['synthetic', 'real'] as const, mapModes: ['harness'] };
    const root = processScratchDir('sweep-dtk-refuse-');
    expect(sweepRefusal({ ...both, dtk: root })).toMatch(/no objdiff\.json there/);
    writeFileSync(
      join(root, 'objdiff.json'),
      JSON.stringify({ units: [{ name: 'main/u', scratch: { platform: 'gc_wii', compiler: 'mwcc_242_81' } }] }),
    );
    mkdirSync(join(root, 'build', 'binutils'), { recursive: true });
    writeFileSync(join(root, 'build', 'binutils', 'powerpc-eabi-objdump'), '');
    expect(sweepRefusal({ ...both, dtk: root })).toBeUndefined();
    expect(sweepRefusal({ ...both, dtk: root, toolchain: 'mwcc_242_81' })).toMatch(/takes no --toolchain/);
    expect(sweepRefusal({ ...both, dtk: root, asmDir: root, only: 'f' })).toMatch(/takes no --asm-dir, --only/);
    expect(sweepRefusal({ ...both, dtk: root, fan: true })).toMatch(/--fan over --dtk has no size guard/);
    // the dtk population is neither tier: a --tier that narrows was accepted and then ignored
    expect(sweepRefusal({ ...ok, dtk: root })).toMatch(/takes no --tier synthetic/);
    expect(sweepIsWholeCorpus({ ...both, dtk: root })).toBe(false);
  });

  it('refuses --dtk on an objdiff project that is no GameCube/Wii one, and on one with no PowerPC objdump', async () => {
    const { dtkProjectRefusal } = await import('../src/run/sweep-dtk');
    const both = { tiers: ['synthetic', 'real'] as const, mapModes: ['harness'] };
    // an agbcc project writes an objdiff.json too (Klonoa 2's), and its objects are no PowerPC
    const gba = processScratchDir('sweep-dtk-gba-');
    writeFileSync(
      join(gba, 'objdiff.json'),
      JSON.stringify({ units: [{ name: 'main', scratch: { platform: 'gba', compiler: 'agbcc' } }] }),
    );
    expect(sweepRefusal({ ...both, dtk: gba })).toMatch(/no unit of its objdiff\.json is a gc_wii .* platform gba/);
    // an unbuilt dtk project: no binutils downloaded, and none named
    const unbuilt = processScratchDir('sweep-dtk-unbuilt-');
    writeFileSync(
      join(unbuilt, 'objdiff.json'),
      JSON.stringify({ units: [{ name: 'u', scratch: { platform: 'gc_wii' } }] }),
    );
    expect(dtkProjectRefusal(unbuilt)).toMatch(/no PowerPC objdump/);
    // a file that is no objdiff project is refused, never thrown
    writeFileSync(join(unbuilt, 'objdiff.json'), '{"units":');
    expect(dtkProjectRefusal(unbuilt)).toMatch(/JSON|Unexpected/);
  });

  it('refuses an --asm-dir that does not exist', () => {
    expect(sweepRefusal({ ...ok, asmDir: '/definitely/no/such/dir', toolchain: 'agbcc' })).toContain('does not exist');
  });

  it('refuses --fan over --asm-dir, where the size guard cannot reach', () => {
    // `SWEEP_FAN_LIMIT` is read off the committed artifact's `fanSize`, which exists for
    // DATASET ROWS ONLY — so in `--asm-dir` mode the guard is structurally unreachable, and the
    // population this flag exists to sweep (`checkouts/<project>/asm/nonmatchings`) is where the
    // five-hour functions live. Measured: one 1.6 KB klonoa `.s` alone in a directory had not
    // finished enumerating at 120 s, and the only line printed named a DATASET row that
    // invocation never iterated.
    expect(sweepRefusal({ ...ok, asmDir: '/tmp', toolchain: 'agbcc', fan: true })).toContain('no size guard');
    expect(sweepRefusal({ ...ok, asmDir: '/tmp', toolchain: 'agbcc', fan: true, force: true })).toBeUndefined();
  });
});

describe('the --fan size guard reads its own SELECTION, not just the artifact', () => {
  const artifact = (pairs: [string, number][], rows = pairs.length) => ({
    fans: new Map(pairs),
    path: '/repo/apps/benchmark/results',
    rows,
  });
  const giant: [string, number] = ['kleod:ProcessInputAndUpdateEntities:agbcc', 77760];
  const small: [string, number] = ['sa3:GetInput:agbcc', 120];
  const sel = { tiers: ['synthetic', 'real'] as const };

  it('names the giant when the artifact prices it', () => {
    expect(fanGuard(sel, artifact([giant, small]))).toEqual({ over: { [giant[0]]: 77760 } });
  });

  it('refuses an artifact that prices NO row, instead of reading it as "no giants here"', () => {
    // MEASURED DEFECT, one level below the one the first guard learned to catch. A `JSON.parse`
    // throw and a missing `results` key were refused; a WELL-FORMED `results` array that prices
    // nothing was not — the loop added nothing, `over` stayed empty, and the guard was off with NO
    // OUTPUT AT ALL. `--fan --only ProcessInputAndUpdateEntities` printed nothing and was still
    // enumerating 77,760 spellings when it was killed at 25 s (`results: []`) and at 30 s (the
    // `asmlift` key renamed on all 1,062 results — the schema move this guard's own comment names
    // as its trigger), against 0.9 s to refuse with the artifact intact. `results: []` needs no
    // corruption: a shard that wrote no rows, or a checkout mid-`bench merge`.
    const r = fanGuard(sel, artifact([], 1062));
    expect(r.unreadable).toContain('prices no row at all');
    expect(r.unreadable).toContain('1062');
  });

  it('refuses an artifact that prices plenty of rows and none of THIS selection', () => {
    // Selection-scoped and not corpus-wide: an artifact that prices 787 rows and no `kleod` row
    // bounds `--project kleod --fan` exactly as little as an empty one does. Measured by stripping
    // `fanSize` from the 42 kleod rows: the kleod selection refuses, an `sa3` selection off
    // the SAME artifact still sweeps.
    const r = fanGuard({ tiers: ['real'], project: 'kleod' }, artifact([small]));
    expect(r.unreadable).toContain('not one of the rows this selection names');
    expect(fanGuard({ tiers: ['real'], project: 'sa3' }, artifact([small])).unreadable).toBeUndefined();
  });

  it('passes an unreadable artifact through rather than pricing what it could parse', () => {
    expect(fanGuard(sel, { fans: new Map(), unreadable: 'no top-level `results` array' }).unreadable).toContain(
      'results',
    );
  });

  it('says nothing when there is no artifact at all — the documented pre-guard behaviour', () => {
    // A checkout that has never published one prices no row and every row enumerates. That is a
    // DIFFERENT fact from an artifact that exists and prices nothing, and conflating them either
    // breaks a fresh clone or restores the fail-open.
    expect(fanGuard(sel, { fans: new Map() })).toEqual({ over: {} });
  });
});

describe('the --fan guard prices the CURRENT rows, joined by identity', () => {
  const OLD = 'https://github.com/Dream-Atelier/kl-eod-decomp/blob/494f499/src/x.c#L1-L2';
  const NEW = 'https://github.com/macabeus/kleod/blob/6f149e3/src/x.c#L1-L2';
  const row = (sym: string, addr: string, sourceUrl: string, aliases?: string[]) => ({
    id: `kleod:${sym}:agbcc`,
    project: 'kleod',
    sym,
    toolchain: 'agbcc',
    tier: 'real' as const,
    addr,
    sourceUrl,
    ...(aliases ? { aliases } : {}),
  });
  const priced = (r: ReturnType<typeof row>, n: number) => ({ ...r, asmlift: { fanSize: n } });

  it('does not hand a removed row’s price to another decompilation’s row at the same address', () => {
    // The kleod swap, measured before this join: the guard still "skipped" the no-longer-selected
    // ProcessInputAndUpdateEntities by id, six rows that kept their names made the artifact look like
    // it priced the selection, and PauseMenuScreenHandler — the new row at that address, 27,360
    // spellings — was enumerated unguarded. Through identity the old prices reach no current row, so
    // the kleod selection is priced by nothing and fanGuard refuses instead of failing open.
    const fans = rekeyFans(
      [
        priced(row('ProcessInputAndUpdateEntities', '0x08010000', OLD), 77760),
        priced(row('MultiplyQ8', '0x08000948', OLD), 1),
      ],
      [row('PauseMenuScreenHandler', '0x08010000', NEW), row('MultiplyQ8', '0x08000948', NEW)],
    );
    expect([...fans.keys()]).toEqual([]);
    const g = fanGuard({ tiers: ['real'], project: 'kleod' }, { fans, path: '/r.json', rows: 2 });
    expect(g.unreadable).toContain('prices no row at all');
  });

  it('keeps a renamed row’s price under its new id, and a synthetic row’s under its id', () => {
    const synthetic = {
      id: 'synthetic:add:agbcc',
      project: 'synthetic',
      sym: 'add',
      toolchain: 'agbcc',
      tier: 'synthetic' as const,
      asmlift: { fanSize: 2 },
    };
    const fans = rekeyFans(
      [priced(row('sub_08010000', '0x08010000', NEW), 77760), synthetic],
      [row('PauseMenuScreenHandler', '0x08010000', NEW, ['sub_08010000'])],
    );
    expect(Object.fromEntries(fans)).toEqual({ 'kleod:PauseMenuScreenHandler:agbcc': 77760, 'synthetic:add:agbcc': 2 });
    expect(fanGuard({ tiers: ['real'], project: 'kleod' }, { fans, path: '/r.json', rows: 2 })).toEqual({
      over: { 'kleod:PauseMenuScreenHandler:agbcc': 77760 },
    });
  });
});

describe('which rows a selection names', () => {
  it('applies the same three filters `collect` does, over an id', () => {
    // `--only` is a substring of the SYM and not of the id (`syntheticCases`/`realCases` both
    // filter `x.sym`), and the synthetic tier is the rows whose project is `synthetic`. Getting
    // this wrong in either direction breaks the `--fan` guard above: too narrow refuses a valid
    // sweep, too wide restores the fail-open.
    const both = { tiers: ['synthetic', 'real'] as const };
    expect(selectsRow(both, 'synthetic:mini:agbcc')).toBe(true);
    expect(selectsRow({ tiers: ['real'] }, 'synthetic:mini:agbcc')).toBe(false);
    expect(selectsRow({ tiers: ['synthetic'] }, 'kleod:CountCollectedGems:agbcc')).toBe(false);
    expect(selectsRow({ ...both, project: 'kleod' }, 'sa3:GetInput:agbcc')).toBe(false);
    // `--project` narrows the REAL tier only: `collect` passes it to `realCases` alone, and lifts
    // every synthetic row beside it while the synthetic tier is swept
    expect(selectsRow({ ...both, project: 'kleod' }, 'synthetic:mini:agbcc')).toBe(true);
    expect(selectsRow({ tiers: ['real'], project: 'kleod' }, 'synthetic:mini:agbcc')).toBe(false);
    expect(selectsRow({ ...both, only: 'Gems' }, 'kleod:CountCollectedGems:agbcc')).toBe(true);
    // the substring matches the SYM, not the project or the toolchain
    expect(selectsRow({ ...both, only: 'kleod' }, 'kleod:CountCollectedGems:agbcc')).toBe(false);
    expect(selectsRow({ ...both, only: 'agbcc' }, 'kleod:CountCollectedGems:agbcc')).toBe(false);
  });

  it('answers to a former name, as `collect` does', () => {
    // `realCases` selects a renamed row by its old name (bench-schema onlySelects); without the
    // aliases here, the fan guard would call that row unselected and price the sweep without it.
    const r = { tiers: ['real'] as const, only: 'sub_0803D1' };
    expect(selectsRow(r, 'kleod:EntityLookup:agbcc')).toBe(false);
    expect(selectsRow(r, 'kleod:EntityLookup:agbcc', ['sub_0803D140'])).toBe(true);
  });
});

describe('the --fan guard refuses PER PROJECT, not only selection-wide', () => {
  // Measured on the kleod swap before the fix, with the pre-swap artifact: `--project kleod` was
  // refused, `--tier real` was not — five priced projects masked the one priced by nothing, and
  // PauseMenuScreenHandler (27,360 spellings) would have enumerated unguarded.
  const current = [
    { id: 'sa3:GetInput:agbcc', project: 'sa3' },
    { id: 'kleod:PauseMenuScreenHandler:agbcc', project: 'kleod' },
  ];
  const artifact = (pairs: [string, number][]) => ({ fans: new Map(pairs), path: '/r.json', rows: 2, current });

  it('refuses a tier-wide selection when one of its projects is priced by nothing', () => {
    const g = fanGuard({ tiers: ['real'] }, artifact([['sa3:GetInput:agbcc', 120]]));
    expect(g.unreadable).toContain('prices no row of kleod');
    // …and a selection that names only the priced project still sweeps
    expect(fanGuard({ tiers: ['real'], project: 'sa3' }, artifact([['sa3:GetInput:agbcc', 120]])).unreadable).toBe(
      undefined,
    );
  });

  it('passes once every selected project is priced', () => {
    const g = fanGuard(
      { tiers: ['real'] },
      artifact([
        ['sa3:GetInput:agbcc', 120],
        ['kleod:PauseMenuScreenHandler:agbcc', 27360],
      ]),
    );
    expect(g).toEqual({ over: { 'kleod:PauseMenuScreenHandler:agbcc': 27360 } });
  });
});

describe('a --compare side that is not a sweep record file', () => {
  it('refuses a file that parses to something other than an array of records', () => {
    // EXIT 1 IS THIS COMMAND'S "ROWS MOVED" CODE, so a crash landing there is a wrong ANSWER:
    // `bench sweep --compare a b; [ $? -eq 1 ] && report` reads it as a finding. The `try/catch`
    // wrapped `JSON.parse` alone, so a file that PARSES and is not an array reached `compareSweeps`
    // and died on `base.map is not a function` as a raw node stack — and the realistic input is a
    // reader pointing `--compare` at an artifact file, which is an OBJECT and belongs to `bench diff`.
    expect(recordFileRefusal('r.json', {})).toContain('not a sweep record file');
    expect(recordFileRefusal('r.json', {})).toContain('bench diff');
    expect(recordFileRefusal('r.json', null)).toContain('not a sweep record file');
    expect(recordFileRefusal('r.json', [{ id: 'a:b:agbcc' }])).toContain('`id`/`mapMode`');
  });

  it('refuses an EMPTY side, which compares clean against anything', () => {
    // `--json`/`--compare` exist to split a comparison across two machines, so the file this reads
    // was written by a process this one did not watch: a truncated or interrupted write was a clean
    // bill of health at exit 0 (`0 record(s) moved ... 0 identical`) in the same gate shape the
    // empty-selection refusal below was filed for.
    expect(recordFileRefusal('r.json', [])).toContain('holds no records');
    expect(recordFileRefusal('r.json', [{ id: 'a:b:agbcc', mapMode: 'harness' }])).toBeUndefined();
  });
});

describe('the --fan size guard', () => {
  it("sits above the biggest row a round actually enumerates and below the corpus's one giant", () => {
    // Not a round number for its own sake, and the bracket is read off the COMMITTED artifact:
    // `kleod:CountCollectedGems:agbcc` records 9,192 spellings (measured 83.0 s here) and is the
    // row this project's rounds enumerate most; `kleod:ProcessInputAndUpdateEntities:agbcc`
    // records 77,760 and is the only corpus row over the limit. A limit between them IS the
    // design, so moving it has to fail here rather than quietly turn a 437 s sweep into an
    // overnight one.
    expect(SWEEP_FAN_LIMIT).toBeGreaterThan(13728);
    expect(SWEEP_FAN_LIMIT).toBeLessThan(77760);
    // …and on the rows at those addresses after the 2026-09-13 kleod swap (`bench fan --enumerate`):
    // the largest admitted row enumerates 8,416 and the only row over the limit 27,360.
    expect(SWEEP_FAN_LIMIT).toBeGreaterThan(8416);
    expect(SWEEP_FAN_LIMIT).toBeLessThan(27360);
  });
});

describe('the raw-asm population', () => {
  it('finds .s and .inc under a tree, in a stable order, and nothing else', async () => {
    // The unit of iteration that keeps this command from being bypassed the way `bench fan` was:
    // the hand rigs swept `checkouts/<project>/asm/{matchings,nonmatchings}` and
    // `checkouts/sa3/asm/non_matching`, on functions that are not dataset rows. Sorted, because
    // `--repeat` compares two runs and `readdirSync` order is a filesystem detail.
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { asmFilesUnder } = await import('../src/run/sweep-driver');

    const root = processScratchDir('sweep-asm-');
    mkdirSync(join(root, 'nonmatchings'));
    writeFileSync(join(root, 'zeta.s'), '');
    writeFileSync(join(root, 'alpha.s'), '');
    writeFileSync(join(root, 'notes.txt'), '');
    writeFileSync(join(root, 'nonmatchings', 'beta.inc'), '');

    expect(asmFilesUnder(root)).toEqual([
      join(root, 'alpha.s'),
      join(root, 'nonmatchings', 'beta.inc'),
      join(root, 'zeta.s'),
    ]);
  });
});

describe('a sweep that measured nothing is not a clean bill of health', () => {
  it('exits 2 on an empty selection, and on a selection it could not lift', async () => {
    // MEASURED DEFECTS, both. `bench sweep --base main && echo clean` is the gate this command is
    // for. A typo'd `--only zzz-no-such-row` printed `0 record(s) over 0 row(s)` and exited 0; a
    // shell with `ASMLIFT_AGBCC` unset printed `618 identical` over rows nobody lifted and exited
    // 0. `run/gate-census.ts` refuses the first condition at exit 2 already.
    const { sweep } = await import('../src/run/sweep');
    const driver = await import('../src/run/sweep-driver');
    const spy = vi.spyOn(driver, 'collect');
    try {
      spy.mockResolvedValue([]);
      expect(await sweep({ tiers: ['synthetic'], mapModes: ['harness'], only: 'zzz-no-such-row' })).toBe(2);

      spy.mockResolvedValue([{ id: 'synthetic:a:mwcc_242_81', mapMode: 'harness', skipped: 'toolchain' }]);
      expect(await sweep({ tiers: ['synthetic'], mapModes: ['harness'] })).toBe(2);
      // a selection it lifted NONE of is no answer under --allow-unmeasured either: there is no rest
      expect(await sweep({ tiers: ['synthetic'], mapModes: ['harness'], allowUnmeasured: true })).toBe(2);
      // and the machine that genuinely lacks a toolchain (mwcc needs Docker) can still ask about the rest
      spy.mockResolvedValue([
        { id: 'synthetic:a:mwcc_242_81', mapMode: 'harness', skipped: 'toolchain' },
        { id: 'synthetic:b:agbcc', mapMode: 'harness', cls: 'lifted' },
      ]);
      expect(await sweep({ tiers: ['synthetic'], mapModes: ['harness'], allowUnmeasured: true })).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a base that cannot be resolved is refused before the head sweep is paid for', () => {
  it('exits 2 on an unresolvable --base without lifting anything', async () => {
    // MEASURED DEFECT, not a hypothetical: with the base resolved where it reads naturally — just
    // before it is needed, after the head side — `bench sweep --base no/such/ref` printed
    // `1062 row(s) ... 59.6 s` and only THEN "git cannot resolve that ref". `run/fan.ts` states the
    // rule this restores ("a nonsense flag pair is worth refusing before a ~46 s enumeration is
    // paid for it"). The driver is stubbed so that a regression fails LOUDLY here rather than by
    // taking a minute.
    const { sweep } = await import('../src/run/sweep');
    const driver = await import('../src/run/sweep-driver');
    const spy = vi.spyOn(driver, 'collect').mockResolvedValue([]);
    try {
      expect(await sweep({ tiers: ['synthetic'], mapModes: ['harness'], base: 'no/such/ref-here' })).toBe(2);
      expect(spy, 'the head sweep ran before the base ref was checked').not.toHaveBeenCalled();

      expect(await sweep({ tiers: ['synthetic'], mapModes: ['harness'], baseDir: '/definitely/not/a/tree' })).toBe(2);
      expect(spy, 'the head sweep ran before --base-dir was checked').not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('what a sweep asks the memory admission check for', () => {
  const ids = ['synthetic:add:agbcc', 'synthetic:sub:agbcc', 'kleod:Foo:agbcc', 'sa3:Bar:agbcc'];
  const realRows = [
    { id: 'kleod:Foo:agbcc', project: 'kleod' },
    { id: 'sa3:Bar:agbcc', project: 'sa3', aliases: ['OldBar'] },
    { id: 'pokeemerald:Baz:agbcc', project: 'pokeemerald' },
    { id: 'newproj:Qux:agbcc', project: 'newproj' },
  ];
  const rows = { artifactIds: () => ids, realRows: () => realRows };
  const unread = { artifactIds: () => undefined, realRows: () => realRows };
  const project = (p: string): number => PEAK_BYTES.sweepRealProject[p] ?? PEAK_BYTES.sweepRealProjectUnmeasured;
  const o = (over: Partial<SweepOptions> = {}): SweepOptions => ({
    tiers: ['synthetic', 'real'],
    mapModes: ['harness', 'nomap'],
    ...over,
  });

  it('a sweep with no --only, --asm-dir or --compare is whole-corpus — `--tier` alone does not scope it', () => {
    expect(sweepIsWholeCorpus(o())).toBe(true);
    expect(sweepIsWholeCorpus(o({ tiers: ['real'] }))).toBe(true);
    expect(sweepIsWholeCorpus(o({ only: 'add' }))).toBe(false);
    // `--project` lifts every synthetic row too unless the synthetic tier is left out: `--project
    // pokeemerald` lifts 1,950 of 2,303 rows (docs/bench-cost.md §5)
    expect(sweepIsWholeCorpus(o({ project: 'kleod' }))).toBe(true);
    expect(sweepIsWholeCorpus(o({ tiers: ['real'], project: 'kleod' }))).toBe(false);
    expect(sweepIsWholeCorpus(o({ asmDir: '/x' }))).toBe(false);
    expect(sweepIsWholeCorpus(o({ compare: ['a.json', 'b.json'] }))).toBe(false);
  });

  it('reads an EMPTY --only= or --project= as no filter, as collect() and bench run do', () => {
    // an empty `--only=` lifts the whole corpus, so it takes the register like any whole sweep
    expect(sweepIsWholeCorpus(o({ only: '' }))).toBe(true);
    expect(sweepIsWholeCorpus(o({ only: '', base: 'origin/main' }))).toBe(true);
    expect(sweepIsWholeCorpus(o({ tiers: ['real'], project: '' }))).toBe(true);
    expect(sweepRequest(o({ only: '', base: 'origin/main' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepBase);
    expect(sweepRequest(o({ tiers: ['real'], project: '' }), rows)!.need).toContain('the whole corpus');
    // and `--project=` keeps every real row, as `cases/real.ts` does
    expect(selectsRow(o({ tiers: ['real'], project: '' }), 'pokeemerald:Baz:agbcc')).toBe(true);
  });

  it('prices ONE pass, and with --base one pass plus the records: the two passes never share a process', () => {
    expect(sweepRequest(o(), rows)!.needBytes).toBe(PEAK_BYTES.sweepPass);
    expect(sweepRequest(o({ base: 'origin/main' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepBase);
    expect(sweepRequest(o({ baseDir: '/x' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepBase);
    expect(PEAK_BYTES.sweepBase).toBeLessThan(2 * PEAK_BYTES.sweepPass);
  });

  it('prices --repeat as one pass plus the first pass’s records, which stay alive through the next', () => {
    expect(sweepRequest(o({ repeat: 2 }), rows)!.needBytes).toBe(PEAK_BYTES.sweepRepeat);
    expect(sweepRequest(o({ repeat: 5 }), rows)!.needBytes).toBe(PEAK_BYTES.sweepRepeat);
    expect(PEAK_BYTES.sweepRepeat).toBeGreaterThan(PEAK_BYTES.sweepPass);
    expect(sweepRequest(o({ tiers: ['synthetic'], only: 'add', repeat: 2 }), rows)!.needBytes).toBe(
      Math.max(PEAK_BYTES.sweepScopedPass, Math.ceil(PEAK_BYTES.sweepRepeat / 4)),
    );
  });

  it('prices a real project at its measured figure, not at its share of the rows', () => {
    // 68 pokeemerald rows of 2,303 peaked at 1.55-1.63 GB, far above their share
    expect(PEAK_BYTES.sweepRealProject.pokeemerald).toBeGreaterThanOrEqual(1.63e9);
    expect(sweepRequest(o({ tiers: ['real'], project: 'pokeemerald' }), rows)!.needBytes).toBe(project('pokeemerald'));
    expect(sweepRequest(o({ tiers: ['real'], project: 'kleod' }), rows)!.needBytes).toBe(
      Math.max(PEAK_BYTES.sweepScopedPass, project('kleod')),
    );
    // one row of a project costs its project, whatever its share
    expect(sweepRequest(o({ only: 'Baz' }), rows)!.needBytes).toBe(project('pokeemerald'));
    expect(sweepRequest(o({ only: 'Baz' }), rows)!.need).toContain("pokeemerald's real rows");
    // a project with no measured figure is priced at the dearest measured one
    expect(sweepRequest(o({ only: 'Qux' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepRealProjectUnmeasured);
    expect(PEAK_BYTES.sweepRealProjectUnmeasured).toBe(Math.max(...Object.values(PEAK_BYTES.sweepRealProject)));
    // a former name selects its row, as `collect` reads it
    expect(sweepRequest(o({ tiers: ['real'], only: 'OldBar' }), rows)!.need).toContain("sa3's real rows");
  });

  it('prices a one-row --base sweep at the based floor: its parent and its child are alive at once', () => {
    // one synthetic row against a base tree peaked at 0.39-0.41 GB, over the 0.3 GB one-process floor
    expect(PEAK_BYTES.sweepScopedBasedPass).toBeGreaterThanOrEqual(0.41e9);
    expect(sweepRequest(o({ tiers: ['synthetic'], only: 'add', baseDir: '/x' }), rows)!.needBytes).toBe(
      Math.max(PEAK_BYTES.sweepScopedBasedPass, Math.ceil(PEAK_BYTES.sweepBase / 4)),
    );
    expect(sweepRequest(o({ only: 'nothing-matches', base: 'origin/main' }), rows)!.needBytes).toBe(
      PEAK_BYTES.sweepScopedBasedPass,
    );
    // `--repeat` stays in one process: the plain floor
    expect(sweepRequest(o({ only: 'nothing-matches', repeat: 2 }), rows)!.needBytes).toBe(PEAK_BYTES.sweepScopedPass);
  });

  it('scales the project figure by --base’s whole figure over one pass', () => {
    expect(sweepRequest(o({ tiers: ['real'], project: 'pokeemerald', base: 'x' }), rows)!.needBytes).toBe(
      Math.min(PEAK_BYTES.sweepBase, Math.ceil((project('pokeemerald') * PEAK_BYTES.sweepBase) / PEAK_BYTES.sweepPass)),
    );
  });

  it('prices synthetic rows by their share of the artifact, never below the floor nor above a whole pass', () => {
    expect(sweepRequest(o({ only: 'add' }), rows)!.need).toContain('1 synthetic of 4 rows');
    expect(sweepRequest(o({ tiers: ['synthetic'], only: 'add' }), rows)!.needBytes).toBe(
      Math.max(PEAK_BYTES.sweepScopedPass, Math.ceil(PEAK_BYTES.sweepPass / 4)),
    );
    expect(sweepRequest(o({ only: 'nothing-matches' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepScopedPass);
    // with the synthetic tier swept, `--project` reads every synthetic row: a whole pass
    expect(sweepRequest(o({ project: 'kleod' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepPass);
  });

  it('reads the artifact only for a synthetic --only, and the dataset only for a real --only', () => {
    const touched: string[] = [];
    const spy = {
      artifactIds: () => (touched.push('artifact'), ids),
      realRows: () => (touched.push('dataset'), realRows),
    };
    sweepRequest(o(), spy);
    sweepRequest(o({ tiers: ['real'], project: 'kleod' }), spy);
    sweepRequest(o({ compare: ['a.json', 'b.json'] }), spy);
    expect(touched).toEqual([]);
    sweepRequest(o({ tiers: ['synthetic'], only: 'add' }), spy);
    expect(touched).toEqual(['artifact']);
  });

  it('prices --asm-dir, and a synthetic scope over an unreadable artifact, as a whole pass', () => {
    expect(sweepRequest(o({ asmDir: '/x', toolchain: 'agbcc' }), rows)!.needBytes).toBe(PEAK_BYTES.sweepPass);
    expect(sweepRequest(o({ tiers: ['synthetic'], only: 'add' }), unread)!.needBytes).toBe(PEAK_BYTES.sweepPass);
  });

  it('adds one row’s enumeration for --fan, and asks for nothing on --compare', () => {
    expect(sweepRequest(o({ fan: true }), rows)!.needBytes).toBe(PEAK_BYTES.sweepPass + PEAK_BYTES.fan);
    expect(sweepRequest(o({ compare: ['a.json', 'b.json'] }), rows)).toBeUndefined();
  });
});

describe('artifactRowIds reads the row ids without parsing the artifact', () => {
  const rowsOf = (n: number, project = 'synthetic') =>
    Array.from({ length: n }, (_, i) => ({ id: `${project}:s${i}:agbcc`, sym: `s${i}`, project, asmlift: {} }));
  /** A split artifact (bench-schema ./artifact) of `n` synthetic + `m` kleod rows, written by the
   *  real writer; `total` overrides the index's count. */
  const split = (n: number, m = 0, total = n + m): string => {
    const dir = processScratchDir('asmlift-ids-');
    const out = {
      meta: { counts: { total, synthetic: n, real: m } },
      results: [...rowsOf(m, 'kleod'), ...rowsOf(n)],
    } as unknown as BenchOutput;
    writeArtifactDir(dir, out, 2);
    return dir;
  };
  const legacy = (text: string): string => {
    const dir = processScratchDir('asmlift-ids-');
    writeFileSync(join(dir, 'results.json'), text);
    return dir;
  };
  const single = (n: number, total = n): string =>
    JSON.stringify({ meta: { counts: { total, synthetic: n, real: 0 } }, results: rowsOf(n) }, null, 2);

  it('finds every id across every project file, and across the 1 MiB chunk edges', () => {
    const ids = artifactRowIds(split(30000, 7));
    expect(ids).toHaveLength(30007);
    expect(new Set(ids).size).toBe(30007);
    expect(ids).toContain('synthetic:s29999:agbcc');
    expect(ids).toContain('kleod:s6:agbcc');
  });

  it('still reads a directory holding the pre-split single results.json', () => {
    expect(artifactRowIds(legacy(single(30000)))).toHaveLength(30000);
    expect(artifactRowIds(legacy(single(10, 11)))).toBeUndefined();
    expect(artifactRowIds(legacy(single(10).slice(0, 400)))).toBeUndefined();
  });

  it('reads an artifact whose id count is not its meta total, or that is missing a file, as unreadable', () => {
    expect(artifactRowIds(split(10, 0, 11))).toBeUndefined();
    const cut = split(10, 3);
    rmSync(join(cut, 'projects', 'kleod.json'));
    expect(artifactRowIds(cut)).toBeUndefined();
    const stale = split(10);
    writeFileSync(join(stale, 'projects', 'old.json'), '{}');
    expect(artifactRowIds(stale)).toBeUndefined();
    expect(artifactRowIds('/no/such/dir')).toBeUndefined();
  });
});

describe('each record says what kind of answer it is', () => {
  // MEASURED DEFECT. A dtk project's `asm/*.s` is GNU-as text, and the PowerPC frontend reads objdump
  // output, so every such file came back as an annotated stub: `diag` 1, `marks` 1, no reason —
  // indistinguishable in the record from a function the decompiler read and declined. Three
  // PowerPC held-out sweeps compared "0 moved" over records like that and measured no decompiler.
  const GNU_AS = [
    '.include "macros.inc"',
    '.section .text, "ax"',
    '',
    '.fn f, global',
    '/* 00 */ blr',
    '.endfn f',
    '',
  ].join('\n');
  const OBJDUMP = [
    '',
    'f.o:     file format elf32-powerpc',
    '',
    '',
    'Disassembly of section .text:',
    '',
    '00000000 <f>:',
    '   0:\tblr',
    '',
  ].join('\n');

  it('classes a GNU-as .s handed to an objdump frontend as input-shape, and an objdump listing as lifted', async () => {
    const { collect } = await import('../src/run/sweep-driver');
    const { REPO_ROOT } = await import('../src/config');
    const root = processScratchDir('sweep-cls-');
    writeFileSync(join(root, 'f.s'), GNU_AS);
    const shape = await collect(REPO_ROOT, { tiers: [], mapModes: ['nomap'], asmDir: root, toolchain: 'mwcc_242_81' });
    expect(shape).toHaveLength(1);
    expect(shape[0]).toMatchObject({ cls: 'input-shape', diag: 1 });
    expect(shape[0].reason).toMatch(/^cannot lift: input looks like GNU-as assembly text/);

    rmSync(join(root, 'f.s'));
    writeFileSync(join(root, 'f.s'), OBJDUMP);
    const lifted = await collect(REPO_ROOT, { tiers: [], mapModes: ['nomap'], asmDir: root, toolchain: 'mwcc_242_81' });
    expect(lifted[0]).toMatchObject({ cls: 'lifted', diag: 0, marks: 0 });
    expect(lifted[0].reason).toBeUndefined();
  });

  it('tells a frontend that never saw the function from a decompiler that declined it', async () => {
    const { liftClass } = await import('../src/run/sweep-driver');
    expect(liftClass([], 0)).toBe('lifted');
    expect(liftClass([{ reason: "symbol 'g' not found in the disassembly (symbols present: f)" }], 1)).toBe(
      'input-shape',
    );
    expect(liftClass([{ reason: 'cannot lift: input looks like GNU-as assembly text (…)' }], 1)).toBe('input-shape');
    expect(liftClass([{ reason: 'unsupported instruction: psq_l' }], 1)).toBe('decline');
    // a marker with no diagnostic is still not a clean lift
    expect(liftClass([], 1)).toBe('decline');
  });

  it('compares the class and the reason, so a decline whose text moved is named', () => {
    expect(FIELDS).toContain('cls');
    expect(FIELDS).toContain('reason');
    const d = compareSweeps(
      [rec({ id: 'x', mapMode: 'nomap', cls: 'decline', reason: 'a' })],
      [rec({ id: 'x', mapMode: 'nomap', cls: 'decline', reason: 'b' })],
    );
    expect(d.moved[0].fields).toEqual([{ field: 'reason', from: 'a', to: 'b' }]);
  });
});

describe('a sweep that measured no decompiler is refused, and says what it found', () => {
  const GNU_AS = (f: string) =>
    ['.section .text, "ax"', `.fn ${f}, global`, '/* 00 */ blr', `.endfn ${f}`, ''].join('\n');
  const OBJDUMP = (f: string) =>
    [
      '',
      `${f}.o:     file format elf32-powerpc`,
      '',
      '',
      'Disassembly of section .text:',
      '',
      `00000000 <${f}>:`,
      '   0:\tblr',
      '',
    ].join('\n');
  const tree = (files: Record<string, string>): string => {
    const root = processScratchDir('sweep-vacuous-');
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(root, name), text);
    }
    return root;
  };
  const ppc = (asmDir: string): SweepOptions => ({ tiers: [], mapModes: ['nomap'], asmDir, toolchain: 'mwcc_242_81' });

  it('exits 2 over a tree of dtk GNU-as text, which no PowerPC frontend reads', async () => {
    // the shape of `bench sweep --asm-dir <dtk project>/build/<ver>/asm`: every record an input-shape
    // stub on both trees, "0 moved", and nothing measured
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await sweep(ppc(tree({ 'a.s': GNU_AS('a'), 'b.s': GNU_AS('b'), 'c.s': GNU_AS('c') })))).toBe(2);
      expect(err.mock.calls.flat().join('\n')).toMatch(
        /VACUOUS on this tree: 3 of 3 function\(s\) were refused as input-shape/,
      );
      expect(out.mock.calls.flat().join('\n')).toMatch(
        /set asm \(nomap\): 3 function\(s\), 0 lifted; not lifted here: input-shape 3/,
      );
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('passes a mixed tree, where the decompiler read most of what it was handed', async () => {
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const mixed = tree({ 'a.s': GNU_AS('a'), 'b.s': OBJDUMP('b'), 'c.s': OBJDUMP('c') });
      expect(await sweep(ppc(mixed))).toBe(0);
      expect(out.mock.calls.flat().join('\n')).toMatch(/3 function\(s\), 2 lifted; not lifted here: input-shape 1/);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  // Splat's shapes, as mp3 and sbk2 write them: a data file under asm/data, and a rodata-only file
  // under nonmatchings that the MIPS frontend refuses with words a PowerPC-written table never knew
  const SPLAT_DATA = [
    '.include "macro.inc"',
    '',
    '.section .data, "wa"',
    '',
    '/* Generated by spimdisasm 1.42.2 */',
    '',
  ];
  const SPLAT_RODATA = (d: string) => [
    '.section .rodata',
    '',
    `nonmatching ${d}`,
    '',
    `dlabel ${d}`,
    '    /* A794C 800A6D4C */ .short 0x3202',
    `enddlabel ${d}`,
    '',
  ];
  const SPLAT_FN = (f: string) => [
    `nonmatching ${f}, 0x8`,
    '',
    `glabel ${f}`,
    '    /* 0 80000000 03E00008 */  jr $ra',
    '    /* 4 80000004 00000000 */   nop',
    `endlabel ${f}`,
    '',
  ];
  const mips = (asmDir: string): SweepOptions => ({ tiers: [], mapModes: ['nomap'], asmDir, toolchain: 'gcc2.7.2' });

  it('exits 2 over a tree of Splat data files, which hold no function, and decides it from structure', async () => {
    // the shape of `--asm-dir marioparty3/asm/data` (276 files, no function), whose MIPS frontend
    // refusals read like decompiler declines
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const data = tree({
        '471D0.data.s': SPLAT_DATA.join('\n'),
        '6B050.rodata.s': SPLAT_DATA.join('\n'),
        'D_800A6D4C_A794C.s': SPLAT_RODATA('D_800A6D4C_A794C').join('\n'),
      });
      expect(await sweep(mips(data))).toBe(2);
      expect(err.mock.calls.flat().join('\n')).toMatch(/VACUOUS on this tree: all 3 file\(s\) define no function/);
      expect(err.mock.calls.flat().join('\n')).toMatch(/Point --asm-dir at the tree of functions/);
      expect(out.mock.calls.flat().join('\n')).toMatch(
        /set asm \(nomap\): 0 function\(s\), 0 lifted; 3 file\(s\) define no function, not counted/,
      );
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('counts a Splat tree’s data files apart from its functions, and never lifts them', async () => {
    const { collect } = await import('../src/run/sweep-driver');
    const { REPO_ROOT } = await import('../src/config');
    const { setCounts } = await import('../src/run/sweep');
    const root = tree({
      'func_80000000.s': SPLAT_FN('func_80000000').join('\n'),
      'D_800A6D4C_A794C.s': SPLAT_RODATA('D_800A6D4C_A794C').join('\n'),
    });
    const recs = await collect(REPO_ROOT, mips(root));
    const data = recs.find((r) => r.id === 'asm:D_800A6D4C_A794C.s')!;
    expect(data).toMatchObject({ cls: 'no-function' });
    expect(data.src).toBeUndefined();
    expect(data.reason).toMatch(/defines no function \(/);
    expect(recs.find((r) => r.id === 'asm:func_80000000.s')!.cls).not.toBe('no-function');
    expect(setCounts(recs, 'nomap')[0]).toMatchObject({ functions: 1, noFunction: 1 });
  });

  it('counts a file of functions none named after it as an input-shape function, not as no function', async () => {
    // mp3's asm/2.0L/gu/mtxidentf.s holds `glabel guMtxIdentF`; a dtk unit's .s holds many `.fn`
    const { collect } = await import('../src/run/sweep-driver');
    const { REPO_ROOT } = await import('../src/config');
    const { setCounts } = await import('../src/run/sweep');
    const root = tree({
      'mtxidentf.s': SPLAT_FN('guMtxIdentF').join('\n'),
      'D_800A6D4C_A794C.s': SPLAT_RODATA('D_800A6D4C_A794C').join('\n'),
    });
    const recs = await collect(REPO_ROOT, mips(root));
    const misnamed = recs.find((r) => r.id === 'asm:mtxidentf.s#guMtxIdentF')!;
    expect(misnamed).toMatchObject({ cls: 'input-shape' });
    expect(misnamed.reason).toMatch(/defines function\(s\) guMtxIdentF, none named mtxidentf/);
    expect(setCounts(recs, 'nomap')[0]).toMatchObject({ functions: 1, noFunction: 1 });
  });

  it('counts each function of a file none of whose functions is named after it', async () => {
    // af's asm/jp/nonmatchings holds files of many glabels named otherwise
    const { collect } = await import('../src/run/sweep-driver');
    const { REPO_ROOT } = await import('../src/config');
    const { setCounts } = await import('../src/run/sweep');
    const root = tree({ 'many.s': [...SPLAT_FN('func_80000000'), ...SPLAT_FN('func_80000010')].join('\n') });
    const recs = await collect(REPO_ROOT, mips(root));
    expect(recs.map((r) => r.id)).toEqual(['asm:many.s#func_80000000', 'asm:many.s#func_80000010']);
    expect(setCounts(recs, 'nomap')[0]).toMatchObject({ functions: 2, noFunction: 0 });
  });

  // sa3's asm/non_matching/**/*.inc: a NONMATCH function body, instructions with no label at all
  const LABELLESS_BODY = '.syntax unified\n.text\n\tpush {r4, lr}\n\tmov r4, r0\n\tpop {r4}\n\tpop {r0}\n\tbx r0\n';

  it('counts a label-less function body as an input-shape function, and a tree of them is vacuous', async () => {
    const { collect } = await import('../src/run/sweep-driver');
    const { REPO_ROOT } = await import('../src/config');
    const { sweep, setCounts } = await import('../src/run/sweep');
    const agbcc = (asmDir: string): SweepOptions => ({ ...mips(asmDir), toolchain: 'agbcc' });
    const recs = await collect(REPO_ROOT, agbcc(tree({ 'EngineInit.inc': LABELLESS_BODY })));
    expect(recs[0]).toMatchObject({ id: 'asm:EngineInit.inc', cls: 'input-shape' });
    expect(recs[0].reason).toMatch(/holds instructions but no function label/);
    expect(setCounts(recs, 'nomap')[0]).toMatchObject({ functions: 1, noFunction: 0 });
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i++) {
      files[`EngineInit_${i}.inc`] = LABELLESS_BODY;
    }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await sweep(agbcc(tree(files)))).toBe(2);
      const said = err.mock.calls.flat().join('\n');
      expect(said).toMatch(/20 of 20 function\(s\) were refused as input-shape/);
      expect(said).not.toMatch(/define no function/);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('knows code from a text section of data words, header bytes or symbol aliases', async () => {
    const { holdsCode } = await import('../src/run/sweep-driver');
    expect(holdsCode(LABELLESS_BODY)).toBe(true);
    // af asm/jp/code/720F70.s: spimdisasm data words in .text
    expect(holdsCode('.section .text, "ax"\nnonmatching D_80\ndlabel D_80\n    /* 0 80 3400 */ .word 0x3400\n')).toBe(
      false,
    );
    // klonoa-eod's rom_header.s and thumb_aliases.s
    expect(holdsCode('.text\n@ GBA ROM Header\n_08000000:\n\t.byte 0x2E, 0x00\n')).toBe(false);
    expect(holdsCode('.text\n.thumb\n.global f\n.set f, 0x08016EEC | 1\n')).toBe(false);
    // no text section: Splat rodata
    expect(holdsCode(SPLAT_RODATA('D_80').join('\n'))).toBe(false);
  });

  it('measures a Splat subtree of two functions beside a hundred rodata files, and sends a dtk unit tree to --dtk', async () => {
    // mp3 asm/nonmatchings/overlays/meschk: 2 functions, 101 rodata D_*.s files
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const files: Record<string, string> = {
        'func_80000000.s': SPLAT_FN('func_80000000').join('\n'),
        'func_80000010.s': SPLAT_FN('func_80000010').join('\n'),
      };
      for (let i = 0; i < 101; i++) {
        files[`D_8010${i}.s`] = SPLAT_RODATA(`D_8010${i}`).join('\n');
      }
      expect(await sweep(mips(tree(files)))).not.toBe(2);
      expect(err.mock.calls.flat().join('\n')).not.toMatch(/VACUOUS/);
      expect(out.mock.calls.flat().join('\n')).toMatch(
        /set asm \(nomap\): 2 function\(s\).*101 file\(s\) define no function/,
      );
      err.mockClear();
      // `--asm-dir` over a dtk build/<ver>/asm: unit files of many `.fn`, none named after its file
      const unit = (fns: string[]) =>
        fns.map((f) => `.fn ${f}, global\n/* 0 0 4E 80 00 20 */\tblr\n.endfn ${f}\n`).join('\n');
      const dtk = tree({ 'abort_exit.s': unit(['exit', 'abort']), 'ctype.s': unit(['tolower']), 'data.s': '.data\n' });
      expect(await sweep({ ...mips(dtk), toolchain: 'mwcc_242_81' })).toBe(2);
      const said = err.mock.calls.flat().join('\n');
      expect(said).toMatch(/3 of 3 function\(s\) were refused as input-shape/);
      expect(said).toMatch(/swept with --dtk <project root>/);
      expect(said).not.toMatch(/Point --asm-dir at the tree of functions/);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });

  it('knows a function label in every format --asm-dir reads, and a data label from one', async () => {
    const { definesFunction } = await import('../src/run/sweep-driver');
    expect(definesFunction(SPLAT_FN('func_8000').join('\n'), 'func_8000')).toBe(true);
    expect(definesFunction(GNU_AS('a'), 'a')).toBe(true);
    expect(definesFunction('.thumb\n\tthumb_func_start sub_0802\nsub_0802: @ 0802\n', 'sub_0802')).toBe(true);
    expect(definesFunction('\tarm_func_start f\n', 'f')).toBe(true);
    expect(definesFunction('\t.ent f\n', 'f')).toBe(true);
    expect(definesFunction('f:\n\tbx lr\n', 'f')).toBe(true);
    expect(definesFunction('00000000 <f>:\n   0:\tblr\n', 'f')).toBe(true);
    // a data label, a name that only prefixes another, a mention that defines nothing
    expect(definesFunction(SPLAT_RODATA('D_80').join('\n'), 'D_80')).toBe(false);
    expect(definesFunction(SPLAT_FN('func_80001').join('\n'), 'func_8000')).toBe(false);
    expect(definesFunction('\tjal func_8000\n', 'func_8000')).toBe(false);
    expect(definesFunction(SPLAT_DATA.join('\n'), '471D0.data')).toBe(false);
    // a regex metacharacter in a file's name is a literal
    expect(definesFunction('glabel a.b\n', 'a.b')).toBe(true);
    expect(definesFunction('glabel axb\n', 'a.b')).toBe(false);
  });

  it('keeps a no-function file out of the population, and is vacuous only when every file is one', async () => {
    const { vacuity } = await import('../src/run/sweep');
    const r = (id: string, cls: SweepRecord['cls']): SweepRecord => ({ id, mapMode: 'nomap', cls, reason: 'x' });
    const data = Array.from({ length: 101 }, (_, i) => r(`asm:D_${i}.s`, 'no-function'));
    expect(vacuity([r('asm:a', 'lifted'), r('asm:b', 'decline'), ...data], 'nomap')).toBeUndefined();
    expect(vacuity(data, 'nomap')).toMatch(/^all 101 file\(s\) define no function/);
  });

  it('reads one tree at a time, over the measured records of one map mode', async () => {
    const { vacuity } = await import('../src/run/sweep');
    const r = (id: string, cls: SweepRecord['cls'], mapMode = 'nomap'): SweepRecord => ({ id, mapMode, cls });
    // nothing a decompiler answered, over a population: throws and structural refusals in any mix
    expect(vacuity([r('asm:a', 'threw'), r('asm:b', 'threw')], 'nomap')).toMatch(
      /^none of 2 function\(s\) was lifted or declined by a decompiler \(2 threw/,
    );
    expect(vacuity([r('dtk:u:a', 'unsplit'), r('dtk:u:b', 'unit-compiler-unknown')], 'nomap')).toMatch(
      /^none of 2 function\(s\) was lifted or declined by a decompiler \(0 threw/,
    );
    // a DECLINE is an answer: `--only fcund` selects one row per toolchain, every one declined, and a
    // round watching its declined targets' reasons move reads exactly that selection
    expect(vacuity([r('fcund:ido7.1', 'decline'), r('fcund:mwcc_242_81', 'decline')], 'nomap')).toBeUndefined();
    expect(vacuity([r('asm:a', 'decline'), r('asm:b', 'threw')], 'nomap')).toBeUndefined();
    // ONE function that threw is a question about that function, and the throw is its answer
    expect(vacuity([r('kleod:f:agbcc', 'threw')], 'nomap')).toBeUndefined();
    // a record nothing lifted is the unmeasured refusal's, so --allow-unmeasured keeps its meaning
    // beside records that were measured…
    const unmeasuredRec: SweepRecord = { id: 'x:a:agbcc', mapMode: 'nomap', skipped: 'toolchain', cls: 'unmeasured' };
    expect(vacuity([unmeasuredRec, r('x:b:agbcc', 'lifted')], 'nomap')).toBeUndefined();
    // …and a sweep in which EVERY record was unmeasured lifted nothing, whatever that flag says
    expect(vacuity([unmeasuredRec], 'nomap')).toMatch(/^all 1 function\(s\) were unmeasured/);
    expect(vacuity([{ id: 'x:a:agbcc', mapMode: 'nomap', skipped: 'build' }], 'nomap')).toMatch(/were unmeasured/);
    // a refused compiler counts as structural, like a refused input
    const refused = Array.from({ length: 20 }, (_, i) => r(`dtk:u:f${i}`, 'unit-compiler-unknown'));
    expect(vacuity(refused, 'nomap')).toMatch(/^20 of 20 function\(s\) were refused as unit-compiler-unknown/);
    expect(vacuity([...refused.slice(1), r('dtk:u:g', 'lifted')], 'nomap')).toMatch(/19 of 20/);
    expect(vacuity([...refused.slice(2), r('dtk:u:g', 'lifted'), r('dtk:u:h', 'lifted')], 'nomap')).toBeUndefined();
    // the other map mode's records are not this one's
    expect(
      vacuity([r('asm:a', 'decline'), r('asm:b', 'decline'), r('asm:a', 'lifted', 'harness')], 'harness'),
    ).toBeUndefined();
    // an old --json side carries no class and says nothing
    expect(
      vacuity(
        [
          { id: 'asm:a', mapMode: 'nomap', diag: 1 },
          { id: 'asm:b', mapMode: 'nomap', diag: 1 },
        ],
        'nomap',
      ),
    ).toBeUndefined();
  });

  it('counts per population, and names the base beside this tree', async () => {
    const { setCountLines } = await import('../src/run/sweep');
    const head: SweepRecord[] = [
      { id: 'kleod:f:agbcc', mapMode: 'harness', cls: 'lifted' },
      { id: 'kleod:g:agbcc', mapMode: 'harness', cls: 'decline' },
      { id: 'kleod:g:agbcc', mapMode: 'nomap', cls: 'decline' },
      { id: 'sa3:h:agbcc', mapMode: 'harness', cls: 'lifted' },
    ];
    const base: SweepRecord[] = [{ id: 'kleod:f:agbcc', mapMode: 'harness', cls: 'decline' }];
    expect(setCountLines(head, base, 'harness')).toEqual([
      'asmlift: [sweep] set kleod (harness): 2 function(s), lifted 0 on the base, 1 here; not lifted here: decline 1',
      'asmlift: [sweep] set sa3 (harness): 1 function(s), lifted 0 on the base, 1 here',
    ]);
    // a base an older tree's --json wrote carries no cls: its lifted count is unknown, not 0
    expect(setCountLines(head, [{ id: 'kleod:f:agbcc', mapMode: 'harness', diag: 0 }], 'harness')[0]).toBe(
      'asmlift: [sweep] set kleod (harness): 2 function(s), lifted unknown (its records carry no cls) on the base, 1 here; not lifted here: decline 1',
    );
  });

  it('exits 2 when every record was unmeasured, even under --allow-unmeasured', async () => {
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const root = processScratchDir('sweep-all-unmeasured-');
      const side = (name: string): string => {
        const f = join(root, name);
        const recs: SweepRecord[] = ['f', 'g'].map((s) => ({
          id: `dtk:main/u:${s}`,
          mapMode: 'nomap',
          skipped: 'toolchain',
          cls: 'unmeasured',
        }));
        writeFileSync(f, JSON.stringify(recs));
        return f;
      };
      const opts = { tiers: [], mapModes: ['nomap'], compare: [side('a.json'), side('b.json')] } as SweepOptions;
      expect(await sweep(opts)).toBe(2);
      expect(await sweep({ ...opts, allowUnmeasured: true })).toBe(2);
      expect(err.mock.calls.flat().join('\n')).toMatch(/VACUOUS on this tree: all 2 function\(s\) were unmeasured/);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });
});

describe('a --compare side written before records carried cls', () => {
  // `--json` in both trees, then `--compare`, is the recommended split, and the base tree is often
  // one that predates `cls`/`reason`: every record moved `cls - -> lifted`, 6,786 of 6,786.
  const old = (id: string, src: string): SweepRecord => ({
    id,
    mapMode: 'nomap',
    asm: 'a',
    opts: 'o',
    src,
    len: 1,
    diag: 0,
    marks: 0,
  });
  const cur = (id: string, src: string, cls: SweepRecord['cls'], reason?: string): SweepRecord => ({
    ...old(id, src),
    cls,
    ...(reason !== undefined ? { reason } : {}),
  });

  it('compares cls and reason only where both records carry them', () => {
    const d = compareSweeps(
      [old('p:f:t', 's'), old('p:g:t', 's')],
      [cur('p:f:t', 's', 'lifted'), cur('p:g:t', 't', 'decline', 'x')],
    );
    expect(d.same).toBe(1);
    expect(d.moved).toEqual([{ id: 'p:g:t', mapMode: 'nomap', fields: [{ field: 'src', from: 's', to: 't' }] }]);
  });

  it('exits 0 over an old base that equals the head, and still refuses a vacuous head it equals', async () => {
    const { sweep } = await import('../src/run/sweep');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const root = processScratchDir('sweep-old-json-');
      const write = (name: string, recs: SweepRecord[]): string => {
        writeFileSync(join(root, name), JSON.stringify(recs));
        return join(root, name);
      };
      const cmp = (a: string, b: string) => ({ tiers: [], mapModes: ['nomap'], compare: [a, b] }) as SweepOptions;
      const base = write('base.json', [old('p:f:t', 's'), old('p:g:t', 's')]);
      expect(
        await sweep(cmp(base, write('head.json', [cur('p:f:t', 's', 'lifted'), cur('p:g:t', 's', 'decline', 'x')]))),
      ).toBe(0);
      expect(err.mock.calls.flat().join('\n')).toMatch(/the base tree's records carry no cls/);
      expect(out.mock.calls.flat().join('\n')).toMatch(/0 record\(s\) moved, 0 base-only, 0 head-only, 2 identical/);
      // nothing moved, so the old base was exactly as vacuous as the head
      const shape = 'cannot lift: input looks like GNU-as assembly text';
      const vac = write('vac.json', [cur('p:f:t', 's', 'input-shape', shape), cur('p:g:t', 's', 'input-shape', shape)]);
      expect(await sweep(cmp(base, vac))).toBe(2);
      expect(err.mock.calls.flat().join('\n')).toMatch(/VACUOUS on this tree: 2 of 2/);
    } finally {
      err.mockRestore();
      out.mockRestore();
    }
  });
});
