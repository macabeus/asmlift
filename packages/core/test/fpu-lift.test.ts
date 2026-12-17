// Hardware floating point, lifted: the single-precision arithmetic, through the ABI's float homes
// (`TargetDescription.fpu`, frontend/fpu.ts). What still refuses, and by which message, is
// `fp-refusal.test.ts`'s; this file pins what lifts and the refusals the homes themselves add.
//
// WITHOUT THE HOMES — the ablation `docs/floating-point.md` §2 measures — the decoded arithmetic
// lifts `float fadd(float a, float b){ return a + b; }` as
// `void fadd(s32 a0, s32 a1) { return; }` — phantom integer parameters and a dead add. Every
// positive case below would be that, or a decline, without the homes. Toolchain-free.
import { describe, expect, test } from 'vitest';

import { bindSpecParams } from '../src/backend/cpp';
import { parseAsmData } from '../src/frontend/asmdata';
import {
  type HomeTouch,
  carryFloatHome,
  constantLiteral,
  floatHomeAt,
  floatLeavesFile,
  fpMemoryOp,
  homeWritesOnlyReturned,
  readFloatHome,
  returnHomeRule,
  settleReturnHome,
  singleLiteral,
} from '../src/frontend/fpu';
import { type Fn, type Op, type Value, mkOp, mkValue } from '../src/ir/core';
import { parse } from '../src/ir/parse';
import { T } from '../src/ir/types';
import { verify } from '../src/ir/verify';
import type { SFn } from '../src/l3/ast';
import { decompile, raiseRecovered } from '../src/pipeline';
import { globalsFromContext, ownContextEntry, prototypesFromContext } from '../src/proto-context';
import { MIPS_GCC, MIPS_IDO, PPC_MWCC, TOOLCHAIN_TARGETS, type TargetDescription, targetFor } from '../src/target';
import { run } from './float-interp';

const lift = (sym: string, asm: string, target: TargetDescription = MIPS_IDO) => decompile(sym, asm, target).source;
/** One objdump function under its symbol header, the shape the benchmark's targets carry. */
const objdump = (sym: string, body: string) => `00000000 <${sym}>:\n${body}`;
/** The Splat dialect, whose o32 ABI names (`$fa0`) are one register with objdump's numbers. */
const splat = (sym: string, lines: string[]) =>
  `glabel ${sym}\n${lines
    .map(
      (l, i) =>
        `/* ${(i * 4).toString(16).padStart(6, '0')} ${(0x80000000 + i * 4).toString(16).toUpperCase()} 00000000 */  ${l}`,
    )
    .join('\n')}\nendlabel ${sym}\n`;

// `pnpm bench target synthetic:fadd:<tc>`'s own listing: `float fadd(float a, float b){ return a + b; }`
// at IDO 7.1 `-mips2 -O2 -32` and KMC GCC `-O2 -mips3 -mfp32`, which print the same two instructions.
const FADD = objdump('fadd', '   0:\tjr\tra\n   4:\tadd.s\t$f0,$f12,$f14\n');

// Compiled with GCC_KMC_TOOLCHAIN's flags (`-O2 -mips3 -mabi=32 -mgp32 -mfp32 -G 0`) from
//   float sel(float a, float b, int c){ return c ? a : b; }
//   float pw(float a, int n){ float r = a; while (--n) r = r * a; return r; }
//   float neg2(float a, float b){ return -(a - b); }
//   float second(float a, float b){ return b; }
//   float poly(float x, float y){ return (x * x - y) / (x + y); }
// and disassembled `--no-show-raw-insn`. Each lift below recompiles through the same compiler to
// this listing instruction for instruction (checked by hand when the fixture was taken).
const KMC = `00000000 <sel>:
   0:\tbeqz\ta2,c <sel+0xc>
   4:\tmov.s\t$f0,$f14
   8:\tmov.s\t$f0,$f12
   c:\tjr\tra
  10:\tnop

00000014 <pw>:
  14:\taddiu\ta1,a1,-1
  18:\tbeqz\ta1,2c <pw+0x18>
  1c:\tmov.s\t$f0,$f12
  20:\taddiu\ta1,a1,-1
  24:\tbnez\ta1,20 <pw+0xc>
  28:\tmul.s\t$f0,$f0,$f12
  2c:\tjr\tra
  30:\tnop

00000034 <neg2>:
  34:\tsub.s\t$f0,$f12,$f14
  38:\tjr\tra
  3c:\tneg.s\t$f0,$f0

00000040 <second>:
  40:\tjr\tra
  44:\tmov.s\t$f0,$f14

00000048 <poly>:
  48:\tmul.s\t$f0,$f12,$f12
  4c:\tadd.s\t$f12,$f12,$f14
  50:\tsub.s\t$f0,$f0,$f14
  54:\tjr\tra
  58:\tdiv.s\t$f0,$f0,$f12
  5c:\tnop
`;

describe('MIPS o32: single-precision arithmetic through $f12/$f14 and $f0', () => {
  test.each([
    ['ido7.1', MIPS_IDO],
    ['gcc2.7.2kmc', MIPS_GCC],
  ])('the fadd row lifts to the program that compiled it (%s)', (_tc, target) => {
    const src = lift('fadd', FADD, target);
    expect(src).toBe('float fadd(float a0, float a1) {\n    return a0 + a1;\n}\n');
  });

  test('the Splat dialect names the same registers, so it lifts to the same program', () => {
    expect(lift('fadd', splat('fadd', ['jr          $ra', 'add.s       $fv0, $fa0, $fa1']))).toBe(lift('fadd', FADD));
  });

  test('operand order, negation and a nested expression', () => {
    expect(lift('neg2', KMC, MIPS_GCC)).toContain('return -(a0 - a1);');
    expect(lift('poly', KMC, MIPS_GCC)).toContain('return (a0 * a0 - a1) / (a0 + a1);');
  });

  // MIPS II and III have no fused multiply-add, so a product feeding a sum stays inline
  // (target.ts `contractsFloatProducts`). Compiled at IDO 7.1's synthetic flags from
  //   float q14(float p0, float p1) { return ((p0 * p0) + (p1 + p0)); }
  // the named spelling `v0 = a0 * a0; return v0 + (a1 + a0);` swaps `$f4` and `$f6`, and this one
  // recompiles to the listing.
  test('a product feeding a sum is not named where the compiler cannot contract it', () => {
    const Q14 = objdump(
      'q14',
      '   0:\tmul.s\t$f4,$f12,$f12\n   4:\tadd.s\t$f6,$f14,$f12\n   8:\tjr\tra\n   c:\tadd.s\t$f0,$f4,$f6\n',
    );
    expect(lift('q14', Q14, MIPS_IDO)).toBe('float q14(float a0, float a1) {\n    return a0 * a0 + (a1 + a0);\n}\n');
  });

  // THE 'leading' SLOT RULE. The two floats take o32 slots 0 and 1, so the integer arrives in `a2`,
  // and ranking it by its own register is what puts it third rather than first.
  test('an integer argument after two floats is the third parameter', () => {
    const src = lift('sel', KMC, MIPS_GCC);
    expect(src).toContain('float sel(float a0, float a1, s32 a2)');
    expect(src).toContain('return a1;');
  });

  // A float carried round a loop is a phi of the FPU's file, typed a float where the SSA builder
  // mints it — recovery's s32 default would otherwise declare it an integer.
  test('a float carried round a loop is declared a float', () => {
    const src = lift('pw', KMC, MIPS_GCC);
    expect(src).toContain('float pw(float a0, s32 a1)');
    expect(src).toMatch(/float v\d;/);
    expect(src).toMatch(/v\d = v\d \* a0;/);
  });

  // `$f14` is the SECOND float argument whatever became of the first, so the first is a parameter
  // too: a one-parameter signature would hand the caller's `a` to `b`.
  test('an unread first float argument is still a parameter', () => {
    expect(lift('second', KMC, MIPS_GCC)).toBe('float second(float a0, float a1) {\n    return a1;\n}\n');
  });
});

// Compiled at IDO 7.1's synthetic flags (`-mips2 -O2 -32`) from
//   double dpoly(double x, double y){ return -((x * x - y) / (x + y)); }
//   double di(double a, int b){ return b ? a : -a; }
// `dpoly`'s lift recompiles to this listing; `di` is `fi`'s shape at 64 bits.
const IDO_DOUBLE = `00000000 <dpoly>:
   0:\tmul.d\t$f4,$f12,$f12
   4:\tadd.d\t$f8,$f12,$f14
   8:\tsub.d\t$f6,$f4,$f14
   c:\tdiv.d\t$f0,$f6,$f8
  10:\tjr\tra
  14:\tneg.d\t$f0,$f0

00000018 <di>:
  18:\tbeqzl\ta2,30 <di+0x18>
  1c:\tneg.d\t$f2,$f12
  20:\tmov.d\t$f2,$f12
  24:\tjr\tra
  28:\tmov.d\t$f0,$f12
  2c:\tneg.d\t$f2,$f12
  30:\tjr\tra
  34:\tmov.d\t$f0,$f2
`;

describe('MIPS o32: double-precision arithmetic through the same homes', () => {
  // `pnpm bench target synthetic:dadd:<tc>`'s own listing, on both toolchains.
  test.each([
    ['ido7.1', MIPS_IDO],
    ['gcc2.7.2kmc', MIPS_GCC],
  ])('the dadd row lifts to the program that compiled it (%s)', (_tc, target) => {
    expect(lift('dadd', objdump('dadd', '   0:\tjr\tra\n   4:\tadd.d\t$f0,$f12,$f14\n'), target)).toBe(
      'double dadd(double a0, double a1) {\n    return a0 + a1;\n}\n',
    );
  });

  test('the four ops, negation and a nested expression', () => {
    expect(lift('dpoly', IDO_DOUBLE)).toBe(
      'double dpoly(double a0, double a1) {\n    return -((a0 * a0 - a1) / (a0 + a1));\n}\n',
    );
  });

  // A DOUBLE TAKES TWO INTEGER SLOTS, so the integer after it is in `a2`, and is the SECOND
  // parameter: counted one slot per float, `a1` would be minted as a hole between them.
  test('an integer after a double is read two slots on, and is the second parameter', () => {
    expect(lift('di', IDO_DOUBLE)).toContain('double di(double a0, s32 a1)');
  });

  // A function in both precisions is typed value by value (`fpu-precision.test.ts`), and a MIPS
  // instruction converts nothing it reads: a double's register read as a single is its low word.
  test('a single op reading a double refuses', () => {
    expect(() =>
      lift('f', objdump('f', '   0:\tadd.d\t$f4,$f12,$f14\n   4:\tjr\tra\n   8:\tadd.s\t$f0,$f4,$f4\n')),
    ).toThrow(/'add\.s' at 0x8 reads a f64 as a f32, which no compiled function does/);
  });

  // `a1` is the second word of the double in `$f12`.
  test('an integer register a double shadows refuses', () => {
    const body = '   0:\tsw\ta1,0(a2)\n   4:\tjr\tra\n   8:\tadd.d\t$f0,$f12,$f12\n';
    expect(() => lift('f', objdump('f', body))).toThrow(/a1 and \$f12 both carry argument slot 1/);
  });
});

describe('the refusals the homes add', () => {
  const mips = (lines: string[]) => lines.map((l, i) => `${(i * 4).toString(16)}:\t${l}`).join('\n') + '\n';

  // RULE 1. Nothing but an argument arrives in the FPU's file.
  test('a float register read before any write that is not an argument home refuses', () => {
    expect(() => lift('f', mips(['jr\tra', 'add.s\t$f0,$f4,$f12']))).toThrow(
      /\$f4 is read before this function writes it, and no floating-point argument arrives there/,
    );
  });

  // …which covers a return path that never writes `$f0`: the float return is the function's, so the
  // path that skips the write reads `$f0` before any write.
  test('a path that returns without writing the float return refuses', () => {
    const asm = mips(['beqz\ta1,c <f+0xc>', 'nop', 'add.s\t$f0,$f12,$f12', 'jr\tra', 'nop']);
    expect(() => lift('f', asm)).toThrow(/\$f0 is read before this function writes it/);
  });

  // RULE 3. A float argument takes the integer slot it shadows, so `a0` beside `$f12` is not a
  // layout the ABI produces.
  test.each([
    ['a0 beside $f12', ['sw\ta1,0(a0)', 'jr\tra', 'add.s\t$f0,$f12,$f12'], /a0 and \$f12 both carry argument slot 0/],
    ['a1 beside $f14', ['sw\ta2,0(a1)', 'jr\tra', 'add.s\t$f0,$f14,$f12'], /a1 and \$f14 both carry argument slot 1/],
  ])('%s refuses', (_label, lines, want) => {
    expect(() => lift('f', mips(lines))).toThrow(want);
  });

  // The odd half of a pair is a double's other word; a single-precision instruction naming one is
  // not something these compilers emit, and it keeps the register-file refusal.
  test('an odd register keeps the register-file refusal', () => {
    expect(() => lift('f', mips(['jr\tra', 'add.s\t$f0,$f13,$f12']))).toThrow(
      /unmodelled floating-point instruction 'add.s'/,
    );
  });

  test('a target that declares no float homes keeps the register-file refusal', () => {
    const noHomes: TargetDescription = { ...MIPS_IDO, fpu: undefined };
    expect(() => lift('fadd', FADD, noHomes)).toThrow(/unmodelled floating-point instruction 'add.s'/);
  });
});

// Compiled with the synthetic tier's mwcc_242_81 flags (`-proc gekko -O4,p -fp hard -lang=c`) from
// the same five functions as the KMC listing above, plus
//   float mixed(int *p, float b){ *p = 1; return b + b; }
// and each lift recompiles through that compiler to its function instruction for instruction —
// except `pw`, whose integer loop spells differently, which is not a float question.
const MWCC = `00000000 <sel>:
   0:\tcmpwi   r3,0
   4:\tbnelr
   8:\tfmr     f1,f2
   c:\tblr

00000010 <pw>:
  10:\tfmr     f0,f1
  14:\tb       1c <pw+0xc>
  18:\tfmuls   f0,f0,f1
  1c:\taddic.  r3,r3,-1
  20:\tbne     18 <pw+0x8>
  24:\tfmr     f1,f0
  28:\tblr

0000002c <neg2>:
  2c:\tfsubs   f0,f1,f2
  30:\tfneg    f1,f0
  34:\tblr

00000038 <second>:
  38:\tfmr     f1,f2
  3c:\tblr

00000040 <poly>:
  40:\tfmuls   f3,f1,f1
  44:\tfadds   f0,f1,f2
  48:\tfsubs   f1,f3,f2
  4c:\tfdivs   f1,f1,f0
  50:\tblr

00000054 <mixed>:
  54:\tli      r0,1
  58:\tfadds   f1,f1,f1
  5c:\tstw     r0,0(r3)
  60:\tblr
`;

describe('PowerPC EABI: the arithmetic through f1..f8', () => {
  const ppc = (sym: string, body: string) => lift(sym, objdump(sym, body), PPC_MWCC);

  test('the fadd row lifts to the program that compiled it', () => {
    expect(ppc('fadd', '   0:\tfadds   f1,f1,f2\n   4:\tblr\n')).toBe(
      'float fadd(float a0, float a1) {\n    return a0 + a1;\n}\n',
    );
  });

  // `fmuls fD,fA,fC` names its second source third; a third float argument is f3.
  // A product that feeds a sum is NAMED on mwcc: under `-fp_contract on` the inline `a2 + a0 * a1`
  // recompiles to one `fmadds`, which rounds once, while the temp gives this pair under either
  // setting (structure/analysis.ts). Both spellings compile to this row's object at its own flags.
  test('the fma1 row: a third float argument, and a product feeding a sum', () => {
    expect(ppc('fma1', '   0:\tfmuls   f0,f1,f2\n   4:\tfadds   f1,f3,f0\n   8:\tblr\n')).toBe(
      'float fma1(float a0, float a1, float a2) {\n    float v0;\n    v0 = a0 * a1;\n    return a2 + v0;\n}\n',
    );
  });

  // …on every path it reaches, and still once when it is also returned alone. Compiled with
  // `-fp_contract on` from
  //   float c3(float a, float b, float c, int k){ float t = a*b; if (k) return t; return t + c; }
  test('a product read by a sum and returned alone is one named value', () => {
    const src = ppc(
      'c3',
      '  24:\tcmpwi   r3,0\n  28:\tfmuls   f1,f1,f2\n  2c:\tbnelr\n  30:\tfadds   f1,f1,f3\n  34:\tblr\n',
    );
    expect(src).toContain('v0 = a1 * a2;');
    expect(src).toContain('return v0 + a3;');
    expect(src).toContain('return v0;');
  });

  // …and read through a negation. Compiled with `-fp_contract on` from
  //   float n1(float a, float b, float c){ float t = a * b; float u = -t; return u + c; }
  // the inline `-(a0 * a1) + a2` recompiles to one `fnmsubs`, the temp to this listing.
  test('a product read by a sum through a negation is named too', () => {
    expect(ppc('n1', '   0:\tfmuls   f0,f1,f2\n   4:\tfneg    f0,f0\n   8:\tfadds   f1,f0,f3\n   c:\tblr\n')).toBe(
      'float n1(float a0, float a1, float a2) {\n    float v0;\n    v0 = a0 * a1;\n    return -v0 + a2;\n}\n',
    );
  });

  test('negation, a nested expression, and an unread first float argument', () => {
    expect(lift('neg2', MWCC, PPC_MWCC)).toContain('return -(a0 - a1);');
    expect(lift('poly', MWCC, PPC_MWCC)).toContain('return (v0 - a1) / (a0 + a1);');
    expect(lift('second', MWCC, PPC_MWCC)).toBe('float second(float a0, float a1) {\n    return a1;\n}\n');
  });

  // `fneg` and `fmr` are one instruction for both precisions, so a function made only of them states
  // none: its floats are `T.fUnstated`, which a declaration may bind at either width (backend/cpp.ts
  // `bindSpecParams`), and C spells them `float`.
  test('a function made only of fneg and fmr states no precision', () => {
    for (const [sym, body, src] of [
      ['dneg', '   0:\tfneg    f1,f1\n   4:\tblr\n', 'float dneg(float a0) {\n    return -a0;\n}\n'],
      ['dsnd', '   0:\tfmr     f1,f2\n   4:\tblr\n', 'float dsnd(float a0, float a1) {\n    return a1;\n}\n'],
    ]) {
      const r = decompile(sym, objdump(sym, body), PPC_MWCC);
      expect(r.source).toBe(src);
      expect([...r.sfn.params.map((p) => p.type), r.sfn.retType]).toEqual(
        Array(r.sfn.params.length + 1).fill(T.fUnstated()),
      );
    }
    expect(
      decompile('n', objdump('n', '   0:\tfneg    f1,f1\n   4:\tfadds   f1,f1,f2\n   8:\tblr\n'), PPC_MWCC).sfn.retType,
    ).toEqual(T.f32());
  });

  // f1 is both the first float argument and the float return, so the conditional return that leaves
  // it untouched returns `a`.
  test('a return path that leaves f1 alone returns the float argument that arrived there', () => {
    const src = lift('sel', MWCC, PPC_MWCC);
    expect(src).toContain('float sel(s32 a0, float a1, float a2)');
    expect(src).toContain('return a1;');
    expect(src).toContain('return a2;');
  });

  // THE 'separate' ORDER IS A SPELLING: `float mixed(int *p, float b)` and `float mixed(float b,
  // int *p)` are one object, so the integer argument is put first by choice, not by reading.
  test('integer arguments come first, then the floats', () => {
    expect(lift('mixed', MWCC, PPC_MWCC)).toContain('float mixed(s32 *a0, float a1)');
  });

  test('a float carried round a loop is declared a float', () => {
    const src = lift('pw', MWCC, PPC_MWCC);
    expect(src).toContain('float pw(s32 a0, float a1)');
    expect(src).toMatch(/float v\d;/);
  });

  // `pnpm bench target synthetic:dadd:mwcc_242_81`'s listing, and at the same flags
  //   double dchain(double a, double b, double c){ return -((a - b) * c) / a; }
  test('the double-precision ops lift at 64 bits', () => {
    expect(ppc('dadd', '   0:\tfadd    f1,f1,f2\n   4:\tblr\n')).toBe(
      'double dadd(double a0, double a1) {\n    return a0 + a1;\n}\n',
    );
    const dchain =
      '   0:\tfsub    f0,f1,f2\n   4:\tfmul    f0,f3,f0\n   8:\tfneg    f0,f0\n   c:\tfdiv    f1,f0,f1\n  10:\tblr\n';
    expect(ppc('dchain', dchain)).toBe(
      'double dchain(double a0, double a1, double a2) {\n    return -(a2 * (a0 - a1)) / a0;\n}\n',
    );
  });

  // `float fdmix(float a, double b){ return a + b; }` rounds through `frsp` (`fpu-precision.test.ts`);
  // a single op over a double operand rounds the exact result once, which no C spells.
  test('a single op over a double refuses', () => {
    expect(() => ppc('f', '   0:\tfadd    f0,f1,f2\n   4:\tfmuls   f1,f0,f1\n   8:\tblr\n')).toThrow(
      /'fmuls' at 0x4 computes in single precision on a f64, which rounds once/,
    );
  });

  // …at the float instruction, so a refusal the stream reaches first keeps its own reason: two real
  // mwcc rows that mix precisions decline on an `stfd` and a constant-pool `lis` ahead of it.
  test('a refusal ahead of the first float op in a mixed function keeps its reason', () => {
    const body = '   0:\tstfsx   f1,r3,r4\n   4:\tfadd    f0,f1,f2\n   8:\tfmuls   f1,f0,f1\n   c:\tblr\n';
    expect(() => ppc('f', body)).toThrow(/unmodelled floating-point instruction 'stfsx'/);
  });

  test('a record form sets cr1, which is not modelled, and keeps the register-file refusal', () => {
    expect(() => ppc('f', '   0:\tfadds.  f1,f1,f2\n   4:\tblr\n')).toThrow(
      /unmodelled floating-point instruction 'fadds\.'/,
    );
  });

  // Which FPRs an UNDECLARED callee reads and returns in is not known, so a float that may be its
  // argument refuses (frontend/call-plan.ts `lower`) — here `a * g2()` would otherwise read g2's
  // return in f1 as the argument `a`. A declared one lifts (`fpu-call.test.ts`).
  test('a function that computes on floats and makes an undeclared call refuses', () => {
    const body =
      '   0:\tfmr     f31,f1\n   4:\tbl      4 <f+0x4>\n\t\t\t4: R_PPC_REL24\tg2\n   8:\tfmuls   f1,f31,f1\n   c:\tblr\n';
    expect(() => ppc('f', body)).toThrow(/f1 may hold a float argument of 'g2', which nothing declares/);
  });

  test('a float register read before any write that is not an argument home refuses', () => {
    expect(() => ppc('f', '   0:\tfadds   f1,f9,f1\n   4:\tblr\n')).toThrow(
      /f9 is read before this function writes it, and no floating-point argument arrives there/,
    );
  });

  // The float return is read off the blocks the entry reaches: a write to f1 past the `blr` is on
  // no path, and deciding by it would return f1 — argument 0's home — and drop `r3`.
  test('an unreachable write to f1 does not make the function return a float', () => {
    expect(ppc('f', '   0:\taddi    r3,r3,1\n   4:\tblr\n   8:\tfmr     f1,f2\n')).toBe(
      's32 f(s32 a0) {\n    return a0 + 1;\n}\n',
    );
  });

  // …and so is the call the float-and-call refusal looks for: a `bl` past the `blr` makes none.
  test('an unreachable call does not refuse a float function', () => {
    expect(ppc('f', '   0:\tfadds   f1,f1,f2\n   4:\tblr\n   8:\tbl      0 <f>\n   c:\tblr\n')).toBe(
      'float f(float a0, float a1) {\n    return a0 + a1;\n}\n',
    );
  });
});

