// A lone frame array whose constant column agbcc adds to its address BEFORE the row offset is
// declared by its rows (frame-objects.ts `stampRows`, target.ts `columnBeforeRowFrameBase`) and
// each element spelled `a[i][k]` (structure.ts `framePartDecls`). Every asm below is agbcc's own
// at the rows' flags for the C quoted above it, with `fill(void *)` and `use(s32, s32)` declared;
// each stamped lift recompiles to the same instructions.
import { describe, expect, test } from 'vitest';

import type { Op } from '../src/ir/core';
import { liftStamped } from '../src/pipeline';
import type { Prototypes } from '../src/proto';
import { ARMV4T_AGBCC, type TargetDescription } from '../src/target';

const prototypes: Prototypes = {
  fill: { params: ['void *'], returnsVoid: true },
  use: { params: ['s32', 's32'], returnsVoid: true },
  f: { params: ['u8', 'u8'], returnsVoid: true },
};

const fn = (frame: number, body: string): string =>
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

const objectOf = (asm: string, target: TargetDescription = ARMV4T_AGBCC): Op => {
  const lifted = liftStamped('f', asm, target, prototypes, undefined, undefined, undefined);
  const laddrs = lifted.blocks.flatMap((b) => b.ops).filter((op) => op.opcode === 'laddr');
  expect(laddrs).toHaveLength(1);
  return laddrs[0];
};

describe('a frame array declared by its rows', () => {
  test('a narrow column added before the row stamps the rows and the element', () => {
    expect(objectOf(U16).attrs).toMatchObject({ count: 24, cols: 2, elem: 2 });
    expect(objectOf(S16).attrs).toMatchObject({ count: 24, cols: 2, elem: -2 });
    const bytes = objectOf(U8).attrs;
    expect(bytes).toMatchObject({ count: 16, cols: 4 });
    expect(bytes.elem).toBeUndefined();
  });
  test('a column added after the row, anywhere, stamps nothing', () => {
    expect(objectOf(STRUCT_ROW).attrs.cols).toBeUndefined();
    expect(objectOf(U8_MIXED).attrs.cols).toBeUndefined();
  });
  test('a compiler whose base is no witness stamps nothing', () => {
    const off = {
      ...ARMV4T_AGBCC,
      compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, columnBeforeRowFrameBase: undefined },
    };
    expect(objectOf(U16, off).attrs.cols).toBeUndefined();
  });
});
