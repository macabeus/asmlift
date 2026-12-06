// The globals a declaration context declares as pointers (src/proto-context.ts
// `globalsFromContext`, `ContextGlobals.pointers`): C scales arithmetic on such an object's value
// by its pointee, so a byte offset added to it must be spelled through a byte cast.
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import { globalsFromContext } from '../src/proto-context';
import { enumerateCandidates } from '../src/rank';
import type { SymbolMap } from '../src/symbols';
import { ARMV4T_AGBCC } from '../src/target';

describe('pointer objects a declaration context declares', () => {
  const ctx = `
typedef unsigned char u8;
typedef unsigned int u32;
struct S { u32 a; u8 b; };
typedef struct S *SP;
typedef SP SP2;
typedef u8 *P8 __attribute__((aligned(4)));
typedef u8 Row[4];
extern struct S *g;
extern u8 *h;
extern SP k;
extern SP2 k2;
extern P8 pa;
extern void (*cb)(void);
extern u8 (*gRow)[4];
extern u8 *gPtrs[4];
extern Row gRowT;
extern u32 n;
extern struct S s;
extern u8 arr[8];
extern UNEXPANDED_MACRO gMacro;
extern __typeof__(g) gT;
extern __typeof__(struct S *) gT2;
void fn(void);
u8 *fnp(void);
`;
  const { pointers } = globalsFromContext(ctx, 'c');

  test('a pointer, through a typedef or an attributed one, and a function pointer are pointers', () => {
    expect([...(pointers ?? [])].sort()).toEqual(['cb', 'g', 'gRow', 'h', 'k', 'k2', 'pa'].sort());
  });

  test('a scalar, a struct, an array of pointers, an array typedef, a function and an unread type are not', () => {
    for (const name of ['n', 's', 'arr', 'gPtrs', 'gRowT', 'gMacro', 'fn', 'fnp']) {
      expect(pointers?.has(name), name).toBe(false);
    }
  });

  test('an object typed by __typeof__ is declared with a type nothing reads, never left undeclared', () => {
    // left undeclared, the name takes the plain world's bare spelling, `gT + 38` over a struct
    // pointer; read as `unread`, every access to it is spelled through a cast
    const g = globalsFromContext(ctx, 'c');
    for (const name of ['gT', 'gT2']) {
      expect(g.declared.has(name), name).toBe(true);
      expect(g.storage.get(name), name).toEqual({ kind: 'unread' });
    }
  });
});

/** agbcc's `k(gF->arr[i])` with `arr` at 0x26 of a 72-byte struct: the pool loads `gF`'s value and
 *  adds the member's offset in bytes. */
const READ =
  'q_r:\n\tpush\t{lr}\n\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x18\n\tldr\tr1, .L3\n\tldr\tr1, [r1]\n' +
  '\tadd\tr1, r1, #0x26\n\tadd\tr1, r1, r0\n\tldrb\tr0, [r1]\n\tbl\tk\n\tpop\t{r0}\n\tbx\tr0\n' +
  '.L3:\n\t.word\tgF\n';
/** agbcc's `gP = &gE[i - 13]` over an 8-byte struct: the element offset is in bytes too. */
const ELEM =
  'q_s:\n\tldr\tr2, .L3\n\tldr\tr1, .L3+0x4\n\tlsl\tr0, r0, #0x3\n\tsub\tr0, r0, #0x68\n' +
  '\tldr\tr1, [r1]\n\tadd\tr1, r1, r0\n\tstr\tr1, [r2]\n\tbx\tlr\n.L3:\n\t.word\tgP\n\t.word\tgE\n';
