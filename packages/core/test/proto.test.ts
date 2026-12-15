// The declared call shape: a callee `params` given as a bare COUNT or as the typed parameter list
// a header extraction produces (`["u8"]`) must BOTH drive call-argument recovery, and they are two
// different vocabularies — the count already speaks argument REGISTERS, the typed list speaks C
// PARAMETERS and has to be converted. `declaredCallArgs` is that conversion, and it produces the
// number every frontend walks its argument registers by.
import { describe, expect, test } from 'vitest';

import { returnsWithoutHiddenPointer } from '../src/aggregate';
import { T } from '../src/ir/types';
import { decompile } from '../src/pipeline';
import type { FnProto } from '../src/proto';
import {
  PRELUDE_TYPEDEFS,
  declaredCallArgs,
  declaredReturnWidth,
  declaredWidth,
  ownArgumentWords,
  ownFirstArgumentPassed,
  prototypesFromSymbols,
  separateFileParams,
  spellableProto,
  spellableType,
  wordsOf,
} from '../src/proto';
import type { SymbolInfo, SymbolMap } from '../src/symbols';
import { ARMV4T_AGBCC, C_TYPEDEFS, MIPS_GCC, MIPS_IDO, PPC_MWCC } from '../src/target';

/** the argument registers a declaration occupies, or `undefined` for "this states no layout" — the
 *  two answers a frontend acts on differently, collapsed into one expression so a test can name
 *  which one it means. */
const argRegs = (p: FnProto | undefined): number | undefined => {
  const widths = layout(p);
  return widths === undefined ? undefined : wordsOf(widths, ARMV4T_AGBCC);
};

/** the widths a declaration lays out on agbcc */
const layout = (p: FnProto | undefined) => declaredCallArgs(p, ARMV4T_AGBCC)?.widths;

// WHAT ASMLIFT MAY PRINT is a SMALLER set than what it can size, and the difference is a candidate
// that does not compile. Measured with the project agbcc, prelude included: `Fixed64 DoThing(void);`
// and `int (*)(void) DoThing(void);` both exit 1 on a syntax error, while `long long DoThing(void);`
// and `struct Sprite * DoThing(struct Sprite *);` exit 0.
describe('spellableType', () => {
  test.each([
    'void',
    'int',
    'unsigned',
    'unsigned int',
    'long long',
    'unsigned long long',
    'signed char',
    'short int',
    'u8',
    's32',
    'u64',
    'void *',
    'u16 *',
    'const char *',
  ])('%s is a spelling a candidate compiles', (t) => {
    expect(spellableType(t)).toBe(true);
  });

  // THE SIZABLE-BUT-UNPRINTABLE SET IS THE POINT. Each of these has a width `declaredWidth` reads
  // and a spelling nothing in the candidate's translation unit declares, so each assertion is
  // paired with the width to show the two questions really do part.
  test.each([
    ['int32_t', 32],
    ['uint64_t', 64],
    ['size_t', 32],
  ])('%s sizes and does NOT print — no candidate includes a header', (t, w) => {
    expect(declaredWidth(t)).toBe(w);
    expect(spellableType(t)).toBe(false);
  });

  test.each(['Fixed64', 'struct Vec', 'Fixed64 *', 'int (*)(void)', 'float', '', '*'])(
    '%s is not a spelling this may print',
    (t) => {
      expect(spellableType(t)).toBe(false);
    },
  );

  // A SIGNEDNESS KEYWORD QUALIFIES A C89 BASE AND NOTHING ELSE — `unsigned u32` is not a type,
  // and stripping the keyword before the typedef lookup would have admitted it.
  test('a signedness keyword on a typedef is not a type', () => {
    expect(spellableType('unsigned u32')).toBe(false);
  });

  // THE PRELUDE IS ONE LIST NOW, not two that a test compares. `proto.ts` holds the names and the
  // C89 text each stands for; `target.ts` PRINTS `C_TYPEDEFS` from it. The two-list arrangement was
  // guarded in one direction only and the uncovered one was the dangerous one — measured, deleting
  // `typedef long long s64;` from the old hand-written `C_TYPEDEFS` left this file GREEN while
  // `spellableType('s64')` still answered true, so `s64 llsrc(void);` went into a translation unit
  // that no longer declared `s64` and every candidate for the row died at compile. What is left to
  // check is that the printing is a faithful reading of the data, and that the vocabulary is
  // CLOSED — a name outside it is not spellable.
  test('the prelude the candidate gets is exactly the vocabulary asmlift may print', () => {
    const declared = [...C_TYPEDEFS.matchAll(/typedef\s+(.+?)\s+(\w+);/g)].map((m) => [m[2], m[1]] as const);
    expect(new Map(declared)).toEqual(new Map(PRELUDE_TYPEDEFS));
    for (const [name] of declared) {
      expect(spellableType(name)).toBe(true);
    }
    // …and the converse: a name the prelude does not declare is not one asmlift may print.
    for (const name of ['u128', 'f32', 'bool8']) {
      expect(PRELUDE_TYPEDEFS.has(name)).toBe(false);
      expect(spellableType(name)).toBe(false);
    }
  });
});

