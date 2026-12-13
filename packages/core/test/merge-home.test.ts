// The merge-feed-home variation (structure.ts homeMergeFeeds, rank.ts `/merge-home`): a pure value one
// join's incoming edges render into the SAME parameter slot from 2+ places materializes in the
// block that dominates them — the value the source computed once above the branch, where the
// default has no name to reference on an edge and re-derives the whole expression per arm. Off by
// default.
//
// What these tests pin is the SCOPE, since a merge slot is the whole evidence: a def outside a
// loop whether or not it dominates the join (a default set inside one arm, constant or not), only
// the MAXIMAL of two feeders when one sits inside the other's cone, the COPY-SITE count is the
// count of places the slot's assignments render (an edge count and a render count come apart in
// three CFG shapes), and every refusal the scope states holds — a value computed separately in
// each arm, a value no edge carries, a standalone address, a memory read, a trapping divide, an
// `undef`, a short-circuit-guarded cone holding a read or a divide, and a join inside a loop.
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { runPreRecovery } from '../src/raise/pre-recovery';
import { recoverTypes } from '../src/raise/recover';
import { hasMergeFeedHome, hasMergeFeedHomeAbove } from '../src/structure/analysis';
import { structure } from '../src/structure/structure';
import { ARMV4T_AGBCC } from '../src/target';
import { count } from './helpers';

const emit = (ir: string, on: boolean, returnsVoid = true, aboveOnly = false): string => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return cBackend.emit(structure(fn, { homeMergeFeeds: on, homeMergeFeedsAboveOnly: aboveOnly, returnsVoid }));
};

// ── the isolate: armexpr's shape ─────────────────────────────────────────────────────────────
// `s32 m = (b & 1) ? 0x400 : 0;` above an `if`, whose two arms merge it. The whole
// `neg/orr/asr #31/and` chain is one value defined in the entry block; one arm passes it through
// and the other ors a bit in, so the default renders the chain twice.
const ARMEXPR = `fn armexpr {
^bb0(%0: s32, %1: s32, %2: s32*):
  %3: s32 = const {value=1}
  %4: s32 = and %1, %3
  %5: s32 = neg %4
  %6: s32 = or %5, %4
  %7: s32 = shr_s %6 {imm=31}
  %8: s32 = const {value=128}
  %9: s32 = shl %8 {imm=3}
  %10: s32 = and %7, %9
  %11: s32 = const {value=0}
  %12: u32 = icmp_eq %0, %11
  cond_br %12, ^bb2(), ^bb1()
^bb1():
  %13: s32 = const {value=0}
  store %2, %13 {off=0, width=4}
  br ^bb3(%10)
^bb2():
  store %2, %3 {off=0, width=4}
  %14: s32 = const {value=128}
  %15: s32 = shl %14 {imm=2}
  %16: s32 = or %10, %15
  br ^bb3(%16)
^bb3(%17: s32):
  store %2, %17 {off=4, width=4}
  ret
}
`;

test('a merge-fed expression homes once above the branch', () => {
  const on = emit(ARMEXPR, true);
  expect(count(on, '>> 31')).toBe(1);
  // the home is the whole chain, and it is what the arms read
  expect(on).toMatch(/v0 = \(-\(a1 & 1\) \| a1 & 1\) >> 31 & 128 << 3;/);
  expect(on).toMatch(/v0 = v0 \| 128 << 2;/);
  expect(hasMergeFeedHome(parse(ARMEXPR))).toBe(true);
});

test('off by default: the same IR re-derives the chain in every arm', () => {
  const off = emit(ARMEXPR, false);
  expect(count(off, '>> 31')).toBe(2);
});

