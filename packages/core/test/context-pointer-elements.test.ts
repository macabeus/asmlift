// An element of an array the declaration context declares of POINTERS, spelled by the declared
// subscript: a read as `(s32)gArr[i]`, a store as `gArr[i] = (void *)v`
// (structure/structure.ts `pointerElementRead`, `intoPointerElement`; the gates are
// structure/declared-storage.ts `contextPointerElement` and structure/globalaccess.ts
// `bareArrayElement`). The bare `gArr[i]` is a pointer: `gArr[i] + 8` over
// `extern struct E *gArr[4];` adds eight `struct E`s (agbcc `add r0, #0x40`) and `gArr[i] < v`
// compares unsigned, so the element's value is never read without its cast, which the deref
// contract enforces on every tree (contracts.ts `assertDerefsTyped`).
//
// On agbcc the declared subscript is the source's own object: a subscript of an array is an
// ARRAY_REF and of any cast base a pointer sum (c-typeck.c `build_array_ref`), so
// `((s32 *)&gArr)[i]` loads the array's address after the index is scaled and the declared
// subscript before it, as the target does.
//
// The assembly is agbcc's own (-O2 -mthumb-interwork) for
//   struct E { int a; int b; };  extern struct E *gArr[4];  extern void (*gFns[4])(int);
//   extern struct E *gR[2][4];  extern struct E gE;  void G(void *);  void H(int);
//   void q_cmp(int i, struct E *v) { if (gArr[i] < v) H(1); }
//   void q_scmp(int i, int v) { if ((s32)gArr[i] < v) H(1); }
//   void q_st(int i, struct E *v) { gArr[i] = v; }
//   void q_sta(int i, int c) { if (c) gArr[i] = &gE; }
//   void q_inc(int i) { gArr[i]++; }
//   void q_call(int i, int x) { gFns[i](x); }
//   void q_pass(int i) { G(gArr[i]); }
//   void q_r2(int i, int j) { G(gR[i][j] + 1); }
//   void q_c0(void) { G(gArr[0] + 1); }
//   void q_c2(void) { G(gArr[2] + 1); }
//   void q_mem(int i) { H(gArr[i]->b); }
//   void q_copy(int i, int j) { gArr[i] = gArr[j]; }
//   void q_null(int i) { if (gArr[i] == 0) H(1); }
import { describe, expect, test } from 'vitest';

import { ContractError, assertDerefsTyped } from '../src/contracts';
import { T } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { decompile } from '../src/pipeline';
import { globalsFromContext, prototypesFromContext } from '../src/proto-context';
import { enumerateCandidates } from '../src/rank';
import type { SymbolInfo, SymbolMap } from '../src/symbols';
import { ARMV4T_AGBCC } from '../src/target';

const Q_CMP = `q_cmp:
\tpush\t{lr}
\tldr\tr2, .L4
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r2
\tldr\tr0, [r0]
\tcmp\tr0, r1
\tbcs\t.L3
\tmov\tr0, #0x1
\tbl\tH
.L3:
\tpop\t{r0}
\tbx\tr0
.L5:
.L4:
\t.word\tgArr
`;

const Q_SCMP = `q_scmp:
\tpush\t{lr}
\tldr\tr2, .L8
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r2
\tldr\tr0, [r0]
\tcmp\tr0, r1
\tbge\t.L7
\tmov\tr0, #0x1
\tbl\tH
.L7:
\tpop\t{r0}
\tbx\tr0
.L9:
.L8:
\t.word\tgArr
`;

const Q_ST = `q_st:
\tldr\tr2, .L11
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r2
\tstr\tr1, [r0]
\tbx\tlr
.L12:
.L11:
\t.word\tgArr
`;

const Q_STA = `q_sta:
\tpush\t{lr}
\tadd\tr2, r0, #0
\tcmp\tr1, #0
\tbeq\t.L14
\tldr\tr0, .L15
\tlsl\tr1, r2, #0x2
\tadd\tr1, r1, r0
\tldr\tr0, .L15+0x4
\tstr\tr0, [r1]
.L14:
\tpop\t{r0}
\tbx\tr0
.L16:
.L15:
\t.word\tgArr
\t.word\tgE
`;

const Q_INC = `q_inc:
\tldr\tr1, .L18
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r1
\tldr\tr1, [r0]
\tadd\tr1, r1, #0x8
\tstr\tr1, [r0]
\tbx\tlr
.L19:
.L18:
\t.word\tgArr
`;