// THE TWO RETURN KEYS ARE READ AS ONE FACT, which is what the validator's own message claims and
// what `declaresVoidReturn` makes true. `returns: "void"` used to validate, read as interchangeable
// with `returnsVoid`, and do nothing at all — so a void function whose asm leaves garbage in the
// return register got `return <garbage>;`, a candidate that compiles and scores, which is the exact
// defect `returnsVoid` exists to prevent.
describe('a void return, whichever key states it', () => {
  // `f: mov r0,#1 ; bx lr` — the asm of a void function that happens to leave 1 in r0.
  const asm = ['\t.code\t16', '\t.globl\tf', '\t.thumb_func', 'f:', '\tmov\tr0, #1', '\tbx\tlr', ''].join('\n');
  const lift = (prototypes: Record<string, FnProto>) => decompile('f', asm, ARMV4T_AGBCC, { prototypes }).source;

  test.each([
    ['returnsVoid', { f: { returnsVoid: true } }],
    ['returns', { f: { returns: 'void' } }],
  ])('%s suppresses the phantom return value', (_key, prototypes) => {
    expect(lift(prototypes)).toBe('void f(void) {\n    return;\n}\n');
  });

  // …and the fact is a POSITIVE claim only: saying nothing, and saying the return is a word, both
  // leave the machine's own reading standing.
  test.each([
    ['nothing declared', {}, 's32'],
    // spelled as declared (l3/names.ts `declaredReturnSpelling`)
    ['a non-void return', { f: { params: [], returns: 'int' } }, 'int'],
  ])('%s leaves the return value alone', (_label, prototypes, spelled) => {
    expect(lift(prototypes)).toBe(`${spelled} f(void) {\n    return 1;\n}\n`);
  });

  test('a CALLEE stating a void return is one no hidden struct pointer is handed', () => {
    expect(returnsWithoutHiddenPointer('g', { g: { returns: 'void' } }, ARMV4T_AGBCC)).toBe(true);
    expect(returnsWithoutHiddenPointer('g', { g: { returnsVoid: true } }, ARMV4T_AGBCC)).toBe(true);
    expect(returnsWithoutHiddenPointer('g', { g: { params: [] } }, ARMV4T_AGBCC)).toBe(false);
    // A struct return whose members nothing states leaves it open: whether it comes back through a
    // hidden pointer is the target's rule over its layout (src/aggregate.ts `returnsInMemory`).
    expect(returnsWithoutHiddenPointer('g', { g: { params: 1, returns: 'struct Blob64' } }, ARMV4T_AGBCC)).toBe(false);
    expect(
      returnsWithoutHiddenPointer(
        'g',
        { g: { params: 1, returns: 'P', returnLayout: { kind: 'struct' } } },
        ARMV4T_AGBCC,
      ),
    ).toBe(false);
  });
});

// The RETURN side of the same vocabulary. What it buys that `returnsVoid` cannot is how many
// registers the callee hands back: a value wider than a register comes home in a pair, so after a
// `bl` the second register holds a returned high half rather than the callee's leftovers, and
// nothing in the assembly separates those two readings.
describe('declaredReturnWidth', () => {
  test('a spelled return is read through the same widths a parameter is', () => {
    expect(declaredReturnWidth({ params: [], returns: 'long long' }, ARMV4T_AGBCC)).toBe(64);
    expect(declaredReturnWidth({ params: [], returns: 's64' }, ARMV4T_AGBCC)).toBe(64);
    expect(declaredReturnWidth({ params: [], returns: 'int' }, ARMV4T_AGBCC)).toBe(32);
    expect(declaredReturnWidth({ params: [], returns: 'void *' }, ARMV4T_AGBCC)).toBe(32);
    expect(declaredReturnWidth({ params: ['u8', 's32'], returns: 'u8' }, ARMV4T_AGBCC)).toBe(8);
  });

  // SILENCE IS SILENCE, and the ways to be silent must not be several answers. A frontend asks
  // this to decide whether to name a second register, and every "no opinion" has to lift the call
  // the way an undeclared callee is lifted.
  test.each([
    ['no proto at all', undefined],
    ['a proto with no return', { params: 2 }],
    ['a project typedef', { params: [], returns: 'Fixed64' }],
    ['a struct', { params: [], returns: 'struct Vec' }],
    ['void — an absence of a value, not a width of zero', { params: [], returns: 'void' }],
  ])('%s answers undefined', (_label, proto) => {
    expect(declaredReturnWidth(proto, ARMV4T_AGBCC)).toBeUndefined();
  });

  // A WIDTH THIS READS AND CANNOT GET DECLARED IS NOT A WIDTH IT MAY REPORT, because the two are
  // one decision: the frontend names a second register only if the candidate's own translation
  // unit declares the callee the same way, and `spellableProto` is the single gate on both. A
  // count above zero names no C type; a parameter spelling nothing can print poisons the list
  // whatever the return says.
  test.each([
    ['a bare argument count', { params: 2, returns: 'long long' }],
    ['a parameter this cannot print', { params: ['Fixed64'], returns: 'long long' }],
    ['a POINTER to something this cannot print', { params: ['Fixed64 *'], returns: 'long long' }],
    ['a return this can size but not print', { params: [], returns: 'int64_t' }],
  ])('%s is silence even though the width is readable', (_label, proto) => {
    expect(declaredWidth(String(proto.returns))).toBe(64);
    expect(declaredReturnWidth(proto, ARMV4T_AGBCC)).toBeUndefined();
  });

  // …and the zero-argument COUNT form is the one count that CAN be printed: `params: 0` and
  // `params: []` are the same `(void)`.
  test('a zero-argument count is the same declaration as an empty list', () => {
    expect(declaredReturnWidth({ params: 0, returns: 'long long' }, ARMV4T_AGBCC)).toBe(64);
    expect(spellableProto({ params: 0, returns: 'long long' }, ARMV4T_AGBCC)).toEqual({
      params: [],
      returns: 'long long',
    });
  });

  // A struct return prints only as the struct a lifted call fills (`returned`, the IR type the lift
  // laid it out as, which the declarations block defines).
  test('a struct return prints as the struct its call fills, or not at all', () => {
    const p = { params: ['s32'], returns: 'Blob', returnLayout: { kind: 'struct' as const } };
    const returned = T.struct('Blob', [{ off: 0, type: T.array(T.u(32), 16), name: 'w' }], 64);
    expect(spellableProto(p, ARMV4T_AGBCC, returned)).toEqual({ params: ['s32'], returns: 'struct Blob' });
    expect(spellableProto(p, ARMV4T_AGBCC)).toBeUndefined();
    expect(spellableProto({ params: [], returns: 'struct S' }, ARMV4T_AGBCC)).toBeUndefined();
    expect(declaredReturnWidth(p, ARMV4T_AGBCC)).toBeUndefined();
  });

  // `returnsVoid` IS NOT CONSULTED. It is the other return key and it answers a different
  // question; reading it here would have to invent a width for a function that returns no value.
  test('returnsVoid is not a width', () => {
    expect(declaredReturnWidth({ params: [], returnsVoid: true }, ARMV4T_AGBCC)).toBeUndefined();
    expect(declaredReturnWidth({ params: [], returnsVoid: false }, ARMV4T_AGBCC)).toBeUndefined();
  });

  // THE SAME SAFE-READER CONTRACT `declaredCallArgs` HAS: a frontend indexes `prototypes` by a callee's
  // name, so a callee named `toString` reads a `Function` off `Object.prototype`.
  test('an entry that is not an FnProto answers as an undeclared callee does', () => {
    const table: Record<string, unknown> = {};
    expect(declaredReturnWidth(table['toString'] as never, ARMV4T_AGBCC)).toBeUndefined();
    expect(declaredReturnWidth(null as never, ARMV4T_AGBCC)).toBeUndefined();
  });
});

