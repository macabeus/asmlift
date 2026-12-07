// A NARROW DECLARED PARAMETER, extended once in the prologue. agbcc has no byte/half register
// move, so a callee declared `u8`/`s16` widens its own argument with a shift pair at the top of the
// function; folded to a `zext`/`sext`, that leaves the parameter with exactly one use — its own
// extension. Recovered as a wide parameter instead, every use has to re-spell the cast.
//
// The refusals carry the file's weight, and the ordering one is measured rather than reasoned:
// compiled with this benchmark's agbcc, `void pb(s32 *out, s32 a) { out[0]=1; out[1]=2;
// out[2]=(u8)a; }` emits mov/str/mov/str/lsl/lsr/str — the shift pair stays WHERE THE SOURCE WROTE
// IT, so a rule keyed only on "sole use, entry block" would hoist two instructions to the top. Each
// refusal is then ABLATED against its own fixture: `without` drops that one gate, and the pass must
// narrow — which is also what proves the fixture is refused by that gate alone.
//
// The structurer block pins what a narrow parameter means to the module that has to accept one:
// every other producer of an entry param types it register-wide, so nothing checked that a merged
// value fits the name it is destroyed into. Toolchain-free.
import { describe, expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { print } from '../src/ir/print';
import { T } from '../src/ir/types';
import { verify } from '../src/ir/verify';
import { without } from '../src/l3/gates';
import type { FnProto } from '../src/proto';
import { fuseParamPairs, refuseSplitWideParams } from '../src/raise/pairparams';
import {
  PARAM_READER_WIDTH_GATES,
  PARAM_WIDTH_GATES,
  narrowEntryParams,
  narrowExtendedParams,
} from '../src/raise/paramwidth';
import { recoverTypes } from '../src/raise/recover';
import { type Candidate, compareScored, enumerateCandidates } from '../src/rank';
import { structure } from '../src/structure/structure';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, type NarrowParamWitness, PPC_MWCC } from '../src/target';

// The IR below is agbcc's prologue shape unless a test says otherwise, so the default witness is
// the one agbcc declares — read OFF the target rather than spelled as a literal, so a round that
// re-measures agbcc moves these tests with it.
const AGBCC_WITNESS = ARMV4T_AGBCC.compilerBehaviors.narrowParamWitness!;

const run = (ir: string, self?: FnProto, witness: NarrowParamWitness = AGBCC_WITNESS) => {
  const fn = parse(ir);
  verify(fn);
  const n = narrowEntryParams(fn, witness, self);
  verify(fn);
  return { fn, n, ir: print(fn) };
};
/** the same pass with one gate dropped — the ablation each refusal below is measured against */
const runWithout = (ir: string, gate: string, self?: FnProto, witness: NarrowParamWitness = AGBCC_WITNESS): number => {
  const fn = parse(ir);
  verify(fn);
  return narrowEntryParams(fn, witness, self, without(PARAM_WIDTH_GATES, gate));
};
const emit = (ir: string): string => {
  const { fn } = run(ir);
  recoverTypes(fn);
  return cBackend.emit(structure(fn));
};

/** `void f(s16 d, s32 *out)` reading `d` twice — sxparam's shape. */
const PROLOGUE_S16 = `fn f {
^bb0(%0: unk32, %1: s32*):
  %2: unk32 = sext %0 {width=16}
  %3: unk32 = const {value=8}
  %4: unk32 = and %3, %2
  store %1, %4 {off=0, width=4}
  %5: unk32 = const {value=4}
  %6: unk32 = and %5, %2
  store %1, %6 {off=4, width=4}
  ret
}
`;

/** `void f(u8 a, u8 b, s32 *out)` — two extensions, one prologue. */
const PROLOGUE_TWO_U8 = `fn f {
^bb0(%0: unk32, %1: unk32, %2: s32*):
  %3: unk32 = zext %0 {width=8}
  %4: unk32 = zext %1 {width=8}
  %5: unk32 = add %3, %4
  store %2, %5 {off=0, width=4}
  ret
}
`;

/** the extension behind a store — where the SOURCE wrote the cast, not a prologue */
const BEHIND_BODY_CODE = `fn f {
^bb0(%0: unk32, %1: s32*):
  %2: unk32 = const {value=1}
  store %1, %2 {off=0, width=4}
  %3: unk32 = zext %0 {width=8}
  store %1, %3 {off=4, width=4}
  ret
}
`;

/** the entry block as a loop header: its params are merge values, not arguments */
const ENTRY_IS_JOIN = `fn f {
^bb0(%0: unk32, %1: s32*):
  %2: unk32 = sext %0 {width=16}
  store %1, %2 {off=0, width=4}
  br ^bb0(%2, %1)
}
`;

