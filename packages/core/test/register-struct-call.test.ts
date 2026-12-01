// A CALLEE DECLARED TO RETURN A STRUCT THE TARGET HANDS BACK IN THE RETURN REGISTER: the caller's
// read of it (frontend/call-plan.ts `registerStructLocal`, frontend/register-struct-call.ts). A
// listing is the toolchain's output at its canonical flags for `struct T { <m> }; extern struct T
// mk(s32 x); void c(s32 x) { struct T s = mk(x); gV = s.<m>; }`, or for the C its test's comment
// names. These tests pin the spelling, not a recompile; the sret* synthetic rows measure that.
import { describe, expect, test } from 'vitest';

import { renderDeclarations } from '../src/declare';
import { decompile } from '../src/pipeline';
import type { AggregateMember, FnProto } from '../src/proto';
import { globalsFromContext } from '../src/proto-context';
import { enumerateCandidates } from '../src/rank';
import type { SymbolMap } from '../src/symbols';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS } from '../src/target';

const mk = (members: AggregateMember[], kind: 'struct' | 'union' = 'struct'): FnProto => ({
  params: ['s32'],
  returns: 'struct T',
  returnLayout: { kind, members },
});

/** an agbcc caller that stores r0 off `bl mk` with `store` (and `pre` before it) */
const agbcc = (name: string, store: string, pre = '') =>
  `${name}:\n\tpush\t{lr}\n\tbl\tmk\n\tldr\tr1, .L3\n${pre}\t${store}\tr0, [r1]\n\tpop\t{r0}\n\tbx\tr0\n` +
  '.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgV\n';

