// STRUCT-HARDEN: the structurer's compiler-canonicalization options — the divergent-if branch
// sense, the JOINED-if branch sense (rank.ts's /flip-join variation, threaded through
// StructureOptions rather than target data), and the arg-copy emission order. These tests prove
// the options are LOAD-BEARING — flipping each visibly changes the emitted structure — so they
// are real data, not decorative scaffolding.
// (The third option, `coalesceLoopInit`, is exercised behaviorally by the `countdown` loop fixture
// in packages/cli/test/matching/mips-controlflow.test.ts, where IDO's true keeps the induction var in its arg register;
// here it is only checked for correct target→StructureOptions projection.) Toolchain-free.
import { describe, expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { recoverTypes } from '../src/raise/recover';
import { TrackedSettings, structure } from '../src/structure/structure';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC, structureOptionsFor } from '../src/target';

function emitWith(ir: string, opts: Parameters<typeof structure>[1], hooks: Parameters<typeof structure>[2]): string {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return cBackend.emit(structure(fn, opts, hooks));
}
function emit(ir: string, opts: Parameters<typeof structure>[1]): string {
  return emitWith(ir, opts, {});
}

// A divergent if: both arms terminate (return), no reconvergence → ipdom null.
const DIVERGE = `fn diverge {
^bb0(%0: s32):
  %1: s32 = const {value=0}
  %2: u32 = icmp_slt %0, %1
  cond_br %2, ^bb1(), ^bb2()
^bb1():
  %3: s32 = const {value=7}
  ret %3
^bb2():
  ret %0
}
`;

// A merge whose two block-args are COMPUTED in the opposite order to their param positions,
// so sorting the parallel copies by computation order flips the two assignment statements.
const ARGORD = `fn argord {
^bb0(%0: s32, %1: s32):
  %2: s32 = add %1, %0
  %3: s32 = add %0, %1
  br ^bb1(%3, %2)
^bb1(%4: s32, %5: s32):
  %6: s32 = mul %4, %5
  ret %6
}
`;

// One DIVERGENT if (arms both return) and one JOINED if (arms reconverge on the final ret) in a
// single function, so the two sense options can be shown independent.
const BOTHIFS = `fn bothifs {
^bb0(%0: s32, %1: s32*):
  %2: s32 = const {value=0}
  %3: u32 = icmp_slt %0, %2
  cond_br %3, ^bb1(), ^bb2()
^bb1():
  %4: s32 = const {value=7}
  ret %4
^bb2():
  %5: u32 = icmp_sgt %0, %2
  cond_br %5, ^bb3(), ^bb4()
^bb3():
  %6: s32 = const {value=1}
  store %1, %6 {off=0, width=4}
  br ^bb5()
^bb4():
  %7: s32 = const {value=2}
  store %1, %7 {off=0, width=4}
  br ^bb5()
^bb5():
  ret %0
}
`;
describe('STRUCT-HARDEN: the compiler behaviors are load-bearing', () => {
  test('preserveDivergentBranchSense flips branch direction on a divergent if', () => {
    // true (IDO/MIPS behavior, and the safe default): reproduce the source forward-branch by
    // negating the condition and putting the taken arm as the `else`.
    expect(emit(DIVERGE, { tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: true }) })).toBe(
      's32 diverge(s32 a0) {\n    if (a0 >= 0) {\n        return a0;\n    } else {\n        return 7;\n    }\n}\n',
    );
    // false: emit the positive form (a compiler that canonicalizes branches the other way).
    expect(emit(DIVERGE, { tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: false }) })).toBe(
      's32 diverge(s32 a0) {\n    if (a0 < 0) {\n        return 7;\n    } else {\n        return a0;\n    }\n}\n',
    );
  });

  test('negateJoinedBranchSense flips a JOINED if and leaves the divergent sense independent', () => {
    // The four sense combinations are four DISTINCT spellings: each option moves exactly its own
    // if class. Without the ipd guard on the joined branch, flip-join would re-negate a
    // divergent if whose preserve pin is false — collapsing {divergent flipped × joined flipped}
    // into a duplicate.
    const four = [
      emit(BOTHIFS, {
        tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: true, negateJoinedBranchSense: false }),
      }),
      emit(BOTHIFS, {
        tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: true, negateJoinedBranchSense: true }),
      }),
      emit(BOTHIFS, {
        tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: false, negateJoinedBranchSense: false }),
      }),
      emit(BOTHIFS, {
        tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: false, negateJoinedBranchSense: true }),
      }),
    ];
    expect(new Set(four).size).toBe(4);
    // flipping the JOINED option alone never touches the divergent if's spelling
    const divergentLine = (src: string) => src.split('\n').find((l) => l.includes('if ('));
    expect(divergentLine(four[0])).toBe(divergentLine(four[1]));
    expect(divergentLine(four[2])).toBe(divergentLine(four[3]));
    // and a one-armed if never flips: the DIVERGE fixture is joined-flip-invariant. Both values
    // stated explicitly — against `{}` this would compare the default against itself.
    expect(emit(DIVERGE, { tracked: TrackedSettings.fixed({ negateJoinedBranchSense: true }) })).toBe(
      emit(DIVERGE, { tracked: TrackedSettings.fixed({ negateJoinedBranchSense: false }) }),
    );
  });

  test('branchSenseFlipSites overrides ONE site, leaving its neighbour on the boolean', () => {
    // The per-SITE seam: a function-wide boolean cannot spell a function whose two `if`s were
    // written in opposite senses, and BOTHIFS holds one of each class. Flipping site 0 alone
    // must reproduce site 1's boolean spelling exactly and nothing else.
    const sites: { ordinal: number; joined: boolean; negated: boolean }[] = [];
    const both = emitWith(BOTHIFS, {}, { onBranchSenseSite: (x) => sites.push(x) });
    // The INNER (joined) if is site 0: both arms are structured before the outer if's own sense
    // is decided, so the walk reaches the nested site first. That is the numbering the masks mean.
    expect(sites.map((x) => `${x.ordinal}${x.joined ? 'J' : 'D'}`)).toEqual(['0J', '1D']);
    expect(emit(BOTHIFS, { branchSenseFlipSites: new Set([0]) })).toBe(
      emit(BOTHIFS, { tracked: TrackedSettings.fixed({ negateJoinedBranchSense: false }) }),
    );
    expect(emit(BOTHIFS, { branchSenseFlipSites: new Set([1]) })).toBe(
      emit(BOTHIFS, {
        tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: false, negateJoinedBranchSense: true }),
      }),
    );
    // An ordinal past the last site is inert rather than an error — the enumeration hands the
    // same mask to every function, and a function with fewer sites simply re-spells the default.
    expect(emit(BOTHIFS, { branchSenseFlipSites: new Set([9]) })).toBe(both);
  });

  test('the joined sense DEFAULTS to the divergent one', () => {
    // The joined option's zero point, not a second constant: the layout evidence a joined `if` leaves is
    // the evidence the divergent case already reads, so an absent option spells both classes the
    // same way and a target that opts out of one opts out of both.
    expect(emit(BOTHIFS, {})).toBe(
      emit(BOTHIFS, { tracked: TrackedSettings.fixed({ negateJoinedBranchSense: true }) }),
    );
    expect(emit(BOTHIFS, { tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: false }) })).toBe(
      emit(BOTHIFS, {
        tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: false, negateJoinedBranchSense: false }),
      }),
    );
  });

  test('orderArgCopiesByWriteOrder flips the order of independent edge assignments', () => {
    // ARGORD is PARSED IR, so its predecessor is UNMEASURED and the sort takes the def-position
    // proxy: the copy whose value is defined FIRST in the predecessor is emitted first — here v1
    // (= a1 + a0, the first add) precedes v0 (= a0 + a1, the second add). What the frontend's
    // write-order record does on a MEASURED pred is pinned in structure-goldens.test.ts; this test
    // owns the flag, which turns the whole sort on and off.
    expect(emit(ARGORD, { orderArgCopiesByWriteOrder: true })).toContain('v1 = a1 + a0;\n    v0 = a0 + a1;');
    // false: emit in source/param order — v0 (param 0) before v1 (param 1).
    expect(emit(ARGORD, { orderArgCopiesByWriteOrder: false })).toContain('v0 = a0 + a1;\n    v1 = a1 + a0;');
  });

  test('absent compiler behaviors default to true', () => {
    // A caller passing no option must get exactly the option-true behavior.
    expect(emit(DIVERGE, {})).toBe(
      emit(DIVERGE, { tracked: TrackedSettings.fixed({ preserveDivergentBranchSense: true }) }),
    );
    expect(emit(ARGORD, {})).toBe(emit(ARGORD, { orderArgCopiesByWriteOrder: true }));
  });
});

