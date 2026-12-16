// The floating-point registers a call reads, returns in, destroys and preserves, for a callee whose
// declaration states them (frontend/call-plan.ts `lower`, proto.ts `fpuCallArgs`): a float argument
// in its declared home, a float return defining the FPU's return register, every caller-saved FPR
// destroyed (`clobberedByCall`), and a callee-saved FPR kept across the call, its prologue save read
// as a save by the save model the general registers use (frontend/ppc.ts and frontend/mips.ts
// `saveInto`). And the shapes that must still refuse: a call whose declaration does not state its
// FPRs, with a float that may be its argument (lifted, pikmin's `act__17TaiRotatingActionFR4Teki`
// drops the float it loads into f1), and a read of the FPU's return register past such a call
// (lifted, `*p = gf(1)` stores a minted float parameter). Every listing is the compiler's own, at the
// synthetic tier's flags, renumbered from 0, save those marked hand asm. Toolchain-free.
import { describe, expect, test } from 'vitest';

import { parseAsmData } from '../src/frontend/asmdata';
import { refuseCallsToItselfOutOfOrder } from '../src/frontend/call-arity';
import { decompile } from '../src/pipeline';
import type { FnProto } from '../src/proto';
import { MIPS_GCC, MIPS_IDO, PPC_MWCC, type TargetDescription } from '../src/target';
import { run } from './float-interp';

/** A PowerPC listing from its instructions: a `bl SYM` gets its `R_PPC_REL24`. */
const ppcBody = (sym: string, lines: string[]) =>
  lines
    .map((l, i) => {
      const at = (i * 4).toString(16);
      const call = /^bl (\w+)$/.exec(l);
      return call
        ? `${at.padStart(4)}:\tbl      ${at} <${sym}+0x${at}>\n\t\t\t${at}: R_PPC_REL24\t${call[1]}\n`
        : `${at.padStart(4)}:\t${l.replace(/^(\S+) /, (_m, mn: string) => mn.padEnd(8))}\n`;
    })
    .join('');
const objdump = (sym: string, body: string) => `00000000 <${sym}>:\n${body}`;
/** A MIPS listing from its instructions, and the object data relocating each `jal SYM`. */
const mipsBody = (sym: string, lines: string[]) => {
  const relocs: string[] = [];
  const text = lines
    .map((l, i) => {
      const at = i * 4;
      const call = /^jal (\w+)$/.exec(l);
      if (call) {
        relocs.push(`${at.toString(16).padStart(8, '0')} ${'R_MIPS_26'.padEnd(18)}${call[1]}`);
        return `${at.toString(16).padStart(4)}:\tjal\t0 <${sym}>\n`;
      }
      return `${at.toString(16).padStart(4)}:\t${l.replace(' ', '\t')}\n`;
    })
    .join('');
  const callees = [...new Set(lines.flatMap((l) => /^jal (\w+)$/.exec(l)?.[1] ?? []))];
  const asmData = parseAsmData(
    '',
    ['RELOCATION RECORDS FOR [.text]:', 'OFFSET   TYPE              VALUE', ...relocs].join('\n'),
    [
      'SYMBOL TABLE:',
      '00000000 l    d  .text\t00000040 .text',
      `00000000 g     F .text\t00000040 ${sym}`,
      ...callees.map((r) => `00000000       O *UND*\t00000004 ${r}`),
    ].join('\n'),
    true,
  );
  return { text, asmData };
};
const lift = (sym: string, body: string, target: TargetDescription, prototypes: Record<string, FnProto>) =>
  decompile(sym, objdump(sym, body), target, { prototypes }).source;
const liftMips = (sym: string, lines: string[], target: TargetDescription, prototypes: Record<string, FnProto>) => {
  const { text, asmData } = mipsBody(sym, lines);
  return decompile(sym, objdump(sym, text), target, { prototypes, asmData }).source;
};

// mwcc 2.4.2, `-O4,p -fp hard`:
//   void g(float); float gf(int); float h(float, int, float);
//   void fcdarg(float *p){ g(p[2]); }
//   void fcdret(float *p){ *p = gf(1); }
//   float fckeep(float a){ return a * gf(3); }
//   float fcmix(int i, float a, float b){ return h(a + b, i, a); }
const FCDARG = ppcBody('fcdarg', [
  'stwu r1,-16(r1)',
  'mflr r0',
  'stw r0,20(r1)',
  'lfs f1,8(r3)',
  'bl g',
  'lwz r0,20(r1)',
  'mtlr r0',
  'addi r1,r1,16',
  'blr',
]);
const FCDRET = ppcBody('fcdret', [
  'stwu r1,-16(r1)',
  'mflr r0',
  'stw r0,20(r1)',
  'stw r31,12(r1)',
  'mr r31,r3',
  'li r3,1',
  'bl gf',
  'stfs f1,0(r31)',
  'lwz r0,20(r1)',
  'lwz r31,12(r1)',
  'mtlr r0',
  'addi r1,r1,16',
  'blr',
]);
const FCKEEP = ppcBody('fckeep', [
  'stwu r1,-32(r1)',
  'mflr r0',
  'stw r0,36(r1)',
  'stfd f31,16(r1)',
  'psq_st f31,24(r1),0,0',
  'fmr f31,f1',
  'li r3,3',
  'bl gf',
  'fmuls f1,f31,f1',
  'psq_l f31,24(r1),0,0',
  'lwz r0,36(r1)',
  'lfd f31,16(r1)',
  'mtlr r0',
  'addi r1,r1,32',
  'blr',
]);
const FCMIX = ppcBody('fcmix', [
  'stwu r1,-16(r1)',
  'mflr r0',
  'fmr f0,f1',
  'stw r0,20(r1)',
  'fadds f1,f0,f2',
  'fmr f2,f0',
  'bl h',
  'lwz r0,20(r1)',
  'mtlr r0',
  'addi r1,r1,16',
  'blr',
]);
// each function's own declaration too, as a context states it: without one, PowerPC's return home is
// undecided and its r3, which the float-returning call destroyed, is read and refuses
const PROTOS: Record<string, FnProto> = {
  g: { params: ['float'], returnsVoid: true },
  gf: { params: ['int'], returns: 'float' },
  h: { params: ['float', 'int', 'float'], returns: 'float' },
  fckeep: { params: ['float'], returns: 'float' },
  fcmix: { params: ['int', 'float', 'float'], returns: 'float' },
};
const own = (sym: string, p: FnProto) => ({ ...PROTOS, [sym]: p });