/** the parameter the pointer recovery already typed */
const PARAM_TYPED = `fn f {
^bb0(%0: s32*, %1: s32*):
  %2: unk32 = sext %0 {width=16}
  store %1, %2 {off=0, width=4}
  ret
}
`;

describe('a parameter extended in the prologue is declared at that width', () => {
  test('a sole `sext {16}` types the parameter `s16` and drops the extension', () => {
    const { n, fn, ir } = run(PROLOGUE_S16);
    expect(n).toBe(1);
    expect(fn.blocks[0].params[0].type).toEqual({ kind: 'int', width: 16, signed: true });
    expect(ir).not.toMatch(/sext/);
    // both reads now come off the parameter itself
    expect(ir).toMatch(/and %\d+, %0/);
  });

  test('…and the emitted signature carries the width, with no cast at either use', () => {
    const src = emit(PROLOGUE_S16);
    expect(src).toContain('s16 a0');
    expect(src).not.toContain('(s16)');
    expect(src).toContain('8 & a0');
    expect(src).toContain('4 & a0');
  });

  test('two `zext {8}` extensions narrow both parameters', () => {
    const { n } = run(PROLOGUE_TWO_U8);
    expect(n).toBe(2);
    expect(emit(PROLOGUE_TWO_U8)).toContain('void f(u8 a0, u8 a1, s32 *a2)');
  });

  test('a materialization among the extensions does not end the prologue', () => {
    // `s32 mask = 0;` above the chain: sa3's sub_802DFC8 puts `mov r5, #0x0` between the frame
    // setup and its `lsl/asr`, and a constant depends on nothing, so its position says nothing
    // about where the extension sits.
    const ir = PROLOGUE_S16.replace(
      '  %2: unk32 = sext %0 {width=16}',
      '  %9: unk32 = const {value=0}\n  %2: unk32 = sext %0 {width=16}',
    );
    expect(run(ir).n).toBe(1);
  });

  test('the shift kind picks the signedness and the shift amount the width', () => {
    const at = (op: string, width: number) =>
      run(PROLOGUE_S16.replace('sext %0 {width=16}', `${op} %0 {width=${width}}`)).fn.blocks[0].params[0].type;
    expect(at('sext', 8)).toEqual({ kind: 'int', width: 8, signed: true });
    expect(at('zext', 8)).toEqual({ kind: 'int', width: 8, signed: false });
    expect(at('zext', 16)).toEqual({ kind: 'int', width: 16, signed: false });
  });
});

describe('refusals', () => {
  test('a second reader of the raw parameter proves the declaration was wide', () => {
    // `d` reaches an `add` as well as the cast, so no narrow declaration can produce this asm.
    const ir = PROLOGUE_S16.replace('store %1, %6 {off=4, width=4}', 'store %1, %0 {off=4, width=4}');
    expect(run(ir).n).toBe(0);
  });

  test('an extension behind body code is where the SOURCE wrote it, not a prologue', () => {
    expect(run(BEHIND_BODY_CODE).n).toBe(0);
  });

  test('an extension outside the entry block is refused', () => {
    const ir = `fn f {
^bb0(%0: unk32, %1: s32*):
  %2: unk32 = const {value=0}
  %3: u32 = icmp_eq %2, %2
  cond_br %3, ^bb1(), ^bb2()
^bb1():
  %4: unk32 = zext %0 {width=8}
  store %1, %4 {off=0, width=4}
  br ^bb2()
^bb2():
  ret
}
`;
    expect(run(ir).n).toBe(0);
  });

  test('an entry block with a predecessor carries merge values, not arguments', () => {
    expect(run(ENTRY_IS_JOIN).n).toBe(0);
  });

  test('an extension behind a nullary call is body code', () => {
    // The scan steps over MATERIALIZATIONS, which depend on nothing. A call depends on the whole
    // machine: `void f(s32 a) { sidefx(); consume((s16)a); }` compiled with this benchmark's agbcc
    // puts the shift pair after the `bl`, and declaring `s16` there both re-spells the function's
    // ABI and costs the byte match. `opaque` is the same shape — effectful, and nullary when it
    // reads no register.
    const call = `fn f {
^bb0(%0: unk32, %1: s32*):
  %2: unk32 = call {target="g"}
  %3: unk32 = sext %0 {width=16}
  store %1, %3 {off=0, width=4}
  store %1, %2 {off=4, width=4}
  ret
}
`;
    expect(run(call).n).toBe(0);
    expect(run(call.replace('call {target="g"}', 'opaque')).n).toBe(0);
  });

  test('a width no C type spells is refused', () => {
    const ir = PROLOGUE_S16.replace('sext %0 {width=16}', 'sext %0 {width=24}');
    expect(run(ir).n).toBe(0);
  });

  test('a parameter the pointer recovery already typed is left alone', () => {
    // The typed parameter's SOLE use is the extension, so only the type stands between it and a
    // narrowing that would replace a recovered `s32 *` with `s16` — the struct/array recognizers
    // run ahead of this pass and write exactly such a type.
    expect(run(PARAM_TYPED).n).toBe(0);
  });

  test('a declared width the extension contradicts refuses the narrowing', () => {
    // `int tou8(int x){ return (unsigned char)x; }` and `u8 tou8(u8 x){ return x; }` are the same
    // bytes, so only the header separates them — and getting it wrong moves bytes in the CALLERS,
    // which this per-function pass never compiles.
    expect(run(PROLOGUE_S16, { params: ['int', 'void *'] }).n).toBe(0);
    expect(run(PROLOGUE_S16, { params: ['s16', 'void *'] }).n).toBe(1);
  });

  test('a declaration asmlift cannot read leaves the inference standing', () => {
    // A project typedef, a bare arity, a list too short for the entry: no opinion, not "wide".
    expect(run(PROLOGUE_S16, { params: ['Direction', 'void *'] }).n).toBe(1);
    expect(run(PROLOGUE_S16, { params: 2 }).n).toBe(1);
    expect(run(PROLOGUE_S16, {}).n).toBe(1);
  });
});