describe('agbcc: a struct of one member comes back in r0', () => {
  test('a u8, u16 or u32 member is read off the local the call assigns', () => {
    const b1 = decompile('c_b1', agbcc('c_b1', 'strb'), ARMV4T_AGBCC, {
      prototypes: { mk: mk([{ name: 'a', type: 'u8' }]) },
    }).source;
    expect(b1).toMatch(/struct T mk_ret;\s+mk_ret = mk\(a0\);\s+gV = mk_ret\.a;/);
    const h1 = decompile('c_h1', agbcc('c_h1', 'strh'), ARMV4T_AGBCC, {
      prototypes: { mk: mk([{ name: 'a', type: 'u16' }]) },
    }).source;
    expect(h1).toMatch(/mk_ret = mk\(a0\);\s+gV = mk_ret\.a;/);
    const w1 = decompile('c_w1', agbcc('c_w1', 'str'), ARMV4T_AGBCC, {
      prototypes: { mk: mk([{ name: 'a', type: 'u32' }]) },
    }).source;
    expect(w1).toMatch(/mk_ret = mk\(a0\);\s+gV = \*\(s32 \*\)&mk_ret;/);
  });

  test('a bitfield is extracted from the local', () => {
    const bf = agbcc('c_bf', 'str', '\tlsl\tr0, r0, #0x18\n\tlsr\tr0, r0, #0x1c\n');
    const members = [
      { name: 'a', type: 'u32', bits: 4 },
      { name: 'b', type: 'u32', bits: 4 },
    ];
    expect(decompile('c_bf', bf, ARMV4T_AGBCC, { prototypes: { mk: mk(members) } }).source).toMatch(
      /mk_ret = mk\(a0\);\s+gV = \(u32\)\(\*\(s32 \*\)&mk_ret << 24\) >> 28;/,
    );
  });

  // `union T { u32 w; u16 h; }; union T s = mk(x); gV = s.h;`: thumb.c returns a union of integers
  // in r0, and the local is declared as the union the declarations block defines
  test('a union of integers is read off a local of it, each read naming the member of its width', () => {
    const un = (members: { name: string; type: string }[]): FnProto => ({
      ...mk(members, 'union'),
      returns: 'union T',
    });
    const wh = un([
      { name: 'w', type: 'u32' },
      { name: 'h', type: 'u16' },
    ]);
    // the strh keeps the low halfword of r0, which is `h` (raise/aggmembers.ts names it by width)
    expect(decompile('c_un', agbcc('c_un', 'strh'), ARMV4T_AGBCC, { prototypes: { mk: wh } }).source).toMatch(
      /union T mk_ret;\s+mk_ret = mk\(a0\);\s+gV = mk_ret\.h;/,
    );
    const [c] = enumerateCandidates('c_un', agbcc('c_un', 'strh'), ARMV4T_AGBCC, { prototypes: { mk: wh } });
    expect(renderDeclarations(c.symbolRefs ?? [])).toContain('union T { u32 w; u16 h; };');
    // mwcc 2.3.3: a 2-byte read of the home names `h`, not the first member
    const mw = mwcc233('c_un', 'lhz     r0,12(r1)', 'sth');
    expect(
      decompile('c_un', mw, TOOLCHAIN_TARGETS.mwcc_233_163n.description, { prototypes: { ...own('c_un'), mk: wh } })
        .source,
    ).toMatch(/union T mk_ret;\s+mk_ret = mk\(a0\);\s+gV = mk_ret\.h;/);
    // a member that is no integer, or two of one width, names no single member: no local
    for (const members of [
      [
        { name: 'w', type: 'u32' },
        { name: 'f', type: 'float' },
      ],
      [
        { name: 'w', type: 'u32' },
        { name: 'v', type: 's32' },
      ],
    ]) {
      expect(() => decompile('c_un', agbcc('c_un', 'strh'), ARMV4T_AGBCC, { prototypes: { mk: un(members) } })).toThrow(
        /r0 is read on a path where a call has destroyed it/,
      );
    }
  });

  test("each call's struct is its own local, so a read of the first after the second reads the first", () => {
    // `struct T s = mk(x); struct T t = mk(x + 1); gW = s.a + t.a;`, `struct T { u16 a; }`
    const t2 =
      't2:\n\tpush\t{r4, r5, lr}\n\tadd\tr5, r0, #0\n\tbl\tmk\n\tadd\tr4, r0, #0\n\tadd\tr5, r5, #0x1\n' +
      '\tadd\tr0, r5, #0\n\tbl\tmk\n\tldr\tr1, .L3\n\tlsl\tr4, r4, #0x10\n\tlsr\tr4, r4, #0x10\n\tlsl\tr0, r0, #0x10\n' +
      '\tlsr\tr0, r0, #0x10\n\tadd\tr4, r4, r0\n\tstr\tr4, [r1]\n\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n' +
      '.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgW\n';
    expect(decompile('t2', t2, ARMV4T_AGBCC, { prototypes: { mk: mk([{ name: 'a', type: 'u16' }]) } }).source).toMatch(
      /mk_ret = mk\(a0\);\s+v0 = mk_ret\.a;\s+mk_ret_ = mk\(a0 \+ 1\);\s+gW = v0 \+ mk_ret_\.a;/,
    );
  });

  test('a callee nothing declares returns a word, as the same bytes from a scalar callee do', () => {
    expect(decompile('c_w1', agbcc('c_w1', 'str'), ARMV4T_AGBCC, {}).source).toMatch(/gV = mk\(\);/);
  });

  test('a call nothing declares is not handed the struct, or a copy of it, by a guess', () => {
    const decl = { mk: mk([{ name: 'a', type: 'u32' }]) };
    // `other(mk(a), 3)` or `other(mk(a).a, 3)`: the bytes are one
    const inR0 = 'c2:\n\tpush\t{lr}\n\tbl\tmk\n\tmov\tr1, #0x3\n\tbl\tother\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(() => decompile('c2', inR0, ARMV4T_AGBCC, { prototypes: decl })).toThrow(
      /argument 1 of the call to 'other' is a struct an earlier call handed back in r0/,
    );
    const inR1 =
      'c1:\n\tpush\t{lr}\n\tbl\tmk\n\tadd\tr1, r0, #0\n\tmov\tr0, #0x3\n\tbl\tother\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(() => decompile('c1', inR1, ARMV4T_AGBCC, { prototypes: decl })).toThrow(
      /argument 2 of the call to 'other' is a struct an earlier call handed back in r0/,
    );
    // a declaration says which: here, the member
    const other = { params: ['u32', 's32'], returnsVoid: true as const };
    expect(decompile('c2', inR0, ARMV4T_AGBCC, { prototypes: { ...decl, other } }).source).toMatch(
      /mk_ret = mk\(a0\);\s+other\(\*\(s32 \*\)&mk_ret, 3\);/,
    );
    // and a guessed call after the struct takes nothing it left in r0
    const after = 'f:\n\tpush\t{lr}\n\tbl\tmk\n\tbl\tother\n\tpop\t{r0}\n\tbx\tr0\n';
    expect(decompile('f', after, ARMV4T_AGBCC, { prototypes: decl }).source).toMatch(/mk\(a0\);\s+other\(\);/);
  });

  // `extern struct T gA[4]; void t(s32 x, s32 i) { gA[i] = mk(x); }`: the bytes are a scalar array's
  // store, and the bare `gA[a1] = *(s32 *)&mk_ret;` assigns an int to that header's struct element
  test("the struct stored into an array element goes through the cast cell, whatever the array's element is", () => {
    const t =
      't:\n\tpush\t{r4, lr}\n\tadd\tr4, r1, #0\n\tbl\tmk\n\tldr\tr1, .L3\n\tlsl\tr4, r4, #0x2\n\tadd\tr4, r4, r1\n' +
      '\tstr\tr0, [r4]\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgA\n';
    expect(decompile('t', t, ARMV4T_AGBCC, { prototypes: { mk: mk([{ name: 'a', type: 'u32' }]) } }).source).toMatch(
      /mk_ret = mk\(a0\);\s+\(\(s32 \*\)&gA\)\[a1\] = \*\(s32 \*\)&mk_ret;/,
    );
    // …and the same through a symbol map that declares `gA` an array, whose bare element is `gA[a1]`
    const mapped = t.replace('.word\tgA', '.word\t0x03000100');
    const map: SymbolMap = new Map([
      [0x03000100, [{ name: 'gA', kind: 'data' as const, shape: 'array' as const, elemSize: 4, dims: [4] }]],
    ]);
    expect(
      decompile('t', mapped, ARMV4T_AGBCC, { symbols: map, prototypes: { mk: mk([{ name: 'a', type: 'u32' }]) } })
        .source,
    ).toMatch(/\(\(s32 \*\)&gA\)\[a1\] = \*\(s32 \*\)&mk_ret;/);
  });

  // `extern struct T *gP; void t(s32 x, s32 i) { gP[i] = mk(x); }`: the element is the POINTEE's,
  // and `&gP` would write the pointer variable itself
  test("the struct stored through a pointer global's value is not respelled onto the pointer's storage", () => {
    const t =
      't:\n\tpush\t{r4, lr}\n\tadd\tr4, r1, #0\n\tbl\tmk\n\tldr\tr1, .L3\n\tldr\tr1, [r1]\n\tlsl\tr4, r4, #0x2\n' +
      '\tadd\tr4, r4, r1\n\tstr\tr0, [r4]\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\tgP\n';
    const src = decompile('t', t, ARMV4T_AGBCC, { prototypes: { mk: mk([{ name: 'a', type: 'u32' }]) } }).source;
    expect(src).not.toContain('&gP');
    expect(src).toMatch(/\(\(s32 \*\)gP\)\[a1\] = \*\(s32 \*\)&mk_ret;/);
  });
});

