// raise/storesign.ts: a narrow store's signedness, read off the constant it stores. The table is the
// probe behind `compilerBehaviors.narrowStoreConstantTakesLvalueType`
// (packages/cli/test/matching/narrow-store-constant.test.ts) seen from the reader's side.
import { expect, test } from 'vitest';

import type { AsmData } from '../src/frontend/asmdata';
import { Fn, defOpMap } from '../src/ir/core';
import { applyIdiomPatterns, decompile, liftStamped, raiseRecovered } from '../src/pipeline';
import { globalsFromContext } from '../src/proto-context';
import { seedNarrowStoreSigns, storedConstantSign } from '../src/raise/storesign';
import { bareGlobalAccessFacts } from '../src/rank-declare';
import { ARMV4T_AGBCC, MIPS_GCC, TargetDescription } from '../src/target';

test('the register a narrow constant was materialized into says which lvalue type it was converted to', () => {
  // [value, width, sign]
  const table: [number, number, boolean | null][] = [
    [-1, 2, true], // s16 = 0xFFFF → li -1
    [0xffff, 2, false], // u16 = -1 → li 0xffff
    [-1, 1, true], // s8 = -1
    [255, 1, false], // u8 = -1
    [-32768, 2, true], // s16 = -32768
    [32768, 2, false], // u16 = -32768 → li 0x8000
    [0xffffffff, 2, true], // the same register as -1, spelled unsigned
    [0x7fff, 2, null], // bit 15 clear: both types materialize it alike
    [1, 1, null],
    [0, 2, null],
    [0x1ffff, 2, null], // no conversion to a narrow type leaves bit 16 set over bit 15
    [0xff80, 1, null], // nor 0xff80 for a byte: neither extension of 0x80
    [-1, 4, null], // a word store has nothing above its width
    [-1, 8, null],
    [2 ** 32, 2, null],
    [0.5, 2, null],
  ];
  for (const [value, width, sign] of table) {
    expect([value, width, storedConstantSign(value, width)]).toEqual([value, width, sign]);
  }
});

const obj = (...lines: string[]) =>
  '\ncorpus.o:     file format elf32-tradbigmips\n\n\nDisassembly of section .text:\n\n00000000 <f>:\n' +
  lines.map((l) => `   ${l}\n`).join('');

/** Lift and raise through every pre-recovery pass, then read each const-offset store's
 *  stamp in program order. */
const stamps = (asm: string, target: TargetDescription = MIPS_GCC) => {
  const fn: Fn = liftStamped('f', asm, target, {}, undefined, undefined, undefined);
  applyIdiomPatterns(fn, target);
  raiseRecovered(fn, target);
  return fn.blocks.flatMap((b) => b.ops.filter((o) => o.opcode === 'store').map((o) => o.attrs.signed));
};

// `s16 *p; p[6] = 0xFFFF; u16 *q; q[1] = -1;` as gcc2.7.2 leaves it
const PAIR = obj('0:\tli\tv0,-1', '4:\tsh\tv0,12(a0)', '8:\tli\tv0,0xffff', 'c:\tjr\tra', '10:\tsh\tv0,2(a1)');

test('each narrow store of a constant is stamped with the signedness its materialization shows', () => {
  expect(stamps(PAIR)).toEqual([true, false]);
});

test('refusals: a target without the behavior, bit w-1 clear, a word store, a stored register', () => {
  const without: TargetDescription = {
    ...MIPS_GCC,
    compilerBehaviors: { ...MIPS_GCC.compilerBehaviors, narrowStoreConstantTakesLvalueType: undefined },
  };
  expect(stamps(PAIR, without)).toEqual([undefined, undefined]);
  expect(stamps(obj('0:\tli\tv0,32767', '4:\tjr\tra', '8:\tsh\tv0,12(a0)'))).toEqual([undefined]);
  expect(stamps(obj('0:\tli\tv0,-1', '4:\tjr\tra', '8:\tsw\tv0,12(a0)'))).toEqual([undefined]);
  expect(stamps(obj('0:\tjr\tra', '4:\tsh\ta1,12(a0)'))).toEqual([undefined]);
});

