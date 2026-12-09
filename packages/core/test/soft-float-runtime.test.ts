// agbcc's soft-float runtime where a value crosses something other than a helper's own operands: an
// argument the function hands back, an unsigned word converted, a callee's declared `float`
// parameter (`raise/floathelpers.ts`), and a helper's result handed to the guessed call after it
// (frontend/call-plan.ts). The corpus is compiled at agbcc -O2 from the sources its header lists.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { renderDeclarations } from '../src/declare';
import { decompile } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { enumerateCandidates } from '../src/rank';
import { UNSIGNED_TO_SINGLE } from '../src/runtime-helpers';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS, targetFor } from '../src/target';
import { decompileTraced } from '../src/trace';

const asm = readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-soft-float-rt.s'), 'utf8');
const lift = (name: string) => decompile(name, asm, ARMV4T_AGBCC).source;

describe('an argument the function returns', () => {
  // `return a;` moves the word whole into r0, so the compare's operand is the float it returns.
  test('returned beside the compare that reads it', () => {
    expect(lift('fkeep')).toBe('float fkeep(float a0, float a1) {\n    if (a0 < a1) gI = 1;\n    return a0;\n}\n');
    expect(lift('fkeep2')).toBe('float fkeep2(float a0, float a1) {\n    if (!(a0 < a1)) gI = 1;\n    return a0;\n}\n');
  });

  // The other return hands back the word 5, which a float function would convert to 5.0f.
  test('returned beside an integer return refuses', () => {
    expect(() => lift('fkeepi')).toThrow("no model for the runtime helper '__ltsf2'");
  });
});

// `(float)u` as agbcc open-codes it (gcc/optabs.c:3591-3622): `__floatsisf` where the word fits a
// signed one, else `(u & 1) | (u >> 1)` converted and doubled through `__addsf3`
// (raise/unsigned-float.ts).
describe('an unsigned word converted to a single', () => {
  test('the diamond is the unsigned conversion', () => {
    expect(lift('u2f')).toBe('float u2f(s32 a0) {\n    return (float)(u32)a0;\n}\n');
    expect(lift('u2fmul')).toBe('float u2fmul(s32 a0, float a1) {\n    return (float)(u32)a0 * a1;\n}\n');
  });

  // Two conversions in one function chain their diamonds: the second one's test sits in the first
  // one's join, which the first rewrite merges into its head.
  test.each([
    ['u2two', 'float u2two(s32 a0, s32 a1) {\n    return (float)(u32)a0 + (float)(u32)a1;\n}\n'],
    ['u2seq', 'float u2seq(s32 a0, s32 a1) {\n    return (float)(u32)a0 * (float)(u32)a1;\n}\n'],
    ['u2nest', 'float u2nest(s32 a0) {\n    return (float)(u32)a0 * (float)(u32)gU;\n}\n'],
  ])('%s: two chained diamonds are two conversions', (name, source) => {
    expect(lift(name)).toBe(source);
  });

  // The same diamond spelled in C by hand is the same conversion.
  test('the source spelling of the open-coding', () => {
    expect(lift('u2fhand')).toBe('float u2fhand(s32 a0) {\n    return (float)(u32)a0;\n}\n');
  });

  test.each([
    ['u2fmask', 'another mask constant'],
    ['u2fshift', 'another shift'],
    ['u2fpeek', 'the halved conversion read inside the arm'],
  ])('%s: %s is no unsigned conversion', (name) => {
    expect(() => lift(name)).toThrow("no model for the runtime helper '__floatsisf'");
  });

  // A float stored is a word read; and beside a return of an argument nothing reads as a float, the
  // function's other return is a word. The diamond is still the conversion, so the fold refuses it
  // as the one call of its table entry (`UNSIGNED_TO_SINGLE`), and the gap names that.
  test.each(['u2fst', 'u2fmix'])('%s: the converted value read as a word refuses', (name) => {
    expect(() => lift(name)).toThrow(`no model for the runtime helper '${UNSIGNED_TO_SINGLE}'`);
  });
});

