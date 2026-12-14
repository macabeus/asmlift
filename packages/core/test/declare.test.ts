// Declaration synthesis for self-declaring candidates (src/declare.ts — core-resident so the
// cli AND the webapp wasm scorer share one renderer) —
// research/self-declaring-candidates-2026-07-26.md. Byte-fidelity pins: member signedness
// spells s8-vs-u8 (an s8 read is ldrb+lsl+asr, u8 is ldrb alone), volatile/const survive,
// struct layouts are padded to exact offsets, and NOTHING guesses (a shapeless symbol is
// skipped so the candidate fails loud, never a silently-wrong declaration).
import { expect, test } from 'vitest';

import { declarationsKeptWithHeaders, renderDeclarations } from '../src/declare';
import { type Fn, type Op, type Value, mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';
import type { SymbolRef } from '../src/l3/symbol-refs';
import { enumerateCandidates } from '../src/rank';
import { bareGlobalAccessFacts } from '../src/rank-declare';
import { ARMV4T_AGBCC, PPC_MWCC } from '../src/target';

const ref = (name: string, info: Omit<SymbolRef['info'], 'name'>): SymbolRef => ({
  name,
  info: { name, ...info },
});

test('a padded struct decl: signed narrow member, offset gaps and tail as u8 pads', () => {
  const out = renderDeclarations([
    ref('gStream', {
      kind: 'data',
      shape: 'struct',
      structName: 'GfxStream',
      size: 8,
      layout: [
        { name: 'timer', offset: 0, size: 1, signed: true }, // s8 — ldrb+lsl+asr, not ldrb
        { name: 'mode', offset: 2, size: 2, signed: false },
      ],
    }),
  ]);
  expect(out).toBe(
    'struct GfxStream { s8 timer; u8 asmlift_pad_0[1]; u16 mode; u8 asmlift_pad_1[4]; };\nextern struct GfxStream gStream;\n',
  );
});

test('a POINTER member spells void* (compare signedness truth); a volatile member keeps volatile', () => {
  const out = renderDeclarations([
    ref('gStream', {
      kind: 'data',
      shape: 'struct',
      structName: 'Stream',
      size: 8,
      layout: [
        { name: 'pos', offset: 0, size: 4, pointer: true }, // truth u8* — s32 would flip bcc→blt
        { name: 'level', offset: 4, size: 2, signed: false, volatile: true }, // vu16 field idiom
      ],
    }),
  ]);
  expect(out).toBe(
    'struct Stream { void *pos; volatile u16 level; u8 asmlift_pad_0[2]; };\nextern struct Stream gStream;\n',
  );
});

test('a volatile scalar (MMIO) keeps volatile; a const array keeps const + element signedness', () => {
  expect(
    renderDeclarations([ref('gMmio', { kind: 'data', shape: 'scalar', size: 2, signed: false, volatile: true })]),
  ).toBe('extern volatile u16 gMmio;\n');
  expect(
    renderDeclarations([ref('gTable', { kind: 'data', shape: 'array', elemSize: 2, elemSigned: true, const: true })]),
  ).toBe('extern const s16 gTable[];\n');
});

test('a MULTIDIMENSIONAL array declares its inner extents — the rank core spells against', () => {
  // core emits `gBgTilemapBufs[0][i]` for a rank-2 array; a flat `u16 g[]` decl would make that a
  // type error, and the inner extent is what scales the leading subscript. The OUTERMOST is left
  // unsized for the same reason the rank-1 form always has been: C lets a declaration omit it, so
  // this stays compatible with the project's real declaration whatever its size.
  expect(
    renderDeclarations([
      ref('gBgTilemapBufs', { kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims: [4, 1024] }),
    ]),
  ).toBe('extern u16 gBgTilemapBufs[][1024];\n');
  expect(
    renderDeclarations([
      ref('gGrid', { kind: 'data', shape: 'array', elemSize: 1, elemSigned: false, dims: [2, 3, 4] }),
    ]),
  ).toBe('extern u8 gGrid[][3][4];\n');
});

test('an UNSPELLABLE rank falls back to the flat decl — matching the cast form core then emits', () => {
  // `dims: [2, null]` — neither `g[i]` nor `g[0][i]` is spellable, so core uses `((u16 *)&g)[i]`
  // and the declaration must be the one that form compiles against. The pair is decided in ONE
  // place (symbols.ts arrayInnerExtents) so the two sides cannot drift.
  expect(
    renderDeclarations([
      ref('gRagged', { kind: 'data', shape: 'array', elemSize: 2, elemSigned: false, dims: [2, null] }),
    ]),
  ).toBe('extern u16 gRagged[];\n');
});

test('a value-referenced code symbol gets a void prototype', () => {
  expect(renderDeclarations([ref('DoThing', { kind: 'code' })])).toBe('void DoThing(void);\n');
});

test('a shapeless (name-only) data symbol declares the u32 cell — the documented exception', () => {
  // symtab-only map projects (marioparty3) publish named-spelling rows whose eval compiled
  // inside project headers; the self-declared world needs SOME object decl for the name. The
  // u32 cell is address-identical for `&name` forms and word-exact for the bare spelling; a
  // narrower bare access under it can only LOSE score (target bytes derive from truth decls).
  expect(renderDeclarations([ref('gMystery', { kind: 'data' })])).toBe('extern u32 gMystery;\n');
  expect(renderDeclarations([ref('gRom', { kind: 'data', const: true })])).toBe('extern const u32 gRom;\n');
});

test('a name-only symbol with IR access facts declares that exact cell (the width authority)', () => {
  // rank.ts attaches the candidate's own bare off-0 access width/signedness; the decl must
  // reproduce it exactly — `extern u16 g;` compiles `g = v` to `sh` where a u32 guess is `sw`.
  const at = (name: string, access: { width: number; signed: boolean }) => ({
    ...ref(name, { kind: 'data' }),
    access,
  });
  expect(renderDeclarations([at('frameBufferCount', { width: 2, signed: false })])).toBe(
    'extern u16 frameBufferCount;\n',
  );
  expect(renderDeclarations([at('gLevel', { width: 1, signed: true })])).toBe('extern s8 gLevel;\n');
  // an un-declarable width (8-byte cell) falls back to the u32 address cell
  expect(renderDeclarations([at('gWide', { width: 8, signed: false })])).toBe('extern u32 gWide;\n');
});

// A CELL EVERY BARE ACCESS MOVES AS A FLOAT is that float. The structurer prints such a global
// bare only where a declaration states the float (`floatScalarDeclared`); the TU this block is
// scored in does not carry that declaration, and `extern u32 gFld;` under `gFld = gFld + a0;`
// is an integer add of a converted float (the `fldglob` row on KMC: 30/31 under u32, a match under
// float). A cell moved both ways records no fact, and keeps the address cell.
test('a name-only symbol every bare access moves as a float declares that float', () => {
  const at = (name: string, access: { width: number; signed: boolean; float?: boolean }) => ({
    ...ref(name, { kind: 'data' }),
    access,
  });
  expect(renderDeclarations([at('gFld', { width: 4, signed: true, float: true })])).toBe('extern float gFld;\n');
  expect(renderDeclarations([at('gDbl', { width: 8, signed: true, float: true })])).toBe('extern double gDbl;\n');
});

test('the access facts say float only where every bare access moves one', () => {
  const g = mkValue(T.unk(32));
  const f = mkValue(T.f32());
  const w = mkValue(T.unk(32));
  const fnOf = (ops: Op[]): Fn => ({
    name: 'f',
    blocks: [{ params: [f, w], ops: [mkOp('gaddr', { results: [g], attrs: { sym: 'gX' } }), ...ops] }],
    writeOrder: undefined,
    slotHomes: undefined,
    paramEvidence: undefined,
    localObjects: undefined,
    asmLayout: undefined,
  });
  const store = (v: Value) => mkOp('store', { operands: [g, v], attrs: { off: 0, width: 4 } });
  expect(bareGlobalAccessFacts(fnOf([store(f)])).get('gX')).toEqual({ width: 4, signed: false, float: true });
  expect(bareGlobalAccessFacts(fnOf([store(w)])).get('gX')).toEqual({ width: 4, signed: false });
  expect(bareGlobalAccessFacts(fnOf([store(f), store(w)])).has('gX')).toBe(false);
});

test('a narrow scalar without signedness is skipped; a 4-byte one is the C89 enum (s32)', () => {
  expect(renderDeclarations([ref('gNarrow', { kind: 'data', shape: 'scalar', size: 2 })])).toBe('');
  expect(renderDeclarations([ref('gEnumish', { kind: 'data', shape: 'scalar', size: 4 })])).toBe(
    'extern s32 gEnumish;\n',
  );
});

test('an unnamed struct mints a placeholder tag; a layoutless struct degrades to an unsized u8[]', () => {
  const withLayout = renderDeclarations([
    ref('gAnon', {
      kind: 'data',
      shape: 'struct',
      size: 4,
      layout: [{ name: 'a', offset: 0, size: 4, signed: false }],
    }),
  ]);
  expect(withLayout).toBe('struct Asmlift_gAnon { u32 a; };\nextern struct Asmlift_gAnon gAnon;\n');
  // no layout ⇒ every core spelling is &gSym-based, so the unsized byte-array extern is
  // codegen-identical — and can never seat a wrong field name
  expect(renderDeclarations([ref('gOpaque', { kind: 'data', shape: 'struct', structName: 'Opaque' })])).toBe(
    'extern u8 gOpaque[];\n',
  );
});

test('a pointer global with NO pointee layout declares as void* (quals bind the variable)', () => {
  expect(renderDeclarations([ref('gPtr', { kind: 'data', shape: 'pointer' })])).toBe('extern void *gPtr;\n');
  expect(renderDeclarations([ref('gVolPtr', { kind: 'data', shape: 'pointer', volatile: true })])).toBe(
    'extern void *volatile gVolPtr;\n',
  );
  // named but layout-less: still void*, since no `->member` spelling can be emitted for it
  expect(
    renderDeclarations([ref('gOpaque', { kind: 'data', shape: 'pointer', pointee: { structName: 'Save', size: 8 } })]),
  ).toBe('extern void *gOpaque;\n');
});

test('a pointer global WITH a pointee layout declares the padded pointee and a typed extern', () => {
  // what the `gPtr->member` spelling compiles against. The array member keeps
  // its OWN element type: `u8 slots[16]` spelled as the byte array of the same size would index
  // identically, but `u16 words[8]` spelled `u8 words[16]` would index BYTES — a wrong address.
  const out = renderDeclarations([
    ref('gSave', {
      kind: 'data',
      shape: 'pointer',
      pointee: {
        structName: 'Save',
        size: 24,
        layout: [
          { name: 'checksum', offset: 0, size: 4, signed: false },
          { name: 'words', offset: 8, size: 16, elemSize: 2, elemSigned: false, length: 8 },
        ],
      },
    }),
  ]);
  expect(out).toBe('struct Save { u32 checksum; u8 asmlift_pad_0[4]; u16 words[8]; };\nextern struct Save *gSave;\n');
});

test('an array of NON-base-type elements declares as bytes — it must not acquire alignment', () => {
  // `elemSize` is the ELEMENT TYPE's size, which for an array of 2-byte STRUCTS is 2 — but that
  // member has the alignment of the struct (1), not of `u16`. Declared `u16 x[3]` at an odd
  // offset the compiler would insert a pad byte before it and shift every later member. The
  // witness that an element IS a base type is `elemSigned`; without it the honest spelling is the
  // byte array of the member's own size, which has no alignment to acquire.
  const out = renderDeclarations([
    ref('gS', {
      kind: 'data',
      shape: 'struct',
      structName: 'S',
      size: 8,
      layout: [
        { name: 'tag', offset: 0, size: 1, signed: false },
        { name: 'pairs', offset: 1, size: 6, elemSize: 2, length: 3 }, // array of 2-byte structs
      ],
    }),
  ]);
  expect(out).toBe('struct S { u8 tag; u8 pairs[6]; u8 asmlift_pad_0[1]; };\nextern struct S gS;\n');
});

test('an array member whose elemSize*length contradicts its size declines the WHOLE struct', () => {
  // The three facts cannot all be true, so none of them can be trusted to seat the members after
  // it — the same rule an unsizable member gets.
  const out = renderDeclarations([
    ref('gBad', {
      kind: 'data',
      shape: 'struct',
      structName: 'Bad',
      size: 16,
      layout: [{ name: 'x', offset: 0, size: 16, elemSize: 2, elemSigned: false, length: 4 }], // 2*4 != 16
    }),
  ]);
  expect(out).toBe('extern u8 gBad[];\n');
});

test('an unsizable pointee member declines the typed extern — never a shifted layout', () => {
  const out = renderDeclarations([
    ref('gFlexPtr', {
      kind: 'data',
      shape: 'pointer',
      pointee: { structName: 'Flex', size: 8, layout: [{ name: 'data', offset: 4, size: null }] },
    }),
  ]);
  expect(out).toBe('extern void *gFlexPtr;\n');
});

test('an unsizable layout member declines the WHOLE struct decl (never a shifted layout)', () => {
  const out = renderDeclarations([
    ref('gFlex', {
      kind: 'data',
      shape: 'struct',
      structName: 'Flex',
      size: 8,
      layout: [
        { name: 'len', offset: 0, size: 4, signed: true },
        { name: 'data', offset: 4, size: null }, // flexible member — no faithful spelling
      ],
    }),
  ]);
  expect(out).toBe('extern u8 gFlex[];\n');
});

test('two struct refs sharing a tag declare it once; overlapping (union) members keep the first view', () => {
  const layout = [
    { name: 'x', offset: 0, size: 4, signed: false },
    { name: 'xAlias', offset: 0, size: 2, signed: false }, // union view — skipped
  ];
  const out = renderDeclarations([
    ref('gA', { kind: 'data', shape: 'struct', structName: 'Shared', size: 4, layout }),
    ref('gB', { kind: 'data', shape: 'struct', structName: 'Shared', size: 4, layout }),
  ]);
  expect(out).toBe('struct Shared { u32 x; };\nextern struct Shared gA;\nextern struct Shared gB;\n');
});

// A struct a callee returns through memory is the headers' type, and a map-declared global of the
// same tag is too: the block defines the tag once, whichever reference comes first
test('a returned struct and a global of its tag share one definition', () => {
  const returned = {
    name: 'Blob64',
    declared: 'Blob64',
    layout: { kind: 'struct' as const, members: [{ name: 'w', type: 'u32', dims: [16] }] },
  };
  const out = renderDeclarations([
    ref('gSrc', {
      kind: 'data',
      shape: 'struct',
      structName: 'Blob64',
      size: 64,
      layout: [{ name: 'w', offset: 0, size: 64, elemSize: 4, signed: false }],
    }),
    {
      name: 'makeblob',
      info: { name: 'makeblob', kind: 'code' },
      proto: { params: ['const void *'], returns: 'Blob64' },
      returned,
    },
  ]);
  expect(out.match(/struct Blob64 \{/g)).toHaveLength(1);
  expect(out).toContain('typedef struct Blob64 Blob64;\nBlob64 makeblob(const void *);\n');
});

// A GLOBAL REGISTER VARIABLE (SymbolInfo.globalRegister): the lift's name for a callee-saved register
// no prologue saved, declared in that register — typed as a name-only global is — and kept in the
// headers world, where no header declares the made-up name.
test('a global register variable declares itself in its register, in both worlds', () => {
  const out = renderDeclarations([
    { ...ref('greg_r8', { kind: 'data', globalRegister: 'r8' }), access: { width: 4, signed: true } },
    { ...ref('greg_r16', { kind: 'data', globalRegister: '$16' }), holdsPointer: true },
    ref('gX', { kind: 'data' }),
  ]);
  expect(out).toBe('register s32 greg_r8 __asm__("r8");\nregister void *greg_r16 __asm__("$16");\nextern u32 gX;\n');
  expect(declarationsKeptWithHeaders(out)).toBe(
    'register s32 greg_r8 __asm__("r8");\nregister void *greg_r16 __asm__("$16");\n',
  );
});

// A FITTED CALLEE DECLARATION (SymbolRef.fitted) is kept in the headers world too: it is fitted only to
// a callee no declaration the lift was handed names, and without it the call compiles against C's
// implicit declaration, which promotes the float the bytes pass bare.
test('a fitted callee declaration is marked, and kept in both worlds', () => {
  const out = renderDeclarations([
    { ...ref('g1', { kind: 'code' }), fitted: { params: ['int', 'float'], returns: 'int' }, synthesized: true },
    { ...ref('g2', { kind: 'code' }), proto: { params: ['int'], returns: 'void' } },
    ref('gX', { kind: 'data' }),
  ]);
  expect(out).toBe('int g1(int, float); /* fitted */\nvoid g2(int);\nextern u32 gX;\n');
  expect(declarationsKeptWithHeaders(out)).toBe('int g1(int, float); /* fitted */\n');
});

// mwcc 2.4 declares them only as a run from r14 ("gaps between assigned global register variables are
// not permitted"), so a body reading r15 declares r14 too, and one reading r14 nothing more.
test('a compiler that declares global registers only as a run gets the ones below the body`s', () => {
  const run = (body: string) =>
    (enumerateCandidates('f', `0 <f>:\n${body}`, PPC_MWCC)[0].symbolRefs ?? []).map((r) => [
      r.name,
      r.info.globalRegister,
    ]);
  expect(run('0:\tadd     r3,r3,r15\n4:\tblr\n')).toEqual([
    ['greg_r15', 'r15'],
    ['greg_r14', 'r14'],
  ]);
  expect(run('0:\tadd     r3,r3,r14\n4:\tblr\n')).toEqual([['greg_r14', 'r14']]);
  // agbcc takes any of r4-r11 alone
  expect(
    (enumerateCandidates('f', 'f:\n\tmov\tr0, r9\n\tbx\tlr\n', ARMV4T_AGBCC)[0].symbolRefs ?? []).map((r) => r.name),
  ).toEqual(['greg_r9']);
});