describe('PowerPC: a declared callee states the FPRs its call reads and returns in', () => {
  test('a float argument is read from its declared home', () => {
    expect(lift('fcdarg', FCDARG, PPC_MWCC, own('fcdarg', { params: ['float *'], returnsVoid: true }))).toBe(
      'void fcdarg(float *a0) {\n    g(a0[2]);\n}\n',
    );
  });

  test('a float return defines f1, and a store of it is the call', () => {
    expect(lift('fcdret', FCDRET, PPC_MWCC, own('fcdret', { params: ['float *'], returnsVoid: true }))).toBe(
      'void fcdret(float *a0) {\n    *a0 = gf(1);\n}\n',
    );
  });

  // f1 and f2 by float index, r3 by integer index: the EABI counts them apart
  test('floats and words interleave in the declared order', () => {
    expect(lift('fcmix', FCMIX, PPC_MWCC, PROTOS)).toBe(
      'float fcmix(int a0, float a1, float a2) {\n    return h(a1 + a2, a0, a1);\n}\n',
    );
  });

  test('a value kept in callee-saved f31 is read back across the call', () => {
    expect(lift('fckeep', FCKEEP, PPC_MWCC, PROTOS)).toBe('float fckeep(float a0) {\n    return a0 * gf(3);\n}\n');
  });

  // the double return puts the function in both precisions, and `fmuls` over it is a single op on a
  // double, which rounds once where C rounds twice (hand asm: mwcc rounds it with `frsp` first)
  test('a double return a single op reads refuses', () => {
    expect(() => lift('fckeep', FCKEEP, PPC_MWCC, { ...PROTOS, gf: { params: ['int'], returns: 'double' } })).toThrow(
      /'fmuls' at 0x20 computes in single precision on a f64/,
    );
  });

  test('a long double parameter has no home and refuses', () => {
    expect(() =>
      lift('fcdarg', FCDARG, PPC_MWCC, { ...PROTOS, g: { params: ['long double'], returnsVoid: true } }),
    ).toThrow(/declared 'long double', which has no floating-point home here/);
  });
});

// A CALLEE OF THE OTHER PRECISION PUTS A FUNCTION IN BOTH (frontend/call-plan.ts `fpuPrecisions`,
// frontend/fpu.ts `callFpAccess`): its declaration states the precisions the call reads its float
// arguments and returns its float in, as an instruction does. mwcc 2.4.2 and gcc 2.7.2, under
// `void g(double); double gd(double); float gf(float); float gf2(void); double gd2(void);`:
//   void s1(float *p){ g(*p); }
//   void s5(float *p, float *q){ *q = gd(*p); }
//   void s6(double *p){ *p = gf(*p); }
//   void s17(float *p, double *q){ *p = gf2(); *q = gd2(); }
describe('a declared callee of the other precision types the function value by value', () => {
  const CALLEES: Record<string, FnProto> = {
    g: { params: ['double'], returnsVoid: true },
    gd: { params: ['double'], returns: 'double' },
    gf: { params: ['float'], returns: 'float' },
    gf2: { params: [], returns: 'float' },
    gd2: { params: [], returns: 'double' },
    s1: { params: ['float *'], returnsVoid: true },
    s5: { params: ['float *', 'float *'], returnsVoid: true },
    s6: { params: ['double *'], returnsVoid: true },
    s17: { params: ['float *', 'double *'], returnsVoid: true },
  };
  const frame = (body: string[], saves = 0) => [
    'stwu r1,-16(r1)',
    'mflr r0',
    'stw r0,20(r1)',
    ...body,
    'lwz r0,20(r1)',
    ...(saves > 0 ? ['lwz r31,12(r1)'] : []),
    ...(saves > 1 ? ['lwz r30,8(r1)'] : []),
    'mtlr r0',
    'addi r1,r1,16',
    'blr',
  ];

  // a single passed to a `double` is the double the FPR holds: no instruction converts it
  test('PowerPC: a single passed to a double parameter', () => {
    expect(lift('s1', ppcBody('s1', frame(['lfs f1,0(r3)', 'bl g'])), PPC_MWCC, CALLEES)).toBe(
      'void s1(float *a0) {\n    g((double)*a0);\n}\n',
    );
  });

  test('PowerPC: a double return rounded, and a single return widened', () => {
    const s5 = frame(['stw r31,12(r1)', 'mr r31,r4', 'lfs f1,0(r3)', 'bl gd', 'frsp f0,f1', 'stfs f0,0(r31)'], 1);
    expect(lift('s5', ppcBody('s5', s5), PPC_MWCC, CALLEES)).toBe(
      'void s5(float *a0, float *a1) {\n    *a1 = (float)gd((double)*a0);\n}\n',
    );
    const s6 = frame(['stw r31,12(r1)', 'mr r31,r3', 'lfd f1,0(r3)', 'frsp f1,f1', 'bl gf', 'stfd f1,0(r31)'], 1);
    expect(lift('s6', ppcBody('s6', s6), PPC_MWCC, CALLEES)).toBe(
      'void s6(double *a0) {\n    *a0 = (double)gf((float)*a0);\n}\n',
    );
  });

  test('PowerPC: two calls returning each precision', () => {
    const s17 = frame(
      [
        'stw r31,12(r1)',
        'mr r31,r4',
        'stw r30,8(r1)',
        'mr r30,r3',
        'bl gf2',
        'stfs f1,0(r30)',
        'bl gd2',
        'stfd f1,0(r31)',
      ],
      2,
    );
    expect(lift('s17', ppcBody('s17', s17), PPC_MWCC, CALLEES)).toBe(
      'void s17(float *a0, double *a1) {\n    *a0 = gf2();\n    *a1 = gd2();\n}\n',
    );
  });

  // gcc 2.7.2 stores gf2's single from $f0 in gd2's delay slot, before gd2 writes its double there
  test('MIPS: a delay slot reads the return register before the call writes it', () => {
    const s17 = [
      'addiu sp,sp,-32',
      'sw ra,24(sp)',
      'sw s1,20(sp)',
      'sw s0,16(sp)',
      'move s0,a0',
      'jal gf2',
      'move s1,a1',
      'jal gd2',
      'swc1 $f0,0(s0)',
      'sdc1 $f0,0(s1)',
      'lw ra,24(sp)',
      'lw s1,20(sp)',
      'lw s0,16(sp)',
      'jr ra',
      'addiu sp,sp,32',
    ];
    expect(liftMips('s17', s17, MIPS_GCC, CALLEES)).toBe(
      'void s17(float *a0, double *a1) {\n    *a0 = gf2();\n    *a1 = gd2();\n}\n',
    );
  });

  // a single passed to a `double` with no `cvt.d.s`: the register's bits are no double (hand asm)
  test('MIPS: a single passed to a double parameter with no conversion refuses', () => {
    const s1 = [
      'addiu sp,sp,-24',
      'sw ra,16(sp)',
      'lwc1 $f12,0(a0)',
      'jal g',
      'nop',
      'lw ra,16(sp)',
      'jr ra',
      'addiu sp,sp,24',
    ];
    expect(() => liftMips('s1', s1, MIPS_GCC, CALLEES)).toThrow(
      /argument 1 of 'g' is declared double, and its register holds a single no instruction converted/,
    );
  });
});