/** the caller's own declaration, `void c(s32)`: r3 at its return is no value it hands back */
const own = (name: string): Record<string, FnProto> => ({ [name]: { params: ['s32'], returnsVoid: true } });

/** an mwcc 2.4.2/2.4.7 caller: `body` follows `bl mk` */
const mwcc = (name: string, body: string) =>
  `00000000 <${name}>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,20(r1)\n` +
  `   c:\tbl      c <${name}+0xc>\n\t\t\tc: R_PPC_REL24\tmk\n${body}`;
const EPILOGUE = (at: number) =>
  [`lwz     r0,20(r1)`, `mtlr    r0`, `addi    r1,r1,16`, `blr`]
    .map((ins, k) => `  ${(at + 4 * k).toString(16)}:\t${ins}\n`)
    .join('');
/** an mwcc 2.3.3 caller, which round-trips the image through the struct's home at 12(r1) */
const mwcc233 = (name: string, load: string, store: string) =>
  `00000000 <${name}>:\n   0:\tmflr    r0\n   4:\tstw     r0,4(r1)\n   8:\tstwu    r1,-16(r1)\n` +
  `   c:\tbl      c <${name}+0xc>\n\t\t\tc: R_PPC_REL24\tmk\n  10:\tstw     r3,12(r1)\n  14:\t${load}\n` +
  `  18:\t${store}     r0,0(0)\n\t\t\t1a: R_PPC_EMB_SDA21\tgV\n  1c:\tlwz     r0,20(r1)\n  20:\taddi    r1,r1,16\n` +
  '  24:\tmtlr    r0\n  28:\tblr\n';

