// A lone frame array whose constant column agbcc adds to its address BEFORE the row offset is
// declared by its rows (frame-objects.ts `stampRows`, target.ts `columnBeforeRowFrameBase`) and
// each element spelled `a[i][k]` (structure.ts `framePartDecls`). Every asm below but `U8_MIXED`
// (edited by hand) is agbcc's own at the rows' flags for the C quoted above it, with
// `fill(void *)` and `use(s32, s32)` declared; each stamped lift recompiles to the same
// instructions.
import { describe, expect, test } from 'vitest';

import type { Op } from '../src/ir/core';
import { decompile, liftStamped } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { ARMV4T_AGBCC, type TargetDescription } from '../src/target';

const prototypes: Prototypes = {
  fill: { params: ['void *'], returnsVoid: true },
  use: { params: ['s32', 's32'], returnsVoid: true },
  use3: { params: ['s32', 's32', 's32'], returnsVoid: true },
  f: { params: ['u8', 'u8'], returnsVoid: true },
};

const fn = (frame: string, body: string): string =>
  `f:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-${frame}\n\tadd\tr4, r0, #0\n\tadd\tr5, r1, #0\n` +
  '\tlsl\tr4, r4, #0x18\n\tlsr\tr4, r4, #0x18\n\tlsl\tr5, r5, #0x18\n\tlsr\tr5, r5, #0x18\n\tmov\tr0, sp\n\tbl\tfill\n' +
  `${body}\tbl\tuse\n\tadd\tsp, sp, #${frame}\n\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n`;

const ROW = '\tlsl\tr2, r4, #0x1\n\tadd\tr2, r2, r4\n\tadd\tr2, r2, r5\n\tlsl\tr2, r2, #0x2\n';

// u16 sp0[6][2]; fill(sp0); use(sp0[a * 3 + b][0], sp0[a * 3 + b][1]);
const U16 = fn(
  '0x18',
  `${ROW}\tmov\tr1, sp\n\tadd\tr0, r1, r2\n\tldrh\tr0, [r0]\n\tadd\tr1, r1, #0x2\n\tadd\tr1, r1, r2\n\tldrh\tr1, [r1]\n`,
);
// s16 sp0[6][2]; the same reads, through `ldrsh` and its zero register offset
const S16 = fn(
  '0x18',
  `${ROW}\tmov\tr1, sp\n\tadd\tr0, r1, r2\n\tmov\tr1, #0x0\n\tldrsh\tr0, [r0, r1]\n\tmov\tr1, sp\n\tadd\tr1, r1, #0x2\n` +
    '\tadd\tr1, r1, r2\n\tmov\tr2, #0x0\n\tldrsh\tr1, [r1, r2]\n',
);
// struct { u16 x; u16 y; } sp0[6]; use(sp0[a * 3 + b].x, sp0[a * 3 + b].y): the column after the row
const STRUCT_ROW = fn(
  '0x18',
  '\tlsl\tr0, r4, #0x1\n\tadd\tr0, r0, r4\n\tadd\tr0, r0, r5\n\tlsl\tr0, r0, #0x2\n\tmov\tr2, sp\n\tadd\tr1, r2, r0\n' +
    '\tldrh\tr0, [r1]\n\tldrh\tr1, [r1, #0x2]\n',
);
// u8 sp0[4][4]; use(sp0[a & 3][1], sp0[b & 3][3]);
const U8_BODY_HEAD = '\tmov\tr1, #0x3\n\tand\tr4, r4, r1\n\tlsl\tr4, r4, #0x2\n\tmov\tr0, sp\n\tadd\tr0, r0, #0x1\n';
const U8 = fn(
  '0x10',
  `${U8_BODY_HEAD}\tadd\tr0, r0, r4\n\tldrb\tr0, [r0]\n\tand\tr5, r5, r1\n\tlsl\tr5, r5, #0x2\n\tmov\tr1, sp\n` +
    '\tadd\tr1, r1, #0x3\n\tadd\tr1, r1, r5\n\tldrb\tr1, [r1]\n',
);
// …the second read's column moved after its row by hand: the object's accesses disagree
const U8_MIXED = fn(
  '0x10',
  `${U8_BODY_HEAD}\tadd\tr0, r0, r4\n\tldrb\tr0, [r0]\n\tand\tr5, r5, r1\n\tlsl\tr5, r5, #0x2\n\tmov\tr1, sp\n` +
    '\tadd\tr1, r1, r5\n\tldrb\tr1, [r1, #0x3]\n',
);
// u16 sp0[6][2][3]; use3(sp0[b][a][2], sp0[b][a][0], sp0[b][a][1]): two runtime terms make the row
const RANK3 = fn(
  '0x48',
  '\tlsl\tr3, r4, #0x1\n\tadd\tr3, r3, r4\n\tlsl\tr3, r3, #0x1\n\tlsl\tr0, r5, #0x1\n\tadd\tr0, r0, r5\n' +
    '\tlsl\tr0, r0, #0x2\n\tadd\tr3, r3, r0\n\tadd\tr0, sp, #0x4\n\tadd\tr0, r0, r3\n\tldrh\tr0, [r0]\n\tmov\tr2, sp\n' +
    '\tadd\tr1, r2, r3\n\tldrh\tr1, [r1]\n\tadd\tr2, r2, #0x2\n\tadd\tr2, r2, r3\n\tldrh\tr2, [r2]\n',
).replace('\tbl\tuse\n', '\tbl\tuse3\n');