test('refusals: a constant a wider use reads too, or whose value is stored at another width', () => {
  // `s32 v = -1; *q = v; p[1] = v;` with `u16 *p`: gcc shares the register with the word store, ido
  // rematerializes it; either way the register says the variable's sign, not the lvalue's
  expect(stamps(obj('0:\tli\tv0,-1', '4:\tsw\tv0,0(a1)', '8:\tjr\tra', 'c:\tsh\tv0,2(a0)'))).toEqual([
    undefined,
    undefined,
  ]);
  expect(stamps(obj('0:\tli\tt6,-1', '4:\tsw\tt6,0(a1)', '8:\tli\tt7,-1', 'c:\tjr\tra', '10:\tsh\tt7,2(a0)'))).toEqual([
    undefined,
    undefined,
  ]);
  // the same -1 stored as a byte and a half
  expect(stamps(obj('0:\tli\tv0,-1', '4:\tsb\tv0,1(a0)', '8:\tjr\tra', 'c:\tsh\tv0,2(a1)'))).toEqual([
    undefined,
    undefined,
  ]);
  // …but not the return register a `ret` reads before the return type is known
  expect(stamps(obj('0:\tli\tv0,-1', '4:\tjr\tra', '8:\tsh\tv0,12(a0)'))).toEqual([true]);
});

test('a store that already carries a signedness keeps it, and the pass reports only what it stamped', () => {
  const fn = liftStamped('f', PAIR, MIPS_GCC, {}, undefined, undefined, undefined);
  const first = fn.blocks[0].ops.find((o) => o.opcode === 'store')!;
  first.attrs.signed = false;
  expect(seedNarrowStoreSigns(fn, MIPS_GCC)).toBe(1);
  expect(first.attrs.signed).toBe(false);
  // nothing else moved: the stored values are the same consts
  const defs = defOpMap(fn);
  const values = fn.blocks[0].ops.filter((o) => o.opcode === 'store').map((o) => defs.get(o.operands[1])!.attrs.value);
  expect(values).toEqual([-1, 0xffff]);
});

// `*q = p[6]; p[6] = <k>;` with `p` typed by its sign-extending read: the store spells through the
// same `s16 *` when its constant says signed, and keeps the cast to the unsigned view otherwise
const copyThenStore = (k: string) =>
  decompile(
    'f',
    obj('0:\tlh\tv0,12(a0)', '4:\tsh\tv0,0(a1)', `8:\tli\tv0,${k}`, 'c:\tjr\tra', '10:\tsh\tv0,12(a0)'),
    MIPS_GCC,
    { prototypes: { f: { params: ['s16 *', 's16 *'], returnsVoid: true } } },
  ).source;

test('the structurer spells a stamped store through the view its constant witnessed', () => {
  expect(copyThenStore('-1')).toContain('    a0[6] = -1;\n');
  expect(copyThenStore('0xffff')).toContain('    ((u16 *)a0)[6] = 65535;\n');
});

test("a constant both views store alike is spelled through its base's own view, with no cast", () => {
  const src = decompile(
    'f',
    obj('0:\tli\tv0,-1', '4:\tsh\tv0,6(a0)', '8:\tli\tv0,7', 'c:\tjr\tra', '10:\tsh\tv0,10(a0)'),
    MIPS_GCC,
    { prototypes: { f: { params: ['void *'], returnsVoid: true } } },
  ).source;
  expect(src).toContain('void f(s16 *a0) {\n    a0[3] = -1;\n    a0[5] = 7;\n');
});

test("an indexed store of a constant both views store alike takes its base's own view, as a const-offset one does", () => {
  // `void f(s16 *p, s32 i, s32 j, s32 *q) { *q = p[j]; p[i] = 7; }`: the `lh` types p `s16 *`, and 7
  // witnesses neither view, so `((u16 *)a0)[a1]` would spell a cast nothing asked for
  const src = decompile(
    'f',
    obj(
      '0:\tsll\ta2,a2,0x1',
      '4:\taddu\ta2,a2,a0',
      '8:\tlh\tv0,0(a2)',
      'c:\tsll\ta1,a1,0x1',
      '10:\taddu\ta1,a1,a0',
      '14:\tsw\tv0,0(a3)',
      '18:\tli\tv0,7',
      '1c:\tjr\tra',
      '20:\tsh\tv0,0(a1)',
    ),
    MIPS_GCC,
    { prototypes: { f: { params: ['void *', 's32', 's32', 'void *'], returnsVoid: true } } },
  ).source;
  expect(src).toContain('void f(s16 *a0, s32 a1, s32 a2, s32 *a3) {\n    *a3 = a0[a2];\n    a0[a1] = 7;\n');
});

