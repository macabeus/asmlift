// UNIT tests for `forPlanAt`'s rule tables (structure.ts, THE LOOP AS A `for`; the tables are loop-gates.ts): `FOR_PLAN_GATES`,
// `FOR_PLAN_IV_GATES` and `FOR_BOUND_GATES`. Each SOUND gate the suite does not already guard
// elsewhere is dropped here and the pass re-run on a fixture it refuses: the `for` then lifts and is
// wrong — the trace oracle (`irAgreement`) disagrees with the IR, a contract fails, or, where the
// oracle cannot judge (a division, a load from a parameter's address, a call that may write a global,
// a bound at INT_MAX or UINT_MAX it never draws), the emitted C shows the wrong reading. Every fixture
// is `for-derived-iv.test.ts`'s strength-reduced loop with one part changed, so the default
// structuring declines it with the loop-exit refusal; `/for-continue` (`spellCountedLoopsFor`) asks
// every loop's `for`. Each runs raise's derived-param fold first, as the pipeline does, so its header
// carries the IV alone, or the IV and a stride the fold leaves (A SIBLING'S STRIDE, below); the
// fold's own refusals are unpre.test.ts's.
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { assertLocalsWritten } from '../src/contracts';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { type Gate, tallying, without } from '../src/l3/gates';
import { recoverTypes } from '../src/raise/recover';
import { recomputeDerivedParams } from '../src/raise/unpre';
import {
  FOR_BOUND_GATES,
  FOR_PLAN_GATES,
  FOR_PLAN_IV_GATES,
  type StructureHooks,
  structure,
} from '../src/structure/structure';
import { irAgreement } from './helpers';

const SEEDS = Array.from({ length: 500 }, (_, i) => i + 1);

/** The hooks that drop gate `id` from whichever table holds it. */
const dropping = (id: string): StructureHooks => {
  const has = <C>(t: readonly Gate<C>[]) => t.some((g) => g.id === id);
  return has(FOR_PLAN_GATES)
    ? { forPlanGates: without(FOR_PLAN_GATES, id) }
    : has(FOR_BOUND_GATES)
      ? { forBoundGates: without(FOR_BOUND_GATES, id) }
      : { forPlanIvGates: without(FOR_PLAN_IV_GATES, id) };
};

// The fixtures are held at the loop-exit refusal, so no run asks the case body's exit flag
// (`exitRungs`, case-exit-flag.test.ts), which spells that exit.
const lift = (ir: string, hooks: StructureHooks = {}) => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  recomputeDerivedParams(fn);
  const sfn = structure(fn, { spellCountedLoopsFor: true }, { exitRungs: false, ...hooks });
  return { sfn, src: cBackend.emit(sfn), agreement: irAgreement(ir, sfn, SEEDS) };
};

const LOOP_EXIT = /leaves its switch for a loop exit/;

/** `for-derived-iv.test.ts`'s `srFor`: guard `hi < lo`, a pure preheader #16, the header's `(i, i +
 *  3)`, arms that `continue` to the latch #11 or call and leave to #12, the latch's `(i + 1, (i + 1)
 *  + 3)`, and a loop after the exit. */