// AN `stfd` WIDENS ONLY A SINGLE AN INSTRUCTION MADE. mwcc 2.4.2, with no own declaration:
//   int w8(double x, double *p, float y){ gf(y); *p = x; return 1; }      (void gf(float);)
//   int w12(double x, double *p, float y){ *p = -x; gf(y); return 1; }
//   int w13(double x, double *p, float *q){ *q = *q + *q; *p = x; return 1; }
// The call or the `fadds` makes the function single, but `x` is stored by `stfd` and read by no
// single op, so its precision is only the default: `stfd` of a `double x` and of `(double)x` of a
// `float x` are the same bytes.
describe('PowerPC: an stfd of an argument no instruction typed refuses', () => {
  const GF: Record<string, FnProto> = { gf: { params: ['float'], returnsVoid: true } };
  const w8 = [
    'stwu r1,-32(r1)',
    'mflr r0',
    'stw r0,36(r1)',
    'stfd f31,24(r1)',
    'fmr f31,f1',
    'fmr f1,f2',
    'stw r31,20(r1)',
    'mr r31,r3',
    'bl gf',
    'stfd f31,0(r31)',
    'li r3,1',
    'lwz r0,36(r1)',
    'lfd f31,24(r1)',
    'lwz r31,20(r1)',
    'mtlr r0',
    'addi r1,r1,32',
    'blr',
  ];
  test('an argument kept across a call', () => {
    expect(() => lift('w8', ppcBody('w8', w8), PPC_MWCC, GF)).toThrow(
      /'stfd' moves a 8-byte float in a function that computes in f32/,
    );
  });

  test('a negated argument', () => {
    const w12 = ppcBody('w12', [
      'stwu r1,-16(r1)',
      'mflr r0',
      'fneg f0,f1',
      'stw r0,20(r1)',
      'fmr f1,f2',
      'stfd f0,0(r3)',
      'bl gf',
      'lwz r0,20(r1)',
      'li r3,1',
      'mtlr r0',
      'addi r1,r1,16',
      'blr',
    ]);
    expect(() => lift('w12', w12, PPC_MWCC, GF)).toThrow(/'stfd' moves a 8-byte float/);
  });

  test('an argument beside a single op', () => {
    const w13 = ppcBody('w13', ['lfs f0,0(r4)', 'fadds f0,f0,f0', 'stfs f0,0(r4)', 'stfd f1,0(r3)', 'li r3,1', 'blr']);
    expect(() => lift('w13', w13, PPC_MWCC, {})).toThrow(
      /'stfd' moves a 8-byte float in a function that computes in f32/,
    );
    // its own declaration proves the argument a single, and the same bytes widen it
    expect(lift('w13', w13, PPC_MWCC, { w13: { params: ['float', 'double *', 'float *'], returns: 'int' } })).toContain(
      '= (double)a0;',
    );
  });

  // a proving own declaration that spells no float for the argument proves no single either:
  //   int k3();   int k14(long double x, double *p, float y);
  test('an own declaration that spells the argument no float', () => {
    const w13 = ppcBody('w13', ['lfs f0,0(r4)', 'fadds f0,f0,f0', 'stfs f0,0(r4)', 'stfd f1,0(r3)', 'li r3,1', 'blr']);
    expect(() => lift('w13', w13, PPC_MWCC, { w13: { returns: 'int' } })).toThrow(/'stfd' moves a 8-byte float/);
    expect(() =>
      lift('w8', ppcBody('w8', w8), PPC_MWCC, {
        ...GF,
        w8: { params: ['long double', 'double *', 'float'], returns: 'int' },
      }),
    ).toThrow(/'stfd' moves a 8-byte float/);
  });
});

