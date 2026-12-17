// A CALL THROUGH A REGISTER. agbcc calls a function pointer as `bl _call_via_<reg>`, a libgcc
// thunk that is `bx <reg>` (gcc/thumb.md:997-1021, libgcc/lib1thumb.asm:595-633), so the callee
// is the VALUE in <reg> and the thunk is no function the source names. Toolchain-free: the asm
// below is agbcc's own output at the canonical flags, compiled from the reference C each test
// names, except where a test calls its asm hand-written; packages/cli/test/matching/indirect-call.test.ts
// recompiles the lifts.
import { describe, expect, test } from 'vitest';

import { callArgs, calleeName, calleeValue, mkOp, mkValue, truncateCallArgs } from '../src/ir/core';
import { T } from '../src/ir/types';
import { VerifyError, verify } from '../src/ir/verify';
import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { globalsFromContext } from '../src/proto-context';
import { compareScored, enumerateCandidates } from '../src/rank';
import { ARMV4T_AGBCC } from '../src/target';

const PROTOS: Prototypes = {
  h: { params: [], returnsVoid: true },
  g4: { params: ['s32', 's32', 's32', 's32'], returnsVoid: true },
};

// `u8 fresh(void *a, s16 *b) { return tbl[b[24]](&g1, &g2); }` — the pointer is computed last and
// lands in r2, above the two arguments.
const FRESH = [
  'fresh:',
  '\tpush\t{lr}',
  '\tldr\tr0, .L3',
  '\tmov\tr3, #0x30',
  '\tldrsh\tr2, [r1, r3]',
  '\tlsl\tr2, r2, #0x2',
  '\tadd\tr2, r2, r0',
  '\tldr\tr0, .L3+0x4',
  '\tldr\tr1, .L3+0x8',
  '\tldr\tr2, [r2]',
  '\tbl\t_call_via_r2',
  '\tlsl\tr0, r0, #0x18',
  '\tlsr\tr0, r0, #0x18',
  '\tpop\t{r1}',
  '\tbx\tr1',
  '.L3:',
  '\t.word\ttbl',
  '\t.word\tg1',
  '\t.word\tg2',
  '',
].join('\n');

// pokeemerald `DoForcedMovement`'s shape: the pointer lives across a call, so it sits in a
// callee-saved HIGH register no argument travels in.
// `void f(u8 d, void (*move)(u8), int a, int b, int c) { h(); g4(a, b, c, d); h(); move(d); }`
const THROUGH_R8 = [
  'f:',
  '\tpush\t{r4, r5, r6, r7, lr}',
  '\tmov\tr7, r8',
  '\tpush\t{r7}',
  '\tadd\tr4, r0, #0',
  '\tmov\tr8, r1',
  '\tadd\tr5, r2, #0',
  '\tadd\tr6, r3, #0',
  '\tldr\tr7, [sp, #0x18]',
  '\tlsl\tr4, r4, #0x18',
  '\tlsr\tr4, r4, #0x18',
  '\tbl\th',
  '\tadd\tr0, r5, #0',
  '\tadd\tr1, r6, #0',
  '\tadd\tr2, r7, #0',
  '\tadd\tr3, r4, #0',
  '\tbl\tg4',
  '\tbl\th',
  '\tadd\tr0, r4, #0',
  '\tbl\t_call_via_r8',
  '\tpop\t{r3}',
  '\tmov\tr8, r3',
  '\tpop\t{r4, r5, r6, r7}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '',
].join('\n');

// pokeemerald `ObjectEventCB2_BerryTree`'s shape: both arguments pass through untouched, so
// nothing sets r0 or r1 up, and the pointer lands in r2.
// `u8 passthru(void *a, s16 *b) { return ((u8 (*)(void *, s16 *))tbl[b[24]])(a, b); }`
const PASSTHRU = [
  'passthru:',
  '\tpush\t{r4, lr}',
  '\tldr\tr3, .L3',
  '\tmov\tr4, #0x30',
  '\tldrsh\tr2, [r1, r4]',
  '\tlsl\tr2, r2, #0x2',
  '\tadd\tr2, r2, r3',
  '\tldr\tr2, [r2]',
  '\tbl\t_call_via_r2',
  '\tlsl\tr0, r0, #0x18',
  '\tlsr\tr0, r0, #0x18',
  '\tpop\t{r4}',
  '\tpop\t{r1}',
  '\tbx\tr1',
  '.L3:',
  '\t.word\ttbl',
  '',
].join('\n');