const srFor = ({
  guard = '%4: u32 = icmp_slt %1, %0',
  entryDerived = '%2: s32 = add %0, %3',
  backDerived = '%38: s32 = add %36, %3',
  test = '%37: u32 = icmp_slt %1, %36',
  pre = '%80: s32 = const {value=1}',
} = {}) => `fn srfor {
^bb0(%0: s32, %1: s32):
  %3: s32 = const {value=3}
  ${entryDerived}
  ${guard}
  cond_br %4, ^bb12(), ^bb16()
^bb16():
  ${pre}
  br ^bb1(%0, %2)
^bb1(%5: s32, %6: s32):
  %7: s32 = call %6 {target="f"}
  %8: s32 = const {value=2}
  %9: u32 = icmp_sge %7, %8
  cond_br %9, ^bb11(), ^bb2()
^bb2():
  %10: s32 = call %6 {target="id"}
  switch_br %10, ^bb3(), ^bb5(), ^bb7(), ^bb7(), ^bb11(), ^bb11(), ^bb9(), ^bb11() {cases=[0;1;2;3;4;5;6]}
^bb3():
  %13: s32 = call %5 {target="u"}
  %14: s32 = const {value=1}
  %15: u32 = icmp_eq %13, %14
  cond_br %15, ^bb11(), ^bb7()
^bb5():
  %20: s32 = call %5 {target="v"}
  %21: s32 = const {value=3}
  %22: u32 = icmp_slt %20, %21
  cond_br %22, ^bb11(), ^bb6()
^bb6():
  %23: s32 = const {value=5}
  %24: s32 = call %23 {target="k"}
  br ^bb12()
^bb7():
  %25: s32 = call %5 {target="x"}
  %26: s32 = const {value=4}
  %27: u32 = icmp_sge %25, %26
  cond_br %27, ^bb11(), ^bb8()
^bb8():
  %28: s32 = call %80 {target="set"}
  %30: s32 = call %5 {target="k"}
  br ^bb12()
^bb9():
  %31: s32 = call %5 {target="x"}
  %32: s32 = const {value=0}
  %33: u32 = icmp_slt %31, %32
  cond_br %33, ^bb11(), ^bb10()
^bb10():
  %34: s32 = call %5 {target="k"}
  br ^bb12()
^bb11():
  %35: s32 = const {value=1}
  %36: s32 = add %5, %35
  ${backDerived}
  ${test}
  cond_br %37, ^bb12(), ^bb1(%36, %38)
^bb12():
  %70: s32 = const {value=0}
  br ^bb13(%70)
^bb13(%71: s32):
  %72: s32 = call %71 {target="post"}
  %73: s32 = const {value=1}
  %74: s32 = add %71, %73
  %75: u32 = icmp_slt %74, %1
  cond_br %75, ^bb13(%74), ^bb14()
^bb14():
  ret
}`;

/** The full tables decline `ir` with the loop-exit refusal, and dropping `id` lifts it. */
const refusedOnlyBy = (id: string, ir: string) => {
  expect(() => lift(ir)).toThrow(LOOP_EXIT);
  return lift(ir, dropping(id));
};

test('without preheader-params the value the guard hands the preheader is read unset', () => {
  // the guard hands the preheader `hi + 1`, which the `for`'s statements ahead of it never write
  const ir = srFor({ pre: '' })
    .replace(
      'cond_br %4, ^bb12(), ^bb16()',
      '%95: s32 = const {value=1}\n  %96: s32 = add %1, %95\n  cond_br %4, ^bb12(), ^bb16(%96)',
    )
    .replace('^bb16():', '^bb16(%80: s32):');
  const r = refusedOnlyBy('preheader-params', ir);
  // the trace oracle reads an unset local as matching anything, so the contract is the witness
  expect(() => assertLocalsWritten(r.sfn)).toThrow(/read but never assigned/);
});