const CTX = globalsFromContext(
  'typedef unsigned char u8;\nstruct FSD { u8 pad0[0x26]; u8 arr[8]; u8 more[0x1a]; };\n' +
    'struct E { u8 a; u8 pad[3]; void *p; };\nextern struct FSD *gF;\nextern struct E *gE, *gP;\n',
  'c',
);
const PROTOS = {
  q_r: { params: ['u8'], returnsVoid: true },
  q_s: { params: ['int'], returnsVoid: true },
  k: { params: 1, returnsVoid: true },
};
const POINTER_MAP: SymbolMap = new Map([
  [0x3000000, [{ name: 'gF', kind: 'data', shape: 'pointer', size: 4 }]],
  [0x3000004, [{ name: 'gE', kind: 'data', shape: 'pointer', size: 4 }]],
  [0x3000008, [{ name: 'gP', kind: 'data', shape: 'pointer', size: 4 }]],
]);

describe('a pointer the context declares and the map does not describe', () => {
  test('one declared through __typeof__ reads as an unread object, its arithmetic in integers', () => {
    const typed = globalsFromContext(
      'typedef unsigned char u8;\nstruct FSD { u8 pad0[0x26]; u8 arr[8]; u8 more[0x1a]; };\n' +
        'extern struct FSD *gF0;\nextern __typeof__(gF0) gF;\n',
      'c',
    );
    const r = decompile('q_r', READ, ARMV4T_AGBCC, { contextGlobals: typed, prototypes: PROTOS }).source;
    expect(r).toContain('*(s32 *)&gF + 38');
    expect(r).not.toMatch(/[^&]gF \+/);
  });

  test('a byte offset added to its value is spelled through a byte cast, never on the bare name', () => {
    // the bare `gF + 38` adds 38 structs, as `k(*(u8 *)(gF + 38 + a0))` and
    // `gP = gE + ((a0 << 3) - 104)` would
    const r = decompile('q_r', READ, ARMV4T_AGBCC, { contextGlobals: CTX, prototypes: PROTOS }).source;
    expect(r).toContain('(u8 *)gF + 38');
    expect(r).not.toMatch(/[^)]gF \+/);
    const e = decompile('q_s', ELEM, ARMV4T_AGBCC, { contextGlobals: CTX, prototypes: PROTOS }).source;
    expect(e).toContain('(u8 *)gE + ');
    expect(e).not.toMatch(/[^)]gE \+/);
  });

  test('it lifts as a map shape:pointer declaration of the same names does', () => {
    for (const [name, asm] of [
      ['q_r', READ],
      ['q_s', ELEM],
    ] as const) {
      expect(decompile(name, asm, ARMV4T_AGBCC, { contextGlobals: CTX, prototypes: PROTOS }).source, name).toBe(
        decompile(name, asm, ARMV4T_AGBCC, { symbols: POINTER_MAP, prototypes: PROTOS }).source,
      );
    }
  });

  test('every ranked candidate spells it in bytes beside a map entry with no shape', () => {
    // a map entry with no shape (a symtab-only name) declares none: the context's pointer stands
    const map: SymbolMap = new Map([[0x3000000, [{ name: 'gF', kind: 'data', size: 4 }]]]);
    const cands = enumerateCandidates('q_r', READ, ARMV4T_AGBCC, {
      symbols: map,
      contextGlobals: CTX,
      prototypes: PROTOS,
    });
    expect(cands.length).toBeGreaterThan(0);
    for (const c of cands) {
      expect(c.source, c.variations.join('/')).not.toMatch(/[^)]gF \+/);
    }
  });

  test('a map shape that disagrees with the context degrades to the name, and the context pointer stands', () => {
    // the output compiles against the context, so a map `shape:'scalar'` kept beside its struct
    // pointer would spell `gF + 38`, which C scales by the struct; every ranked candidate spells it
    // in bytes
    for (const shape of ['scalar', 'array', 'struct'] as const) {
      const map: SymbolMap = new Map([[0x3000000, [{ name: 'gF', kind: 'data', shape, size: 4 }]]]);
      const opts = { symbols: map, contextGlobals: CTX, prototypes: PROTOS };
      expect(decompile('q_r', READ, ARMV4T_AGBCC, opts).source, shape).toContain('(u8 *)gF + 38');
      for (const c of enumerateCandidates('q_r', READ, ARMV4T_AGBCC, opts)) {
        expect(c.source, `${shape} ${c.variations.join('/')}`).not.toMatch(/[^)]gF \+/);
      }
    }
  });
});

