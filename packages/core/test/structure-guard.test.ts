// Structurer crash-hardening + loop recovery (P1–P3). Control flow the structurer cannot recover
// must BAIL EXPLICITLY (a catchable StructureError), never stack-overflow (an unrecovered
// multi-block back-edge means unbounded recursion in `structureRegion` — RangeError) — and the
// shapes it CAN recover must produce the right loop. Irreducible cycles always decline loud.
//
// Toolchain-free: the CFG is built from canonical IR text, so this runs on any machine.
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { recoverTypes } from '../src/raise/recover';
import { StructureError, structure } from '../src/structure/structure';

// A test-at-top `while`: header ^bb1 tests i<n, body ^bb2 increments and loops back. Also pins the
// F3 polarity invariant: the continue edge is the TAKEN body edge, so the condition stays `<`
// (NOT the self-loop-relative negation → `>=`).
const TEST_AT_TOP_WHILE = `fn loopmulti {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  br ^bb1(%1)
^bb1(%2: s32):
  %3: u32 = icmp_slt %2, %0
  cond_br %3, ^bb2(%2), ^bb3(%2)
^bb2(%4: s32):
  %5: s32 = const {value=1}
  %6: s32 = add %4, %5
  br ^bb1(%6)
^bb3(%7: s32):
  ret %7
}
`;

// A bottom-test loop (do-while): body ^bb1 runs first (entered unconditionally), the test is in the
// latch ^bb2 at the BOTTOM. P2 recovers this as `do { … } while (cond);`.
const BOTTOM_TEST_DOWHILE = `fn dowhileshape {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  br ^bb1(%0, %1)
^bb1(%2: s32, %3: s32):
  %4: s32 = add %3, %2
  br ^bb2(%2, %4)
^bb2(%5: s32, %6: s32):
  %7: s32 = const {value=1}
  %8: s32 = sub %5, %7
  %9: u32 = icmp_sge %8, %6
  cond_br %9, ^bb1(%8, %6), ^bb3(%6)
^bb3(%10: s32):
  ret %10
}
`;

// A NESTED loop (outer header ^bb1, inner loop ^bb2↔^bb3). P3 RECOVERS this — the outer `while` whose
// body is the inner `while` (the inner is properly contained). This fixture's outer back-edge carries
// the outer counter UNCHANGED (a degenerate/infinite outer loop) — recovery must reproduce that exactly.
const NESTED_LOOP = `fn nestedshape {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  br ^bb1(%1)
^bb1(%2: s32):
  %3: u32 = icmp_slt %2, %0
  cond_br %3, ^bb2(%2, %2), ^bb4(%2)
^bb2(%4: s32, %5: s32):
  %6: u32 = icmp_slt %5, %0
  cond_br %6, ^bb3(%4, %5), ^bb1(%4)
^bb3(%7: s32, %8: s32):
  %9: s32 = const {value=1}
  %10: s32 = add %8, %9
  br ^bb2(%7, %10)
^bb4(%11: s32):
  ret %11
}
`;

// An IRREDUCIBLE loop: ^bb1 and ^bb2 form a cycle entered at BOTH blocks from ^bb0, so no single block
// dominates the cycle — there is no reducible header. This must ALWAYS decline (loud-fail); it pins
// the StructureError path that reducible-nesting recovery (P3) must never absorb.
const IRREDUCIBLE = `fn irred {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  %2: u32 = icmp_sgt %0, %1
  cond_br %2, ^bb1(%0), ^bb2(%0)
^bb1(%3: s32):
  %4: s32 = const {value=1}
  %5: s32 = sub %3, %4
  br ^bb2(%5)
^bb2(%6: s32):
  %7: s32 = const {value=0}
  %8: u32 = icmp_sgt %6, %7
  cond_br %8, ^bb1(%6), ^bb3(%6)
^bb3(%9: s32):
  ret %9
}
`;