// ONE SLOT READING FOR BOTH FILES (frontend/fpu.ts `fpuArgSlots`). Compiled from
//   float hole4(float a, float b, int c, int d){ return d ? a : b; }
//   float hole2(float a, int b, int c){ return c ? a : -a; }
//   int gap(int a, int b, int c){ return a + c; }
// with GCC_KMC_TOOLCHAIN's flags and the synthetic tier's mwcc_242_81 flags. Each reads an argument
// register above one it never reads, and the unread slot is a parameter from the file the ABI puts
// it in: under o32 `'leading'` a slot above the highest float is an integer, under the EABI
// `'separate'` each file fills its own holes. Without the hole, every later argument binds one slot
// low and the program still compiles.
const KMC_SLOTS = `00000000 <hole4>:
   0:\tbeqz\ta3,c <hole4+0xc>
   4:\tmov.s\t$f0,$f14
   8:\tmov.s\t$f0,$f12
   c:\tjr\tra
  10:\tnop

00000014 <hole2>:
  14:\tbnez\ta2,20 <hole2+0xc>
  18:\tmov.s\t$f0,$f12
  1c:\tneg.s\t$f0,$f0
  20:\tjr\tra
  24:\tnop

0000003c <gap>:
  3c:\tjr\tra
  40:\taddu\tv0,a0,a2
`;
const MWCC_SLOTS = `00000000 <hole4>:
   0:\tcmpwi   r4,0
   4:\tbnelr
   8:\tfmr     f1,f2
   c:\tblr

00000010 <hole2>:
  10:\tcmpwi   r4,0
  14:\tbnelr
  18:\tfneg    f1,f1
  1c:\tblr

00000028 <gap>:
  28:\tadd     r3,r3,r5
  2c:\tblr
`;

describe('an unread argument keeps its slot, in the file the ABI puts it in', () => {
  test.each([
    [
      'o32: an integer hole above two floats',
      'hole4',
      KMC_SLOTS,
      MIPS_GCC,
      'float hole4(float a0, float a1, s32 a2, s32 a3)',
      'if (a3 != 0)',
    ],
    [
      'o32: an integer hole above one float',
      'hole2',
      KMC_SLOTS,
      MIPS_GCC,
      'float hole2(float a0, s32 a1, s32 a2)',
      'if (a2 == 0)',
    ],
    ['o32: an integer function', 'gap', KMC_SLOTS, MIPS_GCC, 's32 gap(s32 a0, s32 a1, s32 a2)', 'return a0 + a2;'],
    [
      'EABI: an integer hole beside two floats',
      'hole4',
      MWCC_SLOTS,
      PPC_MWCC,
      'float hole4(s32 a0, s32 a1, float a2, float a3)',
      'if (a1 == 0)',
    ],
    [
      'EABI: an integer hole beside one float',
      'hole2',
      MWCC_SLOTS,
      PPC_MWCC,
      'float hole2(s32 a0, s32 a1, float a2)',
      'return -a2;',
    ],
    ['EABI: an integer function', 'gap', MWCC_SLOTS, PPC_MWCC, 's32 gap(s32 a0, s32 a1, s32 a2)', 'return a0 + a2;'],
  ])('%s', (_label, sym, asm, target, signature, body) => {
    const src = lift(sym, asm, target);
    expect(src).toContain(signature);
    expect(src).toContain(body);
  });
});

// THE EABI ORDER BY THE OWN DECLARATION (frontend/fpu.ts `fpuArgSlots`). The two files count
// independently, so the bytes leave the interleaving open; the function's own declaration closes
// it where the registers agree with it. Compiled with mwcc_242_81 (`-O4,p -fp hardware`) from
//   float fi(float x, int n) { return n ? x : -x; }
//   float mixi(int a, float x, int b, float y) { return a > b ? x : y; }
//   float sel3(float x, float y, int n) { return n ? x : y; }
//   float fa(float x, int n) { return n ? x + x : x; }
//   int gi(float x, float y, int n) { return x > y ? n : -n; }
const MWCC_DECLARED = `00000000 <fi>:
   0:\tcmpwi   r3,0
   4:\tbnelr
   8:\tfneg    f1,f1
   c:\tblr

00000010 <mixi>:
  10:\tcmpw    r3,r4
  14:\tbgtlr
  18:\tfmr     f1,f2
  1c:\tblr

00000020 <sel3>:
  20:\tcmpwi   r3,0
  24:\tbnelr
  28:\tfmr     f1,f2
  2c:\tblr

00000030 <fa>:
  30:\tcmpwi   r3,0
  34:\tbeqlr
  38:\tfadds   f1,f1,f1
  3c:\tblr

00000040 <gi>:
  40:\tfcmpo   cr0,f1,f2
  44:\tbgtlr
  48:\tneg     r3,r3
  4c:\tblr
`;

describe("EABI: the parameters in their own declaration's order", () => {
  const ppc = (sym: string, own?: string) =>
    decompile(sym, MWCC_DECLARED, PPC_MWCC, {
      ...(own ? { ownContextProto: ownContextEntry(prototypesFromContext(own, 'c', { names: true }), sym) } : {}),
    }).source;

  // …and, the order agreeing, the declaration's names and its `int` print too (mwcc reads `int`
  // and `long` as two types, and a unit's `s32` may be either)
  test.each([
    ['a float before an int', 'fi', 'float fi(float x, int n);', 'float fi(float x, int n)'],
    [
      'interleaved',
      'mixi',
      'float mixi(int a, float x, int b, float y);',
      'float mixi(int a, float x, int b, float y)',
    ],
    [
      'a trailing float the body does not read',
      'fi',
      'float fi(float x, int n, float y);',
      'float fi(float a0, s32 a1)',
    ],
    [
      'an unread float hole before an int',
      'sel3',
      'float sel3(float x, float y, int n);',
      'float sel3(float x, float y, int n)',
    ],
  ])('%s', (_label, sym, own, signature) => {
    expect(ppc(sym, own)).toContain(signature);
  });

  // …and the declared return, under the same rule as an integer parameter (l3/names.ts
  // `declaredReturnSpelling`): `long gi(...)` is the same redeclaration as a `long` parameter
  test('an integer return as its declaration spells it', () => {
    expect(ppc('gi', 'int gi(float x, float y, int n);')).toContain('int gi(float x, float y, int n)');
    expect(ppc('gi', 'unsigned int gi(float x, float y, int n);')).toContain('s32 gi(float x, float y, int n)');
  });

  // A struct mwcc hands back in r3 (svr4: 8 bytes or less) puts no hidden pointer ahead of the
  // parameters, so the declaration still lays them out (aggregate.ts `separateFileParamsOn`), as
  // the printer pairs them (proto-context.ts `pairsByPosition`). Compiled from
  //   typedef struct { int a; } S;
  //   S hs(float x, float y, int n) { S s; s.a = x > y ? n : -n; return s; }
  test('a struct returned in a register leaves the declared order to the parameters', () => {
    const asm = `00000000 <hs>:
   0:\tfcmpo   cr0,f1,f2
   4:\tstwu    r1,-16(r1)
   8:\tble     10 <hs+0x10>
   c:\tb       14 <hs+0x14>
  10:\tneg     r3,r3
  14:\tstw     r3,8(r1)
  18:\taddi    r1,r1,16
  1c:\tblr
`;
    const own = 'typedef struct { int a; } S;\nS hs(float x, float y, int n);';
    const src = decompile('hs', asm, PPC_MWCC, {
      ownContextProto: ownContextEntry(prototypesFromContext(own, 'c', { names: true }), 'hs'),
    }).source;
    expect(src).toContain('S hs(float x, float y, int n)');
  });

  test('without a declaration the integers come first', () => {
    expect(ppc('fi')).toContain('float fi(s32 a0, float a1)');
    expect(ppc('mixi')).toContain('float mixi(s32 a0, s32 a1, float a2, float a3)');
  });

  test('a declaration the registers contradict keeps the integers first, and pairs no name', () => {
    // a second integer the body reads (r4) that the declaration has no parameter for
    expect(ppc('mixi', 'float mixi(float x, int a, float y);')).toContain(
      'float mixi(s32 a0, s32 a1, float a2, float a3)',
    );
    // a double declared where the body computes in single precision
    expect(ppc('fa', 'float fa(double x, int n);')).toContain('float fa(s32 a0, float a1)');
    // …where an instruction of no stated precision is the double's too
    expect(ppc('fi', 'double fi(double x, int n);')).toContain('double fi(double x, int n)');
  });

  // The C++ backend binds its spec by FILE, then by position within it (backend/cpp.ts
  // `bindSpecParams`), so either interleaving the lift takes binds each spec parameter to the
  // register it arrives in.
  test('a C++ spec binds each parameter to its register in either order', () => {
    const spec = {
      params: [
        { name: 'a', type: { base: 'int', ptr: 0 } },
        { name: 'x', type: { base: 'float', ptr: 0 } },
        { name: 'b', type: { base: 'int', ptr: 0 } },
        { name: 'y', type: { base: 'float', ptr: 0 } },
      ],
    };
    const sfn = (own?: string) =>
      decompile('mixi', MWCC_DECLARED, PPC_MWCC, {
        ...(own ? { ownContextProto: ownContextEntry(prototypesFromContext(own, 'c'), 'mixi') } : {}),
      }).sfn;
    const regOf = (fn: SFn) => (n: string | undefined) => fn.params.findIndex((p) => p.name === n);
    const declared = sfn('float mixi(int a, float x, int b, float y);');
    const intFirst = sfn();
    // declared order: r3, f1, r4, f2 are a0..a3; int-first: r3, r4, f1, f2
    expect(bindSpecParams(spec, declared, 'separate')!.map(regOf(declared))).toEqual([0, 1, 2, 3]);
    expect(bindSpecParams(spec, intFirst, 'separate')!.map(regOf(intFirst))).toEqual([0, 2, 1, 3]);
  });

  test('a declared parameter of another width or sign keeps the lifted type', () => {
    expect(ppc('fi', 'float fi(float x, unsigned int n);')).toContain('float fi(float x, s32 n)');
    expect(ppc('fi', 'float fi(float x, short n);')).toContain('float fi(float x, s32 n)');
    expect(ppc('fi', 'typedef long s32; float fi(float x, s32 n);')).toContain('float fi(float x, s32 n)');
    expect(ppc('fi', 'float fi(float x, const int n);')).toContain('float fi(float x, s32 n)');
  });
});

// WHICH FILE A HOLE COMES FROM DEPENDS ON WHAT IS READ, not on the slot alone (frontend/fpu.ts
// `fpuArgSlots`, rule 3). Compiled with GCC_KMC_TOOLCHAIN's flags from
//   float fb(float a, float b){ return b; }
//   int ib(int a, int b){ return b; }
// Slot 0 is `$f12` for the first and `a0` for the second. Either fixed choice mis-signs one of them,
// and `s32 ib(float a0, s32 a1)` still recompiles to `ib`'s bytes. And with the synthetic tier's
// mwcc_242_81 flags,
//   float lpf(int *p, int n, float a){ int i, v; for (i = 0; i < n; i++) { v = p[i]; if (v <= 0) break; }
//                                      return v == 0 ? a : a * a; }
// reads `r0` before writing it on the zero-trip path. A live-in no argument arrives in sorts after
// every argument: ranked first it takes `a0`, and `p` becomes `a1` — the pointer read would be `n`.
describe('a hole takes its file from the reads around it', () => {
  test.each([
    [
      'o32: slot 0 below a float read is a float',
      'fb',
      '   0:\tjr\tra\n   4:\tmov.s\t$f0,$f14\n',
      'float fb(float a0, float a1)',
    ],
    [
      'o32: slot 0 below an integer read is an integer',
      'ib',
      '   0:\tjr\tra\n   4:\tmove\tv0,a1\n',
      's32 ib(s32 a0, s32 a1)',
    ],
  ])('%s', (_label, sym, body, signature) => {
    expect(lift(sym, objdump(sym, body), MIPS_GCC)).toContain(signature);
  });

  test('EABI: a non-argument live-in sorts after the float argument', () => {
    const LPF = objdump(
      'lpf',
      '   0:\tmtctr\tr4\n   4:\tcmpwi\tr4,0\n   8:\tble\t20 <lpf+0x20>\n   c:\tlwz\tr0,0(r3)\n' +
        '  10:\tcmpwi\tr0,0\n  14:\tble\t20 <lpf+0x20>\n  18:\taddi\tr3,r3,4\n  1c:\tbdnz\tc <lpf+0xc>\n' +
        '  20:\tcmpwi\tr0,0\n  24:\tbeqlr\n  28:\tfmuls\tf1,f1,f1\n  2c:\tblr\n',
    );
    // r0 is PPC_MWCC's scratch register, an uninitialised local there; the ordering is a question
    // only for a target that claims no register partition and so leaves it a parameter.
    expect(lift('lpf', LPF, PPC_MWCC)).toContain('float lpf(s32 *a0, s32 a1, float a2) {');
    expect(
      lift('lpf', LPF, { ...PPC_MWCC, nonArgRegs: undefined, scratchRegs: undefined, hiddenInputRegs: undefined }),
    ).toContain('float lpf(s32 *a0, s32 a1, float a2, s32 a3)');
  });
});

// A FUNCTION WHOSE FIRST INSTRUCTION HEADS A LOOP takes its arguments at the preheader the frontend
// inserts ahead of it, so float arguments are completed and ordered there like any other. Compiled
// with GCC_KMC_TOOLCHAIN's flags from
//   int si(int a, int b, int c, int d){ while (d-- > 0) { } return a * b; }
//   float sf2(float a, float b, int c, int d){ while (d-- > 0) { } return a * b; }
// and with the synthetic tier's mwcc_242_81 flags from
//   float lh(float a, int n){ do a = a * a; while (--n); return a; }
describe('an entry block that heads a loop', () => {
  test.each([
    [
      'si',
      MIPS_GCC,
      '   0:\tmove\tv0,a3\n   4:\tbgtz\tv0,0 <si>\n   8:\taddiu\ta3,a3,-1\n   c:\tnop\n' +
        '  10:\tmult\ta0,a1\n  14:\tmflo\tv0\n  18:\tjr\tra\n  1c:\tnop\n',
      's32 si(s32 a0, s32 a1, s32 a2, s32 a3) {\n    do {\n    } while (a3-- > 0);\n    return a0 * a1;\n}\n',
    ],
    [
      'sf2',
      MIPS_GCC,
      '   0:\tmove\tv0,a3\n   4:\tbgtz\tv0,0 <sf2>\n   8:\taddiu\ta3,a3,-1\n   c:\tjr\tra\n  10:\tmul.s\t$f0,$f12,$f14\n',
      'float sf2(float a0, float a1, s32 a2, s32 a3) {\n    do {\n    } while (a3-- > 0);\n    return a0 * a1;\n}\n',
    ],
    [
      'lh',
      PPC_MWCC,
      '   0:\tfmuls\tf1,f1,f1\n   4:\taddic.\tr3,r3,-1\n   8:\tbne\t0 <lh>\n   c:\tblr\n',
      'float lh(s32 a0, float a1) {\n    float v0;\n    s32 v1;\n    v0 = a1;\n    v1 = a0;\n    do {\n' +
        '        v0 = v0 * v0;\n        v1 = v1 + -1;\n    } while (v1 != 0);\n    return v0;\n}\n',
    ],
  ])('%s lifts', (sym, target, body, expected) => {
    expect(lift(sym, objdump(sym, body), target)).toBe(expected);
  });
});

// THE RETURN IS READ FROM THE VALUE AT EACH `ret` (frontend/fpu.ts `readFloatHome`,
// `settleReturnHome`), never from a scan for a write to the float home. Compiled with
// GCC_KMC_TOOLCHAIN's flags from
//   int st3(float a, float b, float *p, float *q){ *p = a * b; *q = a + b; return 2; }
// it writes `$f0` and returns `v0`: a scan would read `$f0` as the result and return `a * b`,
// dropping the `2`. The `swc1` is decoded (frontend/mips.ts `emitFpMemory`), and the rule below is
// what it lands on.
describe('the float return is read at each return', () => {
  const ST3 = objdump(
    'st3',
    '   0:\tmul.s\t$f0,$f12,$f14\n   4:\tadd.s\t$f12,$f12,$f14\n   8:\tli\tv0,2\n' +
      '   c:\tswc1\t$f0,0(a2)\n  10:\tjr\tra\n  14:\tswc1\t$f12,0(a3)\n',
  );
  const undecided = returnHomeRule(undefined);
  /** st3's body as the frontend leaves it for `settleReturnHome`: the `ret` reads `v0`'s `2`, then
   *  the float home `$f0` last. With `store`, the product reaches memory; without it, only the return. */
  const st3Ir = (stored: boolean) =>
    parse(
      'fn st3 {\n^bb0(%0: f32, %1: f32, %2: unk32, %3: unk32):\n  %4: f32 = fmul %0, %1\n' +
        (stored ? '  store %2, %4 {off=0, width=4}\n' : '') +
        '  %5: s32 = const {value=2}\n  ret %5, %4\n}\n',
    );
  const settle = (fn: ReturnType<typeof parse>) => {
    const ret = fn.blocks[0].ops[fn.blocks[0].ops.length - 1];
    const product = fn.blocks[0].ops[0].results[0];
    const homes = [{ every: true, defs: [product], wrote: true }];
    const reading = readFloatHome(undecided, homes, fn.blocks);
    if (!reading.carries) {
      ret.operands.pop();
    }
    settleReturnHome('st3', fn, undecided, [{ op: ret }], homes, reading, MIPS_GCC.fpu!, 'v0');
    return ret.operands;
  };

  test('no own declaration leaves the home undecided, whatever the body writes', () => {
    expect(undecided).toEqual({ home: 'undecided', declared: false });
  });

  test('a float stored to memory is no result: st3 returns the int 2', () => {
    const fn = st3Ir(true);
    expect(floatLeavesFile(fn.blocks)).toBe(true);
    const ops = settle(fn);
    expect(ops).toHaveLength(1);
    expect(ops[0].type.kind).toBe('int');
  });

  test('a float that reaches only the return is the result', () => {
    const fn = st3Ir(false);
    expect(floatLeavesFile(fn.blocks)).toBe(false);
    const ops = settle(fn);
    expect(ops).toHaveLength(1);
    expect(ops[0].type.kind).toBe('float');
  });

  test('and with the float store decoded, st3 lifts returning the int 2', () => {
    expect(lift('st3', ST3, MIPS_GCC)).toBe(
      's32 st3(float a0, float a1, float *a2, float *a3) {\n    *a2 = a0 * a1;\n    *a3 = a0 + a1;\n    return 2;\n}\n',
    );
  });
});