describe('every refusal is load-bearing', () => {
  // Each case is the fixture its refusal rejects, re-run with exactly that gate dropped: the pass
  // then narrows, which is the wrong answer the gate exists to prevent.
  const ABLATIONS: [gate: string, ir: string, self?: FnProto][] = [
    ['entry-is-join', ENTRY_IS_JOIN],
    ['param-typed', PARAM_TYPED],
    ['cast-width', PROLOGUE_S16.replace('sext %0 {width=16}', 'sext %0 {width=24}')],
    ['raw-reader', PROLOGUE_S16.replace('store %1, %6 {off=4, width=4}', 'store %1, %0 {off=4, width=4}')],
    ['proto-width', PROLOGUE_S16, { params: ['int', 'void *'] }],
    ['not-prologue', BEHIND_BODY_CODE],
  ];

  for (const [gate, ir, self] of ABLATIONS) {
    test(`without \`${gate}\` the pass narrows a parameter it must not`, () => {
      expect(run(ir, self).n).toBe(0);
      expect(runWithout(ir, gate, self)).toBe(1);
    });
  }
});

describe('the signedness variation has nothing left to ask', () => {
  // agbcc's `void f(s16 d, s32 *out) { out[0] = d; }`: the prologue extension states the
  // signedness, so pinning the parameter signed-then-unsigned would only widen it back.
  const NARROW_PARAM_ASM = 'f:\n\tlsl\tr0, r0, #0x10\n\tasr\tr0, r0, #0x10\n\tstr\tr0, [r1]\n\tbx\tlr\n';

  test('a function whose only scalar parameter is narrowed is enumerated once', () => {
    const cands = enumerateCandidates('f', NARROW_PARAM_ASM, ARMV4T_AGBCC, {});
    expect(cands.length).toBe(1);
    expect(cands[0].source).toContain('s16 a0');
  });
});

describe("a narrow parameter is not a wide value's home", () => {
  // agbcc's `s32 f(u8 x, s32 c, s32 *out) { s32 t = c ? x : 0x1234; out[0] = t; return t; }`: the
  // merge value reaches the structurer with `x` as one of its incoming arguments, and destroying
  // SSA writes the OTHER argument through whatever name the merge takes. `u8 a0` as that name
  // emits `a0 = 4660`, which agbcc truncates to 52 — silently, since it only warns.
  const MERGE_ONTO_PARAM = `fn f {
^bb0(%0: u8, %1: unk32, %2: s32*):
  %3: unk32 = const {value=0}
  %4: u32 = icmp_eq %1, %3
  cond_br %4, ^bb1(), ^bb2(%0)
^bb1():
  %5: unk32 = const {value=4660}
  br ^bb2(%5)
^bb2(%6: unk32):
  store %2, %6 {off=0, width=4}
  ret %6
}
`;

  test('a merge of the parameter with a wider value takes a fresh name', () => {
    const fn = parse(MERGE_ONTO_PARAM);
    verify(fn);
    recoverTypes(fn);
    const src = cBackend.emit(structure(fn));
    expect(src).not.toMatch(/\ba0 = /);
    expect(src).toContain('4660');
  });
});