describe('declaredCallArgs', () => {
  test('normalizes the count form, the typed-list form, and absence', () => {
    expect(argRegs({ params: 2 })).toBe(2);
    expect(argRegs({ params: ['u8'] })).toBe(1);
    expect(argRegs({ params: ['u8', 's32', 'void *'] })).toBe(3);
    // both zero-arity forms must survive as 0 (a void callee gets NO args, never the arg-register
    // fallback), so they are distinct from omitted.
    expect(argRegs({ params: 0 })).toBe(0);
    expect(argRegs({ params: [] })).toBe(0);
    expect(argRegs({ returnsVoid: true })).toBeUndefined(); // no params → frontend heuristic
    expect(argRegs(undefined)).toBeUndefined();
    // malformed (a bare string, not a list) → undefined (fall back), NOT "u8".length === 3.
    expect(argRegs({ params: 'u8' as unknown as string[] })).toBeUndefined();
  });

  // THE ONE WITNESS THAT SEPARATES TWO PLAUSIBLE ABIs. A 64-bit parameter occupies two argument
  // registers, and where the second one starts is a per-compiler fact, not a derivation: agbcc's
  // `thumb.h` computes the register from a plain byte counter with NO rounding, so
  // `void f(s32, long long)` passes the pair in r1:r2 and the call occupies THREE registers.
  // AAPCS pads to an even register and would answer FOUR. Both are ABIs a reader could assume;
  // only one is the one asmlift lifts.
  test('a 64-bit parameter is TWO argument registers, packed — three, not four', () => {
    expect(argRegs({ params: ['s32', 'long long'] })).toBe(3);
    expect(argRegs({ params: ['long long'] })).toBe(2);
    expect(argRegs({ params: ['long long', 'unsigned long long'] })).toBe(4);
    expect(layout({ params: ['s32', 'long long'] })).toEqual([32, 64]);
  });

  // ONE SPELLING NOTHING CAN SIZE AND THE WHOLE LIST STATES NO LAYOUT. A parameter of unknown
  // width occupies one argument register or two, and the choice moves every later argument's home
  // — so there is no partial answer to hand a caller that is laying out registers. Abstaining puts
  // the callee back where an undeclared one already is, at the frontend's own guess, which is the
  // one behaviour that can never be worse than saying nothing.
  //
  // THE ALTERNATIVE WAS MEASURED AND IT WAS WRONG IN BOTH DIRECTIONS. Spending the freedom against
  // the machine's contiguous scan accepted a narrow reading for a real pair (agbcc passes a
  // pass-through high half in r1 with no definition in the function, and the scan answers 1), and
  // refused a correct narrow declaration whenever an earlier call had left a dead value in the
  // next argument register. Neither error is visible from here, which is why the witness is gone
  // rather than repaired.
  test('a spelling it cannot size makes the whole list state nothing', () => {
    expect(layout({ params: ['s32', 'Direction'] })).toBeUndefined();
    expect(layout({ params: ['TaskFunc'] })).toBeUndefined();
    expect(layout({ params: ['void *', 'struct Foo'] })).toBeUndefined();
    // …and the COUNT form can never abstain: it already speaks argument registers, so it is the
    // way past a header asmlift cannot size.
    expect(layout({ params: 3 })).toEqual([32, 32, 32]);
  });

  // A READABLE LIST IS AUTHORITY AND NOTHING ELSE IS CONSULTED FOR IT: this takes no witness, no
  // target and no SSA, so there is nothing an inference could override it with.
  test('a readable list is a pure reading of the declaration', () => {
    expect(layout({ params: ['s32', 'long long'] })).toEqual([32, 64]);
    expect(layout({ params: ['void *', 'const void *', 'size_t'] })).toEqual([32, 32, 32]);
  });
});