// THE ONE FLOAT LOAD AND STORE every FPU frontend builds (frontend/fpu.ts `fpMemoryOp`): the op
// rule 4 of the verifier admits, and the refusals where the float is not the function's.
describe('a float load or store, built once for every FPU frontend', () => {
  const base = mkValue(T.unk());
  const fnOf = (ops: Op[], params: Value[]): Fn => ({
    name: 'f',
    blocks: [{ params, ops }],
    writeOrder: undefined,
    slotHomes: undefined,
    paramEvidence: undefined,
    localObjects: undefined,
    asmLayout: undefined,
  });

  test('a load is typed the float of its width, and verifies', () => {
    const ld = fpMemoryOp('f', T.f32(), { kind: 'load', mnemonic: 'lwc1', bytes: 4, base, off: 8 });
    expect(ld.opcode).toBe('load');
    expect(ld.results[0].type).toEqual(T.f32());
    expect(ld.attrs).toMatchObject({ off: 8, width: 4 });
    expect(() => verify(fnOf([ld, mkOp('ret', { operands: ld.results })], [base]))).not.toThrow();
    const ldd = fpMemoryOp('f', T.f64(), { kind: 'load', mnemonic: 'lfd', bytes: 8, base, off: 0 });
    expect(ldd.results[0].type).toEqual(T.f64());
  });

  test('a store of a float verifies', () => {
    const x = mkValue(T.f32());
    const st = fpMemoryOp('f', T.f32(), { kind: 'store', mnemonic: 'stfs', bytes: 4, base, off: 0, value: x });
    expect(st.operands).toEqual([base, x]);
    expect(() => verify(fnOf([st, mkOp('ret')], [base, x]))).not.toThrow();
  });

  test("an access of the other precision refuses: a double's word half is no float", () => {
    expect(() => fpMemoryOp('f', T.f64(), { kind: 'load', mnemonic: 'lwc1', bytes: 4, base, off: 0 })).toThrow(
      /'lwc1' moves a 4-byte float in a function that computes in f64/,
    );
    expect(() =>
      fpMemoryOp('f', T.f32(), { kind: 'store', mnemonic: 'sdc1', bytes: 8, base, off: 0, value: mkValue(T.f64()) }),
    ).toThrow(/'sdc1' moves a 8-byte float in a function that computes in f32/);
  });

  // A function `fpPrecision` left of no stated precision has not counted its loads and stores: the
  // helper's contract is that the decode lane does, so an access never meets an `f?`.
  test('a function of no stated precision refuses: the access must be counted in its precision', () => {
    expect(() => fpMemoryOp('f', T.fUnstated(), { kind: 'load', mnemonic: 'lfs', bytes: 4, base, off: 0 })).toThrow(
      /'lfs' moves a 4-byte float in a function that computes in f\?/,
    );
  });

  test('a store of an integer word an FPU register holds refuses (the carrier decode)', () => {
    expect(() =>
      fpMemoryOp('f', T.f32(), {
        kind: 'store',
        mnemonic: 'swc1',
        bytes: 4,
        base,
        off: 0,
        value: mkValue(T.unk()),
      }),
    ).toThrow(
      /'swc1' stores an FPU register that holds unk32, not a f32 — the word's bits as a float are not modelled/,
    );
  });
});

// THE st3 CLASS, WITH A STORE LANDING FIRST. A test-only decode of a MIPS leaf — the arithmetic,
// `li`, and `swc1`/`lwc1` through `fpMemoryOp` — handed to the return rule and the raise exactly as
// the frontend hands a lifted function on: the `ret` reads `v0`, the float home `$f0` is appended
// where `readFloatHome` says (`carryFloatHome`), and `settleReturnHome` decides. A scan for a write
// to `$f0` would make st3 `float st3(...){ ...; return a0 * a1; }`, dropping the 2.
describe('the st3 class, with the float store decoded', () => {
  const testDecode = (sym: string, lines: string[], home = '$f0') => {
    const regs = new Map<string, Value>();
    const params: Value[] = [];
    const paramReg = new Map<Value, string>();
    const read = (r: string) => {
      let v = regs.get(r);
      if (v === undefined) {
        v = mkValue(r.startsWith('$f') ? T.f32() : T.unk());
        params.push(v);
        paramReg.set(v, r);
        regs.set(r, v);
      }
      return v;
    };
    const ops: Op[] = [];
    const ARITH: Record<string, 'fmul' | 'fadd'> = { 'mul.s': 'fmul', 'add.s': 'fadd' };
    for (const line of lines) {
      const [mn, rest = ''] = line.split('\t');
      const o = rest.split(',');
      const mem = /^(-?\d+)\((\w+)\)$/.exec(o[1] ?? '');
      if (ARITH[mn]) {
        const r = mkValue(T.f32());
        ops.push(mkOp(ARITH[mn], { operands: [read(o[1]), read(o[2])], results: [r] }));
        regs.set(o[0], r);
      } else if (mn === 'li') {
        const r = mkValue(T.unk());
        ops.push(mkOp('const', { results: [r], attrs: { value: Number(o[1]) } }));
        regs.set(o[0], r);
      } else if ((mn === 'swc1' || mn === 'lwc1') && mem) {
        const access = { mnemonic: mn, bytes: 4 as const, base: read(mem[2]), off: Number(mem[1]) };
        const op = fpMemoryOp(
          sym,
          T.f32(),
          mn === 'swc1' ? { ...access, kind: 'store', value: read(o[0]) } : { ...access, kind: 'load' },
        );
        ops.push(op);
        if (mn === 'lwc1') {
          regs.set(o[0], op.results[0]);
        }
      } else {
        expect(mn).toBe('jr'); // the delay slot is listed after it, and decoded in order
      }
    }
    const ret = mkOp('ret', { operands: regs.has('v0') ? [regs.get('v0')!] : [] });
    ops.push(ret);
    const fn: Fn = {
      name: sym,
      blocks: [{ params, ops }],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    };
    // One block: the home's one reaching definition is its last write, or the caller's register.
    const reaching = () => regs.get(home) ?? read(home);
    const homes = [
      floatHomeAt(
        {
          paramReg,
          everyReachingDef: (_r, _bi, keep) => keep(reaching()),
          hasReachingDef: (_r, _bi, test) => test?.(reaching()) ?? true,
        },
        home,
        0,
      ),
    ];
    const rule = returnHomeRule(undefined);
    const reading = readFloatHome(rule, homes, fn.blocks);
    carryFloatHome(reading, [{ op: ret, bi: 0 }], reaching);
    settleReturnHome(sym, fn, rule, [{ op: ret }], homes, reading, MIPS_GCC.fpu!, 'v0');
    verify(fn);
    return { fn, ret };
  };
  // GCC_KMC_TOOLCHAIN's listing of st3 (above), in execution order.
  const ST3 = [
    'mul.s\t$f0,$f12,$f14',
    'add.s\t$f12,$f12,$f14',
    'li\tv0,2',
    'swc1\t$f0,0(a2)',
    'jr\tra',
    'swc1\t$f12,0(a3)',
  ];

  test('st3 returns the int 2, not the product it stored', () => {
    const { fn, ret } = testDecode('st3', ST3);
    const two = fn.blocks[0].ops.find((o) => o.opcode === 'const');
    expect(two?.attrs.value).toBe(2);
    expect(ret.operands).toEqual(two?.results);
  });

  // …and recovery types each base the float it stores (raise/recover.ts `floatPointees`), never the
  // `s32 *` a word access's width alone gives, which would print `*a2 = a0 * a1` as a conversion.
  test("and recovery types each float store's base a float pointer", () => {
    const { fn } = testDecode('st3', ST3);
    raiseRecovered(fn, MIPS_GCC);
    const stores = fn.blocks.flatMap((b) => b.ops).filter((o) => o.opcode === 'store');
    expect(stores).toHaveLength(2);
    for (const st of stores) {
      expect(st.operands[0].type).toEqual(T.ptr(T.f32()));
    }
  });

  // A BASE THAT MOVES AN INTEGER TOO has no one pointee: it is two members, and struct recovery
  // (raise/structs.ts) types the float one that float, so `p->field_0` stores it with no conversion.
  // `*(s32 *)p` would convert the float, and `*(float *)p` the int.
  test('a base that also moves an integer is a struct whose float member is that float', () => {
    const fn = parse(
      'fn f {\n^bb0(%0: unk32, %1: f32):\n' +
        '  store %0, %1 {off=0, width=4}\n  %2: unk32 = load %0 {off=4, width=4, signed=true}\n  ret %2\n}\n',
    );
    raiseRecovered(fn, MIPS_GCC);
    const base = fn.blocks[0].ops.find((o) => o.opcode === 'store')!.operands[0].type;
    expect(base.kind === 'ptr' && base.to.kind === 'struct' ? base.to.fields.map((f) => f.type) : base).toEqual([
      T.f32(),
      T.s(32),
    ]);
  });

  // …and so is a base that moves both precisions: no one float is its pointee, and each member is its own.
  test('a base that moves a single and a double is a struct of the two', () => {
    const fn = parse(
      'fn f {\n^bb0(%0: unk32, %1: f32, %2: f64):\n' +
        '  store %0, %1 {off=0, width=4}\n  store %0, %2 {off=8, width=8}\n  ret\n}\n',
    );
    raiseRecovered(fn, MIPS_GCC);
    const base = fn.blocks[0].ops.find((o) => o.opcode === 'store')!.operands[0].type;
    expect(base.kind === 'ptr' && base.to.kind === 'struct' ? base.to.fields.map((f) => f.type) : base).toEqual([
      T.f32(),
      T.f64(),
    ]);
  });

  // ONE CELL moved as a float and as an integer is two views of it, which recovery declares only by
  // width: the float access declines rather than read the integer view.
  test('a cell moved both as a float and as an integer declines', () => {
    const fn = parse(
      'fn f {\n^bb0(%0: unk32, %1: f32):\n' +
        '  store %0, %1 {off=0, width=4}\n  %2: unk32 = load %0 {off=0, width=4, signed=true}\n  ret %2\n}\n',
    );
    expect(() => raiseRecovered(fn, MIPS_GCC)).toThrow(/a 'store' moves a f32 through a .* that holds none at 0/);
  });

  // A FLOAT ONLY A LOAD WROTE IS NO DEAD WORK. `int vr9(volatile float *p){ *p; return 3; }` is, on
  // GCC 2.7.2 and KMC, `lwc1 $f0,0(a0); jr ra; li v0,3`: the discarded volatile read lands in the
  // float home, and the compiler keeps it though nothing reads it. A load counts as a float crossing
  // the file (`floatLeavesFile`), so the two homes are weighed: the 3 was computed only to be
  // returned, and a load never is. Read as dead-work-free, it would return the load and drop the 3.
  test('a discarded volatile float read into the float home is no float return: vr9 returns the 3', () => {
    const { fn, ret } = testDecode('vr9', ['lwc1\t$f0,0(a0)', 'jr\tra', 'li\tv0,3']);
    const three = fn.blocks[0].ops.find((o) => o.opcode === 'const');
    expect(three?.attrs.value).toBe(3);
    expect(ret.operands).toEqual(three?.results);
  });

  // …and with nothing in `v0`, `float ldr(float *p){ return *p; }` and `void vr(volatile float *p){
  // *p; }` are the same `lwc1 $f0,0(a0); jr ra` on GCC 2.7.2 and KMC: neither home proves itself, and
  // without a declaration of its own the lift refuses rather than pick one.
  test('a loaded float alone in the home, with no integer result, refuses: a void volatile read is the same bytes', () => {
    expect(() => testDecode('ldr', ['jr\tra', 'lwc1\t$f0,0(a0)'])).toThrow(
      /no float op's result \(a load, a call\), and then whether it returns \$f0, v0 or nothing is not decided by the bytes/,
    );
  });

  // THE CALLER'S FLOAT IS NO WRITE. Where the float home is also an argument register (PowerPC's
  // `f1`; `$f12` stands in for it here), `int k(float a){ return 3; }` leaves the caller's `a` in it,
  // which `floatHomeAt` does not count as written: the function returns the 3, not `a`.
  test("the caller's float still in an argument-register home is not read as the return", () => {
    const { fn, ret } = testDecode('k', ['jr\tra', 'li\tv0,3'], '$f12');
    const three = fn.blocks[0].ops.find((o) => o.opcode === 'const');
    expect(ret.operands).toEqual(three?.results);
  });

  // A float load through an address a pointer compare types an integer: `while (p < end) s += *p++;`
  // seeds `p` u32 by its `icmp_ult`, and the C backend would print the access from its width alone,
  // `*(s32 *)p`, an integer read converted to a float. Rule 4 refuses it once recovery has run.
  test('a float load through an address a compare types an integer declines at verify', () => {
    const fn = parse(
      'fn f {\n^bb0(%0: unk32, %1: unk32, %2: f32):\n' +
        '  %3: f32 = load %0 {off=0, width=4, signed=true}\n  %4: unk32 = icmp_ult %0, %1\n' +
        '  %5: f32 = fadd %3, %2\n  ret %5\n}\n',
    );
    expect(() => verify(fn)).not.toThrow();
    expect(() => raiseRecovered(fn, MIPS_GCC)).toThrow(/a 'load' moves a f32 through a u32 that holds none at 0/);
  });

  // `float ld(float b, float *p){ return *p + b; }`: the loaded float is computed on and returned.
  test('a loaded float computed on is the float return, read through a float pointer', () => {
    const { fn, ret } = testDecode('ld', ['lwc1\t$f4,0(a1)', 'jr\tra', 'add.s\t$f0,$f4,$f12']);
    expect(ret.operands).toHaveLength(1);
    expect(ret.operands[0].type).toEqual(T.f32());
    raiseRecovered(fn, MIPS_GCC);
    const load = fn.blocks.flatMap((b) => b.ops).find((o) => o.opcode === 'load');
    expect(load?.operands[0].type).toEqual(T.ptr(T.f32()));
  });

  // A FLOAT RETURNED THROUGH THE FRAME DECLINES: a reload in the float home is no value computed
  // only to be returned (the store's part is pinned by the forwarded test below). IDO 7.1 at
  // -O1 compiles `float cx2(float a, float b){ float c = a * b; return c; }` to `mul.s $f4,$f12,$f14;
  // addiu sp,sp,-8; swc1 $f4,4(sp); lwc1 $f0,4(sp); jr ra; addiu sp,sp,8` (the `sp` adjusts are left
  // out here). `$f0` holds a load, which is no dead work the compiler deletes, and `v0` nothing.
  const CX2_O1 = ['mul.s\t$f4,$f12,$f14', 'swc1\t$f4,4(sp)', 'lwc1\t$f0,4(sp)', 'jr\tra'];
  test('a float local reloaded from the frame into the float home declines: cx2 at IDO -O1', () => {
    expect(() => testDecode('cx2', CX2_O1)).toThrow(/neither holds a value computed only to be returned/);
  });

  // …and forwarding the reload to the stored value does not lift it: the store op reads the product
  // as the return does, so the product is no value computed only to be returned either.
  test('forwarding the reload alone still declines cx2: the frame store reads the product too', () => {
    const forwarded = ['mul.s\t$f0,$f12,$f14', 'swc1\t$f0,4(sp)', 'jr\tra'];
    expect(() => testDecode('cx2', forwarded)).toThrow(/neither holds a value computed only to be returned/);
  });
});

// A FLOAT A CALL RETURNED IS NO DEAD WORK EITHER. Only the ops `floatLeavesFile` lists as deletable
// work prove a float in the home is the result; any other writer weighs the two homes.
// `int c(void){ g(); return 3; }` with `float g(void)` leaves g's result in the float home, and a
// call made for its effect stays.
test('a float a call returned is no float return: c returns the 3', () => {
  const call = mkOp('call', { results: [mkValue(T.f32())], attrs: { callee: 'g' } });
  const three = mkOp('const', { results: [mkValue(T.s())], attrs: { value: 3 } });
  const ret = mkOp('ret', { operands: [three.results[0]] });
  const fn: Fn = {
    name: 'c',
    blocks: [{ params: [], ops: [call, three, ret] }],
    writeOrder: undefined,
    slotHomes: undefined,
    paramEvidence: undefined,
    localObjects: undefined,
    asmLayout: undefined,
  };
  const homes = [{ every: true, defs: [call.results[0]], wrote: true }];
  const rule = returnHomeRule(undefined);
  const reading = readFloatHome(rule, homes, fn.blocks);
  expect(reading.leaves).toBe(true);
  carryFloatHome(reading, [{ op: ret, bi: 0 }], () => call.results[0]);
  settleReturnHome('c', fn, rule, [{ op: ret }], homes, reading, MIPS_GCC.fpu!, 'v0');
  expect(ret.operands).toEqual(three.results);
});

// AN INTEGER-HOME REFUSAL WAITS UNTIL A RETURN READS THE INTEGER HOME. Where the float home alone is
// the result (frontend/fpu.ts `floatHomeAlone`), `v0` and `v1` are scratch at every return, and a
// refusal about what they hold there is about nothing the function returns.
describe('a refusal of what the integer home holds is not asked where the float home alone returns', () => {
  // GCC 2.7.2's `float swt(float a, float b, int k){ switch (k) { case 0: return a+b; case 1: return
  // a-b; case 2: return a*b; case 3: return a/b; case 4: return b-a; } return a; }`: every case
  // returns with the table's target still in `v0` (jump-table.ts `refuseStaleIdiomReads`).
  const SWT = objdump(
    'swt',
    [
      '   0:\tsltiu\tv0,a2,5',
      '   4:\tbeqz\tv0,48 <swt+0x48>',
      '   8:\tmov.s\t$f0,$f12',
      '   c:\tsll\tv0,a2,0x2',
      '  10:\tlui\tat,0x0',
      '  14:\taddu\tat,at,v0',
      '  18:\tlw\tv0,0(at)',
      '  1c:\tjr\tv0',
      '  20:\tnop',
      '  24:\tj\t48 <swt+0x48>',
      '  28:\tadd.s\t$f0,$f0,$f14',
      '  2c:\tj\t48 <swt+0x48>',
      '  30:\tsub.s\t$f0,$f0,$f14',
      '  34:\tj\t48 <swt+0x48>',
      '  38:\tmul.s\t$f0,$f0,$f14',
      '  3c:\tj\t48 <swt+0x48>',
      '  40:\tdiv.s\t$f0,$f0,$f14',
      '  44:\tsub.s\t$f0,$f14,$f0',
      '  48:\tjr\tra',
      '  4c:\tnop',
      '',
    ].join('\n'),
  );
  const SWT_DATA = [
    'SYMBOL TABLE:',
    '00000000 l    d  .text\t00000000 .text',
    '00000000 l    d  .rodata\t00000000 .rodata',
    '00000000 g     F .text\t00000050 swt',
    '',
    'RELOCATION RECORDS FOR [.text]:',
    'OFFSET   TYPE              VALUE',
    '00000010 R_MIPS_HI16       .rodata',
    '00000018 R_MIPS_LO16       .rodata',
    '',
    'RELOCATION RECORDS FOR [.rodata]:',
    'OFFSET   TYPE              VALUE',
    ...[0, 4, 8, 0xc, 0x10].map((o) => `${o.toString(16).padStart(8, '0')} R_MIPS_32         .text`),
    '',
    'Contents of section .rodata:',
    ' 0000 00000024 0000002c 00000034 0000003c  ...$...,...4...<',
    ' 0010 00000044 00000000                    ...D....        ',
    '',
  ].join('\n');

  test("a jump table's target left in v0 at each case's float return: swt lifts", () => {
    const asmData = parseAsmData(SWT_DATA, SWT_DATA, SWT_DATA, true);
    const out = decompile('swt', SWT, MIPS_GCC, { asmData }).source;
    expect(out).toMatch(/^float swt\(float a0, float a1, s32 a2\)/m);
    expect(out).toContain('switch (a2)');
    expect(out).toContain('return a0;');
  });

  // IDO 7.1's `float lpv(float a, int n, int *p){ int s = 0; while (n--) s += *p++; p[0] = s;
  // return a * a; }` leaves a dead copy of the count in `v1` (mips.ts's 64-bit pair refusal).
  const LPV = objdump(
    'lpv',
    [
      '   0:\tmove\tv1,a1',
      '   4:\tmove\tv0,zero',
      '   8:\tbeqz\ta1,28 <lpv+0x28>',
      '   c:\taddiu\ta1,a1,-1',
      '  10:\tlw\tt6,0(a2)',
      '  14:\tmove\tv1,a1',
      '  18:\taddiu\ta2,a2,4',
      '  1c:\taddu\tv0,v0,t6',
      '  20:\tbnez\ta1,10 <lpv+0x10>',
      '  24:\taddiu\ta1,a1,-1',
      '  28:\tsw\tv0,0(a2)',
      '  2c:\tjr\tra',
      '  30:\tmul.s\t$f0,$f12,$f12',
      '',
    ].join('\n'),
  );
  test('a word written to v1 at a float return: lpv lifts, and returns the product', () => {
    const out = lift('lpv', LPV);
    expect(out).toMatch(/^float lpv\(float a0, s32 a1, s32 \*a2\)/m);
    expect(out).toContain('return a0 * a0;');
  });

  // …and the same `v1` at a return that reads `v0` still refuses: `long long` returns there.
  test('the same v1 where the return reads v0 still refuses as a 64-bit pair', () => {
    const word = LPV.replace('mul.s\t$f0,$f12,$f12', 'nop');
    expect(() => lift('lpv', word)).toThrow(/may hand back the halves of a 64-bit pair in v0:v1/);
  });
});

// A CONVERSION BETWEEN THE PRECISIONS KEEPS A FLOAT IN THE FILE. Its operand and its result are
// both FPU registers, so reading a float there is no leaving, as `fneg` is none: a resize on its own
// does not push a function into weighing the two homes.
test('a conversion between the precisions is no float leaving the file', () => {
  const ext = parse('fn x {\n^bb0(%0: f32):\n  %1: f64 = fpext %0\n  ret %1\n}\n');
  const trunc = parse('fn x {\n^bb0(%0: f64):\n  %1: f32 = fptrunc %0\n  ret %1\n}\n');
  const neg = parse('fn x {\n^bb0(%0: f32):\n  %1: f32 = fneg %0\n  ret %1\n}\n');
  expect(floatLeavesFile(ext.blocks)).toBe(false);
  expect(floatLeavesFile(trunc.blocks)).toBe(false);
  expect(floatLeavesFile(neg.blocks)).toBe(false);
  // a conversion into the integer file still leaves
  const toInt = parse('fn x {\n^bb0(%0: f32):\n  %1: s32 = fptosi %0\n  ret %1\n}\n');
  expect(floatLeavesFile(toInt.blocks)).toBe(true);
});

