// A GUARDED LOOP READ AS ITS `for` (structure.ts `readGuardedLoopsAsFor`, `readsAsTopTested`, rank.ts
// `/top-test`): a multi-block loop whose test sits at its latch, entered through a distinct guard
// that is that test on the entry values, spelled `for (init; cond; inc)` where the default keeps
// `if (c) { do { .. } while (c); }`. agbcc compiles kleod's `sub_08014184` source (`for` with the
// bound read behind a pointer) to code the guarded `do-while` does not reach. The fixtures the trace
// oracle can run (`irAgreement`: calls and parameters, no memory) are judged against their own IR,
// as `structure()` returns them and as they ship after `readabilityRewrites`. The ones that read
// memory are read as text. It reads a guard into a `br` preheader too, and a latch that takes the
// copies of a join in the body, and leaves alone a guard that is another test, a guard whose read
// an effect follows, and a single-block self-loop (the guard fusion's). A loop it routes that
// `forPlanAt` then refuses (a zero-trip exit value the `for` cannot leave, a test reading a param
// no step writes) stays the guarded `do-while` while every other loop keeps its `for`. Which
// compilers it is offered on is the `top-test` token's target gate (`topTestedLoopsDiffer`):
// withheld on IDO.
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { without } from '../src/l3/gates';
import { readabilityRewrites } from '../src/pipeline';
import { PRE_STRUCTURE_FOLDS } from '../src/raise/pre-structure';
import { recoverTypes } from '../src/raise/recover';
import { FOR_PLAN_IV_GATES, hasGuardedMultiBlockLoop, structure } from '../src/structure/structure';
import { TrackedSettings } from '../src/structure/tracked-settings';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC } from '../src/target';
import { offeredOn } from '../src/variation-tokens';
import { irAgreement } from './helpers';

const SEEDS = Array.from({ length: 2000 }, (_, i) => i + 1);
const ON = { readGuardedLoopsAsFor: true };

const lifted = (ir: string, opts: Parameters<typeof structure>[1] = {}) => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  let offered = 0;
  const sfn = structure(fn, opts, { onTopTestOffered: () => offered++ });
  return {
    src: cBackend.emit(sfn),
    offered,
    agreement: irAgreement(ir, sfn, SEEDS),
    shipped: irAgreement(ir, readabilityRewrites(sfn), SEEDS),
  };
};

/** `for (i = a0; i < a1; i++) { if (f(i) != 0) k(i); }` as agbcc lays it out: the guard `a0 < a1`,
 *  a two-block body and a latch that steps and tests. `exitArg` is what the guard hands the exit. */
const paramBound = ({ guard = 'icmp_slt %0, %1', exitArg = '' } = {}) => `fn tt {
^bb0(%0: s32, %1: s32):
  %2: u32 = ${guard}
  cond_br %2, ^bb1(%0), ^bb4(${exitArg})
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  br ^bb3()
^bb3():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb4(${exitArg ? '%9' : ''})
^bb4(${exitArg ? '%20: s32' : ''}):
  ${exitArg ? '%21: s32 = call %20 {target="post"}\n  ' : ''}ret
}`;