// ── WHICH FACT SETTLES THE WIDTH IS A PER-COMPILER QUESTION ───────────────────────────────────
//
// Everything above reads the extension's POSITION, which is evidence only where a declaration's
// extension goes somewhere a body cast's never does. IDO 7.1 at -O2 leads the function with the
// `sll` for BOTH spellings, and what separates them there is a PAIR of facts, because each one
// alone has a compiled counterexample (raise/paramwidth.ts's header has the four-line table). The
// two MIPS GCCs emit one byte-identical object for both spellings and so witness nothing at all.
//
// The SAME IR stands for every case below — one parameter, `sext`, `ret`, prologue-clean and
// single-reader — which is the whole point: every gate above passes, and only the witness and the
// frontend's `Fn.paramEvidence` separate a narrowing from a miscompile.
describe('the declaration witness', () => {
  const PROLOGUE_SEXT = `fn f {
^bb0(%0: unk32):
  %1: unk32 = sext %0 {width=8}
  ret %1
}
`;
  /** the IR above with the parameter carrying whichever observations the case is about. */
  const measured = (deadHome: boolean, selfRedefined: boolean) => {
    const fn = parse(PROLOGUE_SEXT);
    verify(fn);
    fn.paramEvidence = new Map([[fn.blocks[0].params[0], { deadHome, selfRedefined }]]);
    return fn;
  };
  const declared = () => measured(true, true);

  test('agbcc narrows on POSITION — the prologue extension is its declaration', () => {
    expect(run(PROLOGUE_SEXT).n).toBe(1);
    expect(ARMV4T_AGBCC.compilerBehaviors.narrowParamWitness).toBe('prologue-extension');
  });

  test('…but not where the lift deleted body code the machine ran ahead of the extension', () => {
    // frontend/own-struct-return.ts `readBehind`: the member inserts ahead of a wide parameter's cast
    const fn = parse(PROLOGUE_SEXT);
    fn.paramEvidence = new Map([
      [fn.blocks[0].params[0], { deadHome: false, selfRedefined: false, behindDeleted: true }],
    ]);
    expect(narrowEntryParams(fn, 'prologue-extension')).toBe(0);
  });

  test('a homing compiler narrows the parameter it HOMED and widened in place', () => {
    expect(narrowEntryParams(declared(), 'home-store-and-in-place')).toBe(1);
    expect(MIPS_IDO.compilerBehaviors.narrowParamWitness).toBe('home-store-and-in-place');
  });

  test('a homing compiler refuses the parameter it did not home — that is the body cast', () => {
    // `synthetic:tos8:ido7.1`, a MATCH: its target is `sll v0,a0,0x18 / jr ra / sra v0,v0,0x18`,
    // with no `sw`. Narrowed, it recompiles to the four-instruction homing form and the row is lost.
    expect(narrowEntryParams(measured(false, false), 'home-store-and-in-place')).toBe(0);
  });

  test('…and refuses one it homed but widened SOMEWHERE ELSE — that is a 64-bit half', () => {
    // `int f(long long x){ return (signed char)x; }` is `sll v0,a1,0x18 / sra v0,v0,0x18 /
    // sw a0,0(sp) / jr ra / sw a1,4(sp)`: a1 is homed dead, and without this refusal the recovered
    // signature said `s8 a1` for a parameter declared 64 bits wide.
    expect(narrowEntryParams(measured(true, false), 'home-store-and-in-place')).toBe(0);
  });

  test('…and one it widened in place but never homed — that is a cast assigned back to the parameter', () => {
    // `int f(int x){ x = (signed char)x; return x; }` is `sll a0,a0,0x18 / jr ra / sra v0,a0,0x18`
    // — in place, no `sw`, and `int` all the way through.
    expect(narrowEntryParams(measured(false, true), 'home-store-and-in-place')).toBe(0);
  });

  test('a compiler whose two spellings are one object refuses the narrowing, measured or not', () => {
    expect(run(PROLOGUE_SEXT, undefined, 'none').n).toBe(0);
    expect(narrowEntryParams(declared(), 'none')).toBe(0);
    expect(MIPS_GCC.compilerBehaviors.narrowParamWitness).toBe('none');
  });

  test('a fn nobody measured shows NEITHER — absent reads as the refusing answer', () => {
    const fn = parse(PROLOGUE_SEXT);
    verify(fn);
    expect(fn.paramEvidence).toBeUndefined();
    expect(narrowEntryParams(fn, 'home-store-and-in-place')).toBe(0);
  });

  test('all three new refusals are load-bearing — each ablation alone narrows', () => {
    expect(runWithout(PROLOGUE_SEXT, 'no-declaration-witness', undefined, 'none')).toBe(1);
    const ablate = (gate: string, fn: ReturnType<typeof measured>) =>
      narrowEntryParams(
        fn,
        'home-store-and-in-place',
        undefined,
        PARAM_WIDTH_GATES.filter((g) => g.id !== gate),
      );
    expect(ablate('unhomed-param', measured(false, true))).toBe(1);
    expect(ablate('widened-elsewhere', measured(true, false))).toBe(1);
  });

  // The pair pins that a narrow declaration EXISTS; the extension pins the width. A wider mask on
  // the extension's result leaves the two readings indistinguishable — `int f(u16 x){ x =
  // (signed char)x; return x; }` and `int f(s8 x){ return x & 0xffff; }` compile to the same object
  // — and the narrowing is the reading that keeps the home store, so it is taken and this pins it:
  // a refusal here would fall back to `((a << 24) >> 24) & 0xffff`, four words with no `sw`.
  test('a WIDER mask on the extension is not a contradiction — both readings are one object', () => {
    const fn = parse(`fn f {
^bb0(%0: unk32):
  %1: unk32 = sext %0 {width=8}
  %2: unk32 = const {value=65535}
  %3: unk32 = and %1, %2
  ret %3
}
`);
    verify(fn);
    fn.paramEvidence = new Map([[fn.blocks[0].params[0], { deadHome: true, selfRedefined: true }]]);
    expect(narrowEntryParams(fn, 'home-store-and-in-place')).toBe(1);
    expect(fn.blocks[0].params[0].type).toEqual(T.int(8, true));
  });

  test('the evidence alone licenses nothing — every gate above still applies', () => {
    // a second reader of the raw parameter proves the declaration was wide, however it was measured
    const fn = parse(`fn f {
^bb0(%0: unk32):
  %1: unk32 = sext %0 {width=8}
  %2: unk32 = add %1, %0
  ret %2
}
`);
    verify(fn);
    fn.paramEvidence = new Map([[fn.blocks[0].params[0], { deadHome: true, selfRedefined: true }]]);
    expect(narrowEntryParams(fn, 'home-store-and-in-place')).toBe(0);
  });

  // A 64-BIT DECLARED PARAMETER IS ONE ENTRY IN THIS LIST AND TWO ARGUMENT REGISTERS, and the two
  // vocabularies meet at `declared[entry.params.indexOf(p)]`. That index is a PARAMETER position
  // ONLY WHERE `pairparams` HAS ALREADY FUSED THE PAIR, and nothing enforces that it did:
  // `pre-recovery.ts` runs `pairparams` first, but `fuseParamPairs` declines whenever either half
  // has another use, and `narrowEntryParams` never asks whether it fired. This fixture is the
  // shape that arrives here fused; the unfused one reads the declaration one slot out for every
  // parameter after the pair, which costs a narrowing rather than inventing one. That residue
  // predates the 64-bit widths and is not closed here — it is named so the next reader does not
  // take the invariant for established.
  //
  // THE WRONG ANSWER THIS FAILS ON is a `declared` list expanded to one entry per argument
  // REGISTER (`[64, 64, 16, 32]`). The `s16` then reads its neighbour's high half, the
  // `proto-width` gate sees 64 against a 16-bit extension, and the narrowing that must happen
  // does not — `n` is 0 and the signature keeps a register-wide second parameter.
  test('a `long long` ahead of a narrow parameter does not shift the narrow one’s declaration', () => {
    const fn = parse(`fn f {
^bb0(%0: unk32, %1: unk32, %2: unk32, %3: s32*):
  %6: unk32 = sext %2 {width=16}
  %4: unk64 = concat %0, %1
  %5: unk32 = lo32 %4
  %7: unk32 = add %5, %6
  store %3, %7 {off=0, width=4}
  ret
}
`);
    verify(fn);
    expect(fuseParamPairs(fn)).toBe(true);
    expect(fn.blocks[0].params.length).toBe(3);
    const self: FnProto = { params: ['long long', 's16', 's32 *'] };
    expect(narrowEntryParams(fn, AGBCC_WITNESS, self)).toBe(1);
    expect(fn.blocks[0].params[1].type).toEqual(T.int(16, true));
  });

  // A DECLARED 64-BIT PARAMETER LEFT IN TWO WORDS REFUSES. `int f(long long a) { return a != 0; }`
  // is an `or` of the halves on every compiler, so no `concat` names the pair and the lift would
  // print `s32 f(s32 a0, s32 a1)` against the caller's own declaration.
  test('a declared `long long` the lift reads as two words refuses; one it fused does not', () => {
    const split = parse(`fn f {
^bb0(%0: unk32, %1: unk32):
  %2: unk32 = or %0, %1
  ret %2
}
`);
    verify(split);
    expect(fuseParamPairs(split)).toBe(false);
    expect(() => refuseSplitWideParams(split, { params: ['long long'] })).toThrow(
      /parameter 1 as 'long long', and this lift reads the two halves of a 64-bit value as two word parameters/,
    );
    // no declaration, or a word one, asks nothing
    expect(() => refuseSplitWideParams(split, undefined)).not.toThrow();
    expect(() => refuseSplitWideParams(split, { params: ['s32', 's32'] })).not.toThrow();
    const fused = parse(`fn f {
^bb0(%0: unk32, %1: unk32):
  %2: unk64 = concat %0, %1
  %3: unk32 = lo32 %2
  ret %3
}
`);
    verify(fused);
    expect(fuseParamPairs(fused)).toBe(true);
    expect(() => refuseSplitWideParams(fused, { params: ['s64'] })).not.toThrow();
  });

  // …and the declaration still VETOES, which is the gate this width now reaches. A `long long`
  // parameter extended from 16 bits is a contradiction the header wins: before this width was
  // readable the entry was `undefined` and the gate abstained.
  test('a `long long` declaration refuses a 16-bit narrowing of its own parameter', () => {
    const fn = parse(PROLOGUE_S16);
    verify(fn);
    expect(narrowEntryParams(fn, AGBCC_WITNESS, { params: ['long long', 's32 *'] })).toBe(0);
    expect(runWithout(PROLOGUE_S16, 'proto-width', { params: ['long long', 's32 *'] })).toBe(1);
  });
});