test('without preheader-traps a division runs ahead of the loop the guard skipped', () => {
  // `hi / lo` in the preheader: the `for` runs it ahead of its first test, so also where `hi < lo`
  // skipped the loop (lo == 0 there divides by zero). The oracle skips a trapping seed, so the C is
  // the witness.
  const r = refusedOnlyBy('preheader-traps', srFor({ pre: '%80: s32 = sdiv %1, %0' }));
  expect(r.src).toMatch(/= a1 \/ a0;\n\s*for \(/);
});

/** `ir` (an `srFor`) with an exit that takes one param: the guard hands it `entry` (a value of bb0;
 *  none where the loop has no guard), every arm `i`, and the latch `latchArg`; the code after the
 *  loop calls `exitv` on it. */
const withExitParam = (ir: string, entry: string | null, latchArg: string) =>
  (entry === null ? ir : ir.replace('cond_br %4, ^bb12(), ^bb16()', `cond_br %4, ^bb12(${entry}), ^bb16()`))
    .replace(/br \^bb12\(\)/g, 'br ^bb12(%5)')
    .replace('cond_br %37, ^bb12(), ^bb1(%36, %38)', `cond_br %37, ^bb12(${latchArg}), ^bb1(%36, %38)`)
    .replace(
      '^bb12():\n  %70: s32 = const {value=0}',
      '^bb12(%60: s32):\n  %61: s32 = call %60 {target="exitv"}\n  %70: s32 = const {value=0}',
    );

test('without exit-copy the value the test edges hand the exit is never written', () => {
  // the guard hands the exit 7 and the latch `i + 1`: the `for` leaves by its test, and neither
  // edge's copy is one its init or update makes
  const ir = withExitParam(srFor({ guard: '%90: s32 = const {value=7}\n  %4: u32 = icmp_slt %1, %0' }), '%90', '%36');
  expect(refusedOnlyBy('exit-copy', ir).agreement.disagree).toBeGreaterThan(0);
});

test('without exit-name-rewritten the exit reads the IV past its update', () => {
  // `for (i = 0; i < 40; i++) { last = i; .. } exitv(last);` with no guard (the first test folds):
  // every edge hands the exit `i`, under the IV's name, and the latch hands it from before the
  // update, which the `for` runs ahead of its test
  const guardless = srFor({
    guard: '%39: s32 = const {value=40}\n  %80: s32 = const {value=1}',
    entryDerived: '%91: s32 = const {value=0}\n  %2: s32 = add %91, %3',
    test: '%37: u32 = icmp_slt %39, %36',
  }).replace(
    'cond_br %4, ^bb12(), ^bb16()\n^bb16():\n  %80: s32 = const {value=1}\n  br ^bb1(%0, %2)',
    'br ^bb1(%91, %2)',
  );
  expect(guardless).not.toContain('bb16');
  const r = refusedOnlyBy('exit-name-rewritten', withExitParam(guardless, null, '%5'));
  expect(r.agreement.disagree).toBeGreaterThan(0);
});

test('without latch-effect a call in the latch never runs', () => {
  const ir = srFor().replace(
    '%35: s32 = const {value=1}\n',
    '%35: s32 = const {value=1}\n  %39: s32 = call %5 {target="tick"}\n',
  );
  expect(refusedOnlyBy('latch-effect', ir).agreement.disagree).toBeGreaterThan(0);
});

test('without test-reads-update the test reads the updated IV where the asm read the old', () => {
  // the latch tests `hi < i`, the IV before its update: the `for` tests after it
  const r = refusedOnlyBy('test-reads-update', srFor({ test: '%37: u32 = icmp_slt %1, %5' }));
  expect(r.agreement.disagree).toBeGreaterThan(0);
});

test('without entry-test-differs a guard other than the test is dropped', () => {
  // the guard `hi < lo + 3` is not the test `hi < i + 1` on the entry values
  const r = refusedOnlyBy('entry-test-differs', srFor({ guard: '%4: u32 = icmp_slt %1, %2' }));
  expect(r.agreement.disagree).toBeGreaterThan(0);
});

test('a latch param every way in writes is a name the update reads, under `/for-continue` too', () => {
  // A JOIN AT THE LATCH (structure.ts): each arm hands the latch the IV as `%50` on its way in, the
  // update reads `%50`, and the `for` reads it by the name the arms write
  const lp = srFor()
    .replace('^bb11():', '^bb11(%50: s32):')
    .replace(/\^bb11\(\)/g, '^bb11(%5)')
    .replace('%36: s32 = add %5, %35', '%36: s32 = add %50, %35');
  const r = lift(lp);
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('the heuristic and defensive rules admit nothing wrong when dropped on these fixtures', () => {
  // `test-reads-body`: a test that reads the header's call `f(i)` has no value on entry, so the guard
  // is not that test there and `entry-test-differs` refuses it
  const tb = srFor({ test: '%37: u32 = icmp_slt %1, %7' }).replace(
    '%7: s32 = call %6 {target="f"}',
    '%7: s32 = call %5 {target="f"}',
  );
  const iv = tallying(FOR_PLAN_IV_GATES);
  expect(() =>
    lift(tb, { forPlanGates: without(FOR_PLAN_GATES, 'test-reads-body'), forPlanIvGates: iv.gates }),
  ).toThrow(LOOP_EXIT);
  expect(iv.refusals().map(([id]) => id)).toContain('entry-test-differs');
});

// THE LATCH TEST AS ITS BOUND (structure.ts `boundReadings`): IDO's latch tests `i + 1 != hi + 1`
// (here the `==` that leaves) beside a guard `hi < lo`, and `i + 1 != hi` beside `!(lo < hi)`. The
// guard is no `!=`, so the latch's own test differs from it at entry; the `for` reads the test as the
// guard's compare, which the guard proves exact by induction.
const IDO_LE = '%39: s32 = add %1, %35\n  %37: u32 = icmp_eq %39, %36';

test("IDO's `i + 1 != hi + 1` under a signed guard reads as `hi >= i`, in the guard's orientation", () => {
  const r = lift(srFor({ test: IDO_LE }));
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('`i + 1 != hi` under the guard `!(lo < hi)` reads as `i < hi`', () => {
  const r = lift(srFor({ guard: '%4: u32 = icmp_sge %0, %1', test: '%37: u32 = icmp_eq %1, %36' }));
  expect(r.src).toMatch(/for \(v0 = a0; v0 < a1; v0 = v0 \+ 1\)/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

const UNSIGNED_LE = srFor({ guard: '%4: u32 = icmp_ult %1, %0', test: IDO_LE });

test('the `+ 1` bound under an UNSIGNED guard stays refused: at `hi == UINT_MAX` C would never leave', () => {
  expect(() => lift(UNSIGNED_LE)).toThrow(LOOP_EXIT);
});

test('without bound-plus-one-unsigned an unsigned `+ 1` bound reads as `<=`', () => {
  // the oracle draws no `hi == UINT_MAX`, the one input where the two differ, so the C is the witness
  const r = refusedOnlyBy('bound-plus-one-unsigned', UNSIGNED_LE);
  expect(r.src).toMatch(/for \(v0 = a0; [^;]*a1[^;]* >= [^;]*v0[^;]*; v0 = v0 \+ 1\)/);
});

// The `unsigned` signedness variation declares the counter `u32` under the same signed guard and
// test: the source `u32 i; if (lo <= hi) do .. while (++i != (u32)hi + 1)` compiles to these bytes.
const U32_COUNTER = srFor({ test: IDO_LE })
  .replace('^bb0(%0: s32, %1: s32):', '^bb0(%0: u32, %1: s32):')
  .replace('^bb1(%5: s32, %6: s32):', '^bb1(%5: u32, %6: s32):')
  .replace('%36: s32 = add %5, %35', '%36: u32 = add %5, %35')
  .replace('%39: s32 = add %1, %35', '%39: u32 = add %1, %35');

test('the signed `+ 1` bound over a `u32` counter stays refused: at `hi == INT_MAX` C would never leave', () => {
  expect(U32_COUNTER).toContain('%5: u32');
  expect(() => lift(U32_COUNTER)).toThrow(LOOP_EXIT);
});

test('the refusal over a `u32` counter is reported, so rank.ts can hand the loop to the signed pin', () => {
  // rank.ts reads this as the filter ahead of its causation probe, in the DEFAULT setting's own
  // structuring (no `/for-continue`: that setting asks the default first, with this hook dropped so
  // its memo answers); the `s32` declaration of the same counter takes the `for` and fires nothing
  const counted = (ir: string) => {
    const fn = parse(ir);
    verify(fn);
    recoverTypes(fn);
    recomputeDerivedParams(fn);
    let fired = 0;
    const run = () =>
      structure(
        fn,
        {},
        {
          onCounterSignRefused: () => {
            fired++;
          },
          // the exit flag would spell the loop's exit without the `for` (case-exit-flag.test.ts)
          exitRungs: false,
        },
      );
    return { run, fired: () => fired };
  };
  const u = counted(U32_COUNTER);
  expect(u.run).toThrow(LOOP_EXIT);
  expect(u.fired()).toBeGreaterThan(0);
  const s = counted(srFor({ test: IDO_LE }));
  expect(cBackend.emit(s.run())).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(s.fired()).toBe(0);
});

test('without bound-plus-one-counter-wraps a `u32` counter reads the signed `+ 1` bound as `<=`', () => {
  // `v0 + 1` steps defined from INT_MAX to INT_MIN, which the signed `>=` reads as still in; the
  // oracle draws no `hi == INT_MAX`, so the C is the witness
  const r = refusedOnlyBy('bound-plus-one-counter-wraps', U32_COUNTER);
  expect(r.src).toMatch(/u32 v0;/);
  expect(r.src).toMatch(/for \(v0 = a0; [^;]*a1[^;]* >= [^;]*v0[^;]*; v0 = v0 \+ 1\)/);
});

test('the strict `i + 1 != H` bound reads as `<` over a `u32` counter too: under the guard it never wraps', () => {
  const ir = srFor({ guard: '%4: u32 = icmp_sge %0, %1', test: '%37: u32 = icmp_eq %1, %36' })
    .replace('^bb0(%0: s32, %1: s32):', '^bb0(%0: u32, %1: s32):')
    .replace('^bb1(%5: s32, %6: s32):', '^bb1(%5: u32, %6: s32):')
    .replace('%36: s32 = add %5, %35', '%36: u32 = add %5, %35');
  const r = lift(ir);
  expect(r.src).toMatch(/u32 v0;/);
  expect(r.src).toMatch(/for \(v0 = a0; [^;]*v0[^;]* < [^;]*a1[^;]*; v0 = v0 \+ 1\)/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

const STEP_TWO = srFor({ test: IDO_LE }).replace(
  '%36: s32 = add %5, %35',
  '%97: s32 = const {value=2}\n  %36: s32 = add %5, %97',
);

test('a step of two reads no bound', () => {
  expect(() => lift(STEP_TWO)).toThrow(LOOP_EXIT);
});

test('without bound-step-not-unit a step of two reads the `!=` as a compare', () => {
  // `i + 2 != hi + 1` never leaves where `hi - lo` is even, and `hi >= i` does
  const r = refusedOnlyBy('bound-step-not-unit', STEP_TWO);
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 2\)/);
});

test('a test against a value derived from the IV, not the IV itself, reads no bound', () => {
  // `hi + 1 == (i + 1) + 3`: the derived param's back-edge value, which no unit step reaches
  expect(() => lift(srFor({ test: '%39: s32 = add %1, %35\n  %37: u32 = icmp_eq %39, %38' }))).toThrow(LOOP_EXIT);
});

// A SIBLING'S STRIDE (structure.ts, raise/unpre.ts `strideDerivedParams`): the header's second param
// starts at `lo + 3` and the latch steps it by one beside `i + 1`, so it is `i + 3` at every entry by
// induction but no op of `i + 1` on the back edge (the derived-param fold leaves it). The `for`
// writes it nowhere and reads `i + 3` at each use.
const STRIDE = { backDerived: '%38: s32 = add %6, %35' };

test('a param stepped beside the counter is read as G of the counter, and the `for` writes it nowhere', () => {
  const r = lift(srFor(STRIDE));
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(r.src).toMatch(/f\(v0 \+ 3\)/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test("a step that is not G's own stride keeps the param a copy, which the `for` steps as its own", () => {
  // `p = p + 3` of the param's old value: no stride of the counter, and a second counter of its own
  const r = lift(srFor({ backDerived: '%38: s32 = add %6, %3' }));
  expect(r.src).toMatch(/for \((\w+) = a0; a1 >= \1; \1 = \1 \+ 1, (\w+) = \2 \+ \w+\) \{/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('a stride the test reads is no counted loop the `for` reads', () => {
  expect(() => lift(srFor({ ...STRIDE, test: '%37: u32 = icmp_slt %1, %38' }))).toThrow(LOOP_EXIT);
});

test('a stride handed to the code after the loop stays a variable', () => {
  // the latch's way out hands the exit the stepped param, whose name the `for` never writes
  expect(() => lift(withExitParam(srFor(STRIDE), '%2', '%38'))).toThrow(LOOP_EXIT);
});

test("IDO's whole counted loop: the `+ 1` bound and a stride together", () => {
  const r = lift(srFor({ ...STRIDE, test: IDO_LE }));
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('a stride read in an exit arm, ahead of its `break`, is G of the counter the header left with', () => {
  // case 6's `k(p); break;` (#10) lies outside the natural loop, but the `for` writes it inside its
  // body, entered from the header without passing the update: KMC's `case 7: k(gA[i]); break;`
  const ir = srFor(STRIDE).replace('%34: s32 = call %5 {target="k"}', '%34: s32 = call %6 {target="k"}');
  const r = lift(ir);
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(r.src).toMatch(/k\(v0 \+ 3\);\s*break;/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('stride-name-shared scans the exit arms as well as the body', () => {
  // case 6's exit arm #10 takes the counter as a param of its own, which naming coalesces onto the
  // counter's name: a value in an arm named for the counter, the clash the scan refuses. Here the two
  // hold one value, so the lift past the gate is right (the gate is DEFENSIVE); a scan of the body
  // alone never sees #10, and the `for` lifts with every table in place
  const ir = srFor(STRIDE)
    .replace('%34: s32 = call %5 {target="k"}', '%34: s32 = call %6 {target="k"}\n  %51: s32 = call %50 {target="m"}')
    .replace('cond_br %33, ^bb11(), ^bb10()', 'cond_br %33, ^bb11(), ^bb10(%5)')
    .replace('^bb10():', '^bb10(%50: s32):');
  const t = tallying(FOR_PLAN_IV_GATES);
  expect(() => lift(ir, { forPlanIvGates: t.gates })).toThrow(LOOP_EXIT);
  expect(t.refusals().map(([id]) => id)).toEqual(['stride-name-shared']);
  const r = lift(ir, dropping('stride-name-shared'));
  expect(r.src).toMatch(/k\(v0 \+ 3\);\s*m\(v0\);\s*break;/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('stride-name-shared leaves an exit arm that reads no stride unscanned', () => {
  // the same arm param named for the counter, but #10 reads the counter, not the stride, so it renders
  // no G and its name is as free as the code's past the loop: IDO's `case 7: while (gA[i] > 0) {
  // k(gA[i]); i++; } break;`, which steps its own copy of `i` and writes it back on its way out
  const ir = srFor(STRIDE)
    .replace('%34: s32 = call %5 {target="k"}', '%34: s32 = call %5 {target="k"}\n  %51: s32 = call %50 {target="m"}')
    .replace('cond_br %33, ^bb11(), ^bb10()', 'cond_br %33, ^bb11(), ^bb10(%5)')
    .replace('^bb10():', '^bb10(%50: s32):');
  const t = tallying(FOR_PLAN_IV_GATES);
  const r = lift(ir, { forPlanIvGates: t.gates });
  expect(t.refusals().map(([id]) => id)).not.toContain('stride-name-shared');
  expect(r.src).toMatch(/for \(v0 = a0; a1 >= v0; v0 = v0 \+ 1\)/);
  expect(r.src).toMatch(/k\(v0\);\s*m\(v0\);\s*break;/);
  expect(r.agreement.judged).toBeGreaterThan(0);
  expect(r.agreement.disagree).toBe(0);
});

test('without stride-escapes the code after the loop reads a stride never written', () => {
  // `for (i = 0; ..; i++)` with no guard (the first test folds): the header dominates the exit, and
  // the code there calls `exitv` on the stride itself, whose name the `for` never writes
  const guardless = srFor({
    ...STRIDE,
    guard: '%39: s32 = const {value=40}\n  %80: s32 = const {value=1}',
    entryDerived: '%91: s32 = const {value=0}\n  %2: s32 = add %91, %3',
    test: '%37: u32 = icmp_slt %39, %36',
  })
    .replace(
      'cond_br %4, ^bb12(), ^bb16()\n^bb16():\n  %80: s32 = const {value=1}\n  br ^bb1(%0, %2)',
      'br ^bb1(%91, %2)',
    )
    .replace('^bb12():\n', '^bb12():\n  %61: s32 = call %6 {target="exitv"}\n');
  expect(guardless).not.toContain('bb16');
  const r = refusedOnlyBy('stride-escapes', guardless);
  expect(() => assertLocalsWritten(r.sfn)).toThrow(/read but never assigned/);
});

// `struct E *b = gP; for (..) .. b[i] ..` on IDO: the base is loaded once ahead of the loop and kept
// in a register, unnamed, so G spells it as the load itself
const LOADED_BASE = srFor({
  ...STRIDE,
  test: IDO_LE,
  entryDerived:
    '%93: s32* = gaddr {sym="gP"}\n  %92: s32 = load %93 {off=0, signed=true, width=4}\n  %2: s32 = add %0, %92',
});

test('a stride whose base is an unnamed load stays a variable', () => {
  expect(() => lift(LOADED_BASE)).toThrow(LOOP_EXIT);
});

test('without stride-leaf-reread a base loaded once is loaded again on every trip', () => {
  // the calls in the body may write `gP`; the oracle's calls write no memory, so the C is the witness
  const r = refusedOnlyBy('stride-leaf-reread', LOADED_BASE);
  const body = r.src.slice(r.src.indexOf('for ('));
  expect(body).toMatch(/f\([^)]*gP/);
});