// A map-less bare global (rank-declare.ts): `gS = v` has no cast to carry the stamp, so the
// declaration the ranked run synthesizes is where the stored constant's view is written.
const globalFacts = (...lines: [string, string][]) => {
  const asmData: AsmData = {
    sections: new Map(),
    relocs: lines.flatMap(([, sym], i) =>
      sym ? [{ section: '.text', offset: 4 * i, type: i === 0 ? 'R_MIPS_HI16' : 'R_MIPS_LO16', sym, addend: 0 }] : [],
    ),
    symbols: new Map(),
    symbolCount: 0,
    bigEndian: true,
  };
  const fn: Fn = liftStamped(
    'f',
    obj(...lines.map(([l], i) => `${(4 * i).toString(16)}:\t${l}`)),
    MIPS_GCC,
    { f: { params: ['void *'], returnsVoid: true } },
    asmData,
    undefined,
    undefined,
  );
  applyIdiomPatterns(fn, MIPS_GCC);
  raiseRecovered(fn, MIPS_GCC);
  return Object.fromEntries(bareGlobalAccessFacts(fn));
};

test('a bare global only ever stored is declared at the view its stamped store reads', () => {
  // `extern s16 gS; gS = -1;` → `li v0,-1; lui at,%hi(gS); jr ra; sh v0,%lo(gS)(at)`
  const store = (k: string) =>
    globalFacts(['lui\tat,0x0', 'gS'], [`li\tv0,${k}`, ''], ['jr\tra', ''], ['sh\tv0,0(at)', 'gS']);
  expect(store('-1')).toEqual({ gS: { width: 2, signed: true } });
  expect(store('0xffff')).toEqual({ gS: { width: 2, signed: false } });
  expect(store('7')).toEqual({ gS: { width: 2, signed: false } }); // no stamp: the unsigned default
  // a load still decides: `u16` read, then stored -1 (a register that is not the load's)
  expect(
    globalFacts(
      ['lui\tat,0x0', 'gS'],
      ['lhu\tv1,0(at)', 'gS'],
      ['li\tv0,-1', ''],
      ['sw\tv1,0(a0)', ''],
      ['jr\tra', ''],
      ['sh\tv0,0(at)', 'gS'],
    ).gS,
  ).toEqual({ width: 2, signed: false });
});

test('a bare global whose stamped stores disagree keeps its width at the unsigned default', () => {
  // `gS = -1; *(u16 *)&gS = 0x8000;` → two `sh` at offset 0, one stamped signed, one unsigned. The
  // stamps cannot pick one view, but both stores are 2 bytes wide, and dropping the fact would
  // declare `extern u32 gS;` under a bare `gS = …` spelling that then compiles to `sw`.
  expect(
    globalFacts(
      ['lui\tat,0x0', 'gS'],
      ['li\tv0,-1', ''],
      ['sh\tv0,0(at)', 'gS'],
      ['li\tv1,0x8000', ''],
      ['jr\tra', ''],
      ['sh\tv1,0(at)', 'gS'],
    ).gS,
  ).toEqual({ width: 2, signed: false });
});

test('an unstamped zero-extended literal vetoes the signed stamp of a bare global', () => {
  // `if (gC) gS = -1; else { s32 v = 0xffff; gS = v; gW = v; }` with `extern s16 gS` → the 0xffff
  // store is unstamped (gW reads the same register), and the structurer spells it `gS = 65535`.
  // Declared `s16`, that literal converts to -1 and no longer shares 0xffff with gW, so the
  // declaration keeps the unsigned default.
  expect(
    globalFacts(
      ['lui\tat,0x0', 'gS'],
      ['li\tv0,-1', ''],
      ['sh\tv0,0(at)', 'gS'],
      ['li\tv1,0xffff', ''],
      ['sw\tv1,0(a0)', ''],
      ['jr\tra', ''],
      ['sh\tv1,0(at)', 'gS'],
    ).gS,
  ).toEqual({ width: 2, signed: false });
});

test('an indexed store carries its stamp into the astore', () => {
  const src = decompile(
    'f',
    obj('0:\tsll\ta1,a1,0x1', '4:\taddu\ta1,a1,a0', '8:\tli\tv0,-1', 'c:\tjr\tra', '10:\tsh\tv0,0(a1)'),
    MIPS_GCC,
    { prototypes: { f: { params: ['void *', 's32'], returnsVoid: true } } },
  ).source;
  expect(src).toContain('void f(s16 *a0, s32 a1) {\n    a0[a1] = -1;\n');
});

