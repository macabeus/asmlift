// UNIT tests for CARRIER_NAME_GATES — the naming walk's admission table (`canTakeName`, inside
// `structure/structure.ts`). Whether a block parameter may be SPELLED with a name that already
// exists is what decides whether its in-edge copies survive into the C.
//
// The whole-program check is `carrier-name-fuzz.test.ts`. Two of these pin the rules that sweep
// cannot reach, each by ablating it and asserting BOTH sides — the gated spelling and what the
// ablated table does instead. Neither is reachable by the fuzz for a stated reason: its generator
// makes every value `s32`, so no pair of declarations can disagree about a sub-word signedness,
// and no shape it emits holds a loop whose body carries a merge that outlives it. The last test is
// that shape with the sign of the answer flipped: the merge the rule must NOT refuse.
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { without } from '../src/l3/gates';
import { recoverTypes } from '../src/raise/recover';
import { CARRIER_NAME_GATES, structure } from '../src/structure/structure';
import { irAgreement } from './helpers';

const SEEDS = Array.from({ length: 96 }, (_, k) => 1 + k * 4099);

const emit = (ir: string, gate?: string): string => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return cBackend.emit(structure(fn, {}, gate ? { carrierNameGates: without(CARRIER_NAME_GATES, gate) } : {}));
};

// ── carrier-sign ──────────────────────────────────────────────────────────────────────────────
// A `u8` parameter and an `s8` carrier are the SAME WIDTH and a different value at every read: a
// narrow declaration is where the extension went, and reading `a0` re-applies zero-extension where
// the graph says the carrier was sign-extended. This is the shape `structure.ts`'s own comment
// names from sa3's `sub_80B4654`, at the smallest size that reproduces it.
const SIGN_CARRIER = `fn signcarrier {
^bb0(%0: u8, %1: s32*):
  %2: s32 = load %1 {off=0, width=4, signed=true}
  %3: s32 = const {value=0}
  %4: u32 = icmp_eq %2, %3
  cond_br %4, ^bb2(%0), ^bb1()
^bb1():
  %5: s8 = const {value=7}
  br ^bb2(%5)
^bb2(%6: s8):
  %7: s32 = sext %6 {width=8}
  ret %7
}
`;

test('an s8 carrier does not adopt a u8 parameter name', () => {
  const out = emit(SIGN_CARRIER);
  expect(out).toMatch(/s8 v0;/);
  expect(out).not.toMatch(/a0 = 7;/);
});

test('ablating carrier-sign reads an s8 carrier through a u8 name', () => {
  const out = emit(SIGN_CARRIER, 'carrier-sign');
  // the merge now writes the PARAMETER, whose `u8` declaration re-applies the wrong extension
  expect(out).toMatch(/a0 = 7;/);
  expect(out).not.toMatch(/s8 v0;/);
});

// ── carrier-write ─────────────────────────────────────────────────────────────────────────────
// A do-while whose body holds a two-armed merge that OUTLIVES the loop. The merge's carrier is the
// loop variable itself, dead by the merge's own block — so `carrier-live` admits it — and the loop
// variable's update is NOT the merge, so the two are different values. The update copy is emitted
// at the bottom of the body, where it also runs on the exiting iteration, so under a shared name
// the post-loop read would see the update instead of the merge.
const SUNK_UPDATE = `fn sunkupdate {
^bb0(%0: s32, %1: s32):
  %2: s32 = const {value=0}
  br ^bb1(%2)
^bb1(%3: s32):
  %4: s32 = call %3 {target="f0"}
  %5: u32 = icmp_slt %4, %1
  cond_br %5, ^bb2(%3), ^bb2(%4)
^bb2(%6: s32):
  %7: s32 = add %4, %0
  %8: u32 = icmp_slt %7, %1
  cond_br %8, ^bb1(%7), ^bb3()
^bb3():
  ret %6
}
`;

test('a merge that outlives its loop keeps its own name', () => {
  const out = emit(SUNK_UPDATE);
  // the loop variable is v1 and the merge is v2 — two variables, and the return reads the merge
  expect(out).toMatch(/return v2;/);
  expect(out).toMatch(/v1 = v0 \+ a0;/);
});

test('ablating carrier-write reads a loop variable past its sunk update', () => {
  // The naming that gate refuses is not merely worse: the merge and the loop variable become one
  // variable that the update overwrites on the way out. The do-while emitter's own pre-update
  // hazard sees it and declines LOUDLY — which is what a refusal downstream of a lost gate is
  // supposed to look like, and is the reason this shape has no wrong-answer twin to assert.
  expect(() => emit(SUNK_UPDATE, 'carrier-write')).toThrow(/pre-update loop variable/);
});

