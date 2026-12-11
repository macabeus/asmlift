// A member of a struct-array element spelled through the array the declaration context declares,
// `g[i].a`, rather than through a cast of its address (structure/memory-access.ts
// `declaredElementMember`, DECLARED_MEMBER_GATES). On agbcc only the declared array's subscript is
// an ARRAY_REF, which expands base-first, so the two spellings place the array's address load
// differently: kleod:sub_0804C7FC:agbcc matches with this spelling and with no INLINE cast spelling
// (a cast base held in a pointer local assigned at its first use matches too; ORDERBASE_HOISTS in
// rank-variations.ts withholds that placement).
//
// The assembly is agbcc's own (-O2 -mthumb-interwork) for
//   struct S { u32 p; u16 a; u16 b; s16 c; u8 d; };  extern struct S g[4];
//   void f(u32 i, u16 x, u16 y) { g[i].a = x; g[i].b = y; }
//   int h(u32 i) { return g[i].a + g[i].b; }
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import { globalsFromContext } from '../src/proto-context';
import type { SymbolMap } from '../src/symbols';
import { ARMV4T_AGBCC } from '../src/target';

const F = `f:
\tpush\t{r4, lr}
\tldr\tr4, .L3
\tlsl\tr3, r0, #0x1
\tadd\tr3, r3, r0
\tlsl\tr3, r3, #0x2
\tadd\tr3, r3, r4
\tstrh\tr1, [r3, #0x4]
\tstrh\tr2, [r3, #0x6]
\tpop\t{r4}
\tpop\t{r0}
\tbx\tr0
.L3:
\t.word\tg
`;

const H = `h:
\tldr\tr2, .L3
\tlsl\tr1, r0, #0x1
\tadd\tr1, r1, r0
\tlsl\tr1, r1, #0x2
\tadd\tr1, r1, r2
\tldrh\tr0, [r1, #0x4]
\tldrh\tr1, [r1, #0x6]
\tadd\tr0, r0, r1
\tbx\tlr
.L3:
\t.word\tg
`;

// The same element reached through a pointer to it, which agbcc compiles index scale first:
//   void ptr(u32 i, u16 x) { struct S *p = &g[i]; p->a = x; p->b = x; }
const PTR = `ptr:
\tlsl\tr1, r1, #0x10
\tlsr\tr1, r1, #0x10
\tlsl\tr2, r0, #0x1
\tadd\tr2, r2, r0
\tlsl\tr2, r2, #0x2
\tldr\tr0, .L3
\tadd\tr2, r2, r0
\tstrh\tr1, [r2, #0x4]
\tstrh\tr1, [r2, #0x6]
\tbx\tlr
.L3:
\t.word\tg
`;

// `typedef void (*Fp)(void); struct S3 { Fp p; u32 x; }; extern struct S3 g3[4];`
//   s32 fpc(u32 i) { return (s32)g3[i].p > 5; }
const FPC = `fpc:
\tpush\t{lr}
\tmov\tr2, #0
\tldr\tr1, .L4
\tlsl\tr0, r0, #3
\tadd\tr0, r0, r1
\tldr\tr0, [r0]
\tcmp\tr0, #5
\tble\t.L3
\tmov\tr2, #1
.L3:
\tadd\tr0, r2, #0
\tpop\t{r1}
\tbx\tr1
.L4:
\t.word\tg3
`;

// `struct Cell { u16 tile; u16 attr; }; extern struct Cell gCells[32];`, which the map shapes as an
// array of 4-byte elements (the shape DWARF gives), copied whole and then read through a member:
//   u32 cp2(u32 i, u32 j, u32 k) { gCells[k] = gCells[j]; return gCells[i].tile; }
const CP2 = `cp2:
\tldr\tr3, .L6
\tlsl\tr2, r2, #2
\tadd\tr2, r2, r3
\tlsl\tr1, r1, #2
\tadd\tr1, r1, r3
\tldr\tr1, [r1]
\tstr\tr1, [r2]
\tlsl\tr0, r0, #2
\tadd\tr0, r0, r3
\tldrh\tr0, [r0]
\tbx\tlr
.L6:
\t.word\tgCells
`;