// A struct recovered from stores alone (raise/structs.ts): the halfword at 6 is never loaded, so its
// declared type is whatever its stamped stores agree on, else the unsigned view.
const storedStruct = (...sixes: string[]) =>
  decompile(
    'f',
    obj(
      '0:\tsh\tzero,4(a0)',
      ...sixes.flatMap((k, i) => [
        `${(4 + 8 * i).toString(16)}:\tli\tv0,${k}`,
        `${(8 + 8 * i).toString(16)}:\tsh\tv0,6(a0)`,
      ]),
      `${(4 + 8 * sixes.length).toString(16)}:\tjr\tra`,
      `${(8 + 8 * sixes.length).toString(16)}:\tsw\tzero,12(a0)`,
    ),
    MIPS_GCC,
    { prototypes: { f: { params: ['void *'], returnsVoid: true } } },
  ).source;

test('a field only ever stored declares the view its stamped stores agree on', () => {
  expect(storedStruct('-104')).toContain(' s16 field_6;');
  expect(storedStruct('-104')).toContain('    a0->field_6 = -104;\n');
  expect(storedStruct('0xff98')).toContain(' u16 field_6;');
  // no stamp (bit 15 clear): the unsigned view; two stamps that disagree: the signed one, as two
  // loads that disagree would, and the other store is spelled through a cast to the view it read
  expect(storedStruct('104')).toContain(' u16 field_6;');
  expect(storedStruct('-104', '0xff98')).toContain(' s16 field_6;');
  expect(storedStruct('-104', '0xff98')).toContain('    a0->field_6 = -104;\n    ((u16 *)a0)[3] = 65432;\n');
});

test("a load's signedness wins over a stamped store's at the same field", () => {
  const src = (load: string) =>
    decompile(
      'f',
      obj(
        `0:\t${load}\tv1,6(a0)`,
        '4:\tli\tv0,-104',
        '8:\tsh\tv0,6(a0)',
        'c:\tsw\tzero,12(a0)',
        '10:\tjr\tra',
        '14:\tsh\tv1,0(a1)',
      ),
      MIPS_GCC,
      { prototypes: { f: { params: ['void *', 'u16 *'], returnsVoid: true } } },
    ).source;
  expect(src('lhu')).toContain(' u16 field_6;');
  expect(src('lh')).toContain(' s16 field_6;');
  // the field keeps its load's type, and the stamped store is spelled through the signed cell
  expect(src('lhu')).toContain('    ((s16 *)a0)[3] = -104;\n');
  expect(src('lh')).toContain('    a0->field_6 = -104;\n');
});

// `p->u.h = -1; p->u.b[1] = 3; if (c) *(u16 *)&p->u = 0x8000;` as gcc2.7.2 leaves it: the last
// constant reaches the join `jr ra` reads v0 at
const JOIN = ['0:\tli\tv0,-1', '4:\tsh\tv0,4(a0)', '8:\tli\tv0,3', 'c:\tbeqz\ta1,1c <f+0x1c>', '10:\tsb\tv0,5(a0)'];

test('a constant that reaches a join only the return reads is stamped, as one the `ret` reads is', () => {
  expect(stamps(obj(...JOIN, '14:\tli\tv0,0x8000', '18:\tsh\tv0,4(a0)', '1c:\tjr\tra', '20:\tnop'))).toEqual([
    true,
    undefined,
    false,
  ]);
  // …and not when anything else reads the join: the word store reads the value the half stored
  expect(
    stamps(obj(...JOIN, '14:\tli\tv0,0x8000', '18:\tsh\tv0,4(a0)', '1c:\tsw\tv0,0(a2)', '20:\tjr\tra', '24:\tnop')),
  ).toEqual([true, undefined, undefined, undefined]);
});

test("a union member's view one stamp declared is not spelled for a store the other stamp read", () => {
  const src = decompile(
    'f',
    obj(...JOIN, '14:\tli\tv0,0x8000', '18:\tsh\tv0,4(a0)', '1c:\tjr\tra', '20:\tnop'),
    MIPS_GCC,
    { prototypes: { f: { params: ['void *', 's32'], returnsVoid: true } } },
  ).source;
  expect(src).toContain('union { s16 half; u8 byte[2]; } field_4;');
  expect(src).toContain('    a0->field_4.half = -1;\n');
  expect(src).toContain('((u16 *)a0)[2] = 32768;');
});

test("a struct-array element's field its load declared is not spelled for a store the other stamp read", () => {
  // `*q = (u16)p[i].h; p[i].h = -104; p[i].c = 0;` over `struct { u16 a; s16 h; s32 c; } *p`
  const src = decompile(
    'f',
    obj(
      '0:\tsll\ta1,a1,0x3',
      '4:\taddu\ta1,a1,a0',
      '8:\tlhu\tv0,2(a1)',
      'c:\tsh\tv0,0(a2)',
      '10:\tli\tv0,-104',
      '14:\tsh\tv0,2(a1)',
      '18:\tjr\tra',
      '1c:\tsw\tzero,4(a1)',
    ),
    MIPS_GCC,
    { prototypes: { f: { params: ['void *', 's32', 'void *'], returnsVoid: true } } },
  ).source;
  expect(src).toContain(' u16 field_2;');
  expect(src).toContain('    ((s16 *)(a0 + a1))[1] = -104;\n');
  expect(src).toContain('    a0[a1].field_4 = 0;\n');
});