// ── only the MAXIMAL feeder homes ────────────────────────────────────────────────────────────
// Four edges into one slot, two carrying `%A` and two carrying `%B = %A | 8`. Both are shared and
// carried, and `%A` sits inside `%B`'s cone — so homing both spells `v0 = a1 & 1; v1 = v0 | 8;`
// where the source spelled one expression.
const MAXFEED = `fn maxfeed {
^bb0(%0: s32, %1: s32, %9: s32*):
  %c1: s32 = const {value=1}
  %A: s32 = and %1, %c1
  %c8: s32 = const {value=8}
  %B: s32 = or %A, %c8
  %z: s32 = const {value=0}
  %t0: u32 = icmp_eq %0, %z
  cond_br %t0, ^bb2(), ^bb1()
^bb1():
  %t1: u32 = icmp_slt %1, %z
  cond_br %t1, ^bb5(%A), ^bb5(%A)
^bb2():
  %t2: u32 = icmp_sgt %1, %z
  cond_br %t2, ^bb5(%B), ^bb5(%B)
^bb5(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a feeder inside another feeder’s cone does not get a home of its own', () => {
  const on = emit(MAXFEED, true);
  expect(count(on, 's32 v')).toBe(1);
  expect(on).toMatch(/v0 = a1 & 1 \| 8;/);
  expect(hasMergeFeedHome(parse(MAXFEED))).toBe(true);
});

// ── THE OVER-FIRE CONTROL: armkeep ───────────────────────────────────────────────────────────
// The same pure expression computed in BOTH arms and consumed inside each. agbcc keeps both
// copies, so hoisting is wrong here — and the variation cannot see it: the two `(b << 3) + 7`s are
// separate SSA values with per-arm defs, and the only value their cones share is a block
// PARAMETER, which has no def op to materialize.
const ARMKEEP = `fn armkeep {
^bb0(%0: s32, %1: s32, %2: s32*):
  %3: s32 = const {value=0}
  %4: u32 = icmp_eq %0, %3
  cond_br %4, ^bb2(), ^bb1()
^bb1():
  %5: s32 = shl %1 {imm=3}
  %6: s32 = const {value=7}
  %7: s32 = add %5, %6
  store %2, %7 {off=0, width=4}
  br ^bb3(%7)
^bb2():
  %8: s32 = shl %1 {imm=3}
  %9: s32 = const {value=7}
  %10: s32 = add %8, %9
  store %2, %10 {off=4, width=4}
  br ^bb3(%10)
^bb3(%11: s32):
  ret %11
}
`;

test('a value each arm computes for itself is not homed', () => {
  expect(emit(ARMKEEP, true, false)).toBe(emit(ARMKEEP, false, false));
  expect(hasMergeFeedHome(parse(ARMKEEP))).toBe(false);
});

// ── the const admission: maskchain's `s32 m = 0;` ────────────────────────────────────────────
// A const two arms of one merge carry is the ONE const a homing scope admits: every other scope
// excludes consts because a re-derived const is re-materialization, the compiler's own behavior,
// while a const held across a branch is a register it reserved (`mov r5, #0` once, not per arm).
const MERGECONST = `fn mergeconst {
^bb0(%0: s32, %1: s32*):
  %2: s32 = const {value=0}
  %3: s32 = const {value=8}
  %4: s32 = and %3, %0
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %4, %5
  cond_br %6, ^bb2(), ^bb1()
^bb1():
  %7: s32 = const {value=1024}
  br ^bb3(%7)
^bb2():
  %8: s32 = const {value=4}
  %9: s32 = and %8, %0
  %10: s32 = const {value=0}
  %11: u32 = icmp_eq %9, %10
  cond_br %11, ^bb3(%2), ^bb3(%2)
^bb3(%12: s32):
  store %1, %12 {off=0, width=4}
  ret
}
`;

test('a const two of a merge slot’s edges carry homes above the branch', () => {
  const on = emit(MERGECONST, true);
  expect(count(on, '= 0;')).toBe(1);
  expect(on).toMatch(/v0 = 0;\n\s+if /);
  expect(hasMergeFeedHome(parse(MERGECONST))).toBe(true);
  expect(count(emit(MERGECONST, false), '= 0;')).toBe(2);
});

