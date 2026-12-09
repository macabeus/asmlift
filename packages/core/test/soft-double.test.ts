// agbcc's `double`: no instruction computes on one, so its arithmetic is a libgcc call over the
// register pairs a long long travels in (`runtime-helpers.ts` AGBCC_RUNTIME_HELPERS), and
// `raise/floathelpers.ts` folds the call to the float op over `double`s.
//
// WHAT REFUSES IS EVERY PAIR NOT MOVED WHOLE. agbcc puts a double's HIGH word in the lower register
// (thumb.h:335 FLOAT_WORDS_BIG_ENDIAN), the opposite of a long long, so only a pair moved whole from
// an argument or a helper may be read as a double. Each refusal below declines naming a helper
// rather than passing the call through as `__adddf3()`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { AGBCC_RUNTIME_HELPERS, UNSIGNED_TO_SINGLE, isFloatHelper } from '../src/runtime-helpers';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS, targetFor } from '../src/target';
import { decompileTraced } from '../src/trace';

const asm = readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-soft-double.s'), 'utf8');
const lift = (name: string, prototypes: Prototypes = {}) => decompile(name, asm, ARMV4T_AGBCC, { prototypes }).source;

describe('the double arithmetic helpers are the float ops', () => {
  test.each([
    ['dadd', '+'],
    ['dsub', '-'],
    ['dmul', '*'],
    ['ddiv', '/'],
  ])('%s', (name, op) => {
    expect(lift(name)).toBe(`double ${name}(double a0, double a1) {\n    return a0 ${op} a1;\n}\n`);
  });

  test('__negdf2 is a negation', () => {
    expect(lift('dneg')).toBe('double dneg(double a0) {\n    return -a0;\n}\n');
  });

  // The stack words are the next two argument slots, so the pair agbcc loads from them is the third
  // parameter, and the first helper's result is the second one's operand without a register copy.
  test("a helper's result feeds the next helper, and a double past the registers is a parameter", () => {
    expect(lift('dchain')).toBe('double dchain(double a0, double a1, double a2) {\n    return (a0 + a1) * a2;\n}\n');
  });

  // Each argument register is read by two pairs of the same two slots, which are one parameter.
  test('an argument passed twice', () => {
    expect(lift('dsq')).toBe('double dsq(double a0) {\n    return a0 * a0;\n}\n');
  });

  // Without `g`'s declaration its guessed arity reads the pair the helper left in r0:r1, and the
  // refusal says that a declaration is what settles it.
  test('a guessed arity that reads a double names the declaration that settles it', () => {
    expect(() => lift('dkeep')).toThrow(`lifts once a prototype states them (\`{"g": {"params": [...]}}\`)`);
  });

  // The helper runs where the asm called it, before `g` (runtime-helpers.ts `helperOp`): inline at
  // the return, `a0 + a1` recompiles with `bl g` first.
  test('a result held across a call in callee-saved registers is computed before the call', () => {
    expect(lift('dkeep', { g: { params: 0 } })).toBe(
      'double dkeep(double a0, double a1) {\n    double v0;\n    v0 = a0 + a1;\n    g();\n    return v0;\n}\n',
    );
  });
});

// `a + 1.5` stages r2=0x3ff80000, r3=0: two constant words, read high word first as the double
// they spell — a long long's naming of that pair is a different number.
test('a literal operand is the double its words spell', () => {
  expect(lift('dconst')).toBe('double dconst(double a0) {\n    return a0 + 1.5;\n}\n');
});

// The fold is its own pass and its own trace stage, ahead of the 64-bit integer helpers: the stage
// that first shows the doubles is the float one, and the 64-bit one changes nothing after it.
test('the double parameters appear at the soft-float stage', () => {
  const { report } = decompileTraced('dadd', asm, targetFor('agbcc', TOOLCHAIN_TARGETS.agbcc.canonicalFlags));
  const first = report.trace.find((s) => s.irDump?.includes('%0: f64'));
  expect(first?.id).toBe('stage:floathelpers');
  expect(first?.title).toBe('Soft-float lower (bl __adddf3 → float op, a declared double, a literal)');
  const at = (id: string) => report.trace.find((s) => s.id === id)?.irDump;
  expect(at('stage:widehelpers') ?? at('stage:floathelpers')).toBe(at('stage:floathelpers'));
});