// A NARROW READ-MODIFY-WRITE OF ONE CELL (`seedRmwCellSigns`): the constant of the op carries the
// cell's signedness on agbcc, both ways. Bodies as agbcc compiles them at the canonical flags:
// `struct S { u8 pad[0x2d]; T b; }; void g(void); void f(struct S *p) { g(); p->b OP= K; g(); }`.
const thumb = (...body: string[]) =>
  [
    '\t.code\t16',
    '.text',
    '\t.globl\tf',
    '\t.thumb_func',
    'f:',
    '\tpush\t{r4, lr}',
    '\tadd\tr4, r0, #0',
    '\tbl\tg',
    '\tadd\tr4, r4, #0x2d',
    ...body.map((l) => `\t${l}`),
    '\tbl\tg',
    '\tpop\t{r4}',
    '\tpop\t{r0}',
    '\tbx\tr0',
    '',
  ].join('\n');
const G = { prototypes: { g: { params: [], returnsVoid: true } } };
const rmw = (asm: string, target: TargetDescription = ARMV4T_AGBCC) => {
  const fn: Fn = liftStamped('f', asm, target, G.prototypes, undefined, undefined, undefined);
  applyIdiomPatterns(fn, target);
  raiseRecovered(fn, target);
  return fn.blocks.flatMap((b) =>
    b.ops.filter((o) => o.opcode === 'store' || o.opcode === 'load').map((o) => `${o.opcode}:${o.attrs.signed}`),
  );
};
// s8 `&= -16` (also s8 `&= 0xf0` and a 4-bit bitfield store) / u8 `&= -16` or `&= 0xf0`
const S8_AND = thumb('ldrb\tr1, [r4]', 'mov\tr0, #0x10', 'neg\tr0, r0', 'and\tr0, r0, r1', 'strb\tr0, [r4]');
const U8_AND = thumb('ldrb\tr1, [r4]', 'mov\tr0, #0xf0', 'and\tr0, r0, r1', 'strb\tr0, [r4]');
const withoutReading: TargetDescription = {
  ...ARMV4T_AGBCC,
  compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, rmwConstantTakesCellSign: undefined },
};

test("a same-cell read-modify-write's constant stamps the cell's signedness on its load and its store", () => {
  expect(rmw(S8_AND)).toEqual(['load:true', 'store:true']);
  expect(rmw(U8_AND)).toEqual(['load:false', 'store:false']);
  // s8 `|= 0x80` / `^= 0x80`: `mov #0x80; neg`
  expect(rmw(thumb('ldrb\tr0, [r4]', 'mov\tr1, #0x80', 'neg\tr1, r1', 'orr\tr0, r0, r1', 'strb\tr0, [r4]'))).toEqual([
    'load:true',
    'store:true',
  ]);
  expect(rmw(thumb('ldrb\tr0, [r4]', 'mov\tr1, #0x80', 'eor\tr0, r0, r1', 'strb\tr0, [r4]'))).toEqual([
    'load:false',
    'store:false',
  ]);
  const src = (asm: string) => decompile('f', asm, ARMV4T_AGBCC, G).source;
  expect(src(S8_AND)).toContain('void f(s8 *a0) {\n    g();\n    *(a0 + 45) = -16 & *(a0 + 45);\n');
  expect(src(U8_AND)).toContain('void f(u8 *a0) {\n    g();\n    *(a0 + 45) = 240 & *(a0 + 45);\n');
});