// A FLOAT STORED TO THE FRAME LEAVES THE FILE TOO. IDO 7.1 stores floats the source never reads:
// `int dm(float a, float b){ float c = a * b; return 2; }` is `swc1 $f12,0(sp); swc1 $f14,4(sp);
// jr ra; li v0,2` at -O2, and `mul.s $f4,$f12,$f14; ...; li v0,2; swc1 $f4,4(sp)` at -O1. The
// frame store is built by `fpMemoryOp` as a `store` op through the stack pointer, not folded into a
// slot's SSA, so `floatLeavesFile` sees it and the two homes are weighed: dm returns the 2.
test('a float stored to the frame is a store floatLeavesFile sees: dm returns the 2', () => {
  const a = mkValue(T.f32());
  const b = mkValue(T.f32());
  const sp = mkValue(T.unk(32));
  const mul = mkOp('fmul', { operands: [a, b], results: [mkValue(T.f32())] });
  const st = fpMemoryOp('dm', T.f32(), {
    kind: 'store',
    mnemonic: 'swc1',
    bytes: 4,
    base: sp,
    off: 4,
    value: mul.results[0],
  });
  const two = mkOp('const', { results: [mkValue(T.s())], attrs: { value: 2 } });
  const ret = mkOp('ret', { operands: [two.results[0]] });
  const fn: Fn = {
    name: 'dm',
    blocks: [{ params: [a, b, sp], ops: [mul, st, two, ret] }],
    writeOrder: undefined,
    slotHomes: undefined,
    paramEvidence: undefined,
    localObjects: undefined,
    asmLayout: undefined,
  };
  expect(floatLeavesFile(fn.blocks)).toBe(true);
  // even where the product sat in the float home at the return, it is no proof of a float result
  const homes = [{ every: true, defs: [mul.results[0]], wrote: true }];
  const rule = returnHomeRule(undefined);
  const reading = readFloatHome(rule, homes, fn.blocks);
  carryFloatHome(reading, [{ op: ret, bi: 0 }], () => mul.results[0]);
  settleReturnHome('dm', fn, rule, [{ op: ret }], homes, reading, MIPS_IDO.fpu!, 'v0');
  expect(ret.operands).toEqual(two.results);
});

// A SINGLE LITERAL BUILT IN THE INTEGER FILE (frontend/fpu.ts `singleLiteral`): a constant word moved
// into an FPU register of a single-precision function is the literal its bits spell. Compiled from
//   float add1(float a){ return a + 1.0f; }
//   float mulk(float a){ return a * 0.1f; }
//   float zsel(float a, int c){ return c ? a : 0.0f; }
// at IDO 7.1 `-mips2 -O2 -32 -non_shared -G 0`, KMC `-O2 -mips3 -mabi=32 -mgp32 -mfp32 -G 0` and
// gcc 2.7.2 `-O1 -mips3 -mgp32 -mfp32 -G0`, `objdump -d --no-show-raw-insn`. IDO puts 0.1f in
// `.rodata` (`lwc1`), which is not this shape; KMC and gcc 2.7.2 build it with `lui` + `ori`.
describe('MIPS: a constant word moved into a single-precision function is the literal it spells', () => {
  const IDO_LIT =
    '00000000 <add1>:\n   0:\tlui\tat,0x3f80\n   4:\tmtc1\tat,$f4\n   8:\tjr\tra\n   c:\tadd.s\t$f0,$f12,$f4\n\n' +
    '00000020 <zsel>:\n  20:\tbeqzl\ta1,38 <zsel+0x18>\n  24:\tmtc1\tzero,$f2\n  28:\tmov.s\t$f2,$f12\n' +
    '  2c:\tjr\tra\n  30:\tmov.s\t$f0,$f12\n  34:\tmtc1\tzero,$f2\n  38:\tnop\n  3c:\tjr\tra\n  40:\tmov.s\t$f0,$f2\n';
  const KMC_LIT =
    '00000000 <add1>:\n   0:\tlui\tat,0x3f80\n   4:\tmtc1\tat,$f0\n   8:\tnop\n   c:\tjr\tra\n  10:\tadd.s\t$f0,$f12,$f0\n  14:\tnop\n\n' +
    '00000018 <mulk>:\n  18:\tlui\tat,0x3dcc\n  1c:\tori\tat,at,0xcccd\n  20:\tmtc1\tat,$f0\n  24:\tnop\n' +
    '  28:\tjr\tra\n  2c:\tmul.s\t$f0,$f12,$f0\n\n' +
    '00000030 <zsel>:\n  30:\tmtc1\tzero,$f0\n  34:\tnop\n  38:\tbnezl\ta1,40 <zsel+0x10>\n  3c:\tmov.s\t$f0,$f12\n' +
    '  40:\tjr\tra\n  44:\tnop\n';
  const f = Math.fround;
  const REFERENCE: Record<string, (a: number, c: number) => number> = {
    add1: (a) => f(a + 1),
    mulk: (a) => f(a * f(0.1)),
    zsel: (a, c) => (c !== 0 ? a : 0),
  };

  test.each([
    ['IDO', IDO_LIT, 'add1', MIPS_IDO, 'return a0 + 1.0f;'],
    ['IDO', IDO_LIT, 'zsel', MIPS_IDO, 'return 0.0f;'],
    ['KMC', KMC_LIT, 'add1', MIPS_GCC, 'return a0 + 1.0f;'],
    ['KMC', KMC_LIT, 'mulk', MIPS_GCC, 'return a0 * 0.1f;'],
    ['KMC', KMC_LIT, 'zsel', MIPS_GCC, 'a0 = 0.0f;'],
  ] as const)('%s %s', (_tc, listing, sym, target, spelled) => {
    const { source, sfn } = decompile(sym, listing, target);
    expect(source).toContain(spelled);
    expect(source).toMatch(new RegExp(`^float ${sym}\\(float a0`));
    // RUN against the source, NaN, the infinities and the two zeros included: a literal of the
    // wrong bits, or a word read as a float, answers differently here
    const POOL = [0, -0, 1, -1, 0.1, -2.75, 3e38, -3e38, 1e-45, 16777217, Infinity, -Infinity, NaN];
    for (const a of POOL.map(f)) {
      for (const c of [0, 1, -7]) {
        const want = REFERENCE[sym](a, c);
        const got = run(sfn, sym === 'zsel' ? [a, c] : [a]);
        expect(Object.is(want, got) || (Number.isNaN(want) && Number.isNaN(got)), `${sym}(${a}, ${c})`).toBe(true);
      }
    }
  });

  test('a word read of the register finds the word, not the literal', () => {
    // handwritten: the constant moved in, then converted AS AN INTEGER by `cvt.s.w`
    const cvt = objdump(
      'cw',
      '   0:\tlui\tat,0x40a0\n   4:\tmtc1\tat,$f4\n   8:\tnop\n   c:\tcvt.s.w\t$f6,$f4\n  10:\tjr\tra\n  14:\tadd.s\t$f0,$f12,$f6\n',
    );
    expect(lift('cw', cvt)).toContain('(float)1084227584');
  });

  test.each([
    // a NaN has no C literal: the word stays a word, and the float read refuses it
    ['a NaN', '   0:\tlui\tat,0x7fc0\n   4:\tmtc1\tat,$f4\n   8:\tjr\tra\n   c:\tadd.s\t$f0,$f12,$f4\n', MIPS_IDO],
    [
      'an infinity',
      '   0:\tlui\tat,0x7f80\n   4:\tmtc1\tat,$f4\n   8:\tjr\tra\n   c:\tadd.s\t$f0,$f12,$f4\n',
      MIPS_IDO,
    ],
    // a word computed at run time is no literal: the carrier decode (docs/floating-point.md §3)
    ['a word from an argument', '   0:\tmtc1\ta1,$f4\n   4:\tjr\tra\n   8:\tadd.s\t$f0,$f12,$f4\n', MIPS_IDO],
    // in a double function the word is half of a double
    ['a double function', '   0:\tmtc1\tzero,$f4\n   4:\tjr\tra\n   8:\tadd.d\t$f0,$f12,$f4\n', MIPS_IDO],
    // a target that has not measured the spelling's round-trip
    [
      'an unmeasured target',
      '   0:\tlui\tat,0x3f80\n   4:\tmtc1\tat,$f4\n   8:\tjr\tra\n   c:\tadd.s\t$f0,$f12,$f4\n',
      { ...MIPS_IDO, compilerBehaviors: { ...MIPS_IDO.compilerBehaviors, roundTripsFloatLiterals: undefined } },
    ],
  ] as const)('%s stays a word, which a float read refuses', (_what, body, target) => {
    expect(() => lift('w', objdump('w', body), target)).toThrow(/reads \$f4 as a float, and it holds an integer word/);
  });

  // A FUNCTION WHOSE ONLY FPU INSTRUCTIONS MOVE WORDS states no precision by them, and is single
  // where it moves one in (frontend/mips.ts `movedInPrecision`). Compiled from
  //   float s11(int x){ if (x > 10) return 1.0f; if (x < -10) return -1.0f; return 0.0f; }
  //   double d0(void){ return 0.0; }
  // at the flags above.
  const IDO_S11 = objdump(
    's11',
    '   0:\tslti\tat,a0,11\n   4:\tbnez\tat,18 <s11+0x18>\n   8:\tlui\tat,0x3f80\n   c:\tmtc1\tat,$f0\n' +
      '  10:\tjr\tra\n  14:\tnop\n  18:\tslti\tat,a0,-10\n  1c:\tbeqz\tat,30 <s11+0x30>\n  20:\tlui\tat,0xbf80\n' +
      '  24:\tmtc1\tat,$f0\n  28:\tjr\tra\n  2c:\tnop\n  30:\tmtc1\tzero,$f0\n  34:\tnop\n  38:\tjr\tra\n  3c:\tnop\n',
  );
  const KMC_S11 = objdump(
    's11',
    '   0:\tslti\tv0,a0,11\n   4:\tbnez\tv0,1c <s11+0x1c>\n   8:\tslti\tv0,a0,-10\n   c:\tlui\tat,0x3f80\n' +
      '  10:\tmtc1\tat,$f0\n  14:\tj\t30 <s11+0x30>\n  18:\tnop\n  1c:\tlui\tat,0xbf80\n  20:\tmtc1\tat,$f0\n' +
      '  24:\tbnez\tv0,30 <s11+0x30>\n  28:\tnop\n  2c:\tmtc1\tzero,$f0\n  30:\tjr\tra\n  34:\tnop\n',
  );
  test.each([
    ['IDO', IDO_S11, MIPS_IDO],
    ['KMC', KMC_S11, MIPS_GCC],
  ] as const)('%s: a function of literals only is single, and returns them', (_tc, listing, target) => {
    const { source, sfn } = decompile('s11', listing, target);
    expect(source).toMatch(/^float s11\(s32 a0\)/);
    for (const x of [-2147483648, -100, -11, -10, 0, 10, 11, 2147483647]) {
      expect(Object.is(run(sfn, [x]), x > 10 ? 1 : x < -10 ? -1 : 0), `s11(${x})`).toBe(true);
    }
  });

  test.each([
    // a double literal's high word goes into the odd register, whose `mtc1` refuses
    ['IDO', '   0:\tmtc1\tzero,$f1\n   4:\tmtc1\tzero,$f0\n   8:\tjr\tra\n   c:\tnop\n', /mtc1.*\(\$f1\)/],
    ['KMC', '   0:\tmtc1\tzero,$f0\n   4:\tmtc1\tzero,$f1\n   8:\tjr\tra\n   c:\tnop\n', /mtc1.*\(\$f1\)/],
    // handwritten: a word from an argument is no literal, and the return refuses it
    ['a word moved in', '   0:\tmtc1\ta0,$f0\n   4:\tjr\tra\n   8:\tnop\n', /holds an integer word at a return/],
  ] as const)('%s: a function of word moves that is no single literal still refuses', (_what, body, refusal) => {
    expect(() => lift('d0', objdump('d0', body))).toThrow(refusal);
  });
});

// A WRITE INTO THE FLOAT HOME THAT ONLY A RETURN READS is the float result (frontend/fpu.ts
// `homeWritesOnlyReturned`), on a compiler that leaves no write into the float return register unread
// (`compilerBehaviors.leavesNoUnreadFloatReturnWrite`). The floats here also reach compares, so the value
// at each return is no proof alone. Compiled at the literal fixtures' flags from
//   float q(float a, float b){ float d = a; if (a < b) { d = b / a; if (d > b) d = b; } return d; }
//   float r(float a, float b){ if (a < b) return b; return a; }
//   float lim(float a, float b){ if (a < 0.0f) return 0.0f; if (a > b) return b; return a; }
//   float gp(int a, int b, int c){ float d = 1.0f; if (c < b) return 0.0f; if (c < a) { float t = a - b;
//     if (t == 0.0f) return d; d = (c - b) / t; if (d > 1.0f) d = 1.0f; } return d; }
//   float mxf(float a, float b, int *p){ if (a < b) *p = 1; return a; }
describe('a write into the float home that only a return reads proves the float result', () => {
  const IDO_HOME =
    '00000044 <q>:\n  44:\tc.lt.s\t$f12,$f14\n  48:\tmov.s\t$f2,$f12\n  4c:\tbc1f\t6c <q+0x28>\n  50:\tnop\n' +
    '  54:\tdiv.s\t$f2,$f14,$f12\n  58:\tc.lt.s\t$f14,$f2\n  5c:\tnop\n  60:\tbc1f\t6c <q+0x28>\n  64:\tnop\n' +
    '  68:\tmov.s\t$f2,$f14\n  6c:\tjr\tra\n  70:\tmov.s\t$f0,$f2\n\n' +
    '00000074 <r>:\n  74:\tc.lt.s\t$f12,$f14\n  78:\tnop\n  7c:\tbc1fl\t90 <r+0x1c>\n  80:\tmov.s\t$f0,$f12\n' +
    '  84:\tjr\tra\n  88:\tmov.s\t$f0,$f14\n  8c:\tmov.s\t$f0,$f12\n  90:\tjr\tra\n  94:\tnop\n\n' +
    '00000098 <lim>:\n  98:\tmtc1\tzero,$f2\n  9c:\tnop\n  a0:\tc.lt.s\t$f12,$f2\n  a4:\tnop\n' +
    '  a8:\tbc1fl\tbc <lim+0x24>\n  ac:\tc.lt.s\t$f14,$f12\n  b0:\tjr\tra\n  b4:\tmov.s\t$f0,$f2\n' +
    '  b8:\tc.lt.s\t$f14,$f12\n  bc:\tnop\n  c0:\tbc1fl\td4 <lim+0x3c>\n  c4:\tmov.s\t$f0,$f12\n  c8:\tjr\tra\n' +
    '  cc:\tmov.s\t$f0,$f14\n  d0:\tmov.s\t$f0,$f12\n  d4:\tjr\tra\n  d8:\tnop\n\n' +
    '000000dc <gp>:\n  dc:\tlui\tat,0x3f80\n  e0:\tmtc1\tat,$f14\n  e4:\tslt\tat,a2,a1\n  e8:\tbeqz\tat,fc <gp+0x20>\n' +
    '  ec:\tmov.s\t$f2,$f14\n  f0:\tmtc1\tzero,$f0\n  f4:\tjr\tra\n  f8:\tnop\n  fc:\tslt\tat,a2,a0\n' +
    ' 100:\tbeqz\tat,154 <gp+0x78>\n 104:\tsubu\tt6,a0,a1\n 108:\tmtc1\tt6,$f4\n 10c:\tmtc1\tzero,$f6\n' +
    ' 110:\tsubu\tt7,a2,a1\n 114:\tcvt.s.w\t$f0,$f4\n 118:\tc.eq.s\t$f6,$f0\n 11c:\tnop\n' +
    ' 120:\tbc1fl\t134 <gp+0x58>\n 124:\tmtc1\tt7,$f8\n 128:\tjr\tra\n 12c:\tmov.s\t$f0,$f14\n' +
    ' 130:\tmtc1\tt7,$f8\n 134:\tnop\n 138:\tcvt.s.w\t$f10,$f8\n 13c:\tdiv.s\t$f2,$f10,$f0\n' +
    ' 140:\tc.lt.s\t$f14,$f2\n 144:\tnop\n 148:\tbc1fl\t158 <gp+0x7c>\n 14c:\tmov.s\t$f0,$f2\n' +
    ' 150:\tmov.s\t$f2,$f14\n 154:\tmov.s\t$f0,$f2\n 158:\tjr\tra\n 15c:\tnop\n\n' +
    '00000160 <mxf>:\n 160:\tc.lt.s\t$f12,$f14\n 164:\tli\tt6,1\n 168:\tbc1f\t174 <mxf+0x14>\n 16c:\tnop\n' +
    ' 170:\tsw\tt6,0(a2)\n 174:\tjr\tra\n 178:\tmov.s\t$f0,$f12\n 17c:\tnop\n';
  const KMC_HOME =
    '000000dc <gp>:\n  dc:\tlui\tat,0x3f80\n  e0:\tmtc1\tat,$f2\n  e4:\tslt\tv0,a2,a1\n  e8:\tbeqz\tv0,fc <gp+0x20>\n' +
    '  ec:\tslt\tv0,a2,a0\n  f0:\tmtc1\tzero,$f0\n  f4:\tj\t160 <gp+0x84>\n  f8:\tnop\n  fc:\tbeqz\tv0,15c <gp+0x80>\n' +
    ' 100:\tsubu\tv0,a0,a1\n 104:\tmtc1\tzero,$f0\n 108:\tmtc1\tv0,$f4\n 10c:\tnop\n 110:\tcvt.s.w\t$f4,$f4\n' +
    ' 114:\tc.eq.s\t$f4,$f0\n\t...\n 120:\tbc1t\t160 <gp+0x84>\n 124:\tmov.s\t$f0,$f2\n 128:\tsubu\tv0,a2,a1\n' +
    ' 12c:\tmtc1\tv0,$f0\n 130:\tnop\n 134:\tcvt.s.w\t$f0,$f0\n 138:\tdiv.s\t$f2,$f0,$f4\n 13c:\tlui\tat,0x3f80\n' +
    ' 140:\tmtc1\tat,$f0\n 144:\tnop\n 148:\tc.lt.s\t$f0,$f2\n\t...\n 154:\tbc1tl\t15c <gp+0x80>\n' +
    ' 158:\tmov.s\t$f2,$f0\n 15c:\tmov.s\t$f0,$f2\n 160:\tjr\tra\n 164:\tnop\n\n' +
    '00000168 <mxf>:\n 168:\tmov.s\t$f0,$f12\n 16c:\tc.lt.s\t$f0,$f14\n\t...\n 178:\tbc1f\t184 <mxf+0x1c>\n' +
    ' 17c:\tli\tv0,1\n 180:\tsw\tv0,0(a2)\n 184:\tjr\tra\n 188:\tnop\n 18c:\tnop\n\n' +
    '0000007c <r>:\n  7c:\tmov.s\t$f0,$f14\n  80:\tc.lt.s\t$f12,$f0\n\t...\n  8c:\tbc1fl\t94 <r+0x18>\n' +
    '  90:\tmov.s\t$f0,$f12\n  94:\tjr\tra\n  98:\tnop\n';
  const f = Math.fround;
  const REFERENCE: Record<string, (x: number[]) => number> = {
    q: ([a, b]) => {
      let d = a;
      if (a < b) {
        d = f(b / a);
        if (d > b) {
          d = b;
        }
      }
      return d;
    },
    r: ([a, b]) => (a < b ? b : a),
    lim: ([a, b]) => (a < 0 ? 0 : a > b ? b : a),
    gp: ([a, b, c]) => {
      let d = 1;
      if (c < b) {
        return 0;
      }
      if (c < a) {
        const t = f((a - b) | 0);
        if (t === 0) {
          return d;
        }
        d = f(f((c - b) | 0) / t);
        if (d > 1) {
          d = 1;
        }
      }
      return d;
    },
  };
  const FLOATS = [0, -0, 1, -1, 0.5, -2.75, 3e38, 1e-45, Infinity, -Infinity, NaN].map(f);
  const INTS = [0, 1, -1, 7, -3, 16777217, 2147483647, -2147483648];

  test.each([
    ['IDO', 'q', IDO_HOME, MIPS_IDO],
    ['IDO', 'r', IDO_HOME, MIPS_IDO],
    ['IDO', 'lim', IDO_HOME, MIPS_IDO],
    ['IDO', 'gp', IDO_HOME, MIPS_IDO],
    ['KMC', 'gp', KMC_HOME, MIPS_GCC],
  ] as const)('%s %s lifts with no declaration, and computes what its source computes', (_tc, sym, listing, target) => {
    const { source, sfn } = decompile(sym, listing, target);
    expect(source).toMatch(new RegExp(`^float ${sym}\\(`));
    const pool = sym === 'gp' ? INTS : FLOATS;
    for (const x of pool) {
      for (const y of pool) {
        for (const z of sym === 'gp' ? pool : [0]) {
          const args = sym === 'gp' ? [x, y, z] : [x, y];
          const want = REFERENCE[sym](args);
          const got = run(sfn, args);
          expect(Object.is(want, got) || (Number.isNaN(want) && Number.isNaN(got)), `${sym}(${args})`).toBe(true);
        }
      }
    }
  });

  // IDO's mxf copies `a` into $f0 for the return alone; its twin returning `p` is `move v0,a2`, and
  // the void one writes neither.
  test('IDO mxf returns the float: the copy into $f0 is read by the return alone', () => {
    expect(decompile('mxf', IDO_HOME, MIPS_IDO).source).toMatch(
      /^float mxf\(float a0, float a1, s32 \*a2\)[^]*return a0;/,
    );
  });

  // KMC computes in the home: its mxf copies `a` into $f0 and compares it there, and its r leaves `b`
  // in $f0 for the compare and the return alike. That write proves nothing, as the twins are one
  // object there.
  test.each(['mxf', 'r'])('KMC %s: a home write a compare also reads proves nothing', (sym) => {
    expect(() => decompile(sym, KMC_HOME, MIPS_GCC)).toThrow(
      'neither holds a value computed only to be returned, and no declaration of its own says',
    );
  });

  test('a compiler that has not measured it, or -O0, decides nothing from the write', () => {
    const unmeasured = {
      ...MIPS_IDO,
      compilerBehaviors: { ...MIPS_IDO.compilerBehaviors, leavesNoUnreadFloatReturnWrite: undefined },
    };
    expect(() => decompile('q', IDO_HOME, unmeasured)).toThrow('neither holds a value computed only to be returned');
    const { target } = targetFor('ido7.1', ['-O0']);
    expect(target.compilerBehaviors.leavesNoUnreadFloatReturnWrite).toBeUndefined();
    expect(targetFor('ido7.1', ['-O2']).target.compilerBehaviors.leavesNoUnreadFloatReturnWrite).toBe(true);
    expect(targetFor('gcc2.7.2', ['-O0']).target.compilerBehaviors.leavesNoUnreadFloatReturnWrite).toBeUndefined();
    expect(targetFor('mwcc_242_81', ['-O4,p']).target.compilerBehaviors.leavesNoUnreadFloatReturnWrite).toBeUndefined();
  });

  // IDO -O2 deletes the dead float work of `void vq(float a, float b){ float d = a; if (a < b) { d = b /
  // a; if (d > b) d = b; } }` and keeps its first compare: no write into $f0, so nothing is proven.
  test('a void function whose only float work is a kept compare stays void', () => {
    const vq = objdump('vq', '   0:\tc.lt.s\t$f12,$f14\n   4:\tnop\n   8:\tjr\tra\n   c:\tnop\n');
    expect(lift('vq', vq)).toMatch(/^void vq\(float a0, float a1\)/);
  });

  test.each([
    // a write the return alone reads, on every return
    [[[{ kind: 'write', deletable: true }]], [[]], [0], true],
    // a write a compare also reads, on its way to the return
    [[[{ kind: 'write', deletable: true }, { kind: 'read' }]], [[]], [0], false],
    // a write no compiler deletes for being unread (a load, a word moved in)
    [[[{ kind: 'write', deletable: false }]], [[]], [0], false],
    // a path that writes nothing brings the entry's value
    [[[], [{ kind: 'write', deletable: true }], []], [[], [0], [0, 1]], [2], false],
    // a write read on a path that never returns, then overwritten on the one that does
    [
      [[{ kind: 'write', deletable: true }], [{ kind: 'read' }, { kind: 'write', deletable: true }], []],
      [[], [0], [1]],
      [2],
      true,
    ],
    // ...and the same write reaching the return on a second path, after it was read on the first
    [[[{ kind: 'write', deletable: true }], [{ kind: 'read' }], []], [[], [0], [0, 1]], [2], false],
    // a loop: the write is read at the head on the next trip round
    [
      [[{ kind: 'write', deletable: true }], [{ kind: 'read' }, { kind: 'write', deletable: true }], []],
      [[], [0, 1], [1]],
      [2],
      false,
    ],
  ] as const)('homeWritesOnlyReturned %#', (touches, preds, returns, answer) => {
    expect(homeWritesOnlyReturned(touches as readonly (readonly HomeTouch[])[], preds, returns)).toBe(answer);
  });

  // The compiler fact is read by `readFloatHome` itself, so a frontend that hands it writes on a
  // compiler that keeps dead float writes (mwcc, any -O0 profile) proves nothing by them.
  test('readFloatHome proves nothing from the writes without the compiler fact', () => {
    const undecided = { home: 'undecided', declared: false } as const;
    const writes = { touches: [[{ kind: 'write', deletable: true }] as const], preds: [[]], returns: [0] };
    expect(readFloatHome(undecided, [], [], writes).onlyReturned).toBe(false);
    expect(readFloatHome(undecided, [], [], writes, {}).onlyReturned).toBe(false);
    expect(readFloatHome(undecided, [], [], writes, { leavesNoUnreadFloatReturnWrite: true }).onlyReturned).toBe(true);
  });
});