// A MERGED-RETURN loop (agbcc's shared epilogue): header ^bb1 tests `(v & 1) == 0`; the else-arm ^bb2
// (`return i`) and the bound-exit ^bb4 (`return 0`) BOTH trampoline through the one `ret` block ^bb5.
// P2 recovers this as a `while` with an in-body early `return` — the return-trampoline unlock, not a
// `break` to a live merge. (This is the shape of pokeemerald's `CountTrailingZeroBits`.)
const MERGED_RETURN_LOOP = `fn earlyret {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  %2: s32 = const {value=1}
  br ^bb1(%0, %1)
^bb1(%3: s32, %4: s32):
  %5: s32 = and %3, %2
  %6: s32 = const {value=0}
  %7: u32 = icmp_eq %5, %6
  cond_br %7, ^bb3(), ^bb2()
^bb2():
  br ^bb5(%4)
^bb3():
  %8: s32 = shr_u %3 {imm=1}
  %9: s32 = const {value=1}
  %10: s32 = add %4, %9
  %11: u32 = zext %10 {width=8}
  %12: u32 = const {value=31}
  %13: u32 = icmp_ule %11, %12
  cond_br %13, ^bb1(%8, %11), ^bb4()
^bb4():
  %14: s32 = const {value=0}
  br ^bb5(%14)
^bb5(%15: s32):
  ret %15
}
`;

// A latch that conditionally BREAKS to the loop's live exit block (not a return): the body's second
// cond_br has one edge back to the header (continue) and one to the loop exit ^bb4 that carries on to
// post-loop code. P2 emits a `break;` (the exit block is structured ONCE after the loop). Distinct from
// the merged-return shape above, where the second exit is a `return` trampoline.
const LATCH_BREAK = `fn latchbreak {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  br ^bb1(%0, %1)
^bb1(%2: s32, %3: s32):
  %4: s32 = const {value=0}
  %5: u32 = icmp_ne %2, %4
  cond_br %5, ^bb2(%2, %3), ^bb4(%3)
^bb2(%6: s32, %7: s32):
  %8: s32 = add %7, %6
  %9: s32 = const {value=1}
  %10: s32 = sub %6, %9
  %11: s32 = const {value=100}
  %12: u32 = icmp_sgt %8, %11
  cond_br %12, ^bb4(%8), ^bb1(%10, %8)
^bb4(%13: s32):
  ret %13
}
`;

// SOUNDNESS (pre-update-read hazard): a conditional-latch loop
// whose EXIT TEST reads the PRE-update induction value (`%6`, the loop-top counter) while the update
// decrements it (`%10 = %6 - 1`). Emitting the update before the test would make `if (v0 <= 3) break;`
// read the DECREMENTED v0 → break one iteration early (a silent miscompile). Contrast
// MERGED_RETURN_LOOP, whose test reads the POST-update back-edge arg (safe).
const PREUPDATE_READ_HAZARD = `fn breakoldval {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  br ^bb1(%0, %1)
^bb1(%2: s32, %3: s32):
  %4: s32 = const {value=0}
  %5: u32 = icmp_ne %2, %4
  cond_br %5, ^bb2(%2, %3), ^bb4(%3)
^bb2(%6: s32, %7: s32):
  %8: s32 = add %7, %6
  %9: s32 = const {value=1}
  %10: s32 = sub %6, %9
  %11: s32 = const {value=3}
  %12: u32 = icmp_sle %6, %11
  cond_br %12, ^bb4(%8), ^bb1(%10, %8)
^bb4(%13: s32):
  ret %13
}
`;

test('P1 recovers a test-at-top `while`', () => {
  const fn = parse(TEST_AT_TOP_WHILE);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  // The recovered test-at-top `while` (init `v0=0` before it, increment `v0=v0+1` as its last body stmt)
  // is re-spelled as a `for` by recognizeForLoops — a pure cosmetic re-bracketing, same semantics.
  expect(src).toBe(
    's32 loopmulti(s32 a0) {\n    s32 v0;\n    for (v0 = 0; v0 < a0; v0 = v0 + 1) {\n    }\n    return v0;\n}\n',
  );
});