test('refusals: the target, the sign bit, another cell, another reader, an effect between', () => {
  expect(rmw(S8_AND, withoutReading)).toEqual(['load:false', 'store:undefined']);
  // `&= 0x7f`: the narrow sign bit is clear, both types materialize it alike
  expect(rmw(thumb('ldrb\tr1, [r4]', 'mov\tr0, #0x7f', 'and\tr0, r0, r1', 'strb\tr0, [r4]'))).toEqual([
    'load:false',
    'store:undefined',
  ]);
  // `p->b = p->c & 0xf0` (s8 b, u8 c): the load is another cell
  expect(
    rmw(thumb('ldrb\tr1, [r4, #1]', 'mov\tr0, #0x10', 'neg\tr0, r0', 'and\tr0, r0, r1', 'strb\tr0, [r4]')),
  ).toEqual(['load:false', 'store:undefined']);
  // the loaded value read again (`t = p->b; p->b = t & -16; p->c = t;`)
  expect(
    rmw(
      thumb(
        'ldrb\tr1, [r4]',
        'mov\tr0, #0x10',
        'neg\tr0, r0',
        'and\tr0, r0, r1',
        'strb\tr0, [r4]',
        'strb\tr1, [r4, #1]',
      ),
    ),
  ).toEqual(['load:false', 'store:undefined', 'store:undefined']);
  // a store between the read and the write
  expect(
    rmw(
      thumb(
        'ldrb\tr1, [r4]',
        'mov\tr2, #0',
        'strb\tr2, [r4, #1]',
        'mov\tr0, #0x10',
        'neg\tr0, r0',
        'and\tr0, r0, r1',
        'strb\tr0, [r4]',
      ),
    ),
  ).toEqual(['load:false', 'store:undefined', 'store:undefined']);
  // a nested op: `p->b = (p->b | 1) & -16`
  expect(
    rmw(
      thumb(
        'ldrb\tr1, [r4]',
        'mov\tr2, #1',
        'orr\tr1, r1, r2',
        'mov\tr0, #0x10',
        'neg\tr0, r0',
        'and\tr0, r0, r1',
        'strb\tr0, [r4]',
      ),
    ),
  ).toEqual(['load:false', 'store:undefined']);

  // one constant register for two neighbouring cells, the second RMW nested (`-4 &`, then `-4 &` and
  // `| 1`: kl2dct sub_0804DEF4's two bitfields)
  expect(
    rmw(
      thumb(
        'ldrb\tr2, [r4]',
        'mov\tr1, #0x4',
        'neg\tr1, r1',
        'add\tr0, r1, #0',
        'and\tr0, r0, r2',
        'strb\tr0, [r4]',
        'ldrb\tr0, [r4, #1]',
        'and\tr1, r1, r0',
        'mov\tr0, #1',
        'orr\tr1, r1, r0',
        'strb\tr1, [r4, #1]',
      ),
    ),
  ).toEqual(['load:false', 'store:undefined', 'load:false', 'store:undefined']);
  // another access overlapping the cell's bytes: a half RMW, then its low byte RMW'd (kl2dct
  // sub_0804CBFC)
  expect(
    rmw(
      thumb(
        'ldrh\tr1, [r4]',
        'mov\tr0, #0x10',
        'neg\tr0, r0',
        'and\tr0, r0, r1',
        'strh\tr0, [r4]',
        'ldrb\tr1, [r4]',
        'mov\tr0, #0x8',
        'neg\tr0, r0',
        'and\tr0, r0, r1',
        'strb\tr0, [r4]',
      ),
    ),
  ).toEqual(['load:false', 'store:undefined', 'load:false', 'store:undefined']);
});

test('the reading is per cell: RMWs of one cell that agree are stamped together, any disagreement refuses them all', () => {
  const S8_AND_32 = ['ldrb\tr1, [r4]', 'mov\tr0, #0x20', 'neg\tr0, r0', 'and\tr0, r0, r1', 'strb\tr0, [r4]'];
  const s8And = ['ldrb\tr1, [r4]', 'mov\tr0, #0x10', 'neg\tr0, r0', 'and\tr0, r0, r1', 'strb\tr0, [r4]'];
  // `s8 b; p->b &= -16; g(); p->b &= -32;` — two witnesses of one sign
  expect(rmw(thumb(...s8And, 'bl\tg', ...S8_AND_32))).toEqual(['load:true', 'store:true', 'load:true', 'store:true']);
  // `p->b &= -16; p->b &= -16;` — one constant register for both RMWs of the cell
  expect(
    rmw(
      thumb(
        'ldrb\tr1, [r4]',
        'mov\tr2, #0x10',
        'neg\tr2, r2',
        'add\tr0, r2, #0',
        'and\tr0, r0, r1',
        'strb\tr0, [r4]',
        'ldrb\tr0, [r4]',
        'and\tr2, r2, r0',
        'strb\tr2, [r4]',
      ),
    ),
  ).toEqual(['load:true', 'store:true', 'load:true', 'store:true']);
  // a read of the cell that already sign-extends agrees with a signed witness
  expect(rmw(thumb(...s8And, 'bl\tg', 'mov\tr0, #0', 'ldrsb\tr0, [r4, r0]', 'str\tr0, [r4, #4]'))).toEqual([
    'load:true',
    'store:true',
    'load:true',
    'store:undefined',
  ]);
  // `p->b &= -16; g(); p->b |= 1;` — the second RMW witnesses nothing
  expect(rmw(thumb(...s8And, 'bl\tg', 'ldrb\tr1, [r4]', 'mov\tr0, #1', 'orr\tr0, r0, r1', 'strb\tr0, [r4]'))).toEqual([
    'load:false',
    'store:undefined',
    'load:false',
    'store:undefined',
  ]);
  // two witnesses of opposite signs, and a plain zero-extending read of the cell
  expect(
    rmw(thumb(...s8And, 'bl\tg', 'ldrb\tr1, [r4]', 'mov\tr0, #0xf0', 'and\tr0, r0, r1', 'strb\tr0, [r4]')),
  ).toEqual(['load:false', 'store:undefined', 'load:false', 'store:undefined']);
  expect(rmw(thumb(...s8And, 'bl\tg', 'ldrb\tr0, [r4]'))).toEqual(['load:false', 'store:undefined', 'load:false']);
});