describe('what refuses', () => {
  test('an operand loaded from memory', () => {
    expect(() => lift('dld')).toThrow(/no model for the runtime helper '__adddf3'/);
  });

  // `*(int *)&c` is the double's HIGH word, which agbcc returns out of r0.
  test('a result read as a word', () => {
    expect(() => lift('dhalf')).toThrow(/no model for the runtime helper '__adddf3'/);
  });

  test('a result stored as two words', () => {
    expect(() => lift('dst1')).toThrow(/no model for the runtime helper '__negdf2'/);
  });

  // A declaration that the callee takes a long long builds the pair, and it is still not a double;
  // one that it takes a double hands it the double (`double-args.test.ts`).
  test('a result passed to an ordinary callee declared to take a long long', () => {
    expect(() => lift('dpass', { use: { params: ['s64'] } })).toThrow(/no model for the runtime helper '__adddf3'/);
    expect(lift('dpass', { use: { params: ['double'], returnsVoid: true } })).toBe(
      'void dpass(double a0, double a1) {\n    use(a0 + a1);\n}\n',
    );
  });

  // A double into a compare, against a literal agbcc loads from its pool: the compare is the test
  // its result is put to, `> 0`.
  test('dgt: a double into __gtdf2', () => {
    expect(lift('dgt')).toBe(
      's32 dgt(double a0, double a1) {\n    s32 v0;\n    if (a0 + a1 > 0.0) {\n        v0 = 1;\n    } else {\n' +
        '        v0 = 0;\n    }\n    return v0;\n}\n',
    );
  });

  // A double into an ordinary callee is no long long, and the refusal says so rather than asking
  // for a prototype that states one: with one, the pair is built and the fold refuses it (`a result
  // passed to an ordinary callee declared to take a long long` above).
  test('dpass: a double into use', () => {
    expect(() => lift('dpass')).toThrow(
      "argument 1 of the call to 'use' is the low half of a 64-bit value, the double '__adddf3' returned",
    );
    expect(() => lift('dpass')).not.toThrow(/long long/);
  });
});

// THE FOLD READS EACH VALUE'S WIDTH OFF THE HELPER'S SIGNATURE, so the single-precision arithmetic
// is a table entry and nothing else, over agbcc's own listings of the same shapes.
describe('the single-precision arithmetic helpers are the float ops', () => {
  const single = readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-soft-single.s'), 'utf8');
  const liftSingle = (name: string, prototypes: Prototypes = {}) =>
    decompile(name, single, ARMV4T_AGBCC, { prototypes }).source;

  test.each([
    ['fadd', 'float fadd(float a0, float a1) {\n    return a0 + a1;\n}\n'],
    ['fchain', 'float fchain(float a0, float a1, float a2) {\n    return (a0 + a1) * a2;\n}\n'],
    ['fneg', 'float fneg(float a0) {\n    return -a0;\n}\n'],
  ])('%s', (name, source) => {
    expect(liftSingle(name)).toBe(source);
  });

  // A count declares `fuse` without typing its word, so nothing says the sum is handed as a float.
  test('a result passed to a callee declared by a count refuses', () => {
    expect(() => liftSingle('fpass', { fuse: { params: 1 } })).toThrow(/no model for the runtime helper '__addsf3'/);
  });

  // UNDECLARED, `fuse` is handed the sum the helper left in r0 (frontend/call-plan.ts, agbcc deleting
  // a dead libcall), with no `__extendsfdf2` between, so it is fitted the `float` parameter the bytes
  // need (raise/floathelpers.ts `fitUndeclaredCalls`), which the candidate declares.
  test('fpass: a result handed to an undeclared callee is fitted a float parameter', () => {
    expect(liftSingle('fpass')).toBe('void fpass(float a0, float a1) {\n    fuse(a0 + a1);\n}\n');
  });
});