// `void nested(void) { void (*p)(int) = getfn(); p(g()); }`, and `g(); p();` with `p` taking
// nothing compiles to the same bytes.
const NESTED = [
  'nested:',
  '\tpush\t{r4, lr}',
  '\tbl\tgetfn',
  '\tadd\tr4, r0, #0',
  '\tbl\tg',
  '\tbl\t_call_via_r4',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '',
].join('\n');

// `void guarded(void) { void (*p)(void) = gq; if (g()) return; p(); }`: on the path to the call r0
// is known to be 0, so `p(0)` would load it (`mov r0,#0`), and only the reading that passes nothing
// recompiles.
const GUARDED = [
  'guarded:',
  '\tpush\t{r4, lr}',
  '\tldr\tr0, .L4',
  '\tldr\tr4, [r0]',
  '\tbl\tg',
  '\tcmp\tr0, #0',
  '\tbne\t.L2',
  '\tbl\t_call_via_r4',
  '.L2:',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '.L4:',
  '\t.word\tgq',
  '',
].join('\n');

// `void (*gq0)(); void two(void) { void (*q)() = gq0; if (g() == 0) q(); q(g()); }`: the first call
// is reached only where g() returned 0, the second passes g()'s result.
const TWO_SITES = [
  'two:',
  '\tpush\t{r4, lr}',
  '\tldr\tr0, .L4',
  '\tldr\tr4, [r0]',
  '\tbl\tg',
  '\tcmp\tr0, #0',
  '\tbne\t.L3',
  '\tbl\t_call_via_r4',
  '.L3:',
  '\tbl\tg',
  '\tbl\t_call_via_r4',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '.L4:',
  '\t.word\tgq0',
  '',
].join('\n');

// `void (*gq1)(int); void other(int x) { void (*p)(int) = gq1; if (x == 0) hh(); p(g()); }`: only
// hh's site needs the narrower reading; nothing proves g()'s result at p's.
const OTHER_SITE = [
  'other:',
  '\tpush\t{r4, lr}',
  '\tldr\tr1, .L4',
  '\tldr\tr4, [r1]',
  '\tcmp\tr0, #0',
  '\tbne\t.L3',
  '\tbl\thh',
  '.L3:',
  '\tbl\tg',
  '\tbl\t_call_via_r4',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '.L4:',
  '\t.word\tgq1',
  '',
].join('\n');

// `void big(void) { void (*p)(void) = gq; if (g() == 1000) p(); }`: agbcc builds 1000 in r1
const BIG_CONSTANT = [
  'big:',
  '\tpush\t{r4, lr}',
  '\tldr\tr0, .L4',
  '\tldr\tr4, [r0]',
  '\tbl\tg',
  '\tmov\tr1, #0xfa',
  '\tlsl\tr1, r1, #0x2',
  '\tcmp\tr0, r1',
  '\tbne\t.L3',
  '\tbl\t_call_via_r4',
  '.L3:',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '.L4:',
  '\t.word\tgq',
  '',
].join('\n');

// `void (*gq1)(int); void looped(int x) { int (*p)(int) = (int (*)(int))gq1; int v = g(); while (x != 0)
// x--; p(v); }`: g()'s result crosses the loop untouched in r0, and `g(); …; p();` compiles to the same
// bytes.
const LOOPED = [
  'looped:',
  '\tpush\t{r4, r5, lr}',
  '\tadd\tr4, r0, #0',
  '\tldr\tr0, .L7',
  '\tldr\tr5, [r0]',
  '\tbl\tg',
  '\tcmp\tr4, #0',
  '\tbeq\t.L4',
  '.L5:',
  '\tsub\tr4, r4, #0x1',
  '\tcmp\tr4, #0',
  '\tbne\t.L5',
  '.L4:',
  '\tbl\t_call_via_r5',
  '\tpop\t{r4, r5}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '.L7:',
  '\t.word\tgq1',
  '',
].join('\n');

// `void (*gq1)(int); void joined(int x) { void (*p)(int) = gq1; int v; if (x) v = g(); else v = g2(x);
// p(v); }`: each path leaves a different callee's result in r0.
const JOINED = [
  'joined:',
  '\tpush\t{r4, lr}',
  '\tldr\tr1, .L5',
  '\tldr\tr4, [r1]',
  '\tcmp\tr0, #0',
  '\tbeq\t.L3',
  '\tbl\tg',
  '\tb\t.L4',
  '.L3:',
  '\tmov\tr0, #0x0',
  '\tbl\tg2',
  '.L4:',
  '\tbl\t_call_via_r4',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '.L5:',
  '\t.word\tgq1',
  '',
].join('\n');