// s32 sp0[6][2]; use(sp0[a * 3 + b][0], sp0[a * 3 + b][1]): a word column before the row, which a
// struct row of words compiles to as well
const S32 = fn(
  '0x30',
  '\tlsl\tr2, r4, #0x1\n\tadd\tr2, r2, r4\n\tadd\tr2, r2, r5\n\tlsl\tr2, r2, #0x3\n\tmov\tr1, sp\n\tadd\tr0, r1, r2\n' +
    '\tldr\tr0, [r0]\n\tadd\tr1, sp, #0x4\n\tadd\tr1, r1, r2\n\tldr\tr1, [r1]\n',
);
// s16 sp0[6][2]; fill(sp0); sp0[a][1] = b; use(sp0[b][1], sp0[a][0]): a `strh` into a signed array
const S16_STORE =
  'f:\n\tpush\t{r4, r5, lr}\n\tadd\tsp, sp, #-0x18\n\tadd\tr5, r0, #0\n\tadd\tr4, r1, #0\n\tlsl\tr5, r5, #0x18\n' +
  '\tlsr\tr5, r5, #0x18\n\tlsl\tr4, r4, #0x18\n\tlsr\tr4, r4, #0x18\n\tmov\tr0, sp\n\tbl\tfill\n\tlsl\tr5, r5, #0x2\n' +
  '\tmov\tr0, sp\n\tadd\tr0, r0, #0x2\n\tadd\tr1, r0, r5\n\tstrh\tr4, [r1]\n\tlsl\tr4, r4, #0x2\n\tadd\tr0, r0, r4\n' +
  '\tmov\tr1, #0x0\n\tldrsh\tr0, [r0, r1]\n\tmov\tr2, sp\n\tadd\tr1, r2, r5\n\tmov\tr2, #0x0\n\tldrsh\tr1, [r1, r2]\n' +
  '\tbl\tuse\n\tadd\tsp, sp, #0x18\n\tpop\t{r4, r5}\n\tpop\t{r0}\n\tbx\tr0\n';

const objectOf = (asm: string, target: TargetDescription = ARMV4T_AGBCC): Op => {
  const lifted = liftStamped('f', asm, target, prototypes, undefined, undefined, undefined);
  const laddrs = lifted.blocks.flatMap((b) => b.ops).filter((op) => op.opcode === 'laddr');
  expect(laddrs).toHaveLength(1);
  return laddrs[0];
};

describe('a frame array declared by its rows', () => {
  test('a column added before the row stamps the rows and the element', () => {
    expect(objectOf(U16).attrs).toMatchObject({ count: 24, cols: 2, elem: 2 });
    expect(objectOf(S16).attrs).toMatchObject({ count: 24, cols: 2, elem: -2 });
    expect(objectOf(S32).attrs).toMatchObject({ count: 48, cols: 2, elem: 4 });
    const bytes = objectOf(U8).attrs;
    expect(bytes).toMatchObject({ count: 16, cols: 4 });
    expect(bytes.elem).toBeUndefined();
  });
  test('a column added after the row, anywhere, stamps nothing', () => {
    expect(objectOf(STRUCT_ROW).attrs.cols).toBeUndefined();
    expect(objectOf(U8_MIXED).attrs.cols).toBeUndefined();
  });
  test('a row of two runtime terms, a rank-3 array, stamps nothing', () => {
    expect(objectOf(RANK3).attrs.cols).toBeUndefined();
    expect(decompile('f', RANK3, ARMV4T_AGBCC, { prototypes }).source).toContain('    u8 sp0[72];\n');
  });
  test('a compiler whose base is no witness stamps nothing', () => {
    const off = {
      ...ARMV4T_AGBCC,
      compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, columnBeforeRowFrameBase: undefined },
    };
    expect(objectOf(U16, off).attrs.cols).toBeUndefined();
  });
  test('the rows are declared and each element subscripted by them', () => {
    const u16 = decompile('f', U16, ARMV4T_AGBCC, { prototypes }).source;
    expect(u16).toContain('    u16 sp0[6][2];\n');
    expect(u16).toContain('use(sp0[a0 * 3 + a1][0], sp0[a0 * 3 + a1][1]);');
    expect(u16).not.toContain('Elem');
    expect(decompile('f', S16, ARMV4T_AGBCC, { prototypes }).source).toContain(
      'use(sp0[a0 * 3 + a1][0], sp0[a0 * 3 + a1][1]);',
    );
    const u8 = decompile('f', U8, ARMV4T_AGBCC, { prototypes }).source;
    expect(u8).toContain('    u8 sp0[4][4];\n');
    expect(u8).toContain('use(sp0[a0 & 3][1], sp0[a1 & 3][3]);');
    // a word element is declared by its rows as well: the struct row of words compiles alike
    const s32 = decompile('f', S32, ARMV4T_AGBCC, { prototypes }).source;
    expect(s32).toContain('    s32 sp0[6][2];\n');
    expect(s32).toContain('use(sp0[a0 * 3 + a1][0], sp0[a0 * 3 + a1][1]);');
    // a store into a signed array takes its declared element: a `strh` extends nothing
    const store = decompile('f', S16_STORE, ARMV4T_AGBCC, { prototypes }).source;
    expect(store).toContain('    s16 sp0[6][2];\n');
    expect(store).toContain('sp0[a0][1] = a1;');
    // the struct row keeps the storage and its casts
    expect(decompile('f', STRUCT_ROW, ARMV4T_AGBCC, { prototypes }).source).toContain('    u8 sp0[24];\n');
  });
});
