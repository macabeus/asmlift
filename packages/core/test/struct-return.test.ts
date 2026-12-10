// A call to a function declared to return a struct or union BY VALUE. agbcc hands such a callee a
// hidden pointer in r0 and moves every declared argument one register up (thumb.h:644-645, 672), so a
// lift that reads the declared parameters from r0 names the pointer as the first argument. Every
// fixture not marked hand-written is agbcc's own output at the corpus flags (`-mthumb-interwork -O2
// -fhex-asm -fprologue-bugfix`), or mwcc_242_81's at the synthetic tier's.
import { describe, expect, test } from 'vitest';

import { renderDeclarations } from '../src/declare';
import { type DecompileOptions, decompile } from '../src/pipeline';
import { declaresAggregateReturn, symbolPrototype } from '../src/proto';
import { ownContextEntry, prototypesFromContext, withOwnReturnLayout } from '../src/proto-context';
import { enumerateCandidates } from '../src/rank';
import { ARMV4T_AGBCC, PPC_MWCC } from '../src/target';

// `struct Blob64 { u32 w[16]; }; struct Blob64 makeblob(const void *); extern struct Blob64 gDst;
//  void p4(void){ gDst = makeblob(gBlob); }` — a global destination is handed over directly
// (calls.c:1001-1009), so there is no frame for the frame-object audit to see.
const P4 =
  'p4:\n\tpush\t{lr}\n\tldr\tr0, .L3\n\tldr\tr1, .L3+0x4\n\tbl\tmakeblob\n\tpop\t{r0}\n\tbx\tr0\n' +
  '.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgDst\n\t.word\tgBlob\n';

// `void p1(void){ struct Blob64 b = makeblob(gBlob); }` — the storage is a frame temp (the
// synthetic row `stkextsret`)
const P1 =
  'p1:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x40\n\tldr\tr1, .L3\n\tmov\tr0, sp\n\tbl\tmakeblob\n' +
  '\tadd\tsp, sp, #0x40\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgBlob\n';
// `struct S4 { u8 a, b, c, d; }; u32 q1(s32 x){ struct S4 s = mk4(x); return s.a; }`
const Q1 =
  'q1:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x4\n\tadd\tr1, r0, #0\n\tmov\tr0, sp\n\tbl\tmk4\n' +
  '\tldr\tr0, [sp]\n\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x18\n\tadd\tsp, sp, #0x4\n\tpop\t{r1}\n\tbx\tr1\n';
// `struct S4 …; void u3(s32 x, s32 y){ mk4(x); mk4(y); }` — two temps, one per call
// `struct S4 { u16 a; u8 b; u8 pad; }; struct S4 mk(u16, u16, u8); void sret4two(u16 x){ struct S4 s;
//  s = mk(x, 0, 0x10); if (s.a != 0xFFFF) { gOut = s.a; gOut2 = s.b; } s = mk(x + 4, 0, 0x10); …same… }`
//  — two temps, at [sp,#0] and [sp,#4], each read back whole (the synthetic row `sret4two`)
const SRET4TWO =
  'sret4two:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0x8\n\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x10\n' +
  '\tadd\tr4, r0, #0\n\tmov\tr0, sp\n\tadd\tr1, r4, #0\n\tmov\tr2, #0x0\n\tmov\tr3, #0x10\n\tbl\tmk\n' +
  '\tldr\tr2, [sp]\n\tlsl\tr0, r2, #0x10\n\tlsr\tr0, r0, #0x10\n\tldr\tr5, .L5\n\tcmp\tr0, r5\n\tbeq\t.L3\n' +
  '\tldr\tr0, .L5+0x4\n\tstrh\tr2, [r0]\n\tldr\tr1, .L5+0x8\n\tlsr\tr0, r2, #0x10\n\tlsl\tr0, r0, #0x18\n' +
  '\tlsr\tr0, r0, #0x18\n\tstrh\tr0, [r1]\n.L3:\n\tadd\tr1, r4, #0x4\n\tlsl\tr1, r1, #0x10\n\tlsr\tr1, r1, #0x10\n' +
  '\tadd\tr0, sp, #0x4\n\tmov\tr2, #0x0\n\tmov\tr3, #0x10\n\tbl\tmk\n\tldr\tr2, [sp, #0x4]\n\tlsl\tr0, r2, #0x10\n' +
  '\tlsr\tr0, r0, #0x10\n\tcmp\tr0, r5\n\tbeq\t.L4\n\tldr\tr0, .L5+0x4\n\tstrh\tr2, [r0]\n\tldr\tr1, .L5+0x8\n' +
  '\tlsr\tr0, r2, #0x10\n\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x18\n\tstrh\tr0, [r1]\n.L4:\n\tadd\tsp, sp, #0x8\n' +
  '\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n.L6:\n\t.align\t2, 0\n.L5:\n\t.word\t0xffff\n\t.word\tgOut\n\t.word\tgOut2\n';
// `u8 rnd();` (K&R) and `void sret2knr(u16 k){ struct S4 s, t; s = mk(k, 0, 0x10); gOut16 = s.a;
//  t = mk(k, 1, 0x18); gOut16 = t.a; gOut8 = rnd(); }` — two temps at [sp,#0] and [sp,#4] beside a
//  call nothing sizes (the synthetic row `sret2knr`)
const SRET2KNR =
  'sret2knr:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0x8\n\tadd\tr4, r0, #0\n\tlsl\tr4, r4, #0x10\n' +
  '\tlsr\tr4, r4, #0x10\n\tmov\tr0, sp\n\tadd\tr1, r4, #0\n\tmov\tr2, #0x0\n\tmov\tr3, #0x10\n\tbl\tmk\n' +
  '\tldr\tr0, [sp]\n\tldr\tr5, .L3\n\tstrh\tr0, [r5]\n\tadd\tr0, sp, #0x4\n\tadd\tr1, r4, #0\n\tmov\tr2, #0x1\n' +
  '\tmov\tr3, #0x18\n\tbl\tmk\n\tldr\tr0, [sp, #0x4]\n\tstrh\tr0, [r5]\n\tbl\trnd\n\tldr\tr1, .L3+0x4\n' +
  '\tstrb\tr0, [r1]\n\tadd\tsp, sp, #0x8\n\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n' +
  '\t.word\tgOut16\n\t.word\tgOut8\n';
// `void p3(u16 k){ struct S4 s; s = mk(k, 0, 0x10); gOut16 = s.a; gOut8 = rnd(1, 2, 3, 4, 5); }`
//  with the same K&R `rnd` — the call takes a stack word, so agbcc moves the temp to [sp,#4] and
//  stages the fifth argument at [sp,#0]
const P3 =
  'p3:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x8\n\tadd\tr1, r0, #0\n\tlsl\tr1, r1, #0x10\n\tlsr\tr1, r1, #0x10\n' +
  '\tadd\tr0, sp, #0x4\n\tmov\tr2, #0x0\n\tmov\tr3, #0x10\n\tbl\tmk\n\tldr\tr1, [sp, #0x4]\n\tldr\tr0, .L3\n' +
  '\tstrh\tr1, [r0]\n\tmov\tr0, #0x5\n\tstr\tr0, [sp]\n\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n\tmov\tr2, #0x3\n' +
  '\tmov\tr3, #0x4\n\tbl\trnd\n\tldr\tr1, .L3+0x4\n\tstrb\tr0, [r1]\n\tadd\tsp, sp, #0x8\n\tpop\t{r0}\n\tbx\tr0\n' +
  '.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgOut16\n\t.word\tgOut8\n';
// hand-written: [sp,#0] handed to `fill`, then staged as `five`'s fifth argument
const FILL_THEN_FIVE =
  'c2:\n\tpush\t{r4, lr}\n\tadd\tsp, sp, #-0x8\n\tadd\tr4, r0, #0\n\tmov\tr0, sp\n\tbl\tfill\n' +
  '\tldr\tr1, [sp]\n\tstr\tr1, [sp, #0x4]\n\tstr\tr4, [sp]\n\tmov\tr0, #0x1\n\tmov\tr1, #0x2\n\tmov\tr2, #0x3\n' +
  '\tmov\tr3, #0x4\n\tbl\tfive\n\tadd\tsp, sp, #0x8\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n';
const U3 =
  'u3:\n\tpush\t{r4, lr}\n\tadd\tsp, sp, #-0x8\n\tadd\tr2, r0, #0\n\tadd\tr4, r1, #0\n\tmov\tr0, sp\n' +
  '\tadd\tr1, r2, #0\n\tbl\tmk4\n\tadd\tr0, sp, #0x4\n\tadd\tr1, r4, #0\n\tbl\tmk4\n\tadd\tsp, sp, #0x8\n' +
  '\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n';

// `struct B8 { u32 a, b; }; void s6(u32 x){ struct B8 r; u32 a[3]; a[0] = x; r = mk8(x); gV = a[0]; }`
// — `a[1]` and `a[2]` are frame words nothing reads or writes
const S6 =
  's6:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x14\n\tadd\tr1, r0, #0\n\tstr\tr1, [sp]\n\tadd\tr0, sp, #0xc\n' +
  '\tbl\tmk8\n\tldr\tr1, .L3\n\tldr\tr0, [sp]\n\tstr\tr0, [r1]\n\tadd\tsp, sp, #0x14\n\tpop\t{r0}\n\tbx\tr0\n' +
  '.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgV\n';

// `u32 u3(u32 a, u32 b, u32 c, u32 d){ u32 x, e, f, g, h, i, j; struct B8 r; e = gF(a); f = gF(b);
//  g = gF(c); h = gF(d); i = gF(e); j = gF(f); if (a) x = gF(h); r = mk8(b); g4(e, f, g, h);
//  g4(i, j, x, a); return x; }` — `r`'s temp is [sp,#0..8) and `x` spills to [sp,#8], unstored when
//  `a` is 0
const U3_UNDEF =
  'u3:\n\tpush\t{r4, r5, r6, r7, lr}\n\tmov\tr7, sl\n\tmov\tr6, r9\n\tmov\tr5, r8\n' +
  '\tpush\t{r5, r6, r7}\n\tadd\tsp, sp, #-0x10\n\tadd\tr6, r0, #0\n\tmov\tsl, r1\n' +
  '\tadd\tr4, r2, #0\n\tadd\tr5, r3, #0\n\tbl\tgF\n\tmov\tr8, r0\n\tmov\tr0, sl\n\tbl\tgF\n' +
  '\tadd\tr7, r0, #0\n\tadd\tr0, r4, #0\n\tbl\tgF\n\tstr\tr0, [sp, #0xc]\n\tadd\tr0, r5, #0\n' +
  '\tbl\tgF\n\tadd\tr4, r0, #0\n\tmov\tr0, r8\n\tbl\tgF\n\tmov\tr9, r0\n\tadd\tr0, r7, #0\n' +
  '\tbl\tgF\n\tadd\tr5, r0, #0\n\tcmp\tr6, #0\n\tbeq\t.L3\n\tadd\tr0, r4, #0\n\tbl\tgF\n' +
  '\tstr\tr0, [sp, #0x8]\n.L3:\n\tmov\tr0, sp\n\tmov\tr1, sl\n\tbl\tmk8\n\tmov\tr0, r8\n' +
  '\tadd\tr1, r7, #0\n\tldr\tr2, [sp, #0xc]\n\tadd\tr3, r4, #0\n\tbl\tg4\n\tmov\tr0, r9\n' +
  '\tadd\tr1, r5, #0\n\tldr\tr2, [sp, #0x8]\n\tadd\tr3, r6, #0\n\tbl\tg4\n' +
  '\tldr\tr0, [sp, #0x8]\n\tadd\tsp, sp, #0x10\n\tpop\t{r3, r4, r5}\n\tmov\tr8, r3\n' +
  '\tmov\tr9, r4\n\tmov\tsl, r5\n\tpop\t{r4, r5, r6, r7}\n\tpop\t{r1}\n\tbx\tr1\n';

// `struct Blob64 mkd(double); void ps1(void){ struct Blob64 b = mkd(1.5); }` — the double is r1:r2,
// high word first, one register up from where it would be without the hidden pointer
const PS1 =
  'ps1:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x40\n\tldr\tr2, .L3+0x4\n\tldr\tr1, .L3\n\tmov\tr0, sp\n' +
  '\tbl\tmkd\n\tadd\tsp, sp, #0x40\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n\t.long 0x3ff80000, 0x0\n';

// `struct Blob64 mkp(double *p, double x); void ps2(double *q){ struct Blob64 b = mkp(q, 1.5); }` —
// the pointer in r1, the double r2:r3
const PS2 =
  'ps2:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x40\n\tadd\tr1, r0, #0\n\tldr\tr3, .L3+0x4\n\tldr\tr2, .L3\n' +
  '\tmov\tr0, sp\n\tbl\tmkp\n\tadd\tsp, sp, #0x40\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n' +
  '\t.long 0x3ff80000, 0x0\n';

// `extern double gD; struct Blob64 mk3(s32 a, s32 b, double x); void si(s32 a, s32 b){ struct Blob64 t
// = mk3(a, b, gD); }` — the double, loaded word by word, is r3 and [sp,#0]
const SI =
  'si:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0x44\n\tadd\tr5, r0, #0\n\tadd\tr2, r1, #0\n\tldr\tr0, .L3\n' +
  '\tldr\tr3, [r0]\n\tldr\tr4, [r0, #0x4]\n\tstr\tr4, [sp]\n\tadd\tr0, sp, #0x4\n\tadd\tr1, r5, #0\n\tbl\tmk3\n' +
  '\tadd\tsp, sp, #0x44\n\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgD\n';

const BLOB64 = { kind: 'struct' as const, members: [{ name: 'w', type: 'u32', dims: [16] }] };
const S4 = { kind: 'struct' as const, members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })) };
const makeblob = { params: ['const void *'], returns: 'struct Blob64', returnLayout: BLOB64 };
const mk4 = { params: ['s32'], returns: 'struct S4', returnLayout: S4 };
const S4AB = {
  kind: 'struct' as const,
  members: [
    { name: 'a', type: 'u16' },
    { name: 'b', type: 'u8' },
    { name: 'pad', type: 'u8' },
  ],
};
const mkab = { params: ['u16', 'u16', 'u8'], returns: 'struct S4', returnLayout: S4AB };
const mk8 = {
  params: ['u32'],
  returns: 'struct B8',
  returnLayout: { kind: 'struct' as const, members: ['a', 'b'].map((name) => ({ name, type: 'u32' })) },
};