// agbcc -O2 of `extern s8 gB; void f(void) { gB &= -16; }`: the RMW's `and` lands in r0, which the
// frontend returns at the `ret` until pipeline.ts drops a declared-void function's return operand,
// after this pass.
const GB_R0 = [
  '\t.code\t16',
  '.text',
  '\t.globl\tf',
  '\t.thumb_func',
  'f:',
  '\tldr\tr2, .L3',
  '\tldrb\tr1, [r2]',
  '\tmov\tr0, #0x10',
  '\tneg\tr0, r0',
  '\tand\tr0, r0, r1',
  '\tstrb\tr0, [r2]',
  '\tbx\tlr',
  '.L3:',
  '\t.word\tgB',
  '',
].join('\n');

test("a declared-void function's return register is no reader of the RMW it holds", () => {
  const signs = (protos: Record<string, { params: []; returnsVoid: boolean }>) => {
    const fn: Fn = liftStamped('f', GB_R0, ARMV4T_AGBCC, protos, undefined, undefined, undefined);
    applyIdiomPatterns(fn, ARMV4T_AGBCC);
    raiseRecovered(fn, ARMV4T_AGBCC, {}, protos.f);
    return fn.blocks.flatMap((b) =>
      b.ops.filter((o) => o.opcode === 'store' || o.opcode === 'load').map((o) => `${o.opcode}:${o.attrs.signed}`),
    );
  };
  expect(signs({ f: { params: [], returnsVoid: true } })).toEqual(['load:true', 'store:true']);
  // undeclared, r0 may be the value returned, which the re-read would change
  expect(signs({})).toEqual(['load:false', 'store:undefined']);
  const VOIDF = { prototypes: { f: { params: [], returnsVoid: true } } };
  expect(decompile('f', GB_R0, ARMV4T_AGBCC, VOIDF).source).toContain('-16 &');
});

// agbcc -O2 of `void y1(void) { gV.f = 0; }` over `struct V { u16 chk; u8 pad[0x437]; u8 f:1; u8 g:7;
// u32 x; }; extern volatile struct V gV;`: the stamp re-reads the `ldrb` as a signed cell, but the
// machine extended nothing, so the read stays as volatile as the store
// (`*(volatile s8 *)p = -2 & *(volatile s8 *)p` compiles to the same ldrb/and/strb).
test('an RMW stamp of a declared-volatile cell keeps its read volatile', () => {
  const asm = [
    'y1:',
    '\tldr\tr0, .L3',
    '\tldr\tr1, .L3+0x4',
    '\tadd\tr0, r0, r1',
    '\tldrb\tr2, [r0]',
    '\tmov\tr1, #0x2',
    '\tneg\tr1, r1',
    '\tand\tr1, r1, r2',
    '\tstrb\tr1, [r0]',
    '\tbx\tlr',
    '.L3:',
    '\t.word\tgV',
    '\t.word\t0x439',
    '',
  ].join('\n');
  const contextGlobals = globalsFromContext(
    'typedef unsigned char u8; typedef unsigned short u16; typedef unsigned int u32;\n' +
      'struct V { u16 chk; u8 pad[0x437]; u8 f:1; u8 g:7; u32 x; }; extern volatile struct V gV;\n',
    'c',
  );
  const src = decompile('y1', asm, ARMV4T_AGBCC, {
    prototypes: { y1: { params: [], returnsVoid: true } },
    contextGlobals,
  }).source;
  expect(src).toContain('((volatile s8 *)&gV)[1081] = -2 & ((volatile s8 *)&gV)[1081];');
});