describe('mwcc: a struct of up to four bytes comes back in r3, left-justified', () => {
  const b1 = mwcc(
    'c_b1',
    '  10:\tsrwi    r0,r3,24\n  14:\tstb     r0,8(r1)\n  18:\tstb     r0,0(0)\n\t\t\t18: R_PPC_EMB_SDA21\tgV\n' +
      EPILOGUE(0x1c),
  );
  const h1 = mwcc(
    'c_h1',
    '  10:\tsrwi    r0,r3,16\n  14:\tsth     r0,8(r1)\n  18:\tsth     r0,0(0)\n\t\t\t18: R_PPC_EMB_SDA21\tgV\n' +
      EPILOGUE(0x1c),
  );
  for (const tc of ['mwcc_242_81', 'mwcc_247_107'] as const) {
    test(`${tc}: a sub-word member is the top of r3, shifted down`, () => {
      const target = TOOLCHAIN_TARGETS[tc].description;
      expect(
        decompile('c_b1', b1, target, { prototypes: { ...own('c_b1'), mk: mk([{ name: 'a', type: 'u8' }]) } }).source,
      ).toMatch(/struct T mk_ret;\s+mk_ret = mk\(a0\);\s+gV = mk_ret\.a;/);
      expect(
        decompile('c_h1', h1, target, { prototypes: { ...own('c_h1'), mk: mk([{ name: 'a', type: 'u16' }]) } }).source,
      ).toMatch(/mk_ret = mk\(a0\);\s+gV = mk_ret\.a;/);
    });
  }

  test('r3 read past a struct of fewer than four bytes declines: the rest is what the callee left', () => {
    const whole = mwcc('c_h1', '  10:\tstw     r3,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgV\n' + EPILOGUE(0x14));
    const target = TOOLCHAIN_TARGETS.mwcc_242_81.description;
    expect(() =>
      decompile('c_h1', whole, target, { prototypes: { ...own('c_h1'), mk: mk([{ name: 'a', type: 'u16' }]) } }),
    ).toThrow(/`mk` hands back a struct of 2 bytes in r3, and this function reads bits of the register past it/);
  });

  test('a return nothing declares is no reader of the bits below the struct: the caller returns no value', () => {
    // the same bytes as the declared-void caller; a guessed `ret r3` would hand back what the callee
    // left below the struct, which no C return can be
    for (const tc of ['mwcc_242_81', 'mwcc_233_163n', 'mwcc_247_107'] as const) {
      const target = TOOLCHAIN_TARGETS[tc].description;
      expect(decompile('c_h1', h1, target, { prototypes: { mk: mk([{ name: 'a', type: 'u16' }]) } }).source).toMatch(
        /void c_h1\(s32 a0\) \{\s+struct T mk_ret;\s+mk_ret = mk\(a0\);\s+gV = mk_ret\.a;\s+\}/,
      );
    }
    // `mk(x);`: the guess was the struct's one reader, so the call stands alone and has no local
    const bare = mwcc('c_d', EPILOGUE(0x10));
    for (const tc of ['mwcc_242_81', 'mwcc_247_107'] as const) {
      const target = TOOLCHAIN_TARGETS[tc].description;
      expect(decompile('c_d', bare, target, { prototypes: { mk: mk([{ name: 'a', type: 'u8' }]) } }).source).toMatch(
        /void c_d\(s32 a0\) \{\s+mk\(a0\);\s+\}/,
      );
    }
    // a store of the whole word still reads past the struct, guessed return or not
    const whole = mwcc('c_h1', '  10:\tstw     r3,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgV\n' + EPILOGUE(0x14));
    expect(() =>
      decompile('c_h1', whole, TOOLCHAIN_TARGETS.mwcc_242_81.description, {
        prototypes: { mk: mk([{ name: 'a', type: 'u16' }]) },
      }),
    ).toThrow(/`mk` hands back a struct of 2 bytes in r3, and this function reads bits of the register past it/);
  });
});