test('a guarded multi-block loop whose guard is its test lifts as a `for` under the option', () => {
  const ir = paramBound();
  const off = lifted(ir);
  expect(off.src).toContain('do {');
  expect(off.offered).toBeGreaterThan(0);
  const on = lifted(ir, ON);
  expect(on.src).toMatch(/for \((\w+) = a0; \1 < a1; \1 = \1 \+ 1\) \{/);
  expect(on.src).not.toContain('do {');
  expect(on.src).not.toContain('while (1)');
  expect(on.agreement.disagree).toBe(0);
  expect(on.shipped.disagree).toBe(0);
  expect(on.agreement.judged).toBe(SEEDS.length);
});

test('the counter past the loop holds what the asm leaves on both ways out', () => {
  // the guard hands the exit `a0`, the latch the stepped counter: the `for` leaves both in its name
  const ir = paramBound({ exitArg: '%0' });
  const on = lifted(ir, ON);
  expect(on.src).toContain('for (');
  expect(on.agreement.disagree).toBe(0);
  expect(on.shipped.disagree).toBe(0);
  expect(on.agreement.judged).toBe(SEEDS.length);
});

test('a zero-trip exit value the `for` cannot leave is read as the guarded do-while', () => {
  // the guard hands the exit `a1`, which the counter's name does not hold when the loop never runs:
  // `forPlanAt` refuses the `for`, and the loop is what the default reads
  const ir = paramBound({ exitArg: '%1' });
  const on = lifted(ir, ON);
  expect(on.src).toBe(lifted(ir).src);
  expect(on.src).toContain('do {');
  expect(on.src).not.toContain('for (');
  expect(on.agreement.disagree).toBe(0);
  expect(on.shipped.disagree).toBe(0);
});

test('a loop the `for` refuses leaves every other loop its `for`', () => {
  // `paramBound`'s loop, then the same loop whose guard hands the exit `a1` (no latch params)
  const ir = `fn tw {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb4()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  br ^bb3()
^bb3():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb4()
^bb4():
  %50: u32 = icmp_slt %0, %1
  cond_br %50, ^bb5(%0), ^bb8(%1)
^bb5(%51: s32):
  %52: s32 = call %51 {target="f"}
  %53: s32 = const {value=0}
  %54: u32 = icmp_eq %52, %53
  cond_br %54, ^bb7(), ^bb6()
^bb6():
  %55: s32 = call %51 {target="k"}
  br ^bb7()
^bb7():
  %58: s32 = const {value=1}
  %56: s32 = add %51, %58
  %57: u32 = icmp_slt %56, %1
  cond_br %57, ^bb5(%56), ^bb8(%56)
^bb8(%60: s32):
  %61: s32 = call %60 {target="post"}
  ret
}`;
  const on = lifted(ir, ON);
  expect(on.src.match(/for \(/g)).toHaveLength(1);
  expect(on.src.match(/do \{/g)).toHaveLength(1);
  expect(on.src.indexOf('for (')).toBeLessThan(on.src.indexOf('do {'));
  expect(on.agreement.disagree).toBe(0);
  expect(on.shipped.disagree).toBe(0);
  expect(on.agreement.judged).toBe(SEEDS.length);
});

test('a guard that is another test keeps the `if` and the `do-while`, and nothing is offered', () => {
  const ir = paramBound({ guard: 'icmp_slt %0, %0' });
  const on = lifted(ir, ON);
  expect(on.offered).toBe(0);
  expect(on.src).toContain('do {');
  expect(on.src).not.toContain('for (');
  expect(on.agreement.disagree).toBe(0);
});

test('the witness reads nothing the tree is built from', () => {
  // asked with the option off only where the OFF witness is installed, and the tree is the same
  const ir = paramBound();
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  expect(cBackend.emit(structure(fn, {}))).toBe(lifted(ir).src);
});

/** `if (f(i) != 0) s += 1;` joins at the latch, which takes the sum as a param */
const latchJoin = `fn tl {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  %40: s32 = const {value=0}
  cond_br %2, ^bb1(%0, %40), ^bb4(%40)
^bb1(%3: s32, %30: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(%30), ^bb2()
^bb2():
  %7: s32 = const {value=1}
  %31: s32 = add %30, %7
  br ^bb3(%31)
^bb3(%32: s32):
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9, %32), ^bb4(%32)
^bb4(%20: s32):
  ret %20
}`;

/** sa3 `VramGetTotalAllocatedTiles`' loop: `for (i = 0; i < a1; i++) { if (f(i) != 0) { c += ..;
 *  i += ..; } }`, the counter itself one of the latch's params */
const latchJoinCounter = `fn tv {
^bb0(%0: s32, %1: s32):
  %2: s32 = const {value=0}
  %3: u32 = icmp_slt %2, %1
  cond_br %3, ^bb1(%2, %2), ^bb4(%2)
^bb1(%10: s32, %11: s32):
  %12: s32 = call %10 {target="f"}
  %13: u32 = icmp_eq %12, %2
  cond_br %13, ^bb3(%10, %11), ^bb2()
^bb2():
  %14: s32 = add %11, %12
  %15: s32 = add %10, %12
  br ^bb3(%15, %14)
^bb3(%20: s32, %21: s32):
  %22: s32 = const {value=1}
  %23: s32 = add %20, %22
  %24: u32 = icmp_slt %23, %1
  cond_br %24, ^bb1(%23, %21), ^bb4(%21)
^bb4(%30: s32):
  ret %30
}`;

/** `latchJoin` whose sum the latch takes from three ways in, one through a block two arms share, so
 *  the latch's param and the header's are two names (a second step of the update) */
const latchJoinShared = `fn tq {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  %40: s32 = const {value=0}
  cond_br %2, ^bb1(%0, %40), ^bb6(%40)
^bb1(%3: s32, %30: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb2(), ^bb5(%30)
^bb2():
  %7: s32 = call %4 {target="g"}
  %31: s32 = add %30, %7
  %8: u32 = icmp_eq %7, %5
  cond_br %8, ^bb3(%31), ^bb5(%31)
^bb5(%60: s32):
  %33: s32 = call %60 {target="k"}
  %34: s32 = add %60, %33
  br ^bb3(%34)
^bb3(%32: s32):
  %18: s32 = const {value=1}
  %9: s32 = add %3, %18
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9, %32), ^bb6(%32)
^bb6(%20: s32):
  ret %20
}`;

/** `latchJoin` whose arm is a loop of its own, its exit the outer latch */
const latchJoinInner = `fn ti {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  %40: s32 = const {value=0}
  cond_br %2, ^bb1(%0, %40), ^bb6(%40)
^bb1(%3: s32, %30: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(%30), ^bb2(%30)
^bb2(%50: s32):
  %51: s32 = call %50 {target="g"}
  %52: s32 = add %50, %51
  %53: u32 = icmp_slt %52, %4
  cond_br %53, ^bb2(%52), ^bb3(%52)
^bb3(%32: s32):
  %18: s32 = const {value=1}
  %9: s32 = add %3, %18
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9, %32), ^bb6(%32)
^bb6(%20: s32):
  ret %20
}`;

test('latch-join: a body that joins at the latch lifts as the `for`, its arms writing the copies', () => {
  for (const ir of [latchJoin, latchJoinCounter, latchJoinShared, latchJoinInner]) {
    const off = lifted(ir);
    expect(off.offered).toBe(1);
    expect(off.src).toContain('do {');
    const on = lifted(ir, ON);
    // the outer loop is the `for` (the inner fixture keeps its own `do-while`)
    expect(on.src).toMatch(/for \(\w+ = \w+; \w+ < a1; /);
    expect(on.agreement.disagree).toBe(0);
    expect(on.shipped.disagree).toBe(0);
    expect(on.agreement.judged).toBe(SEEDS.length);
  }
  // the counter's own init stays the `for`'s, after the sum's (the order agbcc builds apart)
  expect(lifted(latchJoinCounter, ON).src).toMatch(/(\w+) = \w+;\n\s*for \((\w+) = \w+; \2 < a1; \2 = \2 \+ 1\) \{/);
  // a latch param under a name of its own is a second step of the update
  expect(lifted(latchJoinShared, ON).src).toMatch(/for \(\w+ = a0; \w+ < a1; \w+ = \w+, \w+ = \w+ \+ 1\)/);
});

test('latch-join: a latch test that reads a param no step writes stays the guarded `do-while`', () => {
  // the guard `a0 < a1` reads the entry value; the latch tests what an arm handed it, not a step, so
  // `forPlanAt` refuses the `for`, and the loop is read as it is without the option
  const ir = `fn tp {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb4()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(%3), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  br ^bb3(%7)
^bb3(%9: s32):
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb4()
^bb4():
  ret
}`;
  const off = lifted(ir);
  expect(off.src).toContain('do {');
  expect(off.agreement.disagree).toBe(0);
  const on = lifted(ir, ON);
  expect(on.src).toBe(off.src);
  expect(on.agreement.disagree).toBe(0);
});

test('latch-join: a join the `for` refuses leaves every other loop of the function its `for`', () => {
  // `paramBound`'s loop, then `tp`'s: the first is read as its `for`, the second stays the guarded
  // `do-while` rather than declining the whole structuring
  const ir = `fn tw {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb4()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  br ^bb3()
^bb3():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb4()
^bb4():
  %50: u32 = icmp_slt %0, %1
  cond_br %50, ^bb5(%0), ^bb8()
^bb5(%51: s32):
  %52: s32 = call %51 {target="f"}
  %53: s32 = const {value=0}
  %54: u32 = icmp_eq %52, %53
  cond_br %54, ^bb7(%51), ^bb6()
^bb6():
  %55: s32 = call %51 {target="k"}
  br ^bb7(%55)
^bb7(%56: s32):
  %57: u32 = icmp_slt %56, %1
  cond_br %57, ^bb5(%56), ^bb8()
^bb8():
  ret
}`;
  const on = lifted(ir, ON);
  expect(on.src.match(/for \(/g)).toHaveLength(1);
  expect(on.src.match(/do \{/g)).toHaveLength(1);
  expect(on.src.indexOf('for (')).toBeLessThan(on.src.indexOf('do {'));
  expect(on.agreement.disagree).toBe(0);
  expect(on.shipped.disagree).toBe(0);
  expect(on.agreement.judged).toBe(SEEDS.length);
});

test('a single-block self-loop is the guard fusion’s, not this reading’s', () => {
  const ir = `fn ts {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb2()
^bb1(%3: s32):
  %4: s32 = call %3 {target="k"}
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb2()
^bb2():
  ret
}`;
  const off = lifted(ir);
  const on = lifted(ir, ON);
  expect(off.offered).toBe(0);
  expect(on.src).toBe(off.src);
});

/** kleod `sub_08014184`'s shape: `for (i = gS->lo; i < gS->n; i++) { if (gS->e[i].a == x) return ..; }`
 *  as agbcc lays it out, the bound loaded in the guard and again in the latch, and a `br` preheader
 *  between the guard and the header. `guardTail` goes between the guard's load and its compare. */
const memBound = ({ guardTail = '' } = {}) => `fn tm {
^bb0(%0: s32):
  %1: s32* = gaddr {sym="gS"}
  %2: s32* = load %1 {off=0, signed=false, width=4}
  %3: s32 = load %2 {off=2, signed=false, width=2}
  %4: s32 = load %2 {off=0, signed=false, width=2}
  ${guardTail}%5: u32 = icmp_ult %3, %4
  cond_br %5, ^bb1(), ^bb5()
^bb1():
  %6: s32 = const {value=12}
  br ^bb2(%3)
^bb2(%7: s32):
  %8: s32* = load %2 {off=4, signed=false, width=4}
  %9: s32 = mul %7, %6
  %10: s32* = add %8, %9
  %11: s32 = load %10 {off=0, signed=false, width=2}
  %12: u32 = icmp_eq %11, %0
  cond_br %12, ^bb4(), ^bb3()
^bb3():
  %13: s32 = const {value=1}
  %14: s32 = add %7, %13
  %15: s32 = load %2 {off=0, signed=false, width=2}
  %16: u32 = icmp_ult %14, %15
  cond_br %16, ^bb2(%14), ^bb5()
^bb4():
  %17: s32 = load %10 {off=2, signed=false, width=2}
  ret %17
^bb5():
  %18: s32 = const {value=-1}
  ret %18
}`;

test('a bound read behind a pointer, through a preheader, lifts as the `for` its source wrote', () => {
  const off = lifted(memBound());
  expect(off.offered).toBeGreaterThan(0);
  expect(off.src).toContain('do {');
  const on = lifted(memBound(), ON);
  expect(on.src).toMatch(/for \((\w+) = [^;]+; \(u32\)\1 < [^;]+; \1 = \1 \+ 1\) \{/);
  expect(on.src).not.toContain('do {');
});

/** `for (i = lo; i < p->n; i++) { if (f(i) != 0) p->n = n - 1; }` as agbcc lays it out: the bound
 *  is a header param the body reads, and the latch reloads it behind the body's store. */
const reloadedBound = `fn tt {
^bb0(%0: s32*, %1: s32):
  %20: s32 = load %0 {off=0, signed=true, width=4}
  %2: u32 = icmp_slt %1, %20
  cond_br %2, ^bb1(%1, %20), ^bb4()
^bb1(%3: s32, %11: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(), ^bb2()
^bb2():
  %14: s32 = const {value=1}
  %15: s32 = sub %11, %14
  store %0, %15 {off=0, width=4}
  br ^bb3()
^bb3():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %12: s32 = load %0 {off=0, signed=true, width=4}
  %10: u32 = icmp_slt %9, %12
  cond_br %10, ^bb1(%9, %12), ^bb4()
^bb4():
  ret
}`;

test('without latch-name-carried the latch reload of the bound is never written', () => {
  // `/inplace` names the latch's reload, `/merge-names` gives it the bound param's own name, so the
  // back edge makes no copy of it: the `for` would test the bound the guard read, on every trip
  const run = (merge: boolean, hooks: Parameters<typeof structure>[2] = {}) => {
    const fn = parse(reloadedBound);
    verify(fn);
    recoverTypes(fn);
    const opts = {
      ...ON,
      materializeJoinFeeds: true,
      tracked: TrackedSettings.fixed({ coalesceMergeNames: merge }),
    };
    return cBackend.emit(structure(fn, opts, hooks));
  };
  // with the names apart, the reload is the update's second step
  expect(run(false)).toMatch(/for \(\w+ = a1; \w+ < \w+; \w+ = \w+ \+ 1, \w+ = \*a0\)/);
  // with them merged, `forPlanAt` refuses the `for` and the loop is the guarded do-while
  const merged = run(true);
  expect(merged).not.toContain('for (');
  expect(merged).toContain('do {');
  const dropped = run(true, { forPlanIvGates: without(FOR_PLAN_IV_GATES, 'latch-name-carried') });
  expect(dropped).toMatch(/for \(\w+ = a1; \w+ < \w+; \w+ = \w+ \+ 1\) \{/);
});

test('an effect between the guard’s read of the bound and its test keeps the guard', () => {
  // a store after the guard's load: the `for`'s first test would read the bound after it
  const ir = memBound({ guardTail: '%30: s32 = const {value=0}\n  store %30, %2 {off=8, width=4}\n  ' });
  const on = lifted(ir, ON);
  expect(on.offered).toBe(0);
  expect(on.src).toContain('do {');
  expect(on.src).not.toContain('for (');
});

test('the gate: offered on agbcc, gcc 2.7.2 and KMC, and mwcc, not on IDO', () => {
  // the registry's target gate, the one the drawer's target line reads
  expect(offeredOn(ARMV4T_AGBCC, ['top-test'])).toBe(true);
  expect(offeredOn(MIPS_GCC, ['top-test'])).toBe(true);
  expect(offeredOn(PPC_MWCC, ['top-test'])).toBe(true);
  expect(offeredOn(MIPS_IDO, ['top-test'])).toBe(false);
});

/** `paramBound` with the latch testing the counter BEFORE its step, `i < a1` beside `i + 1` on the
 *  back edge: the next trip's top reads `i + 1`, so the guard `a0 < a1` is no top test of it. */
const preStepTest = paramBound().replace('icmp_slt %9, %1', 'icmp_slt %3, %1');

test('a latch that tests the counter before its step is no top test, and nothing is offered', () => {
  const off = lifted(preStepTest);
  expect(off.offered).toBe(0);
  const on = lifted(preStepTest, ON);
  expect(on.src).toBe(off.src);
  expect(on.src).toContain('do {');
  expect(on.agreement.disagree).toBe(0);
});

test('/top-test is enumerated only where a multi-block loop has a guard and a bottom test', () => {
  const gateOn = (ir: string): boolean => {
    const fn = parse(ir);
    verify(fn);
    return hasGuardedMultiBlockLoop(fn);
  };
  expect(gateOn(paramBound())).toBe(true);
  expect(gateOn(memBound())).toBe(true);
  // the counter tested before its step: the gate asks `readsAsTopTested`'s own guard rule
  expect(gateOn(preStepTest)).toBe(false);
  // a guard that is not the latch's test on the entry values
  expect(gateOn(paramBound({ guard: 'icmp_slt %0, %0' }))).toBe(false);
  // the latch's test reads a value the body computes (`test-reads-body`, kleod sub_0803F68C)
  expect(
    gateOn(`fn tb {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb3()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  br ^bb2()
^bb2():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %4
  cond_br %10, ^bb1(%9), ^bb3()
^bb3():
  ret
}`),
  ).toBe(false);
  // the shared lift comes before `foldEmptyLatches`: an empty `br` latch stands for its predecessor
  expect(
    gateOn(`fn te {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb4()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  br ^bb2()
^bb2():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb3(), ^bb4()
^bb3():
  br ^bb1(%9)
^bb4():
  ret
}`),
  ).toBe(true);
  // a chain of empty `br` latches, which the fold splices out one after another
  expect(gateOn(emptyLatchChain)).toBe(true);
  // a latch param is read as closed, whether unpre.ts retires it before the structurer (every
  // in-edge hands one expression) or the structuring reads it as a name the arms write (a join of
  // the body's arms, sa3 VramGetTotalAllocatedTiles, A JOIN AT THE LATCH)
  expect(gateOn(latchRecomputed)).toBe(true);
  expect(gateOn(latchJoin)).toBe(true);
  // a single-block self-loop is the guard fusion's
  expect(
    gateOn(`fn ts {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb2()
^bb1(%3: s32):
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb2()
^bb2():
  ret
}`),
  ).toBe(false);
  // no guard: the loop is entered by a plain `br` from a block with one way out
  expect(
    gateOn(`fn tn {
^bb0(%0: s32, %1: s32):
  br ^bb1(%0)
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  br ^bb3()
^bb3():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb4()
^bb4():
  ret
}`),
  ).toBe(false);
});

/** `paramBound` with its latch reached through two empty `br`s, each holding the back edge's copy */
const emptyLatchChain = `fn tc {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb6()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb3(), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  br ^bb3()
^bb3():
  %8: s32 = const {value=1}
  %9: s32 = add %3, %8
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb4(), ^bb6()
^bb4():
  br ^bb5()
^bb5():
  br ^bb1(%9)
^bb6():
  ret
}`;

/** `paramBound` whose latch takes `i + 1` as a param both arms hand it, each computing its own (agbcc
 *  PRE's insertion, raise/unpre.ts): the latch recompute retires it before the structurer reads it */
const latchRecomputed = `fn tr {
^bb0(%0: s32, %1: s32):
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(%0), ^bb4()
^bb1(%3: s32):
  %4: s32 = call %3 {target="f"}
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  %11: s32 = const {value=1}
  %12: s32 = add %3, %11
  cond_br %6, ^bb3(%12), ^bb2()
^bb2():
  %7: s32 = call %3 {target="k"}
  %13: s32 = const {value=1}
  %14: s32 = add %3, %13
  br ^bb3(%14)
^bb3(%9: s32):
  %10: u32 = icmp_slt %9, %1
  cond_br %10, ^bb1(%9), ^bb4()
^bb4():
  ret
}`;

test('the gate admits every loop the structurer offers', () => {
  // `hasGuardedMultiBlockLoop` admits every fixture `readsAsTopTested` offers: a fixture the OFF
  // witness fires on is never gated out
  const fixtures = [
    paramBound(),
    paramBound({ exitArg: '%0' }),
    paramBound({ exitArg: '%1' }),
    paramBound({ guard: 'icmp_slt %0, %0' }),
    preStepTest,
    memBound(),
    memBound({ guardTail: '%30: s32 = const {value=0}\n  store %30, %2 {off=8, width=4}\n  ' }),
    latchJoin,
    reloadedBound,
    emptyLatchChain,
    latchRecomputed,
  ];
  const offers: number[] = [];
  for (const ir of fixtures) {
    const fn = parse(ir);
    verify(fn);
    const gate = hasGuardedMultiBlockLoop(fn);
    recoverTypes(fn);
    // the folds the shared lift is taken ahead of, in the order the raise runs them
    for (const fold of PRE_STRUCTURE_FOLDS) {
      fold.run(fn);
    }
    verify(fn);
    let offered = 0;
    structure(fn, {}, { onTopTestOffered: () => offered++ });
    expect(gate || offered === 0).toBe(true);
    offers.push(offered);
  }
  // the two fixtures the gate reads past the folds are offered, so the check above is not vacuous on them
  expect(offers.slice(-2)).toEqual([1, 1]);
});