// A callee declared to take a `float` is handed it in the next one general word (proto.ts
// `declaredCallArgs` `floats`), and the soft-float boundary reads that word as the float or refuses.
describe('a declared float parameter of an ordinary callee', () => {
  const prototypes: Prototypes = {
    h1: { params: ['int', 'float'], returnsVoid: true },
    h2: { params: ['double', 'float'], returnsVoid: true },
    h3: { params: ['int', 'int', 'int', 'int', 'float'], returnsVoid: true },
    h4: { params: ['float', 'double'], returnsVoid: true },
    g1: { params: ['float'], returns: 'float' },
  };
  const declared = (name: string) => decompile(name, asm, ARMV4T_AGBCC, { prototypes }).source;

  test.each([
    ['fpass1', 'void fpass1(s32 a0, float a1) {\n    h1(a0 + 1, a1);\n}\n'],
    ['fpass2', 'void fpass2(double a0, float a1) {\n    h2(a0, a1);\n}\n'],
    ['fpass3', 'void fpass3(float a0) {\n    h3(1, 2, 3, 4, a0);\n}\n'],
    ['fpass4', 'void fpass4(float a0, double a1) {\n    h4(a0, a1);\n}\n'],
  ])('%s: an argument passed on in its word', (name, source) => {
    expect(declared(name)).toBe(source);
  });

  test('a helper result handed to it', () => {
    expect(declared('fcallarg')).toBe(
      'float fcallarg(float a0, float a1) {\n    float v0;\n    v0 = a0 * a1;\n    return g1(v0);\n}\n',
    );
  });

  // A word loaded from memory is no float the ABI handed over whole; C would convert it at the call.
  test('a loaded word refuses', () => {
    expect(() => declared('fpassw')).toThrow("argument 2 of the call to 'h1' is a `float` its callee declares");
  });

  // `f32` is a project's typedef of `float` (proto.ts `floatingSpelling`): laid out as the keyword is.
  test('a parameter and a return spelled through a float typedef', () => {
    const g2: Prototypes = { g2: { params: ['f32'], returns: 'f32' } };
    expect(decompile('fcallf32', asm, ARMV4T_AGBCC, { prototypes: g2 }).source).toBe(
      'float fcallf32(float a0, float a1) {\n    float v0;\n    v0 = a0 - a1;\n    return g2(v0);\n}\n',
    );
  });

  // A float beside a struct passed by value is the next word after the struct's (aggregate.ts
  // `byValueCallArgs` carries `floats` as `declaredCallArgs` does).
  test('beside a struct passed by value', () => {
    const takeWF: Prototypes = {
      takeWF: {
        params: ['struct W', 'float'],
        byValueLayouts: { 0: { kind: 'struct', members: [{ name: 'x', type: 'u32' }] } },
        returnsVoid: true,
      },
    };
    expect(decompile('bvfloat', asm, ARMV4T_AGBCC, { prototypes: takeWF }).source).toBe(
      'void bvfloat(float a0) {\n    takeWF(gWs, a0);\n}\n',
    );
  });

  // THE FUNCTION'S OWN DECLARATION is what the candidate is compiled against: a word it types an
  // integer is no float it was handed (`void fpun(int x){ pf(*(float *)&x); }` is `bl pf` alone),
  // and a return it types an integer takes no float (`int fpunret(void)` returning `rf()`'s bits).
  test('an argument or a return the own declaration types an integer refuses', () => {
    const pf: Prototypes = { pf: { params: ['float'], returnsVoid: true }, rf: { params: [], returns: 'float' } };
    const own = (name: string, self: Prototypes[string]) =>
      decompile(name, asm, ARMV4T_AGBCC, { prototypes: { ...pf, [name]: self } }).source;
    expect(() => own('fpun', { params: ['int'], returnsVoid: true })).toThrow(
      "argument 1 of the call to 'pf' is a `float` its callee declares",
    );
    expect(() => own('fpunret', { params: [], returns: 'int' })).toThrow("'rf' is declared to return float");
    // …and the header's own entry, read beside the table (proto-context.ts `ownContextEntry`)
    expect(() =>
      decompile('fpun', asm, ARMV4T_AGBCC, { prototypes: pf, ownContextProto: { params: ['int'], returnsVoid: true } }),
    ).toThrow("argument 1 of the call to 'pf' is a `float` its callee declares");
    // CONTROL: declared as the float it is, or not declared, it lifts
    expect(own('fpun', { params: ['float'], returnsVoid: true })).toBe('void fpun(float a0) {\n    pf(a0);\n}\n');
    expect(decompile('fpun', asm, ARMV4T_AGBCC, { prototypes: pf }).source).toBe(
      'void fpun(float a0) {\n    pf(a0);\n}\n',
    );
  });
});