describe('PowerPC: what a declaration does not state still refuses', () => {
  // undeclared, the load into f1 would be a discarded read and the call would lose its argument
  test('a float loaded into f1 ahead of an undeclared call refuses', () => {
    expect(() => lift('fcdarg', FCDARG, PPC_MWCC, { fcdarg: { params: ['float *'], returnsVoid: true } })).toThrow(
      /f1 may hold a float argument of 'g', which nothing declares with a typed parameter list, at 0x10/,
    );
  });

  // undeclared, the store would read f1 as a minted float parameter
  test('a store of f1 past an undeclared call refuses, and mints no parameter', () => {
    const protos = { fcdret: { params: ['float *'], returnsVoid: true } } as Record<string, FnProto>;
    expect(() => lift('fcdret', FCDRET, PPC_MWCC, protos)).toThrow(
      /f1 is read on a path where a call has destroyed it/,
    );
    // …and without the function's own declaration, f1 at the call may be its own float argument
    expect(() => lift('fcdret', FCDRET, PPC_MWCC, {})).toThrow(/f1 may hold a float argument of 'gf'/);
  });

  test('a count states no FPR, and a variadic declaration states none past its fixed words', () => {
    expect(() =>
      lift('fcdarg', FCDARG, PPC_MWCC, {
        ...own('fcdarg', { params: ['float *'], returnsVoid: true }),
        g: { params: 1 },
      }),
    ).toThrow(/f1 may hold a float argument of 'g'/);
    expect(() =>
      lift('fcdarg', FCDARG, PPC_MWCC, {
        ...own('fcdarg', { params: ['float *'], returnsVoid: true }),
        g: { variadicParams: [], returnsVoid: true },
      }),
    ).toThrow(/f1 may hold a float argument of 'g'/);
  });

  // `float fk0(float a){ float t = a * a; g0(); return t + a; }` kept in f0, which the callee may
  // destroy: compiled code keeps it in f31, so this is hand asm, and the read refuses.
  test('a float kept in caller-saved f0 across a call refuses', () => {
    const body = ppcBody('fk0', [
      'stwu r1,-16(r1)',
      'mflr r0',
      'stw r0,20(r1)',
      'fmuls f0,f1,f1',
      'bl g0',
      'fadds f1,f0,f1',
      'lwz r0,20(r1)',
      'mtlr r0',
      'addi r1,r1,16',
      'blr',
    ]);
    expect(() =>
      lift('fk0', body, PPC_MWCC, {
        g0: { params: [], returnsVoid: true },
        fk0: { params: ['float'], returns: 'float' },
      }),
    ).toThrow(/f0 is read on a path where a call has destroyed it/);
  });

  test('a callee-saved FPR saved and never restored refuses', () => {
    const noRestore = ppcBody('fckeep', [
      'stwu r1,-32(r1)',
      'mflr r0',
      'stw r0,36(r1)',
      'stfd f31,16(r1)',
      'psq_st f31,24(r1),0,0',
      'fmr f31,f1',
      'li r3,3',
      'bl gf',
      'fmuls f1,f31,f1',
      'lwz r0,36(r1)',
      'mtlr r0',
      'addi r1,r1,32',
      'blr',
    ]);
    expect(() => lift('fckeep', noRestore, PPC_MWCC, PROTOS)).toThrow(
      /the write to saved f31 at 0x14 reaches a return with no restore of f31 after it/,
    );
  });

  test('a quantized paired-single store is no save', () => {
    const quantized = FCKEEP.replace('psq_st  f31,24(r1),0,0', 'psq_st  f31,24(r1),0,1');
    expect(() => lift('fckeep', quantized, PPC_MWCC, PROTOS)).toThrow(/psq_st/);
  });
});

// The same five functions on IDO 7.1 (`-O2 -mips2 -32`) and gcc 2.7.2 (`-O2 -mips2 -G0`).
describe('MIPS o32: a declared callee states $f12/$f14 and $f0', () => {
  const FCDARG_O32 = [
    'addiu sp,sp,-24',
    'sw ra,20(sp)',
    'jal g',
    'lwc1 $f12,8(a0)',
    'lw ra,20(sp)',
    'addiu sp,sp,24',
    'jr ra',
    'nop',
  ];
  const FCDRET_GCC = [
    'addiu sp,sp,-24',
    'sw ra,20(sp)',
    'sw s0,16(sp)',
    'move s0,a0',
    'jal gf',
    'li a0,1',
    'swc1 $f0,0(s0)',
    'lw ra,20(sp)',
    'lw s0,16(sp)',
    'jr ra',
    'addiu sp,sp,24',
  ];
  const FCKEEP_GCC = [
    'addiu sp,sp,-32',
    'sw ra,16(sp)',
    'sdc1 $f20,24(sp)',
    'mov.s $f20,$f12',
    'jal gf',
    'li a0,3',
    'mul.s $f0,$f20,$f0',
    'lw ra,16(sp)',
    'ldc1 $f20,24(sp)',
    'jr ra',
    'addiu sp,sp,32',
  ];

  test('a float argument is read from $f12, in the jal delay slot', () => {
    expect(liftMips('fcdarg', FCDARG_O32, MIPS_IDO, own('fcdarg', { params: ['float *'], returnsVoid: true }))).toBe(
      'void fcdarg(float *a0) {\n    g(a0[2]);\n}\n',
    );
  });

  test('a float return defines $f0', () => {
    expect(liftMips('fcdret', FCDRET_GCC, MIPS_GCC, own('fcdret', { params: ['float *'], returnsVoid: true }))).toBe(
      'void fcdret(float *a0) {\n    *a0 = gf(1);\n}\n',
    );
  });

  test('a value kept in callee-saved $f20 is read back across the call', () => {
    expect(liftMips('fckeep', FCKEEP_GCC, MIPS_GCC, PROTOS)).toBe(
      'float fckeep(float a0) {\n    return a0 * gf(3);\n}\n',
    );
  });

  test('undeclared, the argument load and the result store refuse', () => {
    expect(() =>
      liftMips('fcdarg', FCDARG_O32, MIPS_IDO, { fcdarg: { params: ['float *'], returnsVoid: true } }),
    ).toThrow(/\$f12 may hold a float argument of 'g'/);
    expect(
      () => liftMips('fcdret', FCDRET_GCC, MIPS_GCC, { fcdret: { params: ['float *'], returnsVoid: true } }),
      // the destroyed $f0 resolves to the entry's, which no argument fills: refused before `finish`
      // would name the call
    ).toThrow(/\$f0 is read before this function writes it, and no floating-point argument arrives there/);
  });

  // o32 passes a float that follows an integer in general words, which is not modelled
  test('a float after an integer argument refuses: o32 passes it in a general register', () => {
    expect(() =>
      liftMips('fcdarg', FCDARG_O32, MIPS_IDO, {
        ...own('fcdarg', { params: ['float *'], returnsVoid: true }),
        g: { params: ['int', 'float'], returnsVoid: true },
      }),
    ).toThrow(/is '?float'? after an argument that is not floating, which this ABI passes in general argument words/);
  });

  test('$f20 saved and never restored refuses', () => {
    const noRestore = FCKEEP_GCC.map((l) => (l === 'ldc1 $f20,24(sp)' ? 'nop' : l));
    expect(() => liftMips('fckeep', noRestore, MIPS_GCC, PROTOS)).toThrow(
      /the write to saved \$f20 at 0xc reaches a return with no restore of \$f20 after it/,
    );
  });
});