// ── the edge that hands the parameter back ────────────────────────────────────────────────────
// The same loop, with ONE difference: the back edge hands `%3`'s slot the merge itself, so the
// loop variable's update IS the merge. `carrier-write`'s relocation clause is edge-blind without
// the exemption and refuses on the exit path, minting a second variable and a copy at the bottom
// of the body — but a copy of a value into its own name is not a write, and there is nothing on
// that path for it to clobber.
const ACC_MERGE = SUNK_UPDATE.replace(
  '%7: s32 = add %4, %0\n  %8: u32 = icmp_slt %7, %1',
  '%8: u32 = icmp_slt %6, %1',
).replace('cond_br %8, ^bb1(%7), ^bb3()', 'cond_br %8, ^bb1(%6), ^bb3()');

test('a merge that feeds its own loop variable takes that variable name', () => {
  const out = emit(ACC_MERGE);
  expect(out).toMatch(/if \(v0 >= a1\) v1 = v0;/);
  // ONE assignment, in the arm — not an arm copy plus an update copy at the bottom of the body
  expect(out.split('v1 = v0;').length - 1).toBe(1);
});

// A REDUNDANT merge (every edge passes one value) may share that value's own name while it is still
// live — the two are equal on every path. A LOOP VARIABLE's name offered for it through a back-edge
// arg is not that: it holds the value only once that back edge has run. Here `%9` is fed `%2`, the
// later loop's back-edge arg, whose loop variable's name holds the live `%5` at `^bb2`.
const ALIAS_THROUGH_A_LATER_LOOP = `fn aliaslater {
^bb0(%0: s32, %1: s32):
  %2: s32 = add %0, %0
  br ^bb1(%1)
^bb1(%4: s32):
  %5: s32 = sub %0, %4
  %6: s32 = const {value=1}
  %7: s32 = add %4, %6
  %8: u32 = icmp_slt %7, %0
  cond_br %8, ^bb1(%7), ^bb2(%2)
^bb2(%9: s32):
  %10: u32 = icmp_slt %0, %5
  cond_br %10, ^bb5(), ^bb3()
^bb3():
  br ^bb4(%1, %5)
^bb4(%12: s32, %13: s32):
  %15: s32 = call %2 {target="f1"}
  %16: s32 = const {value=1}
  %17: s32 = add %12, %16
  %18: u32 = icmp_sge %17, %0
  cond_br %18, ^bb5(), ^bb4(%17, %2)
^bb5():
  %22: s32 = call %0 {target="f2"}
  ret %22
}
`;

test('a redundant merge shares only its value’s own name, not a later loop variable’s', () => {
  const fn = parse(ALIAS_THROUGH_A_LATER_LOOP);
  verify(fn);
  recoverTypes(fn);
  const sfn = structure(fn, { coalesceLoopInit: true });
  const r = irAgreement(ALIAS_THROUGH_A_LATER_LOOP, sfn, SEEDS);
  expect(r.judged).toBe(SEEDS.length);
  expect(r.disagree).toBe(0);
});

test('ablating alias-under-its-own-name makes that merge disagree with its IR', () => {
  const fn = parse(ALIAS_THROUGH_A_LATER_LOOP);
  verify(fn);
  recoverTypes(fn);
  const sfn = structure(
    fn,
    { coalesceLoopInit: true },
    { carrierNameGates: without(CARRIER_NAME_GATES, 'alias-under-its-own-name') },
  );
  expect(irAgreement(ALIAS_THROUGH_A_LATER_LOOP, sfn, SEEDS).disagree).toBeGreaterThan(0);
});

// ── carrier-width / carrier-sign, waived for a name every argument fits ───────────────────────
// `case 0:` reads the `u8` parameter, shifts it right by two (`arg >>= 2;`, agbcc's `lsr r4, r4,
// #2`) and falls into `case 1:`, whose block parameter the switch edge hands the parameter itself
// (`synthetic:sw_fallshift`). The parameter is a full word and the name a `u8`, but both edges hand
// a value that fits the `u8`, so the case takes the name and no switch-edge copy exists for the
// fall path to re-run. `fall` is what `case 0:` hands, and `param` the parameter's declaration.
const fallShiftIr = (fall: string, param = 'u8') => `fn fallshift {
^bb0(%0: ${param}, %1: s32):
  switch_br %1, ^bb1(), ^bb2(%0), ^bb4(), ^bb3() {cases=[0;1;2]}
^bb1():
  %2: s32 = call %0 {target="side1"}
  %3: s32 = const {value=1}
  ${fall}
  br ^bb2(%4)
^bb2(%5: s32):
  %6: s32 = call %5 {target="side2"}
  ret
^bb3():
  ret
^bb4():
  %7: s32 = call %0 {target="side3"}
  br ^bb3()
}
`;