// THE FUNCTION'S OWN DECLARATION BOUNDS ITS ARGUMENT REGISTERS, and the bound errs only one way:
// a register at or past it is an uninitialised local (frontend/ssa.ts `registerLiveIns`), so a bound
// too low would turn an argument into `uninit_<reg>` and a bound too high only keeps a parameter.
describe('ownArgumentWords', () => {
  const S32 = { returns: 's32' };
  test('a typed list counts its words', () => {
    for (const t of [ARMV4T_AGBCC, MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
      expect(ownArgumentWords('f', { params: [], returnsVoid: true }, t)).toBe(0);
      expect(ownArgumentWords('f', { params: [], ...S32 }, t)).toBe(0);
      expect(ownArgumentWords('f', { params: ['s32', 's32 *'], returns: 'void' }, t)).toBe(2);
      expect(ownArgumentWords('f', { params: ['s32'], returns: 'float' }, t)).toBe(1);
    }
  });

  // `struct P mk(int, int, int)` takes its hidden pointer in argument 0 and z one register up, in
  // r3 / a3 / r6: bounded from argument 0, z would be `uninit_<reg>`.
  test('a return not shown to be a scalar may take a hidden pointer in argument 0', () => {
    for (const t of [ARMV4T_AGBCC, MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
      expect(ownArgumentWords('mk', { params: ['int', 'int', 'int'] }, t)).toBe(4);
      expect(ownArgumentWords('mk', { params: ['int', 'int', 'int'], returns: 'Pt' }, t)).toBe(4);
      expect(ownArgumentWords('mk', { params: ['int', 'int', 'int'], returns: 'struct P' }, t)).toBe(4);
      expect(ownArgumentWords('mk', { params: ['int'], returns: 'struct P *' }, t)).toBe(1);
    }
  });

  // A member function is handed `this` in argument 0, which its parameter list leaves out:
  // `int Foo::pick(int k, int *p)` reads p in r5 on mwcc.
  test('a symbol that may name a member function takes `this` first', () => {
    const pick = { params: ['int', 'int *'], ...S32 };
    expect(ownArgumentWords('pick__3FooFiPi', pick, PPC_MWCC)).toBe(3);
    expect(ownArgumentWords('pick__3FooiPi', pick, MIPS_GCC)).toBe(3);
    expect(ownArgumentWords('pick__FiPi', pick, PPC_MWCC)).toBe(2);
    // a constructor or destructor may be handed a flag beside `this`
    expect(ownArgumentWords('__dt__3FooFv', { params: [], returnsVoid: true }, PPC_MWCC)).toBeUndefined();
  });

  // A declaration that says whether it takes `this` (`memberThis`) makes the "may" sure, and the
  // struct return's hidden pointer still comes first: mwcc's `Vector3f GoalItem::getSuckPos()` stores
  // its result through r3 and reads its members through r4.
  test('a declaration that says whether it takes `this` is read as sure', () => {
    const pick = { params: ['int', 'int *'], ...S32 };
    expect(ownArgumentWords('pick__3FooFiPi', { ...pick, memberThis: true }, PPC_MWCC)).toBe(3);
    expect(ownArgumentWords('pick__3FooFiPi', { ...pick, memberThis: false }, PPC_MWCC)).toBe(2);
    const suck = { params: [], returns: 'Vector3f', returnLayout: { kind: 'struct' as const } };
    expect(ownArgumentWords('getSuckPos__8GoalItemFv', { ...suck, memberThis: true }, PPC_MWCC)).toBe(2);
    expect(ownArgumentWords('getSuckPos__8GoalItemFv', { ...suck, memberThis: false }, PPC_MWCC)).toBe(1);
    // a static member of no parameters returning a word passes nothing in r3; a method passes `this`
    expect(ownFirstArgumentPassed('count__3FooFv', { params: [], ...S32, memberThis: false }, PPC_MWCC)).toBe(false);
    expect(ownFirstArgumentPassed('count__3FooFv', { params: [], ...S32 }, PPC_MWCC)).toBeUndefined();
    expect(ownFirstArgumentPassed('count__3FooFv', { params: [], ...S32, memberThis: true }, PPC_MWCC)).toBe(true);
    // a plain C name takes no `this`, whatever an entry says
    expect(ownArgumentWords('foo', { params: ['int'], returnsVoid: true, memberThis: true }, PPC_MWCC)).toBe(1);
    expect(ownArgumentWords('g__Fi', { params: ['int'], returnsVoid: true, memberThis: true }, PPC_MWCC)).toBe(1);
    // a constructor's flag stays unbounded whatever the entry says
    expect(
      ownArgumentWords('__dt__3FooFv', { params: [], returnsVoid: true, memberThis: true }, PPC_MWCC),
    ).toBeUndefined();
  });

  // `uninitfirst(int, int *)` compiled as C++ is `uninitfirst__FiPi`: the compiler's own record
  // of the parameters, which mwcc 2.3.3 homes locals past in r5..r10.
  test('with no stated parameters, a mangled symbol states them', () => {
    expect(ownArgumentWords('uninitfirst__FiPi', S32, PPC_MWCC)).toBe(2);
    expect(ownArgumentWords('uninitfirst__FiPi', undefined, PPC_MWCC)).toBe(3);
    expect(ownArgumentWords('get__3FooFv', S32, PPC_MWCC)).toBe(1);
    expect(ownArgumentWords('take__F3Vec', S32, PPC_MWCC)).toBeUndefined();
    // a stated count bounds nothing, even where the mangled name records the parameters
    expect(ownArgumentWords('uninitfirst__FiPi', { params: 3, ...S32 }, PPC_MWCC)).toBeUndefined();
  });

  // A BARE COUNT BOUNDS NOTHING. It may count argument registers (`FnProto.params`) or C
  // parameters, and a C parameter may span any number of words: `int f1(int a, long long b)`
  // `{params: 2}` passes b in a2:a3 / r5:r6 / r1:r2, and `int f(struct S12 s)` `{params: 1}` passes
  // s in three words. A bound read off the count turned the last of them into `uninit_<reg>`.
  test('a bare count bounds nothing, whatever else the entry states', () => {
    const cases: [string, FnProto][] = [
      ['f', { params: 0 }],
      ['f', { params: 0, returnsVoid: true }],
      ['f1', { params: 2 }],
      ['f1', { params: 2, returns: 'int' }],
      ['f1', { params: 3, returns: 'int' }],
      ['f', { params: 1, returns: 'int' }],
      ['mk', { params: 3, returns: 'Pt' }],
      ['mk', { params: 3, returnsVoid: false }],
      ['get__3FooFii', { params: 2, returns: 'int' }],
      ['get__3FooCFix', { params: 2, returns: 'int' }],
      ['get__3Fooix', { params: 2, returns: 'int' }],
      ['uninitfirst__FiPi', { params: 1, ...S32 }],
    ];
    for (const t of [ARMV4T_AGBCC, MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
      for (const [name, p] of cases) {
        expect(ownArgumentWords(name, p, t), `${name} ${JSON.stringify(p)}`).toBeUndefined();
      }
    }
    // the typed list of the same function bounds it: `f(struct S12)` abstains on the struct, and
    // `(int, long long)` is laid out by the call's rule
    const S12 = { kind: 'struct' as const, members: [{ name: 'w', type: 'u32', dims: [3] }] };
    expect(
      ownArgumentWords('f', { params: ['struct S12'], byValueLayouts: { 0: S12 }, returns: 'int' }, ARMV4T_AGBCC),
    ).toBeUndefined();
    expect(ownArgumentWords('f1', { params: ['int', 'long long'], returns: 'int' }, ARMV4T_AGBCC)).toBe(3);
    expect(ownArgumentWords('f1', { params: ['int', 'long long'], returns: 'int' }, MIPS_GCC)).toBe(4);
    // a typed list on a name mangled in a form demangle does not read still bounds, with `this`
    expect(ownArgumentWords('get__3FooCFix', { params: ['int', 'long long'], returns: 'int' }, PPC_MWCC)).toBe(4);
  });

  // PowerPC asks whether a bare word return hands back r3's entry value (`frontend/ppc.ts`
  // `r3IsAnArgument`) off the declaration the bound reads, so the two cannot disagree.
  test('whether argument 0 is passed is read off the same declaration', () => {
    expect(ownFirstArgumentPassed('ksNesInit13__Fv', undefined, PPC_MWCC)).toBe(false);
    expect(ownFirstArgumentPassed('g', { params: [], ...S32 }, PPC_MWCC)).toBe(false);
    expect(ownFirstArgumentPassed('g', { params: ['s32'], ...S32 }, PPC_MWCC)).toBe(true);
    // a count is no layout; the PowerPC frontend reads `params > 0` off it directly
    expect(ownFirstArgumentPassed('g', { params: 1 }, PPC_MWCC)).toBeUndefined();
    expect(ownFirstArgumentPassed('uninitfirst__FiPi', undefined, PPC_MWCC)).toBe(true);
    expect(ownFirstArgumentPassed('g', { params: ['float'], ...S32 }, PPC_MWCC)).toBe(false);
    // a constructor is surely handed `this`; a method with no parameters may be a static member
    expect(ownFirstArgumentPassed('__ct__3FooFv', { params: [] }, PPC_MWCC)).toBe(true);
    expect(ownFirstArgumentPassed('get__3FooFv', undefined, PPC_MWCC)).toBeUndefined();
    // no declaration, or one that cannot be laid out, says nothing
    expect(ownFirstArgumentPassed('g', undefined, PPC_MWCC)).toBeUndefined();
    expect(ownFirstArgumentPassed('g', { params: ['Unsized'], ...S32 }, PPC_MWCC)).toBeUndefined();
  });

  // The hidden word comes FIRST, so the even-word rule counts it: O32's `struct P sd2(double x)`
  // passes the pointer in a0, skips a1 and passes x in a2:a3, and `Foo::get(s64)` takes `this` in
  // a0 / r3 and the s64 in a2:a3 / r5:r6. Added after the layout, the bound would be 3 and a3 /
  // r6 `uninit_<reg>`.
  test('a hidden word is laid out with the declared ones, before the even-word rule', () => {
    for (const t of [MIPS_IDO, MIPS_GCC]) {
      expect(ownArgumentWords('sd2', { params: ['double'] }, t)).toBe(4);
      expect(ownArgumentWords('sd2', { params: ['double', 's32'], returns: 'Pt' }, t)).toBe(5);
      expect(ownArgumentWords('put__3Food', { params: ['double'], returns: 'void' }, t)).toBe(4);
    }
    for (const t of [MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
      expect(ownArgumentWords('get__3FooFx', S32, t)).toBe(4);
    }
    // agbcc aligns nothing
    expect(ownArgumentWords('sd2', { params: ['double'] }, ARMV4T_AGBCC)).toBe(3);
  });

  // `wordsOf` lays them out: mwcc 2.4.2, 2.3.3 and 2.4.7 pass `void f(s32 k, s64 v)`'s v in r5:r6
  // and O32 in a2:a3, where agbcc passes it in r1:r2.
  test('a 64-bit parameter is two words, at an even word where the target aligns one', () => {
    for (const t of [MIPS_IDO, MIPS_GCC, PPC_MWCC]) {
      expect(ownArgumentWords('f', { params: ['s32', 'long long'], ...S32 }, t)).toBe(4);
      expect(ownArgumentWords('f', { params: ['long long', 's32'], ...S32 }, t)).toBe(3);
    }
    expect(ownArgumentWords('f', { params: ['s32', 'long long'], ...S32 }, ARMV4T_AGBCC)).toBe(3);
  });

  // PowerPC EABI floats take no general word; O32's leading floats still take their integer slots
  // (`fpu.slots`), and agbcc passes floats in general words.
  test('a floating parameter takes general words except where floats count on their own', () => {
    expect(ownArgumentWords('f', { params: ['s32', 'float'], ...S32 }, PPC_MWCC)).toBe(1);
    expect(ownArgumentWords('f', { params: ['double', 's32'], ...S32 }, PPC_MWCC)).toBe(1);
    expect(ownArgumentWords('f', { params: ['s32', 'double'], ...S32 }, MIPS_GCC)).toBe(4);
    expect(ownArgumentWords('f', { params: ['s32', 'double'], ...S32 }, ARMV4T_AGBCC)).toBe(3);
    expect(ownArgumentWords('f', { params: ['long double'], ...S32 }, MIPS_IDO)).toBeUndefined();
  });

  // A list cannot say whether the definition is prototyped, and an old-style one is handed a
  // `float` promoted to `double`: `int k1(a, b) float a; int b;` reads b in r2 (agbcc) / a2 (O32),
  // `int k2(a, b, c) float a; short b; int c;` reads c in r3 / a3. Laid out as one word, the
  // bound turned them into `uninit_<reg>`.
  test('a float is laid out as the double an old-style definition is handed', () => {
    for (const fl of ['float', 'f32', 'const float', 'volatile float', 'const f32']) {
      expect(ownArgumentWords('k1', { params: [fl, 'int'], ...S32 }, ARMV4T_AGBCC), fl).toBe(3);
      expect(ownArgumentWords('k2', { params: [fl, 'short', 'int'], ...S32 }, ARMV4T_AGBCC), fl).toBe(4);
      for (const t of [MIPS_IDO, MIPS_GCC]) {
        expect(ownArgumentWords('k1', { params: [fl, 'int'], ...S32 }, t), fl).toBe(3);
        expect(ownArgumentWords('k2', { params: [fl, 'short', 'int'], ...S32 }, t), fl).toBe(4);
        // after an int the pair is put at an even word, as a double's is
        expect(ownArgumentWords('f', { params: ['int', fl], ...S32 }, t), fl).toBe(4);
      }
      // PowerPC passes it in an FPR whichever it is
      expect(ownArgumentWords('k1', { params: [fl, 'int'], ...S32 }, PPC_MWCC), fl).toBe(1);
    }
    expect(ownArgumentWords('f', { params: ['float', 'float'], ...S32 }, MIPS_IDO)).toBe(4);
  });

  test('it abstains wherever the declaration bounds nothing', () => {
    for (const t of [ARMV4T_AGBCC, MIPS_IDO, PPC_MWCC]) {
      expect(ownArgumentWords('f', undefined, t)).toBeUndefined();
      expect(ownArgumentWords('f', { returnsVoid: true }, t)).toBeUndefined();
      expect(ownArgumentWords('f', { params: 'u8' as unknown as string[] }, t)).toBeUndefined();
      expect(ownArgumentWords('f', { params: 1.5 }, t)).toBeUndefined();
      // an unsized spelling may be two words
      expect(ownArgumentWords('f', { params: ['s32', 'Direction'], ...S32 }, t)).toBeUndefined();
      // a struct by value is sized by a layout this does not read
      expect(ownArgumentWords('f', { params: ['struct Foo'], ...S32 }, t)).toBeUndefined();
      // a variadic declaration states no `params`: its arity is each caller's
      expect(ownArgumentWords('f', { variadicParams: ['const char *'], ...S32 }, t)).toBeUndefined();
    }
    // a typedef'd enum the context resolved to one word is a word
    expect(ownArgumentWords('f', { params: ['s32', 'Direction'], wordParams: [1], ...S32 }, ARMV4T_AGBCC)).toBe(2);
  });
});

// Where each parameter of an own declaration arrives when the integer and floating files count
// independently (the PowerPC EABI): the k-th word is integer register k, the k-th float or double
// floating register k. Abstains on any list that does not lay every parameter out that way.
describe('separateFileParams', () => {
  const files = (p: FnProto) => separateFileParams(p)?.map((d) => `${d.file}${d.index}${d.width ?? ''}`);
  test('numbers each file on its own, in declared order', () => {
    expect(files({ params: ['float', 'int'] })).toEqual(['float032', 'int0']);
    expect(files({ params: ['int', 'float', 's32 *', 'double'] })).toEqual(['int0', 'float032', 'int1', 'float164']);
    expect(files({ params: ['f32', 'u8', 'f32'] })).toEqual(['float032', 'int0', 'float132']);
    expect(files({ params: [] })).toEqual([]);
  });
  test('abstains where the list does not place every parameter', () => {
    expect(separateFileParams(undefined)).toBeUndefined();
    expect(separateFileParams({ returns: 'float' })).toBeUndefined();
    expect(separateFileParams({ params: 2 })).toBeUndefined();
    expect(separateFileParams({ variadicParams: ['int'] })).toBeUndefined();
    expect(separateFileParams({ params: ['float', 'long long'] })).toBeUndefined();
    expect(separateFileParams({ params: ['float', 'struct S'] })).toBeUndefined();
    expect(separateFileParams({ params: ['float', 'Unknown'] })).toBeUndefined();
    expect(separateFileParams({ params: ['long double', 'int'] })).toBeUndefined();
    expect(separateFileParams({ params: ['float', 'int'], returns: 'struct S' })).toBeUndefined();
  });
  test('lays the list out past a struct return the caller says comes back in registers', () => {
    const p: FnProto = { params: ['float', 'int'], returns: 'struct S' };
    expect(separateFileParams(p, true)?.map((d) => `${d.file}${d.index}${d.width ?? ''}`)).toEqual([
      'float032',
      'int0',
    ]);
  });
});

describe('declaredWidth', () => {
  test("reads asmlift's own spellings, the C89 base types, and any pointer", () => {
    expect(['u8', 's8', 'char', 'unsigned char', 'signed char'].map(declaredWidth)).toEqual([8, 8, 8, 8, 8]);
    expect(['u16', 's16', 'short', 'unsigned short', 'short int'].map(declaredWidth)).toEqual([16, 16, 16, 16, 16]);
    expect(['u32', 's32', 'int', 'unsigned', 'signed', 'long', 'unsigned long int'].map(declaredWidth)).toEqual([
      32, 32, 32, 32, 32, 32, 32,
    ]);
    expect(['void *', 'struct Entity *', 'const u8 *', 'char**'].map(declaredWidth)).toEqual([32, 32, 32, 32]);
    expect(declaredWidth('const int')).toBe(32);
    expect(declaredWidth('  short   int ')).toBe(16);
  });

  test('the pointer an abstract declarator binds first is register-wide, whatever it points at', () => {
    // a multi-dimensional array parameter is adjusted to a pointer to its rows: `f32 m[2][3]`
    expect(
      ['f32 (*)[3]', 'void (**)(void)', 'void (*)(s32 channel)', 'void (* const)(void)'].map(declaredWidth),
    ).toEqual([32, 32, 32, 32]);
    expect(['u8 *(*)(void)', 'const u32 (*(*)(void))(u8 reason, const INFO *info)'].map(declaredWidth)).toEqual([
      32, 32,
    ]);
  });

  test('an array, a function, a reference or a pointer to member function bound first is no pointer', () => {
    // the `(*)` inside a pointer to member function's own parameter list is not what it is
    expect(
      ['int (*[3])(void)', 'void (void)', 'int (&)[3]', 'void (T::*)(int (*)(void))', 'void (*cb)(void)'].map(
        declaredWidth,
      ),
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  // compiled with mwcc GC/1.2.5n, GC/1.3.2 and GC/2.6: `sizeof(int T::*)` is 4 and
  // `void hd(int T::* p, int y) { gd(p, y); }` hands p to gd in r3 and y in r4, where
  // `sizeof(void (T::*)(int))` is 12 and `hf` copies its three words and passes the copy's address
  test('a pointer to data member is register-wide, and a pointer to member function is not', () => {
    expect(['int T::*', 'int T::* const', 'int (T::*)[3]', 'u8 * A::B::*'].map(declaredWidth)).toEqual([
      32, 32, 32, 32,
    ]);
    expect(['void (T::*)(int)', 'void (T::* const)(int)', 'int (A::B::*)(void) const'].map(declaredWidth)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    // a pointer to one is an address
    expect(declaredWidth('void (T::**)(int)')).toBe(32);
  });

  test('the 64-bit spellings answer 64, which is a fact and not an absence', () => {
    // A width WIDER than a register is the fact that says how many argument registers a parameter
    // occupies. Read as `undefined` it is indistinguishable from a project typedef, and the only
    // thing a caller can do with that is refuse.
    expect(['long long', 'long long int', 'unsigned long long', 'signed long long'].map(declaredWidth)).toEqual([
      64, 64, 64, 64,
    ]);
    expect(['s64', 'u64', 'const long long', 'unsigned long long int'].map(declaredWidth)).toEqual([64, 64, 64, 64]);
  });

  test('a spelling it cannot read is NO OPINION, never a width', () => {
    // The narrowing consumer treats undefined as "the header said nothing", so guessing here would
    // veto a sound inference on a project typedef.
    expect(['Direction', 'struct Entity', 's24', ''].map(declaredWidth)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  // THE FLOATING TYPES ARE NOT WIDTHS HERE, and the reason is the reader rather than the type. How
  // many argument registers one occupies is a TARGET fact: `target.ts` sets `hwFloat` on three of
  // its four descriptions, and on a PowerPC EABI with an FPU a `double` argument travels in f1..f8
  // and occupies no general argument register at all. "One register" and "a pair" are both wrong
  // there, and a width has only those two readings to give.
  test('the floating types are absences, `long double` among them', () => {
    expect(['float', 'const float', 'double', 'long double'].map(declaredWidth)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // …and on an FPU target the absence spreads to the layout, so nothing downstream reads a GPR
    // count off one.
    expect(declaredCallArgs({ params: ['int', 'double'] }, PPC_MWCC)).toBeUndefined();
  });

  // FIXED BY THE STANDARD, NOT BY A PROJECT — the same reason `STANDARD_SIGNATURES` exists. These
  // are the spellings a header extraction produces most, and reading them as project typedefs put
  // `size_t` and `int64_t` into the population that cannot be sized at all.
  test('the fixed-width and pointer-sized standard names', () => {
    expect(['int8_t', 'uint8_t', 'int16_t', 'uint16_t'].map(declaredWidth)).toEqual([8, 8, 16, 16]);
    expect(['int32_t', 'uint32_t', 'int64_t', 'uint64_t'].map(declaredWidth)).toEqual([32, 32, 64, 64]);
    expect(['size_t', 'ssize_t', 'ptrdiff_t', 'intptr_t', 'uintptr_t'].map(declaredWidth)).toEqual([
      32, 32, 32, 32, 32,
    ]);
  });
});

// A `double`'s general argument words are a TARGET fact (`TargetDescription.doubleArgWords`), so
// the reader that lays one out takes the target's answer and `declaredWidth` keeps its absence.
describe('declaredCallArgs on a double', () => {
  const soft = ARMV4T_AGBCC;

  test('on agbcc a double is two words, marked, with no alignment', () => {
    const five = declaredCallArgs({ params: ['s32', 's32', 's32', 's32', 'double'] }, soft)!;
    expect(five.widths).toEqual([32, 32, 32, 32, 64]);
    expect(wordsOf(five.widths, soft)).toBe(6);
    expect([...five.floats]).toEqual([[4, 64]]);
    // qualifiers aside, and a `long long` beside it is 64 bits and no double
    const mixed = declaredCallArgs({ params: ['s32', 'const double', 'long long'] }, soft)!;
    expect(mixed.widths).toEqual([32, 64, 64]);
    expect([...mixed.floats]).toEqual([[1, 64]]);
  });

  // What the frontend lays out is what a candidate may declare, so the printer asks the same reader.
  test('a double the target lays out is printed, and one it does not is not', () => {
    const g = { params: ['s32', 'double'], returns: 'int' };
    expect(spellableProto(g, soft)).toEqual({ params: ['s32', 'double'], returns: 'int' });
    expect(spellableProto(g, PPC_MWCC)).toBeUndefined();
    expect(declaredReturnWidth({ ...g, returns: 'long long' }, soft)).toBe(64);
    expect(declaredReturnWidth({ ...g, returns: 'long long' }, PPC_MWCC)).toBeUndefined();
  });

  test('a target whose doubles take no general word abstains', () => {
    expect(declaredCallArgs({ params: ['s32', 'double'] }, PPC_MWCC)).toBeUndefined();
    expect(declaredCallArgs({ params: ['s32', 's32'] }, PPC_MWCC)).toEqual({
      widths: [32, 32],
      floats: new Map(),
    });
  });

  // A declared `float` is the next one general word, wherever it falls (agbcc -O2: `(int, float)` in
  // r0, r1; `(double, float)` in r0:r1, r2; a fifth-argument `float` in the first stack word), and
  // the candidate prints its keyword, as it prints `double`. A `long double` states no layout.
  test('a float is one marked word, a long double states no layout, and a count is that many words', () => {
    const laid = declaredCallArgs({ params: ['double', 'const float', 's32'] }, soft)!;
    expect(laid.widths).toEqual([64, 32, 32]);
    expect([...laid.floats]).toEqual([
      [0, 64],
      [1, 32],
    ]);
    expect(spellableProto({ params: ['s32', 'float'], returns: 'int' }, soft)).toEqual({
      params: ['s32', 'float'],
      returns: 'int',
    });
    // …and a `float` return, which the soft-float ABI hands back as its bits in r0
    expect(spellableProto({ params: ['float'], returns: 'float' }, soft)).toEqual({
      params: ['float'],
      returns: 'float',
    });
    expect(spellableProto({ params: [], returns: 'float' }, PPC_MWCC)).toBeUndefined();
    expect(declaredReturnWidth({ params: [], returns: 'float' }, soft)).toBeUndefined();
    expect(declaredCallArgs({ params: ['s32', 'float'] }, PPC_MWCC)).toBeUndefined();
    expect(declaredCallArgs({ params: ['long double'] }, soft)).toBeUndefined();
    // a project's typedef of either is laid out as the type it stands for, and printed as its keyword
    expect([...declaredCallArgs({ params: ['f32', 'f64'] }, soft)!.floats]).toEqual([
      [0, 32],
      [1, 64],
    ]);
    expect(spellableProto({ params: ['f32', 'f64'], returns: 'f32' }, soft)).toEqual({
      params: ['float', 'double'],
      returns: 'float',
    });
    // a `float`'s word is the soft-float ABI's (no `fpu`), not a double's word order
    const { doubleArgWords: _, ...noDoubleWords } = soft;
    expect([...declaredCallArgs({ params: ['float'] }, noDoubleWords)!.floats]).toEqual([[0, 32]]);
    expect(declaredCallArgs({ params: ['double'] }, noDoubleWords)).toBeUndefined();
    expect(declaredCallArgs({ params: 5 }, soft)).toEqual({
      widths: [32, 32, 32, 32, 32],
      floats: new Map(),
    });
  });
});

describe('call-argument recovery honors both proto forms', () => {
  const caller = 'caller:\n\tmov\tr0, #0x5\n\tbl\tcallee\n\tbx\tlr\n';
  const dc = (params: number | string[]) =>
    decompile('caller', caller, ARMV4T_AGBCC, {
      prototypes: { caller: { returnsVoid: true }, callee: { params } },
    }).source;

  test('a TYPED-LIST callee proto recovers the argument (the regression this fixes)', () => {
    expect(dc(['u8'])).toContain('callee(5)');
  });

  test('a COUNT callee proto recovers the argument identically', () => {
    expect(dc(1)).toContain('callee(5)');
  });
});

describe('prototypesFromSymbols — the project DWARF fills in what the caller did not state', () => {
  const codeAt = (addr: number, name: string, signature: unknown): [number, SymbolInfo[]] => [
    addr,
    [{ name, kind: 'code', signature } as SymbolInfo],
  ];

  test('a callee signature becomes a typed proto', () => {
    const map: SymbolMap = new Map([
      codeAt(0x08001000, 'Callee', {
        returns: { size: 2, signed: false },
        params: [
          { size: 1, signed: false },
          { size: 4, signed: true },
        ],
      }),
    ]);
    expect(prototypesFromSymbols(map)).toEqual({ Callee: { params: ['u8', 's32'] } });
  });

  test('a void return is recorded as returnsVoid', () => {
    const map: SymbolMap = new Map([codeAt(0x08001000, 'DoThing', { returns: null, params: [] })]);
    expect(prototypesFromSymbols(map)).toEqual({ DoThing: { params: [], returnsVoid: true } });
  });

  test('a pointer parameter spells void * — nothing is guessed about the target', () => {
    const map: SymbolMap = new Map([
      codeAt(0x08001000, 'Copy', { returns: null, params: [{ size: 4, signed: null, pointer: true }] }),
    ]);
    expect(prototypesFromSymbols(map).Copy.params).toEqual(['void *']);
  });

  test('the CALLER always wins — a user/manifest proto is never overwritten', () => {
    const map: SymbolMap = new Map([
      codeAt(0x08001000, 'Callee', { returns: null, params: [{ size: 1, signed: false }] }),
    ]);
    expect(prototypesFromSymbols(map, { Callee: { params: 3 } })).toEqual({ Callee: { params: 3 } });
  });

  // DWARF's signless 64-byte return is a struct (`symbolPrototype`), and an entry that says nothing
  // of its return — a stated arity, or a header whose return spelling nothing here reads — does not
  // contradict it; one that states a return does
  test('an entry that says nothing of the return takes the map struct return', () => {
    const map: SymbolMap = new Map([
      codeAt(0x08001000, 'mk', { returns: { size: 64, signed: null }, params: [{ size: 4, signed: true }] }),
    ]);
    const layout = { returnLayout: { kind: 'struct' } };
    expect(prototypesFromSymbols(map, { mk: { params: 1 } })).toEqual({ mk: { params: 1, ...layout } });
    expect(prototypesFromSymbols(map, { mk: { params: ['s32'], returnsVoid: false } })).toEqual({
      mk: { params: ['s32'], returnsVoid: false, ...layout },
    });
    expect(prototypesFromSymbols(map, { mk: { params: 1, returns: 's32' } })).toEqual({
      mk: { params: 1, returns: 's32' },
    });
  });

  test('an unspellable parameter drops the WHOLE entry — a partial list would give a right arity with wrong widths', () => {
    const map: SymbolMap = new Map([
      codeAt(0x08001000, 'Odd', {
        returns: null,
        params: [
          { size: 1, signed: null },
          { size: 4, signed: true },
        ],
      }),
    ]);
    expect(prototypesFromSymbols(map)).toEqual({});
  });

  test('a parameter WIDER THAN A WORD drops the entry — the premise the outgoing-argument licence rests on', () => {
    // A `double`/`long long`/by-value-struct parameter occupies more than one word, which moves
    // every later argument's home and breaks the "one word per parameter" counting the Thumb
    // frontend's outgoing stack-argument block is laid out by (frontend/thumb.ts `declaredCall`).
    // Nothing spells such a parameter here, so nothing derived from a symbol map can carry one:
    // the entry goes, exactly as an unspellable NARROW one does.
    const map: SymbolMap = new Map([
      codeAt(0x08001000, 'Wide', {
        returns: null,
        params: [
          { size: 4, signed: true },
          { size: 8, signed: true },
        ],
      }),
    ]);
    expect(prototypesFromSymbols(map)).toEqual({});
  });

  test('data symbols and unsignatured code symbols contribute nothing', () => {
    const map: SymbolMap = new Map([
      [0x03001000, [{ name: 'gData', kind: 'data' } as SymbolInfo]],
      [0x08001000, [{ name: 'StillAsm', kind: 'code' } as SymbolInfo]],
    ]);
    expect(prototypesFromSymbols(map)).toEqual({});
  });

  test('no map ⇒ the base table, untouched', () => {
    expect(prototypesFromSymbols(undefined, { F: { params: 1 } })).toEqual({ F: { params: 1 } });
  });
});