// `extern long long mkll(int); void w2(void (*g)(long long)) { g(mkll(3)); }`
const PAIR_ARG = [
  'w2:',
  '\tpush\t{r4, lr}',
  '\tadd\tr4, r0, #0',
  '\tmov\tr0, #0x3',
  '\tbl\tmkll',
  '\tbl\t_call_via_r4',
  '\tpop\t{r4}',
  '\tpop\t{r0}',
  '\tbx\tr0',
  '',
].join('\n');

describe('a call names its callee or calls a value, never both', () => {
  const fnOf = (attrs: Record<string, string | boolean>, operands = 1) => {
    const vs = Array.from({ length: operands }, () => mkValue(T.unk(32)));
    const call = mkOp('call', { operands: vs, results: [mkValue(T.unk(32))], attrs });
    return {
      name: 'f',
      blocks: [{ params: vs, ops: [call, mkOp('ret', { operands: [call.results[0]] })] }],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    } as unknown as Parameters<typeof verify>[0];
  };

  test('a named call and an indirect one verify', () => {
    expect(() => verify(fnOf({ target: 'g' }))).not.toThrow();
    expect(() => verify(fnOf({ indirect: true }))).not.toThrow();
  });

  test('neither, both, a non-string name or an indirect call with no callee operand is refused', () => {
    expect(() => verify(fnOf({}))).toThrow(VerifyError);
    expect(() => verify(fnOf({ target: 'g', indirect: true }))).toThrow(VerifyError);
    expect(() => verify(fnOf({ target: true }))).toThrow(VerifyError);
    expect(() => verify(fnOf({ indirect: true }, 0))).toThrow(VerifyError);
  });

  test('the callee value is the last operand, and trimming the arguments keeps it', () => {
    const [a, b, p] = [mkValue(T.unk(32)), mkValue(T.unk(32)), mkValue(T.unk(32))];
    const call = mkOp('call', { operands: [a, b, p], results: [mkValue(T.unk(32))], attrs: { indirect: true } });
    expect(calleeValue(call)).toBe(p);
    expect(calleeName(call)).toBeUndefined();
    expect(callArgs(call)).toEqual([a, b]);
    truncateCallArgs(call, 1);
    expect(call.operands).toEqual([a, p]);
  });
});

describe('Thumb lowers `bl _call_via_<reg>` as a call through <reg>', () => {
  test('the pointer is the callee, and no register at or above it is an argument', () => {
    const r = decompile('fresh', FRESH, ARMV4T_AGBCC);
    // …and the call says the register bounds its arguments (`ARGS_BOUND_BY_ADDRESS`)
    expect(r.ir.raw).toMatch(/= call %\d+, %\d+, %\d+ \{argsBoundByAddress=true, indirect=true\}/);
    // r3 still holds the `ldrsh` offset 48, and is no argument: it is above the pointer's r2
    expect(r.source).toBe('s32 fresh(s32 a0, s16 *a1) {\n    return (u8)((s32 (*)())tbl[*(a1 + 24)])(&g1, &g2);\n}\n');
  });

  test('a pointer held in a high register is called, not dropped', () => {
    expect(decompile('f', THROUGH_R8, ARMV4T_AGBCC, { prototypes: PROTOS }).source).toBe(
      'void f(u8 a0, s32 a1, s32 a2, s32 a3, s32 a4) {\n    h();\n    g4(a2, a3, a4, a0);\n    h();\n' +
        '    ((s32 (*)())a1)(a0);\n}\n',
    );
  });

  test('a thunk through sp or lr declines: neither register holds a function', () => {
    for (const r of ['sp', 'lr']) {
      expect(() =>
        decompile('f', `f:\n\tpush\t{lr}\n\tbl\t_call_via_${r}\n\tpop\t{r0}\n\tbx\tr0\n`, ARMV4T_AGBCC),
      ).toThrow(`'bl _call_via_${r}' calls through a register that holds no function's address`);
    }
  });
});