// ── refusal: a join inside a loop ────────────────────────────────────────────────────────────
// A loop-carried merge parameter's "definition above the branch" is the loop's entry initializer,
// whose placement `/defsite/loop-entry` already decides.
const LOOPJOIN = `fn loopjoin {
^bb0(%0: s32, %1: s32*):
  %2: s32 = const {value=0}
  br ^bb1(%2, %2)
^bb1(%3: s32, %4: s32):
  %5: s32 = const {value=1}
  %6: s32 = and %3, %5
  %7: s32 = const {value=0}
  %8: u32 = icmp_eq %6, %7
  %9: s32 = const {value=64}
  cond_br %8, ^bb3(%9), ^bb2()
^bb2():
  %10: s32 = or %9, %5
  br ^bb3(%10)
^bb3(%11: s32):
  %12: s32 = const {value=1}
  %13: s32 = add %3, %12
  %14: u32 = icmp_slt %13, %0
  store %1, %11 {off=0, width=4}
  cond_br %14, ^bb1(%13, %11), ^bb4()
^bb4():
  ret
}
`;

test('a join inside a loop is refused', () => {
  expect(emit(LOOPJOIN, true)).toBe(emit(LOOPJOIN, false));
  expect(hasMergeFeedHome(parse(LOOPJOIN))).toBe(false);
});

// ── refusal: a standalone address ────────────────────────────────────────────────────────────
// Rendered standalone an `&g + i` loses the memAccess's inline byte-stride cast, so the value
// changes; the cast-aware base machinery in l3/ serves those bases instead.
const ADDRFEED = `fn addrfeed {
^bb0(%0: s32, %1: s32*):
  %2: s32* = gaddr {sym="gTable"}
  %3: s32 = const {value=8}
  %4: s32* = add %2, %3
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %0, %5
  cond_br %6, ^bb2(), ^bb1()
^bb1():
  br ^bb3(%4)
^bb2():
  %7: s32 = const {value=4}
  %8: s32* = add %4, %7
  br ^bb3(%8)
^bb3(%9: s32*):
  %10: s32 = load %9 {off=0, signed=true, width=4}
  store %1, %10 {off=0, width=4}
  ret
}
`;

test('an address feeder is refused', () => {
  expect(emit(ADDRFEED, true)).toBe(emit(ADDRFEED, false));
  expect(hasMergeFeedHome(parse(ADDRFEED))).toBe(false);
});

// A shape `coneHoldsAddr` does NOT cover: the pointer is loaded from a pointer param, so there is
// no gaddr/laddr anywhere and only `rendersAsAddress` refuses it. A scope boundary, not a wrong
// rendering — the backend does re-derive the byte cast on a homed pointer.
const LOADPTR = `fn loadptr {
^bb0(%0: s32, %1: s32**, %9: s32*):
  %L: s32* = load %1 {off=0, width=4, signed=false}
  %c: s32 = const {value=6}
  %P: s32* = add %L, %c
  %z: s32 = const {value=0}
  %t: u32 = icmp_eq %0, %z
  cond_br %t, ^bb2(), ^bb1()
^bb1():
  br ^bb3(%P)
^bb2():
  %d: s32 = const {value=2}
  %Q: s32* = add %P, %d
  br ^bb3(%Q)
^bb3(%p: s32*):
  %R: s32 = load %p {off=0, width=2, signed=true}
  store %9, %R {off=0, width=4}
  ret
}
`;

test('a pointer feeder with no gaddr in its cone is refused too', () => {
  expect(emit(LOADPTR, true)).toBe(emit(LOADPTR, false));
  expect(hasMergeFeedHome(parse(LOADPTR))).toBe(false);
});

// ── refusal: a memory read ───────────────────────────────────────────────────────────────────
// WHERE a read happens is the read rules' question (`/inplace`, readsStayWhereWritten): moving one
// to a dominating block runs it on paths the asm never ran it on.
const READFEED = `fn readfeed {
^bb0(%0: s32, %1: s32*):
  %2: s32 = load %1 {off=8, signed=true, width=4}
  %3: s32 = const {value=0}
  %4: u32 = icmp_eq %0, %3
  cond_br %4, ^bb2(), ^bb1()
^bb1():
  br ^bb3(%2)
^bb2():
  %5: s32 = const {value=1}
  %6: s32 = or %2, %5
  br ^bb3(%6)
^bb3(%7: s32):
  store %1, %7 {off=0, width=4}
  ret
}
`;

test('a memory read feeder is refused', () => {
  const on = emit(READFEED, true);
  expect(on).toBe(emit(READFEED, false));
  expect(hasMergeFeedHome(parse(READFEED))).toBe(false);
});