// `/narrow-param` (narrowExtendedParams): LoadMonInfo's `s16 partyId`, widened at each use — behind a
// load for the scaled read, and again for a `u16` argument — and never in the prologue.
const EXTENDED_AT_USES = `fn f {
^bb0(%0: unk32, %1: u8*):
  %2: u8 = load %1 {off=0, signed=false, width=1}
  %3: unk32 = sext %0 {width=16}
  %4: unk32 = shl %3 {imm=2}
  store %1, %4 {off=4, width=4}
  %5: unk32 = zext %0 {width=16}
  store %1, %5 {off=8, width=4}
  ret
}
`;

const runExtended = (
  ir: string,
  self?: FnProto,
  gates = PARAM_READER_WIDTH_GATES,
  witness: NarrowParamWitness = AGBCC_WITNESS,
  apply = true,
) => {
  const fn = parse(ir);
  verify(fn);
  const narrowed = narrowExtendedParams(fn, witness, self, gates, apply);
  verify(fn);
  return { fn, n: narrowed.length, narrowed, ir: print(fn) };
};

describe('a parameter every reader of which is an extension (/narrow-param)', () => {
  test('the default pass leaves it wide: its readers are not one prologue extension', () => {
    expect(run(EXTENDED_AT_USES).n).toBe(0);
  });

  test('is declared at the widest reader, signed as the first one, which becomes the parameter itself', () => {
    const { n, fn, ir } = runExtended(EXTENDED_AT_USES);
    expect(n).toBe(1);
    expect(fn.blocks[0].params[0].type).toEqual(T.int(16, true));
    expect(ir).not.toMatch(/sext/);
    expect(ir).toMatch(/shl %0 \{imm=2\}/);
    // the reader of the other signedness keeps its extension
    expect(ir).toMatch(/zext %0 \{width=16\}/);
  });

  test('a narrower reader keeps its extension', () => {
    const { fn, ir } = runExtended(EXTENDED_AT_USES.replace('zext %0 {width=16}', 'zext %0 {width=8}'));
    expect(fn.blocks[0].params[0].type).toEqual(T.int(16, true));
    expect(ir).toMatch(/zext %0 \{width=8\}/);
  });

  test("the caller's declaration says the signedness", () => {
    const { fn, ir } = runExtended(EXTENDED_AT_USES, { params: ['u16', 'u8 *'] });
    expect(fn.blocks[0].params[0].type).toEqual(T.int(16, false));
    expect(ir).toMatch(/sext %0 \{width=16\}/);
    expect(ir).not.toMatch(/zext/);
  });

  test('only counts what it would narrow when asked not to apply it', () => {
    const { n, fn } = runExtended(EXTENDED_AT_USES, undefined, PARAM_READER_WIDTH_GATES, AGBCC_WITNESS, false);
    expect(n).toBe(1);
    expect(fn.blocks[0].params[0].type.kind).toBe('unknown');
  });

  test('a reader that is no narrow extension keeps the parameter wide', () => {
    const wide = EXTENDED_AT_USES.replace('store %1, %5 {off=8, width=4}', 'store %1, %0 {off=8, width=4}');
    expect(runExtended(wide).n).toBe(0);
    expect(runExtended(wide, undefined, without(PARAM_READER_WIDTH_GATES, 'wide-reader')).n).toBe(1);
    const passed = EXTENDED_AT_USES.replace('  ret\n}', '  br ^bb1(%0)\n^bb1(%6: unk32):\n  ret\n}');
    expect(runExtended(passed).n).toBe(0);
  });

  test('a declared width the readers contradict refuses it', () => {
    expect(runExtended(EXTENDED_AT_USES, { params: ['s32', 'u8 *'] }).n).toBe(0);
    expect(runExtended(EXTENDED_AT_USES, { params: ['s16', 'u8 *'] }).n).toBe(1);
  });

  test('a compiler whose two spellings are one object refuses it', () => {
    expect(runExtended(EXTENDED_AT_USES, undefined, PARAM_READER_WIDTH_GATES, 'none').n).toBe(0);
  });

  test('reports a width no prototype declares', () => {
    expect(runExtended(EXTENDED_AT_USES).narrowed.map((c) => c.declared)).toEqual([undefined]);
    expect(runExtended(EXTENDED_AT_USES, { params: ['s16', 'u8 *'] }).narrowed.map((c) => c.declared)).toEqual([16]);
  });
});

