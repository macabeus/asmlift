// `pnpm bench gates` (src/run/gate-census.ts) is the supported way to take a gate table's refusal
// census. What can go wrong here is not the arithmetic — `tallying()` owns the counting and
// `packages/core/test/gate-tally.test.ts` pins it — it is the SEAM: the census counts nothing
// unless the wrapped tables are the ones the pass actually consults, and a swap that is not undone
// leaves the rest of the process counting into a stale wrapper.
//
// So this asserts the seam and the undo on a hand-built tree, with no toolchain: the CI mirror gate
// (`vitest run apps/benchmark/test`) runs where no compiler is available, so the enumeration itself
// is not what is exercised here.
import { FRAME_OBJECT_AUDIT } from '@asmlift/core/frontend/frame-objects';
import { GATE_TABLES } from '@asmlift/core/gate-registry';
import { parse } from '@asmlift/core/ir/parse';
import { T } from '@asmlift/core/ir/types';
import type { Expr, SFn, Stmt } from '@asmlift/core/l3/ast';
import { tallying } from '@asmlift/core/l3/gates';
import { decompile } from '@asmlift/core/pipeline';
import { emptyScaleRecord } from '@asmlift/core/raise/extscale';
import { PRE_RECOVERY_PASSES } from '@asmlift/core/raise/pre-recovery';
import { PRE_STRUCTURE_FOLDS } from '@asmlift/core/raise/pre-structure';
import { PRE_RESPELL_VARIATIONS } from '@asmlift/core/rank-variations';
import { ARMV4T_AGBCC, PPC_MWCC, type TargetDescription } from '@asmlift/core/target';
import { describe, expect, it } from 'vitest';

import { CENSUSABLE_PASSES, PASSES, censusablePasses, gateCensus } from '../src/run/gate-census';

const v = (name: string): Expr => ({ k: 'var', name });
const c = (value: number): Expr => ({ k: 'const', value });

/** An `if` with an EMPTY arm, followed by a store — the shape `UNMERGE_SITE_GATES`' `empty-arm`
 *  rule refuses, chosen because it is the census's own top row on the agbcc synthetic tier. */
const emptyArmSite = (): SFn => ({
  name: 'f',
  params: [],
  locals: [{ name: 'p', type: T.s(32) }],
  globals: [],
  retType: T.void(),
  body: [
    { k: 'if', cond: v('cond'), then: [], else: [{ k: 'assign', name: 'p', value: c(1) }] },
    { k: 'store', lval: { k: 'index', base: v('p'), idx: c(0), width: 2, signed: false }, value: c(3) },
  ] as Stmt[],
});

const unmergeVariation = () => PRE_RESPELL_VARIATIONS.find((p) => p.name === 'unmerge')!;