// ── refusal: a shared SUBEXPRESSION no edge carries ──────────────────────────────────────────
// Both arms derive from one dominating value and neither passes it on: the value is not the merge
// variable on any path, so nothing says the compiler reserved a register for it across the branch.
// `armkeep` is the row that prices hoisting this class — agbcc keeps both copies.
const SUBEXPR = `fn subexpr {
^bb0(%0: s32, %1: s32, %2: s32*):
  %3: s32 = const {value=3}
  %4: s32 = shl %1, %3
  %5: s32 = const {value=0}
  %6: u32 = icmp_eq %0, %5
  cond_br %6, ^bb2(), ^bb1()
^bb1():
  %7: s32 = const {value=1}
  %8: s32 = or %4, %7
  br ^bb3(%8)
^bb2():
  %9: s32 = const {value=2}
  %10: s32 = or %4, %9
  br ^bb3(%10)
^bb3(%11: s32):
  store %2, %11 {off=0, width=4}
  ret
}
`;

test('a shared subexpression no edge carries is refused', () => {
  expect(emit(SUBEXPR, true)).toBe(emit(SUBEXPR, false));
  expect(hasMergeFeedHome(parse(SUBEXPR))).toBe(false);
});

// ── a def the join's arms do not all reach ──────────────────────────────────────────────────
// The def block dominates TWO of the join's three predecessors, not the join: a default set
// inside the outer arm and then overridden by a read-modify-write of itself, while the third arm
// assigns its own value. `if (a0) { v = 0x80 << 3; if (a1 < 0) v |= 0x80 << 4; } else v = 0;` —
// agbcc keeps both constants and the `orr`, so the per-edge copies (`v = K1 | K2` / `v = K1`) are
// a different object.
const NODOM = `fn nodom {
^bb0(%0: s32, %1: s32, %9: s32*):
  %z: s32 = const {value=0}
  %t0: u32 = icmp_eq %0, %z
  cond_br %t0, ^bb4(), ^bb1()
^bb1():
  %c1: s32 = const {value=128}
  %A: s32 = shl %c1 {imm=3}
  %t1: u32 = icmp_slt %1, %z
  cond_br %t1, ^bb3(), ^bb2()
^bb2():
  br ^bb5(%A)
^bb3():
  %c8: s32 = const {value=128}
  %c9: s32 = shl %c8 {imm=4}
  %B: s32 = or %A, %c9
  br ^bb5(%B)
^bb4():
  %c0: s32 = const {value=0}
  br ^bb5(%c0)
^bb5(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a default set inside an arm homes, and its override reads it', () => {
  expect(hasMergeFeedHome(parse(NODOM))).toBe(true);
  const off = emit(NODOM, false);
  expect(off).toContain('v0 = 128 << 3 | 128 << 4;');
  const on = emit(NODOM, true);
  expect(count(on, '128 << 3')).toBe(1);
  expect(on).toMatch(/v0 = 128 << 3;\s*\n\s+if \(a1 < 0\) v0 = v0 \| 128 << 4;/);
  expect(on).toMatch(/} else {\s*\n\s+v0 = 0;/);
});

// The same default in a switch case, sa3:sub_804D360's shape: the case sets K1 and ors K2 in
// under a test, the other case and the default edge carry their own values.
const CASERMW = `fn casermw {
^bb0(%0: s32, %1: s32, %9: s32*):
  %z0: s32 = const {value=0}
  switch_br %0, ^bb1(), ^bb2(), ^bb5(%z0) {cases=[0;1]}
^bb1():
  %c1: s32 = const {value=128}
  %A: s32 = shl %c1 {imm=3}
  %c2: s32 = const {value=2}
  %t1: u32 = icmp_eq %1, %c2
  cond_br %t1, ^bb3(), ^bb5(%A)
^bb3():
  %c8: s32 = const {value=128}
  %c9: s32 = shl %c8 {imm=4}
  %B: s32 = or %A, %c9
  br ^bb5(%B)
^bb2():
  %c7: s32 = const {value=7}
  br ^bb5(%c7)
^bb5(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a default set inside a switch case homes, and its override reads it', () => {
  expect(hasMergeFeedHome(parse(CASERMW))).toBe(true);
  const on = emit(CASERMW, true);
  expect(count(on, '128 << 3')).toBe(1);
  expect(on).toMatch(/v0 = 128 << 3;\s*\n\s+if \(a1 == 2\) v0 = v0 \| 128 << 4;/);
});