// A NaN-AWARE HOST DIFFERENTIAL of each new shape: the lifted tree run against the source it came
// from, the callee modelled as a host function, over values that include NaN, the infinities and a
// negative zero. A float argument dropped, a return minted or a kept value read stale would each
// change an answer here, where no byte score sees it.
describe('the lifted calls compute what the source computes', () => {
  const VALUES = [0, -0, 1, -1.5, 3.25e7, 1e-38, Infinity, -Infinity, NaN].map(Math.fround);
  const same = (a: number, b: number) => Object.is(Math.fround(a), Math.fround(b));
  const sfnOf = (sym: string, body: string, target: TargetDescription, prototypes: Record<string, FnProto>) =>
    decompile(sym, objdump(sym, body), target, { prototypes }).sfn;

  test('fckeep: a * gf(3), the kept a read after the call', () => {
    const sfn = sfnOf('fckeep', FCKEEP, PPC_MWCC, PROTOS);
    for (const r of VALUES) {
      for (const a of VALUES) {
        const got = run(sfn, [a], { gf: { ty: 'f', f: () => r } });
        expect(same(got, Math.fround(a * r)), `fckeep(${a}) with gf = ${r}`).toBe(true);
      }
    }
  });

  test('fcmix: h(a + b, i, a), each argument in its declared place', () => {
    const sfn = sfnOf('fcmix', FCMIX, PPC_MWCC, PROTOS);
    for (const a of VALUES) {
      for (const b of VALUES) {
        const seen: number[][] = [];
        run(sfn, [7, a, b], {
          h: {
            ty: 'f',
            f: (...args: number[]) => {
              seen.push(args);
              return 0;
            },
          },
        });
        expect(seen.length).toBe(1);
        expect(
          same(seen[0][0], Math.fround(a + b)) && seen[0][1] === 7 && same(seen[0][2], a),
          `fcmix(7, ${a}, ${b})`,
        ).toBe(true);
      }
    }
  });
});

// mwcc 2.4.2 at the synthetic flags with `-inline off`, so the call to itself stays a call:
//   float rec(float x, int n){ if (n <= 0) return x; return rec(x * x, n - 1); }
//   float rk(int n, float x){ if (n <= 0) return x; return rk(n - 1, x * x); }
//   void rn(float x, int n){ if (n > 0) rn(x, n - 1); }
// PowerPC's two files count apart, so `rec` takes x in f1 and n in r3. Its call lists them in the
// declared order, and the definition must print them in that order too: against `rec(s32 a0, float
// a1)` the call would hand each argument to the other's parameter, which C converts without a word.
describe('PowerPC: a call to itself takes its arguments in the order the definition prints', () => {
  const selfCall = (sym: string, op: string[]) =>
    ppcBody(sym, [
      'stwu r1,-16(r1)',
      'mflr r0',
      'cmpwi r3,0',
      'stw r0,20(r1)',
      ...op,
      `bl ${sym}`,
      'lwz r0,20(r1)',
      'mtlr r0',
      'addi r1,r1,16',
      'blr',
    ]);
  const REC_OPS = ['bgt- 18 <rec+0x18>', 'b 24 <rec+0x24>', 'fmuls f1,f1,f1', 'addi r3,r3,-1'];

  test('a float declared ahead of an int lifts, the definition and its call in the declared order', () => {
    expect(
      lift('rec', selfCall('rec', REC_OPS), PPC_MWCC, { rec: { params: ['float', 'int'], returns: 'float' } }),
    ).toBe('float rec(float a0, int a1) {\n    if (a1 > 0) a0 = rec(a0 * a0, a1 + -1);\n    return a0;\n}\n');
  });

  test('…with no FPU instruction at all, the declaration alone placing the float', () => {
    const rn = selfCall('rn', ['ble- 1c <rn+0x1c>', 'addi r3,r3,-1']);
    expect(lift('rn', rn, PPC_MWCC, { rn: { params: ['float', 'int'], returnsVoid: true } })).toBe(
      'void rn(float a0, int a1) {\n    if (a1 > 0) rn(a0, a1 + -1);\n}\n',
    );
  });

  test('a definition printed int-first refuses a call that lists a float first, compared by register', () => {
    expect(() => refuseCallsToItselfOutOfOrder('rec', [{ at: 'at 0x20', keys: ['f1', 'r3'] }], ['r3', 'f1'])).toThrow(
      /its call to itself at 0x20 passes its arguments in f1, r3, .* its definition takes its parameters in r3, f1/,
    );
    expect(() =>
      refuseCallsToItselfOutOfOrder('ri', [{ at: 'at 0x20', keys: ['r3', 'r4', 'f1'] }], ['r3', 'f1']),
    ).toThrow(/passes its arguments in r3, r4, f1/);
    expect(() =>
      refuseCallsToItselfOutOfOrder('rk', [{ at: 'at 0x20', keys: ['r3', 'f1'] }], ['r3', 'f1']),
    ).not.toThrow();
  });

  test('the int declared first lifts, its call in the definition order', () => {
    const rk = selfCall(
      'rk',
      REC_OPS.map((l) => l.replace(/rec/g, 'rk')),
    );
    expect(lift('rk', rk, PPC_MWCC, { rk: { params: ['int', 'float'], returns: 'float' } })).toBe(
      'float rk(int a0, float a1) {\n    if (a0 > 0) a1 = rk(a0 + -1, a1 * a1);\n    return a1;\n}\n',
    );
  });
});