describe("mwcc: the struct's frame home is the local the call assigns", () => {
  // the home `stw r3,8(r1)` is written after the store to gV and read by nothing
  const w1 = mwcc(
    'c_w1',
    '  10:\tstw     r3,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgV\n  14:\tlwz     r0,20(r1)\n  18:\tstw     r3,8(r1)\n' +
      '  1c:\tmtlr    r0\n  20:\taddi    r1,r1,16\n  24:\tblr\n',
  );
  // `struct T { u8 a, b; }`: the image's top half is stored to the home and b read back off it
  const bb = mwcc(
    'c_bb',
    '  10:\tsrwi    r0,r3,16\n  14:\tsth     r0,8(r1)\n  18:\tlbz     r0,9(r1)\n  1c:\tstb     r0,0(0)\n' +
      '\t\t\t1c: R_PPC_EMB_SDA21\tgV\n' +
      EPILOGUE(0x20),
  );
  const BB = mk([
    { name: 'a', type: 'u8' },
    { name: 'b', type: 'u8' },
  ]);
  for (const tc of ['mwcc_242_81', 'mwcc_247_107'] as const) {
    test(`${tc}: a home nothing reads, and one a member is read back from`, () => {
      const target = TOOLCHAIN_TARGETS[tc].description;
      expect(
        decompile('c_w1', w1, target, { prototypes: { ...own('c_w1'), mk: mk([{ name: 'a', type: 'u32' }]) } }).source,
      ).toMatch(/mk_ret = mk\(a0\);\s+gV = \*\(s32 \*\)&mk_ret;/);
      expect(decompile('c_bb', bb, target, { prototypes: { ...own('c_bb'), mk: BB } }).source).toMatch(
        /mk_ret = mk\(a0\);\s+gV = mk_ret\.b;/,
      );
    });
  }

  test("a home read back after a second call is the first call's local", () => {
    // `struct T s = mk(x); struct T t = mk(x + 1); gW = s.a + t.a;`, `struct T { u16 a; }`: s's home
    // at 12(r1) is reloaded past the second call
    const t2 =
      '00000000 <t2>:\n   0:\tstwu    r1,-32(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,36(r1)\n' +
      '   c:\tstw     r31,28(r1)\n  10:\tmr      r31,r3\n  14:\tbl      14 <t2+0x14>\n\t\t\t14: R_PPC_REL24\tmk\n' +
      '  18:\tsrwi    r0,r3,16\n  1c:\taddi    r3,r31,1\n  20:\tsth     r0,12(r1)\n  24:\tbl      24 <t2+0x24>\n' +
      '\t\t\t24: R_PPC_REL24\tmk\n  28:\tlhz     r0,12(r1)\n  2c:\tsrwi    r3,r3,16\n  30:\tsth     r3,8(r1)\n' +
      '  34:\tadd     r0,r0,r3\n  38:\tstw     r0,0(0)\n\t\t\t38: R_PPC_EMB_SDA21\tgW\n  3c:\tlwz     r31,28(r1)\n' +
      '  40:\tlwz     r0,36(r1)\n  44:\tmtlr    r0\n  48:\taddi    r1,r1,32\n  4c:\tblr\n';
    const target = TOOLCHAIN_TARGETS.mwcc_242_81.description;
    expect(
      decompile('t2', t2, target, { prototypes: { ...own('t2'), mk: mk([{ name: 'a', type: 'u16' }]) } }).source,
    ).toMatch(/mk_ret = mk\(a0\);\s+mk_ret_ = mk\(a0 \+ 1\);\s+gW = mk_ret_\.a \+ mk_ret\.a;/);
  });

  test("mwcc_233_163n: the struct's home holds the image the call handed back", () => {
    const target = TOOLCHAIN_TARGETS.mwcc_233_163n.description;
    const lift = (members: { name: string; type: string }[], load: string, store: string) =>
      decompile('c', mwcc233('c', load, store), target, { prototypes: { ...own('c'), mk: mk(members) } }).source;
    expect(lift([{ name: 'a', type: 'u8' }], 'lbz     r0,12(r1)', 'stb')).toMatch(
      /mk_ret = mk\(a0\);\s+gV = mk_ret\.a;/,
    );
    expect(lift([{ name: 'a', type: 'u16' }], 'lhz     r0,12(r1)', 'sth')).toMatch(
      /mk_ret = mk\(a0\);\s+gV = mk_ret\.a;/,
    );
    expect(
      lift(
        [
          { name: 'a', type: 'u8' },
          { name: 'b', type: 'u8' },
        ],
        'lbz     r0,13(r1)',
        'stb',
      ),
    ).toMatch(/mk_ret = mk\(a0\);\s+gV = mk_ret\.b;/);
  });

  test('an unread home is still refused where a call nothing declares might take it as a stack word', () => {
    const target = TOOLCHAIN_TARGETS.mwcc_242_81.description;
    const later =
      '  10:\tstw     r3,0(0)\n\t\t\t10: R_PPC_EMB_SDA21\tgV\n  14:\tstw     r3,8(r1)\n' +
      '  18:\tbl      18 <c_w1+0x18>\n\t\t\t18: R_PPC_REL24\tother\n' +
      EPILOGUE(0x1c);
    expect(() =>
      decompile('c_w1', mwcc('c_w1', later), target, {
        prototypes: { ...own('c_w1'), mk: mk([{ name: 'a', type: 'u32' }]) },
      }),
    ).toThrow(
      /the undeclared call to 'other' at 0x18 fills \d argument registers, and the value stored to '8\(r1\)' at 0x14 reaches it/,
    );
  });
});

describe("a struct local's word read through arithmetic is the member whose bits reach its readers", () => {
  // agbcc returns a one-member struct in r0 (thumb.c `thumb_return_in_memory`); the call's local
  // is read as the word, and the use decides which of its bits matter
  const HG = mk([{ name: 'h', type: 'u16' }]);
  test('agbcc: only the member reaches a halfword store, so the read is that member', () => {
    // `struct T s = mk(x); gV = s.h + 1;` with `u16 gV`
    expect(
      decompile('c_d', agbcc('c_d', 'strh', '\tadd\tr0, r0, #0x1\n'), ARMV4T_AGBCC, { prototypes: { mk: HG } }).source,
    ).toMatch(/mk_ret = mk\(a0\);\s+gV = mk_ret\.h \+ 1;/);
  });
  test('hand-edited: a whole-word store of the sum reads every bit, and keeps the word', () => {
    expect(
      decompile('c_d', agbcc('c_d', 'str', '\tadd\tr0, r0, #0x1\n'), ARMV4T_AGBCC, { prototypes: { mk: HG } }).source,
    ).toMatch(/mk_ret = mk\(a0\);\s+gV = \*\(s32 \*\)&mk_ret \+ 1;/);
  });
  // `void f(s32 x, s32 c) { struct H2 s = mkh(x); u8 v; if (c) v = s.h + 1; else v = s.h + 3;
  // gBm = v; }` (agbcc -O2, `struct H2 { u16 h; u16 g; }` returned in memory): each arm's sum
  // reaches the byte store through the join, which demands its low byte alone
  test('agbcc: a sum carried through a join to a byte store reads the low member', () => {
    const asm =
      'f:\n\tpush\t{r4, lr}\n\tadd\tsp, sp, #-0x4\n\tadd\tr2, r0, #0\n\tadd\tr4, r1, #0\n\tmov\tr0, sp\n' +
      '\tadd\tr1, r2, #0\n\tbl\tmkh\n\tldr\tr0, [sp]\n\tcmp\tr4, #0\n\tbeq\t.L3\n\tadd\tr0, r0, #0x1\n\tb\t.L5\n' +
      '.L3:\n\tadd\tr0, r0, #0x3\n.L5:\n\tlsl\tr0, r0, #0x18\n\tlsr\tr1, r0, #0x18\n\tldr\tr0, .L6\n' +
      '\tstrb\tr1, [r0]\n\tadd\tsp, sp, #0x4\n\tpop\t{r4}\n\tpop\t{r0}\n\tbx\tr0\n' +
      '.L7:\n\t.align\t2, 0\n.L6:\n\t.word\tgBm\n';
    const mkh: FnProto = {
      ...mk([
        { name: 'h', type: 'u16' },
        { name: 'g', type: 'u16' },
      ]),
      returns: 'struct H2',
    };
    const { source } = decompile('f', asm, ARMV4T_AGBCC, {
      prototypes: { mkh, f: { params: ['s32', 's32'], returnsVoid: true } },
    });
    expect(source).toMatch(/= sp0\.h \+ 1;[^]*= sp0\.h \+ 3;/);
  });
});