// agbcc from -O1 deletes a runtime helper call whose result nothing reads, so a word result still in
// r0 at a guessed call, read by nothing else, is that call's argument (core target.ts
// `deletesDeadLibcalls`, frontend/call-plan.ts).
describe("a helper's result handed to the guessed call after it", () => {
  test.each([
    ['divcall', 'void divcall(s32 a0, s32 a1) {\n    gv(a0 / a1);\n}\n'],
    ['modcall', 'void modcall(u32 a0, u32 a1) {\n    gv(a0 % a1);\n}\n'],
  ])('%s: the operation is passed, not deleted', (name, source) => {
    expect(lift(name)).toBe(source);
  });

  // `if (c) gv(s); else hv();` and `if (c) gv(s); else hv(s);` are the same bytes, so nothing picks
  // one call: every guessed call that reads the result is passed it, whichever the trim takes first
  // (frontend/ssa.ts `readByGuessedCallsAlone`). `gv(s); hv(s);` copies `s` back into r0 for `hv`.
  test.each([
    [
      'divsel',
      'void divsel(s32 a0, s32 a1, s32 a2) {\n    s32 v0;\n    v0 = a0 / a1;\n    if (a2 != 0) {\n        gv(v0);\n    } else {\n        hv(v0);\n    }\n}\n',
    ],
    [
      'divsel2',
      'void divsel2(s32 a0, s32 a1, s32 a2) {\n    s32 v0;\n    v0 = a0 / a1;\n    if (a2 != 0) {\n        gv(v0);\n    } else {\n        hv(v0);\n    }\n}\n',
    ],
    ['divtwo', 'void divtwo(s32 a0, s32 a1) {\n    s32 v0;\n    v0 = a0 / a1;\n    gv(v0);\n    hv(v0);\n}\n'],
  ])('%s: every guessed call reading the result is passed it', (name, source) => {
    expect(lift(name)).toBe(source);
  });

  // `s = a / b; gv(); return s;` and `gv(s); return s;` are the same bytes: a result read elsewhere
  // too stays the trim's leftover.
  test('a result something else reads is not passed', () => {
    expect(lift('divkeep')).toBe(
      's32 divkeep(s32 a0, s32 a1) {\n    s32 v0;\n    v0 = a0 / a1;\n    gv();\n    return v0;\n}\n',
    );
  });

  // At -O0 the dead call stays, so its result in r0 says nothing about the call after it.
  test('not where the compiler keeps a dead helper call', () => {
    const { deletesDeadLibcalls, ...kept } = ARMV4T_AGBCC.compilerBehaviors;
    expect(deletesDeadLibcalls).toBe(true);
    expect(decompile('divcall', asm, { ...ARMV4T_AGBCC, compilerBehaviors: kept }).source).toContain('gv();');
    expect(targetFor('agbcc', ['-O0']).target.compilerBehaviors.deletesDeadLibcalls).toBeUndefined();
    expect(targetFor('agbcc', ['-O1']).target.compilerBehaviors.deletesDeadLibcalls).toBe(true);
  });

  // A float handed to an undeclared callee as its bits: an implicit declaration would promote it to
  // a double (`bl __extendsfdf2`), so the call is fitted the `float` parameter the bytes need
  // (raise/floathelpers.ts `fitUndeclaredCalls`), and its result stays the `int` it is read as —
  // unless the function's own declaration returns it as a float.
  test('a float result into an undeclared callee is fitted a float parameter', () => {
    expect(lift('fcallu')).toBe(
      's32 fcallu(float a0, float a1) {\n    float v0;\n    v0 = a0 * a1;\n    return gu(v0);\n}\n',
    );
    const own = { params: ['float', 'float'], returns: 'float' };
    expect(decompile('fcallu', asm, ARMV4T_AGBCC, { ownContextProto: own }).source).toBe(
      'float fcallu(float a0, float a1) {\n    float v0;\n    v0 = a0 * a1;\n    return gu(v0);\n}\n',
    );
  });
});