// `void u(float); void up1(float x){ u(x); }` with u undeclared: x crosses the call untouched in f1 /
// $f12, so the function names no FPU register, and only its own declaration shows the float. Lifted,
// it would be `void up1(void) { u(); }`, the parameter and the argument both dropped.
describe('an own declared float handed on untouched to an undeclared call refuses', () => {
  test('PowerPC (mwcc 2.4.2)', () => {
    const body = ppcBody('up1', [
      'stwu r1,-16(r1)',
      'mflr r0',
      'stw r0,20(r1)',
      'bl u',
      'lwz r0,20(r1)',
      'mtlr r0',
      'addi r1,r1,16',
      'blr',
    ]);
    expect(() => lift('up1', body, PPC_MWCC, { up1: { params: ['float'], returnsVoid: true } })).toThrow(
      /f1 may hold a float argument of 'u'/,
    );
    // an own declaration of integers only still lifts it, as before
    expect(lift('up1', body, PPC_MWCC, { up1: { params: ['int'], returnsVoid: true } })).toMatch(/u\(/);
  });

  test('MIPS (IDO 7.1)', () => {
    const lines = ['addiu sp,sp,-24', 'sw ra,20(sp)', 'jal u', 'nop', 'lw ra,20(sp)', 'addiu sp,sp,24', 'jr ra', 'nop'];
    expect(() => liftMips('up1', lines, MIPS_IDO, { up1: { params: ['float'], returnsVoid: true } })).toThrow(
      /\$f12 may hold a float argument of 'u'/,
    );
  });
});

// The callee-saved FPRs are saved by the same model as the general registers (`saveInto`,
// `restoreFrom`), in 8-byte slots keyed by the form that filled them.
describe('PowerPC: a callee-saved FPR in the one save model', () => {
  // mwcc 2.4.2 `double sv(double a, …, double i){ double x = g(a); double y = g(b); return x*a + y*b
  // + c*d*e + f*h*i + x*y*c*d*e*f*h*i; }` saves f23..f31 through the runtime's routine, 8 bytes each
  // below the frame address in r11, and restores them through `_restfpr_23`.
  test('a _savefpr_NN / _restfpr_NN pair saves and restores, and the kept doubles are read back', () => {
    const body = ppcBody('sv', [
      'stwu r1,-80(r1)',
      'mflr r0',
      'stw r0,84(r1)',
      'addi r11,r1,80',
      'bl _savefpr_23',
      'fmr f23,f1',
      'fmr f24,f2',
      'fmr f25,f3',
      'fmr f26,f4',
      'fmr f27,f5',
      'fmr f28,f6',
      'fmr f29,f7',
      'fmr f30,f8',
      'bl g',
      'fmr f31,f1',
      'fmr f1,f24',
      'bl g',
      'fmul f0,f31,f1',
      'fmul f3,f25,f26',
      'fmul f0,f25,f0',
      'fmul f4,f28,f29',
      'fmul f0,f26,f0',
      'fmul f2,f31,f23',
      'fmul f5,f27,f0',
      'fmul f0,f1,f24',
      'fmul f5,f28,f5',
      'fmul f1,f27,f3',
      'fadd f0,f2,f0',
      'fmul f3,f29,f5',
      'fmul f2,f30,f4',
      'fadd f0,f1,f0',
      'fmul f1,f30,f3',
      'fadd f0,f2,f0',
      'fadd f1,f1,f0',
      'addi r11,r1,80',
      'bl _restfpr_23',
      'lwz r0,84(r1)',
      'mtlr r0',
      'addi r1,r1,80',
      'blr',
    ]);
    const d = Array.from({ length: 8 }, () => 'double');
    const out = lift('sv', body, PPC_MWCC, {
      g: { params: ['double'], returns: 'double' },
      sv: { params: d, returns: 'double' },
    });
    expect(out).toContain('v0 = g(a0);\n    v1 = g(a1);');
    expect(out).toContain('return v6 + (v5 + (v4 + (v2 + v3)));');
    // …and a restore routine one register short leaves f23 saved and written with no restore, and one
    // below a frame address 8 bytes low reloads f23 from the back chain the frame push saved
    const protos = { g: { params: ['double'], returns: 'double' }, sv: { params: d, returns: 'double' } };
    expect(() => lift('sv', body.replace('_restfpr_23', '_restfpr_24'), PPC_MWCC, protos)).toThrow(
      /the write to saved f23 at 0x14 reaches a return with no restore of f23 after it/,
    );
    const low = body.split('addi    r11,r1,80');
    expect(() => lift('sv', `${low[0]}addi    r11,r1,80${low[1]}addi    r11,r1,72${low[2]}`, PPC_MWCC, protos)).toThrow(
      /reload of '-72\(r11\)' into f23, a slot r1 was saved into/,
    );
  });

  test("a second save into a saved FPR's slot refuses at that save, under the save model's reason", () => {
    const resaved = FCKEEP.replace('psq_st  f31,24(r1),0,0', 'stfd    f30,16(r1)').replace(
      'psq_l   f31,24(r1),0,0',
      'nop',
    );
    expect(() => lift('fckeep', resaved, PPC_MWCC, PROTOS)).toThrow(
      /the 'stfd' at 0x10 saves f30 over '16\(r1\)', a word that already holds the caller's f31/,
    );
  });

  test('a word reload from inside an FPR save slot refuses', () => {
    const inside = FCKEEP.replace('lwz     r0,36(r1)', 'lwz     r0,20(r1)');
    expect(() => lift('fckeep', inside, PPC_MWCC, PROTOS)).toThrow(
      /reload of '20\(r1\)' into r0, a slot f31 was saved into/,
    );
  });
});

// A WRITE TO A CALLEE-SAVED FPR NOTHING SAVED is handed back to the caller, as a GPR's is: the FPU's
// callee-saved half is in the live-in model's unsaved side unless the prologue saves it (`stfd`,
// `psq_st`, `_savefpr_NN`, o32 `sdc1`). No compiler keeps a value in f31 or $f20 with no save, so
// this is hand asm; lifted, `float f(float a){ g0(); return a * a; }` drops the write the caller sees.
describe('a callee-saved FPR written with no save refuses, as a general register does', () => {
  const OWN = { f: { params: ['float'], returns: 'float' } } as Record<string, FnProto>;
  const G0 = { g0: { params: [], returnsVoid: true } } as Record<string, FnProto>;
  test('PowerPC: kept across a call, and in a leaf', () => {
    const kept = ppcBody('f', [
      'stwu r1,-16(r1)',
      'mflr r0',
      'stw r0,20(r1)',
      'fmr f31,f1',
      'bl g0',
      'fmuls f1,f31,f31',
      'lwz r0,20(r1)',
      'mtlr r0',
      'addi r1,r1,16',
      'blr',
    ]);
    expect(() => lift('f', kept, PPC_MWCC, { ...OWN, ...G0 })).toThrow(
      /it writes callee-saved f31, and no store or save routine in its entry block saves f31/,
    );
    expect(() => lift('f', ppcBody('f', ['fmr f31,f1', 'fmuls f1,f31,f31', 'blr']), PPC_MWCC, OWN)).toThrow(
      /it writes callee-saved f31/,
    );
    // saved and restored, the same body lifts
    const saved = ppcBody('f', [
      'stwu r1,-32(r1)',
      'mflr r0',
      'stw r0,36(r1)',
      'stfd f31,24(r1)',
      'fmr f31,f1',
      'bl g0',
      'fmuls f1,f31,f31',
      'lwz r0,36(r1)',
      'lfd f31,24(r1)',
      'mtlr r0',
      'addi r1,r1,32',
      'blr',
    ]);
    expect(lift('f', saved, PPC_MWCC, { ...OWN, ...G0 })).toMatch(/g0\(\);\s*return a0 \* a0;/);
    // …and saved by gekko's unquantized paired single ahead of its double, too
    const pairedFirst = ppcBody('f', [
      'stwu r1,-32(r1)',
      'mflr r0',
      'stw r0,36(r1)',
      'psq_st f31,24(r1),0,0',
      'stfd f31,16(r1)',
      'fmr f31,f1',
      'bl g0',
      'fmuls f1,f31,f31',
      'psq_l f31,24(r1),0,0',
      'lfd f31,16(r1)',
      'lwz r0,36(r1)',
      'mtlr r0',
      'addi r1,r1,32',
      'blr',
    ]);
    expect(lift('f', pairedFirst, PPC_MWCC, { ...OWN, ...G0 })).toMatch(/g0\(\);\s*return a0 \* a0;/);
  });

  test('MIPS (gcc 2.7.2): kept across a call, and in a leaf', () => {
    const kept = [
      'addiu sp,sp,-24',
      'sw ra,20(sp)',
      'mov.s $f20,$f12',
      'jal g0',
      'nop',
      'mul.s $f0,$f20,$f20',
      'lw ra,20(sp)',
      'jr ra',
      'addiu sp,sp,24',
    ];
    expect(() => liftMips('f', kept, MIPS_GCC, { ...OWN, ...G0 })).toThrow(
      /it writes callee-saved \$f20, and no store in its entry block saves \$f20/,
    );
    expect(() => liftMips('f', ['mov.s $f20,$f12', 'mul.s $f0,$f20,$f20', 'jr ra', 'nop'], MIPS_GCC, OWN)).toThrow(
      /it writes callee-saved \$f20/,
    );
  });
});

// AN FPU ARGUMENT REGISTER PAST THE OWN DECLARATION'S is no argument: mwcc 2.4.2 compiles
// `void gv(float); void h(void){ float x; gv(x); }` to `bl gv` alone, f1 untouched. Minted as a
// parameter it lifts `void h(float a0)`, which the declaration contradicts; it refuses instead, as
// an incoming stack word past the declared words does.
describe('an FPU argument register the own declaration passes nothing in refuses', () => {
  const H = ppcBody('h', [
    'stwu r1,-16(r1)',
    'mflr r0',
    'stw r0,20(r1)',
    'bl gv',
    'lwz r0,20(r1)',
    'mtlr r0',
    'addi r1,r1,16',
    'blr',
  ]);
  const GV = { gv: { params: ['float'], returnsVoid: true } } as Record<string, FnProto>;
  test('PowerPC: own void(void) and void(int), handing f1 to a declared float parameter', () => {
    for (const params of [[], ['int']]) {
      expect(() => lift('h', H, PPC_MWCC, { ...GV, h: { params, returnsVoid: true } })).toThrow(
        /it reads f1 before writing it, a floating-point argument register its own declaration passes nothing in/,
      );
    }
    // declared with the float, it is the parameter
    expect(lift('h', H, PPC_MWCC, { ...GV, h: { params: ['float'], returnsVoid: true } })).toMatch(
      /void h\(float a0\) \{\s*gv\(a0\);/,
    );
  });

  test('MIPS (IDO 7.1): own void(void)', () => {
    const lines = [
      'addiu sp,sp,-24',
      'sw ra,20(sp)',
      'jal gv',
      'nop',
      'lw ra,20(sp)',
      'addiu sp,sp,24',
      'jr ra',
      'nop',
    ];
    expect(() => liftMips('h', lines, MIPS_IDO, { ...GV, h: { params: [], returnsVoid: true } })).toThrow(
      /it reads \$f12 before writing it, a floating-point argument register its own declaration passes nothing in/,
    );
    expect(liftMips('h', lines, MIPS_IDO, { ...GV, h: { params: ['float'], returnsVoid: true } })).toMatch(/gv\(a0\)/);
  });
});

// A CALL THAT DESTROYED r3 ON EVERY PATH leaves no value of this function there: mwcc 2.4.2 compiles
// `float g(float *); void f(float *p){ g(p); }` to `bl g` alone, and with the own `void` given only
// through the context (the CLI `--context` path, `ownContextProto`) it returns nothing, as with a
// word-returning callee, rather than read r3 at `blr` as the callee's leftover.
describe('PowerPC: r3 destroyed by a float-returning call on every path is no return value', () => {
  const F = ppcBody('f', [
    'stwu r1,-16(r1)',
    'mflr r0',
    'stw r0,20(r1)',
    'bl g',
    'lwz r0,20(r1)',
    'mtlr r0',
    'addi r1,r1,16',
    'blr',
  ]);
  const G = { g: { params: ['float *'], returns: 'float' } } as Record<string, FnProto>;
  test('the own void through the context alone', () => {
    const out = decompile('f', objdump('f', F), PPC_MWCC, {
      prototypes: G,
      ownContextProto: { params: ['float *'], returnsVoid: true },
    }).source;
    expect(out).toMatch(/void f\(.*\) \{\s*g\(/);
    expect(out).not.toMatch(/return/);
  });
  test('stated, as before', () => {
    expect(lift('f', F, PPC_MWCC, { ...G, f: { params: ['float *'], returnsVoid: true } })).toMatch(/void f\(/);
  });
});

// A SAVE OVER A WORD ANOTHER SAVE HOLDS loses one of them: a word stored over the second half of an
// 8-byte FPR save hands the caller's double back with that word replaced. No compiler lays a frame
// out that way, so this is hand asm, and the lift would drop the change to the caller's f31/$f20.
describe('a save over a word another save already holds refuses', () => {
  const OWN = { f: { params: ['float', 'int'], returns: 'float' } } as Record<string, FnProto>;
  test('PowerPC: a word, or a paired single, over the second half of an stfd save', () => {
    const over = (second: string, restore: string) =>
      ppcBody('f', [
        'stwu r1,-32(r1)',
        'stfd f31,16(r1)',
        second,
        'fmr f31,f1',
        'mr r30,r3',
        'fmuls f1,f31,f31',
        'stw r30,0(r30)',
        restore,
        'lfd f31,16(r1)',
        'addi r1,r1,32',
        'blr',
      ]);
    expect(() => lift('f', over('stw r30,20(r1)', 'lwz r30,20(r1)'), PPC_MWCC, OWN)).toThrow(
      /saves r30 over '20\(r1\)', a word that already holds the caller's f31 \(the second half of its 8-byte save\)/,
    );
    expect(() => lift('f', over('psq_st f31,20(r1),0,0', 'nop'), PPC_MWCC, OWN)).toThrow(
      /saves f31 over '20\(r1\)', a word that already holds the caller's f31/,
    );
  });
  test('MIPS (gcc 2.7.2): a word over the second half of an sdc1 save', () => {
    const lines = (call: string[]) => [
      'addiu sp,sp,-32',
      'sw ra,24(sp)',
      'sdc1 $f20,16(sp)',
      'sw s0,20(sp)',
      'mov.s $f20,$f12',
      'move s0,a1',
      ...call,
      'mul.s $f0,$f20,$f20',
      'sw s0,0(s0)',
      'lw ra,24(sp)',
      'lw s0,20(sp)',
      'ldc1 $f20,16(sp)',
      'jr ra',
      'addiu sp,sp,32',
    ];
    for (const call of [[], ['jal g0', 'nop']]) {
      expect(() => liftMips('f', lines(call), MIPS_GCC, { ...OWN, g0: { params: [], returnsVoid: true } })).toThrow(
        /saves s0 over '20\(sp\)', a word that already holds the caller's \$f20/,
      );
    }
  });
});

// A PAIRED SINGLE'S SAVE IS NO SAVE OF THE DOUBLE: `psq_st fN,K,0,0` keeps ps0 as a single, so the
// caller's double comes back rounded. mwcc 2.4.2 compiles `float fk(float a){ g0(); return a*a; }`
// with `stfd f31,16(r1); psq_st f31,24(r1),0,0` and restores `psq_l f31,24(r1),0,0; lfd f31,16(r1)`:
// the double's reload last. A paired save alone, or a paired reload last, refuses.
describe('PowerPC: a paired single saves the register only beside its double, restored last', () => {
  const OWN = { f: { params: ['float'], returns: 'float' } } as Record<string, FnProto>;
  const G0 = { g0: { params: [], returnsVoid: true } } as Record<string, FnProto>;
  const wrap = (save: string[], restore: string[], call: string[]) =>
    ppcBody('f', [
      'stwu r1,-32(r1)',
      'mflr r0',
      'stw r0,36(r1)',
      ...save,
      'fmr f31,f1',
      ...call,
      'fmuls f1,f31,f31',
      ...restore,
      'lwz r0,36(r1)',
      'mtlr r0',
      'addi r1,r1,32',
      'blr',
    ]);
  for (const call of [['bl g0'], []]) {
    const at = call.length ? 'across a call' : 'in a leaf';
    test(`a paired save alone refuses, ${at}`, () => {
      expect(() =>
        lift('f', wrap(['psq_st f31,16(r1),0,0'], ['psq_l f31,16(r1),0,0'], call), PPC_MWCC, { ...OWN, ...G0 }),
      ).toThrow(/f31 is saved only by a paired single's 'psq_st'/);
    });
    test(`a double save restored by the paired reload alone refuses, ${at}`, () => {
      expect(() =>
        lift('f', wrap(['stfd f31,24(r1)', 'psq_st f31,16(r1),0,0'], ['psq_l f31,16(r1),0,0'], call), PPC_MWCC, {
          ...OWN,
          ...G0,
        }),
      ).toThrow(/the write to saved f31 at 0x[0-9a-f]+ reaches a return with no restore of f31/);
    });
    test(`the paired reload after the double's refuses, and mwcc's order lifts, ${at}`, () => {
      const save = ['stfd f31,16(r1)', 'psq_st f31,8(r1),0,0'];
      expect(() =>
        lift('f', wrap(save, ['lfd f31,16(r1)', 'psq_l f31,8(r1),0,0'], call), PPC_MWCC, { ...OWN, ...G0 }),
      ).toThrow(/the write to saved f31 at 0x[0-9a-f]+ reaches a return with no restore of f31/);
      expect(
        lift('f', wrap(save, ['psq_l f31,8(r1),0,0', 'lfd f31,16(r1)'], call), PPC_MWCC, { ...OWN, ...G0 }),
      ).toMatch(call.length ? /g0\(\);\s*return a0 \* a0;/ : /return a0 \* a0;/);
    });
  }
});

// A DECLARED FLOAT RETURN HANDED STRAIGHT ON names no FPU register on PowerPC, where f1 is both the
// float return and the first float argument: mwcc 2.4.2 `-O4,p` compiles
// `extern float h(void); extern void g(float); void f(void){ g(h()); }` to `bl h; bl g` and nothing
// else. With g undeclared the SSA shows f1 holding h's float, and the call refuses rather than lift
// `h(); g();`, the float dropped. o32 returns in $f0 and passes in $f12, so there the same two calls
// lift: g is read as taking nothing.
describe("a declared callee's float return reaching an undeclared call refuses", () => {
  test('PowerPC (mwcc 2.4.2): the compiled `g(h())`', () => {
    const F = ppcBody('f', [
      'stwu r1,-16(r1)',
      'mflr r0',
      'stw r0,20(r1)',
      'bl h',
      'bl g',
      'lwz r0,20(r1)',
      'mtlr r0',
      'addi r1,r1,16',
      'blr',
    ]);
    const protos = {
      h: { params: [], returns: 'float' },
      f: { params: [], returnsVoid: true },
    } as Record<string, FnProto>;
    expect(() => lift('f', F, PPC_MWCC, protos)).toThrow(/f1 may hold a float argument of 'g'/);
    // declared, g takes the float
    expect(lift('f', F, PPC_MWCC, { ...protos, g: { params: ['float'], returnsVoid: true } })).toMatch(/g\(h\(\)\);/);
  });
  test('MIPS (IDO 7.1): $f0 is no argument register', () => {
    const lines = [
      'addiu sp,sp,-24',
      'sw ra,20(sp)',
      'jal h',
      'nop',
      'jal g',
      'nop',
      'lw ra,20(sp)',
      'addiu sp,sp,24',
      'jr ra',
      'nop',
    ];
    const protos = {
      h: { params: [], returns: 'float' },
      f: { params: [], returnsVoid: true },
    } as Record<string, FnProto>;
    expect(liftMips('f', lines, MIPS_IDO, protos)).toMatch(/h\(\);\s*g\(\);/);
  });
});