describe('the gate census seam', () => {
  it('names the censusable passes', () => {
    // Not a count for its own sake: `run/gate-census.ts`'s header says which tabled passes have a
    // caller-side seam and what an entry costs, so a further entry has to re-open that paragraph
    // rather than arrive silently.
    expect(CENSUSABLE_PASSES).toEqual([
      'unmerge',
      'case-end-goto',
      'preincr',
      'arm-reread',
      'shared-value',
      'truncload',
      'displaced',
      'paramwidth',
      'offsetnames',
      'latchfold',
      'trampoline',
      'unthread',
      'reroll',
      'unpre',
      'member-arrays',
      'member-walks',
      'narrowlocal',
      'frame-objects',
    ]);
  });

  it("takes each pass's tables from the gate registry's census seats, in the driver's order", () => {
    // The registry (packages/core/src/gate-registry.ts) is the one list the contract test also
    // iterates, so a table seated there is censused here and nowhere is it typed twice.
    const seats = GATE_TABLES.flatMap((t) => (t.census ? [[t.census.pass, t.census.table, t.table] as const] : []));
    for (const [id, pass] of Object.entries(PASSES)) {
      const fromRegistry = seats.filter(([p]) => p === id);
      expect(pass.tables.map(([label]) => label).sort(), id).toEqual(fromRegistry.map(([, label]) => label).sort());
      for (const [label, table] of pass.tables) {
        expect(table, `${id}/${label}`).toBe(fromRegistry.find(([, l]) => l === label)![2]);
      }
    }
    expect(new Set(seats.map(([p]) => p))).toEqual(new Set(CENSUSABLE_PASSES));
  });

  it('refuses a registry seat with no driver, and a driver whose labels are not its seats', () => {
    // `PASSES` is built by this check when the module loads, so a mismatch in the real registry
    // throws before any test here runs. These hand it the two bad shapes directly.
    const table = GATE_TABLES.find((t) => t.name === 'UNPRE_GATES')!;
    const install = () => () => {};
    expect(() =>
      censusablePasses([{ ...table, census: { pass: 'no-such-pass', table: 'unpre' } }], {
        unpre: { tables: ['unpre'], install },
      }),
    ).toThrow(/UNPRE_GATES in census pass 'no-such-pass', which has no driver/);
    expect(() => censusablePasses([table], { unpre: { tables: ['unpre', 'extra'], install } })).toThrow(
      /census pass 'unpre' reads tables \[unpre, extra\] but gate-registry seats \[unpre\]/,
    );
    expect(() => censusablePasses([], { unpre: { tables: ['unpre'], install } })).toThrow(/seats \[\]/);
    expect(Object.keys(censusablePasses([table], { unpre: { tables: ['unpre'], install } }))).toEqual(['unpre']);
  });

  it.each(['member-arrays', 'narrowlocal'])(
    'swaps the %s pre-recovery entry and the undo restores it exactly',
    (id) => {
      const entry = () => PRE_RECOVERY_PASSES.find((p) => p.id === id)!;
      const pass = PASSES[id];
      const wrapped = pass.tables.map(([, t]) => tallying(t));
      const before = entry().run;
      const uninstall = pass.install(wrapped.map((w) => w.gates));
      expect(entry().run).not.toBe(before);
      uninstall();
      expect(entry().run).toBe(before);
    },
  );

  it('declares the five tables `UnmergeGates` names, in its order', () => {
    expect(PASSES.unmerge.tables.map(([name]) => name)).toEqual(['site', 'arm', 'value', 'rung', 'totality']);
  });

  it('routes the pass through the WRAPPED tables, and the undo restores the entry exactly', () => {
    const pass = PASSES.unmerge;
    const wrapped = pass.tables.map(([, t]) => tallying(t));
    const before = unmergeVariation().apply;
    const uninstall = pass.install(wrapped.map((w) => w.gates));
    expect(unmergeVariation().apply).not.toBe(before);

    // The swapped entry IS what a census counts through: one refusing tree, one count.
    unmergeVariation().apply(emptyArmSite());
    expect(wrapped[0].refusals()).toEqual([['empty-arm', 1]]);

    uninstall();
    expect(unmergeVariation().apply).toBe(before);

    // …and nothing counts afterwards, which is what makes a second census in one process readable.
    unmergeVariation().apply(emptyArmSite());
    expect(wrapped[0].refusals()).toEqual([['empty-arm', 1]]);
  });

  it('routes the branch fold through the WRAPPED re-read table, and the undo restores the entry', () => {
    // A site `read-behind-effect` refuses on agbcc: the arm reads the second test's load after a
    // call. Parsed IR, so no toolchain — the same reason as the unmerge case above.
    const site = () =>
      parse(
        'fn f {\n^bb0(%0: u8*, %1: s32):\n  %2: s32 = const {value=0}\n  %3: u32 = icmp_ne %1, %2\n' +
          '  cond_br %3, ^bb1(), ^bb2()\n^bb1():\n  %4: u8 = load %0 {off=1, width=1, signed=false}\n' +
          '  %5: s32 = const {value=127}\n  %6: u32 = icmp_eq %4, %5\n  cond_br %6, ^bb3(), ^bb2()\n' +
          '^bb2():\n  ret\n^bb3():\n  %7: s32 = call {target="fnB"}\n  store %0, %4 {off=2, width=1}\n  ret\n}\n',
      );
    const entry = () => PRE_RECOVERY_PASSES.find((p) => p.id === 'branch-shortcircuit')!;
    const run = (target: TargetDescription) =>
      entry().run(site(), undefined, {}, target, {
        mergeShapes: new Map(),
        poolOrder: { entryParams: new Set(), afterPoolLoad: new Set() },
        scales: emptyScaleRecord(),
      });
    const pass = PASSES['arm-reread'];
    const wrapped = pass.tables.map(([, t]) => tallying(t));
    const before = entry().run;
    const uninstall = pass.install(wrapped.map((w) => w.gates));
    expect(entry().run).not.toBe(before);
    expect(run(ARMV4T_AGBCC)).toBe(false);
    expect(wrapped[0].refusals()).toEqual([['read-behind-effect', 1]]);
    // …and the wrapper keeps the TARGET the entry reads: on mwcc a local is one load, so it folds.
    expect(run(PPC_MWCC)).toBe(true);
    expect(wrapped[0].refusals()).toEqual([['read-behind-effect', 1]]);
    uninstall();
    expect(entry().run).toBe(before);
    run(ARMV4T_AGBCC);
    expect(wrapped[0].refusals()).toEqual([['read-behind-effect', 1]]);
  });

  it('routes the peeled-test re-roll through the WRAPPED table, and the undo restores the entry', () => {
    // A loop whose entry tests t[0] and whose latch tests t[i] — and also bumps a counter, which the
    // entry ran too: `latch-runs-more`.
    const site = () =>
      parse(
        'fn f {\n^bb0(%0: u8*, %1: s32, %2: s32*):\n  %3: s32 = const {value=0}\n' +
          '  %4: s32 = load %0 {off=0, signed=false, width=1}\n  %5: s32 = const {value=7}\n' +
          '  store %2, %3 {off=0, width=4}\n  %6: u32 = icmp_eq %4, %5\n  cond_br %6, ^bb3(), ^bb1(%3)\n' +
          '^bb1(%7: s32):\n  %8: s32 = const {value=1}\n  %9: s32 = add %7, %8\n  %10: u32 = icmp_slt %9, %1\n' +
          '  cond_br %10, ^bb2(), ^bb3()\n^bb2():\n  store %2, %9 {off=0, width=4}\n  %11: u8* = add %9, %0\n' +
          '  %12: s32 = load %11 {off=0, signed=false, width=1}\n  %13: u32 = icmp_eq %12, %5\n' +
          '  cond_br %13, ^bb3(), ^bb1(%9)\n^bb3():\n  ret\n}\n',
      );
    const entry = () => PRE_STRUCTURE_FOLDS.find((f) => f.id === 'reroll')!;
    const pass = PASSES.reroll;
    const wrapped = pass.tables.map(([, t]) => tallying(t));
    const before = entry().run;
    const uninstall = pass.install(wrapped.map((w) => w.gates));
    expect(entry().run).not.toBe(before);
    expect(entry().run(site())).toBe(0);
    expect(wrapped[0].refusals()).toEqual([['latch-runs-more', 1]]);
    uninstall();
    expect(entry().run).toBe(before);
    entry().run(site());
    expect(wrapped[0].refusals()).toEqual([['latch-runs-more', 1]]);
  });

  it('routes the parameter-width pass through the WRAPPED table, and the undo restores the entry', () => {
    // `void f(s16 d, s32 *out)` whose raw register is read beside its extension: `raw-reader`.
    const site = () =>
      parse(
        'fn f {\n^bb0(%0: unk32, %1: s32*):\n  %2: unk32 = sext %0 {width=16}\n' +
          '  store %1, %2 {off=0, width=4}\n  store %1, %0 {off=4, width=4}\n  ret\n}\n',
      );
    const entry = () => PRE_RECOVERY_PASSES.find((p) => p.id === 'paramwidth')!;
    const run = () =>
      entry().run(site(), undefined, {}, ARMV4T_AGBCC, {
        mergeShapes: new Map(),
        poolOrder: { entryParams: new Set(), afterPoolLoad: new Set() },
        scales: emptyScaleRecord(),
      });
    const pass = PASSES.paramwidth;
    const wrapped = pass.tables.map(([, t]) => tallying(t));
    const before = entry().run;
    const uninstall = pass.install(wrapped.map((w) => w.gates));
    expect(entry().run).not.toBe(before);
    expect(run()).toBe(0);
    expect(wrapped[0].refusals()).toEqual([['raw-reader', 1]]);
    uninstall();
    expect(entry().run).toBe(before);
    run();
    expect(wrapped[0].refusals()).toEqual([['raw-reader', 1]]);
  });

  it('routes the Thumb lift through the WRAPPED escape table, and the undo restores the record', () => {
    // agbcc's `u8 buf[12]; buf[0] = x; garr(buf); use2(buf[0]);`: `garr` may write the eight bytes
    // no declaration covers. Lifted from asm text, which needs no toolchain.
    const arrf =
      'arrf:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0xc\n\tmov\tr1, sp\n\tstrb\tr0, [r1]\n\tmov\tr0, sp\n\tbl\tgarr\n' +
      '\tmov\tr0, sp\n\tldrb\tr0, [r0]\n\tbl\tuse2\n\tadd\tsp, sp, #0xc\n\tpop\t{r0}\n\tbx\tr0\n';
    const lift = () =>
      expect(() =>
        decompile('arrf', arrf, ARMV4T_AGBCC, { prototypes: { garr: { params: 1 }, use2: { params: 1 } } }),
      ).toThrow(/nothing bounds the captured object's extent/);
    const pass = PASSES['frame-objects'];
    const wrapped = pass.tables.map(([, t]) => tallying(t));
    const before = FRAME_OBJECT_AUDIT.run;
    const uninstall = pass.install(wrapped.map((w) => w.gates));
    expect(FRAME_OBJECT_AUDIT.run).not.toBe(before);
    lift();
    expect(wrapped[0].refusals()).toEqual([['reaches-an-unaccounted-word', 1]]);
    uninstall();
    expect(FRAME_OBJECT_AUDIT.run).toBe(before);
    lift();
    expect(wrapped[0].refusals()).toEqual([['reaches-an-unaccounted-word', 1]]);
  });

  it('refuses a pass it cannot reach, rather than censusing zero', () => {
    // `raise/retsink.ts` takes its table as a parameter and is NOT censusable: its caller is a
    // static import in `pipeline.ts`. The distinction this refusal draws is the whole list of drivers.
    expect(gateCensus({ pass: 'retsink' })).toBe(2);
  });
});
