// A function in BOTH PRECISIONS, typed value by value (frontend/fpu.ts `precisionsAtEntry`): each
// float by the instruction that computes it, an argument by the own declaration or else by what reads
// it first, a join by what its paths bring. The conversions between the two are decoded onto C's
// (`fptrunc`, `fpext`): PowerPC `frsp`, MIPS `cvt.s.d` and `cvt.d.s`, and on PowerPC the widening no
// instruction performs — a single an FPR holds is the double it is, exactly. Each expected source
// was compiled back to its listing at the toolchain's canonical flags, and each lift was run against
// its source on the host over NaNs, signed zeros, infinities and subnormals. Toolchain-free.
import { describe, expect, test } from 'vitest';

import { argumentDemands, precisionsAtEntry } from '../src/frontend/fpu';
import { decompile } from '../src/pipeline';
import { MIPS_GCC, MIPS_IDO, PPC_MWCC, type TargetDescription } from '../src/target';

const objdump = (sym: string, body: string) => `00000000 <${sym}>:\n${body}`;
const lift = (target: TargetDescription, body: string, prototypes = {}) =>
  decompile('a', objdump('a', body), target, { prototypes }).source;
const fn = (params: string[], returns: string) => ({ params, returns });
const sub = (params: string[]) => ({ params, returnsVoid: true });

describe('PowerPC: frsp rounds a double to a single', () => {
  // `float m4(double x){ return x; }`, `float m5(float a, float b){ return (double)a * b; }`
  test('an argument only frsp reads is a double', () => {
    expect(lift(PPC_MWCC, '   0:\tfrsp    f1,f1\n   4:\tblr\n')).toBe(
      'float a(double a0) {\n    return (float)a0;\n}\n',
    );
  });
  test('a double op over two declared singles converts each, as C does, with no instruction', () => {
    expect(
      lift(PPC_MWCC, '   0:\tfmul    f1,f1,f2\n   4:\tfrsp    f1,f1\n   8:\tblr\n', {
        a: fn(['float', 'float'], 'float'),
      }),
    ).toBe('float a(float a0, float a1) {\n    return (float)((double)a0 * (double)a1);\n}\n');
  });
  // ac-decomp's `fabsf`: `(float)fabs((double)x)`, mwcc's `fabs; frsp`. A single rounds as the
  // double it is, and `(float)(double)__fabsf(x)` is `fabs; frsp` on every mwcc build. `__fnabs`
  // returns a double, so its single is widened by taking it over the widened operand: mwcc 2.3.3
  // compiles `(float)(double)(float)__fnabs(x)` to `fnabs; frsp; frsp`.
  test('frsp of an absolute value of a single rounds the single, or the double __fnabs returns', () => {
    expect(
      lift(PPC_MWCC, '   0:\tfabs    f1,f1\n   4:\tfrsp    f1,f1\n   8:\tblr\n', { a: fn(['float'], 'float') }),
    ).toBe('float a(float a0) {\n    return (float)(double)__fabsf(a0);\n}\n');
    expect(
      lift(PPC_MWCC, '   0:\tfnabs   f1,f1\n   4:\tfrsp    f1,f1\n   8:\tblr\n', { a: fn(['float'], 'float') }),
    ).toBe('float a(float a0) {\n    return (float)__fnabs((double)a0);\n}\n');
    // across a block boundary the single is a variable, and widens as any single does
    expect(
      lift(
        PPC_MWCC,
        '   0:\tlwz     r0,0(r3)\n   4:\tfabs    f0,f1\n   8:\tcmpwi   r0,0\n   c:\tbeq-    18 <a+0x18>\n' +
          '  10:\tli      r0,0\n  14:\tstw     r0,0(r3)\n  18:\tfrsp    f1,f0\n  1c:\tblr\n',
        { a: fn(['float', 'int *'], 'float') },
      ),
    ).toContain('return (float)(double)__fabsf(');
  });
  test('the store of a rounded double, and a single stored as a double', () => {
    const fd2f = '   0:\tlfd     f0,0(r4)\n   4:\tfrsp    f0,f0\n   8:\tstfs    f0,0(r3)\n   c:\tblr\n';
    expect(lift(PPC_MWCC, fd2f, { a: sub(['float *', 'double *']) })).toBe(
      'void a(float *a0, double *a1) {\n    *a0 = (float)*a1;\n}\n',
    );
    const f2d = '   0:\tlfs     f0,0(r4)\n   4:\tstfd    f0,0(r3)\n   8:\tblr\n';
    expect(lift(PPC_MWCC, f2d, { a: sub(['double *', 'float *']) })).toBe(
      'void a(double *a0, float *a1) {\n    *a0 = (double)*a1;\n}\n',
    );
  });
  // `double e(float x){ return x; }` is a bare `blr`: only the declaration says a double is returned
  test('a single returned as a double converts with no instruction', () => {
    expect(lift(PPC_MWCC, '   0:\tblr\n', { a: fn(['float'], 'double') })).toBe(
      'double a(float a0) {\n    return (double)a0;\n}\n',
    );
    const sel = '   0:\tcmpwi   r3,0\n   4:\tbnelr-\n   8:\tfmr     f1,f2\n   c:\tblr\n';
    expect(lift(PPC_MWCC, sel, { a: fn(['int', 'float', 'double'], 'double') })).toBe(
      'double a(int a0, float a1, double a2) {\n    if (a0 == 0) {\n        return a2;\n    } else {\n        return (double)a1;\n    }\n}\n',
    );
  });
  test('a join both paths bring a single to is a single', () => {
    const body =
      '   0:\tcmpwi   r3,0\n   4:\tbeq-    10 <a+0x10>\n   8:\tfmr     f1,f2\n   c:\tb       14 <a+0x14>\n' +
      '  10:\tfrsp    f1,f1\n  14:\tfmuls   f1,f1,f1\n  18:\tblr\n';
    expect(lift(PPC_MWCC, body, { a: fn(['int', 'double', 'float'], 'float') })).toBe(
      'float a(int a0, double a1, float a2) {\n    if (a0 == 0) a2 = (float)a1;\n    return a2 * a2;\n}\n',
    );
  });
});