// A FLOAT CROSSING A CALL NOTHING DECLARES (`UNDECLARED_CALLEE`), fitted the declaration the bytes
// need: each listing is agbcc -O2 (flags above) of the source beside it, the callee cast or declared
// there and declared nowhere the lift is told.
describe('an undeclared callee a float crosses', () => {
  const at = (name: string, body: string) => `\t.text\n\t.globl\t${name}\n\t.thumb_func\n${name}:\n${body}`;
  const fit = (name: string, body: string, own: Prototypes[string]) => {
    const target = at(name, body);
    const source = decompile(name, target, ARMV4T_AGBCC, { ownContextProto: own }).source;
    const cands = enumerateCandidates(name, target, ARMV4T_AGBCC, { ownContextProto: own, symbols: new Map() });
    const declared = new Set(cands.map((c) => renderDeclarations(c.symbolRefs ?? []).trim()));
    return { source, declared };
  };
  // `void fcallv(float a, float b){ ((void (*)(float))g1)(a * b); }`
  const FCALLV = '\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\tg1\n\tpop\t{r0}\n\tbx\tr0\n';
  test('a parameter: the product is passed as the float it is', () => {
    const own = { params: ['float', 'float'], returnsVoid: true };
    const { source, declared } = fit('fcallv', FCALLV, own);
    expect(source).toBe('void fcallv(float a0, float a1) {\n    g1(a0 * a1);\n}\n');
    expect(declared).toEqual(new Set(['int g1(float); /* fitted */']));
    // …named on the result, for a caller that prints the source with no declaration block
    expect(decompile('fcallv', at('fcallv', FCALLV), ARMV4T_AGBCC, { ownContextProto: own }).fittedCallees).toEqual([
      { name: 'g1', info: { name: 'g1', kind: 'code' }, fitted: { params: ['float'], returns: 'int' } },
    ]);
  });

  // THE PLAIN SOURCE WITH NO PROTOTYPE AT ALL — the web Playground's call (annotate, no context):
  // the lift prints `g1(a0 * a1)` with no diagnostic, so the fitted declaration is the only thing
  // that says the float crosses as a float, on the result AND on the trace report the Pipeline tab
  // reads, never on one alone
  test('the context-free annotate lift names the fitted declaration on the result and the trace', () => {
    const target = at('fcallv', FCALLV);
    const fitted = [{ name: 'g1', info: { name: 'g1', kind: 'code' }, fitted: { params: ['float'], returns: 'int' } }];
    const r = decompile('fcallv', target, ARMV4T_AGBCC, { onGap: 'annotate' });
    expect(r.source).toBe('void fcallv(float a0, float a1) {\n    g1(a0 * a1);\n}\n');
    expect(r.diagnostics).toEqual([]);
    expect(r.fittedCallees).toEqual(fitted);
    const traced = decompileTraced('fcallv', target, targetFor('agbcc', TOOLCHAIN_TARGETS.agbcc.canonicalFlags), {
      onGap: 'annotate',
    });
    expect(traced.source).toBe(r.source);
    expect(traced.report.fittedCallees).toEqual(fitted);
    expect(renderDeclarations(traced.report.fittedCallees)).toBe('int g1(float); /* fitted */\n');
  });

  // A MAP THAT NAMES THE CALLEE says nothing of its parameter types, so the fitted declaration is
  // still marked synthesized — the `[declared]` block a published score is read beside
  test('a callee the symbol map names is still a fitted, synthesized declaration', () => {
    const target = at('fcallv', FCALLV);
    const own = { params: ['float', 'float'], returnsVoid: true };
    const symbols = new Map([[0x08000100, [{ name: 'g1', kind: 'code' as const }]]]);
    const cands = enumerateCandidates('fcallv', target, ARMV4T_AGBCC, { ownContextProto: own, symbols });
    expect(cands.length).toBeGreaterThan(0);
    for (const c of cands) {
      expect(c.symbolRefs?.find((r) => r.name === 'g1')).toMatchObject({ synthesized: true, fitted: {} });
    }
  });

  // `float g1(); float fcallret(void){ return g1() * g1(); }` — only the return is a float, which
  // `float g1();` declares without a parameter list
  test('a return: read by a helper, it is the float the helper takes', () => {
    const body =
      '\tpush\t{r4, lr}\n\tbl\tg1\n\tadd\tr4, r0, #0\n\tbl\tg1\n\tadd\tr1, r0, #0\n\tadd\tr0, r4, #0\n' +
      '\tbl\t__mulsf3\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n';
    const { source, declared } = fit('fcallret', body, { params: [], returns: 'float' });
    expect(source).toBe('float fcallret(void) {\n    float v0;\n    v0 = g1();\n    return v0 * g1();\n}\n');
    expect(declared).toEqual(new Set(['float g1(); /* fitted */']));
  });

  // `int g(int, float); int fcallmix(int c, float a, float b){ return g(c, a * b); }` — an integer
  // word beside the float keeps the `int` an implicit declaration passes it as
  test('an integer word beside a float', () => {
    const body =
      '\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n\tadd\tr0, r1, #0\n\tadd\tr1, r2, #0\n\tbl\t__mulsf3\n' +
      '\tadd\tr1, r0, #0\n\tadd\tr0, r4, #0\n\tbl\tg\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n';
    const { source, declared } = fit('fcallmix', body, { params: ['int', 'float', 'float'], returns: 'int' });
    expect(source).toBe(
      's32 fcallmix(s32 a0, float a1, float a2) {\n    float v0;\n    v0 = a1 * a2;\n    return g(a0, v0);\n}\n',
    );
    expect(declared).toEqual(new Set(['int g(int, float); /* fitted */']));
  });

  // CONTROLS, each declining as it did with no fit at all
  test.each([
    // `int g1(int); int fcallw(float a, float b){ union { float f; int i; } u; u.f = a * b; g1(u.i); return u.i + 1; }`:
    // the product is also read as a word
    [
      'fcallw',
      '\tpush\t{r4, lr}\n\tbl\t__mulsf3\n\tadd\tr4, r0, #0\n\tadd\tr0, r4, #0\n\tbl\tg1\n\tadd\tr4, r4, #0x1\n' +
        '\tadd\tr0, r4, #0\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n',
      { params: ['float', 'float'], returns: 'int' },
    ],
    // `void fcall2(float a, float b){ ((void (*)(float))g1)(a * b); g1(5); }`: one declaration cannot
    // serve both calls, the second handing an integer
    [
      'fcall2',
      '\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\tg1\n\tmov\tr0, #0x5\n\tbl\tg1\n\tpop\t{r0}\n\tbx\tr0\n',
      { params: ['float', 'float'], returnsVoid: true },
    ],
    // `extern int gW; float g1(); float fcallrw(float a){ float r = g1(); gW = *(int *)&r; return r * a; }`:
    // the result is also stored as a word
    [
      'fcallrw',
      '\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n\tbl\tg1\n\tldr\tr1, .L3\n\tstr\tr0, [r1]\n\tadd\tr1, r4, #0\n' +
        '\tbl\t__mulsf3\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n\t.align\t2, 0\n.L3:\n\t.word\tgW\n',
      { params: ['float'], returns: 'float' },
    ],
    // `void x1(float a, float b){ ((void (*)(float))exit)(a * b); }`: a name no declaration can claim
    // (proto.ts `declarableName`) would compile against the builtin the block leaves in place
    [
      'x1',
      '\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\texit\n\tpop\t{r0}\n\tbx\tr0\n',
      { params: ['float', 'float'], returnsVoid: true },
    ],
    // `void v3t(float a, float b){ ((void (*)(float))v3)(a * b); }`: nor one the emitter names its own
    // locals with, whose declaration the block drops
    [
      'v3t',
      '\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\tv3\n\tpop\t{r0}\n\tbx\tr0\n',
      { params: ['float', 'float'], returnsVoid: true },
    ],
  ])(
    '%s: a float the bytes also read as a word, or handed to an undeclarable name, is fitted nothing',
    (name, body, own) => {
      expect(() => decompile(name, at(name, body), ARMV4T_AGBCC, { ownContextProto: own })).toThrow(
        'no model for the runtime helper',
      );
    },
  );

  // A CALLED NAME READ AS DATA is a function, so its bare name is its address: the word stored at it
  // is read through a cast (structure.ts `scalarGlobals`), with the fit or without one.
  // `void g1(float); int dr1(float a, float b){ g1(a * b); return *(int *)g1; }` and
  // `void g1(); int dr3(void){ g1(); return *(int *)g1; }`
  test.each([
    [
      'dr1',
      '\tpush\t{lr}\n\tbl\t__mulsf3\n\tbl\tg1\n\tldr\tr0, .L3\n\tldr\tr0, [r0]\n\tpop\t{r1}\n\tbx\tr1\n' +
        '\t.align\t2, 0\n.L3:\n\t.word\tg1\n',
      { params: ['float', 'float'], returns: 'int' },
      's32 dr1(float a0, float a1) {\n    g1(a0 * a1);\n    return *(s32 *)&g1;\n}\n',
    ],
    [
      'dr3',
      '\tpush\t{lr}\n\tbl\tg1\n\tldr\tr0, .L3\n\tldr\tr0, [r0]\n\tpop\t{r1}\n\tbx\tr1\n' +
        '\t.align\t2, 0\n.L3:\n\t.word\tg1\n',
      { params: [], returns: 'int' },
      's32 dr3(void) {\n    g1();\n    return *(s32 *)&g1;\n}\n',
    ],
  ])('%s: a word read at a called name is read through its address', (name, body, own, want) => {
    expect(decompile(name, at(name, body), ARMV4T_AGBCC, { ownContextProto: own }).source).toBe(want);
  });

  // `void g1(); void pm2(float a, float b, int *p){ float c = a * b; ((void (*)(int *, float))g1)(p, c);
  // ((void (*)(int, float))g1)(*p, c); }`: the floats agree, the word beside them is a pointer at one
  // call and an integer at the other, and one fitted declaration cannot serve both — a structure
  // decline (l3/symbol-refs.ts `fittedDeclarations`), not a spelling that dies after the fold
  test('a word beside the float that the calls hand as different types declines', () => {
    const body =
      '\tpush\t{r4, r5, lr}\n\tadd\tr5, r2, #0\n\tbl\t__mulsf3\n\tadd\tr4, r0, #0\n\tadd\tr0, r5, #0\n' +
      '\tadd\tr1, r4, #0\n\tbl\tg1\n\tldr\tr0, [r5]\n\tadd\tr1, r4, #0\n\tbl\tg1\n\tpop\t{r4, r5}\n' +
      '\tpop\t{r0}\n\tbx\tr0\n';
    const own = { params: ['float', 'float', 'int *'], returnsVoid: true };
    expect(() => decompile('pm2', at('pm2', body), ARMV4T_AGBCC, { ownContextProto: own })).toThrow(
      "the calls to 'g1', which nothing declares, hand it a float beside words of different types",
    );
  });
});