test('P2 recovers a bottom-test `do-while`', () => {
  const fn = parse(BOTTOM_TEST_DOWHILE);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  // Body runs before the test; the update (`v0 = v0 - 1`) sits at the bottom of the body and the
  // loop-continue condition is read post-update on the header var names.
  expect(src).toContain('do {');
  expect(src).toContain('} while (v0 >= v1);');
  expect(src).not.toContain('while (1)'); // not an infinite-loop fallback
});

test('P2 recovers a merged-return loop with an in-body early `return` (return-trampoline)', () => {
  const fn = parse(MERGED_RETURN_LOOP);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  expect(src).toContain('while ((v0 & 1) == 0) {'); // header test kept as the loop condition
  expect(src).toContain('if (v1 > 31) {'); // the bound exit becomes an in-body early return
  expect(src).toContain('return v1;'); // both exits return (the else-arm value merge)
  expect(src).not.toContain('break;'); // it is a RETURN trampoline, not a break
  // update lands before the bound test: shift then increment, then the conditional return.
  // The `(u32)` is load-bearing, not decoration: the op is `shr_u` and `v0` is declared `s32`, so
  // the bare `v0 >> 1` is C's ARITHMETIC shift — `asr` where the asm had `lsr`, and a different
  // value for a negative `v0`.
  expect(src).toContain('v0 = (u32)v0 >> 1;');
  expect(src).toContain('v1 = (u8)(v1 + 1);');
});

test("P2 recovers a conditional latch `break` to the loop's live exit", () => {
  const fn = parse(LATCH_BREAK);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  expect(src).toBe(
    's32 latchbreak(s32 a0) {\n    s32 v0;\n    s32 v1;\n    v0 = a0;\n    v1 = 0;\n' +
      '    while (v0 != 0) {\n        v1 = v1 + v0;\n        v0 = v0 - 1;\n        if (v1 > 100) break;\n    }\n    return v1;\n}\n',
  );
});

test('P2 keeps the update BEHIND an exit test that reads the pre-update induction value', () => {
  const fn = parse(PREUPDATE_READ_HAZARD);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  // The exit test reads `%6` (loop-top counter) while the update overwrites its name with `%6 - 1`,
  // so the conditional-latch form — which hoists the update ahead of the test — is refused. The
  // break is spelled ahead of the update instead, which is what the IR says; the decrement must NOT
  // precede the test.
  expect(src).toBe(
    's32 breakoldval(s32 a0) {\n    s32 v0;\n    s32 v1;\n    v0 = a0;\n    v1 = 0;\n' +
      '    while (v0 != 0) {\n        if (v0 <= 3) {\n            v1 = v1 + v0;\n            break;\n' +
      '        }\n        v1 = v1 + v0;\n        v0 = v0 - 1;\n    }\n    return v1;\n}\n',
  );
});

// Two CRITICAL dropped-phi-copy miscompiles, regression-locked.
// F1: a test-at-top header that COMPUTES a value (i+1) and carries it into the body on a non-identity
// block-arg. The header→bodyEntry copy must open the loop body; dropping it reads an uninitialised local.
const F1_HEADER_CARRIES_COMPUTED = `fn f1 {
^bb0(%0: s32, %1: s32*):
  %2: s32 = const {value=0}
  br ^bb1(%2)
^bb1(%3: s32):
  %4: s32 = const {value=1}
  %5: s32 = add %3, %4
  %6: u32 = icmp_slt %3, %0
  cond_br %6, ^bb2(%3, %5), ^bb3(%3)
^bb2(%7: s32, %8: s32):
  store %1, %8 {off=0, width=4}
  br ^bb1(%8)
^bb3(%9: s32):
  ret %9
}
`;

// F2: a guard-fused self-loop whose EXIT param merges the guard-false value and the loop's final value.
// The header→exit copy must be emitted (under the un-rotation substitution) — dropping it returns a
// stale value; emitting it with the raw expr double-counts the decrement.
const F2_SELFLOOP_EXIT_MERGE = `fn f2 {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  %2: u32 = icmp_sgt %0, %1
  cond_br %2, ^bb1(%0), ^bb2(%0)
^bb1(%3: s32):
  %4: s32 = const {value=1}
  %5: s32 = sub %3, %4
  %6: s32 = const {value=0}
  %7: u32 = icmp_sgt %5, %6
  cond_br %7, ^bb1(%5), ^bb2(%5)
^bb2(%8: s32):
  ret %8
}
`;