describe('a struct with a floating member is read as its bits, only where they are stored as bits', () => {
  const fl = mk([{ name: 'a', type: 'float' }]);
  test('agbcc: `struct T { float a; }` in r0 stored to a global nothing declares copies the word', () => {
    // `struct T s = mk(x); gV = s.a;`: nothing says what `gV` is, and the project's header may say
    // `float gV`, where the bare `gV = *(s32 *)&mk_ret;` would convert the bits; its own cast cell
    // copies them under any declaration of the word
    expect(decompile('c_f', agbcc('c_f', 'str'), ARMV4T_AGBCC, { prototypes: { mk: fl } }).source).toMatch(
      /struct T mk_ret;\s+mk_ret = mk\(a0\);\s+\*\(s32 \*\)&gV = \*\(s32 \*\)&mk_ret;/,
    );
  });

  test('a global a context declares is stored through an integer cell, never bare', () => {
    // against `extern float gV;`, `gV = *(s32 *)&s;` would convert the bits (`bl __floatsisf`)
    const contextGlobals = globalsFromContext('extern float gV;', 'c');
    expect(
      decompile('c_f', agbcc('c_f', 'str'), ARMV4T_AGBCC, { prototypes: { mk: fl }, contextGlobals }).source,
    ).toMatch(/mk_ret = mk\(a0\);\s+\*\(s32 \*\)&gV = \*\(s32 \*\)&mk_ret;/);
  });

  test('a float in an array member is its bits too, and one in a nested aggregate has no local', () => {
    // `{ float a[1]; }` hands back the word `{ float a; }` does: stored bare to an undeclared `gV`,
    // a project's `float gV` would convert it
    const arr = mk([{ name: 'a', type: 'float', dims: [1] }]);
    expect(decompile('c_f', agbcc('c_f', 'str'), ARMV4T_AGBCC, { prototypes: { mk: arr } }).source).toMatch(
      /mk_ret = mk\(a0\);\s+\*\(s32 \*\)&gV = \*\(s32 \*\)&mk_ret;/,
    );
    // `{ struct { float f; } in; }` and `{ union { float f; u32 w; } u; }`: the nested member has
    // no field to say its bytes are a float's, so r0 stays the callee's
    for (const type of [
      { kind: 'struct' as const, members: [{ name: 'f', type: 'float' }] },
      {
        kind: 'union' as const,
        members: [
          { name: 'f', type: 'float' },
          { name: 'w', type: 'u32' },
        ],
      },
    ]) {
      const nested = mk([{ name: 'in', type }]);
      expect(() => decompile('c_f', agbcc('c_f', 'str'), ARMV4T_AGBCC, { prototypes: { mk: nested } })).toThrow(
        /r0 is read on a path where a call has destroyed it/,
      );
    }
  });

  test('a reader that takes a float declines: the bits would be converted', () => {
    // `float c_f(s32 x) { return mk(x).a; }`: r0 is returned as the float it is, which the word read
    // of the local would convert
    const ret = 'c_f:\n\tpush\t{lr}\n\tbl\tmk\n\tpop\t{r1}\n\tbx\tr1\n';
    const own = { params: ['s32'], returns: 'float' };
    expect(() => decompile('c_f', ret, ARMV4T_AGBCC, { prototypes: { mk: fl, c_f: own } })).toThrow(
      /a 4-byte read of the floating member 'a' of a struct local is an integer here/,
    );
  });
});