describe("STRUCT-HARDEN: structureOptionsFor projects a target's compilerBehaviors", () => {
  test('every compilerBehaviors field flows into StructureOptions (no field dropped)', () => {
    for (const t of [ARMV4T_AGBCC, MIPS_IDO, MIPS_GCC]) {
      const opts = structureOptionsFor(t, false);
      expect(opts.returnsVoid).toBe(false);
      // The projection carries each behavior verbatim — this is the ONE seam target→structurer.
      expect(opts.coalesceLoopInit).toBe(t.compilerBehaviors.coalesceLoopInit);
      expect(opts.tracked?.read('preserveDivergentBranchSense')).toBe(
        t.compilerBehaviors.preserveDivergentBranchSense ?? true,
      );
      expect(opts.orderArgCopiesByWriteOrder).toBe(t.compilerBehaviors.orderArgCopiesByWriteOrder);
    }
  });

  test("coalesceLoopInit is the bag's REAL distinguishing inhabitant (differs across compilers)", () => {
    // The compilerBehaviors bag is earned only if at least one compiler behavior actually differs between real
    // targets (else it is uniform scaffolding). The BEHAVIORAL proof that this value changes
    // codegen is the `countdown` fixture (mips-controlflow.test.ts), byte-exact only because IDO's
    // true keeps the induction var in a0. The two branch/arg options are, by contrast, uniform-true
    // today.
    expect(MIPS_IDO.compilerBehaviors.coalesceLoopInit).toBe(true);
    expect(MIPS_GCC.compilerBehaviors.coalesceLoopInit).toBe(true); // corpus-offline: gcc-gcd.asm
    expect(ARMV4T_AGBCC.compilerBehaviors.coalesceLoopInit).toBe(false);
    // …and the two branch/arg options are genuinely uniform across every real compiler (the honest
    // scaffolding claim — no target sets either false today). For the copy order that is not the
    // whole story and must not be read as one: WHICH order a measured edge takes is two-sided
    // inside a single compiler (mwcc rows on both sides), so it is refereed per row by rank.ts's
    // `/copy-defpos` candidate — this flag only says whether the sort runs at all:
    for (const t of [ARMV4T_AGBCC, MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
      expect(t.compilerBehaviors.preserveDivergentBranchSense).toBe(true);
      expect(t.compilerBehaviors.orderArgCopiesByWriteOrder).toBe(true);
    }
  });
});