describe('a call through argument register rN takes r0..r(N-1)', () => {
  test("an argument register nothing wrote is the function's own argument, passed on", () => {
    expect(decompile('passthru', PASSTHRU, ARMV4T_AGBCC).source).toBe(
      's32 passthru(s32 a0, s16 *a1) {\n    return (u8)((s32 (*)())tbl[*(a1 + 24)])(a0, a1);\n}\n',
    );
  });

  // the context declares the table's element with a third parameter, which agbcc would put in r2,
  // where the address is: the source called it through a cast to another type
  test("a declared type whose arguments take the address's own register declines", () => {
    const contextGlobals = globalsFromContext('typedef unsigned char (*F)(int, int, int); extern F tbl[];', 'c');
    expect(() => decompile('passthru', PASSTHRU, ARMV4T_AGBCC, { contextGlobals })).toThrow(
      /whose arguments take r2, and r2 holds the call's own address/,
    );
  });

  test('one a call destroyed names no value, and the lift declines', () => {
    // Hand-written: agbcc puts a pointer computed after a call in r0 (`h(); getP()();`), so no
    // source reaches this shape, and the refusal is pinned for asm it did not write.
    const asm =
      'f:\n\tpush\t{lr}\n\tbl\th\n\tldr\tr2, .L3\n\tldr\tr2, [r2]\n\tbl\t_call_via_r2\n\tpop\t{r0}\n\tbx\tr0\n.L3:\n\t.word\ttbl\n';
    expect(() => decompile('f', asm, ARMV4T_AGBCC, { prototypes: PROTOS })).toThrow(
      /r[01] is read on a path where a call has destroyed it/,
    );
  });
});

describe("a callee's result in r0 at a call through a register", () => {
  test('is passed to it: nothing checks the arity of a call through a cast, so a drop would never be refused', () => {
    expect(decompile('nested', NESTED, ARMV4T_AGBCC).source).toBe(
      'void nested(void) {\n    s32 v0;\n    v0 = getfn();\n    ((s32 (*)())v0)(g());\n}\n',
    );
  });

  test('a callee declared void leaves nothing in r0 to pass', () => {
    const prototypes: Prototypes = { getfn: { params: [] }, g: { params: [], returnsVoid: true } };
    expect(decompile('nested', NESTED, ARMV4T_AGBCC, { prototypes }).source).toBe(
      'void nested(void) {\n    s32 v0;\n    v0 = getfn();\n    g();\n    ((s32 (*)())v0)();\n}\n',
    );
  });
});

describe('the `/setup-args` reading that drops a passed callee result', () => {
  const cands = enumerateCandidates('guarded', GUARDED, ARMV4T_AGBCC);
  const kept = cands.find((c) => c.source.includes('v0)(v1)'));
  const dropped = cands.find((c) => c.source.includes('v0)()'));

  test('is offered beside the default, and marked', () => {
    expect(kept?.variations).not.toContain('setup-args');
    expect(kept?.discardsPassedResult).toBeUndefined();
    expect(dropped?.variations).toContain('setup-args');
    expect(dropped?.discardsPassedResult).toBe(true);
  });

  test('wins only on a strictly better score, never on a tie', () => {
    const scored = (c: typeof kept, score: number, order: number) => ({ ...c!, score: { score }, order });
    // the dropping reading is the shorter one, so every readability term below the score favours it
    expect(compareScored(scored(dropped, 0, 1), scored(kept, 0, 0))).toBeGreaterThan(0);
    expect(compareScored(scored(dropped, 0, 0), scored(kept, 4, 1))).toBeLessThan(0);
  });
});

describe('the `/setup-args` reading of a passed callee result, per site', () => {
  const narrowed = (sym: string, asm: string) =>
    enumerateCandidates(sym, asm, ARMV4T_AGBCC).find((c) => c.variations.includes('setup-args'));

  test('drops it only at the site an edge proves it constant at', () => {
    const c = narrowed('two', TWO_SITES);
    expect(c?.source).toContain('== 0) ((s32 (*)())v0)();');
    expect(c?.source).toContain('((s32 (*)())v0)(g());');
    expect(c?.discardsPassedResult).toBe(true);
  });

  test('keeps it where another site is what needs the narrower reading', () => {
    const c = narrowed('other', OTHER_SITE);
    expect(c?.source).toContain('if (a0 == 0) hh();');
    expect(c?.source).toContain('((s32 (*)())v0)(g());');
    expect(c?.discardsPassedResult).toBeUndefined();
  });

  test('reads a constant the compiler built in two instructions as proven', () => {
    const c = narrowed('big', BIG_CONSTANT);
    expect(c?.source).toContain('== 250 << 2) ((s32 (*)())v0)();');
    expect(c?.discardsPassedResult).toBe(true);
  });
});

