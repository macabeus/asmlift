// A float's ABSOLUTE VALUE (the IR's `fabs`), lifted on both FPU ISAs and spelled as each compiler's
// C spells it (`TargetDescription.absoluteValue`): C has no operator for it, and `x < 0 ? -x : x` is
// no spelling of it — wrong on a negative zero and a NaN, and a compare and a negation on every
// compiler here. Each expected source below was compiled back to the listing it lifts from at the
// toolchain's canonical flags (mwcc_242_81, gcc2.7.2, gcc2.7.2kmc, ido7.1). Toolchain-free.
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import { MIPS_GCC, MIPS_IDO, PPC_MWCC, type TargetDescription } from '../src/target';

const objdump = (sym: string, body: string) => `00000000 <${sym}>:\n${body}`;
const lift = (target: TargetDescription, body: string, prototypes = {}) =>
  decompile('a', objdump('a', body), target, { prototypes }).source;
const fn = (params: string[], returns: string) => ({ params, returns });

describe('PowerPC: fabs and fnabs, of no precision, as mwcc spells each', () => {
  const FABS = '   0:\tfabs    f1,f1\n   4:\tblr\n';
  test('a single is __fabsf, which mwcc compiles to fabs alone', () => {
    expect(lift(PPC_MWCC, FABS, { a: fn(['float'], 'float') })).toBe(
      'float a(float a0) {\n    return __fabsf(a0);\n}\n',
    );
  });
  test('a double is __fabs, which returns a double', () => {
    expect(lift(PPC_MWCC, FABS, { a: fn(['double'], 'double') })).toBe(
      'double a(double a0) {\n    return __fabs(a0);\n}\n',
    );
  });
  // `-__fabs(x)` compiles to `fabs; fneg`: the negated absolute value has an intrinsic of its own
  // which is why a target that names none refuses rather than spelling `-__fabs(x)`
  test('fnabs is __fnabs, and refuses where a target names none', () => {
    const FNABS = '   0:\tfnabs   f1,f1\n   4:\tblr\n';
    expect(lift(PPC_MWCC, FNABS, { a: fn(['double'], 'double') })).toBe(
      'double a(double a0) {\n    return __fnabs(a0);\n}\n',
    );
    const unnamed = { ...PPC_MWCC, absoluteValue: { ...PPC_MWCC.absoluteValue!, negated: undefined } };
    expect(() => lift(unnamed, FNABS, { a: fn(['double'], 'double') })).toThrow(
      "'fnabs' at 0x0 takes a negated absolute value, which this compiler has no C spelling of",
    );
  });
  test('it is a call-shaped operand inside an expression', () => {
    expect(lift(PPC_MWCC, '   0:\tfabs    f0,f1\n   4:\tfmuls   f1,f2,f0\n   8:\tblr\n')).toBe(
      'float a(float a0, float a1) {\n    return a1 * __fabsf(a0);\n}\n',
    );
  });
});

describe('MIPS: abs.s and abs.d', () => {
  const ABS_S = '   0:\tjr\tra\n   4:\tabs.s\t$f0,$f12\n';
  const ABS_D = '   0:\tjr\tra\n   4:\tabs.d\t$f0,$f12\n';
  // gcc 2.7.2 and KMC: `__builtin_fabs` returns a double, and gcc narrows the cast-back of a float's
  // to `abs.s`; KMC's `-fno-builtin` does not turn the `__builtin_` spelling off.
  test('gcc and KMC: __builtin_fabs, cast back to a single', () => {
    expect(lift(MIPS_GCC, ABS_S)).toBe('float a(float a0) {\n    return (float)__builtin_fabs(a0);\n}\n');
    expect(lift(MIPS_GCC, ABS_D)).toBe('double a(double a0) {\n    return __builtin_fabs(a0);\n}\n');
  });
  // IDO: `fabsf`/`fabs` compile to `abs.s`/`abs.d` only under math.h's `#pragma intrinsic`, and an
  // undeclared one is C's implicit `int` function, so the lift names one only where it is declared.
  test('IDO: fabsf and fabs, where the context declares them', () => {
    expect(lift(MIPS_IDO, ABS_S, { fabsf: fn(['float'], 'float') })).toBe(
      'float a(float a0) {\n    return fabsf(a0);\n}\n',
    );
    expect(lift(MIPS_IDO, ABS_D, { fabs: fn(['double'], 'double') })).toBe(
      'double a(double a0) {\n    return fabs(a0);\n}\n',
    );
  });
  // `float fabsf(float x){ return fabsf(x); }` under the pragma is `abs.s` alone, and its own
  // declaration declares `fabsf`; without the pragma the lift's C is a call to itself.
  test('IDO: the function the spelling names refuses, though its own declaration declares it', () => {
    const own = (sym: string, body: string, proto: object) =>
      decompile(sym, objdump(sym, body), MIPS_IDO, { prototypes: { [sym]: proto } }).source;
    expect(() => own('fabsf', ABS_S, fn(['float'], 'float'))).toThrow(
      "'abs.s' at 0x4 takes an absolute value, which this compiler spells 'fabsf', and that is the function " +
        'being lifted: the C would call itself',
    );
    expect(() => own('fabs', ABS_D, fn(['double'], 'double'))).toThrow(/spells 'fabs', and that is the function/);
  });
  test('IDO: undeclared, or declared returning another type, refuses', () => {
    expect(() => lift(MIPS_IDO, ABS_S)).toThrow(
      "'abs.s' at 0x4 takes an absolute value, which this compiler spells 'fabsf', and the function's context " +
        "does not declare 'fabsf' to return a float",
    );
    expect(() => lift(MIPS_IDO, ABS_D, { fabs: fn(['double'], 'int') })).toThrow(/does not declare 'fabs'/);
  });
  test('a target that states no spelling refuses', () => {
    expect(() => lift({ ...MIPS_GCC, absoluteValue: undefined }, ABS_S)).toThrow(
      /takes an absolute value, which this compiler has no C spelling of/,
    );
  });
});