// mwcc has no extension for an unsigned narrow value: `u16 b` is read as `clrlwi rD,rS,16`, which
// frontend/ppc.ts lifts as the mask it is. Mario Party 4's `fn_1_F4D4(unkObjStruct *, u16, u16)`
// reads each `u16` once that way and never in the prologue.
const MASKED_AT_USE = `fn f {
^bb0(%0: s32*, %1: unk32):
  %2: unk32 = load %0 {off=0, signed=false, width=4}
  %3: unk32 = const {value=65535}
  %4: unk32 = and %1, %3
  %5: unk32 = or %2, %4
  store %0, %5 {off=0, width=4}
  ret
}
`;
const MWCC_WITNESS = PPC_MWCC.compilerBehaviors.narrowParamWitness!;

describe('a parameter every reader of which is a low mask (/narrow-param on PPC)', () => {
  test("is declared unsigned at the mask's width, and the mask becomes the parameter", () => {
    const { n, fn, ir } = runExtended(MASKED_AT_USE, undefined, PARAM_READER_WIDTH_GATES, MWCC_WITNESS);
    expect(n).toBe(1);
    expect(fn.blocks[0].params[1].type).toEqual(T.int(16, false));
    expect(ir).toMatch(/or %2, %1/);
    expect(ir).not.toMatch(/and /);
  });

  test('the mask on either side, and 0xff as the byte', () => {
    const flipped = MASKED_AT_USE.replace('and %1, %3', 'and %3, %1').replace('value=65535', 'value=255');
    const { fn } = runExtended(flipped, undefined, PARAM_READER_WIDTH_GATES, MWCC_WITNESS);
    expect(fn.blocks[0].params[1].type).toEqual(T.int(8, false));
  });

  test('a mask no C type spells is no extension', () => {
    expect(
      runExtended(MASKED_AT_USE.replace('value=65535', 'value=4095'), undefined, PARAM_READER_WIDTH_GATES, MWCC_WITNESS)
        .n,
    ).toBe(0);
  });

  test('a raw reader beside the mask keeps the parameter wide', () => {
    const raw = MASKED_AT_USE.replace('  ret\n}', '  store %0, %1 {off=4, width=4}\n  ret\n}');
    expect(runExtended(raw, undefined, PARAM_READER_WIDTH_GATES, MWCC_WITNESS).n).toBe(0);
    expect(runExtended(raw, undefined, without(PARAM_READER_WIDTH_GATES, 'wide-reader'), MWCC_WITNESS).n).toBe(1);
  });

  test('the default pass leaves it wide: a mask is no prologue extension', () => {
    expect(run(MASKED_AT_USE, undefined, MWCC_WITNESS).n).toBe(0);
  });

  test('is offered on the mwcc object, and declares both masked parameters u16', () => {
    const asm = [
      '00000000 <fn_1_F4D4>:',
      '   0:\tlwz     r6,0(r3)',
      '   4:\tclrlwi  r0,r4,16',
      '   8:\tnot     r0,r0',
      '   c:\tand     r0,r6,r0',
      '  10:\tstw     r0,0(r3)',
      '  14:\tlwz     r6,0(r3)',
      '  18:\tclrlwi  r0,r5,16',
      '  1c:\tor      r0,r6,r0',
      '  20:\tstw     r0,0(r3)',
      '  24:\tblr',
      '',
    ].join('\n');
    const prototypes = { fn_1_F4D4: { returnsVoid: true } };
    const all = enumerateCandidates('fn_1_F4D4', asm, PPC_MWCC, { prototypes });
    const narrow = all.filter((c) => c.variations.includes('narrow-param'));
    expect(narrow.length).toBeGreaterThan(0);
    expect(narrow.every((c) => /u16 a1, u16 a2\)/.test(c.source) && !c.source.includes('65535'))).toBe(true);
    expect(all.some((c) => !c.variations.includes('narrow-param') && c.source.includes('& 65535'))).toBe(true);
  });
});