// A function whose instructions state one precision while its own declaration spells a float of the
// other is in both (frontend/fpu.ts `declaredPrecision`), and is typed value by value: a declared
// double read by no op that states a precision stays the double it is declared.
describe('the own declaration of the other precision than the instructions state', () => {
  // `float w6(double *p, double x, float a){ *p = x; return a + a; }`: `stfd f1; fadds f1,f2,f2`
  test('PowerPC: a declared double stored by stfd beside single arithmetic', () => {
    const body = '   0:\tstfd    f1,0(r3)\n   4:\tfadds   f1,f2,f2\n   8:\tblr\n';
    expect(lift(PPC_MWCC, body, { a: fn(['double *', 'double', 'float'], 'float') })).toBe(
      'float a(double *a0, double a1, float a2) {\n    *a0 = a1;\n    return a2 + a2;\n}\n',
    );
  });
  // `double h(double x, float *q){ *q = *q * *q; return __fabs(x); }`
  test('PowerPC: a declared double absolute value returned beside single arithmetic', () => {
    const body =
      '   0:\tlfs     f0,0(r3)\n   4:\tfabs    f1,f1\n   8:\tfmuls   f0,f0,f0\n   c:\tstfs    f0,0(r3)\n  10:\tblr\n';
    expect(lift(PPC_MWCC, body, { a: fn(['double', 'float *'], 'double') })).toBe(
      'double a(double a0, float *a1) {\n    *a1 = *a1 * *a1;\n    return __fabs(a0);\n}\n',
    );
  });
  // gcc 2.7.2's `float w7(double x, float a){ return a + a; }`: the double takes two integer slots
  test('MIPS: an unread declared double beside a single', () => {
    expect(
      lift(MIPS_GCC, '   0:\tjr\tra\n   4:\tadd.s\t$f0,$f14,$f14\n', { a: fn(['double', 'float'], 'float') }),
    ).toBe('float a(double a0, float a1) {\n    return a1 + a1;\n}\n');
  });
});