/** agbcc's `G(gArr[i] + 1)` over `extern struct E *gArr[4];` (an 8-byte E): the element is loaded
 *  by index and its value takes the pointer arithmetic, in bytes. */
const PTR_ELEMENT =
  'q_arr:\n\tpush\t{lr}\n\tldr\tr1, .L9\n\tlsl\tr0, r0, #0x2\n\tadd\tr0, r0, r1\n\tldr\tr0, [r0]\n' +
  '\tadd\tr0, r0, #0x8\n\tbl\tG\n\tpop\t{r0}\n\tbx\tr0\n.L9:\n\t.word\tgArr\n';
/** agbcc's `G(gH[i])` over a halfword array, read zero-extended. */
const HALF_ELEMENT =
  'q_h:\n\tpush\t{lr}\n\tldr\tr1, .L9\n\tlsl\tr0, r0, #0x1\n\tadd\tr0, r0, r1\n\tldrh\tr0, [r0]\n' +
  '\tbl\tG\n\tpop\t{r0}\n\tbx\tr0\n.L9:\n\t.word\tgH\n';

describe('an array the context declares, spelled by an index the assembly evidences', () => {
  const protos = {
    q_arr: { params: ['int'], returnsVoid: true },
    q_h: { params: ['int'], returnsVoid: true },
    G: { params: 1, returnsVoid: true },
  };
  const lift = (asm: string, name: string, ctx: string) =>
    decompile(name, asm, ARMV4T_AGBCC, {
      contextGlobals: globalsFromContext(`typedef unsigned short u16;\ntypedef short s16;\n${ctx}`, 'c'),
      prototypes: protos,
    }).source;

  test('reads one element of each array as its storage, a pointer or a struct element as unread', () => {
    const g = globalsFromContext(
      'typedef unsigned short u16;\nstruct E { int a; int b; };\ntypedef struct E *EP;\n' +
        'extern u16 gT[][8];\nextern struct E *gP[4];\nextern EP gQ[2];\nextern struct E gS[2];\nextern u16 gN;\n',
      'c',
    );
    expect(g.arrayElementStorage?.get('gT')).toEqual({
      storage: { kind: 'integer', bytes: 2, signed: false },
      dims: [null, 8],
    });
    for (const name of ['gP', 'gQ', 'gS']) {
      expect(g.arrayElementStorage?.get(name)?.storage, name).toEqual({ kind: 'unread' });
    }
    expect(g.arrayElementStorage?.has('gN')).toBe(false);
  });

  test('an element that is a pointer is stated one, however the array or the pointer is written', () => {
    const g = globalsFromContext(
      'typedef unsigned char u8;\ntypedef unsigned int u32;\nstruct E { int a; int b; };\n' +
        'typedef struct E *EP;\ntypedef u8 *P8 __attribute__((aligned(4)));\n' +
        'typedef struct E *EArr[4];\ntypedef struct E EVal[4];\nenum { N = 4 };\n' +
        'extern struct E *gP[4];\nextern const u8 *const gC[];\nextern EP gQ[2];\nextern P8 gA[2];\n' +
        'extern EArr gT;\nextern void (*gF[3])(int);\nextern struct E *gR[2][4];\nextern struct E *gN[N];\n' +
        'extern u8 (*gRows[4])[8];\n' +
        'extern struct E gS[2];\nextern EVal gV;\nextern u32 gW[4];\nextern u8 gB[2][4];\nextern UNREAD gM[4];\n' +
        'extern struct E *gPtr;\n',
      'c',
    );
    const at = (name: string) => g.arrayElementStorage?.get(name);
    expect(at('gP')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [4] });
    expect(at('gC')).toEqual({ storage: { kind: 'unread' }, pointer: true, constant: true, dims: [null] });
    expect(at('gQ')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [2] });
    expect(at('gA')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [2] });
    expect(at('gT')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [4] });
    expect(at('gF')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [3] });
    expect(at('gR')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [2, 4] });
    expect(at('gN')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [undefined] });
    expect(at('gRows')).toEqual({ storage: { kind: 'unread' }, pointer: true, dims: [4] });
    // a struct element is unread too, and no pointer; an integer or an unread element is none
    for (const name of ['gS', 'gV', 'gW', 'gB', 'gM']) {
      expect(at(name)?.pointer, name).toBeUndefined();
    }
    expect(at('gS')?.storage).toEqual({ kind: 'unread' });
    expect(at('gM')?.storage).toEqual({ kind: 'unread' });
    // a pointer object is no array
    expect(at('gPtr')).toBeUndefined();
  });

  test('an element that is a pointer is read under a cast, its byte offset added in integers', () => {
    // spelled by the shape the assembly evidences (`s32 gArr[]`), the bare `gArr[a0] + 8` compiled
    // against the context adds eight `struct E`s: agbcc emits `add r0, #0x40`. The declared
    // subscript is read as the integer it holds (context-pointer-elements.test.ts)
    const r = lift(PTR_ELEMENT, 'q_arr', 'struct E { int a; int b; };\nextern struct E *gArr[4];\n');
    expect(r).toContain('G((s32)gArr[a0] + 8)');
    expect(r).not.toContain('G(gArr[');
  });

  test('an integer element keeps the bare spelling where the context agrees, and the cast where its sign does not', () => {
    expect(lift(HALF_ELEMENT, 'q_h', 'extern u16 gH[8];\n')).toContain('G(gH[a0])');
    // over `s16`, the bare `gH[a0]` reads with `ldrsh`
    expect(lift(HALF_ELEMENT, 'q_h', 'extern s16 gH[8];\n')).toContain('((u16 *)&gH)[a0]');
  });

  /** gArr as a map states it: shape `array` of 4-byte elements, the sign as given. */
  const mapOf = (elemSigned?: boolean): SymbolMap =>
    new Map([
      [
        0x3000000,
        [
          {
            name: 'gArr',
            kind: 'data',
            declared: true,
            size: 16,
            shape: 'array',
            elemSize: 4,
            ...(elemSigned === undefined ? {} : { elemSigned }),
            dims: [4],
          },
        ],
      ],
    ]);
  const ctxArr = 'struct E { int a; int b; };\nextern struct E *gArr[4];\n';

  /** `gArr[…]` read as the pointer it is declared: with no integer cast on the subscript. */
  const BARE_ELEMENT = /(?<!\((?:s32|u32)\))\bgArr\[/;

  test('a map array the context declares of pointers reads its element under a cast in every candidate', () => {
    // read as the map states it, an integer element beside the context's pointer element spells the
    // bare `gArr[a0] + 8`, which adds eight `struct E`s against the declaration the output compiles with
    const opts = {
      symbols: mapOf(false),
      contextGlobals: globalsFromContext(ctxArr, 'c'),
      prototypes: protos,
    };
    expect(decompile('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, opts).source).toContain('G((s32)gArr[a0] + 8)');
    for (const c of enumerateCandidates('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, opts)) {
      expect(c.source, c.variations.join('/')).not.toMatch(BARE_ELEMENT);
    }
  });

  test('a map array the context declares with an extent it cannot read stays the witness', () => {
    // an unexpanded `extern u16 gH[COUNT];` states the map's element and no extent, so nothing contradicts it
    const map: SymbolMap = new Map([
      [
        0x3000000,
        [{ name: 'gH', kind: 'data', declared: true, shape: 'array', elemSize: 2, elemSigned: false, dims: [4] }],
      ],
    ]);
    const contextGlobals = globalsFromContext('typedef unsigned short u16;\nextern u16 gH[COUNT];\n', 'c');
    expect(contextGlobals.declared.has('gH')).toBe(true);
    expect(contextGlobals.arrayElementStorage?.get('gH')).toEqual({
      storage: { kind: 'integer', bytes: 2, signed: false },
      dims: [undefined],
    });
    expect(
      decompile('q_h', HALF_ELEMENT, ARMV4T_AGBCC, { symbols: map, contextGlobals, prototypes: protos }).source,
    ).toContain('G(gH[a0])');
  });

  test('a map array the context declares of pointers is read under a cast however the extent or the array is written', () => {
    // an extent this reads no constant of still states the element, and so does an array typedef:
    // read as the map's integer, the bare `gArr[a0] + 8` adds eight `struct E`s (agbcc `add r0, #0x40`)
    const S = 'struct E { int a; int b; };\n';
    for (const ctx of [
      `${S}enum { N = 4 };\nextern struct E *gArr[N];\n`,
      `${S}extern struct E *gArr[sizeof(int)];\n`,
      `${S}typedef struct E *EArr[4];\nextern EArr gArr;\n`,
      `${S}typedef struct E *EArr[];\nextern EArr gArr;\n`,
    ]) {
      const contextGlobals = globalsFromContext(ctx, 'c');
      expect(contextGlobals.arrayElementStorage?.get('gArr')?.storage, ctx).toEqual({ kind: 'unread' });
      const opts = { symbols: mapOf(false), contextGlobals, prototypes: protos };
      expect(decompile('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, opts).source, ctx).toContain('G((s32)gArr[a0] + 8)');
      for (const c of enumerateCandidates('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, opts)) {
        expect(c.source, c.variations.join('/')).not.toMatch(BARE_ELEMENT);
      }
    }
    // the integer array a typedef states agrees with the map, and another rank contradicts it
    const u32 = 'typedef unsigned int u32;\n';
    const agreeing = globalsFromContext(`${u32}typedef u32 W4[4];\nextern W4 gArr;\n`, 'c');
    expect(
      decompile('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, {
        symbols: mapOf(false),
        contextGlobals: agreeing,
        prototypes: protos,
      }).source,
    ).toContain('G(gArr[a0] + 8)');
    const ranked = globalsFromContext(`${u32}extern u32 gArr[4][COUNT];\n`, 'c');
    expect(
      decompile('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, {
        symbols: mapOf(false),
        contextGlobals: ranked,
        prototypes: protos,
      }).source,
    ).toContain('((s32 *)&gArr)[a0] + 8');
  });

  test('a map array whose element is no base type is never read bare, with or without a context', () => {
    // DWARF states no sign for a pointer element (gba-kit `variableShape`), and `struct E *gArr[4]`
    // is a 4-byte element like a u32's: read as one, `gArr[a0] + 8` scaled by the pointee
    // with no context the element may be a struct or an enum as well, and keeps the array cast;
    // one the context declares a pointer is read by its subscript, under the integer cast
    for (const contextGlobals of [undefined, globalsFromContext(ctxArr, 'c')]) {
      const opts = { symbols: mapOf(undefined), prototypes: protos, ...(contextGlobals ? { contextGlobals } : {}) };
      expect(decompile('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, opts).source).toContain(
        contextGlobals ? 'G((s32)gArr[a0] + 8)' : '((s32 *)&gArr)[a0] + 8',
      );
      for (const c of enumerateCandidates('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, opts)) {
        expect(c.source, c.variations.join('/')).not.toMatch(BARE_ELEMENT);
      }
    }
    // …and one that states its integer element is, where no context says otherwise
    expect(
      decompile('q_arr', PTR_ELEMENT, ARMV4T_AGBCC, { symbols: mapOf(false), prototypes: protos }).source,
    ).toContain('G(gArr[a0] + 8)');
  });
});