// The scope is not constants-only: a pure non-constant default homes the same way.
const NODOMVAR = NODOM.replace(
  '  %c1: s32 = const {value=128}\n  %A: s32 = shl %c1 {imm=3}',
  '  %c1: s32 = const {value=1}\n  %A: s32 = and %1, %c1',
);

test('a non-constant default set inside an arm homes too', () => {
  expect(NODOMVAR).toContain('and %1, %c1');
  expect(hasMergeFeedHome(parse(NODOMVAR))).toBe(true);
  expect(emit(NODOMVAR, true)).toMatch(/v0 = a1 & 1;\s*\n\s+if \(a1 < 0\) v0 = v0 \| 128 << 4;/);
});

// ── `/merge-above`: both kinds in one function ────────────────────────────────────────────────
// A value computed in the entry and merged by one join (armexpr's kind), then a default set inside
// an arm and overridden by a read-modify-write (nodom's kind). `/merge-home` homes both; the
// restriction homes the first alone and leaves the arm default per edge, the spelling
// `/merge-home` offered before it reached arm defaults (pokeemerald:GetMoveTarget).
const MIXED = `fn mixed {
^bb0(%0: s32, %1: s32, %9: s32*):
  %z: s32 = const {value=0}
  %one: s32 = const {value=1}
  %D: s32 = and %1, %one
  %t9: u32 = icmp_eq %0, %z
  cond_br %t9, ^bb7(), ^bb6()
^bb6():
  %c4: s32 = const {value=4}
  %E: s32 = or %D, %c4
  br ^bb8(%E)
^bb7():
  store %9, %one {off=8, width=4}
  br ^bb8(%D)
^bb8(%q: s32):
  store %9, %q {off=4, width=4}
  %t0: u32 = icmp_eq %1, %z
  cond_br %t0, ^bb4(), ^bb1()
^bb1():
  %c1: s32 = const {value=128}
  %A: s32 = shl %c1 {imm=3}
  %t1: u32 = icmp_slt %0, %z
  cond_br %t1, ^bb3(), ^bb2()
^bb2():
  br ^bb5(%A)
^bb3():
  %c8: s32 = const {value=128}
  %c9: s32 = shl %c8 {imm=4}
  %B: s32 = or %A, %c9
  br ^bb5(%B)
^bb4():
  %c0: s32 = const {value=0}
  br ^bb5(%c0)
^bb5(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('/merge-above homes the value above the branch and leaves the arm default per edge', () => {
  expect(hasMergeFeedHome(parse(MIXED))).toBe(true);
  expect(hasMergeFeedHomeAbove(parse(MIXED))).toBe(true);
  const all = emit(MIXED, true);
  expect(count(all, '128 << 3')).toBe(1);
  const above = emit(MIXED, true, true, true);
  expect(above).toMatch(/v\d = a1 & 1;/);
  expect(count(above, 'a1 & 1')).toBe(1);
  expect(count(above, '128 << 3')).toBe(2);
  expect(above).toContain('128 << 3 | 128 << 4;');
  // a third tree: neither the default's nor `/merge-home`'s
  expect(above).not.toBe(all);
  expect(above).not.toBe(emit(MIXED, false));
});

test('/merge-above is not offered where it would build an existing tree', () => {
  // only an arm default: the restriction homes nothing, the default's tree
  expect(hasMergeFeedHomeAbove(parse(NODOM))).toBe(false);
  expect(emit(NODOM, true, true, true)).toBe(emit(NODOM, false));
  // only a value above the branch: the restriction homes the whole scope, `/merge-home`'s tree
  expect(hasMergeFeedHomeAbove(parse(ARMEXPR))).toBe(false);
  expect(emit(ARMEXPR, true, true, true)).toBe(emit(ARMEXPR, true));
});

// ── the COPY-SITE count: how many places the slot's edge assignments render ───────────────────
// `predecessors` lists a block once per successor EDGE, so a join two of one block's edges reach
// appears twice there; walking that against the same block's successors tallies each of those
// edges twice, and a value carried on ONE of them satisfies both halves of the evidence. These
// three pin the count against the shapes where an edge count and a render count come apart.

// One `cond_br` whose two arms both target the join, each carrying its OWN value. `%A` is the
// shared subexpression (rendered twice, carried by neither); `%X` and `%Y` render once each.
const TWOEDGE = `fn twoedge {
^bb0(%0: s32, %1: s32, %9: s32*):
  %c1: s32 = const {value=1}
  %A: s32 = and %1, %c1
  %c2: s32 = const {value=8}
  %X: s32 = or %A, %c2
  %c3: s32 = const {value=16}
  %Y: s32 = or %A, %c3
  %z: s32 = const {value=0}
  %t: u32 = icmp_eq %0, %z
  cond_br %t, ^bb3(%X), ^bb3(%Y)
^bb3(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a value ONE edge carries is not homed, however many edges the join has', () => {
  expect(emit(TWOEDGE, true)).toBe(emit(TWOEDGE, false));
  expect(hasMergeFeedHome(parse(TWOEDGE))).toBe(false);
});