describe('a callee declared to return a struct through memory', () => {
  test('its storage is a local of the declared type, and the call fills it', () => {
    const { source } = decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob } });
    expect(source).toContain('struct Blob64 sp0;');
    expect(source).toContain('sp0 = makeblob(&gBlob);');
  });

  // `typedef struct { u32 w[16]; } Blob64;` names no tag: the local is declared by the typedef name
  // the header spells it with
  test('a typedef name is the spelling the local is declared with', () => {
    const named = { ...makeblob, returns: 'Blob64' };
    const { source } = decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: named } });
    expect(source).toContain('    Blob64 sp0;');
    expect(source).toContain('sp0 = makeblob(&gBlob);');
  });

  // The struct is the headers' type: the source this lift prints never defines it — a project
  // compiling it inside its headers would see it twice — and the declarations block does, which a
  // candidate compiled inside those headers drops
  test('its definition is in the declarations block, not in the source', () => {
    for (const [returns, lines] of [
      ['struct Blob64', ['struct Blob64 { u32 w[16]; };', 'struct Blob64 makeblob(const void *);']],
      ['BlobT', ['struct BlobT { u32 w[16]; };', 'typedef struct BlobT BlobT;', 'BlobT makeblob(const void *);']],
    ] as const) {
      const [c] = enumerateCandidates('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: { ...makeblob, returns } } });
      expect(c.source).not.toMatch(/^struct /m);
      const decls = renderDeclarations(c.symbolRefs ?? []);
      for (const line of lines) {
        expect(decls).toContain(line);
      }
    }
  });

  // The frontend lays a declared `double` out, so the printed prototype carries it, and with it the
  // struct the call returns: without either the candidate's own unit cannot compile the lift.
  test('a callee that takes a double is declared with it', () => {
    const mkd = { params: ['double'], returns: 'struct Blob64', returnLayout: BLOB64 };
    const [c] = enumerateCandidates('ps1', PS1, ARMV4T_AGBCC, { prototypes: { mkd } });
    expect(c.source).toContain('sp0 = mkd(1.5);');
    const decls = renderDeclarations(c.symbolRefs ?? []);
    expect(decls).toContain('struct Blob64 { u32 w[16]; };');
    expect(decls).toContain('struct Blob64 mkd(double);');
  });

  // A double nothing here can hand the callee declines, and names the argument as the source counts
  // it: the hidden pointer is no argument of the C call
  test('a declared double it cannot hand on is named by its place in the C call', () => {
    const mk3 = { params: ['s32', 's32', 'double'], returns: 'struct Blob64', returnLayout: BLOB64 };
    expect(() => decompile('si', SI, ARMV4T_AGBCC, { prototypes: { mk3 } })).toThrow(
      "argument 3 of the call to 'mk3' is a `double` its callee declares",
    );
  });

  // A parameter the frontend sizes but the printer cannot spell leaves the struct's local with no
  // definition in the candidate's own unit, so the call declines rather than lift to a source that
  // cannot compile
  test('a callee the lifted source cannot declare declines', () => {
    for (const params of [['double *', 'double'], ['size_t', 'double'], ['double *']]) {
      const mkp = { params, returns: 'struct Blob64', returnLayout: BLOB64 };
      expect(() => decompile('ps2', PS2, ARMV4T_AGBCC, { prototypes: { mkp } })).toThrow(
        /`mkp` returns struct Blob64 through a hidden pointer in r0, and a parameter type of its declaration has no spelling/,
      );
    }
  });

  // a bare count sizes every argument and states no type the printer could declare the callee with
  test('a callee declared by a parameter count declines, and the message says so', () => {
    expect(() => decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: { ...makeblob, params: 1 } } })).toThrow(
      /`makeblob` returns struct Blob64 through a hidden pointer in r0, and its declaration states only a count of parameters, no type the lifted source can declare it with/,
    );
  });

  // `struct Blob64 mke(enum E e);` — an enum parameter sizes to nothing, and a guessed arity would
  // read the hidden pointer in r0 as the first argument
  test('with parameters nothing sizes, it declines', () => {
    const mke = { ...makeblob, params: ['enum E'] };
    expect(() => decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: mke } })).toThrow(
      /returns struct Blob64 through a hidden pointer in r0, and its parameters are not all sized/,
    );
    expect(() =>
      decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: { ...makeblob, params: undefined } } }),
    ).toThrow(/its parameters are not all sized/);
  });

  // a struct with a second member goes through memory whether or not anything sizes it, and one
  // nothing sizes has no type to declare the local by; nor has a union, whose IR type has no name
  test('a union, or a struct this target does not size, declines', () => {
    const union = { ...makeblob, returns: 'union U', returnLayout: { ...BLOB64, kind: 'union' as const } };
    const unsized = {
      ...makeblob,
      returnLayout: {
        kind: 'struct' as const,
        members: [
          { name: 'a', type: 'u8' },
          { name: 'w', type: 'Opaque' },
        ],
      },
    };
    for (const p of [union, unsized]) {
      expect(() => decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: p } })).toThrow(
        /the local it lands in has no type here/,
      );
    }
  });

  // a 64-byte struct of members the IR mostly cannot type: it is the local all the same, and the
  // declarations block defines it from the declaration
  test('a struct with members the IR cannot type is still the local, defined from its declaration', () => {
    const returnLayout = {
      kind: 'struct' as const,
      members: [
        { name: 'i', type: { kind: 'struct' as const, members: ['a', 'b'].map((name) => ({ name, type: 'u8' })) } },
        { name: 'lo', type: 'u32', bits: 4 },
        { name: '', type: 'u32', bits: 3 },
        { name: 'name', type: 'char', dims: [8] },
        { name: 'k', type: 'enum Kind' },
        { name: 'p', type: 'const struct In *' },
        { name: 'n', type: 'int8_t' },
        { name: 'pad', type: 'u8', dims: [39] },
      ],
    };
    const [c] = enumerateCandidates('p1', P1, ARMV4T_AGBCC, {
      prototypes: { makeblob: { ...makeblob, returnLayout } },
    });
    expect(c.source).toContain('struct Blob64 sp0;');
    expect(renderDeclarations(c.symbolRefs ?? [])).toContain(
      'struct Blob64 { struct { u8 a; u8 b; } i; u32 lo : 4; u32 : 3; char name[8]; ' +
        'enum { asmlift_Blob64_enum0 } k; void *p; s8 n; u8 pad[39]; };',
    );
  });

  // packed is part of the layout, so the definition says it, after each brace it was written on
  test('a packed struct, and a packed body inside one, are defined packed', () => {
    const inner = { kind: 'union' as const, members: [{ name: 'all', type: 'u16' }], packed: true as const };
    const returnLayout = {
      kind: 'struct' as const,
      packed: true as const,
      members: [
        { name: 'a', type: 'u8' },
        { name: 'u', type: inner },
        { name: 'w', type: 'u32' },
        { name: 'pad', type: 'u8', dims: [57] },
      ],
    };
    const [c] = enumerateCandidates('p1', P1, ARMV4T_AGBCC, {
      prototypes: { makeblob: { ...makeblob, returnLayout } },
    });
    expect(renderDeclarations(c.symbolRefs ?? [])).toContain(
      'struct Blob64 { u8 a; union { u16 all; } __attribute__((packed)) u; u32 w; u8 pad[57]; } __attribute__((packed));',
    );
  });

  test('every argument reads one register up, and each call fills its own local', () => {
    const { source } = decompile('u3', U3, ARMV4T_AGBCC, { prototypes: { mk4 } });
    expect(source).toContain('sp0 = mk4(a0);');
    expect(source).toContain('sp4 = mk4(a1);');
  });

  // no call takes a stack word, so [sp,#0] is the first temp's, not an outgoing argument; each
  // member is read where the source used it, the word load being agbcc's CSE of those reads
  test('a temp at the frame base of a wider frame is an object', () => {
    const { source } = decompile('sret4two', SRET4TWO, ARMV4T_AGBCC, { prototypes: { mk: mkab } });
    expect(source).toContain('    struct S4 sp0;\n    struct S4 sp4;\n    sp0 = mk(a0, 0, 16);');
    expect(source).toMatch(/if \(sp0\.a != v0\) \{\n {8}gOut = sp0\.a;\n {8}gOut2 = sp0\.b;\n {4}\}/);
    expect(source).toMatch(/if \(sp4\.a != v0\) \{\n {8}gOut = sp4\.a;\n {8}gOut2 = sp4\.b;\n {4}\}/);
  });

  // …and where a call nothing sizes could take a stack word, agbcc's layout still proves none
  // does: a frame address handed out at a call names a local, and no word from there up is an
  // outgoing argument (`compilerBehaviors.escapedFrameAddressNamesALocal`), so a temp at [sp,#0]
  // means the area is empty. The K&R `rnd` keeps its guessed arity: no body in the input bounds it.
  test('a temp at the frame base beside a call nothing sizes is an object where the layout proves it', () => {
    const prototypes = { mk: mkab, rnd: { returns: 'u8' } };
    const { source } = decompile('sret2knr', SRET2KNR, ARMV4T_AGBCC, { prototypes });
    expect(source).toContain('    struct S4 sp0;\n    struct S4 sp4;\n    sp0 = mk(a0, 0, 16);\n    gOut16 = sp0.a;');
    expect(source).toContain('    sp4 = mk(a0, 1, 24);');
    expect(source).toContain('gOut8 = rnd(v0);');
    // a target that does not claim the layout keeps [sp,#0] a candidate outgoing word
    const { escapedFrameAddressNamesALocal: _claim, ...behaviors } = ARMV4T_AGBCC.compilerBehaviors;
    expect(() =>
      decompile('sret2knr', SRET2KNR, { ...ARMV4T_AGBCC, compilerBehaviors: behaviors }, { prototypes }),
    ).toThrow('the object at [sp,#0) overlaps the SSA slot at [sp,#0] — one byte, two models');
  });

  // The control: the call that does take a stack word moves the temp off the frame base, so the
  // base is no return storage and [sp,#0] stays the staged fifth argument, claim or no claim
  test('a temp above a staged stack argument leaves that argument an outgoing word', () => {
    const { escapedFrameAddressNamesALocal: _claim, ...behaviors } = ARMV4T_AGBCC.compilerBehaviors;
    for (const target of [ARMV4T_AGBCC, { ...ARMV4T_AGBCC, compilerBehaviors: behaviors }]) {
      expect(() => decompile('p3', P3, target, { prototypes: { mk: mkab, rnd: { returns: 'u8' } } })).toThrow(
        /the store to \[sp,#0\] is never reloaded and its lower slots are supplied — it may be an outgoing stack argument/,
      );
      const rnd = { params: ['s32', 's32', 's32', 's32', 's32'], returns: 'u8' };
      expect(decompile('p3', P3, target, { prototypes: { mk: mkab, rnd } }).source).toContain(
        '    struct S4 sp4;\n    sp4 = mk(a0, 0, 16);\n    gOut16 = sp4.a;\n    gOut8 = rnd(1, 2, 3, 4, 5);',
      );
    }
  });

  test('a frame base staged as a fifth argument is not an object', () => {
    const prototypes = {
      fill: { params: ['u32 *'], returnsVoid: true as const },
      five: { params: ['s32', 's32', 's32', 's32', 's32'], returnsVoid: true as const },
    };
    expect(() => decompile('c2', FILL_THEN_FIVE, ARMV4T_AGBCC, { prototypes })).toThrow(
      /\[sp,#0\] escapes this function, so the words from there up are an object's/,
    );
  });

  test('a read of the returned struct reads its member', () => {
    expect(decompile('q1', Q1, ARMV4T_AGBCC, { prototypes: { mk4 } }).source).toContain(
      '    sp0 = mk4(a0);\n    return sp0.a;',
    );
  });

  // `mov r0, sp / bl mk4` then one use of the word read back: the low byte, the top byte, a middle
  // byte, two bytes that are no one member, the word whole
  test('each use of the word names the member whose bits it keeps, or the word stays one read', () => {
    const q = (use: string) =>
      decompile(
        'q',
        Q1.replace('q1:', 'q:').replace('\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x18\n', use),
        ARMV4T_AGBCC,
        {
          prototypes: { mk4 },
        },
      ).source;
    expect(q('\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x18\n')).toContain('return sp0.a;');
    expect(q('\tlsr\tr0, r0, #0x18\n')).toContain('return sp0.d;');
    expect(q('\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x18\n')).toContain('return sp0.b;');
    expect(q('\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x10\n')).toContain('return (u16)*(s32 *)&sp0;');
    expect(q('')).toContain('return *(s32 *)&sp0;');
  });

  // the word read before a second call fills the same temp, its member used in a later block: read
  // where the word was, since the call between rewrites it; with no call between, read at the use
  test('a member is read at its use only where nothing rewrites the struct in between', () => {
    const twice =
      'q:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0x4\n\tadd\tr5, r1, #0\n\tadd\tr1, r0, #0\n\tmov\tr0, sp\n' +
      '\tbl\tmk4\n\tldr\tr4, [sp]\n\tmov\tr0, sp\n\tmov\tr1, #0x1\n\tbl\tmk4\n\tmov\tr0, #0x0\n\tcmp\tr5, #0x0\n' +
      '\tbeq\t.L2\n\tlsl\tr0, r4, #0x18\n\tlsr\tr0, r0, #0x18\n.L2:\n\tadd\tsp, sp, #0x4\n\tpop\t{r4, r5}\n\tpop\t{r1}\n' +
      '\tbx\tr1\n';
    expect(decompile('q', twice, ARMV4T_AGBCC, { prototypes: { mk4 } }).source).toContain(
      '    v0 = sp0.a;\n    sp0 = mk4(1);\n    if (a1 == 0) v0 = 0;',
    );
    const once = twice.replace('\tmov\tr0, sp\n\tmov\tr1, #0x1\n\tbl\tmk4\n', '');
    expect(decompile('q', once, ARMV4T_AGBCC, { prototypes: { mk4 } }).source).toContain(
      '    if (a1 != 0) {\n        v0 = sp0.a;\n',
    );
  });

  test('a write into the returned struct declines', () => {
    const w = Q1.replace('\tldr\tr0, [sp]\n', '\tmov\tr1, #0x5\n\tmov\tr0, sp\n\tstrb\tr1, [r0]\n\tldr\tr0, [sp]\n');
    expect(() => decompile('q1', w, ARMV4T_AGBCC, { prototypes: { mk4 } })).toThrow(
      /the object at \[sp,#0\) is where `mk4` returns struct S4, and this function also writes it/,
    );
  });

  test('a read past the returned struct declines', () => {
    const past =
      'q:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x8\n\tadd\tr1, r0, #0\n\tmov\tr0, sp\n\tbl\tmk4\n\tmov\tr1, sp\n' +
      '\tldr\tr0, [r1, #0x4]\n\tadd\tsp, sp, #0x8\n\tpop\t{r1}\n\tbx\tr1\n';
    expect(() => decompile('q', past, ARMV4T_AGBCC, { prototypes: { mk4 } })).toThrow(
      /returns struct S4, and this function reads \[sp,#4\) of width 4, past the struct/,
    );
  });

  test('a struct returned straight into a global declines', () => {
    expect(() => decompile('p4', P4, ARMV4T_AGBCC, { prototypes: { makeblob } })).toThrow(
      /`makeblob` returns struct Blob64 through the pointer in r0, and that pointer is not the address of a local/,
    );
  });

  // the call writes the eight bytes of its struct and nothing else, so the words it never reaches
  // are not frame it writes past
  test('a frame word outside the returned struct is one the call does not reach', () => {
    const { source } = decompile('s6', S6, ARMV4T_AGBCC, { prototypes: { mk8 } });
    expect(source).toContain('struct B8 sp12;');
    expect(source).toContain('sp12 = mk8(a0);');
    expect(source).toContain('gV = a0;');
  });

  // …and the slot beside it has no writer but this function, so where no store reaches it the
  // value is still uninitialised
  test('an unstored slot outside the returned struct is one the call does not write', () => {
    const { source } = decompile('u3', U3_UNDEF, ARMV4T_AGBCC, { prototypes: { mk8 } });
    expect(source).toContain('struct B8 sp0;');
    expect(source).toContain('if (a0 != 0) v6 = gF(v3);');
    expect(source).toContain('sp0 = mk8(a1);');
    expect(source).toContain('g4(v4, v5, v6, a0);');
  });

  test('without a declared return it is the frame the out-parameter refusal names', () => {
    expect(() => decompile('p1', P1, ARMV4T_AGBCC, { prototypes: { makeblob: { params: 1 } } })).toThrow(
      /`makeblob` takes it at argument 0 and nothing says what that callee returns/,
    );
  });
});

describe('a callee declared to return a struct or union by value', () => {
  // `struct One mv(); void other(); void f(s32 a, s32 b) { other(mv(a), b); }` — agbcc passes the
  // struct `mv` hands back in r0 straight on as `other`'s argument 0, with `b` in r1
  test('a struct returned in r0 and passed on to a guessed call declines', () => {
    const F =
      'f:\n\tpush\t{r4, lr}\n\tadd\tr4, r1, #0\n\tbl\tmv\n\tadd\tr1, r4, #0\n\tbl\tother\n' +
      '\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n';
    const layout = { kind: 'struct' as const, members: [{ name: 'a', type: 's32' }] };
    expect(() =>
      decompile('f', F, ARMV4T_AGBCC, {
        prototypes: { mv: { params: ['s32'], returns: 'struct One', returnLayout: layout } },
      }),
    ).toThrow(/argument 1 of the call to 'other' is a struct an earlier call handed back in r0/);
    // …and where `mv`'s own parameters are unstated its guess refuses first: `b` read into r4 and
    // `a` left in r0 is a gap (frontend/call-arity.ts `fallbackArgc`)
    expect(() =>
      decompile('f', F, ARMV4T_AGBCC, { prototypes: { mv: { returns: 'struct One', returnLayout: layout } } }),
    ).toThrow(/the call 'bl mv' in block 'f' has no prototype, r1 holds a value and r0 holds none/);
  });

  // `struct One { s32 a; }; struct One mv(s32 x, ...); s32 cv(s32 a) { return mv(a).a; }` — agbcc
  // hands the one-word struct back in r0, and nothing sizes the variadic call's arguments
  test("a struct returned in r0 is not a value r0 holds when the call's arity is guessed", () => {
    const CV = 'cv:\n\tpush\t{lr}\n\tbl\tmv\n\tpop\t{r1}\n\tbx\tr1\n';
    const mv = {
      returns: 'struct One',
      returnLayout: { kind: 'struct' as const, members: [{ name: 'a', type: 's32' }] },
    };
    expect(() => decompile('cv', CV, ARMV4T_AGBCC, { prototypes: { mv } })).toThrow(
      /r0 is read on a path where a call has destroyed it/,
    );
  });

  test('a Thumb call to one declines where nothing says it comes back through memory', () => {
    const makeblob = { params: ['const void *'], returns: 'struct Blob64' };
    expect(() => decompile('p4', P4, ARMV4T_AGBCC, { prototypes: { makeblob } })).toThrow(
      /`makeblob` is declared to return struct Blob64 by value, and nothing here says whether it comes back.*`returnLayout`/,
    );
    // a typedef name states it through `returnLayout`
    const typedefd = { params: ['const void *'], returns: 'Blob', returnLayout: { kind: 'struct' as const } };
    expect(() => decompile('p4', P4, ARMV4T_AGBCC, { prototypes: { makeblob: typedefd } })).toThrow(
      /`makeblob` is declared to return Blob by value/,
    );
    // told only an arity, nothing separates the pointer from an argument, and `gBlob` is dropped
    expect(decompile('p4', P4, ARMV4T_AGBCC, { prototypes: { makeblob: { params: 1 } } }).source).toContain(
      'makeblob(&gDst);',
    );
  });

  // a POINTER to a struct is a register return, whatever keyword it is spelled with — the shape
  // of ac-decomp's `struct message_window_s * mMsg_Get_base_window_p(void)`
  test('a pointer to a struct is not one', () => {
    const g = { params: [], returns: 'struct message_window_s *' };
    expect(declaresAggregateReturn(g)).toBe(false);
    expect(declaresAggregateReturn({ returns: 'const struct S' })).toBe(true);
    const ppc =
      '0 <c>:\n0:\tstwu    r1,-16(r1)\n4:\tmflr    r0\n8:\tstw     r0,20(r1)\n' +
      'c:\tbl      c <c+0xc>\n\t\t\tc: R_PPC_REL24\tg\n' +
      '10:\tlwz     r0,20(r1)\n14:\tmtlr    r0\n18:\taddi    r1,r1,16\n1c:\tblr\n';
    expect(decompile('c', ppc, PPC_MWCC, { prototypes: { g } }).source).toContain('return g();');
    const thumb = 'c:\n\tpush\t{lr}\n\tbl\tg\n\tpop\t{r1}\n\tbx\tr1\n';
    expect(decompile('c', thumb, ARMV4T_AGBCC, { prototypes: { g } }).source).toContain('return g();');
  });

  // DWARF sizes a return and states no kind; a signless non-pointer one wider than a word is an
  // aggregate, whatever the parameters say
  test('a symbol map whose signature returns a struct states one', () => {
    const blob = { size: 64, signed: null };
    const symbols = (params: { size: number | null; signed: boolean | null; pointer?: boolean }[]) =>
      new Map([[0x1000, [{ name: 'makeblob', kind: 'code' as const, signature: { returns: blob, params } }]]]);
    for (const params of [[{ size: 4, signed: null, pointer: true }], [{ size: 12, signed: null }]]) {
      expect(() => decompile('p4', P4, ARMV4T_AGBCC, { symbols: symbols(params) })).toThrow(
        /`makeblob` is declared to return a struct or union by value, and nothing here says whether it comes back/,
      );
    }
    // a word-wide signless return is an enum as often as a struct, and states nothing
    const word = new Map([
      [0x1000, [{ name: 'mke', kind: 'code' as const, signature: { returns: { size: 4, signed: null }, params: [] } }]],
    ]);
    expect(symbolPrototype(word.get(0x1000)![0])).toEqual({ params: [] });
  });

  // `struct W1 { u32 x; }; void q2(s32 i){ mkw(i); usei(i + 1); }` — agbcc hands a one-member
  // word back in r0 (thumb.c:1423-1493), so there is no hidden pointer and no argument moves
  test('one that comes back in the return register takes its arguments where they are declared', () => {
    const mkw = {
      params: ['s32'],
      returns: 'struct W1',
      returnLayout: { kind: 'struct' as const, members: [{ name: 'x', type: 'u32' }] },
    };
    const q2 =
      'q2:\n\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n\tbl\tmkw\n\tadd\tr4, r4, #0x1\n\tadd\tr0, r4, #0\n' +
      '\tbl\tusei\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(decompile('q2', q2, ARMV4T_AGBCC, { prototypes: { mkw } }).source).toContain('mkw(a0);');
    // r0 is the struct's bytes, read off the local the call assigns (hand-written: r0 returned
    // as-is, by a function nothing declares, so it returns the word)
    const q3 = 'q3:\n\tpush\t{lr}\n\tbl\tmkw\n\tpop\t{r1}\n\tbx\tr1\n';
    expect(decompile('q3', q3, ARMV4T_AGBCC, { prototypes: { mkw } }).source).toMatch(
      /struct W1 mkw_ret;\s+mkw_ret = mkw\(a0\);\s+return \*\(s32 \*\)&mkw_ret;/,
    );
    // mwcc hands back up to 8 bytes in r3/r3:r4 — `typedef struct { u8 r, g, b, a; } GXColor;`
    const getcol = {
      params: ['s32'],
      returns: 'GXColor',
      returnLayout: { kind: 'struct' as const, members: ['r', 'g', 'b', 'a'].map((name) => ({ name, type: 'u8' })) },
    };
    const f =
      '00000000 <f>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n   c:\tstw     r31,12(r1)\n' +
      '  10:\tmr      r31,r3\n  14:\tbl      14 <f+0x14>\n\t\t\t14: R_PPC_REL24\tgetcol\n  18:\taddi    r3,r31,1\n' +
      '  1c:\tbl      1c <f+0x1c>\n\t\t\t1c: R_PPC_REL24\tusei\n  20:\tlwz     r0,20(r1)\n  24:\tlwz     r31,12(r1)\n' +
      '  28:\tmtlr    r0\n  2c:\taddi    r1,r1,16\n  30:\tblr\n';
    const usei = { params: ['s32'], returnsVoid: true as const };
    expect(decompile('f', f, PPC_MWCC, { prototypes: { getcol, usei } }).source).toContain('getcol(a0);');
    // …and r3 past it is the struct's bytes, all four of them (hand-written: the call's result read
    // as a word)
    const u = f.replace('<f>', '<u>').replace('addi    r3,r31,1', 'addi    r3,r3,1');
    expect(decompile('u', u, PPC_MWCC, { prototypes: { getcol, usei } }).source).toMatch(
      /getcol_ret = getcol\(a0\);\s+return usei\(\*\(s32 \*\)&getcol_ret \+ 1\);/,
    );
  });

  // `struct F1 { f32 x; }`, `struct E1 { Kind k; }` and `struct BF { u32 a:8; u32 b:8; }` each come
  // back in r0 (the same q2 as `mkw`'s, compiled), and mwcc's `typedef struct { f32 x, y; } Vec2;`
  // in r3:r4 (the same `f` as `getcol`'s)
  test('a float, an enum or a bitfield member is sized by the target', () => {
    const q2 =
      'q2:\n\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n\tbl\tmkw\n\tadd\tr4, r4, #0x1\n\tadd\tr0, r4, #0\n' +
      '\tbl\tusei\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n';
    const usei = { params: ['s32'], returnsVoid: true as const };
    for (const members of [
      [{ name: 'x', type: 'float' }],
      [{ name: 'k', type: 'enum Kind' }],
      [
        { name: 'a', type: 'u32', bits: 8 },
        { name: 'b', type: 'u32', bits: 8 },
      ],
    ]) {
      const mkw = { params: ['s32'], returns: 'struct W1', returnLayout: { kind: 'struct' as const, members } };
      expect(decompile('q2', q2, ARMV4T_AGBCC, { prototypes: { mkw, usei } }).source).toMatch(
        /mkw\(a0\);\s+usei\(a0 \+ 1\);/,
      );
    }
    const getv = {
      params: ['s32'],
      returns: 'Vec2',
      returnLayout: { kind: 'struct' as const, members: ['x', 'y'].map((name) => ({ name, type: 'float' })) },
    };
    const f =
      '00000000 <f>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n   c:\tstw     r31,12(r1)\n' +
      '  10:\tmr      r31,r3\n  14:\tbl      14 <f+0x14>\n\t\t\t14: R_PPC_REL24\tgetv\n  18:\taddi    r3,r31,1\n' +
      '  1c:\tbl      1c <f+0x1c>\n\t\t\t1c: R_PPC_REL24\tusei\n  20:\tlwz     r0,20(r1)\n  24:\tlwz     r31,12(r1)\n' +
      '  28:\tmtlr    r0\n  2c:\taddi    r1,r1,16\n  30:\tblr\n';
    expect(decompile('f', f, PPC_MWCC, { prototypes: { getv, usei } }).source).toContain('getv(a0);');
  });

  // `void f(void){ mkw(5); other(); }` and `void g(s32 i){ if (i) mkw(i); other(); }` — r0 past
  // `mkw` holds the struct, so a guessed arity for `other` must not read what r0 held before it
  test('a guessed call after one does not take the value its return register held before', () => {
    const mkw = {
      params: ['s32'],
      returns: 'struct W1',
      returnLayout: { kind: 'struct' as const, members: [{ name: 'x', type: 'u32' }] },
    };
    const f = 'f:\n\tpush\t{lr}\n\tmov\tr0, #0x5\n\tbl\tmkw\n\tbl\tother\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(decompile('f', f, ARMV4T_AGBCC, { prototypes: { mkw } }).source).toMatch(/mkw\(5\);\s+other\(\);/);
    const g = 'g:\n\tpush\t{lr}\n\tcmp\tr0, #0\n\tbeq\t.L3\n\tbl\tmkw\n.L3:\n\tbl\tother\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(decompile('g', g, ARMV4T_AGBCC, { prototypes: { mkw } }).source).toMatch(/mkw\(a0\);\s+other\(\);/);
    // mwcc_242_81: `GXColor getcol(s32); void f(s32 i){ getcol(i); other(); }`
    const getcol = {
      params: ['s32'],
      returns: 'GXColor',
      returnLayout: { kind: 'struct' as const, members: ['r', 'g', 'b', 'a'].map((name) => ({ name, type: 'u8' })) },
    };
    const ppc =
      '00000000 <f>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n' +
      '   c:\tbl      c <f+0xc>\n\t\t\tc: R_PPC_REL24\tgetcol\n  10:\tbl      10 <f+0x10>\n' +
      '\t\t\t10: R_PPC_REL24\tother\n  14:\tlwz     r0,20(r1)\n  18:\tmtlr    r0\n  1c:\taddi    r1,r1,16\n  20:\tblr\n';
    const lifted = decompile('f', ppc, PPC_MWCC, { prototypes: { getcol } }).source;
    expect(lifted).toContain('getcol(a0);');
    expect(lifted).toMatch(/other\(\)/);
  });

  // `struct W1 fillw(s32 *); void f(void){ s32 v; fillw(&v); usei(v); }` — agbcc hands W1 back in
  // r0, so the frame word at argument 0 is an out-parameter, not the storage of a return
  test('one that comes back in the return register takes a frame word as an out-parameter', () => {
    const fillw = {
      params: ['s32 *'],
      returns: 'struct W1',
      returnLayout: { kind: 'struct' as const, members: [{ name: 'x', type: 'u32' }] },
    };
    const f =
      'f:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x4\n\tmov\tr0, sp\n\tbl\tfillw\n\tldr\tr0, [sp]\n\tbl\tusei\n' +
      '\tadd\tsp, sp, #0x4\n\tpop\t{r0}\n\tbx\tr0\n';
    const usei = { params: ['s32'], returnsVoid: true as const };
    expect(decompile('f', f, ARMV4T_AGBCC, { prototypes: { fillw, usei } }).source).toMatch(
      /fillw\(&sp0\);\s+usei\(sp0\);/,
    );
  });

  test('a PowerPC call to one not known to come back in registers declines', () => {
    const asm =
      '7c <p4>:\n7c:\tstwu    r1,-16(r1)\n80:\tmflr    r0\n84:\tlis     r3,0\n\t\t\t86: R_PPC_ADDR16_HA\tgDst\n' +
      '88:\tlis     r4,0\n\t\t\t8a: R_PPC_ADDR16_HA\tgBlob\n8c:\tstw     r0,20(r1)\n90:\taddi    r3,r3,0\n' +
      '\t\t\t92: R_PPC_ADDR16_LO\tgDst\n94:\taddi    r4,r4,0\n\t\t\t96: R_PPC_ADDR16_LO\tgBlob\n' +
      '98:\tbl      98 <p4+0x1c>\n\t\t\t98: R_PPC_REL24\tmakeblob\n9c:\tlwz     r0,20(r1)\na0:\tmtlr    r0\n' +
      'a4:\taddi    r1,r1,16\na8:\tblr\n';
    const makeblob = { params: ['const void *'], returns: 'struct Blob64' };
    expect(() => decompile('p4', asm, PPC_MWCC, { prototypes: { makeblob } })).toThrow(
      /'makeblob' is declared to return struct Blob64 by value/,
    );
  });
});

// THE CALLEE HALF (frontend/own-struct-return.ts). agbcc's `struct S8 rmk8(s32 x){ struct S8 s;
// s.a = x; s.b = x + 1; return s; }` stores through the r0 it was handed and hands r0 back, and
// mwcc_242_81's `rmk12`, a 12-byte struct, stores through r3: with nothing declared each is the
// pointer function `s32 *f(s32 *a0, s32 a1)`, and under its declaration the struct return it is. A
// struct that comes back in r0 is that register's word, spelled as the struct where it is one
// word of one integer member (agbcc's `struct S1 { u32 x; }`).
describe('a function that itself returns a struct', () => {
  const u32s = (...names: string[]) => ({
    kind: 'struct' as const,
    members: names.map((name) => ({ name, type: 'u32' })),
  });
  const S8 = { params: ['s32'], returns: 'struct S8', returnLayout: u32s('a', 'b') };
  const S12 = { params: ['s32'], returns: 'struct S12', returnLayout: u32s('a', 'b', 'c') };
  const rmk8 = 'rmk8:\n\tadd\tr2, r1, #0\n\tadd\tr3, r1, #0x1\n\tstr\tr2, [r0]\n\tstr\tr3, [r0, #0x4]\n\tbx\tlr\n';

  test('through memory, a stated declaration lifts the struct it returns, on agbcc', () => {
    expect(decompile('rmk8', rmk8, ARMV4T_AGBCC, { prototypes: { rmk8: S8 } }).source).toMatch(
      /struct S8 rmk8\(s32 a0\) \{\n\s+struct S8 ret;\n\s+ret\.a = a0;\n\s+ret\.b = a0 \+ 1;\n\s+return ret;\n\}/,
    );
    expect(decompile('rmk8', rmk8, ARMV4T_AGBCC, {}).source).toMatch(/s32 \* rmk8\(s32 \*a0, s32 a1\)/);
  });

  test('through memory, a stated declaration lifts the struct it returns, on mwcc', () => {
    const rmk12 =
      '14 <rmk12>:\n14:\tstwu    r1,-32(r1)\n18:\taddi    r5,r4,1\n1c:\taddi    r0,r4,2\n20:\tstw     r4,0(r3)\n' +
      '24:\tstw     r5,4(r3)\n28:\tstw     r4,8(r1)\n2c:\tstw     r5,12(r1)\n30:\tstw     r0,16(r1)\n' +
      '34:\tstw     r0,8(r3)\n38:\taddi    r1,r1,32\n3c:\tblr\n';
    expect(decompile('rmk12', rmk12, PPC_MWCC, { prototypes: { rmk12: S12 } }).source).toMatch(
      /struct S12 rmk12\(s32 a0\) \{\n\s+struct S12 ret;\n\s+ret\.a = a0;\n\s+ret\.b = a0 \+ 1;\n\s+ret\.c = a0 \+ 2;\n\s+return ret;/,
    );
  });

  // agbcc -O2 `struct S { int a, b, c; }; struct S sr(int n){ struct S t; if (n > 0) { t = sr(n - 1);
  // t.a += 1; } else { t.a = 0; t.b = n; t.c = gk; } return t; }` (the synthetic row
  // `sretbody_selfret`): its own call hands `t` over at argument 0, and nothing declares `sr`
  const sr =
    '\t.code\t16\n\t.text\n\t.globl\tsr\n\t.thumb_func\nsr:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0xc\n\tadd\tr4, r0, #0\n\tcmp\tr1, #0\n\tble\t.L3\n' +
    '\tsub\tr1, r1, #0x1\n\tmov\tr0, sp\n\tbl\tsr\n\tldr\tr0, [sp]\n\tadd\tr0, r0, #0x1\n\tstr\tr0, [sp]\n\tb\t.L4\n' +
    '.L3:\n\tmov\tr0, #0x0\n\tstr\tr0, [sp]\n\tstr\tr1, [sp, #0x4]\n\tldr\tr0, .L5\n\tldr\tr0, [r0]\n' +
    '\tstr\tr0, [sp, #0x8]\n.L4:\n\tadd\tr1, r4, #0\n\tmov\tr0, sp\n\tldmia\tr0!, {r2, r3, r5}\n' +
    '\tstmia\tr1!, {r2, r3, r5}\n\tadd\tr0, r4, #0\n\tadd\tsp, sp, #0xc\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n' +
    '.L6:\n\t.align\t2, 0\n.L5:\n\t.word\tgk\n';

  // Its returns hand back the pointer, so no scan of them proves `sr` takes none — but the callee is
  // the function under lift, whose printed reading of argument 0 is what its own call is handed: the
  // struct it returns through memory and the out-parameter it is read as are the same bytes.
  test('a call to itself is handed the frame object its own reading of argument 0 fills', () => {
    const { source } = decompile('sr', sr, ARMV4T_AGBCC, {});
    expect(source).toMatch(/s32 \* sr\(s32 \*a0, s32 a1\) \{/);
    expect(source).toContain('u8 sp0[12];');
    expect(source).toContain('sr(sp0, a1 - 1);');
    // …and the same body calling another function nothing declares still declines
    expect(() => decompile('sr', sr.replace('\tbl\tsr', '\tbl\tmk'), ARMV4T_AGBCC, {})).toThrow(
      /`mk` takes it at argument 0 and nothing says what that callee returns/,
    );
  });

  // A declaration of its own, stated or the context's, is the one the definition prints, and the
  // call need not fit it: the context's struct return, the visible parameters of `struct S sr(int)`
  // with the hidden pointer left out (which would print the call as `sr(sp0)`), a return the
  // lift cannot size
  test.each<[string, DecompileOptions]>([
    ['the context returns the struct', { ownContextProto: S12 }],
    ['a stated one gives only the visible parameters', { prototypes: { sr: { params: ['s32'] } } }],
    ['a stated one returns a name nothing lays out', { prototypes: { sr: { params: ['s32'], returns: 'S' } } }],
  ])('…and declines where %s', (_, options) => {
    expect(() => decompile('sr', sr, ARMV4T_AGBCC, options)).toThrow(
      /`sr` takes it at argument 0 and nothing says what that callee returns/,
    );
  });

  // agbcc `struct S fm(int n, int m){ … t = fm(n - 1, m); … t.a = m; … }`: `m` stays in r2 for the
  // call, so the guessed arity reads `fm(sp0, a1 - 1)` against the three parameters printed — a call
  // that does not compile (frontend/call-arity.ts `sizeCallsToItself`)
  test('…and declines where its own call passes fewer arguments than it takes', () => {
    const fm = sr.replace('\tmov\tr0, #0x0\n\tstr\tr0, [sp]\n', '\tstr\tr2, [sp]\n');
    expect(fm).not.toBe(sr);
    expect(() => decompile('sr', fm, ARMV4T_AGBCC, {})).toThrow(
      /its call to itself passes 2 arguments where its definition takes 3/,
    );
  });

  // agbcc -O2 `struct S { int a, b, c, d; }; struct S fq(int n){ struct S t, r; r.b = n; r.c = gk;
  // r.d = 3; if (n > 0) { t = fq(n - 1); r.a = t.a; } else r.a = 1; return r; }`: `n` is copied to r2
  // before the call, so the guessed arity takes it past the two parameters the definition prints,
  // where that definition reads nothing
  const fq =
    '\t.code\t16\n\t.text\n\t.globl\tfq\n\t.thumb_func\nfq:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0x20\n' +
    '\tadd\tr4, r0, #0\n\tadd\tr2, r1, #0\n\tadd\tr1, sp, #0x10\n\tstr\tr2, [r1, #0x4]\n\tldr\tr0, .L6\n' +
    '\tldr\tr0, [r0]\n\tstr\tr0, [r1, #0x8]\n\tmov\tr0, #0x3\n\tstr\tr0, [r1, #0xc]\n\tadd\tr5, r1, #0\n' +
    '\tcmp\tr2, #0\n\tble\t.L3\n\tsub\tr1, r2, #0x1\n\tmov\tr0, sp\n\tbl\tfq\n\tldr\tr0, [sp]\n\tb\t.L5\n' +
    '.L7:\n\t.align\t2, 0\n.L6:\n\t.word\tgk\n.L3:\n\tmov\tr0, #0x1\n.L5:\n\tstr\tr0, [sp, #0x10]\n' +
    '\tadd\tr0, r4, #0\n\tadd\tr1, r5, #0\n\tldmia\tr1!, {r2, r3, r5}\n\tstmia\tr0!, {r2, r3, r5}\n' +
    '\tldr\tr1, [r1]\n\tstr\tr1, [r0]\n\tadd\tr0, r4, #0\n\tadd\tsp, sp, #0x20\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n';

  test('…and a call to itself passing a stale word past its parameters is cut to them', () => {
    const { source } = decompile('fq', fq, ARMV4T_AGBCC, {});
    expect(source).toMatch(/s32 \* fq\(s32 \*a0, s32 a1\) \{/);
    expect(source).toContain('fq(sp0, a1 - 1);');
  });

  // agbcc -O2 `struct S12 rmk12(s32 x){ struct S12 s; s.a = x; s.b = 0; s.c = x + 3; return s; }`
  // builds the struct at sp and copies it out with ldmia/stmia, whose write-back nothing reads
  const rmk12 =
    'rmk12:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0xc\n\tstr\tr1, [sp]\n\tmov\tr2, #0x0\n\tstr\tr2, [sp, #0x4]\n' +
    '\tadd\tr1, r1, #0x3\n\tstr\tr1, [sp, #0x8]\n\tadd\tr2, r0, #0\n\tmov\tr1, sp\n\tldmia\tr1!, {r3, r4, r5}\n' +
    '\tstmia\tr2!, {r3, r4, r5}\n\tadd\tsp, sp, #0xc\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n';

  test('a struct built in a frame object and copied out whole is the returned struct', () => {
    const { source } = decompile('rmk12', rmk12, ARMV4T_AGBCC, { prototypes: { rmk12: S12 } });
    expect(source).toMatch(
      /struct S12 rmk12\(s32 a0\) \{\n\s+struct S12 ret;\n\s+ret\.a = a0;\n\s+ret\.b = 0;\n\s+ret\.c = a0 \+ 3;\n\s+return ret;/,
    );
    expect(source).not.toMatch(/sp0/);
  });

  // hand-written: the frame object is read again past the copy, so it is not only the returned
  // struct, and the copy stays — the same function, spelled with the copy as member stores
  test('a frame object read besides its copy is not folded', () => {
    const reread =
      rmk12.replace(
        '\tadd\tsp, sp, #0xc\n',
        '\tldr\tr3, [sp]\n\tldr\tr4, .L4\n\tstr\tr3, [r4]\n\tadd\tsp, sp, #0xc\n',
      ) + '\t.align\t2, 0\n.L4:\n\t.word\tgW\n';
    const { source } = decompile('rmk12', reread, ARMV4T_AGBCC, { prototypes: { rmk12: S12 } });
    expect(source).toMatch(/struct S12 ret;[^]*ret\.a = \*\(s32 \*\)sp0;[^]*return ret;/);
  });

  // agbcc -O2 `struct S12 u1(s32 *p) { struct S12 r; *p = 1; return r; }`: the frame object copied
  // out is stored to by nothing, so it is no struct the body built, and the copy of its unset words
  // stays as what writes `ret` — folded, `ret` would be read and never written
  test('a frame object nothing stores to is not folded', () => {
    const u1 =
      'u1:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0xc\n\tmov\tr2, #0x1\n\tstr\tr2, [r1]\n\tadd\tr2, r0, #0\n' +
      '\tmov\tr1, sp\n\tldmia\tr1!, {r3, r4, r5}\n\tstmia\tr2!, {r3, r4, r5}\n\tadd\tsp, sp, #0xc\n\tpop\t{r4, r5}\n' +
      '\tpop\t{r1}\n\tbx\tr1\n';
    const proto = { params: ['s32 *'], returns: 'struct S12', returnLayout: u32s('a', 'b', 'c') };
    for (const opts of [{ prototypes: { u1: proto } }, { ownContextProto: proto }]) {
      expect(decompile('u1', u1, ARMV4T_AGBCC, opts).source).toMatch(
        /struct S12 u1\(s32 \*a0\) \{[^]*\*a0 = 1;[^]*ret\.a = [^;]+;[^]*ret\.b = [^;]+;[^]*ret\.c = [^;]+;[^]*return ret;/,
      );
    }
  });

  // a candidate's own unit has no header, so the struct its signature spells is defined among its
  // declarations, and the function itself is declared by its definition alone
  test('the struct it returns is defined in the declarations block, stated or from the context', () => {
    for (const opts of [{ prototypes: { rmk8: S8 } }, { ownContextProto: S8 }]) {
      const [c] = enumerateCandidates('rmk8', rmk8, ARMV4T_AGBCC, opts);
      expect(c.source).not.toMatch(/^struct S8 \{/m);
      const decls = renderDeclarations(c.symbolRefs ?? []);
      expect(decls).toContain('struct S8 { u32 a; u32 b; };');
      expect(decls).not.toMatch(/rmk8/);
    }
  });

  // hand-written refusals of the proof: the pointer read back, and the pointer handed to a callee
  const rb = 'rb:\n\tldr\tr2, [r0]\n\tadd\tr2, r2, #0x1\n\tstr\tr2, [r0, #0x4]\n\tstr\tr1, [r0]\n\tbx\tlr\n';
  const esc =
    'esc:\n\tpush\t{r4, lr}\n\tadd\tr4, r0, #0\n\tstr\tr1, [r4]\n\tbl\tuse\n\tadd\tr0, r4, #0\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n';
  const use = { params: ['void *'], returnsVoid: true };

  test('a stated declaration refuses where the pointer is anything but the storage', () => {
    expect(() => decompile('rb', rb, ARMV4T_AGBCC, { prototypes: { rb: S8 } })).toThrow(
      /cannot lift 'rb': it is declared to return struct S8 by value, which this target returns through a hidden pointer in r0, and the lift cannot show that pointer is only its storage: r0 is read by a load/,
    );
    expect(() => decompile('esc', esc, ARMV4T_AGBCC, { prototypes: { esc: S8, use } })).toThrow(
      /the lift cannot show that pointer is only its storage: r0 is read by a call/,
    );
  });

  test("a context's own declaration lifts the struct, and keeps the pointer function with a note where it cannot", () => {
    expect(decompile('rmk8', rmk8, ARMV4T_AGBCC, { ownContextProto: S8 }).source).toMatch(/struct S8 rmk8\(s32 a0\)/);
    const kept = decompile('rb', rb, ARMV4T_AGBCC, { ownContextProto: S8 });
    expect(kept.source).toMatch(/s32 \* rb\(s32 \*a0, s32 a1\)/);
    expect(kept.ownArityNotes).toEqual([
      expect.stringMatching(
        /^\[own-return\] rb: its context declaration `struct S8 rb\(s32\)` returns struct S8 by value, [^]*r0 is read by a load/,
      ),
    ]);
    // …and one nothing lays out keeps it too, saying what is missing
    const unsized = decompile('rmk8', rmk8, ARMV4T_AGBCC, {
      ownContextProto: { ...S8, returnLayout: { kind: 'struct' } },
    });
    expect(unsized.source).toMatch(/s32 \* rmk8\(s32 \*a0, s32 a1\)/);
    expect(unsized.ownArityNotes).toEqual([expect.stringMatching(/\[own-return\] rmk8: [^]*nothing here lays it out/)]);
  });

  // kleod's `struct Unk_0800BEF0_2 sub_0800BEF0(struct Unk_0800BEF0 arg0);`: a parameter list the
  // arity bound cannot lay out — a struct by value, `...`, `()` — still says the return, which comes
  // first, so the context's entry carries it and the bound abstains
  test("a context's own declaration whose parameters bound nothing still lifts the struct it returns", () => {
    const struct = 'typedef int s32; struct S8 { unsigned a, b; }; struct P1 { s32 x; };\n';
    for (const decl of ['struct S8 rmk8(struct P1 p);', 'struct S8 rmk8(s32 n, ...);', 'struct S8 rmk8();']) {
      const entry = ownContextEntry(prototypesFromContext(struct + decl, 'c'), 'rmk8');
      expect(decompile('rmk8', rmk8, ARMV4T_AGBCC, { ownContextProto: entry }).source).toMatch(
        /struct S8 rmk8\(s32 a0\) \{\n\s+struct S8 ret;\n\s+ret\.a = a0;\n\s+ret\.b = a0 \+ 1;\n\s+return ret;/,
      );
    }
    // …and where the proof fails, the pointer function says so, spelling the declaration it read
    const entry = ownContextEntry(prototypesFromContext(struct + 'struct S8 rb(s32 n, ...);', 'c'), 'rb');
    const kept = decompile('rb', rb, ARMV4T_AGBCC, { ownContextProto: entry });
    expect(kept.source).toMatch(/s32 \* rb\(s32 \*a0, s32 a1\)/);
    expect(kept.ownArityNotes).toEqual([
      expect.stringMatching(
        /^\[own-return\] rb: its context declaration `struct S8 rb\(s32, \.\.\.\)` returns struct S8/,
      ),
    ]);
  });

  // agbcc and mwcc hand a one-word struct back in r0/r3, which holds its one member
  test('in the return register, it is that register, and a one-word struct of one member is the struct', () => {
    const rmk1 = 'rmk1:\n\tadd\tr0, r0, #0x1\n\tbx\tlr\n';
    const S1 = { params: ['s32'], returns: 'struct S1', returnLayout: u32s('x') };
    const one = /struct S1 rmk1\(s32 a0\) \{\n\s+struct S1 ret;\n\s+ret\.x = a0 \+ 1;\n\s+return ret;\n\}/;
    expect(decompile('rmk1', rmk1, ARMV4T_AGBCC, { prototypes: { rmk1: S1 } }).source).toMatch(one);
    expect(decompile('rmk1', rmk1, ARMV4T_AGBCC, { ownContextProto: S1 }).source).toMatch(one);
    // a halfword struct is not all of the word agbcc rounds it to, so the word is the return
    const S2 = {
      params: ['s32'],
      returns: 'struct S2',
      returnLayout: { kind: 'struct' as const, members: [{ name: 'h', type: 'u16' }] },
    };
    expect(decompile('rmk1', rmk1, ARMV4T_AGBCC, { prototypes: { rmk1: S2 } }).source).toMatch(/return a0 \+ 1;/);
  });

  // A `--proto` table spells the return and lays nothing out; the context it is lifted beside does
  // (`withOwnReturnLayout`), for a tag and for a typedef name alike
  const CTX = 'typedef unsigned int u32;\nstruct S1 { u32 x; };\ntypedef struct { u32 a, b; } T8;\n';
  const rmk1 = 'rmk1:\n\tadd\tr0, r0, #0x1\n\tbx\tlr\n';

  test('a stated tag the context lays out in the return register lifts, and unsized it says what is missing', () => {
    const stated = { rmk1: { params: ['s32'], returns: 'struct S1' } };
    const prototypes = withOwnReturnLayout(stated, 'rmk1', CTX, 'c');
    expect(prototypes?.rmk1?.returnLayout).toEqual(u32s('x'));
    expect(decompile('rmk1', rmk1, ARMV4T_AGBCC, { prototypes }).source).toMatch(/ret\.x = a0 \+ 1;\n\s+return ret;/);
    expect(() => decompile('rmk1', rmk1, ARMV4T_AGBCC, { prototypes: stated })).toThrow(
      /it is declared to return struct S1 by value, and nothing here lays it out, and this target's rule needs its layout/,
    );
  });

  test('a stated typedef of a struct is that struct, returned through memory', () => {
    const rt8 = 'rt8:\n\tadd\tr2, r1, #0x1\n\tstr\tr2, [r0]\n\tstr\tr1, [r0, #0x4]\n\tbx\tlr\n';
    const prototypes = withOwnReturnLayout({ rt8: { params: ['s32'], returns: 'T8' } }, 'rt8', CTX, 'c');
    expect(prototypes?.rt8?.returnLayout).toEqual(u32s('a', 'b'));
    expect(decompile('rt8', rt8, ARMV4T_AGBCC, { prototypes }).source).toMatch(
      /T8 rt8\(s32 a0\) \{\n\s+T8 ret;\n\s+ret\.a = a0 \+ 1;\n\s+ret\.b = a0;\n\s+return ret;/,
    );
  });

  test('a scalar, a pointer or a name the context does not lay out is left as stated', () => {
    const stated = { f: { returns: 'u32' }, g: { returns: 'struct S1 *' }, h: { returns: 'BOOL' } };
    for (const name of ['f', 'g', 'h']) {
      expect(withOwnReturnLayout(stated, name, CTX, 'c')).toBe(stated);
    }
  });

  // mwcc's svr4 rule hands an eight-byte struct back in r3:r4, and the lift returns r3 alone — so
  // a context's declaration refuses it as a stated one does, where it would lift `s32 rmk8(s32 a0)`
  test('in a register pair, it refuses', () => {
    const rmk8 = '0 <rmk8>:\n0:\taddi    r4,r3,0\n4:\taddi    r3,r3,1\n8:\tblr\n';
    expect(() => decompile('rmk8', rmk8, PPC_MWCC, { prototypes: { rmk8: S8 } })).toThrow(
      /it is declared to return struct S8 by value, and this target hands its 8 bytes back in two registers/,
    );
    expect(() => decompile('rmk8', rmk8, PPC_MWCC, { ownContextProto: S8 })).toThrow(
      /its context declaration says it returns struct S8 by value, and this target hands its 8 bytes back in two registers [^]*\(`struct S8 rmk8\(s32\)`\)/,
    );
  });
  // agbcc -O2 `struct S8 f(int unused, int y){ struct S8 s; s.a = y; s.b = 1; return s; }`: a
  // non-leaf whose 8-byte struct takes DImode, so its epilogue pops the return address into r2 as a
  // `long long`'s does. The declaration explains that epilogue only where the proof holds.
  const wide =
    'wide:\n\tpush\t{r4, lr}\n\tadd\tr3, r2, #0\n\tmov\tr4, #0x1\n\tstr\tr3, [r0]\n\tstr\tr4, [r0, #0x4]\n' +
    '\tpop\t{r4}\n\tpop\t{r2}\n\tbx\tr2\n';
  const S8two = { params: ['s32', 's32'], returns: 'struct S8', returnLayout: u32s('a', 'b') };
  const eightBytes = /the epilogue of 'wide' says the return type is 5 to 8 bytes/;

  test('an 8-byte struct whose epilogue says 8 bytes is the struct, on agbcc, where the proof holds', () => {
    const struct =
      /struct S8 wide\(s32 a0, s32 a1\) \{\n\s+struct S8 ret;\n\s+ret\.a = a1;\n\s+ret\.b = 1;\n\s+return ret;/;
    expect(decompile('wide', wide, ARMV4T_AGBCC, { prototypes: { wide: S8two } }).source).toMatch(struct);
    expect(decompile('wide', wide, ARMV4T_AGBCC, { ownContextProto: S8two }).source).toMatch(struct);
    // nothing declared, the epilogue is all there is to read
    expect(() => decompile('wide', wide, ARMV4T_AGBCC, {})).toThrow(eightBytes);
    // the pointer handed to a callee: no proof, so the epilogue's refusal stands on both declarations
    const passed = wide.replace('\tpop\t{r4}\n', '\tbl\tuse\n\tpop\t{r4}\n');
    const both: DecompileOptions[] = [
      { prototypes: { wide: S8two, use } },
      { prototypes: { use }, ownContextProto: S8two },
    ];
    for (const opts of both) {
      // …and says why the struct that would explain the epilogue is not shown to be it
      expect(() => decompile('wide', passed, ARMV4T_AGBCC, opts)).toThrow(
        /says the return type is 5 to 8 bytes [^]*; the 8-byte struct its own declaration returns through r0 would explain it, but the lift cannot show r0 is only that struct's storage: r0 is read by a call/,
      );
    }
  });

  // mwcc does not hand the pointer back: its callee leaves in r3 whatever was last there (a
  // reloaded frame word it also stores; target.ts `structReturnHandsBackPointer`). Hand-written,
  // the shape of rmk12 with r3 reused before the blr for a word the body stores.
  test('on mwcc, what r3 holds at the blr is no part of a struct return', () => {
    const reused =
      '0 <ru>:\n0:\taddi    r5,r4,1\n4:\tstw     r4,0(r3)\n8:\tstw     r5,4(r3)\n' +
      'c:\tli      r0,0\n10:\tstw     r0,8(r3)\n14:\tmr      r3,r5\n18:\tblr\n';
    const proto = { params: ['s32'], returns: 'struct S12', returnLayout: u32s('a', 'b', 'c') };
    const struct =
      /struct S12 ru\(s32 a0\) \{\n\s+struct S12 ret;\n\s+ret\.a = a0;\n\s+ret\.b = a0 \+ 1;\n\s+ret\.c = 0;\n\s+return ret;/;
    expect(decompile('ru', reused, PPC_MWCC, { prototypes: { ru: proto } }).source).toMatch(struct);
    expect(decompile('ru', reused, PPC_MWCC, { ownContextProto: proto }).source).toMatch(struct);
    // …where agbcc's r0 must still be the pointer at every return
    const r0 = 'ru:\n\tadd\tr2, r1, #0x1\n\tstr\tr1, [r0]\n\tstr\tr2, [r0, #0x4]\n\tmov\tr0, #0x7\n\tbx\tlr\n';
    expect(() => decompile('ru', r0, ARMV4T_AGBCC, { prototypes: { ru: S8 } })).toThrow(
      /a return hands back something other than the address it was handed in r0/,
    );
  });

  // …save a value computed for that return alone, which no struct return computes: mwcc_242_81 -O4,p
  // `int fake(struct S12 *p, int x) { p->a = x; p->b = 0; p->c = 1; return x * 2; }` under a header
  // that says `struct S12 fake(int x)` would drop the `x * 2` it returns
  test('on mwcc, a return of a value nothing else reads is no struct return', () => {
    const fake =
      '0 <fake>:\n0:\tstw     r4,0(r3)\n4:\tli      r5,0\n8:\tli      r0,1\nc:\tstw     r5,4(r3)\n' +
      '10:\tstw     r0,8(r3)\n14:\tslwi    r3,r4,1\n18:\tblr\n';
    const proto = { params: ['s32'], returns: 'struct S12', returnLayout: u32s('a', 'b', 'c') };
    const alone = /a return hands back in r3 a value nothing else reads/;
    expect(() => decompile('fake', fake, PPC_MWCC, { prototypes: { fake: proto } })).toThrow(alone);
    const kept = decompile('fake', fake, PPC_MWCC, { ownContextProto: proto });
    expect(kept.source).toMatch(/s32 fake\(s32 \*a0, s32 a1\) \{[^]*return a1 << 1;/);
    expect(kept.ownArityNotes).toEqual([expect.stringMatching(/^\[own-return\] fake: [^]*nothing else reads/)]);
  });

  // a register struct that is not one word of one member stays the word, and says why
  test('a register struct kept as the word carries a note, and takes no hidden argument word', () => {
    const rmk2 = 'rmk2:\n\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x10\n\tbx\tlr\n';
    const S2 = {
      params: ['s32'],
      returns: 'struct S2',
      returnLayout: { kind: 'struct' as const, members: [{ name: 'h', type: 'u16' }] },
    };
    for (const [opts, which] of [
      [{ prototypes: { rmk2: S2 } }, 'declaration'],
      [{ ownContextProto: S2 }, 'context declaration'],
    ] as const) {
      expect(decompile('rmk2', rmk2, ARMV4T_AGBCC, opts).ownArityNotes).toEqual([
        `[own-return] rmk2: its ${which} \`struct S2 rmk2(s32)\` returns struct S2 by value in r0, and it is not one ` +
          "word that is all one integer member, or a call's struct of its type with a member at byte 0 written — lifted as " +
          'the word the machine code returns, which the header contradicts',
      ]);
    }
    // the bound reads the target's rule: a struct in r0 puts no pointer ahead of the one parameter
    const past = rmk2.replace('\tbx\tlr', '\torr\tr0, r1\n\tbx\tlr');
    expect(decompile('rmk2', past, ARMV4T_AGBCC, { ownContextProto: S2 }).ownArityNotes[0]).toMatch(
      /fills 1 argument word, and the body reads r1 past it/,
    );
  });
});

// `struct V3 { float a; float b; s32 c; }; extern struct V3 gV3; void f(s32 x){ struct V3 s = mkv3(x);
//  gV3 = s; }` — the copy is `ldmia`/`stmia` words, so each floating member's bits are read as an
// integer and stored through an integer cell this lift spells, which converts nothing, as the kmc
// row `sretfl`'s `gF = s.f;` is into a global nothing declares (mips-struct-return.test.ts).
test('a struct with floating members copied whole as words reads those members as their bits', () => {
  const CPV3 =
    'f:\n\tpush\t{r4, lr}\n\tadd\tsp, sp, #-0xc\n\tadd\tr1, r0, #0\n\tmov\tr0, sp\n\tbl\tmkv3\n\tldr\tr1, .L3\n' +
    '\tmov\tr0, sp\n\tldmia\tr0!, {r2, r3, r4}\n\tstmia\tr1!, {r2, r3, r4}\n\tadd\tsp, sp, #0xc\n\tpop\t{r4}\n' +
    '\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgV3\n';
  const members = [
    { name: 'a', type: 'float' },
    { name: 'b', type: 'float' },
    { name: 'c', type: 's32' },
  ];
  const mkv3 = { params: ['s32'], returns: 'struct V3', returnLayout: { kind: 'struct' as const, members } };
  expect(decompile('f', CPV3, ARMV4T_AGBCC, { prototypes: { mkv3 } }).source).toMatch(
    /p1 = \(s32 \*\)&gV3;\s+sp0 = mkv3\(a0\);\s+v0 = p0\[1\];[^]*p1\[1\] = v0;/,
  );
});

// agbcc reads a multi-word struct-return temp back with direct sp loads: `struct S8 s = mk8(x);
// gW = s.a; gW2 = s.b;` is `mov r0, sp / bl mk8 / ldr r1, [sp] / ldr r2, [sp, #0x4]`. The callee
// declared to return the struct through memory owns `[0, sizeof)` of the address it is handed, so
// the word at [sp,#4] is the temp's member, not an SSA slot beside it.
// THE WORD BUILT IN A REGISTER (frontend/own-struct-return.ts `storeInsertedMembers`). agbcc keeps
// `struct R { u16 a; u8 b; u8 pad; } r;` in a register it never sets, writes each member as an
// `and`/`orr` insert on it and stores the word through r0. Every fixture not marked otherwise is
// agbcc's output at the corpus flags for the source above it.
describe('a returned struct built in a register by member inserts', () => {
  const members = [
    { name: 'a', type: 'u16' },
    { name: 'b', type: 'u8' },
    { name: 'pad', type: 'u8' },
  ];
  const R = (...params: string[]) => ({
    params,
    returns: 'struct R',
    returnLayout: { kind: 'struct' as const, members },
  });
  const USE = { params: ['s32'], returnsVoid: true };
  const lift = (name: string, asm: string, proto: object, target = ARMV4T_AGBCC) =>
    decompile(name, asm, target, { prototypes: { [name]: proto, use: USE } } as DecompileOptions).source;

  // `struct R q1(u16 x, u8 y) { struct R r; r.a = x; r.b = y; return r; }`
  const Q1 =
    'q1:\n\tpush\t{r4, lr}\n\tlsl\tr1, r1, #0x10\n\tlsr\tr1, r1, #0x10\n\tlsl\tr2, r2, #0x18\n' +
    '\tldr\tr3, .L3\n\tand\tr4, r4, r3\n\torr\tr4, r4, r1\n\tlsr\tr2, r2, #0x8\n\tldr\tr1, .L3+0x4\n' +
    '\tand\tr4, r4, r1\n\torr\tr4, r4, r2\n\tstr\tr4, [r0]\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n.L4:\n' +
    '\t.align\t2, 0\n.L3:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.align\t2, 0\n';
  test('each insert is a store to the member whose bits it replaces', () => {
    const source = lift('q1', Q1, R('u16', 'u8'));
    expect(source).toMatch(
      /struct R q1\(u16 a0, u8 a1\) \{\n\s+struct R ret;\n\s+ret\.a = a0;\n\s+ret\.b = a1;\n\s+return ret;\n\}/,
    );
  });

  // `extern s32 gX; struct R q2(u32 z, u32 w, u8 y) { struct R r; r.a = 0; r.b = y; gX = z + w;
  //  return r; }` — the `and` alone
  const Q2 =
    'q2:\n\tpush\t{r4, r5, lr}\n\tlsl\tr3, r3, #0x18\n\tldr\tr4, .L3\n\tand\tr5, r5, r4\n' +
    '\tlsr\tr3, r3, #0x8\n\tldr\tr4, .L3+0x4\n\tand\tr5, r5, r4\n\torr\tr5, r5, r3\n\tldr\tr3, .L3+0x8\n' +
    '\tadd\tr1, r1, r2\n\tstr\tr1, [r3]\n\tstr\tr5, [r0]\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L4:\n' +
    '\t.align\t2, 0\n.L3:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.word\tgX\n';
  // `… q3(u32 z, u32 w, u16 x) { … r.a = x; r.b = 5; gX = z + w; … }` — `mov r3, #0xa0; lsl r3, #0xb`
  const Q3 =
    'q3:\n\tpush\t{r4, r5, lr}\n\tlsl\tr3, r3, #0x10\n\tlsr\tr3, r3, #0x10\n\tldr\tr4, .L6\n' +
    '\tand\tr5, r5, r4\n\torr\tr5, r5, r3\n\tldr\tr3, .L6+0x4\n\tand\tr5, r5, r3\n\tmov\tr3, #0xa0\n' +
    '\tlsl\tr3, r3, #0xb\n\torr\tr5, r5, r3\n\tldr\tr3, .L6+0x8\n\tadd\tr1, r1, r2\n\tstr\tr1, [r3]\n' +
    '\tstr\tr5, [r0]\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L7:\n\t.align\t2, 0\n.L6:\n' +
    '\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.word\tgX\n';
  // `… q4(u32 z, u32 w, u16 x) { … r.a = 0xffff; r.pad = x; gX = z + w; … }` — the `orr` alone,
  // and a member that ends the word, whose value nothing truncates
  const Q4 =
    'q4:\n\tpush\t{r4, r5, lr}\n\tldr\tr4, .L9\n\torr\tr5, r5, r4\n\tlsl\tr3, r3, #0x18\n' +
    '\tldr\tr4, .L9+0x4\n\tand\tr5, r5, r4\n\torr\tr5, r5, r3\n\tldr\tr3, .L9+0x8\n\tadd\tr1, r1, r2\n' +
    '\tstr\tr1, [r3]\n\tstr\tr5, [r0]\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L10:\n\t.align\t2, 0\n' +
    '.L9:\n\t.word\t0xffff\n\t.word\t0xffffff\n\t.word\tgX\n';
  test('a member cleared, set to a constant, or set to all ones is that constant stored', () => {
    expect(lift('q2', Q2, R('u32', 'u32', 'u8'))).toMatch(/ret\.a = 0;\n\s+ret\.b = a2;\n\s+gX = /);
    expect(lift('q3', Q3, R('u32', 'u32', 'u16'))).toMatch(/ret\.a = a2;\n\s+ret\.b = 5;\n\s+gX = /);
    expect(lift('q4', Q4, R('u32', 'u32', 'u16'))).toMatch(/ret\.a = 65535;\n\s+ret\.pad = a2;\n\s+gX = /);
  });

  // `struct R q5(s32 x) { struct R r; r.a = x; r.b = x >> 3; return r; }` — `asr #3; lsl #24; lsr #8`
  const Q5 =
    'q5:\n\tpush\t{r4, lr}\n\tlsl\tr2, r1, #0x10\n\tlsr\tr2, r2, #0x10\n\tldr\tr3, .L15\n' +
    '\tand\tr4, r4, r3\n\torr\tr4, r4, r2\n\tasr\tr1, r1, #0x3\n\tlsl\tr1, r1, #0x18\n' +
    '\tlsr\tr1, r1, #0x8\n\tldr\tr2, .L15+0x4\n\tand\tr4, r4, r2\n\torr\tr4, r4, r1\n\tstr\tr4, [r0]\n' +
    '\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n.L16:\n\t.align\t2, 0\n.L15:\n\t.word\t-0x10000\n' +
    '\t.word\t-0xff0001\n\t.align\t2, 0\n';
  test('a value truncated onto the member is stored as the truncation', () => {
    expect(lift('q5', Q5, R('s32'))).toMatch(
      /struct R ret;\n\s+ret\.a = \(u16\)a0;\n\s+ret\.b = \(u8\)\(a0 >> 3\);\n\s+return ret;/,
    );
  });

  // `struct RQ { u8 a; u8 b; u8 c; u8 d; }; struct RQ q6(u32 x, u32 y, u32 z) { struct RQ r;
  //  r.a = x; r.b = y; r.c = z; r.d = x + y; return r; }` — z is read by its truncation alone, as
  // q1's `u8 y` is, but its `lsl r3, #0x18` is behind the inserts of `a` and `b`
  const Q6 =
    'q6:\n\tpush\t{r4, r5, r6, lr}\n\tlsl\tr4, r1, #0x18\n\tlsr\tr4, r4, #0x18\n\tldr\tr5, .L101\n' +
    '\tand\tr6, r6, r5\n\torr\tr6, r6, r4\n\tlsl\tr4, r2, #0x18\n\tlsr\tr4, r4, #0x10\n' +
    '\tldr\tr5, .L101+0x4\n\tand\tr6, r6, r5\n\torr\tr6, r6, r4\n\tlsl\tr3, r3, #0x18\n' +
    '\tlsr\tr3, r3, #0x8\n\tldr\tr4, .L101+0x8\n\tand\tr6, r6, r4\n\torr\tr6, r6, r3\n\tadd\tr1, r1, r2\n' +
    '\tlsl\tr1, r1, #0x18\n\tldr\tr2, .L101+0xc\n\tand\tr6, r6, r2\n\torr\tr6, r6, r1\n\tstr\tr6, [r0]\n' +
    '\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n.L102:\n\t.align\t2, 0\n.L101:\n\t.word\t-0x100\n' +
    '\t.word\t-0xff01\n\t.word\t-0xff0001\n\t.word\t0xffffff\n';
  test('a parameter truncated behind an earlier insert keeps its width', () => {
    const quad = {
      returns: 'struct RQ',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })) },
    };
    const source = lift('q6', Q6, quad);
    expect(source).toMatch(/q6\(s32 a0, s32 a1, s32 a2\)/);
    expect(source).toMatch(/ret\.b = \(u8\)a1;\n\s+ret\.c = \(u8\)a2;\n\s+ret\.d = a0 \+ a1;/);
  });

  const kept = /\*\(s32 \*\)&ret = /;

  // `struct R q8(struct R *p, u16 x) { struct R r = *p; r.a = x; return r; }` — the word is `*p`'s
  const Q8 =
    'q8:\n\tlsl\tr2, r2, #0x10\n\tlsr\tr2, r2, #0x10\n\tldr\tr1, [r1]\n\tldr\tr3, .L3\n' +
    '\tand\tr1, r1, r3\n\torr\tr1, r1, r2\n\tstr\tr1, [r0]\n\tbx\tlr\n.L4:\n\t.align\t2, 0\n.L3:\n' +
    '\t.word\t-0x10000\n\t.align\t2, 0\n';
  test('a word rooted at anything but a register never set stays the word', () => {
    expect(lift('q8', Q8, R('struct R *', 'u16'))).toMatch(kept);
  });

  // `struct R wth(u32 x, u32 y, struct R r) { r.a = x; r.b = y; return r; }` — the word is the
  // by-value argument in r3. Under a declaration that leaves that argument out, r3 is never set
  const WTH =
    'wth:\n\tpush\t{r4, lr}\n\tlsl\tr1, r1, #0x10\n\tlsr\tr1, r1, #0x10\n\tldr\tr4, .L3\n' +
    '\tand\tr4, r4, r3\n\torr\tr1, r1, r4\n\tlsl\tr2, r2, #0x18\n\tlsr\tr2, r2, #0x8\n\tldr\tr3, .L3+0x4\n' +
    '\tand\tr3, r3, r1\n\torr\tr2, r2, r3\n\tstr\tr2, [r0]\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n.L4:\n' +
    '\t.align\t2, 0\n.L3:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n';
  // `struct R q12(u8 y) { struct R r; r.a = 0; r.b = y; return r; }` — a local agbcc put in r3,
  // which the machine code does not tell from that argument
  const Q12 =
    'q12:\n\tlsl\tr1, r1, #0x18\n\tldr\tr2, .L6\n\tand\tr3, r3, r2\n\tlsr\tr1, r1, #0x8\n' +
    '\tldr\tr2, .L6+0x4\n\tand\tr3, r3, r2\n\torr\tr3, r3, r1\n\tstr\tr3, [r0]\n\tbx\tlr\n.L7:\n' +
    '\t.align\t2, 0\n.L6:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.align\t2, 0\n';
  // `struct R w2(u32 x, u32 y, struct R r) { struct R t; if (x) { t = r; use(1); } t.a = y;
  //  t.b = x; return t; }` — r3 is copied into r7 on one path only, so the word's root is the join
  // of two registers never set, which collapses to one keyed r7
  const W2 =
    'w2:\n\tpush\t{r4, r5, r6, r7, lr}\n\tadd\tr6, r0, #0\n\tadd\tr5, r1, #0\n\tadd\tr4, r2, #0\n' +
    '\tcmp\tr5, #0\n\tbeq\t.L7\n\tadd\tr7, r3, #0\n\tmov\tr0, #0x1\n\tbl\tuse\n.L7:\n' +
    '\tlsl\tr2, r4, #0x10\n\tlsr\tr2, r2, #0x10\n\tldr\tr0, .L8\n\tand\tr0, r0, r7\n' +
    '\torr\tr2, r2, r0\n\tlsl\tr1, r5, #0x18\n\tlsr\tr1, r1, #0x8\n\tldr\tr0, .L8+0x4\n' +
    '\tand\tr0, r0, r2\n\torr\tr1, r1, r0\n\tstr\tr1, [r6]\n\tadd\tr0, r6, #0\n' +
    '\tpop\t{r4, r5, r6, r7}\n\tpop\t{r1}\n\tbx\tr1\n.L9:\n\t.align\t2, 0\n.L8:\n' +
    '\t.word\t-0x10000\n\t.word\t-0xff0001\n';
  test('a word rooted at an argument register never set stays the word, with its marker', () => {
    const short = lift('wth', WTH, R('u32', 'u32'));
    expect(short).toMatch(kept);
    expect(short).toMatch(/uninit_r3/);
    expect(lift('q12', Q12, R('u8'))).toMatch(/uninit_r3[^]*\*\(s32 \*\)&ret = /);
    // the argument register a collapsed join absorbed
    expect(lift('w2', W2, R('u32', 'u32'))).toMatch(/uninit_r7[^]*\*\(s32 \*\)&ret = /);
  });

  // `struct RQ l0(void) { struct RQ r; r.a = gX; r.b = 1; r.c = 2; r.d = 3; return r; }` — a leaf's
  // word is in r3, and the four inserts leave none of its bits
  const L0 =
    'l0:\n\tldr\tr1, .L24\n\tldrb\tr2, [r1]\n\tldr\tr1, .L24+0x4\n\tand\tr3, r3, r1\n' +
    '\torr\tr3, r3, r2\n\tldr\tr1, .L24+0x8\n\tand\tr3, r3, r1\n\tmov\tr1, #0x80\n' +
    '\tlsl\tr1, r1, #0x1\n\torr\tr3, r3, r1\n\tldr\tr1, .L24+0xc\n\tand\tr3, r3, r1\n' +
    '\tmov\tr1, #0x80\n\tlsl\tr1, r1, #0xa\n\torr\tr3, r3, r1\n\tldr\tr1, .L24+0x10\n' +
    '\tand\tr3, r3, r1\n\tmov\tr1, #0xc0\n\tlsl\tr1, r1, #0x12\n\torr\tr3, r3, r1\n' +
    '\tstr\tr3, [r0]\n\tbx\tlr\n.L25:\n\t.align\t2, 0\n.L24:\n\t.word\tgX\n\t.word\t-0x100\n' +
    '\t.word\t-0xff01\n\t.word\t-0xff0001\n\t.word\t0xffffff\n';
  test('a word over an argument register whose every bit the inserts replace is the member stores', () => {
    const quad = {
      params: [],
      returns: 'struct RQ',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })) },
    };
    const stores = /struct RQ l0\(void\) \{[^]*ret\.b = 1;\n\s+ret\.c = 2;\n\s+ret\.d = 3;\n\s+return ret;/;
    expect(lift('l0', L0, quad)).toMatch(stores);
    // under a context declaration r3 is no parameter either: nothing of it is read
    const context = decompile('l0', L0, ARMV4T_AGBCC, { ownContextProto: quad } as DecompileOptions);
    expect(context.source).toMatch(stores);
    expect(context.ownArityNotes).toEqual([]);
    // three of the four members written leave r3's last byte in the word
    const three = L0.replace(
      '\tldr\tr1, .L24+0x10\n\tand\tr3, r3, r1\n\tmov\tr1, #0xc0\n\tlsl\tr1, r1, #0x12\n\torr\tr3, r3, r1\n',
      '',
    );
    expect(three).not.toBe(L0);
    expect(lift('l0', three, quad)).toMatch(/uninit_r3[^]*\*\(s32 \*\)&ret = /);
    expect(decompile('l0', three, ARMV4T_AGBCC, { ownContextProto: quad } as DecompileOptions).ownArityNotes).toEqual([
      expect.stringMatching(/the body reads r3 past it/),
    ]);
  });

  // `struct R o1(u32 x, u32 y, u32 z) { struct R r; r.a = x; r.b = y; r.pad = 0xff; return r; }` —
  // the member's all-ones is built, `mov r1, #0xff; lsl r1, r1, #0x18`, where 0xffff is a pool word
  const O1 =
    'o1:\n\tpush\t{r4, lr}\n\tlsl\tr1, r1, #0x10\n\tlsr\tr1, r1, #0x10\n\tldr\tr3, .L24\n' +
    '\tand\tr4, r4, r3\n\torr\tr4, r4, r1\n\tlsl\tr2, r2, #0x18\n\tlsr\tr2, r2, #0x8\n' +
    '\tldr\tr1, .L24+0x4\n\tand\tr4, r4, r1\n\torr\tr4, r4, r2\n\tmov\tr1, #0xff\n' +
    '\tlsl\tr1, r1, #0x18\n\torr\tr4, r4, r1\n\tstr\tr4, [r0]\n\tpop\t{r4}\n\tpop\t{r1}\n\tbx\tr1\n' +
    '.L25:\n\t.align\t2, 0\n.L24:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n';
  // `struct RQ j2(void) { struct RQ r; r.a = gX; r.b = 1; r.c = 2; r.d = 0xff; return r; }` — a leaf,
  // its word in r3, whose last byte the built all-ones replaces
  const J2 =
    'j2:\n\tldr\tr1, .L45\n\tldrb\tr2, [r1]\n\tldr\tr1, .L45+0x4\n\tand\tr3, r3, r1\n' +
    '\torr\tr3, r3, r2\n\tldr\tr1, .L45+0x8\n\tand\tr3, r3, r1\n\tmov\tr1, #0x80\n\tlsl\tr1, r1, #0x1\n' +
    '\torr\tr3, r3, r1\n\tldr\tr1, .L45+0xc\n\tand\tr3, r3, r1\n\tmov\tr1, #0x80\n\tlsl\tr1, r1, #0xa\n' +
    '\torr\tr3, r3, r1\n\tmov\tr1, #0xff\n\tlsl\tr1, r1, #0x18\n\torr\tr3, r3, r1\n\tstr\tr3, [r0]\n' +
    '\tbx\tlr\n.L46:\n\t.align\t2, 0\n.L45:\n\t.word\tgX\n\t.word\t-0x100\n\t.word\t-0xff01\n' +
    '\t.word\t-0xff0001\n';
  // `extern u8 gB[]; struct RQ j1(void) { struct RQ r; if (gX) { r.a = 1; r.b = 2; r.c = 3;
  //  r.d = gB[0]; return r; } r.a = gB[1]; r.b = 5; r.c = 6; r.d = 7; return r; }` — a leaf whose two
  // arms both read r2 and meet at `orr r2, r2, r0; str r2, [r3]`
  const J1 =
    'j1:\n\tadd\tr3, r0, #0\n\tldr\tr0, .L40\n\tldr\tr0, [r0]\n\tcmp\tr0, #0\n\tbeq\t.L38\n' +
    '\tldr\tr0, .L40+0x4\n\tand\tr2, r2, r0\n\tmov\tr0, #0x1\n\torr\tr2, r2, r0\n\tldr\tr0, .L40+0x8\n' +
    '\tand\tr2, r2, r0\n\tmov\tr0, #0x80\n\tlsl\tr0, r0, #0x2\n\torr\tr2, r2, r0\n\tldr\tr0, .L40+0xc\n' +
    '\tand\tr2, r2, r0\n\tmov\tr0, #0xc0\n\tlsl\tr0, r0, #0xa\n\torr\tr2, r2, r0\n' +
    '\tldr\tr0, .L40+0x10\n\tldrb\tr0, [r0]\n\tlsl\tr0, r0, #0x18\n\tldr\tr1, .L40+0x14\n' +
    '\tand\tr2, r2, r1\n\tb\t.L39\n.L41:\n\t.align\t2, 0\n.L40:\n\t.word\tgX\n\t.word\t-0x100\n' +
    '\t.word\t-0xff01\n\t.word\t-0xff0001\n\t.word\tgB\n\t.word\t0xffffff\n.L38:\n\tldr\tr0, .L42\n' +
    '\tldrb\tr1, [r0, #0x1]\n\tldr\tr0, .L42+0x4\n\tand\tr2, r2, r0\n\torr\tr2, r2, r1\n' +
    '\tldr\tr0, .L42+0x8\n\tand\tr2, r2, r0\n\tmov\tr0, #0xa0\n\tlsl\tr0, r0, #0x3\n\torr\tr2, r2, r0\n' +
    '\tldr\tr0, .L42+0xc\n\tand\tr2, r2, r0\n\tmov\tr0, #0xc0\n\tlsl\tr0, r0, #0xb\n\torr\tr2, r2, r0\n' +
    '\tldr\tr0, .L42+0x10\n\tand\tr2, r2, r0\n\tmov\tr0, #0xe0\n\tlsl\tr0, r0, #0x13\n.L39:\n' +
    '\torr\tr2, r2, r0\n\tstr\tr2, [r3]\n\tadd\tr0, r3, #0\n\tbx\tlr\n.L43:\n\t.align\t2, 0\n.L42:\n' +
    '\t.word\tgB\n\t.word\t-0x100\n\t.word\t-0xff01\n\t.word\t-0xff0001\n\t.word\t0xffffff\n';
  test('all ones built by a shift is the member set to all ones, and replaces its bits of the word', () => {
    expect(lift('o1', O1, R('u32', 'u32', 'u32'))).toMatch(
      /ret\.a = \(u16\)a0;\n\s+ret\.b = \(u8\)a1;\n\s+ret\.pad = 255;\n\s+return ret;/,
    );
    const quad = {
      params: [],
      returns: 'struct RQ',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })) },
    };
    const j2 = decompile('j2', J2, ARMV4T_AGBCC, { ownContextProto: quad } as DecompileOptions);
    expect(j2.source).toMatch(/struct RQ j2\(void\) \{[^]*ret\.c = 2;\n\s+ret\.d = 255;\n\s+return ret;/);
    expect(j2.ownArityNotes).toEqual([]);
    const j1 = decompile('j1', J1, ARMV4T_AGBCC, { ownContextProto: quad } as DecompileOptions);
    expect(j1.source).toMatch(
      /struct RQ j1\(void\) \{[^]*ret\.c = 3;\n\s+ret\.d = \*p0;\n\s+\} else \{\n\s+ret\.a = p0\[1\];[^]*ret\.d = 7;\n\s+\}\n\s+return ret;/,
    );
    expect(j1.source).not.toMatch(/uninit|&ret/);
    expect(j1.ownArityNotes).toEqual([]);
  });

  // `extern s32 gX; extern u8 gB[]; struct R d5(u32 x, u32 y, u32 z) { struct R r; gX = x; r.a = y;
  //  r.pad = z; gB[(u8)z] = y; return r; }` — the inserts sit between the two global stores
  const D5 =
    'd5:\n\tpush\t{r4, r5, lr}\n\tldr\tr4, .L15\n\tstr\tr1, [r4]\n\tlsl\tr1, r2, #0x10\n' +
    '\tlsr\tr1, r1, #0x10\n\tldr\tr4, .L15+0x4\n\tand\tr5, r5, r4\n\torr\tr5, r5, r1\n' +
    '\tlsl\tr3, r3, #0x18\n\tlsr\tr4, r3, #0x18\n\tldr\tr1, .L15+0x8\n\tand\tr5, r5, r1\n' +
    '\torr\tr5, r5, r3\n\tldr\tr1, .L15+0xc\n\tadd\tr4, r4, r1\n\tstrb\tr2, [r4]\n' +
    '\tstr\tr5, [r0]\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L16:\n\t.align\t2, 0\n.L15:\n' +
    '\t.word\tgX\n\t.word\t-0x10000\n\t.word\t0xffffff\n\t.word\tgB\n';
  // `struct R e1(u32 x, u32 y, u32 z) { struct R r; r.a = x; if (z) use(1); r.b = y; return r; }`
  // — the insert of `a` is a block ahead of the one that stores the word
  const E1 =
    'e1:\n\tpush\t{r4, r5, r6, lr}\n\tadd\tr6, r0, #0\n\tadd\tr5, r2, #0\n\tlsl\tr1, r1, #0x10\n' +
    '\tlsr\tr1, r1, #0x10\n\tldr\tr0, .L4\n\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tcmp\tr3, #0\n' +
    '\tbeq\t.L3\n\tmov\tr0, #0x1\n\tbl\tuse\n.L3:\n\tlsl\tr0, r5, #0x18\n\tlsr\tr0, r0, #0x8\n' +
    '\tldr\tr1, .L4+0x4\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tstr\tr4, [r6]\n' +
    '\tadd\tr0, r6, #0\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n.L5:\n\t.align\t2, 0\n.L4:\n' +
    '\t.word\t-0x10000\n\t.word\t-0xff0001\n';
  test('each member store sits where its insert did, among the other statements', () => {
    expect(lift('d5', D5, R('u32', 'u32', 'u32'))).toMatch(
      /gX = a0;\n\s+ret\.a = \(u16\)a1;\n\s+ret\.pad = a2;\n\s+[^\n]*gB[^\n]* = a1;\n\s+return ret;/,
    );
    expect(lift('e1', E1, R('u32', 'u32', 'u32'))).toMatch(
      /ret\.a = [^\n]*a0;\n\s+if \(a2 != 0\) use\(1\);\n\s+ret\.b = \(u8\)a1;\n\s+return ret;/,
    );
  });

  // `extern u16 gA; extern s32 gX; struct R q7(u32 z, u16 x, u8 y) { struct R r; gX = z; r.a = x;
  //  if (y) { r.b = y; gA = r.a; } return r; }` — the word with `a` inserted is read back by
  // `gA = r.a` and joins at the store
  const Q7 =
    'q7:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tlsl\tr2, r2, #0x10\n\tlsr\tr2, r2, #0x10\n' +
    '\tlsl\tr3, r3, #0x18\n\tlsr\tr3, r3, #0x18\n\tldr\tr0, .L4\n\tstr\tr1, [r0]\n\tldr\tr0, .L4+0x4\n' +
    '\tand\tr4, r4, r0\n\torr\tr4, r4, r2\n\tcmp\tr3, #0\n\tbeq\t.L3\n\tlsl\tr0, r3, #0x10\n' +
    '\tldr\tr1, .L4+0x8\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L4+0xc\n\tstrh\tr4, [r0]\n' +
    '.L3:\n\tstr\tr4, [r5]\n\tadd\tr0, r5, #0\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L5:\n' +
    '\t.align\t2, 0\n.L4:\n\t.word\tgX\n\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.word\tgA\n';
  test('a word something else reads, or that reaches its store through a join, stays the word', () => {
    const q7 = lift('q7', Q7, R('u32', 'u16', 'u8'));
    expect(q7).toMatch(kept);
    expect(q7).toMatch(/uninit_r4/);
  });

  // `extern s32 gX; struct R q9(u32 z, u16 x, u8 y) { struct R r; if (y) { r.a = x; r.b = y;
  //  return r; } r.a = 0xffff; gX = z; return r; }` — cross-jumping leaves one `str` where the two
  // arms meet
  const Q9 =
    'q9:\n\tpush\t{r4, r5, r6, lr}\n\tadd\tr5, r0, #0\n\tadd\tr6, r1, #0\n\tlsl\tr2, r2, #0x10\n' +
    '\tlsr\tr2, r2, #0x10\n\tlsl\tr3, r3, #0x18\n\tlsr\tr1, r3, #0x18\n\tcmp\tr1, #0\n\tbeq\t.L3\n' +
    '\tldr\tr0, .L5\n\tand\tr4, r4, r0\n\torr\tr4, r4, r2\n\tlsl\tr1, r1, #0x10\n\tldr\tr0, .L5+0x4\n' +
    '\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tb\t.L4\n.L6:\n\t.align\t2, 0\n.L5:\n\t.word\t-0x10000\n' +
    '\t.word\t-0xff0001\n.L3:\n\tldr\tr0, .L7\n\torr\tr4, r4, r0\n\tldr\tr0, .L7+0x4\n\tstr\tr6, [r0]\n' +
    '.L4:\n\tstr\tr4, [r5]\n\tadd\tr0, r5, #0\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n.L8:\n' +
    '\t.align\t2, 0\n.L7:\n\t.word\t0xffff\n\t.word\tgX\n';
  // `struct E { u16 lo; u16 hi; u8 kind; }; struct R q10(struct E *e, u32 n, u16 x) { struct R r;
  //  u32 i; for (i = 0; i < n; i++) { if (x >= e[i].lo && x <= e[i].hi) { r.a = e[i].lo;
  //  r.b = e[i].kind; return r; } } r.a = 0xffff; return r; }`
  const Q10 =
    'q10:\n\tpush\t{r4, r5, r6, r7, lr}\n\tadd\tr6, r0, #0\n\tadd\tr5, r2, #0\n\tlsl\tr3, r3, #0x10\n' +
    '\tlsr\tr3, r3, #0x10\n\tmov\tr2, #0x0\n\tcmp\tr2, r5\n\tbcs\t.L4\n\tldr\tr0, .L10\n\tmov\tip, r0\n' +
    '.L6:\n\tldrh\tr0, [r1]\n\tcmp\tr3, r0\n\tbcc\t.L5\n\tldrh\tr7, [r1, #0x2]\n\tcmp\tr3, r7\n' +
    '\tbhi\t.L5\n\tmov\tr2, ip\n\tand\tr4, r4, r2\n\torr\tr4, r4, r0\n\tldrb\tr1, [r1, #0x4]\n' +
    '\tlsl\tr1, r1, #0x10\n\tldr\tr0, .L10+0x4\n\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tb\t.L9\n.L11:\n' +
    '\t.align\t2, 0\n.L10:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n.L5:\n\tadd\tr1, r1, #0x8\n' +
    '\tadd\tr2, r2, #0x1\n\tcmp\tr2, r5\n\tbcc\t.L6\n.L4:\n\tldr\tr0, .L12\n\torr\tr4, r4, r0\n.L9:\n' +
    '\tstr\tr4, [r6]\n\tadd\tr0, r6, #0\n\tpop\t{r4, r5, r6, r7}\n\tpop\t{r1}\n\tbx\tr1\n.L13:\n' +
    '\t.align\t2, 0\n.L12:\n\t.word\t0xffff\n';
  test('one store where two arms meet is each arm storing its own members', () => {
    expect(lift('q9', Q9, R('u32', 'u16', 'u8'))).toMatch(
      /if \(a2 != 0\) \{\n\s+ret\.a = a1;\n\s+ret\.b = a2;\n\s+\} else \{\n\s+ret\.a = 65535;\n\s+gX = a0;\n\s+\}\n\s+return ret;/,
    );
    const q10 = lift('q10', Q10, R('struct E *', 'u32', 'u16'));
    expect(q10).toMatch(
      /ret\.a = v0->field_0;\n\s+ret\.b = v0->field_4;\n\s+return ret;[^]*ret\.a = 65535;\n\s+return ret;/,
    );
    expect(q10).not.toMatch(/uninit|&ret/);
  });

  // `struct R t1(u32 x, u32 y, u32 z) { struct R r; if (x) { r.a = y; r.b = 1; r.pad = z; return r; }
  //  r.a = z; r.b = 2; r.pad = y; return r; }` — the arms end in the same `and; orr`, so
  // cross-jumping merged the insert of `pad` with the `str` and each arm passes the value it takes
  const T1 =
    't1:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tcmp\tr1, #0\n\tbeq\t.L3\n\tlsl\tr0, r2, #0x10\n' +
    '\tlsr\tr0, r0, #0x10\n\tldr\tr1, .L5\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L5+0x4\n' +
    '\tand\tr4, r4, r0\n\tmov\tr0, #0x80\n\tlsl\tr0, r0, #0x9\n\torr\tr4, r4, r0\n' +
    '\tlsl\tr1, r3, #0x18\n\tb\t.L4\n.L6:\n\t.align\t2, 0\n.L5:\n\t.word\t-0x10000\n' +
    '\t.word\t-0xff0001\n.L3:\n\tlsl\tr0, r3, #0x10\n\tlsr\tr0, r0, #0x10\n\tldr\tr1, .L7\n' +
    '\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L7+0x4\n\tand\tr4, r4, r0\n\tmov\tr0, #0x80\n' +
    '\tlsl\tr0, r0, #0xa\n\torr\tr4, r4, r0\n\tlsl\tr1, r2, #0x18\n.L4:\n\tldr\tr0, .L7+0x8\n' +
    '\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tstr\tr4, [r5]\n\tadd\tr0, r5, #0\n\tpop\t{r4, r5}\n' +
    '\tpop\t{r1}\n\tbx\tr1\n.L8:\n\t.align\t2, 0\n.L7:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n' +
    '\t.word\t0xffffff\n';
  // `extern u8 gB[]; … t4(…) { … if (x) { r.a = y; r.b = gB[z]; return r; } r.a = 0xffff; return r; }`
  // — the shared `orr` is the insert of `b` in one arm and of `a`, all ones, in the other
  const T4 =
    't4:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tcmp\tr1, #0\n\tbeq\t.L17\n\tlsl\tr0, r2, #0x10\n' +
    '\tlsr\tr0, r0, #0x10\n\tldr\tr1, .L19\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L19+0x4\n' +
    '\tadd\tr0, r3, r0\n\tldrb\tr0, [r0]\n\tlsl\tr0, r0, #0x10\n\tldr\tr1, .L19+0x8\n' +
    '\tand\tr4, r4, r1\n\tb\t.L18\n.L20:\n\t.align\t2, 0\n.L19:\n\t.word\t-0x10000\n\t.word\tgB\n' +
    '\t.word\t-0xff0001\n.L17:\n\tldr\tr0, .L21\n.L18:\n\torr\tr4, r4, r0\n\tstr\tr4, [r5]\n' +
    '\tadd\tr0, r5, #0\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L22:\n\t.align\t2, 0\n.L21:\n' +
    '\t.word\t0xffff\n';
  // `… t7(…) { … if (x) { r.a = y; r.b = 1; r.pad = z; gX = y; return r; } r.a = z; r.b = 2;
  //  r.pad = y; gX = y; return r; }` — the store to gX is merged too, and stays where the arms meet
  const T7 =
    't7:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tcmp\tr1, #0\n\tbeq\t.L73\n\tlsl\tr0, r2, #0x10\n' +
    '\tlsr\tr0, r0, #0x10\n\tldr\tr1, .L75\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L75+0x4\n' +
    '\tand\tr4, r4, r0\n\tmov\tr0, #0x80\n\tlsl\tr0, r0, #0x9\n\torr\tr4, r4, r0\n' +
    '\tlsl\tr1, r3, #0x18\n\tb\t.L74\n.L76:\n\t.align\t2, 0\n.L75:\n\t.word\t-0x10000\n' +
    '\t.word\t-0xff0001\n.L73:\n\tlsl\tr0, r3, #0x10\n\tlsr\tr0, r0, #0x10\n\tldr\tr1, .L77\n' +
    '\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L77+0x4\n\tand\tr4, r4, r0\n\tmov\tr0, #0x80\n' +
    '\tlsl\tr0, r0, #0xa\n\torr\tr4, r4, r0\n\tlsl\tr1, r2, #0x18\n.L74:\n\tldr\tr0, .L77+0x8\n' +
    '\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tldr\tr0, .L77+0xc\n\tstr\tr2, [r0]\n\tstr\tr4, [r5]\n' +
    '\tadd\tr0, r5, #0\n\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L78:\n\t.align\t2, 0\n.L77:\n' +
    '\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.word\t0xffffff\n\t.word\tgX\n';
  // `… t5(…) { … if (x) { r.a = y; r.b = 1; gX = 1; r.pad = 7; return r; } r.a = z; r.b = 2; gX = 1;
  //  r.pad = 7; return r; }` — the merged tail is the `orr` of `b`, the store to gX and the insert
  // of `pad`, whose constant is computed where the arms meet
  const T5 =
    't5:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tcmp\tr1, #0\n\tbeq\t.L59\n\tlsl\tr0, r2, #0x10\n' +
    '\tlsr\tr0, r0, #0x10\n\tldr\tr1, .L61\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L61+0x4\n' +
    '\tand\tr4, r4, r0\n\tmov\tr0, #0x80\n\tlsl\tr0, r0, #0x9\n\tb\t.L60\n.L62:\n\t.align\t2, 0\n' +
    '.L61:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n.L59:\n\tlsl\tr0, r3, #0x10\n\tlsr\tr0, r0, #0x10\n' +
    '\tldr\tr1, .L63\n\tand\tr4, r4, r1\n\torr\tr4, r4, r0\n\tldr\tr0, .L63+0x4\n\tand\tr4, r4, r0\n' +
    '\tmov\tr0, #0x80\n\tlsl\tr0, r0, #0xa\n.L60:\n\torr\tr4, r4, r0\n\tldr\tr1, .L63+0x8\n' +
    '\tmov\tr0, #0x1\n\tstr\tr0, [r1]\n\tldr\tr0, .L63+0xc\n\tand\tr4, r4, r0\n\tmov\tr0, #0xe0\n' +
    '\tlsl\tr0, r0, #0x13\n\torr\tr4, r4, r0\n\tstr\tr4, [r5]\n\tadd\tr0, r5, #0\n\tpop\t{r4, r5}\n' +
    '\tpop\t{r1}\n\tbx\tr1\n.L64:\n\t.align\t2, 0\n.L63:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n' +
    '\t.word\tgX\n\t.word\t0xffffff\n';
  test('a store the arms share their last inserts with is still each arm storing its own members', () => {
    const three = R('u32', 'u32', 'u32');
    expect(lift('t1', T1, three)).toMatch(
      /if \(a0 != 0\) \{\n\s+ret\.a = \(u16\)a1;\n\s+ret\.b = 1;\n\s+ret\.pad = a2;\n\s+\} else \{\n\s+ret\.a = \(u16\)a2;\n\s+ret\.b = 2;\n\s+ret\.pad = a1;\n\s+\}\n\s+return ret;/,
    );
    expect(lift('t4', T4, three)).toMatch(
      /if \(a0 != 0\) \{\n\s+ret\.a = \(u16\)a1;\n\s+ret\.b = \(\(u8 \*\)&gB\)\[a2\];\n\s+\} else \{\n\s+ret\.a = 65535;\n\s+\}\n\s+return ret;/,
    );
    expect(lift('t7', T7, three)).toMatch(/ret\.pad = a1;\n\s+\}\n\s+gX = a1;\n\s+return ret;/);
    expect(lift('t5', T5, three)).toMatch(/ret\.b = 2;\n\s+\}\n\s+ret\.pad = 7;\n\s+gX = 1;\n\s+return ret;/);
    for (const [name, asm] of [
      ['t1', T1],
      ['t4', T4],
      ['t7', T7],
      ['t5', T5],
    ]) {
      expect(lift(name, asm, three)).not.toMatch(/uninit|&ret/);
    }
  });

  // `struct R q11(u32 z, u16 x, u8 y) { struct R r; gX = z; r.a = x; if (y) r.b = y; return r; }`
  // — the word with `a` inserted reaches the join on the branch that skips the insert of `b`
  const Q11 =
    'q11:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tlsl\tr2, r2, #0x10\n\tlsr\tr2, r2, #0x10\n' +
    '\tlsl\tr3, r3, #0x18\n\tlsr\tr3, r3, #0x18\n\tldr\tr0, .L8\n\tstr\tr1, [r0]\n\tldr\tr0, .L8+0x4\n' +
    '\tand\tr4, r4, r0\n\torr\tr4, r4, r2\n\tcmp\tr3, #0\n\tbeq\t.L7\n\tlsl\tr1, r3, #0x10\n' +
    '\tldr\tr0, .L8+0x8\n\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n.L7:\n\tstr\tr4, [r5]\n\tadd\tr0, r5, #0\n' +
    '\tpop\t{r4, r5}\n\tpop\t{r1}\n\tbx\tr1\n.L9:\n\t.align\t2, 0\n.L8:\n\t.word\tgX\n\t.word\t-0x10000\n' +
    '\t.word\t-0xff0001\n';
  test('a join one arm reaches on a conditional branch stays the word', () => {
    const q11 = lift('q11', Q11, R('u32', 'u16', 'u8'));
    expect(q11).toMatch(kept);
    expect(q11).toMatch(/uninit_r4/);
  });

  test('an insert over bits no integer member declares stays the word', () => {
    // the declarations here are not the compiled ones: `pad` an array, and `b` a wider member
    const array = {
      ...R('u16'),
      returnLayout: {
        kind: 'struct' as const,
        members: [...members.slice(0, 2), { name: 'pad', type: 'u8', dims: [1] }],
      },
    };
    expect(lift('q4', Q4, array)).toMatch(kept);
    const wide = {
      ...R('u16', 'u8'),
      returnLayout: { kind: 'struct' as const, members: [members[0], { name: 'b', type: 'u16' }] },
    };
    expect(lift('q1', Q1, wide)).toMatch(kept);
  });

  // `extern s32 gX; struct RH { u16 a; u16 b; }; struct RH g1(void) { struct RH r; s32 x = gX;
  //  r.b = 0x7f; r.a = x & 0xffff; return r; }` — gX's address is formed where the source read
  // it, and the halfword loaded where the insert uses it
  const G1 =
    'g1:\n\tldr\tr2, .L3\n\tldr\tr1, .L3+0x4\n\tand\tr3, r3, r1\n\tmov\tr1, #0xfe\n' +
    '\tlsl\tr1, r1, #0xf\n\torr\tr3, r3, r1\n\tldrh\tr2, [r2]\n\tldr\tr1, .L3+0x8\n' +
    '\tand\tr3, r3, r1\n\torr\tr3, r3, r2\n\tstr\tr3, [r0]\n\tbx\tlr\n.L4:\n\t.align\t2, 0\n' +
    '.L3:\n\t.word\tgX\n\t.word\t0xffff\n\t.word\t-0x10000\n';
  // `struct RH g2(void) { struct RH r; r.b = 0x7f; r.a = gX; return r; }` — the address beside the load
  const G2 =
    'g2:\n\tldr\tr1, .L6\n\tand\tr3, r3, r1\n\tmov\tr1, #0xfe\n\tlsl\tr1, r1, #0xf\n' +
    '\torr\tr3, r3, r1\n\tldr\tr1, .L6+0x4\n\tldrh\tr2, [r1]\n\tldr\tr1, .L6+0x8\n' +
    '\tand\tr3, r3, r1\n\torr\tr3, r3, r2\n\tstr\tr3, [r0]\n\tbx\tlr\n.L7:\n\t.align\t2, 0\n' +
    '.L6:\n\t.word\t0xffff\n\t.word\tgX\n\t.word\t-0x10000\n';
  test('a member read the compiler sank from ahead of the inserts keeps its read ahead of them', () => {
    const pair = {
      params: [],
      returns: 'struct RH',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b'].map((name) => ({ name, type: 'u16' })) },
    };
    expect(lift('g1', G1, pair)).toMatch(/v0 = gX;\n\s+ret\.b = 127;\n\s+ret\.a = v0;\n\s+return ret;/);
    expect(lift('g2', G2, pair)).toMatch(/ret\.b = 127;\n\s+ret\.a = gX;\n\s+return ret;/);
  });

  // `extern u8 gB[]; struct RH h8(u32 i) { struct RH r; s32 x = gB[i]; r.b = 0x7f; r.a = x; return r; }`
  // — the element's address is computed where the source read it
  const H8 =
    'h8:\n\tldr\tr2, .L39\n\tadd\tr1, r1, r2\n\tldr\tr2, .L39+0x4\n\tand\tr3, r3, r2\n' +
    '\tmov\tr2, #0xfe\n\tlsl\tr2, r2, #0xf\n\torr\tr3, r3, r2\n\tldrb\tr2, [r1]\n\tldr\tr1, .L39+0x8\n' +
    '\tand\tr3, r3, r1\n\torr\tr3, r3, r2\n\tstr\tr3, [r0]\n\tbx\tlr\n.L40:\n\t.align\t2, 0\n.L39:\n' +
    '\t.word\tgB\n\t.word\t0xffff\n\t.word\t-0x10000\n';
  // `extern s32 *gPA; struct RH h14(u32 i) { struct RH r; s32 x = gPA[i]; r.b = 0x7f; r.a = x;
  //  return r; }` — the pointer is loaded and indexed ahead of the inserts
  const H14 =
    'h14:\n\tldr\tr2, .L15\n\tldr\tr2, [r2]\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n' +
    '\tldr\tr2, .L15+0x4\n\tand\tr3, r3, r2\n\tmov\tr2, #0xfe\n\tlsl\tr2, r2, #0xf\n\torr\tr3, r3, r2\n' +
    '\tldrh\tr2, [r1]\n\tldr\tr1, .L15+0x8\n\tand\tr3, r3, r1\n\torr\tr3, r3, r2\n\tstr\tr3, [r0]\n' +
    '\tbx\tlr\n.L16:\n\t.align\t2, 0\n.L15:\n\t.word\tgPA\n\t.word\t0xffff\n\t.word\t-0x10000\n';
  // `struct RH h15(u32 i) { struct RH r; r.b = 0x7f; r.a = gPA[i]; return r; }` — and here beside
  // the load
  const H15 =
    'h15:\n\tldr\tr2, .L18\n\tand\tr3, r3, r2\n\tmov\tr2, #0xfe\n\tlsl\tr2, r2, #0xf\n' +
    '\torr\tr3, r3, r2\n\tldr\tr2, .L18+0x4\n\tldr\tr2, [r2]\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n' +
    '\tldrh\tr2, [r1]\n\tldr\tr1, .L18+0x8\n\tand\tr3, r3, r1\n\torr\tr3, r3, r2\n\tstr\tr3, [r0]\n' +
    '\tbx\tlr\n.L19:\n\t.align\t2, 0\n.L18:\n\t.word\t0xffff\n\t.word\tgPA\n\t.word\t-0x10000\n';
  test('so does a read through an address computed ahead of the inserts', () => {
    const pair = {
      params: ['u32'],
      returns: 'struct RH',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b'].map((name) => ({ name, type: 'u16' })) },
    };
    expect(lift('h8', H8, pair)).toMatch(
      /v0 = \(\(u8 \*\)&gB\)\[a0\];\n\s+ret\.b = 127;\n\s+ret\.a = v0;\n\s+return ret;/,
    );
    expect(lift('h14', H14, pair)).toMatch(/v0 = [^;]*gPA\)\[a0\]\.field_0;\n\s+ret\.b = 127;\n\s+ret\.a = v0;\n/);
    expect(lift('h15', H15, pair)).toMatch(/ret\.b = 127;\n\s+ret\.a = [^;]*gPA\)\[a0\]\.field_0;\n\s+return ret;/);
  });

  // `extern s32 gA[], gY; struct RH r17(u32 i) { struct RH r; s32 x = gA[i]; r.b = 0x7f; r.a = x;
  //  gY = 2; return r; }` — the store of gY is behind both inserts and ahead of the word's
  const R17 =
    'r17:\n\tldr\tr2, .L12\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n\tldr\tr2, .L12+0x4\n' +
    '\tand\tr3, r3, r2\n\tmov\tr2, #0xfe\n\tlsl\tr2, r2, #0xf\n\torr\tr3, r3, r2\n' +
    '\tldrh\tr2, [r1]\n\tldr\tr1, .L12+0x8\n\tand\tr3, r3, r1\n\torr\tr3, r3, r2\n' +
    '\tldr\tr2, .L12+0xc\n\tmov\tr1, #0x2\n\tstr\tr1, [r2]\n\tstr\tr3, [r0]\n\tbx\tlr\n' +
    '.L13:\n\t.align\t2, 0\n.L12:\n\t.word\tgA\n\t.word\t0xffff\n\t.word\t-0x10000\n' +
    '\t.word\tgY\n';
  // `struct RQ r10(u32 i, u32 j) { struct RQ r; s32 x = gA[i]; r.a = 1; r.b = x; r.c = j; gY = 2;
  //  r.d = 5; return r; }` — a member written behind the read's own
  const R10 =
    'r10:\n\tpush\t{r4, lr}\n\tldr\tr3, .L33\n\tlsl\tr1, r1, #0x2\n\tadd\tr1, r1, r3\n' +
    '\tldr\tr3, .L33+0x4\n\tand\tr4, r4, r3\n\tmov\tr3, #0x1\n\torr\tr4, r4, r3\n' +
    '\tldrb\tr1, [r1]\n\tlsl\tr1, r1, #0x8\n\tldr\tr3, .L33+0x8\n\tand\tr4, r4, r3\n' +
    '\torr\tr4, r4, r1\n\tlsl\tr2, r2, #0x18\n\tlsr\tr2, r2, #0x8\n\tldr\tr1, .L33+0xc\n' +
    '\tand\tr4, r4, r1\n\torr\tr4, r4, r2\n\tldr\tr2, .L33+0x10\n\tmov\tr1, #0x2\n' +
    '\tstr\tr1, [r2]\n\tldr\tr1, .L33+0x14\n\tand\tr4, r4, r1\n\tmov\tr1, #0xa0\n' +
    '\tlsl\tr1, r1, #0x13\n\torr\tr4, r4, r1\n\tstr\tr4, [r0]\n\tpop\t{r4}\n\tpop\t{r1}\n' +
    '\tbx\tr1\n.L34:\n\t.align\t2, 0\n.L33:\n\t.word\tgA\n\t.word\t-0x100\n\t.word\t-0xff01\n' +
    '\t.word\t-0xff0001\n\t.word\tgY\n\t.word\t0xffffff\n';
  test('and what the source did after the members stays after them', () => {
    const pair = {
      params: ['u32'],
      returns: 'struct RH',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b'].map((name) => ({ name, type: 'u16' })) },
    };
    expect(lift('r17', R17, pair)).toMatch(
      /v0 = [^;]*gA\)\[a0\]\.field_0;\n\s+ret\.b = 127;\n\s+ret\.a = v0;\n\s+gY = 2;\n\s+return ret;/,
    );
    const quad = {
      params: ['u32', 'u32'],
      returns: 'struct RQ',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })) },
    };
    expect(lift('r10', R10, quad)).toMatch(
      /v0 = [^;]*;\n\s+ret\.a = 1;\n\s+ret\.b = v0;\n\s+ret\.c = [^;]*a1;\n\s+gY = 2;\n\s+ret\.d = 5;\n\s+return ret;/,
    );
  });

  // `struct RQ c3(u32 x, u32 y, u32 z) { struct RQ r; r.a = x; r.b = x >> 8; r.c = x >> 16;
  //  r.d = x >> 24; gX = y + z; return r; }` — a byte already at its place is `x & 0xff00`
  const C3 =
    'c3:\n\tpush\t{r4, r5, r6, lr}\n\tlsl\tr4, r1, #0x18\n\tlsr\tr4, r4, #0x18\n\tldr\tr5, .L9\n' +
    '\tand\tr6, r6, r5\n\torr\tr6, r6, r4\n\tmov\tr4, #0xff\n\tlsl\tr4, r4, #0x8\n' +
    '\tand\tr4, r4, r1\n\tldr\tr5, .L9+0x4\n\tand\tr6, r6, r5\n\torr\tr6, r6, r4\n' +
    '\tmov\tr4, #0xff\n\tlsl\tr4, r4, #0x10\n\tand\tr4, r4, r1\n\tldr\tr5, .L9+0x8\n' +
    '\tand\tr6, r6, r5\n\torr\tr6, r6, r4\n\tlsr\tr1, r1, #0x18\n\tlsl\tr1, r1, #0x18\n' +
    '\tldr\tr4, .L9+0xc\n\tand\tr6, r6, r4\n\torr\tr6, r6, r1\n\tldr\tr1, .L9+0x10\n' +
    '\tadd\tr2, r2, r3\n\tstr\tr2, [r1]\n\tstr\tr6, [r0]\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n' +
    '\tbx\tr1\n.L10:\n\t.align\t2, 0\n.L9:\n\t.word\t-0x100\n\t.word\t-0xff01\n' +
    '\t.word\t-0xff0001\n\t.word\t0xffffff\n\t.word\tgX\n';
  // `struct R c4(u32 x, u32 y, u32 z) { struct R r; r.a = x; r.b = (x == y); r.pad = z;
  //  return r; }` — the 0 or 1 joins ahead of its shift
  const C4 =
    'c4:\n\tpush\t{r4, r5, r6, lr}\n\tadd\tr6, r0, #0\n\tadd\tr5, r3, #0\n\tlsl\tr0, r1, #0x10\n' +
    '\tlsr\tr0, r0, #0x10\n\tldr\tr3, .L13\n\tand\tr4, r4, r3\n\torr\tr4, r4, r0\n' +
    '\tmov\tr0, #0x0\n\tcmp\tr1, r2\n\tbne\t.L12\n\tmov\tr0, #0x1\n.L12:\n\tlsl\tr1, r0, #0x10\n' +
    '\tldr\tr0, .L13+0x4\n\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tlsl\tr1, r5, #0x18\n' +
    '\tldr\tr0, .L13+0x8\n\tand\tr4, r4, r0\n\torr\tr4, r4, r1\n\tstr\tr4, [r6]\n' +
    '\tadd\tr0, r6, #0\n\tpop\t{r4, r5, r6}\n\tpop\t{r1}\n\tbx\tr1\n.L14:\n\t.align\t2, 0\n' +
    '.L13:\n\t.word\t-0x10000\n\t.word\t-0xff0001\n\t.word\t0xffffff\n';
  test('a value that can set no bit outside the member is stored shifted down', () => {
    const quad = {
      params: ['u32', 'u32', 'u32'],
      returns: 'struct RQ',
      returnLayout: { kind: 'struct' as const, members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })) },
    };
    expect(lift('c3', C3, quad)).toMatch(
      /ret\.a = \(u8\)a0;\n\s+ret\.b = \(u32\)a0 >> 8;\n\s+ret\.c = \(u32\)a0 >> 16;\n\s+ret\.d = \(u32\)a0 >> 24;\n\s+gX = /,
    );
    const c4 = lift('c4', C4, R('u32', 'u32', 'u32'));
    expect(c4).toMatch(/ret\.b = v0;\n\s+ret\.pad = a2;\n\s+return ret;/);
    expect(c4).not.toMatch(/uninit|&ret/);
    // hand-written: the mask one bit wider than the member, so the `and` does not prove the fit
    const wide = C3.replace('\tmov\tr4, #0xff\n\tlsl\tr4, r4, #0x8\n', '\tmov\tr4, #0xff\n\tlsl\tr4, r4, #0x9\n');
    expect(wide).not.toBe(C3);
    expect(lift('c3', wide, quad)).toMatch(kept);
  });

  test('a value not proved to fit the member stays the word', () => {
    // hand-written: `q1` without the `lsl`/`lsr` that truncates x to 16 bits
    const raw = Q1.replace('\tlsl\tr1, r1, #0x10\n\tlsr\tr1, r1, #0x10\n', '');
    expect(raw).not.toBe(Q1);
    expect(lift('q1', raw, R('s32', 'u8'))).toMatch(kept);
  });

  test('on a big-endian target the word stays the word', () => {
    const big = { ...ARMV4T_AGBCC, capabilities: { ...ARMV4T_AGBCC.capabilities, endianness: 'big' as const } };
    expect(lift('q1', Q1, R('u16', 'u8'), big)).toMatch(kept);
  });
});