// agbcc -O2 of `void e(u8 *p) { ((s8 *)p)[1] &= -16; }`: the constant says s8, but the own stated
// entry types the parameter `u8 *`, and the lift spells the parameter's type from its cells, so a
// stamp would print `s8 *a0` against the declaration (conflicting types). The declaration's
// pointee is the source's word; a stated `s8 *` agrees and is stamped.
test('an RMW off a parameter the stated entry types as a pointer to the other sign is not stamped', () => {
  const asm = [
    '\t.code\t16',
    '.text',
    '\t.globl\te',
    '\t.thumb_func',
    'e:',
    '\tldrb\tr2, [r0, #0x1]',
    '\tmov\tr1, #0x10',
    '\tneg\tr1, r1',
    '\tand\tr1, r1, r2',
    '\tstrb\tr1, [r0, #0x1]',
    '\tbx\tlr',
    '',
  ].join('\n');
  const lift = (pointee: string) =>
    decompile('e', asm, ARMV4T_AGBCC, { prototypes: { e: { params: [`${pointee} *`], returnsVoid: true } } }).source;
  expect(lift('u8')).toContain('void e(u8 *a0) {\n    a0[1] = -16 & a0[1];\n');
  expect(lift('const unsigned char')).toContain('void e(u8 *a0) {');
  expect(lift('s8')).toContain('void e(s8 *a0) {\n    a0[1] = -16 & a0[1];\n');
  // `void *` states no integer pointee: the constant's reading stands
  expect(lift('void')).toContain('void e(s8 *a0) {');
});

// agbcc -O2 of the same RMW off a `u8 *` parameter reached through a `sub`, a loop's pointer and a
// pointer a branch picks: every address the parameter may become is read off its stated pointee.
test('an RMW whose address is derived from a parameter stated as a pointer to the other sign is not stamped', () => {
  const thumb = (name: string, body: string[]) =>
    ['\t.code\t16', '.text', `\t.globl\t${name}`, '\t.thumb_func', `${name}:`, ...body.map((l) => `\t${l}`), ''].join(
      '\n',
    );
  const neg = thumb('n', [
    'sub\tr0, r0, #1',
    'ldrb\tr2, [r0]',
    'mov\tr1, #16',
    'neg\tr1, r1',
    'and\tr1, r1, r2',
    'strb\tr1, [r0]',
    'bx\tlr',
  ]);
  const loop = thumb('l', [
    'push\t{r4, r5, lr}',
    'add\tr2, r0, #0',
    'sub\tr3, r1, #1',
    'mov\tr0, #1',
    'neg\tr0, r0',
    'cmp\tr3, r0',
    'beq\t.L5',
    'mov\tr5, #16',
    'neg\tr5, r5',
    'add\tr4, r0, #0',
    '.L6:',
    'ldrb\tr1, [r2]',
    'add\tr0, r5, #0',
    'and\tr0, r0, r1',
    'strb\tr0, [r2]',
    'add\tr2, r2, #1',
    'sub\tr3, r3, #1',
    'cmp\tr3, r4',
    'bne\t.L6',
    '.L5:',
    'pop\t{r4, r5, pc}',
  ]);
  const sel = thumb('s', [
    'push\t{lr}',
    'add\tr3, r1, #0',
    'cmp\tr2, #0',
    'beq\t.L9',
    'add\tr3, r0, #0',
    '.L9:',
    'ldrb\tr1, [r3, #1]',
    'mov\tr0, #16',
    'neg\tr0, r0',
    'and\tr0, r0, r1',
    'strb\tr0, [r3, #1]',
    'pop\t{pc}',
  ]);
  const lift = (name: string, asm: string, params: string[]) =>
    decompile(name, asm, ARMV4T_AGBCC, { prototypes: { [name]: { params, returnsVoid: true } } }).source;
  expect(lift('n', neg, ['u8 *'])).toContain('void n(u8 *a0) {');
  expect(lift('n', neg, ['u8 *const'])).toContain('void n(u8 *a0) {');
  expect(lift('n', neg, ['s8 *'])).toContain('void n(s8 *a0) {');
  expect(lift('l', loop, ['u8 *', 's32'])).toContain('void l(u8 *a0, s32 a1) {');
  expect(lift('s', sel, ['u8 *', 'u8 *', 's32'])).toContain('void s(u8 *a0, u8 *a1, s32 a2) {');
  expect(lift('s', sel, ['s8 *', 's8 *', 's32'])).toContain('void s(s8 *a0, s8 *a1, s32 a2) {');
});