// A `switch_br` naming the join in two table slots — `case 0: case 1:` sharing one body, which
// structure.ts's Regime B emits ONCE (and refuses outright if the two slots' args disagree). Two
// edges, ONE copy: the value is rendered once, so the duplication evidence is absent.
const SWDUP = `fn swdup {
^bb0(%0: s32, %1: s32, %9: s32*):
  %c1: s32 = const {value=1}
  %A: s32 = and %1, %c1
  %c8: s32 = const {value=8}
  %X: s32 = or %A, %c8
  switch_br %0, ^bb3(%X), ^bb3(%X), ^bb2() {cases=[0;1]}
^bb2():
  %c2: s32 = const {value=2}
  br ^bb3(%c2)
^bb3(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('two case labels sharing one body are ONE copy site, not two', () => {
  const off = emit(SWDUP, false);
  expect(off).toMatch(/case 0:\s*\n\s+case 1:\s*\n\s+v0 = a1 & 1 \| 8;/);
  expect(emit(SWDUP, true)).toBe(off);
  expect(hasMergeFeedHome(parse(SWDUP))).toBe(false);
});

// A `switch_br` whose DEFAULT slot names the join a case slot already names. Regime B groups only
// the CASE slots (`succ.slice(0, -1)`) and then emits the default as an entry of its own with its
// own edge copies, so this block's assignments render TWICE — the grouping that makes two case
// labels one arm does not reach across the default.
const SWDEFAULT = `fn swdefault {
^bb0(%0: s32, %1: s32, %9: s32*):
  %c1: s32 = const {value=1}
  %A: s32 = and %1, %c1
  %c8: s32 = const {value=8}
  %X: s32 = or %A, %c8
  switch_br %0, ^bb3(%X), ^bb2(), ^bb3(%X) {cases=[0;1]}
^bb2():
  %c2: s32 = const {value=2}
  store %9, %c2 {off=8, width=4}
  br ^bb4()
^bb3(%p: s32):
  store %9, %p {off=0, width=4}
  br ^bb4()
^bb4():
  ret
}
`;

test('the default edge is a copy site of its own, even where a case names the same block', () => {
  const off = emit(SWDEFAULT, false);
  expect(count(off, 'a1 & 1 | 8')).toBe(2);
  const on = emit(SWDEFAULT, true);
  expect(count(on, 'a1 & 1 | 8')).toBe(1);
  expect(hasMergeFeedHome(parse(SWDEFAULT))).toBe(true);
});

// ── refusal: a TRAPPING op ───────────────────────────────────────────────────────────────────
// `reevalUnsafe` is effects ∪ reads ∪ traps, and the divides are the traps half. Homed, a
// divide becomes an unconditional statement at its def block — which raise/shortcircuit.ts or a
// fold may have made, and which the arms' own guard no longer covers.
const DIVFEED = `fn divfeed {
^bb0(%0: s32, %1: s32, %9: s32*):
  %Q: s32 = sdiv %0, %1
  %z: s32 = const {value=0}
  %t: u32 = icmp_slt %0, %z
  cond_br %t, ^bb1(), ^bb2()
^bb1():
  br ^bb3(%Q)
^bb2():
  %c4: s32 = const {value=4}
  %Y: s32 = or %Q, %c4
  br ^bb3(%Y)
^bb3(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a trapping divide is refused as a feeder', () => {
  expect(emit(DIVFEED, true)).toBe(emit(DIVFEED, false));
  expect(hasMergeFeedHome(parse(DIVFEED))).toBe(false);
});