const Q_CALL = `q_call:
\tpush\t{lr}
\tldr\tr2, .L21
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r2
\tldr\tr2, [r0]
\tadd\tr0, r1, #0
\tbl\t_call_via_r2
\tpop\t{r0}
\tbx\tr0
.L22:
.L21:
\t.word\tgFns
`;

const Q_PASS = `q_pass:
\tpush\t{lr}
\tldr\tr1, .L24
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r1
\tldr\tr0, [r0]
\tbl\tG
\tpop\t{r0}
\tbx\tr0
.L25:
.L24:
\t.word\tgArr
`;

const Q_R2 = `q_r2:
\tpush\t{lr}
\tldr\tr2, .L35
\tlsl\tr1, r1, #0x2
\tlsl\tr0, r0, #0x4
\tadd\tr1, r1, r0
\tadd\tr1, r1, r2
\tldr\tr0, [r1]
\tadd\tr0, r0, #0x8
\tbl\tG
\tpop\t{r0}
\tbx\tr0
.L36:
.L35:
\t.word\tgR
`;

const Q_C0 = `q_c0:
\tpush\t{lr}
\tldr\tr0, .L38
\tldr\tr0, [r0]
\tadd\tr0, r0, #0x8
\tbl\tG
\tpop\t{r0}
\tbx\tr0
.L39:
.L38:
\t.word\tgArr
`;

const Q_C2 = `q_c2:
\tpush\t{lr}
\tldr\tr0, .L41
\tldr\tr0, [r0, #0x8]
\tadd\tr0, r0, #0x8
\tbl\tG
\tpop\t{r0}
\tbx\tr0
.L42:
.L41:
\t.word\tgArr
`;

const Q_MEM = `q_mem:
\tpush\t{lr}
\tldr\tr1, .L44
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r1
\tldr\tr0, [r0]
\tldr\tr0, [r0, #0x4]
\tbl\tH
\tpop\t{r0}
\tbx\tr0
.L45:
.L44:
\t.word\tgArr
`;

const Q_COPY = `q_copy:
\tldr\tr2, .L47
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r2
\tlsl\tr1, r1, #0x2
\tadd\tr1, r1, r2
\tldr\tr1, [r1]
\tstr\tr1, [r0]
\tbx\tlr
.L48:
.L47:
\t.word\tgArr
`;

const Q_NULL = `q_null:
\tpush\t{lr}
\tldr\tr1, .L51
\tlsl\tr0, r0, #0x2
\tadd\tr0, r0, r1
\tldr\tr0, [r0]
\tcmp\tr0, #0
\tbne\t.L50
\tmov\tr0, #0x1
\tbl\tH
.L50:
\tpop\t{r0}
\tbx\tr0
.L52:
.L51:
\t.word\tgArr
`;

const DECLS =
  'struct E { int a; int b; };\nextern void G(void *);\nextern void H(int);\nextern struct E gE;\n' +
  'void q_cmp(int i, struct E *v);\nvoid q_scmp(int i, int v);\nvoid q_st(int i, struct E *v);\n' +
  'void q_sta(int i, int c);\nvoid q_inc(int i);\nvoid q_call(int i, int x);\nvoid q_pass(int i);\n' +
  'void q_r2(int i, int j);\nvoid q_c0(void);\nvoid q_c2(void);\nvoid q_mem(int i);\n' +
  'void q_copy(int i, int j);\nvoid q_null(int i);\n';
/** The three arrays as the project declares them: of pointers. */
const POINTERS = 'extern struct E *gArr[4];\nextern void (*gFns[4])(int);\nextern struct E *gR[2][4];\n';

/** One array as a map states it from DWARF: four-byte elements with no sign, the element being no
 *  base type. */
const array = (name: string, dims: number[], more: Partial<SymbolInfo> = {}): SymbolInfo => ({
  name,
  kind: 'data',
  declared: true,
  shape: 'array',
  elemSize: 4,
  dims,
  ...more,
});
const MAP: SymbolMap = new Map([
  [0x3000000, [array('gArr', [4])]],
  [0x3000010, [array('gFns', [4])]],
  [0x3000020, [array('gR', [2, 4])]],
]);