describe("a callee's result that reaches a call through a register by a join", () => {
  const passes = (sym: string, asm: string, prototypes?: Prototypes) =>
    enumerateCandidates(sym, asm, ARMV4T_AGBCC, { prototypes }).map((c) => c.source.includes('v0)()'));

  test('is passed in every reading where r0 carries it across a loop', () => {
    expect(passes('looped', LOOPED)).not.toContain(true);
  });

  test('is passed in every reading where each path brings a different one', () => {
    expect(passes('joined', JOINED)).not.toContain(true);
  });

  test('a callee declared void leaves nothing there to pass, across a loop too', () => {
    const prototypes: Prototypes = { g: { params: [], returnsVoid: true } };
    expect(passes('looped', LOOPED, prototypes)).toContain(true);
  });
});

describe('`blx rN` is a call through rN too', () => {
  // Hand-written: agbcc never emits `blx`, and the playground takes asm it did not write.
  const through = (call: string) =>
    `f:\n\tpush\t{lr}\n\tldr\tr3, .L3\n\tldr\tr3, [r3]\n\t${call}\n\tpop\t{r0}\n\tbx\tr0\n.L3:\n\t.word\tgCb\n`;

  test('it lifts as the thunk through the same register does', () => {
    const viaThunk = decompile('f', through('bl\t_call_via_r3'), ARMV4T_AGBCC).source;
    expect(decompile('f', through('blx\tr3'), ARMV4T_AGBCC).source).toBe(viaThunk);
    expect(viaThunk).toBe('void f(s32 a0, s32 a1, s32 a2) {\n    ((s32 (*)())gCb)(a0, a1, a2);\n}\n');
  });

  test('one through sp or lr declines', () => {
    for (const r of ['sp', 'lr']) {
      expect(() => decompile('f', `f:\n\tpush\t{lr}\n\tblx\t${r}\n\tpop\t{r0}\n\tbx\tr0\n`, ARMV4T_AGBCC)).toThrow(
        `'blx ${r}' calls through a register that holds no function's address`,
      );
    }
  });
});