// A member inside a nested union, agbcc's own code for
//   union __attribute__((packed)) V { struct __attribute__((packed)) { u8 lo; u8 hi; } split; u16 all; };
//   struct S2 { u32 p; u16 x; union V v; u8 b; u8 pad[3]; };  extern struct S2 g2[4];
//   void un(u32 i, u8 x) { g2[i].v.split.hi = x; g2[i].x = 5; }
//   u32 uh(u32 i) { return g2[i].v.split.lo + g2[i].x; }
// The lift of each is byte-identical to it.
const UN = `un:
\tldr\tr3, .L3
\tlsl\tr2, r0, #0x1
\tadd\tr2, r2, r0
\tlsl\tr2, r2, #0x2
\tadd\tr2, r2, r3
\tstrb\tr1, [r2, #0x7]
\tmov\tr0, #0x5
\tstrh\tr0, [r2, #0x4]
\tbx\tlr
.L3:
\t.word\tg2
`;

const UH = `uh:
\tldr\tr2, .L6
\tlsl\tr1, r0, #0x1
\tadd\tr1, r1, r0
\tlsl\tr1, r1, #0x2
\tadd\tr1, r1, r2
\tldrb\tr0, [r1, #0x6]
\tldrh\tr1, [r1, #0x4]
\tadd\tr0, r0, r1
\tbx\tlr
.L6:
\t.word\tg2
`;

const V = 'union __attribute__((packed)) V { struct __attribute__((packed)) { u8 lo; u8 hi; } split; u16 all; };\n';
const S2 = 'struct S2 { u32 p; u16 x; union V v; u8 b; u8 pad[3]; };\nextern struct S2 g2[4];';

const TYPES = 'typedef unsigned char u8; typedef unsigned short u16; typedef unsigned int u32; typedef short s16;\n';
const S = 'struct S { u32 p; u16 a; u16 b; s16 c; u8 d; };\n';

/** a map that knows another name: the structurer's symbol context exists, and says nothing of `g` */
const MAP: SymbolMap = new Map([[0x3000000, [{ name: 'gOther', kind: 'data', shape: 'scalar', size: 1 }]]]);

const lift = (asm: string, ctx: string | undefined) =>
  decompile(asm.slice(0, asm.indexOf(':')), asm, ARMV4T_AGBCC, {
    symbols: MAP,
    ...(ctx === undefined ? {} : { contextGlobals: globalsFromContext(TYPES + ctx, 'c') }),
    prototypes: {
      f: { params: ['u32', 'u16', 'u16'], returnsVoid: true },
      h: { params: ['u32'], returns: 's32' },
      fpc: { params: ['u32'], returns: 's32' },
      ptr: { params: ['u32', 'u16'], returnsVoid: true },
      un: { params: ['u32', 'u8'], returnsVoid: true },
      uh: { params: ['u32'], returns: 'u32' },
    },
  }).source;