test('F1: test-at-top header carrying a computed value emits the body-entry copy (no uninit read)', () => {
  const fn = parse(F1_HEADER_CARRIES_COMPUTED);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  expect(src).toContain('v1 = v0 + 1;'); // the dropped copy is restored
  expect(src).toContain('*a1 = v1;');
  expect(src).toContain('v0 = v1;');
});

test('F2: guard-fused self-loop emits the exit-merge copy under the un-rotation substitution', () => {
  const fn = parse(F2_SELFLOOP_EXIT_MERGE);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  // The self-loop (`v0=a0` init, `v0=v0-1` last body stmt) is re-spelled as a `for` by
  // recognizeForLoops; the point of this test is the exit-merge copy `a0 = v0` AFTER the loop,
  // which the re-bracketing leaves intact.
  expect(src).toContain('for (v0 = a0; v0 > 0; v0 = v0 - 1) {');
  expect(src).toContain('a0 = v0;'); // exit merge: NOT `a0 = v0 - 1` (double-count) or dropped
  expect(src).not.toContain('a0 = v0 - 1;');
});

// SOUNDNESS (cross-level name collision under coalesceLoopInit): the inner loop var (%4) is
// INITIALISED from the outer var (%1) but is a distinct variable; the outer var stays live (the
// outer latch ^bb4 reads %1 to decrement it). The inner must NOT coalesce onto the outer's name —
// else the inner loop mutates the outer variable (returns -1 instead of 0 for n>0).
const CROSS_LEVEL_COLLIDE = `fn collide2 {
^bb0(%0: s32):
  br ^bb1(%0)
^bb1(%1: s32):
  %2: s32 = const {value=0}
  %3: u32 = icmp_sgt %1, %2
  cond_br %3, ^bb2(%1), ^bb5(%1)
^bb2(%4: s32):
  %5: s32 = const {value=0}
  %6: u32 = icmp_sgt %4, %5
  cond_br %6, ^bb3(%4), ^bb4()
^bb3(%7: s32):
  %8: s32 = const {value=1}
  %9: s32 = sub %7, %8
  br ^bb2(%9)
^bb4():
  %10: s32 = const {value=1}
  %11: s32 = sub %1, %10
  br ^bb1(%11)
^bb5(%12: s32):
  ret %12
}
`;

test('does NOT coalesce an inner loop var onto a live enclosing loop var (coalesceLoopInit)', () => {
  const fn = parse(CROSS_LEVEL_COLLIDE);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn, { coalesceLoopInit: true }));
  // The OUTER var coalesces onto its init register `a0` (that's the option working); the INNER var's
  // init reads `a0`, but `a0` is excluded (live enclosing induction var) so it takes a fresh local.
  expect(src).toBe(
    's32 collide2(s32 a0) {\n    s32 v0;\n' +
      '    while (a0 > 0) {\n        for (v0 = a0; v0 > 0; v0 = v0 - 1) {\n        }\n' +
      '        a0 = a0 - 1;\n    }\n    return a0;\n}\n',
  );
});

test('fresh-locals spelling: no coalescing when coalesceLoopInit is off', () => {
  const fn = parse(CROSS_LEVEL_COLLIDE);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  expect(src).toBe(
    's32 collide2(s32 a0) {\n    s32 v0;\n    s32 v1;\n' +
      '    for (v0 = a0; v0 > 0; v0 = v0 - 1) {\n        for (v1 = v0; v1 > 0; v1 = v1 - 1) {\n        }\n' +
      '    }\n    return v0;\n}\n',
  );
});