describe('the words of a sized struct-return temp are the temp’s', () => {
  const SRET8 =
    'f:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x8\n\tadd\tr1, r0, #0\n\tmov\tr0, sp\n\tbl\tmk8\n' +
    '\tldr\tr1, [sp]\n\tldr\tr2, [sp, #0x4]\n\tldr\tr0, .L3\n\tstr\tr1, [r0]\n\tldr\tr0, .L3+0x4\n\tstr\tr2, [r0]\n' +
    '\tadd\tsp, sp, #0x8\n\tpop\t{r0}\n\tbx\tr0\n.L3:\n\t.word\tgW\n\t.word\tgW2\n';
  const members = [
    { name: 'a', type: 'u32' },
    { name: 'b', type: 'u32' },
  ];
  const mk8 = { params: ['s32'], returns: 'struct S8', returnLayout: { kind: 'struct' as const, members } };

  test('a load at [sp,#4] inside the temp reads its second member', () => {
    const out = decompile('f', SRET8, ARMV4T_AGBCC, { prototypes: { mk8, f: { returnsVoid: true } } }).source;
    expect(out).toContain('struct S8 sp0;');
    expect(out).toMatch(/sp0 = mk8\(a0\);\s+v0 = p0\[1\];[^]*gW2 = v0;/);
  });

  test('a struct nothing sizes leaves the word to the slot model, and declines as before', () => {
    const unsized = { params: ['s32'], returns: 'struct S8' };
    expect(() => decompile('f', SRET8, ARMV4T_AGBCC, { prototypes: { mk8: unsized } })).toThrow();
  });
});