describe('a struct-array member spelled through the declared array', () => {
  test('stores to two members name the declared array and its members, with no cast', () => {
    const src = lift(F, `${S}extern struct S g[4];`);
    expect(src).toMatch(/\bg\[a0\]\.a = a1;/);
    expect(src).toMatch(/\bg\[a0\]\.b = a2;/);
    expect(src).not.toContain('&g');
    // the recovered element no access names any more is not declared
    expect(src).not.toContain('struct Elem');
  });

  test('loads of two members read the declared members', () => {
    const src = lift(H, `${S}extern struct S g[4];`);
    expect(src).toMatch(/\bg\[a0\]\.a\b/);
    expect(src).toMatch(/\bg\[a0\]\.b\b/);
  });

  test('a typedef element and an unsized array take it too', () => {
    const src = lift(F, `typedef ${S.replace(/;\n$/, '')} S_t;\nextern S_t g[];`);
    expect(src).toMatch(/\bg\[a0\]\.a = a1;/);
  });

  test('a struct array the context does not declare keeps the cast', () => {
    expect(lift(F, undefined)).toContain('&g)[a0]');
    expect(lift(F, undefined)).toMatch(/^struct Elem0 \{/m);
    expect(lift(F, `${S}extern u32 gOtherArray[4];`)).toContain('&g)[a0]');
  });

  test('a store to a const struct array keeps the cast; a load from one is named', () => {
    expect(lift(F, `${S}extern const struct S g[4];`)).not.toMatch(/\bg\[a0\]\.a\b/);
    expect(lift(H, `${S}extern const struct S g[4];`)).toMatch(/\bg\[a0\]\.a\b/);
  });

  test('a volatile struct array keeps the cast', () => {
    expect(lift(F, `${S}extern volatile struct S g[4];`)).not.toMatch(/\bg\[a0\]\.a\b/);
  });

  test('a rank-2 struct array keeps the cast', () => {
    expect(lift(F, `${S}extern struct S g[4][2];`)).not.toMatch(/\bg\[a0\]/);
  });

  test('an element of another size keeps the cast', () => {
    const wide = 'struct S { u32 p; u16 a; u16 b; s16 c; u8 d; u32 e; };\n';
    expect(lift(F, `${wide}extern struct S g[4];`)).not.toMatch(/\bg\[a0\]/);
  });

  test('an offset no member starts at keeps the cast', () => {
    // 12 bytes, but the u32 at 4 spans both accessed halves
    const shifted = 'struct S { u32 p; u32 q; u16 c; u8 d; };\n';
    expect(lift(F, `${shifted}extern struct S g[4];`)).not.toMatch(/\bg\[a0\]/);
  });

  test('a member of another width or a load of another sign keeps the cast', () => {
    const bytes = 'struct S { u32 p; u8 a; u8 a1; u16 b; s16 c; u8 d; };\n';
    expect(lift(F, `${bytes}extern struct S g[4];`)).not.toMatch(/\bg\[a0\]\.a\b/);
    // `a` read by `ldrh` against an s16 member: the declared spelling would sign-extend it
    const signedA = 'struct S { u32 p; s16 a; u16 b; s16 c; u8 d; };\n';
    const src = lift(H, `${signedA}extern struct S g[4];`);
    expect(src).not.toMatch(/\bg\[a0\]\.a\b/);
    expect(src).toMatch(/\bg\[a0\]\.b\b/);
  });

  test('a member pointing at a function keeps the cast: the declared spelling compares it unsigned', () => {
    const src = lift(FPC, 'typedef void (*Fp)(void);\nstruct S3 { Fp p; u32 x; };\nextern struct S3 g3[4];');
    expect(src).not.toMatch(/\bg3\[a0\]\.p\b/);
    expect(src).toContain('&g3)[a0]');
  });

  test('a word copy of the same array keeps the cast, and the member still spells through the declared array', () => {
    // a DWARF map states no `elemSigned` for a struct element, so the word copy is no bare
    // `gCells[i]` (globalaccess.ts `bareArrayElement`) and notes no `u32 *` for the name; the
    // member read types `gCells[a0]` as the declared struct, or the lift throws ill-typed
    const cells: SymbolMap = new Map([
      ...MAP,
      [0x3000100, [{ name: 'gCells', kind: 'data', shape: 'array', elemSize: 4, dims: [32] }]],
    ]);
    const src = decompile('cp2', CP2, ARMV4T_AGBCC, {
      symbols: cells,
      contextGlobals: globalsFromContext(
        `${TYPES}struct Cell { u16 tile; u16 attr; };\nextern struct Cell gCells[32];`,
        'c',
      ),
      prototypes: { cp2: { params: ['u32', 'u32', 'u32'], returns: 'u32' } },
    }).source;
    expect(src).not.toMatch(/\bgCells\[a[12]\] =|= gCells\[a[12]\]/);
    expect(src).toContain('(s32 *)&gCells');
    expect(src).toMatch(/\bgCells\[a0\]\.tile\b/);
  });

  test('an element reached through a pointer to it keeps the cast', () => {
    // the index is scaled before `g` is loaded: the pointer sum's order, which `g[i].a` does not
    // compile to (its ARRAY_REF loads the base first) and the cast reproduces
    const src = lift(PTR, `${S}extern struct S g[4];`);
    expect(src).not.toMatch(/\bg\[a0\]/);
    expect(src).toContain('&g)[a0].field_4 = a1;');
  });

  test('a member inside a nested union and struct is named by its path', () => {
    expect(lift(UN, V + S2)).toMatch(/\bg2\[a0\]\.v\.split\.hi = a1;/);
    const src = lift(UH, V + S2);
    expect(src).toMatch(/\bg2\[a0\]\.v\.split\.lo \+ g2\[a0\]\.x\b/);
    expect(src).not.toContain('&g2');
  });

  test('of two union arms at the byte, the one of the access width is named', () => {
    // `all` starts at the byte too, but is a halfword: the byte read is `split.lo`
    const wide =
      'union __attribute__((packed)) W { u16 all; struct __attribute__((packed)) { u8 lo; u8 hi; } split; };\n';
    expect(lift(UH, wide + S2.replace('union V', 'union W'))).toMatch(/\bg2\[a0\]\.v\.split\.lo\b/);
  });

  test('a load of two union arms of its width and extension names the first, as a raised union view does', () => {
    // both read the same bytes as the same type (ir/types.ts unionView); compiled with agbcc -O2,
    // `g2[i].v.split.lo` and `g2[i].v.other.a` are byte-identical
    const twins =
      'union __attribute__((packed)) T { struct __attribute__((packed)) { u8 lo; u8 hi; } split; struct __attribute__((packed)) { u8 a; u8 b; } other; };\n';
    const src = lift(UH, twins + S2.replace('union V', 'union T'));
    expect(src).toMatch(/\bg2\[a0\]\.v\.split\.lo \+ g2\[a0\]\.x\b/);
    expect(src).not.toContain('&g2');
  });

  test('union arms none of which is of the access extension keep the cast', () => {
    const signedTwins =
      'typedef signed char s8;\nunion __attribute__((packed)) T { struct __attribute__((packed)) { s8 lo; s8 hi; } split; struct __attribute__((packed)) { s8 a; s8 b; } other; };\n';
    const src = lift(UH, signedTwins + S2.replace('union V', 'union T'));
    expect(src).not.toMatch(/\bg2\[a0\]\.v\b/);
    // the member no union holds is still named
    expect(src).toMatch(/\bg2\[a0\]\.x\b/);
  });

  test('a store to two union arms of its width names the first unsigned one, as a raised union view does', () => {
    // a store truncates to whichever arm it names, so both are the same object (ir/types.ts storeView)
    const twins =
      'union __attribute__((packed)) T { struct __attribute__((packed)) { u8 lo; u8 hi; } split; struct __attribute__((packed)) { u8 a; u8 b; } other; };\n';
    expect(lift(UN, twins + S2.replace('union V', 'union T'))).toMatch(/\bg2\[a0\]\.v\.split\.hi = a1;/);
    const signedFirst =
      'typedef signed char s8;\nunion __attribute__((packed)) T { struct __attribute__((packed)) { s8 lo; s8 hi; } split; struct __attribute__((packed)) { u8 a; u8 b; } other; };\n';
    expect(lift(UN, signedFirst + S2.replace('union V', 'union T'))).toMatch(/\bg2\[a0\]\.v\.other\.b = a1;/);
  });

  test('a nested member of another sign keeps the cast', () => {
    const signed =
      'typedef signed char s8;\nunion __attribute__((packed)) V { struct __attribute__((packed)) { s8 lo; u8 hi; } split; u16 all; };\n';
    expect(lift(UH, signed + S2)).not.toMatch(/\.split\.lo\b/);
  });

  test('a store of another sign takes it: a store truncates to the member whatever its type', () => {
    const signedA = 'struct S { u32 p; s16 a; s16 b; s16 c; u8 d; };\n';
    expect(lift(F, `${signedA}extern struct S g[4];`)).toMatch(/\bg\[a0\]\.a = /);
  });
});

// A member of ONE element, at a constant byte: agbcc's own code (-O2 -mthumb-interwork) for
//   struct E { u16 x; u16 y; u8 pad[12]; u8 vis; u8 more[11]; };  extern struct E g[20];
//   void d0(u8 v) { g[0].vis = v; }          void c0(u8 v) { ((u8 *)&g)[16] = v; }
//   void d13(u8 v) { g[13].vis = v; }        void c13(u8 v) { ((u8 *)&g)[380] = v; }
//   void d13h(u16 v) { g[13].y = v; }
// The declared element keeps the array's own pool word and adds the byte; the cast folds it into
// the pool word. Each declared lift below compiles byte-identical to its target.
const fn = (name: string, body: string, word: string) =>
  `${name}:\n${body
    .trim()
    .split('\n')
    .map((l) => `\t${l.trim().replace(/\s+/, '\t')}`)
    .join('\n')}\n\tbx\tlr\n.L3:\n\t.word\t${word}\n`;
const D0 = fn('d0', 'ldr r1, .L3\nstrb r0, [r1, #0x10]', 'g');
const C0 = fn('c0', 'ldr r1, .L3\nstrb r0, [r1]', 'g+0x10');
const D13 = fn('d13', 'ldr r1, .L3\nmov r2, #0xbe\nlsl r2, r2, #0x1\nadd r1, r1, r2\nstrb r0, [r1]', 'g');
const C13 = fn('c13', 'ldr r1, .L3\nstrb r0, [r1]', 'g+0x17c');
const D13H = fn('d13h', 'ldr r1, .L3\nmov r2, #0xb7\nlsl r2, r2, #0x1\nadd r1, r1, r2\nstrh r0, [r1]', 'g');
const E = 'struct E { u16 x; u16 y; u8 pad[12]; u8 vis; u8 more[11]; };\n';
const liftE = (asm: string, decl = 'extern struct E g[20];') =>
  decompile(asm.slice(0, asm.indexOf(':')), asm, ARMV4T_AGBCC, {
    symbols: MAP,
    contextGlobals: globalsFromContext(TYPES + E + decl, 'c'),
    prototypes: {},
  }).source;

describe('a member of a constant element spelled through the declared array', () => {
  test('a byte the code computed past the array address is the element it lands in', () => {
    expect(liftE(D13)).toMatch(/\bg\[13\]\.vis = a0;/);
    expect(liftE(D13H)).toMatch(/\bg\[13\]\.y = a0;/);
  });

  test("a byte in the memory operand of the array's own address is too", () => {
    expect(liftE(D0)).toMatch(/\bg\[0\]\.vis = a0;/);
  });

  test('a constant byte the pool word may hold keeps the cast', () => {
    expect(liftE(C0)).not.toMatch(/\bg\[0\]/);
    expect(liftE(C13)).not.toMatch(/\bg\[13\]/);
  });

  test('a constant element past the declared extent keeps the cast', () => {
    expect(liftE(D13, 'extern struct E g[13];')).not.toMatch(/\bg\[13\]/);
    // an unsized array bounds nothing
    expect(liftE(D13, 'extern struct E g[];')).toMatch(/\bg\[13\]\.vis = a0;/);
  });

  // a store names its target as an lvalue, which a const object is not (C99 6.5.16p2): agbcc only
  // warns, and the code is the same, but the C would be invalid
  test('a store to a const struct array, or one with a const member, keeps the cast', () => {
    expect(liftE(D13, 'extern const struct E g[20];')).not.toMatch(/\bg\[13\]/);
    const constVis = 'struct E2 { u16 x; u16 y; u8 pad[12]; const u8 vis; u8 more[11]; };\nextern struct E2 g[20];';
    expect(liftE(D13, constVis)).not.toMatch(/\bg\[13\]/);
    const constPad =
      'typedef const u8 cu8;\nstruct E3 { u16 x; u16 y; cu8 pad[12]; u8 vis; u8 more[11]; };\nextern struct E3 g[20];';
    expect(liftE(D13, constPad)).not.toMatch(/\bg\[13\]/);
  });

  // agbcc's code for `u32 w13(void) { return g[13].b >> 3; }` and `s32 w13s(void) { return
  // (s32)g[13].b >> 3; }` against `struct W { u32 a; u32 b; u8 pad[24]; }`: a word load carries no
  // extension, so the u32 member reads the value the s32 cast form does, and the C type walk casts
  // it where an operator needs the sign. Each lift compiles byte-identical to its target.
  test('a word load names an unsigned word member, cast where an operator needs the sign', () => {
    const W = 'struct W { u32 a; u32 b; u8 pad[24]; };\nextern struct W g[20];';
    const word = (name: string, shift: string) =>
      fn(
        name,
        `ldr r0, .L3\nmov r1, #0xd2\nlsl r1, r1, #0x1\nadd r0, r0, r1\nldr r0, [r0]\n${shift} r0, r0, #0x3`,
        'g',
      );
    expect(liftE(word('w13', 'lsr'), W)).toContain('return g[13].b >> 3;');
    expect(liftE(word('w13s', 'asr'), W)).toContain('return (s32)g[13].b >> 3;');
  });

  test('a constant byte no member starts at keeps the cast', () => {
    // byte 380 of 32-byte elements is byte 28 of g[11], inside a pad array
    const noVis = 'struct F { u16 x; u16 y; u8 pad[28]; };\nextern struct F g[20];';
    expect(liftE(D13, noVis)).not.toMatch(/\bg\[/);
  });
});