// The same op on the other side of the question: a divide as the CONSUMER at one copy site, not as
// the feeder. A divide the ISA computes renders inline there, and the shared value under it renders
// there too — the cone walk stops descending only at an order-sensitive def.
const DIVCONE = `fn divcone {
^bb0(%0: s32, %1: s32, %2: s32, %9: s32*):
  %c1: s32 = const {value=1}
  %A: s32 = and %1, %c1
  %n: s32 = neg %A
  %S: s32 = or %n, %A
  %z: s32 = const {value=0}
  %t: u32 = icmp_eq %0, %z
  cond_br %t, ^bb2(), ^bb1()
^bb1():
  br ^bb3(%S)
^bb2():
  %Q: s32 = sdiv %S, %2
  br ^bb3(%Q)
^bb3(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a value rendered UNDER a divide at one copy site still counts as rendered there', () => {
  expect(count(emit(DIVCONE, false), '-(a1 & 1) | a1 & 1')).toBe(2);
  const on = emit(DIVCONE, true);
  expect(on).toMatch(/v0 = -\(a1 & 1\) \| a1 & 1;/);
  expect(on).toMatch(/v0 = v0 \/ a2;/);
  expect(hasMergeFeedHome(parse(DIVCONE))).toBe(true);
});

// ── refusal: an `undef` ──────────────────────────────────────────────────────────────────────
// The variation's premise is a value the source COMPUTED once above the branch. An uninitialised
// register was never computed, so homing it spells `v0 = uninit_r5;` — a copy of a value nothing
// wrote, which no asm can have.
const UNDEFFEED = `fn undeffeed {
^bb0(%0: s32, %1: s32*):
  %2: s32 = undef {key="r5"}
  %3: s32 = const {value=0}
  %4: u32 = icmp_eq %0, %3
  cond_br %4, ^bb2(), ^bb1()
^bb1():
  br ^bb3(%2)
^bb2():
  %5: s32 = const {value=1}
  %6: s32 = or %2, %5
  br ^bb3(%6)
^bb3(%7: s32):
  store %1, %7 {off=0, width=4}
  ret
}
`;

test('an uninitialised register is refused as a feeder', () => {
  expect(emit(UNDEFFEED, true)).toBe(emit(UNDEFFEED, false));
  expect(hasMergeFeedHome(parse(UNDEFFEED))).toBe(false);
});

// ── refusal: a short-circuit-guarded cone that cannot be re-evaluated ────────────────────────
// raise/shortcircuit.ts hoists the guarded arm's pure body into the block ABOVE the branch on the
// contract that the structurer inlines it back under C's own short circuit, so a value in that
// cone has a FOLD-ARTIFACT def block. Homed there it emits `v0 = *p | 1;` above `p != 0`. The
// refusal covers the cones that cannot be RE-EVALUATED — reads and traps both — and no further: a
// PURE guarded value re-spelled above the connective computes the same thing on the same paths,
// and refusing those costs `synthetic:modpow2:ido7.1` two points for no soundness gain.
const SCREAD = `fn scread {
^bb0(%0: s32*, %9: s32*, %8: s32):
  %L: s32 = load %0 {off=0, width=4, signed=true}
  %c1: s32 = const {value=1}
  %A: s32 = or %L, %c1
  %z: s32 = const {value=0}
  %ne: u32 = icmp_ne %0, %z
  %gt: u32 = icmp_sgt %A, %z
  %an: s32 = logic_and %ne, %gt
  %f: u32 = icmp_eq %an, %z
  cond_br %f, ^bb4(), ^bb1()
^bb1():
  %t2: u32 = icmp_slt %8, %z
  cond_br %t2, ^bb2(), ^bb3()
^bb2():
  br ^bb5(%A)
^bb3():
  %c4: s32 = const {value=4}
  %Y: s32 = or %A, %c4
  br ^bb5(%Y)
^bb4():
  %c0: s32 = const {value=0}
  br ^bb5(%c0)
^bb5(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a short-circuit-guarded value whose cone holds a read is refused', () => {
  expect(emit(SCREAD, true)).toBe(emit(SCREAD, false));
  expect(hasMergeFeedHome(parse(SCREAD))).toBe(false);
});