// A CONVERSION IS A FLOAT HELPER WITH AN INTEGER ON ONE SIDE: its float side keeps the closed-set
// rule above, and its integer side is any integer the function computes or is handed.
describe('the conversion helpers are the casts', () => {
  const single = readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-soft-single.s'), 'utf8');
  const liftSingle = (name: string) => decompile(name, single, ARMV4T_AGBCC).source;

  test.each([
    ['f2i', 's32 f2i(float a0) {\n    return (s32)a0;\n}\n'],
    ['i2f', 'float i2f(s32 a0) {\n    return (float)a0;\n}\n'],
    ['fconv', 's32 fconv(float a0, float a1) {\n    return (s32)(a0 + a1);\n}\n'],
  ])('%s', (name, source) => {
    expect(liftSingle(name)).toBe(source);
  });

  test.each([
    ['d2i', 's32 d2i(double a0, double a1) {\n    return (s32)(a0 * a1);\n}\n'],
    ['d2f', 'float d2f(double a0, double a1) {\n    return (float)(a0 - a1);\n}\n'],
  ])('%s: a double into a conversion', (name, source) => {
    expect(lift(name)).toBe(source);
  });
});

describe('what the table names', () => {
  // Each conversion is the C cast it computes, at the widths its signature states: a long long is
  // the 64-bit side of `__fixsfdi` and `__floatdisf`, and the unsigned conversions out of a float
  // are `fptoui`. There is no unsigned conversion INTO a float, because agbcc calls none.
  test('every conversion, with the op it computes', () => {
    const conversions = {
      __fixsfsi: ['fptosi', [32], 32],
      __fixunssfsi: ['fptoui', [32], 32],
      __floatsisf: ['sitofp', [32], 32],
      __fixdfsi: ['fptosi', [64], 32],
      __fixunsdfsi: ['fptoui', [64], 32],
      __floatsidf: ['sitofp', [32], 64],
      __fixsfdi: ['fptosi', [32], 64],
      __fixunssfdi: ['fptoui', [32], 64],
      __floatdisf: ['sitofp', [64], 32],
      __fixdfdi: ['fptosi', [64], 64],
      __fixunsdfdi: ['fptoui', [64], 64],
      __floatdidf: ['sitofp', [64], 64],
      __extendsfdf2: ['fpext', [32], 64],
      __truncdfsf2: ['fptrunc', [64], 32],
    } as const;
    for (const [name, [op, params, returns]] of Object.entries(conversions)) {
      expect(AGBCC_RUNTIME_HELPERS[name], name).toEqual({ op, params, returns });
    }
  });

  // A compare has no one op: which compare it is depends on the test its result is put to, so each
  // states libgcc's answer on a NaN instead (`raise/floathelpers.ts` reads the rest off the test).
  test('every compare, with its answer on a NaN and no op', () => {
    const unordered = { __eqsf2: 1, __nesf2: 1, __ltsf2: 1, __lesf2: 1, __gtsf2: -1, __gesf2: -1 } as const;
    for (const [name, nan] of Object.entries(unordered)) {
      for (const helper of [name, name.replace('sf2', 'df2')]) {
        expect(AGBCC_RUNTIME_HELPERS[helper]?.op, helper).toBeUndefined();
        expect(AGBCC_RUNTIME_HELPERS[helper]?.unordered, helper).toBe(nan);
      }
    }
  });

  test('the float arithmetic, the compares and the conversions are float helpers, and nothing else is', () => {
    const floats = Object.keys(AGBCC_RUNTIME_HELPERS).filter((name) => isFloatHelper(AGBCC_RUNTIME_HELPERS[name]));
    expect(floats).toEqual([
      '__adddf3',
      '__subdf3',
      '__muldf3',
      '__divdf3',
      '__negdf2',
      '__addsf3',
      '__subsf3',
      '__mulsf3',
      '__divsf3',
      '__negsf2',
      '__eqsf2',
      '__nesf2',
      '__gtsf2',
      '__gesf2',
      '__ltsf2',
      '__lesf2',
      '__eqdf2',
      '__nedf2',
      '__gtdf2',
      '__gedf2',
      '__ltdf2',
      '__ledf2',
      '__fixsfsi',
      '__fixunssfsi',
      '__floatsisf',
      UNSIGNED_TO_SINGLE,
      '__fixdfsi',
      '__fixunsdfsi',
      '__floatsidf',
      '__fixsfdi',
      '__fixunssfdi',
      '__floatdisf',
      '__fixdfdi',
      '__fixunsdfdi',
      '__floatdidf',
      '__extendsfdf2',
      '__truncdfsf2',
    ]);
  });
});