test('a u8 name every in-edge value fits carries the fallen-into case: the shift is spelled on the name', () => {
  expect(emit(fallShiftIr('%4: s32 = shr_u %0 {imm=2}'))).toMatch(
    /case 0:\s*side1\(a0\);\s*a0 = \(u32\)a0 >> 2;\s*case 1:\s*side2\(a0\);\s*return;/,
  );
});

test('a value past the u8 (`a0 + 1`) is refused the name, and the switch-edge copy declines', () => {
  expect(() => emit(fallShiftIr('%4: s32 = add %0, %3'))).toThrow(/takes a value from the switch edge/);
});

test('agbcc truncating `a0 + 1` back to the u8 fits the name: the fall is spelled on it', () => {
  expect(emit(fallShiftIr('%8: s32 = add %0, %3\n  %4: s32 = zext %8 {width=8}'))).toMatch(
    /case 0:\s*side1\(a0\);\s*a0 = \(u8\)\(a0 \+ 1\);\s*case 1:\s*side2\(a0\);\s*return;/,
  );
  // truncated to 16 bits it still passes the u8, so the name stays refused
  expect(() => emit(fallShiftIr('%8: s32 = add %0, %3\n  %4: s32 = zext %8 {width=16}'))).toThrow(
    /takes a value from the switch edge/,
  );
});

test('an `or` of values that fit the u8 fits it too', () => {
  expect(emit(fallShiftIr('%8: s32 = shr_u %0 {imm=4}\n  %4: s32 = or %8, %3'))).toMatch(
    /case 0:\s*side1\(a0\);\s*a0 = \(u32\)a0 >> 4 \| 1;\s*case 1:/,
  );
});

test('a SIGNED narrow parameter bounds nothing: the shift of an s8 is refused its name', () => {
  expect(() => emit(fallShiftIr('%4: s32 = shr_u %0 {imm=2}', 's8'))).toThrow(/takes a value from the switch edge/);
});

// The two sign rules of that waiver, each the only one refusing its shape. irAgreement cannot
// referee either: its interpreter keeps a full word under a narrow declaration, so both pin the
// emission. The NAME must be unsigned: the loop leaves `v1`, an `s8` holding `(u32)v0 >> 25`, and
// the merge after it also takes `(u32)a1 >> 24`, which fits eight bits too but reads back through
// an `s8` as -56 where the graph has 200.
const SIGNED_NAME = `fn signedname {
^bb0(%0: s32, %1: s32, %2: s32):
  %3: s8 = const {value=0}
  br ^bb1(%3)
^bb1(%4: s8):
  %5: s32 = call %4 {target="side0"}
  %6: s8 = shr_u %5 {imm=25}
  %7: u32 = icmp_eq %5, %2
  cond_br %7, ^bb1(%6), ^bb2()
^bb2():
  %8: u32 = icmp_eq %0, %2
  cond_br %8, ^bb3(%6), ^bb4()
^bb4():
  %9: s32 = shr_u %1 {imm=24}
  br ^bb3(%9)
^bb3(%10: s32):
  %11: s32 = call %10 {target="side2"}
  ret
}
`;

test('a signed narrow name is refused even where every argument fits its width', () => {
  const out = emit(SIGNED_NAME);
  expect(out).toMatch(/v2 = \(u32\)a1 >> 24;/);
  expect(out).not.toMatch(/v1 = \(u32\)a1 >> 24;/);
});

// And an argument that IS a signed narrow parameter is bounded by nothing: `a1` is an `s8`, whose
// word is sign-extended, so `case 0:` falling into `case 1:` must not store it through `a0`, a `u8`.
test('an s8 parameter handed to a u8 name is refused it: the merge keeps its own home', () => {
  const out = emit(`fn signedleaf {
^bb0(%0: u8, %1: s8, %2: s32):
  switch_br %2, ^bb1(), ^bb2(%0), ^bb3() {cases=[0;1]}
^bb1():
  %3: s32 = call %0 {target="side1"}
  br ^bb2(%1)
^bb2(%5: s32):
  %6: s32 = call %5 {target="side2"}
  ret
^bb3():
  ret
}
`);
  expect(out).toMatch(/v0 = a1;/);
  expect(out).not.toMatch(/a0 = a1;/);
});