describe('a pair argument to a call through a register', () => {
  test('declines without naming a prototype, which no call through a register is keyed by', () => {
    const prototypes: Prototypes = { mkll: { params: ['s32'], returns: 'long long' } };
    const thrown = (() => {
      try {
        decompile('w2', PAIR_ARG, ARMV4T_AGBCC, { prototypes });
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    })();
    expect(thrown).toContain('argument 1 of the call through r4 is the low half of a 64-bit value');
    expect(thrown).not.toContain('prototype');
  });
});

// A pointer whose type the context declares plans the call as that type says (frontend/call-plan.ts
// `IndirectCallee.declared`), whichever register the address landed in, and prints it through a cast
// to the type. agbcc -O2: `extern void (*gOne)(void); extern void (*gTbl[4])(int);
// void s(int a, int b, int c) { gOne(); gTbl[a](b); }`
describe('a call through a pointer the context declares', () => {
  const S = [
    's:',
    '\tpush\t{r4, r5, lr}',
    '\tadd\tr4, r0, #0',
    '\tadd\tr5, r1, #0',
    '\tldr\tr0, .L9',
    '\tldr\tr0, [r0]',
    '\tbl\t_call_via_r0',
    '\tldr\tr0, .L9+4',
    '\tlsl\tr4, r4, #2',
    '\tadd\tr4, r4, r0',
    '\tldr\tr1, [r4]',
    '\tadd\tr0, r5, #0',
    '\tbl\t_call_via_r1',
    '\tpop\t{r4, r5}',
    '\tpop\t{r0}',
    '\tbx\tr0',
    '.L9:',
    '\t.word\tgOne',
    '\t.word\tgTbl',
    '',
  ].join('\n');
  test('is planned and spelled by its declared type', () => {
    const contextGlobals = globalsFromContext('extern void (*gOne)(void); extern void (*gTbl[4])(int);', 'c');
    const src = decompile('s', S, ARMV4T_AGBCC, { contextGlobals }).source;
    expect(src).toContain('((void (*)(void))gOne)();');
    expect(src).toMatch(/\(\(void \(\*\)\(int\)\)[^;]*gTbl[^;]*\)\(a1\);/);
  });
  test('…and with nothing declaring it, by the register bound, unprototyped', () => {
    const src = decompile('s', S, ARMV4T_AGBCC).source;
    expect(src).toMatch(/\(\(s32 \(\*\)\(\)\)[^;]*gOne[^;]*\)\(\);/);
    expect(src).toMatch(/\(\(s32 \(\*\)\(\)\)[^;]*\)\(a1\);/);
  });
});

// A pointer that arrived as a parameter stays where it arrived, above the ones before it: agbcc -O2,
// `void h5(int a, void (*g)(void)) { g(); }` and `int h6(I2 g, int a, int b) { return g(b, a) + 1; }`
// with `typedef int (*I2)(int, int);`. The bound counts every register below the address's.
describe('a call through a parameter the own declaration types as a function pointer', () => {
  const H5 = ['h5:', '\tpush\t{lr}', '\tbl\t_call_via_r1', '\tpop\t{r0}', '\tbx\tr0', ''].join('\n');
  const H6 = [
    'h6:',
    '\tpush\t{lr}',
    '\tadd\tr3, r0, #0',
    '\tadd\tr0, r2, #0',
    '\tbl\t_call_via_r3',
    '\tadd\tr0, r0, #1',
    '\tpop\t{r1}',
    '\tbx\tr1',
    '',
  ].join('\n');
  const ctx = 'typedef int (*I2)(int, int); void h5(int a, void (*g)(void)); int h6(I2 g, int a, int b);';
  const prototypes: Prototypes = {
    h5: { returnsVoid: true, params: ['int', 'void (*)(void)'] },
    h6: { returns: 'int', params: ['int (*)(int, int)', 'int', 'int'] },
  };
  const lift = (sym: string, asm: string, typed: boolean) =>
    decompile(sym, asm, ARMV4T_AGBCC, {
      contextGlobals: globalsFromContext(ctx, 'c'),
      ...(typed ? { prototypes } : {}),
    }).source;
  test('takes the arguments its type declares, not the registers below the one it goes through', () => {
    expect(lift('h5', H5, true)).toContain('((void (*)(void))a1)();');
    expect(lift('h6', H6, true)).toMatch(/return \(\(int \(\*\)\(int, int\)\)a0\)\(a2, a1\) \+ 1;/);
  });
  test('…and with no own declaration, by the register bound', () => {
    expect(lift('h5', H5, false)).toMatch(/\(\(s32 \(\*\)\(\)\)a1\)\(a0\);/);
  });
});

// A declared type that states no parameter list (K&R) or only a variadic one's fixed head lays out no
// call, so the register bound still states the arity: agbcc -O2, `extern int (*gKi)();
// int k3(int a, int b, int c) { return gKi(b, a); }`, and `extern int (*gV2)(int, int, ...);
// int v2(int a, int b) { return ((int (*)(int))gV2)(a); }`.
describe('a call through a pointer declared with no parameter list', () => {
  const K3 = [
    'k3:',
    '\tpush\t{lr}',
    '\tadd\tr3, r0, #0',
    '\tadd\tr0, r1, #0',
    '\tldr\tr1, .L9',
    '\tldr\tr2, [r1]',
    '\tadd\tr1, r3, #0',
    '\tbl\t_call_via_r2',
    '\tpop\t{r1}',
    '\tbx\tr1',
    '.L9:',
    '\t.word\tgKi',
    '',
  ].join('\n');
  const V2 = [
    'v2:',
    '\tpush\t{lr}',
    '\tldr\tr1, .L6',
    '\tldr\tr1, [r1]',
    '\tbl\t_call_via_r1',
    '\tpop\t{r1}',
    '\tbx\tr1',
    '.L6:',
    '\t.word\tgV2',
    '',
  ].join('\n');
  test('takes the registers below the one it goes through, and the return its type states', () => {
    const contextGlobals = globalsFromContext('extern int (*gKi)();', 'c');
    expect(decompile('k3', K3, ARMV4T_AGBCC, { contextGlobals }).source).toContain('((int (*)())gKi)(a1, a0)');
  });
  test("a variadic type whose fixed head reaches the address's register declines", () => {
    const contextGlobals = globalsFromContext('extern int (*gV2)(int, int, ...);', 'c');
    expect(() => decompile('v2', V2, ARMV4T_AGBCC, { contextGlobals })).toThrow(
      /whose fixed parameters take r1, the register holding the call's own address/,
    );
  });
});