// The DIVIDE half of the same refusal, and the half that turns a re-spelling into a fault: the
// guarded cone stands on `a2 / a0` under the `a0 != 0` the source divided behind. Narrowing the
// refusal to the reads alone homes it above that guard as `v0 = a2 / a0 | 1;`.
const SCDIV = `fn scdiv {
^bb0(%0: s32, %9: s32*, %8: s32):
  %L: s32 = sdiv %8, %0
  %c1: s32 = const {value=1}
  %A: s32 = or %L, %c1
  %z: s32 = const {value=0}
  %ne: u32 = icmp_ne %0, %z
  %gt: u32 = icmp_sgt %A, %z
  %an: s32 = logic_and %ne, %gt
  %f: u32 = icmp_eq %an, %z
  cond_br %f, ^bb4(), ^bb1()
^bb1():
  %t2: u32 = icmp_slt %8, %z
  cond_br %t2, ^bb2(), ^bb3()
^bb2():
  br ^bb5(%A)
^bb3():
  %c4: s32 = const {value=4}
  %Y: s32 = or %A, %c4
  br ^bb5(%Y)
^bb4():
  %c0: s32 = const {value=0}
  br ^bb5(%c0)
^bb5(%p: s32):
  store %9, %p {off=0, width=4}
  ret
}
`;

test('a short-circuit-guarded value whose cone holds a divide is refused', () => {
  const off = emit(SCDIV, false);
  expect(off).toMatch(/if \(\(a0 != 0 && \(a2 \/ a0 \| 1\) > 0\) != 0\)/);
  expect(emit(SCDIV, true)).toBe(off);
  expect(hasMergeFeedHome(parse(SCDIV))).toBe(false);
});

// ── the gate can be starved from ABOVE: an L1 fold that deletes the merge feed ────────────────
// Everything above pins the SCOPE. This pins its REACH, which is a different failure and the one
// that actually happened: the scope was right, the variation was shipped, and it never enumerated on
// `sinkacc` or `kleod:CountCollectedGems` because `raise/const.ts` folded the accumulator's
// `add(%s = const 0, const 1)` down to `const 1` before anything asked. The feed the scope looks
// for was gone, so `hasMergeFeedHome` read false and `/merge-home` was never forked — a candidate
// nothing reports, because it was never enumerated.
//
// So this runs the REAL pre-recovery pipeline, not `parse` alone: it is a claim about what the
// passes upstream of the gate leave behind. Re-widen that fold and this goes red.
const ACCFEED = `fn accfeed {
^bb0(%0: s32, %1: s32, %2: s32*):
  %3: s32 = const {value=0}
  %4: s32 = const {value=0}
  %5: u32 = icmp_eq %0, %4
  cond_br %5, ^bb2(%3), ^bb1()
^bb1():
  %6: s32 = const {value=1}
  %7: s32 = add %3, %6
  br ^bb2(%7)
^bb2(%8: s32):
  %9: s32 = const {value=0}
  %10: u32 = icmp_eq %1, %9
  cond_br %10, ^bb4(%8), ^bb3()
^bb3():
  %11: s32 = const {value=1}
  %12: s32 = add %8, %11
  br ^bb4(%12)
^bb4(%13: s32):
  store %2, %13 {off=0, width=4}
  ret
}
`;

test('the accumulator’s init survives pre-recovery, so the gate can see the merge feed', () => {
  const fn = parse(ACCFEED);
  verify(fn);
  runPreRecovery(fn, ARMV4T_AGBCC);
  verify(fn);
  // both arms' updates survive: neither `add` was rewritten to the literal it evaluates to
  expect(fn.blocks.flatMap((b) => b.ops).filter((o) => o.opcode === 'add')).toHaveLength(2);
  expect(hasMergeFeedHome(fn)).toBe(true);
});