// The argument layout reads each FPU argument's own precision (frontend/fpu.ts `fpuArgSlots`
// `floatTypeOf`): PowerPC spells the parameters in the declared order only where each float
// register's precision is the declaration's, and o32 gives a double two integer slots and a single one.
describe('the argument slots of a function in both precisions', () => {
  // `float h1(double d, int *p){ *p = 1; return d; }`: mwcc refuses the int-first spelling under it
  test('PowerPC: the declared order, a double before an integer', () => {
    const body = '   0:\tli      r0,1\n   4:\tfrsp    f1,f1\n   8:\tstw     r0,0(r3)\n   c:\tblr\n';
    expect(lift(PPC_MWCC, body, { a: fn(['double', 'int *'], 'float') })).toBe(
      'float a(double a0, s32 *a1) {\n    *a1 = 1;\n    return (float)a0;\n}\n',
    );
  });
  // `double g1(double a, float b, int c){ return a + b + c; }`: b is slot 2, c is a3
  test('MIPS: a single after a double takes one slot', () => {
    const ido =
      '   0:\tmtc1\ta3,$f8\n   4:\tcvt.d.s\t$f4,$f14\n   8:\tcvt.d.w\t$f10,$f8\n   c:\tadd.d\t$f6,$f4,$f12\n' +
      '  10:\tjr\tra\n  14:\tadd.d\t$f0,$f6,$f10\n';
    expect(lift(MIPS_IDO, ido)).toBe(
      'double a(double a0, float a1, s32 a2) {\n    return (double)a1 + a0 + (double)a2;\n}\n',
    );
    // gcc 2.7.2's, whose `nop`s name no register
    const gcc =
      '   0:\tcvt.d.s\t$f14,$f14\n   4:\tadd.d\t$f12,$f12,$f14\n   8:\tmtc1\ta3,$f0\n   c:\tnop\n' +
      '  10:\tcvt.d.w\t$f0,$f0\n  14:\tjr\tra\n  18:\tadd.d\t$f0,$f12,$f0\n  1c:\tnop\n';
    expect(lift(MIPS_GCC, gcc)).toBe(
      'double a(double a0, float a1, s32 a2) {\n    return a0 + (double)a1 + (double)a2;\n}\n',
    );
    // `float g3(float a, double b){ return a + (float)b; }`: a double after a single starts at slot 2
    expect(lift(MIPS_GCC, '   0:\tcvt.s.d\t$f0,$f14\n   4:\tjr\tra\n   8:\tadd.s\t$f0,$f12,$f0\n')).toBe(
      'float a(float a0, double a1) {\n    return a0 + (float)a1;\n}\n',
    );
  });
});

describe('PowerPC: what refuses', () => {
  // `fadds` rounds the exact sum of its operands once; `(float)d + f` in C rounds twice
  test('a single op over a double', () => {
    expect(() => lift(PPC_MWCC, '   0:\tfadd    f0,f1,f2\n   4:\tfmuls   f1,f0,f1\n   8:\tblr\n')).toThrow(
      /'fmuls' at 0x4 computes in single precision on a f64, which rounds once/,
    );
  });
  // `stfs` of a double cuts its fraction with no rounding, which no C conversion is
  test('stfs of a double', () => {
    const body = '   0:\tfadd    f0,f1,f2\n   4:\tstfs    f0,0(r3)\n   8:\tfrsp    f1,f1\n   c:\tblr\n';
    expect(() => lift(PPC_MWCC, body, { a: fn(['float *', 'double', 'double'], 'float') })).toThrow(
      /'stfs' at 0x4 stores a f64 as a single, which cuts its bits/,
    );
  });
  test('a join of a single and a double', () => {
    const body =
      '   0:\tcmpwi   r3,0\n   4:\tbeq-    10 <a+0x10>\n   8:\tfmr     f1,f2\n   c:\tb       14 <a+0x14>\n' +
      '  10:\tfadd    f1,f1,f1\n  14:\tfrsp    f1,f1\n  18:\tblr\n';
    expect(() => lift(PPC_MWCC, body, { a: fn(['int', 'double', 'float'], 'float') })).toThrow(
      /f1 holds a single on one path into a join and a double on another/,
    );
  });
});