// `/loop-in-arg` (adoptLoopInitNames) asks the coalescing on a target whose default copies: the same
// tree `coalesceLoopInit` builds, the same exclusion of a live enclosing loop variable included.
test('adoptLoopInitNames coalesces as coalesceLoopInit does', () => {
  const fn = parse(CROSS_LEVEL_COLLIDE);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn, { adoptLoopInitNames: true }));
  expect(src).toBe(cBackend.emit(structure(fn, { coalesceLoopInit: true })));
  expect(src).toContain('while (a0 > 0) {');
});

// The OFF sibling's witness: fired where a header param could have taken its entry value's name,
// never where the coalescing is already on (so `/loop-in-arg` is never structured there).
test('onLoopInitCopied fires only where a fresh name was taken over an adoptable one', () => {
  const fn = parse(CROSS_LEVEL_COLLIDE);
  verify(fn);
  recoverTypes(fn);
  let fired = 0;
  structure(fn, {}, { onLoopInitCopied: () => fired++ });
  expect(fired).toBeGreaterThan(0);
  fired = 0;
  structure(fn, { coalesceLoopInit: true }, { onLoopInitCopied: () => fired++ });
  expect(fired).toBe(0);
  fired = 0;
  structure(fn, { adoptLoopInitNames: true }, { onLoopInitCopied: () => fired++ });
  expect(fired).toBe(0);
});

test('P3 recovers a reducible nested loop (outer `while` wrapping an inner `while`)', () => {
  const fn = parse(NESTED_LOOP);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  // outer while whose body is the inner loop; the degenerate outer back-edge carries the counter
  // unchanged (`v0 = v1` with `v1 = v0`), so the recovery is an infinite outer loop — faithful to
  // the IR. The INNER loop is a clean counted loop → recognizeForLoops re-spells it `for`; the
  // OUTER correctly STAYS `while` because its last stmt `v0 = v1` is not a self-update of v0
  // (the for-recognizer's increment guard).
  expect(src).toBe(
    's32 nestedshape(s32 a0) {\n    s32 v0;\n    s32 v1;\n    s32 v2;\n    v0 = 0;\n' +
      '    while (v0 < a0) {\n        v1 = v0;\n        for (v2 = v0; v2 < a0; v2 = v2 + 1) {\n' +
      '        }\n        v0 = v1;\n    }\n    return v0;\n}\n',
  );
});

test('StructureError message names the function and points at the unsupported control flow', () => {
  const fn = parse(IRREDUCIBLE);
  recoverTypes(fn);
  try {
    structure(fn);
    throw new Error('expected structure() to throw');
  } catch (e) {
    expect(e).toBeInstanceOf(StructureError);
    expect((e as Error).message).toContain('irred');
    expect((e as Error).message).toContain('back-edge');
  }
});

// F6: the UNGUARDED self-loop is a single-block do-while (header === latch riding emitDoWhile).
// Offline CI gate for the emitter — the benchmark rows (dowhile:agbcc/mwcc, byte-exact) are the
// scoreboard; this is the loud pin (the regspell lesson: capabilities without offline pins
// regress silently).
test('F6: an unguarded self-loop structures as a single-block do-while', () => {
  const fn = parse(`fn dw {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  br ^bb1(%1, %0)
^bb1(%2: s32, %3: s32):
  %4: s32 = add %2, %3
  %5: s32 = const {value=1}
  %6: s32 = sub %3, %5
  %7: s32 = const {value=0}
  %8: u32 = icmp_sgt %6, %7
  cond_br %8, ^bb1(%4, %6), ^bb2(%4)
^bb2(%9: s32):
  ret %9
}
`);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  expect(src).toContain('do {');
  expect(src).toContain('} while (');
  expect(src).toContain('v1 - 1'); // the update renders raw inside the body
  const opens = (src.match(/\{/g) ?? []).length;
  expect((src.match(/\}/g) ?? []).length).toBe(opens);
});