// IDO reads a declared narrow parameter as a home store plus an in-place `andi`, which
// frontend/mips.ts lifts as the same mask. Without the mask reader no /narrow-param candidate
// exists here: the default scores 3 on `h1` and 8 on `g2`, and the narrowed spelling scores 0.
describe('a parameter every reader of which is a low mask (/narrow-param on IDO)', () => {
  const ido = (sym: string, body: string[]) =>
    enumerateCandidates(sym, [`00000000 <${sym}>:`, ...body, ''].join('\n'), MIPS_IDO, {});

  test('`s32 h1(u16 a, s32 b){ return a + b; }`: homed, masked in place, declared u16', () => {
    const all = ido('h1', [
      '   0:\tsw\ta0,0(sp)',
      '   4:\tandi\ta0,a0,0xffff',
      '   8:\tjr\tra',
      '   c:\taddu\tv0,a0,a1',
    ]);
    const narrow = all.filter((c) => c.variations.includes('narrow-param'));
    expect(narrow.length).toBeGreaterThan(0);
    expect(narrow.every((c) => /h1\(u16 a0, /.test(c.source) && !c.source.includes('65535'))).toBe(true);
  });

  test('`void g2(s32 *p, u16 a, u8 b)`: both widths at once', () => {
    const all = ido('g2', [
      '   0:\tsw\ta1,4(sp)',
      '   4:\tandi\ta1,a1,0xffff',
      '   8:\tsw\ta2,8(sp)',
      '   c:\tandi\ta2,a2,0xff',
      '  10:\tnor\tt6,a1,zero',
      '  14:\tsw\tt6,0(a0)',
      '  18:\tjr\tra',
      '  1c:\tsw\ta2,4(a0)',
    ]);
    expect(all.some((c) => c.variations.includes('narrow-param') && /u16 a1, u8 a2\)/.test(c.source))).toBe(true);
  });

  test('a mask applied in place with no home store is a cast assigned back, and stays wide', () => {
    // `s32 v2(u32 a, s32 b){ a = a & 0xffff; return a + b; }`
    const all = ido('v2', ['   0:\tandi\ta0,a0,0xffff', '   4:\tjr\tra', '   8:\taddu\tv0,a1,a0', '   c:\tnop']);
    expect(all.some((c) => c.variations.includes('narrow-param'))).toBe(false);
  });
});