describe('MIPS: cvt.s.d and cvt.d.s', () => {
  test.each([MIPS_IDO, MIPS_GCC])('the conversions, and a double product of two singles (%#)', (target) => {
    expect(lift(target, '   0:\tjr\tra\n   4:\tcvt.s.d\t$f0,$f12\n')).toBe(
      'float a(double a0) {\n    return (float)a0;\n}\n',
    );
    expect(lift(target, '   0:\tjr\tra\n   4:\tcvt.d.s\t$f0,$f12\n')).toBe(
      'double a(float a0) {\n    return (double)a0;\n}\n',
    );
    const mul =
      '   0:\tcvt.d.s\t$f4,$f12\n   4:\tcvt.d.s\t$f6,$f14\n   8:\tmul.d\t$f8,$f4,$f6\n   c:\tjr\tra\n  10:\tcvt.s.d\t$f0,$f8\n';
    expect(lift(target, mul)).toBe('float a(float a0, float a1) {\n    return (float)((double)a0 * (double)a1);\n}\n');
  });
  // a MIPS instruction converts nothing it reads: a double's register read as a single is its low word
  test('a value read in the other precision refuses', () => {
    expect(() => lift(MIPS_IDO, '   0:\tcvt.d.s\t$f4,$f12\n   4:\tjr\tra\n   8:\tadd.s\t$f0,$f4,$f12\n')).toThrow(
      /'add\.s' at 0x8 reads a f64 as a f32, which no compiled function does/,
    );
    expect(() => lift(MIPS_IDO, '   0:\tjr\tra\n   4:\tcvt.s.d\t$f0,$f12\n', { a: fn(['float'], 'float') })).toThrow(
      /'cvt\.s\.d' at 0x4 reads a f32 as a f64/,
    );
  });
  test('an argument read in both precisions refuses', () => {
    const body = '   0:\tcvt.d.s\t$f4,$f12\n   4:\tadd.s\t$f0,$f12,$f12\n   8:\tjr\tra\n   c:\tadd.d\t$f2,$f12,$f4\n';
    expect(() => lift(MIPS_IDO, body)).toThrow(/the argument in \$f12 is read as a single and as a double/);
  });
});

describe('the dataflow', () => {
  // a write of a width states it, a copy keeps its source's (`FpAccessOf`)
  type I = { d?: string; s?: string; w?: 32 | 64 };
  const effects = (i: I) => ({
    reads: [],
    writes: i.d === undefined ? [] : [{ key: i.d, width: i.w ?? null }],
    ...(i.d !== undefined && i.w === undefined ? { copies: { from: i.s!, to: i.d } } : {}),
  });
  test('a join of one precision keeps it, of two is both, and a copy carries its source', () => {
    // 0 -> 1, 0 -> 2, 1 -> 3, 2 -> 3
    const bodies: I[][] = [
      [{ d: 'f0', w: 32 }],
      [{ d: 'f1', s: 'f0' }],
      [
        { d: 'f1', w: 64 },
        { d: 'f0', w: 32 },
      ],
      [],
    ];
    const at = precisionsAtEntry(bodies, [[], [0], [0], [1, 2]], new Map([['f2', 64]]), effects);
    expect(at[3].get('f0')).toBe(32);
    expect(at[3].get('f1')).toBe('both');
    expect(at[3].get('f2')).toBe(64);
    expect(at[1].get('f1')).toBeUndefined();
  });
  test('a write of no precision leaves nothing a join may type', () => {
    const clears = (i: I) => ({ reads: [], writes: i.d === undefined ? [] : [{ key: i.d, width: i.w ?? null }] });
    const at = precisionsAtEntry([[{ d: 'f1' }], []], [[], [0]], new Map([['f1', 64]]), clears);
    expect(at[1].has('f1')).toBe(false);
  });
  test('a loop carries what its body writes back to its header', () => {
    const bodies: I[][] = [[], [{ d: 'f1', s: 'f1' }], [{ d: 'f1', w: 32 }]];
    const at = precisionsAtEntry(bodies, [[], [0, 2], [1]], new Map([['f1', 64]]), effects);
    expect(at[1].get('f1')).toBe('both');
  });
  test('an argument is read in the precisions of its readers before a write, through copies', () => {
    type A = { r?: [string, 32 | 64 | null]; w?: string; c?: [string, string] };
    const access = (i: A) => ({
      reads: i.r ? [{ key: i.r[0], width: i.r[1] }] : [],
      writes: i.w ? [{ key: i.w, width: null }] : i.c ? [{ key: i.c[1], width: null }] : [],
      ...(i.c ? { copies: { from: i.c[0], to: i.c[1] } } : {}),
    });
    const bodies: A[][] = [[{ r: ['f1', null], c: ['f1', 'f0'] }, { r: ['f0', 64] }, { w: 'f1' }, { r: ['f1', 32] }]];
    expect([...argumentDemands(bodies, [[]], 'f1', access)]).toEqual([64]);
  });
});