// POWERPC'S DISPLACEMENT FLOAT LOADS AND STORES (`lfs`, `lfd`, `stfs`, `stfd`), decoded through
// `fpMemoryOp` and spelled as the float they move (structure/structure.ts `floatCell`). The first
// listing is marioparty4's fn_1_3990 as mwcc 2.4.2 build 81 compiled it (`-O0,p`), its globals
// renamed: `int f(void){ return gA <= gB; }` over two floats.
describe('PowerPC: the float loads and stores', () => {
  // A symbol table placing every symbol a relocation names `*UND*` (an `extern`), or in `section`:
  // a float load from a symbol no table places may read a literal (frontend/fpu.ts
  // `refuseFloatLiteralReads`).
  const symbolsOf = (body: string, section = '*UND*') =>
    parseAsmData(
      '',
      '',
      [
        'SYMBOL TABLE:',
        ...[...new Set([...body.matchAll(/R_PPC_\w+\t(\S+)/g)].map((m) => m[1]))].map(
          (r) => `00000000 g     O ${section}\t00000004 ${r}`,
        ),
      ].join('\n'),
      true,
    );
  const ppc = (sym: string, body: string, options: Parameters<typeof decompile>[3] = {}) =>
    decompile(sym, objdump(sym, body), PPC_MWCC, { asmData: symbolsOf(body), ...options }).source;
  const voidProto = (sym: string) => ({ prototypes: { [sym]: { returnsVoid: true } } });
  const GLE =
    '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\tgA\n   4:\taddi    r3,r3,0\n\t\t\t6: R_PPC_ADDR16_LO\tgA\n' +
    '   8:\tlfs     f1,0(r3)\n   c:\tlis     r3,0\n\t\t\te: R_PPC_ADDR16_HA\tgB\n' +
    '  10:\taddi    r3,r3,0\n\t\t\t12: R_PPC_ADDR16_LO\tgB\n  14:\tlfs     f0,0(r3)\n' +
    '  18:\tfcmpo   cr0,f1,f0\n  1c:\tcror    eq,lt,eq\n  20:\tbne-    2c <f+0x2c>\n  24:\tli      r3,1\n' +
    '  28:\tb       30 <f+0x30>\n  2c:\tli      r3,0\n  30:\tblr\n';

  test('two declared float globals compare by their bare names', () => {
    const src = ppc('f', GLE, { contextGlobals: globalsFromContext('float gA; float gB;', 'c') });
    expect(src).toContain('if (gA <= gB)');
    expect(src).not.toMatch(/s32 \*/);
  });

  test('two globals nothing declares compare through float *, never s32 *', () => {
    const src = ppc('f', GLE);
    expect(src).toContain('*(float *)&gA <= *(float *)&gB');
    expect(src).not.toMatch(/s32 \*/);
  });

  // …and a load from a read-only or an unplaced name refuses, as on MIPS: a dtk tree names an
  // `.sdata2` literal `lbl_N`, and it is no global the source declared. The unplaced refusal is a
  // decided loss on a listing given with no symbol table (the playground's text input), which on
  // origin/main before the gate lifted this listing.
  test.each([
    ['.sdata2', /loads a float from 'gA' in '\.sdata2': it may be a compiler's float literal/],
    [undefined, /loads a float from 'gA', which no symbol table places in a section/],
  ])('a float loaded from a symbol in %s refuses as a possible literal', (section, why) => {
    const asmData = section === undefined ? undefined : symbolsOf(GLE, section);
    expect(() => decompile('f', objdump('f', GLE), PPC_MWCC, { asmData })).toThrow(why);
  });

  // COMPILED by mwcc_242_81 at its canonical flags (`objdump -t`, `-s` and `-dr` of the object):
  //   float sf2(void){ static const float t[4]={1.5f,2.5f,3.5f,4.25f}; return t[1]; }
  //   const float gT[4]={1.5f,2.5f,3.5f,4.25f}; float gc1(void){ return gT[1]; }
  // A function-scope static in `.rodata` is no literal: the lift writes its definition from the
  // object's bytes, and that C recompiles to the same sf2. A read-only GLOBAL refuses, a decided
  // loss: its table entry is a dtk `lbl_N` literal's (frontend/fpu.ts `refuseFloatLiteralReads`).
  const STATIC_DATA =
    'SYMBOL TABLE:\n00000000 l    df *ABS*\t00000000 st.c\n00000000 l    d  .text\t00000000 .text\n' +
    '00000000 l    d  .rodata\t00000000 .rodata\n00000000 l    d  .mwcats.text\t00000000 .mwcats.text\n' +
    '00000000 l     O .rodata\t00000010 t$4\n00000000 g     F .text\t00000010 sf2\n' +
    '00000010 g     O .rodata\t00000010 gT\n00000010 g     F .text\t00000010 gc1\n' +
    '\nContents of section .rodata:\n' +
    ' 0000 3fc00000 40200000 40600000 40880000  ?...@ ..@`..@...\n' +
    ' 0010 3fc00000 40200000 40600000 40880000  ?...@ ..@`..@...\n' +
    'Contents of section .comment:\n' +
    ' 0000 436f6465 57617272 696f720a 02040201  CodeWarrior.....\n' +
    ' 0010 01020016 2c000000 00000000 00000000  ....,...........\n' +
    ' 0020 00000000 00000000 00000000 00000000  ................\n' +
    ' 0030 00000000 00000001 00000000 00000004  ................\n' +
    ' 0040 00000000 00000008 00000000 00000004  ................\n' +
    ' 0050 00000000 00000004 00000000 00000004  ................\n' +
    ' 0060 00000000 00000004 00000000 00000004  ................\n' +
    ' 0070 00000000                             ....            \n';
  const staticData = parseAsmData(STATIC_DATA, STATIC_DATA, STATIC_DATA, true);
  const lisLfs = (sym: string) =>
    `   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t${sym}\n   4:\taddi    r3,r3,0\n` +
    `\t\t\t6: R_PPC_ADDR16_LO\t${sym}\n   8:\tlfs     f1,4(r3)\n   c:\tblr\n`;
  test('a float read from a function-scope static in .rodata lifts with its definition', () => {
    const { source } = decompile('sf2', objdump('sf2', lisLfs('t$4')), PPC_MWCC, {
      asmData: staticData,
      prototypes: { sf2: { returns: 'float' } },
    });
    expect(source).toContain('static const u32 t[4] = { 0x3fc00000, 0x40200000, 0x40600000, 0x40880000 };');
    expect(source).toContain('return ((float *)t)[1];');
  });
  test('a float read from a read-only global refuses as a possible literal', () => {
    expect(() =>
      decompile('gc1', objdump('gc1', lisLfs('gT')), PPC_MWCC, {
        asmData: staticData,
        prototypes: { gc1: { returns: 'float' } },
      }),
    ).toThrow(/loads a float from 'gT' in '\.rodata': it may be a compiler's float literal/);
  });

  // marioparty4 fn_1_C2BC's shape: `void f(float *p, float a, float b){ p[0] = a; p[1] = b; }`
  test('floats stored through a pointer are stored through float *', () => {
    expect(ppc('c2', '   0:\tstfs    f1,0(r3)\n   4:\tstfs    f2,4(r3)\n   8:\tblr\n', voidProto('c2'))).toBe(
      'void c2(float *a0, float a1, float a2) {\n    *a0 = a1;\n    a0[1] = a2;\n}\n',
    );
  });

  // `void dc(double *d, double *s){ d[2] = s[1]; }`: an `stfd` of a double the FPR holds
  test('a double copied between pointers through lfd/stfd subscripts two double *', () => {
    expect(ppc('dc', '   0:\tlfd     f0,8(r4)\n   4:\tstfd    f0,16(r3)\n   8:\tblr\n', voidProto('dc'))).toBe(
      'void dc(double *a0, double *a1) {\n    a0[2] = a1[1];\n}\n',
    );
  });

  // pikmin getStartHour's shape: the `stfd` stores `fctiwz`'s integer word, which states no double,
  // so the single `lfs` alone states the precision (it is not "both precisions").
  test("an stfd of fctiwz's word is no double: a float read and truncated lifts", () => {
    const body =
      '   0:\tstwu    r1,-32(r1)\n   4:\tlfs     f0,16(r3)\n   8:\tfctiwz  f0,f0\n   c:\tstfd    f0,24(r1)\n' +
      '  10:\tlwz     r3,28(r1)\n  14:\taddi    r1,r1,32\n  18:\tblr\n';
    expect(ppc('gs', body)).toBe('s32 gs(float *a0) {\n    return (s32)a0[4];\n}\n');
  });

  // …and an `stfd` alone states no precision, so a function made of it is `f?` and the helper refuses.
  test('a function whose only float instruction is an stfd states no precision and refuses', () => {
    expect(() => ppc('ds', '   0:\tstfd    f1,0(r3)\n   4:\tblr\n', voidProto('ds'))).toThrow(
      /'stfd' moves a 8-byte float in a function that computes in f\?/,
    );
  });

  // `double mx(float *p, double x){ return *p + x; }`: an FPR holds the single `lfs` loads as the
  // double it is exactly, and C converts it the same way, with no instruction.
  test('a single load a double op reads is the double it holds', () => {
    expect(ppc('mx', '   0:\tlfs     f0,0(r3)\n   4:\tfadd    f1,f0,f1\n   8:\tblr\n')).toBe(
      'double mx(float *a0, double a1) {\n    return (double)*a0 + a1;\n}\n',
    );
  });

  // A FLOAT LOADED INTO THE RETURN HOME, AND NOTHING ELSE: ac-decomp's mKK_windowlight_alpha_get,
  // `lis; addi; lfs f1,52(r3); blr`. The bytes are also a discarded volatile read, so only a
  // declaration decides; its context's `extern f32 mKK_windowlight_alpha_get();` has no parameter
  // list and so binds no register, but its float return decides the home as `(void)`'s does.
  const WL =
    '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\tgL\n   4:\taddi    r3,r3,0\n\t\t\t6: R_PPC_ADDR16_LO\tgL\n' +
    '   8:\tlfs     f1,52(r3)\n   c:\tblr\n';
  const ownOf = (decl: string) => ownContextEntry(prototypesFromContext(decl, 'c'), 'wl');
  test("a () declaration's float return decides the float home, as a (void) one's does", () => {
    const want = 'float wl(void) {\n    return ((float *)&gL)[13];\n}\n';
    expect(ownOf('extern float wl();')).toEqual({ returns: 'float' });
    expect(ppc('wl', WL, { ownContextProto: ownOf('extern float wl();') })).toBe(want);
    expect(ppc('wl', WL, { ownContextProto: ownOf('extern float wl(void);') })).toBe(want);
  });

  test("…and without one, or with a () declaration's integer return, the home stays the bytes', which refuse", () => {
    expect(ownOf('extern int wl();')).toBeUndefined();
    expect(() => ppc('wl', WL)).toThrow(/whether it returns f1, r3 or nothing is not decided by the bytes/);
  });

  // A FLOAT IN A FRAME SLOT declines: the integer word there is a slot value, and a float through
  // the stack pointer has no spelling. Among them the union pun `t.f = x; return t.u;`, the
  // carrier decode (docs/floating-point.md §3), which must never read the float's bits as an int.
  test('a float spilled to a frame slot refuses, and so does a float punned to an int through one', () => {
    const spill =
      '   0:\tstwu    r1,-16(r1)\n   4:\tstfs    f1,8(r1)\n   8:\tlfs     f1,8(r1)\n   c:\taddi    r1,r1,16\n  10:\tblr\n';
    expect(() => ppc('fr', spill)).toThrow(/moves a float through the frame slot '8\(r1\)'/);
    const pun =
      '   0:\tstwu    r1,-16(r1)\n   4:\tstfs    f1,8(r1)\n   8:\tlwz     r3,8(r1)\n   c:\taddi    r1,r1,16\n  10:\tblr\n';
    expect(() => ppc('pun', pun)).toThrow(/a float in a frame slot is not modelled/);
  });

  // A CALLEE-SAVED FPR SAVE is not a float local: mwcc -O0 `void cp(float *p, float *q) { float x =
  // *p; *q = x; }` saves f31 (stfd + psq_st) before the body loads into it, and restores it (psq_l +
  // lfd) before it returns. It is read as that save (frontend/ppc.ts `saveInto`) and emits nothing; a
  // save of a register the body has already named is a spill and keeps the frame-slot reason.
  test('a prologue save of a callee-saved FPR is a save, not a float in a frame slot', () => {
    const save =
      '   0:\tstwu    r1,-32(r1)\n   4:\tstfd    f31,16(r1)\n   8:\tpsq_st  f31,24(r1),0,0\n' +
      '   c:\tlfs     f31,0(r3)\n  10:\tstfs    f31,0(r4)\n  14:\tpsq_l   f31,24(r1),0,0\n' +
      '  18:\tlfd     f31,16(r1)\n  1c:\taddi    r1,r1,32\n  20:\tblr\n';
    expect(ppc('cp', save, voidProto('cp'))).toBe('void cp(float *a0, float *a1) {\n    *a1 = *a0;\n}\n');
    const spill =
      '   0:\tstwu    r1,-16(r1)\n   4:\tfmr     f31,f1\n   8:\tstfs    f31,8(r1)\n   c:\tlfs     f1,8(r1)\n' +
      '  10:\taddi    r1,r1,16\n  14:\tblr\n';
    expect(() => ppc('fs', spill)).toThrow(/moves a float through the frame slot '8\(r1\)'/);
  });

  // AN INTEGER MEMBER BESIDE A FLOAT ONE: `typedef struct { int a; float b; } S;` read as
  // `if (gs.a) return gs.b * gs.b; return gs.b;` and written as `p->a = a; p->b = b;`. Recovery
  // types the float member as that float (raise/structs.ts), so neither declines at the verifier,
  // and a float member read is the float itself, not its bits (`floatMemberBits`).
  test('a global moved as an integer and a float reads the float through float *', () => {
    const body =
      '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\tgs\n   4:\taddi    r3,r3,0\n\t\t\t6: R_PPC_ADDR16_LO\tgs\n' +
      '   8:\tlwz     r0,0(r3)\n   c:\tcmpwi   r0,0\n  10:\tbeq-    20 <gm+0x20>\n  14:\tlfs     f0,4(r3)\n' +
      '  18:\tfmuls   f1,f0,f0\n  1c:\tblr\n  20:\tlfs     f1,4(r3)\n  24:\tblr\n';
    const src = ppc('gm', body, { ownContextProto: { returns: 'float', params: [] } });
    expect(src).toContain('return ((float *)&gs)[1] * ((float *)&gs)[1];');
    expect(src).toContain('*(s32 *)&gs != 0');
  });

  test('a pointer moved as an integer and a float is a struct with a float member', () => {
    expect(ppc('ms', '   0:\tstw     r4,0(r3)\n   4:\tstfs    f1,4(r3)\n   8:\tblr\n', voidProto('ms'))).toBe(
      'struct Struct0 { s32 field_0; float field_4; };\nvoid ms(struct Struct0 *a0, s32 a1, float a2) {\n' +
        '    a0->field_0 = a1;\n    a0->field_4 = a2;\n}\n',
    );
  });

  // A FLOAT LOAD OR STORE BESIDE AN UNDECLARED CALL refuses: which FPRs that callee reads and returns
  // in is not known. pikmin's act__17TaiRotatingActionFR4Teki loads its float argument into f1 ahead
  // of the `bl`; lifted, the load would be a discarded read and the call would lose the float
  // (`g(a1, a1)`). `*p = gf(1)` stores gf's f1 after it; lifted, the store would read the caller's f1
  // as a minted float parameter. Declared, both lift (`fpu-call.test.ts`).
  test('a float loaded as a call argument, or stored from a call result, refuses where the callee is undeclared', () => {
    const arg =
      '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n   c:\tlfs     f1,8(r3)\n' +
      '  10:\tmr      r3,r4\n  14:\tbl      14 <ar+0x14>\n\t\t\t14: R_PPC_REL24\tg\n  18:\tli      r3,0\n' +
      '  1c:\tlwz     r0,20(r1)\n  20:\tmtlr    r0\n  24:\taddi    r1,r1,16\n  28:\tblr\n';
    expect(() => ppc('ar', arg)).toThrow(/f1 may hold a float argument of 'g', which nothing declares/);
    const ret =
      '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n   c:\tstw     r31,12(r1)\n' +
      '  10:\tmr      r31,r3\n  14:\tli      r3,1\n  18:\tbl      18 <rs+0x18>\n\t\t\t18: R_PPC_REL24\tgf\n' +
      '  1c:\tstfs    f1,0(r31)\n  20:\tli      r3,0\n  24:\tlwz     r0,20(r1)\n  28:\tlwz     r31,12(r1)\n' +
      '  2c:\tmtlr    r0\n  30:\taddi    r1,r1,16\n  34:\tblr\n';
    expect(() => ppc('rs', ret)).toThrow(/f1 may hold a float argument of 'gf'/);
    // where its own declaration proves it takes no float, the store's read of the destroyed f1 refuses
    const rsProto = { prototypes: { rs: { params: ['float *'], returnsVoid: true } } };
    expect(() => ppc('rs', ret, rsProto)).toThrow(/f1 is read on a path where a call has destroyed it/);
  });

  // A FLOAT RETURN PAST A CALL with no FPU instruction at all: `float g(float x){ return h(x); }`
  // with h undeclared compiles on mwcc_233_163n to `bl h` and nothing else between frame setup and
  // `blr`. f1 at the return is h's result, and the call destroyed the x that arrived there; read as
  // the value before the call, the declared float return would lift `h(); return a0;`. With h
  // undeclared, the declared float x may be h's argument, and that refuses first; with h declared to
  // take nothing and return an int, the read of f1 at the return refuses.
  test('a declared float return read past a call refuses: the call destroyed f1', () => {
    const body =
      '   0:\tmflr    r0\n   4:\tstw     r0,4(r1)\n   8:\tstwu    r1,-8(r1)\n' +
      '   c:\tbl      c <g+0xc>\n\t\t\tc: R_PPC_REL24\th\n  10:\tlwz     r0,12(r1)\n' +
      '  14:\taddi    r1,r1,8\n  18:\tmtlr    r0\n  1c:\tblr\n';
    const g = { returns: 'float', params: ['float'] };
    expect(() => ppc('g', body, { prototypes: { g } })).toThrow(/f1 may hold a float argument of 'h'/);
    expect(() => ppc('g', body, { prototypes: { g, h: { returns: 'int', params: [] } } })).toThrow(
      /f1 is read on a path where a call has destroyed it/,
    );
  });
});

describe('PowerPC: a float literal read out of the constant pool', () => {
  // COMPILED by mwcc_242_81 at its canonical flags (small data on, so each literal is an `.sdata2`
  // entry read by `lfs fN,@N@sda21`), from
  //   float one(void) { return 1.0f; }            float tenth(float x) { return x * 0.1f; }
  //   int pos(float x) { return x > 0.0f; }       float negz(void) { return -0.0f; }
  //   float tiny(float x) { return x * 1e-45f; }  float big(float x) { return x < 3.4028235e+38f ? x : 3.4028235e+38f; }
  //   float sel(int c) { return c ? 0.5f : -3.0f; }
  // and read back with `objdump -d -r` and `objdump -s -r -t`.
  const SDA =
    '00000000 <one>:\n   0:\tlfs     f1,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tblr\n\n' +
    '00000008 <tenth>:\n   8:\tlfs     f0,0(0)\n\t\t\t8: R_PPC_EMB_SDA21\t@10\n   c:\tfmuls   f1,f0,f1\n  10:\tblr\n\n' +
    '00000014 <pos>:\n  14:\tlfs     f0,0(0)\n\t\t\t14: R_PPC_EMB_SDA21\t@15\n  18:\tfcmpo   cr0,f1,f0\n' +
    '  1c:\tmfcr    r0\n  20:\trlwinm  r3,r0,2,31,31\n  24:\tblr\n\n' +
    '00000034 <negz>:\n  34:\tlfs     f1,0(0)\n\t\t\t34: R_PPC_EMB_SDA21\t@25\n  38:\tblr\n\n' +
    '0000003c <tiny>:\n  3c:\tlfs     f0,0(0)\n\t\t\t3c: R_PPC_EMB_SDA21\t@30\n  40:\tfmuls   f1,f0,f1\n  44:\tblr\n\n' +
    '00000048 <big>:\n  48:\tlfs     f0,0(0)\n\t\t\t48: R_PPC_EMB_SDA21\t@38\n  4c:\tfcmpo   cr0,f1,f0\n' +
    '  50:\tbltlr-\n  54:\tfmr     f1,f0\n  58:\tblr\n\n' +
    '0000005c <sel>:\n  5c:\tcmpwi   r3,0\n  60:\tbeq-    6c <sel+0x10>\n  64:\tlfs     f1,0(0)\n' +
    '\t\t\t64: R_PPC_EMB_SDA21\t@46\n  68:\tblr\n  6c:\tlfs     f1,0(0)\n\t\t\t6c: R_PPC_EMB_SDA21\t@47\n  70:\tblr\n';
  const SDA_DATA =
    'SYMBOL TABLE:\n' +
    ['@5', '@10', '@15', '@20', '@25', '@30', '@38', '@46', '@47']
      .map((s, i) => `${(i * 4).toString(16).padStart(8, '0')} l     O .sdata2\t00000004 ${s}\n`)
      .join('') +
    '\nContents of section .sdata2:\n' +
    ' 0000 3f800000 3dcccccd 00000000 40200000  ?...=.......@ ..\n' +
    ' 0010 80000000 00000001 7f7fffff 3f000000  ............?...\n' +
    ' 0020 c0400000                             .@..            \n';
  const sdaData = parseAsmData(SDA_DATA, SDA_DATA, SDA_DATA, true);
  const ppc = (sym: string, asm: string, options: Parameters<typeof decompile>[3] = {}) =>
    decompile(sym, asm, PPC_MWCC, { asmData: sdaData, ...options });
  const f = Math.fround;
  const REFERENCE: Record<string, (a: number) => number> = {
    one: () => 1,
    tenth: (x) => f(x * f(0.1)),
    pos: (x) => (x > 0 ? 1 : 0),
    negz: () => -0,
    tiny: (x) => f(x * f(1e-45)),
    big: (x) => (x < f(3.4028235e38) ? x : f(3.4028235e38)),
    sel: (c) => (c !== 0 ? 0.5 : -3),
  };

  test.each([
    ['one', 'return 1.0f;'],
    ['tenth', 'return 0.1f * a0;'],
    ['pos', 'return a0 > 0.0f;'],
    ['negz', 'return -0.0f;'],
    ['tiny', 'return 1e-45f * a0;'],
    ['big', '3.4028235e+38f'],
    ['sel', 'return -3.0f;'],
  ] as const)('%s reads its entry as the literal the source wrote', (sym, spelled) => {
    // `big`'s float leaves by a compare, so only its declaration decides the return
    const { source, sfn } = ppc(sym, SDA, { prototypes: { [sym]: { returns: sym === 'pos' ? 'int' : 'float' } } });
    expect(source).toContain(spelled);
    // RUN against the source, NaN, the infinities and the two zeros included: a literal of the wrong
    // bits answers differently here
    const POOL = [0, -0, 1, -1, 0.1, -2.75, 3e38, -3e38, 3.4028235e38, 1e-45, 16777217, Infinity, -Infinity, NaN];
    for (const a of sym === 'sel' ? [0, 1, -7] : POOL.map(f)) {
      const want = REFERENCE[sym](a);
      const got = run(sfn, [a]);
      expect(Object.is(want, got) || (Number.isNaN(want) && Number.isNaN(got)), `${sym}(${a})`).toBe(true);
    }
  });

  // the same entries with small data off (`-sdata 0 -sdata2 0`): `.rodata`, read through the `@l`
  // half of a `lis`, and at `-O0,p -pool off` through the address an `addi` completes
  const LIS_DATA = SDA_DATA.replaceAll('.sdata2', '.rodata');
  test.each([
    [
      'an `@l` displacement',
      '00000000 <tenth>:\n   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t@10\n   4:\tlfs     f0,0(r3)\n' +
        '\t\t\t6: R_PPC_ADDR16_LO\t@10\n   8:\tfmuls   f1,f0,f1\n   c:\tblr\n',
    ],
    [
      'an `addi`-completed address',
      '00000000 <tenth>:\n   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t@10\n   4:\taddi    r3,r3,0\n' +
        '\t\t\t6: R_PPC_ADDR16_LO\t@10\n   8:\tlfs     f0,0(r3)\n   c:\tfmuls   f1,f0,f1\n  10:\tblr\n',
    ],
  ])('%s reads the entry too', (_how, asm) => {
    const asmData = parseAsmData(LIS_DATA, LIS_DATA, LIS_DATA, true);
    expect(decompile('tenth', asm, PPC_MWCC, { asmData }).source).toBe(
      'float tenth(float a0) {\n    return 0.1f * a0;\n}\n',
    );
  });

  // Every use but an `lfs` of the whole entry keeps the naming policy's refusal: no C source names
  // `@N`, and the entry's bits are a literal only where they are the float a single load reads.
  const POOL_REFUSAL = /names an anonymous constant pool entry \('@\d+'\)/;
  test.each([
    ['a store into the entry', '   0:\tstfs    f1,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tblr\n'],
    ['an integer load of it', '   0:\tlwz     r3,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tblr\n'],
    [
      'a store through its `@l` displacement',
      '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t@5\n   4:\tstfs    f1,0(r3)\n\t\t\t6: R_PPC_ADDR16_LO\t@5\n   8:\tblr\n',
    ],
    [
      'an integer load through its completed address',
      '   0:\tli      r4,0\n\t\t\t2: R_PPC_EMB_SDA21\t@5\n   4:\tlwz     r3,0(r4)\n   8:\tblr\n',
    ],
    [
      'its address as a value',
      '   0:\tli      r4,0\n\t\t\t2: R_PPC_EMB_SDA21\t@5\n   4:\tadd     r3,r3,r4\n   8:\tblr\n',
    ],
    ['its address nothing reads', '   0:\tli      r4,0\n\t\t\t2: R_PPC_EMB_SDA21\t@5\n   4:\tblr\n'],
    [
      'its high half read as a value',
      '   0:\tlis     r4,0\n\t\t\t2: R_PPC_ADDR16_HA\t@5\n   4:\tmr      r3,r4\n   8:\tblr\n',
    ],
  ])('%s refuses by name', (_what, body) => {
    expect(() => ppc('p', objdump('p', body))).toThrow(POOL_REFUSAL);
  });

  test('a double load of a single entry refuses: the load reads past the entry', () => {
    // mwcc_242_81 pools the `1.0` of `double dadd(double x){return x+1.0;}` as an 8-byte entry and
    // loads it so (compiled); here `@5` is the 4-byte `1.0f` (ppc-int-to-float.test.ts reads a double one)
    const dadd = '   0:\tlfd     f0,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tfadd    f1,f0,f1\n   8:\tblr\n';
    expect(() => ppc('p', objdump('p', dadd))).toThrow(
      /'lfd' at 0x0 reads the anonymous constant pool entry '@5', which is 4 bytes, and the access reads 8/,
    );
  });

  test('its address passed to a call refuses by name', () => {
    const call =
      '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n' +
      '   c:\tli      r3,0\n\t\t\te: R_PPC_EMB_SDA21\t@5\n  10:\tbl      10 <p+0x10>\n\t\t\t10: R_PPC_REL24\tputs\n' +
      '  14:\tlwz     r0,20(r1)\n  18:\tmtlr    r0\n  1c:\taddi    r1,r1,16\n  20:\tblr\n';
    expect(() => ppc('p', objdump('p', call), { prototypes: { puts: { params: 1 } } })).toThrow(POOL_REFUSAL);
  });

  test.each([
    // a NaN has no C literal
    ['a NaN entry', 'NaN', '7fc00000', /bits 0x7fc00000 are a NaN or an infinity/],
    ['an infinite entry', 'Inf', 'ff800000', /bits 0xff800000 are a NaN or an infinity/],
  ])('%s refuses', (_what, _name, word, why) => {
    const data = SDA_DATA.replace('3f800000 3dcccccd', `${word} 3dcccccd`);
    expect(() => decompile('one', SDA, PPC_MWCC, { asmData: parseAsmData(data, data, data, true) })).toThrow(why);
  });

  test('an entry the object does not hand over whole refuses, naming why', () => {
    // no object data at all
    expect(() => decompile('one', SDA, PPC_MWCC)).toThrow(
      /'@5', whose bytes are in the object's data, which this lift/,
    );
    // an entry in writable data (a string, an image): its bytes are an initial value
    const data = SDA_DATA.replaceAll('.sdata2', '.data');
    expect(() => decompile('one', SDA, PPC_MWCC, { asmData: parseAsmData(data, data, data, true) })).toThrow(
      /'@5', which lies in '\.data', which is not read-only data/,
    );
    // a byte into the entry rather than the entry
    const into = objdump('p', '   0:\tlfs     f1,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5+0x2\n   4:\tblr\n');
    expect(() => ppc('p', into)).toThrow(/'@5' at byte 2, not the entry itself/);
  });

  test('a single entry a double op reads is the single literal, converted as C converts it', () => {
    const mixed = objdump(
      'p',
      '   0:\tlfs     f0,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tfadd    f1,f0,f1\n   8:\tblr\n',
    );
    expect(ppc('p', mixed).source).toBe('double p(double a0) {\n    return (double)1.0f + a0;\n}\n');
  });

  test('…and so does one beside an undeclared call, and one on a target not measured to round-trip a literal', () => {
    const call =
      '   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n' +
      '   c:\tlfs     f1,0(0)\n\t\t\tc: R_PPC_EMB_SDA21\t@5\n  10:\tbl      10 <p+0x10>\n\t\t\t10: R_PPC_REL24\tg\n' +
      '  14:\tlwz     r0,20(r1)\n  18:\tmtlr    r0\n  1c:\taddi    r1,r1,16\n  20:\tblr\n';
    // undeclared, the literal in f1 may be g's argument, which the call would drop
    expect(() => ppc('p', objdump('p', call))).toThrow(/f1 may hold a float argument of 'g', which nothing declares/);
    // declared, it is: `g(1.0f)`, the pool entry's bytes
    const declared = { p: { params: [], returnsVoid: true }, g: { params: ['float'], returnsVoid: true } };
    expect(ppc('p', objdump('p', call), { prototypes: declared }).source).toBe('void p(void) {\n    g(1.0f);\n}\n');
    const unmeasured = {
      ...PPC_MWCC,
      compilerBehaviors: { ...PPC_MWCC.compilerBehaviors, roundTripsFloatLiterals: undefined },
    };
    expect(() => decompile('one', SDA, unmeasured, { asmData: sdaData })).toThrow(
      /not measured to read a single literal's spelling back/,
    );
  });

  test('a completed address that reaches its load only through a join refuses', () => {
    // the address formed above a branch and read below the join is a block parameter there
    const join =
      '   0:\tli      r4,0\n\t\t\t2: R_PPC_EMB_SDA21\t@5\n   4:\tcmpwi   r3,0\n   8:\tbeq-    10 <p+0x10>\n' +
      '   c:\tli      r4,0\n\t\t\te: R_PPC_EMB_SDA21\t@10\n  10:\tlfs     f1,0(r4)\n  14:\tblr\n';
    expect(() => ppc('p', objdump('p', join), { prototypes: { p: { returns: 'float' } } })).toThrow(POOL_REFUSAL);
  });

  test('a high half its `@l` completed on one path but carried into a merge on another refuses by name', () => {
    // the `lfs` below the join reads r4 as the block parameter, which the `lis` reaches as an argument:
    // every exit a pending half refuses at names the pool entry, this one (`assertNoneEscaped`) too
    const merged =
      '   0:\tcmpwi   r3,0\n   4:\tbeq-    10 <p+0x10>\n   8:\tlis     r4,0\n\t\t\ta: R_PPC_ADDR16_HA\t@5\n' +
      '   c:\tlfs     f1,0(r4)\n\t\t\te: R_PPC_ADDR16_LO\t@5\n  10:\tlfs     f1,4(r4)\n  14:\tblr\n';
    const asmData = parseAsmData(LIS_DATA, LIS_DATA, LIS_DATA, true);
    expect(() =>
      decompile('p', objdump('p', merged), PPC_MWCC, { asmData, prototypes: { p: { returns: 'float' } } }),
    ).toThrow(/'lis' at 0x8 names an anonymous constant pool entry \('@5'\)/);
  });
});

describe('singleLiteral says why a word is no literal', () => {
  const MWCC = PPC_MWCC.compilerBehaviors;
  test.each([
    ['a word computed at run time', T.f32(), undefined, MWCC, /not a constant/],
    ['a double function', T.f64(), 0x3f800000, MWCC, /computes in f64/],
    ['an unmeasured compiler', T.f32(), 0x3f800000, { ...MWCC, roundTripsFloatLiterals: undefined }, /not measured/],
    ['a NaN', T.f32(), 0x7fc00000, MWCC, /bits 0x7fc00000 are a NaN or an infinity/],
  ] as const)('%s', (_what, fpType, word, behaviors, why) => {
    const literal = singleLiteral(fpType, word, behaviors);
    expect('refused' in literal && literal.refused).toMatch(why);
  });

  test('a finite single word in a single function is the literal of its bits', () => {
    const literal = singleLiteral(T.f32(), 0x3f800000, PPC_MWCC.compilerBehaviors);
    expect('op' in literal && literal.op.attrs.bits).toBe('3f800000');
  });
});

describe('constantLiteral reads a float load of a read-only constant as the literal its bytes spell', () => {
  const MWCC = PPC_MWCC.compilerBehaviors;
  const { roundTripsDoubleLiterals: _measured, ...UNMEASURED } = MWCC;
  test.each([
    [
      'a double load in a single function',
      T.f32(),
      8,
      { bits: '3ff0000000000000' },
      MWCC,
      /as a double in a function that computes in f32/,
    ],
    ['bytes the object does not hand over', T.f32(), 4, { refused: 'lies in .data' }, MWCC, /^which lies in \.data$/],
    ['a NaN', T.f32(), 4, { bits: '7fc00000' }, MWCC, /bits 0x7fc00000 are a NaN or an infinity/],
    // mwcc reads a denormal double literal back as +0.0, or rejects it (`roundTripsDoubleLiterals: 'normal'`)
    [
      'a denormal double',
      T.f64(),
      8,
      { bits: '000fffffffffffff' },
      MWCC,
      /bits 0x000fffffffffffff are a double no C literal/,
    ],
    [
      'an infinite double',
      T.f64(),
      8,
      { bits: 'fff0000000000000' },
      MWCC,
      /bits 0xfff0000000000000 are a double no C literal/,
    ],
    [
      'a double on a compiler not measured for it',
      T.f64(),
      8,
      { bits: '3ff0000000000000' },
      UNMEASURED,
      /not measured to read a double literal's spelling back/,
    ],
  ] as const)('%s refuses', (_what, fpType, bytes, read, behaviors, why) => {
    const literal = constantLiteral(fpType, bytes, read, behaviors);
    expect('refused' in literal && literal.refused).toMatch(why);
  });

  test.each([
    ['a single', T.f32(), 4, 'bf800000'],
    ['a double', T.f64(), 8, '3fb999999999999a'],
    ['the least normal double', T.f64(), 8, '0010000000000000'],
    ['a negative zero double', T.f64(), 8, '8000000000000000'],
  ] as const)('%s in hand is the fconst of exactly its bits', (_what, fpType, bytes, bits) => {
    const literal = constantLiteral(fpType, bytes, { bits }, MWCC);
    expect('op' in literal && literal.op.attrs.bits).toBe(bits);
  });
});

// THE MIPS FLOAT LOADS AND STORES (frontend/mips.ts `emitFpMemory`, through `fpMemoryOp`). Each
// listing is IDO 7.1 (`cc -O2 -mips2 -32 -non_shared -G 0`), KMC or gcc 2.7.2 (`gcc -O2 -G0 -mips3
// -mgp32 -mfp32`) output, `objdump -dr` at address 0, of
//   void cp(float *d, float *s){ *d = *s; }            void dcp(double *d, double *s){ *d = *s; }
//   typedef struct { float x, y, z; } V;
//   void add(V *r, V *a, V *b){ r->x = a->x + b->x; r->y = a->y + b->y; r->z = a->z + b->z; }
//   extern float gv; float ldg(void){ return gv; }      void stg(float a){ gv = a; }
describe('MIPS: the float loads and stores', () => {
  const mipsAt = (
    sym: string,
    body: string,
    target: TargetDescription,
    options: Parameters<typeof decompile>[3] = {},
  ) => decompile(sym, objdump(sym, body), target, options).source;
  const voidProto = (sym: string) => ({ prototypes: { [sym]: { returnsVoid: true } } });
  const KMC_GCC: [string, TargetDescription][] = [
    ['gcc2.7.2kmc', MIPS_GCC],
    ['gcc2.7.2', TOOLCHAIN_TARGETS['gcc2.7.2'].description],
  ];

  test.each<[string, TargetDescription, string]>([
    ['ido7.1', MIPS_IDO, '   0:\tlwc1\t$f4,0(a1)\n   4:\tjr\tra\n   8:\tswc1\t$f4,0(a0)\n'],
    ...KMC_GCC.map(([tc, t]): [string, TargetDescription, string] => [
      tc,
      t,
      '   0:\tlwc1\t$f0,0(a1)\n   4:\tjr\tra\n   8:\tswc1\t$f0,0(a0)\n',
    ]),
  ])('a float copied between pointers is copied through two float * (%s)', (_tc, target, body) => {
    expect(mipsAt('cp', body, target, voidProto('cp'))).toBe('void cp(float *a0, float *a1) {\n    *a0 = *a1;\n}\n');
  });

  test.each<[string, TargetDescription, string]>([
    ['ido7.1', MIPS_IDO, '   0:\tldc1\t$f4,0(a1)\n   4:\tjr\tra\n   8:\tsdc1\t$f4,0(a0)\n'],
    ...KMC_GCC.map(([tc, t]): [string, TargetDescription, string] => [
      tc,
      t,
      '   0:\tldc1\t$f0,0(a1)\n   4:\tjr\tra\n   8:\tsdc1\t$f0,0(a0)\n',
    ]),
  ])('a double copied through ldc1/sdc1 is a double copy (%s)', (_tc, target, body) => {
    expect(mipsAt('dcp', body, target, voidProto('dcp'))).toBe(
      'void dcp(double *a0, double *a1) {\n    *a0 = *a1;\n}\n',
    );
  });

  // A FUNCTION THAT ONLY MOVES FLOATS states its precision by the moves: without the loads and
  // stores in the width table it would be `f?`, and `fpMemoryOp` refuses that.
  test('the moves state the precision: a function of lwc1/swc1 alone is single, of ldc1/sdc1 double', () => {
    const one = mipsAt(
      'cp',
      '   0:\tlwc1\t$f4,0(a1)\n   4:\tjr\tra\n   8:\tswc1\t$f4,0(a0)\n',
      MIPS_IDO,
      voidProto('cp'),
    );
    expect(one).toContain('float *a0');
    const two = mipsAt(
      'dcp',
      '   0:\tldc1\t$f4,0(a1)\n   4:\tjr\tra\n   8:\tsdc1\t$f4,0(a0)\n',
      MIPS_IDO,
      voidProto('dcp'),
    );
    expect(two).toContain('double *a0');
  });

  const ADD_IDO =
    '   0:\tlwc1\t$f4,0(a1)\n   4:\tlwc1\t$f6,0(a2)\n   8:\tadd.s\t$f8,$f4,$f6\n   c:\tswc1\t$f8,0(a0)\n' +
    '  10:\tlwc1\t$f16,4(a2)\n  14:\tlwc1\t$f10,4(a1)\n  18:\tadd.s\t$f18,$f10,$f16\n  1c:\tswc1\t$f18,4(a0)\n' +
    '  20:\tlwc1\t$f6,8(a2)\n  24:\tlwc1\t$f4,8(a1)\n  28:\tadd.s\t$f8,$f4,$f6\n  2c:\tjr\tra\n  30:\tswc1\t$f8,8(a0)\n';
  const ADD_GCC =
    '   0:\tlwc1\t$f0,0(a1)\n   4:\tlwc1\t$f2,0(a2)\n   8:\tadd.s\t$f0,$f0,$f2\n   c:\tswc1\t$f0,0(a0)\n' +
    '  10:\tlwc1\t$f0,4(a1)\n  14:\tlwc1\t$f2,4(a2)\n  18:\tadd.s\t$f0,$f0,$f2\n  1c:\tswc1\t$f0,4(a0)\n' +
    '  20:\tlwc1\t$f0,8(a1)\n  24:\tlwc1\t$f2,8(a2)\n  28:\tadd.s\t$f0,$f0,$f2\n  2c:\tjr\tra\n  30:\tswc1\t$f0,8(a0)\n';
  const ADD_WANT =
    'void add(float *a0, float *a1, float *a2) {\n    *a0 = *a1 + *a2;\n    a0[1] = a1[1] + a2[1];\n' +
    '    a0[2] = a1[2] + a2[2];\n}\n';
  test.each<[string, TargetDescription, string]>([
    ['ido7.1', MIPS_IDO, ADD_IDO],
    ...KMC_GCC.map(([tc, t]): [string, TargetDescription, string] => [tc, t, ADD_GCC]),
  ])('three float members added through three pointers (%s)', (_tc, target, body) => {
    expect(mipsAt('add', body, target, voidProto('add'))).toBe(ADD_WANT);
  });

  // KMC and gcc compute each sum in `$f0` and store it, so with no declaration the bytes do not
  // decide whether `$f0` is also the result: the home refuses, and only the declaration lifts it.
  test('…and without a declaration, a sum left in $f0 and stored leaves the return undecided', () => {
    expect(() => mipsAt('add', ADD_GCC, MIPS_GCC)).toThrow(/whether it returns \$f0, v0 or nothing is not decided/);
  });

  // An object's relocations and symbols for a listing at 0: `[offset, type, symbol]`, each symbol
  // `*UND*` (an `extern`).
  const relocData = (sym: string, relocs: [number, string, string][]) =>
    parseAsmData(
      '',
      ['RELOCATION RECORDS FOR [.text]:', 'OFFSET   TYPE              VALUE']
        .concat(relocs.map(([o, t, r]) => `${o.toString(16).padStart(8, '0')} ${t.padEnd(18)}${r}`))
        .join('\n'),
      [
        'SYMBOL TABLE:',
        '00000000 l    d  .text\t00000040 .text',
        `00000000 g     F .text\t00000040 ${sym}`,
        ...[...new Set(relocs.map(([, , r]) => r))].map((r) => `00000000       O *UND*\t00000004 ${r}`),
      ].join('\n'),
      true,
    );
  // `extern float gv;`: `lui at,%hi(gv)` and `lwc1|swc1 $fN,%lo(gv)(at)`, the same on all three.
  const gvData = (sym: string, [hi, lo]: number[]) =>
    relocData(sym, [
      [hi, 'R_MIPS_HI16', 'gv'],
      [lo, 'R_MIPS_LO16', 'gv'],
    ]);
  const LDG = '   0:\tlui\tat,0x0\n   4:\tjr\tra\n   8:\tlwc1\t$f0,0(at)\n';
  const STG = '   0:\tlui\tat,0x0\n   4:\tjr\tra\n   8:\tswc1\t$f12,0(at)\n';
  test('an extern float global read into $f0 is the float its declaration returns', () => {
    const own = { ownContextProto: { returns: 'float', params: [] as string[] } };
    const asmData = gvData('ldg', [0, 8]);
    expect(mipsAt('ldg', LDG, MIPS_IDO, { ...own, asmData })).toBe('float ldg(void) {\n    return *(float *)&gv;\n}\n');
    expect(
      mipsAt('ldg', LDG, MIPS_IDO, { ...own, asmData, contextGlobals: globalsFromContext('extern float gv;', 'c') }),
    ).toBe('float ldg(void) {\n    return gv;\n}\n');
  });

  // A float only a load wrote is no return proof (`readFloatHome`): the bytes are also a discarded
  // volatile read in a void function.
  test('…and with no declaration, a float only loaded into $f0 leaves the return undecided', () => {
    expect(() => mipsAt('ldg', LDG, MIPS_IDO, { asmData: gvData('ldg', [0, 8]) })).toThrow(
      /whether it returns \$f0, v0 or nothing is not decided/,
    );
  });

  test('a float argument stored to an extern float global', () => {
    expect(mipsAt('stg', STG, MIPS_GCC, { ...voidProto('stg'), asmData: gvData('stg', [0, 8]) })).toBe(
      'void stg(float a0) {\n    *(float *)&gv = a0;\n}\n',
    );
  });

  // A `%lo` FLOAT LOAD OF A COMPILER'S LITERAL is the `fconst` its bytes spell (frontend/mips.ts
  // `rodataLiteral`). IDO 7.1's `float k(float a){ return a * 0.1f; }` loads the literal from an
  // anonymous `.rodata` entry by the section symbol (COMPILED, `-mips2 -O2 -G0`), and gcc 2.7.2's and
  // KMC's `double d(double a){ return a * 1.1; }` the double the same way.
  const K = '   0:\tlui\tat,0x0\n   4:\tlwc1\t$f4,0(at)\n   8:\tjr\tra\n   c:\tmul.s\t$f0,$f12,$f4\n';
  const D = '   0:\tlui\tat,0x0\n   4:\tldc1\t$f4,0(at)\n   8:\tjr\tra\n   c:\tmul.d\t$f0,$f12,$f4\n';
  const rodataOf = (fn: string, words: string | undefined, symbols: string[] = [], relocs: string[] = []) =>
    parseAsmData(
      words === undefined ? '' : `Contents of section .rodata:\n 0000 ${words}  ................\n`,
      'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
        '00000000 R_MIPS_HI16       .rodata\n00000004 R_MIPS_LO16       .rodata\n' +
        (relocs.length === 0
          ? ''
          : `RELOCATION RECORDS FOR [.rodata]:\nOFFSET   TYPE              VALUE\n${relocs.join('\n')}\n`),
      [
        'SYMBOL TABLE:',
        '00000000 l    d  .rodata\t00000010 .rodata',
        `00000000 g     F .text\t00000010 ${fn}`,
        ...symbols,
      ].join('\n'),
      true,
    );
  test('a float or double loaded from an anonymous .rodata entry is the literal its bytes spell', () => {
    const proto = (fn: string, t: 'float' | 'double') => ({ prototypes: { [fn]: { returns: t, params: [t] } } });
    expect(mipsAt('k', K, MIPS_IDO, { asmData: rodataOf('k', '3dcccccd 00000000') })).toBe(
      'float k(float a0) {\n    return a0 * 0.1f;\n}\n',
    );
    // gcc 2.7.2 and KMC build most singles with `mtc1`, and load the rest (-0.0f, the least
    // denormal) from `.rodata` too: `float k(float a){ return a * 1e-45f; }` (COMPILED)
    expect(mipsAt('k', K, MIPS_GCC, { asmData: rodataOf('k', '00000001') })).toBe(
      'float k(float a0) {\n    return a0 * 1e-45f;\n}\n',
    );
    for (const target of [MIPS_IDO, MIPS_GCC]) {
      expect(mipsAt('d', D, target, { ...proto('d', 'double'), asmData: rodataOf('d', '3ff19999 9999999a') })).toBe(
        'double d(double a0) {\n    return a0 * 1.1;\n}\n',
      );
      // every MIPS compiler here reads a denormal double literal back (`roundTripsDoubleLiterals`)
      expect(mipsAt('d', D, target, { ...proto('d', 'double'), asmData: rodataOf('d', '00000000 00000001') })).toBe(
        'double d(double a0) {\n    return a0 * 5e-324;\n}\n',
      );
    }
  });

  test('a literal load whose bytes or value spell no literal refuses, naming why', () => {
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: rodataOf('k', undefined) })).toThrow(
      /'lwc1' at 0x4 loads the read-only entry at \.rodata\+0x0, which lies in '\.rodata', whose bytes are not in the object data/,
    );
    expect(() =>
      mipsAt('k', K, MIPS_IDO, { asmData: rodataOf('k', '3dcccccd', [], ['00000000 R_MIPS_32         gx']) }),
    ).toThrow(/holds a relocation against 'gx'/);
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: rodataOf('k', '7fc00000') })).toThrow(
      /bits 0x7fc00000 are a NaN or an infinity/,
    );
  });

  // IDO 7.1 LISTS NO SYMBOL FOR A FILE-SCOPE STATIC: `static float s; float f(float a){ return s + a; }`
  // reads `s` by the `.bss` section symbol, and `static float s = 2.5f` by `.data`'s (COMPILED). That
  // load is the object's, so the literal reader leaves it to the memory path.
  test('a float loaded by a writable section symbol is no literal, and stays memory', () => {
    for (const [section, words] of [
      ['.bss', undefined],
      ['.data', '40200000'],
    ] as const) {
      const asmData = parseAsmData(
        words === undefined ? '' : `Contents of section ${section}:\n 0000 ${words}  ....\n`,
        'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
          `00000000 R_MIPS_HI16       ${section}\n00000004 R_MIPS_LO16       ${section}\n`,
        `SYMBOL TABLE:\n00000000 l    d  ${section}\t00000010 ${section}\n00000000 g     F .text\t00000010 k\n`,
        true,
      );
      expect(mipsAt('k', K, MIPS_IDO, { asmData })).toBe(
        `float k(float a0) {\n    return a0 * *(float *)&${section};\n}\n`,
      );
    }
  });

  // …nor does it list one for a file-scope `static const` table, which IDO reads by `.rodata`'s own
  // symbol as it does a literal (COMPILED): only another use of the entry tells them apart.
  // `static const float tbl[2]; void g(float a){ *(float *)&tbl[1] = a; }` stores `swc1
  // $f12,%lo(.rodata+4)`, and `w(tbl)` forms the table's address, `addiu a0,a0,%lo(.rodata)`.
  // Neither is placed by its offset, so any store or formed address in the section refuses.
  test('an anonymous .rodata entry the object writes, or reaches by an address, is an object and refuses', () => {
    // k's four words, then one more instruction at 0x10 another function holds, naming `.rodata`
    const withWord = (word: string, data = '') =>
      parseAsmData(
        `Contents of section .text:\n 0000 3c010000 c4240000 03e00008 46046002  ................\n 0010 ${word}  ....\n` +
          'Contents of section .rodata:\n 0000 3dcccccd 3fc00000  ........\n' +
          data,
        'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
          '00000000 R_MIPS_HI16       .rodata\n00000004 R_MIPS_LO16       .rodata\n00000010 R_MIPS_LO16       .rodata\n' +
          (data === ''
            ? ''
            : 'RELOCATION RECORDS FOR [.data]:\nOFFSET   TYPE              VALUE\n00000000 R_MIPS_32         .rodata\n'),
        'SYMBOL TABLE:\n00000000 l    d  .rodata\t00000010 .rodata\n00000000 g     F .text\t00000010 k\n',
        true,
      );
    const lifts = 'float k(float a0) {\n    return a0 * 0.1f;\n}\n';
    // swc1 $f12,0(at): the entry itself, written elsewhere
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: withWord('e42c0000') })).toThrow(
      /'lwc1' at 0x4 loads the read-only entry at \.rodata\+0x0, which is written by the 'swc1' at \.text\+0x10, so it is an object and not a literal/,
    );
    // addiu a0,a0,0: the address of the entry, or of an object starting there
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: withWord('24840000') })).toThrow(
      /may be reached through the address the instruction at \.text\+0x10 forms/,
    );
    // a pointer `.data` holds to it
    expect(() =>
      mipsAt('k', K, MIPS_IDO, {
        asmData: withWord('c4240004', 'Contents of section .data:\n 0000 00000000  ....\n'),
      }),
    ).toThrow(/may be reached through an address '\.data' holds/);
    // a store or an address at any other offset: an indexed store carries its index in the `%hi`
    // half (`addu at,at,t6; swc1 $f12,%lo(.rodata)(at)` for `((float *)tbl)[i] = v`), and an address
    // past the entry reaches back below it (`p = (float *)&tbl[2]; p[i] = a` with `i = -1`)
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: withWord('e42c0004') })).toThrow(
      /is written by the 'swc1' at \.text\+0x10, so it is an object and not a literal/,
    );
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: withWord('24840004') })).toThrow(
      /may be reached through the address the instruction at \.text\+0x10 forms/,
    );
    // a load elsewhere, of the entry or past it, only reads the bytes, and leaves the entry a literal
    for (const word of ['c4240000', 'c4240004']) {
      expect(mipsAt('k', K, MIPS_IDO, { asmData: withWord(word) })).toBe(lifts);
    }
  });

  // A NAMED SYMBOL OF THE SECTION forms an address in it as the section symbol does: `RO_B` placed
  // after the literal, `addiu a1,%lo(RO_B); swc1 $f12,-4(a1)`, writes the literal (hand-built:
  // compiled C reaches it only by writing below a `const` object), and so may a `.data` word holding
  // `RO_B`. A load of `RO_B` only reads, and leaves the literal.
  test('an address formed from a named symbol of the section may reach the entry, and refuses', () => {
    const withNamed = (word: string, data = '') =>
      parseAsmData(
        `Contents of section .text:\n 0000 3c010000 c4240000 03e00008 46046002  ................\n 0010 ${word}  ....\n` +
          'Contents of section .rodata:\n 0000 3dcccccd 3f800000  ........\n' +
          data,
        'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
          '00000000 R_MIPS_HI16       .rodata\n00000004 R_MIPS_LO16       .rodata\n00000010 R_MIPS_LO16       RO_B\n' +
          (data === ''
            ? ''
            : 'RELOCATION RECORDS FOR [.data]:\nOFFSET   TYPE              VALUE\n00000000 R_MIPS_32         RO_B\n'),
        'SYMBOL TABLE:\n00000000 l    d  .rodata\t00000010 .rodata\n00000004 g     O .rodata\t00000004 RO_B\n' +
          '00000000 g     F .text\t00000010 k\n',
        true,
      );
    // addiu a1,a1,0 (%lo(RO_B)), which `swc1 $f12,-4(a1)` may write through
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: withNamed('24a50000') })).toThrow(
      /may be reached through the address the instruction at \.text\+0x10 forms, so it is an object and not a literal/,
    );
    // swc1 $f12,0(at) (%lo(RO_B)): a store into the section
    expect(() => mipsAt('k', K, MIPS_IDO, { asmData: withNamed('e42c0000') })).toThrow(
      /is written by the 'swc1' at \.text\+0x10/,
    );
    expect(() =>
      mipsAt('k', K, MIPS_IDO, {
        asmData: withNamed('c4240000', 'Contents of section .data:\n 0000 00000000  ....\n'),
      }),
    ).toThrow(/may be reached through an address '\.data' holds/);
    // a relocation in a section no table places is no debug record: `.init` code, a `.mydata` word,
    // and a section whose name only begins like a debug section's (`.notes`, `.lineinfo`); a debug
    // section's own record (gcc 2.7.2's `-g` `.debug` and `.line`) addresses nothing the program runs
    const named = (sec: string, type: string) =>
      parseAsmData(
        'Contents of section .text:\n 0000 3c010000 c4240000 03e00008 46046002  ................\n' +
          `Contents of section .rodata:\n 0000 3dcccccd 3f800000  ........\nContents of section ${sec}:\n 0000 24a50000  ....\n`,
        'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
          '00000000 R_MIPS_HI16       .rodata\n00000004 R_MIPS_LO16       .rodata\n' +
          `RELOCATION RECORDS FOR [${sec}]:\nOFFSET   TYPE              VALUE\n00000000 ${type.padEnd(17)} RO_B\n`,
        'SYMBOL TABLE:\n00000000 l    d  .rodata\t00000010 .rodata\n00000004 g     O .rodata\t00000004 RO_B\n' +
          '00000000 g     F .text\t00000010 k\n',
        true,
      );
    for (const [sec, type] of [
      ['.init', 'R_MIPS_LO16'],
      ['.mydata', 'R_MIPS_32'],
      ['.notes', 'R_MIPS_32'],
      ['.lineinfo', 'R_MIPS_32'],
    ]) {
      expect(() => mipsAt('k', K, MIPS_IDO, { asmData: named(sec, type) })).toThrow(
        new RegExp(`is named by a '${type}' relocation in '\\${sec}' this reader does not place`),
      );
    }
    for (const sec of ['.debug', '.line', '.debug_info']) {
      expect(mipsAt('k', K, MIPS_IDO, { asmData: named(sec, 'R_MIPS_32') })).toBe(
        'float k(float a0) {\n    return a0 * 0.1f;\n}\n',
      );
    }
    expect(mipsAt('k', K, MIPS_IDO, { asmData: withNamed('c4240000') })).toBe(
      'float k(float a0) {\n    return a0 * 0.1f;\n}\n',
    );
  });

  // A DOUBLE MOVED AS ITS TWO WORDS: at `-mips1`, IDO 7.1, gcc 2.7.2 and KMC load a double literal
  // with two `lwc1`, the high word into the pair's odd register (COMPILED, `double f(double a){
  // return a * 57.29577951308232; }`), as Mario Party 3's gcc does at its own flags
  // (func_8008DDDC_8E9DC). The pair is read once, as the double, where both halves name one entry.
  test('a double loaded as two words of one entry is the double literal', () => {
    const W2 = (high: string, low: string) =>
      `   0:\tlui\tat,0x0\n   4:\tlwc1\t$f5,${high}(at)\n   8:\tlwc1\t$f4,${low}(at)\n   c:\tjr\tra\n  10:\tmul.d\t$f0,$f12,$f4\n`;
    const data = (symbols = '') =>
      parseAsmData(
        'Contents of section .rodata:\n 0000 404ca5dc 1a63c1f8  ........\n',
        'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
          '00000000 R_MIPS_HI16       .rodata\n00000004 R_MIPS_LO16       .rodata\n00000008 R_MIPS_LO16       .rodata\n',
        `SYMBOL TABLE:\n00000000 l    d  .rodata\t00000010 .rodata\n00000000 g     F .text\t00000014 d\n${symbols}`,
        true,
      );
    const proto = { prototypes: { d: { returns: 'double', params: ['double'] } } };
    for (const target of [MIPS_IDO, MIPS_GCC]) {
      expect(mipsAt('d', W2('0', '4'), target, { ...proto, asmData: data() })).toBe(
        'double d(double a0) {\n    return a0 * 57.29577951308232;\n}\n',
      );
    }
    // the low word loaded first, into the even register, is the same pair
    const lowFirst = W2('0', '4')
      .replace('lwc1\t$f5,0(at)', 'lwc1\t$f4,4(at)')
      .replace('lwc1\t$f4,4(at)\n   c', 'lwc1\t$f5,0(at)\n   c');
    expect(mipsAt('d', lowFirst, MIPS_GCC, { ...proto, asmData: data() })).toBe(
      'double d(double a0) {\n    return a0 * 57.29577951308232;\n}\n',
    );
    // a pair under a named object is no literal, and refuses as one word into an odd register does
    expect(() =>
      mipsAt('d', W2('0', '4'), MIPS_GCC, { ...proto, asmData: data('00000000 g     O .rodata\t00000008 gk\n') }),
    ).toThrow(
      /'lwc1' at 0x8 and the 'lwc1' beside it load the two words of a double at '\.rodata', which is no literal/,
    );
  });

  // A NAMED OBJECT AT THE ADDRESS IS THE SOURCE'S, NOT A LITERAL: gcc 2.7.2 reads a global
  // `const float gk` through a `.rodata` relocation the symbol `gk` covers (COMPILED). Such a load,
  // one in a function that stores through the same symbol, and a Splat name no table places keep the
  // literal refusal.
  test('a float loaded from .rodata under a named symbol, or from a symbol no table places, refuses', () => {
    const refusal = /'lwc1' at 0x4 loads a float from the section '\.rodata': it may be a compiler's float literal/;
    for (const symbol of ['00000000 g     O .rodata\t00000004 gk', '00000000 l     O .rodata\t00000000 lbl']) {
      expect(() => mipsAt('k', K, MIPS_IDO, { asmData: rodataOf('k', '3dcccccd', [symbol]) })).toThrow(refusal);
    }
    const stores = K.replace('   8:\tjr\tra\n', '   8:\tsw\tzero,0(at)\n   c:\tjr\tra\n').replace(
      '   c:\tmul.s',
      '  10:\tmul.s',
    );
    const storeData = parseAsmData(
      'Contents of section .rodata:\n 0000 3dcccccd  ....\n',
      'RELOCATION RECORDS FOR [.text]:\nOFFSET   TYPE              VALUE\n' +
        '00000000 R_MIPS_HI16       .rodata\n00000004 R_MIPS_LO16       .rodata\n00000008 R_MIPS_LO16       .rodata\n',
      'SYMBOL TABLE:\n00000000 l    d  .rodata\t00000010 .rodata\n00000000 g     F .text\t00000014 k\n',
      true,
    );
    expect(() => mipsAt('k', stores, MIPS_IDO, { asmData: storeData })).toThrow(/'lwc1' at 0x4 loads a float from/);
    const lit = splat('kl', [
      'lui         $at, %hi(D_80001000)',
      'lwc1        $ft0, %lo(D_80001000)($at)',
      'jr          $ra',
      'mul.s       $fv0, $fa0, $ft0',
    ]);
    expect(() => decompile('kl', lit, MIPS_IDO)).toThrow(
      /loads a float from 'D_80001000', which no symbol table places in a section/,
    );
  });

  // …and so does one through the symbol's address an `addiu %lo` completed first, IDO's spelling
  // where it keeps the address (`lui v0,%hi(g); addiu v0,v0,%lo(g); lwc1 $f4,0(v0)`), while an
  // extern read that way lifts.
  test('a float load through an addiu-completed address asks the same of its symbol', () => {
    const body = (sym: string) =>
      splat(sym, [
        `lui         $v0, %hi(${sym === 'ka' ? 'D_80001000' : 'gx'})`,
        `addiu       $v0, $v0, %lo(${sym === 'ka' ? 'D_80001000' : 'gx'})`,
        'lwc1        $ft0, 4($v0)',
        'jr          $ra',
        'mul.s       $fv0, $fa0, $ft0',
      ]);
    expect(() => decompile('ka', body('ka'), MIPS_IDO)).toThrow(
      /'lwc1' at 0x80000008 loads a float from 'D_80001000', which no symbol table places in a section/,
    );
    const asmData = parseAsmData('', '', 'SYMBOL TABLE:\n00000000       O *UND*\t00000004 gx\n', true);
    expect(
      decompile('kx', body('kx'), MIPS_IDO, { asmData, ownContextProto: { returns: 'float', params: ['float'] } })
        .source,
    ).toContain('((float *)&gx)[1]');
  });

  // …while a STORE to the same kind of name lifts: a word the function writes is no literal.
  test('a float stored through a %lo of a Splat name lifts: a store is never a literal', () => {
    const st = splat('sl', [
      'lui         $at, %hi(D_80001000)',
      'jr          $ra',
      'swc1        $fa0, %lo(D_80001000)($at)',
    ]);
    expect(decompile('sl', st, MIPS_IDO, voidProto('sl')).source).toBe(
      'void sl(float a0) {\n    *(float *)&D_80001000 = a0;\n}\n',
    );
  });

  // A FLOAT IN A FRAME SLOT declines, as on PowerPC. IDO 7.1 -O2 stores the unused arguments of
  // `int dm(float a, float b){ float c = a * b; return 2; }` into their home words.
  test('a float stored to a frame slot refuses', () => {
    const dm = '   0:\tswc1\t$f12,0(sp)\n   4:\tswc1\t$f14,4(sp)\n   8:\tjr\tra\n   c:\tli\tv0,2\n';
    expect(() => mipsAt('dm', dm, MIPS_IDO)).toThrow(
      /'swc1' at 0x0 moves a float through the frame slot '0\(sp\)', and a float in a frame slot is not modelled/,
    );
  });

  // A CALLEE-SAVED FPR SAVE is not a float local, and states no precision: af's
  // Skin_Matrix_MulMatrix (IDO 7.1, single precision, no call) opens `sdc1 $f22,16(sp); sdc1
  // $f20,8(sp)`. Counted as a double, it would read as "both precisions". It is read as that save,
  // restored by its `ldc1` (frontend/mips.ts `emitFpMemory`), and emits nothing.
  test('a prologue save of a callee-saved FPR is a save, not a float local nor a double', () => {
    const save =
      '   0:\taddiu\tsp,sp,-16\n   4:\tsdc1\t$f20,8(sp)\n   8:\tlwc1\t$f20,0(a0)\n   c:\tswc1\t$f20,0(a1)\n' +
      '  10:\tldc1\t$f20,8(sp)\n  14:\tjr\tra\n  18:\taddiu\tsp,sp,16\n';
    expect(mipsAt('sv', save, MIPS_IDO, voidProto('sv'))).toBe('void sv(float *a0, float *a1) {\n    *a1 = *a0;\n}\n');
    // a save the body names first is no save: the spill keeps the frame-slot refusal
    const named = save.replace(
      '   4:\tsdc1\t$f20,8(sp)\n   8:\tlwc1\t$f20,0(a0)\n',
      '   4:\tlwc1\t$f20,0(a0)\n   8:\tsdc1\t$f20,8(sp)\n',
    );
    expect(() => mipsAt('sv', named, MIPS_IDO, voidProto('sv'))).toThrow(/a float in a frame slot is not modelled/);
  });

  // A FLOAT LOAD OR STORE BESIDE AN UNDECLARED CALL refuses (frontend/call-plan.ts `lower`): IDO
  // 7.1's `void ca(float *p){ g(*p); }` loads the argument in the `jal`'s delay slot, and `void
  // cr(float *p){ *p = gf(); }` stores gf's `$f0` after it. Lifted, the first would drop the argument
  // and the second would store a minted `$f0`. Declared, both lift (`fpu-call.test.ts`).
  test('a float loaded as a call argument, or stored from a call result, refuses where the callee is undeclared', () => {
    const ca =
      '   0:\taddiu\tsp,sp,-24\n   4:\tsw\tra,20(sp)\n   8:\tjal\t0 <ca>\n   c:\tlwc1\t$f12,0(a0)\n' +
      '  10:\tlw\tra,20(sp)\n  14:\taddiu\tsp,sp,24\n  18:\tjr\tra\n  1c:\tnop\n';
    const caData = { asmData: relocData('ca', [[8, 'R_MIPS_26', 'g']]) };
    expect(() => mipsAt('ca', ca, MIPS_IDO, { ...voidProto('ca'), ...caData })).toThrow(
      /\$f12 may hold a float argument of 'g', which nothing declares/,
    );
    const cr =
      '   0:\taddiu\tsp,sp,-24\n   4:\tsw\ts0,16(sp)\n   8:\tsw\tra,20(sp)\n   c:\tjal\t0 <cr>\n' +
      '  10:\tmove\ts0,a0\n  14:\tswc1\t$f0,0(s0)\n  18:\tlw\tra,20(sp)\n  1c:\tlw\ts0,16(sp)\n' +
      '  20:\tjr\tra\n  24:\taddiu\tsp,sp,24\n';
    const crData = { asmData: relocData('cr', [[0xc, 'R_MIPS_26', 'gf']]) };
    expect(() => mipsAt('cr', cr, MIPS_GCC, { ...voidProto('cr'), ...crData })).toThrow(
      /\$f12 may hold a float argument of 'gf'/,
    );
  });

  // AN INTEGER WORD THROUGH FP MEMORY (frontend/mips.ts `wordMoves`): KMC and gcc 2.7.2 compile
  //   void cv(float *p, int *q){ *p = (float)*q; }      void tw(int *p, float *q){ *p = (int)*q; }
  //   void dcv(double *p, int *q){ *p = (double)*q; }   void dtw(int *p, double *q){ *p = (int)*q; }
  // to an `lwc1` the `cvt.s.w`/`cvt.d.w` reads and a `swc1` of what `trunc.w` left: the word moved
  // is the integer access, and neither its load nor its store states a precision (`dcv` and `dtw`
  // compute in double alone). The listings are both compilers' at -O2.
  test.each<[string, string, string]>([
    [
      'cv',
      '   0:\tlwc1\t$f0,0(a1)\n   4:\tcvt.s.w\t$f0,$f0\n   8:\tjr\tra\n   c:\tswc1\t$f0,0(a0)\n',
      'void cv(float *a0, s32 *a1) {\n    *a0 = (float)*a1;\n}\n',
    ],
    [
      'tw',
      '   0:\tlwc1\t$f0,0(a1)\n   4:\ttrunc.w.s\t$f2,$f0\n   8:\tjr\tra\n   c:\tswc1\t$f2,0(a0)\n',
      'void tw(s32 *a0, float *a1) {\n    *a0 = (s32)*a1;\n}\n',
    ],
    [
      'dcv',
      '   0:\tlwc1\t$f0,0(a1)\n   4:\tcvt.d.w\t$f0,$f0\n   8:\tjr\tra\n   c:\tsdc1\t$f0,0(a0)\n',
      'void dcv(double *a0, s32 *a1) {\n    *a0 = (double)*a1;\n}\n',
    ],
    [
      'dtw',
      '   0:\tldc1\t$f0,0(a1)\n   4:\ttrunc.w.d\t$f2,$f0\n   8:\tjr\tra\n   c:\tswc1\t$f2,0(a0)\n',
      'void dtw(s32 *a0, double *a1) {\n    *a0 = (s32)*a1;\n}\n',
    ],
  ])('%s: an integer word loaded by lwc1 or stored by swc1 is the integer access', (sym, body, want) => {
    for (const [, target] of KMC_GCC) {
      expect(mipsAt(sym, body, target, voidProto(sym))).toBe(want);
    }
  });

  // …and only that: a float loaded by `lwc1` and moved out by `mfc1` is a float's bits, which refuse,
  // and so does a word the next reader takes as a float.
  test("a float's bits moved out after an lwc1, or a loaded word read as a float, still refuse", () => {
    const bits = '   0:\tlwc1\t$f0,0(a0)\n   4:\tmfc1\tv0,$f0\n   8:\tjr\tra\n   c:\tnop\n';
    expect(() => mipsAt('bits', bits, MIPS_GCC)).toThrow(/reads \$f0 as an integer word, and it holds a float/);
    const both =
      '   0:\tlwc1\t$f0,0(a1)\n   4:\tcvt.s.w\t$f2,$f0\n   8:\tadd.s\t$f2,$f2,$f0\n   c:\tjr\tra\n' +
      '  10:\tswc1\t$f2,0(a0)\n';
    expect(() => mipsAt('both', both, MIPS_GCC, voidProto('both'))).toThrow(
      /reads \$f0 as a float, and it holds an integer word/,
    );
  });

  // A DISCARDED VOLATILE FLOAT READ is qualified on its float pointee: gcc 2.7.2 compiles
  // `int vr(volatile float *p){ *p; return 3; }` to `lwc1 $f0,0(a0); jr ra; li v0,3`, and the read
  // is `*(volatile float *)a0`, not cast through a `volatile s32 *` first.
  test('a discarded volatile float read casts to volatile float * alone', () => {
    const vr = '   0:\tlwc1\t$f0,0(a0)\n   4:\tjr\tra\n   8:\tli\tv0,3\n';
    expect(mipsAt('vr', vr, TOOLCHAIN_TARGETS['gcc2.7.2'].description)).toBe(
      's32 vr(float *a0) {\n    *(volatile float *)a0;\n    return 3;\n}\n',
    );
  });

  // THE LITERAL GATE READS THE ADDRESS, not its spelling (frontend/fpu.ts `refuseFloatLiteralReads`). A
  // compiler reads a literal at a CONSTANT address and never indexes one, so `static const float
  // tbl[4]` (`l O .rodata`) read `tbl[i]` lifts however the index reaches the address: IDO adds it
  // between the halves (`lui at,%hi(tbl); addu at,at,a0; lwc1 $f4,%lo(tbl)(at)`), KMC and gcc after
  // an `addiu %lo` completed it.
  const sectioned = (sym: string, relocs: [number, string, string][], symbols: string[]) =>
    parseAsmData(
      '',
      ['RELOCATION RECORDS FOR [.text]:', 'OFFSET   TYPE              VALUE']
        .concat(relocs.map(([o, t, r]) => `${o.toString(16).padStart(8, '0')} ${t.padEnd(18)}${r}`))
        .join('\n'),
      [
        'SYMBOL TABLE:',
        '00000000 l    d  .text\t00000040 .text',
        '00000000 l    d  .rodata\t00000020 .rodata',
        `00000000 g     F .text\t00000040 ${sym}`,
        ...symbols,
      ].join('\n'),
      true,
    );
  const TBL = '00000000 l     O .rodata\t00000010 tbl';
  test('a float read from a read-only table at a runtime index lifts, the index between the halves or after', () => {
    const between =
      '   0:\tsll\ta0,a0,0x2\n   4:\tlui\tat,0x0\n   8:\taddu\tat,at,a0\n   c:\tlwc1\t$f4,0(at)\n' +
      '  10:\tjr\tra\n  14:\tswc1\t$f4,0(a1)\n';
    const after =
      '   0:\tsll\ta0,a0,0x2\n   4:\tlui\tv0,0x0\n   8:\taddiu\tv0,v0,0\n   c:\taddu\tv0,v0,a0\n' +
      '  10:\tlwc1\t$f4,0(v0)\n  14:\tjr\tra\n  18:\tswc1\t$f4,0(a1)\n';
    const want = 'void tb(s32 a0, float *a1) {\n    *a1 = ((float *)&tbl)[a0];\n}\n';
    for (const [body, lo] of [
      [between, 0xc],
      [after, 8],
    ] as const) {
      const asmData = sectioned(
        'tb',
        [
          [4, 'R_MIPS_HI16', 'tbl'],
          [lo, 'R_MIPS_LO16', 'tbl'],
        ],
        [TBL],
      );
      expect(mipsAt('tb', body, MIPS_IDO, { ...voidProto('tb'), asmData })).toBe(want);
    }
  });

  // …while a CONSTANT address into `.rodata` refuses however it is reached, a constant added after
  // the `addiu %lo` included (`((float *)&.rodata)[2]` would not compile, and may be a literal), and
  // an indexed table only the `.rodata` section symbol names refuses too: KMC's
  // `const float ct[8]` read `ct[i]` (`addiu v0,v0,%lo(.rodata); addu v1,a1,v0`), which no C name spells.
  test('a constant address into .rodata past an addiu, or an index off the section symbol, refuses', () => {
    const rodata = sectioned(
      'tc',
      [
        [0, 'R_MIPS_HI16', '.rodata'],
        [4, 'R_MIPS_LO16', '.rodata'],
      ],
      [],
    );
    const constant =
      '   0:\tlui\tv0,0x0\n   4:\taddiu\tv0,v0,0\n   8:\taddiu\tv1,v0,8\n   c:\tlwc1\t$f0,0(v1)\n' +
      '  10:\tjr\tra\n  14:\tswc1\t$f0,0(a0)\n';
    expect(() => mipsAt('tc', constant, MIPS_GCC, { ...voidProto('tc'), asmData: rodata })).toThrow(
      /'lwc1' at 0xc loads a float from the section '\.rodata': it may be a compiler's float literal/,
    );
    const indexed =
      '   0:\tlui\tv0,0x0\n   4:\taddiu\tv0,v0,0\n   8:\tsll\ta1,a1,0x2\n   c:\taddu\tv1,a1,v0\n' +
      '  10:\tlwc1\t$f0,0(v1)\n  14:\tjr\tra\n  18:\tswc1\t$f0,0(a0)\n';
    expect(() => mipsAt('tc', indexed, MIPS_GCC, { ...voidProto('tc'), asmData: rodata })).toThrow(
      /'lwc1' at 0x10 loads a float from the section '\.rodata' at a runtime index/,
    );
  });

  // …and a LOOP CARRIES THE ADDRESS IN A BLOCK PARAMETER, which the gate reads once every block is
  // filled, back edge included: one the loop does not step is the constant address (refuses), one it
  // steps walks the table (a named table lifts; the section symbol's refuses as indexed).
  test('a float read in a loop through a carried .rodata address is gated on what the loop carries', () => {
    const loop = (step: boolean) =>
      '   0:\tlui\tv1,0x0\n   4:\taddiu\tv1,v1,0\n   8:\tmtc1\tzero,$f0\n   c:\tlwc1\t$f4,0(v1)\n' +
      `  10:\taddiu\ta0,a0,-1\n  14:\taddiu\t${step ? 'v1,v1,4' : 'a1,a1,4'}\n  18:\tbnez\ta0,c <lp+0xc>\n` +
      '  1c:\tadd.s\t$f0,$f0,$f4\n  20:\tjr\tra\n  24:\tnop\n';
    const at = (sym: string, symbols: string[]) =>
      sectioned(
        'lp',
        [
          [0, 'R_MIPS_HI16', sym],
          [4, 'R_MIPS_LO16', sym],
        ],
        symbols,
      );
    const proto = { prototypes: { lp: { returns: 'float' as const } } };
    expect(() => mipsAt('lp', loop(false), MIPS_GCC, { ...proto, asmData: at('tbl', [TBL]) })).toThrow(
      /'lwc1' at 0xc loads a float from 'tbl' in '\.rodata': it may be a compiler's float literal/,
    );
    expect(mipsAt('lp', loop(true), MIPS_GCC, { ...proto, asmData: at('tbl', [TBL]) })).toContain('v0 = *v1;');
    expect(() => mipsAt('lp', loop(true), MIPS_GCC, { ...proto, asmData: at('.rodata', []) })).toThrow(
      /'lwc1' at 0xc loads a float from the section '\.rodata' at a runtime index/,
    );
  });

  // A WORD STORED FROM THE FPU IS ONLY WHAT `trunc.w` LEFT (`wordMoves`, the list the precision
  // reads too): a word `mtc1` moved in and `swc1` stored is a float argument o32 passed in a GPR,
  // `void sp4(float *p, float x){ *p = x; }`, which is not modelled, and refuses.
  test('an swc1 of a word mtc1 moved in refuses', () => {
    const sp4 = '   0:\tmtc1\ta1,$f4\n   4:\tjr\tra\n   8:\tswc1\t$f4,0(a0)\n';
    expect(() => mipsAt('sp4', sp4, MIPS_GCC, voidProto('sp4'))).toThrow(
      /'swc1' stores an FPU register that holds unk32, not a f32/,
    );
  });

  // A FLOAT ARGUMENT THE DECLARATION PASSES IN A GPR (frontend/fpu.ts `refuseFloatArgumentOutsideFpu`):
  // gcc 2.7.2 and KMC compile `void r5(Obj *o, float v){ o->x = v; o->y = o->z; }` to a plain `sw`
  // of `v` beside the copy's `lwc1`/`swc1`, which no FPU check sees, and refuses in a function that
  // names the FPU; the FPU-free `*p = x` stays the integer store it lifted as before.
  test('a declared float argument in a GPR refuses beside FP memory, and lifts in an FPU-free function', () => {
    const r5 = '   0:\tlwc1\t$f0,8(a0)\n   4:\tsw\ta1,0(a0)\n   8:\tjr\tra\n   c:\tswc1\t$f0,4(a0)\n';
    const declared = (sym: string) => ({
      prototypes: { [sym]: { params: ['float *', 'float'], returns: 'void' } },
    });
    for (const [, target] of KMC_GCC) {
      expect(() => mipsAt('r5', r5, target, declared('r5'))).toThrow(
        /declaration passes the floating-point argument 2 \('float'\) outside the FPU's argument registers/,
      );
      const st = '   0:\tjr\tra\n   4:\tsw\ta1,0(a0)\n';
      expect(() => mipsAt('st', st, target, declared('st'))).not.toThrow();
    }
  });

  // AN INTEGER WORD THROUGH A FRAME SLOT is the integer access an `lw` would have been: KMC and gcc
  // 2.7.2 compile `float sa5(int a, int b, int c, int d, int e){ return (float)e; }` to
  // `lwc1 $f0,16(sp); jr ra; cvt.s.w $f0,$f0`, the fifth argument's stack word, not a float in a
  // frame slot.
  test('an lwc1 of an incoming stack word converted by cvt.s.w reads the stack argument', () => {
    const sa5 = '   0:\tlwc1\t$f0,16(sp)\n   4:\tjr\tra\n   8:\tcvt.s.w\t$f0,$f0\n';
    const proto = { prototypes: { sa5: { params: ['s32', 's32', 's32', 's32', 's32'], returns: 'float' } } };
    for (const [, target] of KMC_GCC) {
      expect(mipsAt('sa5', sa5, target, proto as never)).toContain('return (float)a4;');
    }
  });

  // A WORD LOAD'S CONVERSION IN THE DELAY SLOT: KMC and gcc 2.7.2 compile
  // `float r5(int *p){ return (float)p[1]; }` to `lwc1 $f0,4(a0); jr ra; cvt.s.w $f0,$f0`; the slot
  // runs before the return lands, so the load is the integer word it converts.
  test('an lwc1 whose cvt.s.w sits in the return delay slot loads the integer word', () => {
    const r5 = '   0:\tlwc1\t$f0,4(a0)\n   4:\tjr\tra\n   8:\tcvt.s.w\t$f0,$f0\n';
    for (const [, target] of KMC_GCC) {
      expect(mipsAt('r5', r5, target, { prototypes: { r5: { returns: 'float' } } } as never)).toContain(
        'return (float)a0[1];',
      );
    }
  });
});