describe("/narrow-param's gate table", () => {
  test('leaves out only the rules that read the prologue, and adds only the one that reads the readers', () => {
    const prologue = PARAM_WIDTH_GATES.map((g) => g.id);
    const reader = PARAM_READER_WIDTH_GATES.map((g) => g.id);
    expect(prologue.filter((id) => !reader.includes(id))).toEqual(['raw-reader', 'not-prologue', 'fused-behind-pool']);
    expect(reader.filter((id) => !prologue.includes(id))).toEqual(['wide-reader']);
  });

  test('shares every rule it keeps with the default, unchanged', () => {
    for (const g of PARAM_READER_WIDTH_GATES.filter((x) => x.id !== 'wide-reader')) {
      expect(PARAM_WIDTH_GATES).toContain(g);
    }
  });
});

describe('a /narrow-param candidate', () => {
  // agbcc's `void f(s32 a, s32 *out) { out[0] = 7; out[1] = (s16)a; }`: the extension is behind body
  // code, so the default pass leaves the parameter wide
  const BEHIND_STORE_ASM =
    'f:\n\tmov\tr2, #0x7\n\tstr\tr2, [r1]\n\tlsl\tr0, r0, #0x10\n\tasr\tr0, r0, #0x10\n' +
    '\tstr\tr0, [r1, #0x4]\n\tbx\tlr\n';
  const narrowParam = (prototypes = {}) =>
    enumerateCandidates('f', BEHIND_STORE_ASM, ARMV4T_AGBCC, { prototypes }).filter((c) =>
      c.variations.includes('narrow-param'),
    );

  test('is marked when no prototype declares the width it guessed', () => {
    const guessed = narrowParam();
    expect(guessed.length).toBeGreaterThan(0);
    expect(guessed.every((c) => c.source.includes('s16 a0') && c.guessesParamWidth === true)).toBe(true);
  });

  test('is not marked where the prototype declares that width', () => {
    const declared = narrowParam({ f: { params: ['s16', 's32 *'], returnsVoid: true } });
    expect(declared.length).toBeGreaterThan(0);
    expect(declared.every((c) => c.guessesParamWidth === undefined)).toBe(true);
  });

  test('wins only on a strictly better score when marked, never on a tie', () => {
    const [guessed] = narrowParam();
    const wide = enumerateCandidates('f', BEHIND_STORE_ASM, ARMV4T_AGBCC, {}).find(
      (c) => !c.variations.includes('narrow-param'),
    )!;
    const scored = (c: Candidate, score: number, order: number) => ({ ...c, score: { score }, order });
    // the narrow declaration drops a cast, so every readability term below the score favours it
    expect(compareScored(scored(guessed, 0, 0), scored(wide, 0, 1))).toBeGreaterThan(0);
    expect(compareScored(scored(guessed, 0, 1), scored(wide, 2, 0))).toBeLessThan(0);
  });
});