const optsFor = (arrays: string, symbols: SymbolMap | null = MAP) => ({
  contextGlobals: globalsFromContext(DECLS + arrays, 'c'),
  prototypes: prototypesFromContext(DECLS + arrays, 'c'),
  ...(symbols !== null ? { symbols } : {}),
});
const lift = (name: string, asm: string, arrays = POINTERS, symbols: SymbolMap | null = MAP): string =>
  decompile(name, asm, ARMV4T_AGBCC, optsFor(arrays, symbols)).source;

/** A subscript of one of the three arrays by its own name that is neither read under an integer
 *  cast nor the whole target of a store: the pointer itself, in an expression. */
const BARE_POINTER = /(?<!\((?:s32|u32)\))\b(?:gArr|gFns|gR)\[/;
const bareReads = (source: string): string[] =>
  source
    .split('\n')
    .map((line) => line.replace(/^(\s*(?:if \(.*\) )?)\*?(?:gArr|gFns|gR)(?:\[[^\]]*\])* = \(void \*\)/, '$1STORE = '))
    .filter((line) => BARE_POINTER.test(line) || /(?<!\((?:s32|u32)\))\*(?:gArr|gFns|gR)\b/.test(line));

describe('an element of an array the context declares of pointers', () => {
  test('is read by the declared subscript under a cast to the integer the assembly reads', () => {
    expect(lift('q_pass', Q_PASS)).toContain('G((s32)gArr[a0]);');
    // a member of what it points at is reached through the integer too
    expect(lift('q_mem', Q_MEM)).toContain('H(((s32 *)(s32)gArr[a0])[1]);');
    // a constant subscript, and the first element
    expect(lift('q_c2', Q_C2)).toContain('G((s32)gArr[2] + 8);');
    expect(lift('q_c0', Q_C0)).toContain('G((s32)*gArr + 8);');
    // both declared subscripts of a rank-2 array
    expect(lift('q_r2', Q_R2)).toContain('G((s32)gR[a0][a1] + 8);');
  });

  test('compares as the integer the branch compared, never as the pointer', () => {
    // `bge`: signed. The bare `gArr[a0] < a1` compares a pointer with an integer, unsigned.
    expect(lift('q_scmp', Q_SCMP)).toContain('if ((s32)gArr[a0] < a1) H(1);');
    // `bcs`: unsigned, which the unsigned parameter states
    expect(lift('q_cmp', Q_CMP)).toMatch(/void q_cmp\(s32 a0, u32 a1\) \{\n {4}if \(\(s32\)gArr\[a0\] < a1\) H\(1\);/);
    expect(lift('q_null', Q_NULL)).toContain('if ((s32)gArr[a0] == 0) H(1);');
  });

  test('is stored through `void *`, which every pointer element takes', () => {
    expect(lift('q_st', Q_ST)).toContain('gArr[a0] = (void *)a1;');
    expect(lift('q_sta', Q_STA)).toContain('if (a1 != 0) gArr[a0] = (void *)&gE;');
    expect(lift('q_copy', Q_COPY)).toContain('gArr[a0] = (void *)(s32)gArr[a1];');
  });

  test('is stepped in bytes: no compound assignment scales by the pointee', () => {
    // `gArr[a0] += 8` adds eight `struct E`s; the target's `add r1, #0x8` is one
    const r = lift('q_inc', Q_INC);
    expect(r).toContain('gArr[a0] = (void *)((s32)gArr[a0] + 8);');
    for (const c of enumerateCandidates('q_inc', Q_INC, ARMV4T_AGBCC, optsFor(POINTERS))) {
      expect(c.source, c.variations.join('/')).not.toMatch(/gArr\[a0\]\s*(?:\+=|\+\+|-=|--)/);
    }
  });

  test('that points at a function is called through the integer', () => {
    expect(lift('q_call', Q_CALL)).toMatch(/\(\(s32 \(\*\)\(\)\)\(s32\)gFns\[a0\]\)\(a1/);
  });

  test('is never read bare by any candidate, with the map or with the shape the assembly evidences', () => {
    const all: [string, string][] = [
      ['q_cmp', Q_CMP],
      ['q_scmp', Q_SCMP],
      ['q_st', Q_ST],
      ['q_sta', Q_STA],
      ['q_inc', Q_INC],
      ['q_call', Q_CALL],
      ['q_pass', Q_PASS],
      ['q_r2', Q_R2],
      ['q_c0', Q_C0],
      ['q_c2', Q_C2],
      ['q_mem', Q_MEM],
      ['q_copy', Q_COPY],
      ['q_null', Q_NULL],
    ];
    for (const symbols of [MAP, null]) {
      for (const [name, asm] of all) {
        const cands = enumerateCandidates(name, asm, ARMV4T_AGBCC, optsFor(POINTERS, symbols));
        expect(cands.length, name).toBeGreaterThan(0);
        for (const c of cands) {
          expect(bareReads(c.source), `${name} ${symbols ? 'map' : 'no map'} ${c.variations.join('/')}`).toEqual([]);
        }
      }
    }
  });

  test('the shape the assembly evidences takes the declared subscript too, with no map', () => {
    expect(lift('q_pass', Q_PASS, POINTERS, null)).toContain('G((s32)gArr[a0]);');
    expect(lift('q_sta', Q_STA, POINTERS, null)).toContain('if (a1 != 0) gArr[a0] = (void *)&gE;');
    // …where the context reads every extent, as an evidenced integer shape asks
    const unread = lift('q_pass', Q_PASS, 'enum { N = 4 };\nextern struct E *gArr[N];\n', null);
    expect(unread).toContain('G(((s32 *)&gArr)[a0]);');
  });

  test('a map array stands on an extent the context does not read, and on any way the pointer is written', () => {
    for (const arrays of [
      'enum { N = 4 };\nextern struct E *gArr[N];\n',
      'extern struct E *gArr[UNEXPANDED];\n',
      'extern struct E *const gArr[];\n',
      'typedef struct E *EP;\nextern EP gArr[4];\n',
      'typedef struct E *EArr[4];\nextern EArr gArr;\n',
      'typedef struct E *EP __attribute__((aligned(4)));\nextern EP gArr[4];\n',
    ]) {
      expect(lift('q_pass', Q_PASS, arrays), arrays).toContain('G((s32)gArr[a0]);');
    }
  });

  test('keeps the cast where the context declares another rank, another extent or no pointer', () => {
    const cast = 'G(((s32 *)&gArr)[a0]);';
    // another rank: one subscript of `gArr[2][2]` is a row
    expect(lift('q_pass', Q_PASS, 'extern struct E *gArr[2][2];\n')).toContain(cast);
    // another inner extent than the map's
    expect(lift('q_r2', Q_R2, 'extern struct E *gR[2][8];\n')).not.toMatch(/gR\[a0\]/);
    // a four-byte struct element is no pointer: `(s32)gArr[a0]` converts no struct
    expect(lift('q_pass', Q_PASS, 'struct W { int w; };\nextern struct W gArr[4];\n')).toContain(cast);
    // an element this reads no type of
    expect(lift('q_pass', Q_PASS, 'extern UNREAD gArr[4];\n')).toContain(cast);
    // an old-style definition's parameter of the array's name declares no global: the context's
    // array is of floats, and `(s32)gArr[a0]` would convert one
    const oldStyle = 'extern float gArr[4];\nint k(a, gArr) int a; int *gArr[4]; { return a; }\n';
    expect(globalsFromContext(oldStyle, 'c').arrayElementStorage?.get('gArr')).toEqual({
      storage: { kind: 'float', bytes: 4 },
      dims: [4],
    });
    expect(lift('q_pass', Q_PASS, oldStyle)).toContain(cast);
    // a map that states another element width
    const bytes: SymbolMap = new Map([[0x3000000, [array('gArr', [16], { elemSize: 1, elemSigned: false })]]]);
    expect(lift('q_pass', Q_PASS, POINTERS, bytes)).toContain(cast);
  });

  test('keeps the cast with no context: a map element of no base type may be a struct or an enum', () => {
    const opts = { symbols: MAP, prototypes: prototypesFromContext(DECLS, 'c') };
    expect(decompile('q_pass', Q_PASS, ARMV4T_AGBCC, opts).source).toContain('G(((s32 *)&gArr)[a0]);');
    expect(decompile('q_st', Q_ST, ARMV4T_AGBCC, opts).source).toContain('((s32 *)&gArr)[a0] = a1;');
  });

  test('keeps the cast under C++, which converts `void *` into no typed pointer element', () => {
    const cpp = { ...ARMV4T_AGBCC, dialect: 'c++' as const };
    expect(decompile('q_st', Q_ST, cpp, optsFor(POINTERS)).source).toContain('((s32 *)&gArr)[a0] = a1;');
    expect(decompile('q_pass', Q_PASS, cpp, optsFor(POINTERS)).source).toContain('((s32 *)&gArr)[a0]');
  });
});

describe('an old-style definition behind a parenthesised declarator', () => {
  test('declares no global by its parameter declarations', () => {
    for (const definition of [
      'int (k)(a, gArr) int a; int *gArr[4]; { return 0; }\n',
      'int *(k(a, gArr)) int a; int *gArr[4]; { return 0; }\n',
      'int (*k(a, gArr))() int a; int *gArr[4]; { return 0; }\n',
      'int (*k(a, gArr))(int) int a; int *gArr[4]; { return 0; }\n',
    ]) {
      const context = 'extern float gArr[4];\n' + definition;
      expect(globalsFromContext(context, 'c').arrayElementStorage?.get('gArr'), definition).toEqual({
        storage: { kind: 'float', bytes: 4 },
        dims: [4],
      });
      // `(s32)gArr[a0]` over the float array converts a float
      expect(lift('q_pass', Q_PASS, context), definition).toContain('G(((s32 *)&gArr)[a0]);');
    }
  });
});

describe('the deref contract on a pointer element', () => {
  const element: Expr = {
    k: 'index',
    base: { k: 'var', name: 'gArr' },
    idx: { k: 'var', name: 'a0' },
    width: 4,
    signed: true,
  };
  const sfnWith = (body: Stmt[], elem = T.ptr(T.void())): SFn => ({
    name: 'f',
    params: [{ name: 'a0', type: T.s(32) }],
    locals: [],
    retType: T.void(),
    body,
    globals: [{ name: 'gArr', type: T.ptr(elem) }],
  });
  const call = (arg: Expr): Stmt => ({ k: 'exprstmt', value: { k: 'call', fn: 'G', args: [arg] } });
  const plus8 = (e: Expr): Expr => ({ k: 'bin', op: '+', l: e, r: { k: 'const', value: 8 } });

  test('refuses the bare element under arithmetic, a compare or as an argument', () => {
    for (const bare of [
      call(plus8(element)),
      call(element),
      { k: 'if', cond: { k: 'bin', op: '<', l: element, r: { k: 'var', name: 'a0' } }, then: [], else: [] } as Stmt,
      // the value another element's store takes
      { k: 'store', lval: element, value: { ...element, idx: { k: 'const', value: 1 } } } as Stmt,
    ]) {
      expect(() => assertDerefsTyped(sfnWith([bare]))).toThrow(ContractError);
    }
  });

  test('takes the element under a cast, and as the whole target of a store', () => {
    const read: Expr = { k: 'cast', to: T.s(32), e: element };
    expect(() => assertDerefsTyped(sfnWith([call(plus8(read))]))).not.toThrow();
    const store: Stmt = { k: 'store', lval: element, value: { k: 'cast', to: T.ptr(T.void()), e: plus8(read) } };
    expect(() => assertDerefsTyped(sfnWith([store]))).not.toThrow();
  });

  test('refuses one element node shared between a spelled position and a bare one', () => {
    const read: Expr = { k: 'cast', to: T.s(32), e: element };
    // the store's own target, read bare in its value
    const self: Stmt = { k: 'store', lval: element, value: plus8(element) };
    expect(() => assertDerefsTyped(sfnWith([self]))).toThrow(ContractError);
    // under a cast in one statement and bare in another, in either order
    expect(() => assertDerefsTyped(sfnWith([call(read), call(plus8(element))]))).toThrow(ContractError);
    expect(() => assertDerefsTyped(sfnWith([call(plus8(element)), call(read)]))).toThrow(ContractError);
    // shared between two spelled positions: a cast node used twice, and a target read under a cast
    expect(() => assertDerefsTyped(sfnWith([call(read), call(plus8(read))]))).not.toThrow();
    const update: Stmt = { k: 'store', lval: element, value: { k: 'cast', to: T.ptr(T.void()), e: plus8(read) } };
    expect(() => assertDerefsTyped(sfnWith([update]))).not.toThrow();
  });

  test('leaves an integer array and a local of the same name alone', () => {
    expect(() => assertDerefsTyped(sfnWith([call(plus8(element))], T.s(32)))).not.toThrow();
    const shadowed = { ...sfnWith([call(plus8(element))]), locals: [{ name: 'gArr', type: T.ptr(T.s(32)) }] };
    expect(() => assertDerefsTyped(shadowed)).not.toThrow();
  });
});