describe("a function returning what a call returned returns the call's struct", () => {
  const T16 = mk([{ name: 'a', type: 'u16' }]);
  const W = mk([{ name: 'a', type: 'u32' }]);
  const ownT = (name: string): Record<string, FnProto> => ({
    [name]: { params: ['s32'], returns: 'struct T', returnLayout: T16.returnLayout },
  });
  const ownW = (name: string): Record<string, FnProto> => ({
    [name]: { params: [], returns: 'struct T', returnLayout: W.returnLayout },
  });

  test('agbcc: `return mk(x);` of a `{u16}`, which the own side cannot spell as a member copy', () => {
    const fwd = 'f:\n\tpush\t{lr}\n\tbl\tmk\n\tpop\t{r1}\n\tbx\tr1\n';
    expect(decompile('f', fwd, ARMV4T_AGBCC, { prototypes: { ...ownT('f'), mk: T16 } }).source).toMatch(
      /struct T f\(s32 a0\) \{\s+return mk\(a0\);\s+\}/,
    );
    // the call is the struct, so the declarations block still prints its callee's prototype
    const [c] = enumerateCandidates('f', fwd, ARMV4T_AGBCC, { prototypes: { ...ownT('f'), mk: T16 } });
    expect(renderDeclarations(c.symbolRefs ?? [])).toContain('struct T mk(s32);');
  });

  test("agbcc: the call's own `{u16}` with its member written is the call's local, returned whole", () => {
    // `struct T s = mk(x); s.a += 1; return s;`: agbcc keeps the pad's bits, the image's
    const mod =
      'f:\n\tpush\t{lr}\n\tbl\tmk\n\tadd\tr2, r0, #0\n\tadd\tr0, r2, #0x1\n\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x10\n' +
      '\tldr\tr1, .L3\n\tand\tr1, r1, r2\n\torr\tr0, r0, r1\n\tpop\t{r1}\n\tbx\tr1\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\t-0x10000\n';
    expect(decompile('f', mod, ARMV4T_AGBCC, { prototypes: { ...ownT('f'), mk: T16 } }).source).toMatch(
      /mk_ret = mk\(a0\);\s+mk_ret\.a = \(u16\)\(mk_ret\.a \+ 1\);\s+return mk_ret;/,
    );
    // hand-edited: a mask that keeps a bit of the member, or a value wider than the member, is no
    // image with only the member replaced
    const T =
      /it is declared to return struct T by value, which comes back in r0 — it is not one word that is all one integer member, or a call's struct of its type with a member at byte 0 written, and it reads a struct a call returned there/;
    const wrongMask = mod.replace('.word\t-0x10000', '.word\t-0x8000');
    const wide = mod.replace('\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x10\n', '');
    for (const asm of [wrongMask, wide]) {
      expect(() => decompile('f', asm, ARMV4T_AGBCC, { prototypes: { ...ownT('f'), mk: T16 } })).toThrow(T);
    }
  });

  test("agbcc: a union of integers with its narrow member written is the call's local, returned whole", () => {
    // `union Uw { u16 h; u32 w; }; union Uw f(s32 x) { union Uw u = mkuw(x); u.h += 1; return u; }`
    // compiles to the same bytes as the `{u16}` above: the bits past `h` are `w`'s, the image's
    const mod =
      'f:\n\tpush\t{lr}\n\tbl\tmk\n\tadd\tr2, r0, #0\n\tadd\tr0, r2, #0x1\n\tlsl\tr0, r0, #0x10\n\tlsr\tr0, r0, #0x10\n' +
      '\tldr\tr1, .L3\n\tand\tr1, r1, r2\n\torr\tr0, r0, r1\n\tpop\t{r1}\n\tbx\tr1\n.L4:\n\t.align\t2, 0\n.L3:\n\t.word\t-0x10000\n';
    const uw = mk(
      [
        { name: 'h', type: 'u16' },
        { name: 'w', type: 'u32' },
      ],
      'union',
    );
    const own = { f: { ...uw, returns: 'union Uw' }, mk: { ...uw, returns: 'union Uw' } };
    expect(decompile('f', mod, ARMV4T_AGBCC, { prototypes: own }).source).toMatch(
      /mk_ret = mk\(a0\);\s+mk_ret\.h = \(u16\)\(mk_ret\.h \+ 1\);\s+return mk_ret;/,
    );
  });

  test('so does one whose struct reaches the return through a frame slot', () => {
    const T =
      /it is declared to return struct T by value, which comes back in r[03] — .* it reads a struct a call returned there/;
    // agbcc `struct T s = mk(x); takeT(&s); return s;`: the image is stored, its address escapes,
    // and the return reloads it
    const esc =
      'f:\n\tpush\t{lr}\n\tadd\tsp, sp, #-0x4\n\tbl\tmk\n\tstr\tr0, [sp]\n\tmov\tr0, sp\n\tbl\ttakeT\n' +
      '\tldr\tr0, [sp]\n\tadd\tsp, sp, #0x4\n\tpop\t{r1}\n\tbx\tr1\n';
    const takeT: FnProto = { params: ['struct T *'], returnsVoid: true };
    expect(() => decompile('f', esc, ARMV4T_AGBCC, { prototypes: { ...ownT('f'), mk: T16, takeT } })).toThrow(T);
    // mwcc_242_81 `if (x) return mk(x); return mk(0);`: each arm homes the member at 8(r1), the
    // join reloads it
    const two =
      '00000000 <f>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tcmpwi   r3,0\n   c:\tstw     r0,20(r1)\n' +
      '  10:\tbeq-    24 <f+0x24>\n  14:\tbl      14 <f+0x14>\n\t\t\t14: R_PPC_REL24\tmk\n  18:\tsrwi    r0,r3,16\n' +
      '  1c:\tsth     r0,8(r1)\n  20:\tb       34 <f+0x34>\n  24:\tli      r3,0\n  28:\tbl      28 <f+0x28>\n' +
      '\t\t\t28: R_PPC_REL24\tmk\n  2c:\tsrwi    r0,r3,16\n  30:\tsth     r0,8(r1)\n  34:\tlhz     r0,8(r1)\n' +
      '  38:\tslwi    r3,r0,16\n  3c:\tlwz     r0,20(r1)\n  40:\tmtlr    r0\n  44:\taddi    r1,r1,16\n  48:\tblr\n';
    for (const tc of ['mwcc_242_81', 'mwcc_247_107'] as const) {
      expect(() =>
        decompile('f', two, TOOLCHAIN_TARGETS[tc].description, { prototypes: { ...ownT('f'), mk: T16 } }),
      ).toThrow(T);
    }
  });

  test('mwcc_242_81: the call itself with no home, the local where the source named one', () => {
    const target = TOOLCHAIN_TARGETS.mwcc_242_81.description;
    const head = (name: string) =>
      `00000000 <${name}>:\n   0:\tstwu    r1,-16(r1)\n   4:\tmflr    r0\n   8:\tli      r3,1\n` +
      `   c:\tstw     r0,20(r1)\n  10:\tbl      10 <${name}+0x10>\n\t\t\t10: R_PPC_REL24\tmk\n  14:\tlwz     r0,20(r1)\n`;
    // `return mk(1);`
    const bare = `${head('f')}  18:\tmtlr    r0\n  1c:\taddi    r1,r1,16\n  20:\tblr\n`;
    expect(decompile('f', bare, target, { prototypes: { ...ownW('f'), mk: W } }).source).toMatch(
      /struct T f\(void\) \{\s+return mk\(1\);\s+\}/,
    );
    // `struct T s = mk(1); return s;`, whose home `stw r3,8(r1)` nothing reads
    const named = `${head('f')}  18:\tstw     r3,8(r1)\n  1c:\tmtlr    r0\n  20:\taddi    r1,r1,16\n  24:\tblr\n`;
    expect(decompile('f', named, target, { prototypes: { ...ownW('f'), mk: W } }).source).toMatch(
      /struct T f\(void\) \{\s+struct T mk_ret;\s+mk_ret = mk\(1\);\s+return mk_ret;\s+\}/,
    );
  });
});