test('F6: a GUARDED self-loop keeps the emitWhile un-rotation (ownership is exclusive)', () => {
  const fn = parse(`fn gw {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  %2: u32 = icmp_sgt %0, %1
  cond_br %2, ^bb1(%0), ^bb2(%0)
^bb1(%3: s32):
  %4: s32 = const {value=1}
  %5: s32 = sub %3, %4
  %6: s32 = const {value=0}
  %7: u32 = icmp_sgt %5, %6
  cond_br %7, ^bb1(%5), ^bb2(%5)
^bb2(%8: s32):
  ret %8
}
`);
  verify(fn);
  recoverTypes(fn);
  const src = cBackend.emit(structure(fn));
  expect(src).not.toContain('do {'); // the guarded path un-rotates to while/for, never do-while
});

// ── negation of a short-circuit connective (De Morgan) ──────────────────────────────────────────
//
// A source `&&` and its De Morgan dual `||` compile to the SAME branch graph, so the recognizers in
// raise/shortcircuit.ts must pick whichever the asm's branch senses spell. When the structurer then
// has to negate that condition (an empty-then peephole, a divergent-if flip, a loop-test polarity),
// wrapping it in `!` produces a spelling no author writes AND hides the dual. `negate()` therefore
// distributes instead.

// `if (a || b) return 1; else return 0;` with an EMPTY then-arm, so mkIf's peephole negates the
// connective: `if (!(a || b)) return 0;`.
const NEGATED_OR = `fn negor {
^bb0(%0: s32, %1: s32):
  %2: s32 = const {value=0}
  %3: u32 = icmp_ne %0, %2
  %4: u32 = icmp_ne %1, %2
  %5: s32 = logic_or %3, %4
  cond_br %5, ^bb1(), ^bb2()
^bb1():
  %6: s32 = const {value=1}
  ret %6
^bb2():
  %7: s32 = const {value=0}
  ret %7
}
`;

// The same shape with `&&`, which must dualize the other way.
const NEGATED_AND = NEGATED_OR.replace('logic_or', 'logic_and').replace('fn negor', 'fn negand');

const emitIr = (ir: string): string => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return cBackend.emit(structure(fn));
};

test('negating `a || b` yields `!a && !b`, not `!(a || b)`', () => {
  const out = emitIr(NEGATED_OR);
  expect(out).toContain('a0 == 0 && a1 == 0');
  expect(out).not.toContain('!(');
});

test('negating `a && b` yields `!a || !b`', () => {
  const out = emitIr(NEGATED_AND);
  expect(out).toContain('a0 == 0 || a1 == 0');
  expect(out).not.toContain('!(');
});

test('the distribution is RECURSIVE — a nested connective dualizes too', () => {
  const nested = `fn negnested {
^bb0(%0: s32, %1: s32, %2: s32):
  %3: s32 = const {value=0}
  %4: u32 = icmp_ne %0, %3
  %5: u32 = icmp_ne %1, %3
  %6: u32 = icmp_ne %2, %3
  %7: s32 = logic_and %5, %6
  %8: s32 = logic_or %4, %7
  cond_br %8, ^bb1(), ^bb2()
^bb1():
  %9: s32 = const {value=1}
  ret %9
^bb2():
  %10: s32 = const {value=0}
  ret %10
}
`;
  // !(a || (b && c))  →  !a && (!b || !c)
  expect(emitIr(nested)).toContain('a0 == 0 && (a1 == 0 || a2 == 0)');
});

test('a cast width no C type spells is a loud gap, not a `(u2)` cast', () => {
  // `zext`/`sext` carry BITS, and `(u2)` is a type no compiler has — so the emitter must not spell
  // one. No frontend produces a width outside 8/16; this is the floor under hand-written IR, and
  // `raise/narrowlocal.ts`'s `cast-width` gate is a different decision (whether to NARROW on it).
  const ir = (w: number) => `fn f {\n^bb0(%0: u16):\n  %1: s32 = zext %0 {width=${w}}\n  ret %1\n}\n`;
  const run = (w: number): string => {
    const fn = parse(ir(w));
    verify(fn);
    recoverTypes(fn);
    return cBackend.emit(structure(fn));
  };
  expect(run(16)).toMatch(/return \(u16\)a0;/);
  expect(() => run(2)).toThrow(/no C type for a 2-bit 'zext'/);
});