test('mwcc_242_81: an unread home after the last call is no stack word of a call nothing declares before it', () => {
  // `foo(); s = mk1(x); gW = s.x;`, foo undeclared: its call runs before the home is written
  const before =
    '00000000 <f>:\n   0:\tstwu    r1,-32(r1)\n   4:\tmflr    r0\n   8:\tstw     r0,36(r1)\n   c:\tstw     r31,28(r1)\n' +
    '  10:\tmr      r31,r3\n  14:\tbl      14 <f+0x14>\n\t\t\t14: R_PPC_REL24\tfoo\n  18:\tmr      r3,r31\n' +
    '  1c:\tbl      1c <f+0x1c>\n\t\t\t1c: R_PPC_REL24\tmk\n  20:\tstw     r3,0(0)\n\t\t\t20: R_PPC_EMB_SDA21\tgW\n' +
    '  24:\tlwz     r0,36(r1)\n  28:\tstw     r3,8(r1)\n  2c:\tlwz     r31,28(r1)\n  30:\tmtlr    r0\n' +
    '  34:\taddi    r1,r1,32\n  38:\tblr\n';
  const target = TOOLCHAIN_TARGETS.mwcc_242_81.description;
  expect(
    decompile('f', before, target, { prototypes: { ...own('f'), mk: mk([{ name: 'x', type: 'u32' }]) } }).source,
  ).toMatch(/foo\(a0\);\s+mk_ret = mk\(a0\);\s+gW = /);
});
