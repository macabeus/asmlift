// The frame-object audit's stages, each driven on built IR through the real stages before it —
// the inputs `auditFrameObjects` hands each one. `frame-objects.test.ts` drives the audit whole.
import { describe, expect, test } from 'vitest';

import { returnsWithoutHiddenPointer } from '../src/aggregate';
import {
  type FrameRange,
  SELF_HELD_SLOT_GATES,
  __testing,
  auditFrameObjects,
  keptInRelift,
} from '../src/frontend/frame-objects';
import { type Block, type Op, type Value, mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';
import { without } from '../src/l3/gates';
import { ARMV4T_AGBCC, MIPS_GCC, PPC_MWCC, type TargetDescription } from '../src/target';

const {
  addressFlow,
  chooseFrameModel,
  classifyFrameUses,
  escapeWindows,
  foldMovedCaptures,
  frameAddressFacts,
  frameEscapes,
  frameObjects,
  frameRefusal,
  objectShapes,
  opPositions,
  readWindow,
  splitAddressingCopies,
} = __testing;

const DMA3SAD = 0x040000d4;
const DMA3CNT_H = DMA3SAD + 0xa;
// `g` is declared to return nothing, so no hidden return pointer rides in its argument 0
const declaresNoHiddenPointer = (callee: string): boolean =>
  returnsWithoutHiddenPointer(callee, { g: { params: 1, returnsVoid: true } }, ARMV4T_AGBCC);

const value = (): Value => mkValue(T.unk(32));
const laddr = (off: number): Op => mkOp('laddr', { results: [value()], attrs: { off } });
const konst = (n: number): Op => mkOp('const', { results: [value()], attrs: { value: n } });
const store = (addr: Value, v: Value, off: number, width: number): Op =>
  mkOp('store', { operands: [addr, v], attrs: { off, width } });
const load = (addr: Value, off: number, width: number): Op =>
  mkOp('load', { operands: [addr], results: [value()], attrs: { off, width } });
const call = (callee: string, ...args: Value[]): Op => mkOp('call', { operands: args, attrs: { target: callee } });
const ret = (): Op => mkOp('ret');

// Every stage up to the use classification, in the audit's order.
const classify = (
  irBlocks: Block[],
  { owned = { from: 0, to: 8 }, oneObject }: { owned?: FrameRange; oneObject?: FrameRange } = {},
) => {
  const fail = frameRefusal('f');
  const { laddrs: captures, foldedHere } = foldMovedCaptures(irBlocks, new Set());
  const facts = frameAddressFacts(irBlocks, undefined, ARMV4T_AGBCC);
  const { laddrs, splitRefusal } = splitAddressingCopies(irBlocks, captures, foldedHere);
  const objects = frameObjects(laddrs, owned, fail);
  const flow = addressFlow(irBlocks, objects, facts);
  const uses = classifyFrameUses({
    irBlocks,
    objects,
    flow,
    facts,
    splitRefusal,
    oneObject,
    target: ARMV4T_AGBCC,
    fail,
  });
  return { fail, facts, objects, flow, uses };
};

// …and on through the model choice and the shapes.
const shape = (
  irBlocks: Block[],
  slots: number[],
  range: FrameRange = { from: 0, to: 8 },
  declared: FrameRange = range,
) => {
  const { fail, facts, objects, flow, uses } = classify(irBlocks, { owned: range });
  const windows = escapeWindows(irBlocks, uses, flow, facts, ARMV4T_AGBCC);
  const model = chooseFrameModel({
    oneObject: undefined,
    uses,
    windows,
    returnsWithoutHiddenPointer: declaresNoHiddenPointer,
    fail,
  });
  const usedSlotOffsets = new Set(slots);
  const args = { objects, uses, owned: range, declared, usedSlotOffsets };
  const shapes = objectShapes({ ...args, returnsWithoutHiddenPointer: declaresNoHiddenPointer, model, fail });
  return { uses, windows, model, shapes, usedSlotOffsets };
};

// `laddr 0` stored through at `width`, then published to DMA3SAD, with `armed` the control
// halfword written to DMA3CNT_H after it
const published = (width: number, armed?: number): Block => {
  const v = value();
  const a = laddr(0);
  const sad = konst(DMA3SAD);
  const cnt = konst(DMA3CNT_H);
  const ctl = konst(armed ?? 0);
  return {
    params: [v],
    ops: [
      a,
      store(a.results[0], v, 0, width),
      sad,
      store(sad.results[0], a.results[0], 0, 4),
      ...(armed === undefined ? [] : [cnt, ctl, store(cnt.results[0], ctl.results[0], 0, 2)]),
      ret(),
    ],
  };
};

describe('foldMovedCaptures', () => {
  test('re-mints a capture moved by a constant as the capture at the sum, and drops the moved-from one', () => {
    const a = laddr(4);
    const k = konst(8);
    const sum = mkOp('add', { operands: [a.results[0], k.results[0]], results: [value()] });
    const blk: Block = { params: [], ops: [a, k, sum, load(sum.results[0], 0, 2), ret()] };
    const { laddrs, foldedHere } = foldMovedCaptures([blk], new Set());
    expect(laddrs.map((op) => op.attrs.off)).toEqual([12]);
    expect(laddrs[0].results).toEqual(sum.results);
    expect(foldedHere.has(laddrs[0])).toBe(true);
    expect(blk.ops).not.toContain(a);
  });

  // agbcc's `mov r2, sp / sub r2, #4` for `u32 *p = a - 1` (thumb.md addsi3 prints a negative
  // constant as `sub`), and bm3's `add r1, sp, #8 / add r1, r0, r1 / sub r1, #12` for `(b - 3)[i]`
  test('reads a `sub` of a constant from a capture as the capture at the difference', () => {
    const a = laddr(0);
    const k = konst(4);
    const moved = mkOp('sub', { operands: [a.results[0], k.results[0]], results: [value()] });
    const blk: Block = { params: [], ops: [a, k, moved, load(moved.results[0], 4, 4), ret()] };
    const { laddrs, foldedHere } = foldMovedCaptures([blk], new Set());
    expect(laddrs.map((op) => op.attrs.off)).toEqual([-4]);
    expect(laddrs[0].results).toEqual(moved.results);
    expect(foldedHere.has(laddrs[0])).toBe(true);
    expect(blk.ops).not.toContain(a);
  });

  test('reads a `sub` of a constant from an index into a capture as the same index into the capture at the difference', () => {
    const i = value();
    const a = laddr(8);
    const k = konst(12);
    const sum = mkOp('add', { operands: [i, a.results[0]], results: [value()] });
    const moved = mkOp('sub', { operands: [sum.results[0], k.results[0]], results: [value()] });
    const read = load(moved.results[0], 0, 4);
    const blk: Block = { params: [i], ops: [a, sum, k, moved, read, ret()] };
    const { laddrs } = foldMovedCaptures([blk], new Set());
    expect(laddrs.map((op) => op.attrs.off)).toEqual([-4]);
    const def = blk.ops.find((op) => op.results[0] === read.operands[0])!;
    expect(def.opcode).toBe('add');
    expect(def.operands).toEqual([laddrs[0].results[0], i]);
    expect(blk.ops).not.toContain(sum);
  });

  test('leaves a capture subtracted FROM a constant, which moves nothing', () => {
    const a = laddr(4);
    const k = konst(8);
    const diff = mkOp('sub', { operands: [k.results[0], a.results[0]], results: [value()] });
    const blk: Block = { params: [], ops: [a, k, diff, ret()] };
    const { laddrs } = foldMovedCaptures([blk], new Set());
    expect(laddrs).toEqual([a]);
    expect(blk.ops).toContain(diff);
  });

  test('keeps a capture nothing reads that no constant moved', () => {
    const a = laddr(0);
    const { laddrs, foldedHere } = foldMovedCaptures([{ params: [], ops: [a, ret()] }], new Set());
    expect(laddrs).toEqual([a]);
    expect(foldedHere.size).toBe(0);
  });
});

describe('splitAddressingCopies', () => {
  test('splits a copy of sp addressed only by sub-word accesses into one object per offset', () => {
    const v = value();
    const a = laddr(0);
    const half = store(a.results[0], v, 0x30, 2);
    const byte = load(a.results[0], 4, 1);
    const blk: Block = { params: [v], ops: [a, half, byte, ret()] };
    const foldedHere = new Set<Op>([a]);
    const { laddrs, splitRefusal } = splitAddressingCopies([blk], [a], foldedHere);
    expect(laddrs.map((op) => op.attrs.off)).toEqual([0x30, 4]);
    expect(blk.ops).not.toContain(a);
    expect(half.operands[0]).toBe(laddrs[0].results[0]);
    expect([half.attrs.off, byte.attrs.off]).toEqual([0, 0]);
    expect(laddrs.every((op) => foldedHere.has(op))).toBe(true);
    expect(splitRefusal.size).toBe(0);
  });

  test('keeps a copy with a word access, and says why it was not split', () => {
    const v = value();
    const a = laddr(0);
    const blk: Block = { params: [v], ops: [a, store(a.results[0], v, 4, 4), ret()] };
    const { laddrs, splitRefusal } = splitAddressingCopies([blk], [a], new Set());
    expect(laddrs).toEqual([a]);
    expect(splitRefusal.get(a.results[0])).toContain('a WORD access through the copy');
  });
});

describe('frameAddressFacts', () => {
  test('reads the IR as it stands when asked, so no object the split mints after has a definition', () => {
    const v = value();
    const a = laddr(0);
    const blk: Block = { params: [v], ops: [a, store(a.results[0], v, 4, 2), ret()] };
    const facts = frameAddressFacts([blk], undefined, ARMV4T_AGBCC);
    const { laddrs } = splitAddressingCopies([blk], [a], new Set());
    expect(facts.defOf.get(a.results[0])).toBe(a);
    expect(facts.defOf.has(laddrs[0].results[0])).toBe(false);
  });
});

describe('addressFlow', () => {
  // block 0 hands `laddr 0` to block 1's parameter, or on a test either it or `other`
  const phi = (other?: Value) => {
    const p = value();
    const c = value();
    const a = laddr(0);
    const exit: Block = { params: [p], ops: [load(p, 0, 4), ret()] };
    const toExit = (v: Value) => ({ block: exit, args: [v] });
    const branch = other
      ? mkOp('cond_br', { operands: [c], successors: [toExit(a.results[0]), toExit(other)] })
      : mkOp('br', { successors: [toExit(a.results[0])] });
    const entry: Block = { params: other ? [c, other] : [], ops: [a, branch] };
    return { blocks: [entry, exit], p };
  };
  const flowOf = (blocks: Block[]) => {
    const fail = frameRefusal('f');
    const facts = frameAddressFacts(blocks, undefined, ARMV4T_AGBCC);
    const { laddrs } = foldMovedCaptures(blocks, new Set());
    return addressFlow(blocks, frameObjects(laddrs, { from: 0, to: 8 }, fail), facts);
  };

  test('taints a block parameter a frame address reaches, and holds it on every path when only that reaches it', () => {
    const { blocks, p } = phi();
    const flow = flowOf(blocks);
    expect(flow.taint.get(p)).toBe(0);
    expect(flow.frameOnEveryPath.has(p)).toBe(true);
  });

  test('does not hold a parameter on every path when a pointer from outside the frame reaches it too', () => {
    const { blocks, p } = phi(value());
    const flow = flowOf(blocks);
    expect(flow.taint.get(p)).toBe(0);
    expect(flow.frameOnEveryPath.has(p)).toBe(false);
  });

  // `p = c ? a : b`: the parameter holds either object, so it is a pointer into the lower one at
  // no one displacement, and the merge is the reason the per-object model refuses it
  test('reads a parameter two objects reach as a pointer into the lower one, and names the merge', () => {
    const p = value();
    const c = value();
    const a = laddr(4);
    const b = laddr(0);
    const exit: Block = { params: [p], ops: [load(p, 0, 1), ret()] };
    const toExit = (v: Value) => ({ block: exit, args: [v] });
    const branch = mkOp('cond_br', { operands: [c], successors: [toExit(a.results[0]), toExit(b.results[0])] });
    const flow = flowOf([{ params: [c], ops: [a, b, branch] }, exit]);
    expect(flow.taint.get(p)).toBe(0);
    expect(flow.stepped.get(p)).toBe(0);
    expect(flow.merged.has(p)).toBe(true);
    expect(flow.merges).toBe('a phi merges the frame objects at [sp,#0] and [sp,#4] — one value, two objects');
  });
});

describe('classifyFrameUses', () => {
  test('reads a word store to a DMA source register as a publish only a device reads through', () => {
    const { uses } = classify([published(2)]);
    expect([...uses.escaped]).toEqual([0]);
    expect([...uses.passedToWriter, ...uses.publishedToWriter]).toEqual([]);
    expect(uses.sourceStores.get(0)?.map((s) => s.sink)).toEqual([DMA3SAD]);
    expect([...uses.published, ...uses.publishedOutward]).toEqual([0, 0]);
    expect(uses.accesses.get(0)).toEqual([{ width: 2, signed: false, isLoad: false }]);
  });

  test('reads an address handed to a callee at argument 0 as a writer, naming the callee', () => {
    const a = laddr(0);
    const { uses } = classify([{ params: [], ops: [a, call('g', a.results[0]), ret()] }]);
    expect([...uses.passedToWriter]).toEqual([0]);
    expect([...uses.passedToCallee]).toEqual([0]);
    expect([...uses.arg0Callees.get(0)!]).toEqual(['g']);
    expect(uses.useCount.get(0)).toBe(1);
  });

  test('defers a member through the captured address to the model choice, or records it under one object', () => {
    const blocks = () => {
      const a = laddr(0);
      const v = value();
      return [{ params: [v], ops: [a, store(a.results[0], v, 0, 4), store(a.results[0], v, 4, 4), ret()] }];
    };
    expect(classify(blocks()).uses.memberRefusal).toContain('a store at [+4] through the captured address');
    const kept = classify(blocks(), { oneObject: { from: 0, to: 8 } }).uses;
    expect(kept.memberRefusal).toBeUndefined();
    expect(kept.members).toEqual([
      { at: 0, width: 4 },
      { at: 4, width: 4 },
    ]);
  });

  // `p = c ? buf : gOther; *p = 0;` — the store reaches the object through a phi `taint` closes
  // over, and is listed with the capture it carries so a later stage need not recognize it again
  test('lists an access through a phi that carries the capture, with the value it goes through', () => {
    const a = laddr(0);
    const v = value();
    const p = value();
    const st = store(p, v, 0, 1);
    const join: Block = { params: [p], ops: [st, ret()] };
    const entry: Block = {
      params: [v],
      ops: [a, mkOp('br', { successors: [{ block: join, args: [a.results[0]] }] })],
    };
    const { uses } = classify([entry, join]);
    expect(uses.accessOps.get(st)).toEqual({ off: 0, through: p });
    expect(uses.accesses.get(0)).toEqual([{ width: 1, signed: false, isLoad: false }]);
  });

  // `memcpy(a, src, 16)` writes exactly a's 16 bytes; a count it cannot read, or another callee,
  // bounds nothing — and the copy stays a writer for the escape windows either way
  test('records the bytes a literal-count memcpy reaches through each frame address, and no bound otherwise', () => {
    const escapes = (callee: string, literal: boolean) => {
      const src = value();
      const n = value();
      const a = laddr(4);
      const b = laddr(0);
      const count = konst(16);
      const ops = [a, b, count, call(callee, a.results[0], src, literal ? count.results[0] : n)];
      ops.push(call(callee, src, b.results[0], literal ? count.results[0] : n), ret());
      const { uses } = classify([{ params: [src, n], ops }], { owned: { from: 0, to: 20 } });
      expect([...uses.passedToWriter].sort()).toEqual([0, 4]);
      return Object.fromEntries(uses.escapeExtents);
    };
    expect(escapes('memcpy', true)).toEqual({
      0: [{ lo: 0, hi: 16, into: false }],
      4: [{ lo: 4, hi: 20, into: true }],
    });
    expect(escapes('memcpy', false)).toEqual({ 0: [null], 4: [null] });
    expect(escapes('g', true)).toEqual({ 0: [null], 4: [null] });
  });

  test('records a runtime index apart from the accesses that type the object', () => {
    const i = value();
    const a = laddr(0);
    const at = mkOp('add', { operands: [a.results[0], i], results: [value()] });
    const x = load(at.results[0], 0, 1);
    const { uses } = classify([{ params: [i], ops: [a, at, x, ret()] }]);
    expect(uses.indexed.get(0)).toEqual([{ width: 1, signed: false, reach: null, read: x.results[0] }]);
    expect(uses.accesses.get(0)).toEqual([]);
  });

  // `u8 a[16]; … a[(i & 7) * 2 + 1]` at sp+0: the index holds 1..15, so a byte access reaches
  // [1, 16); a parameter nothing bounds reaches every byte
  test('records the bytes a runtime index may reach, or null where nothing bounds it', () => {
    const reachOf = (masked: boolean, width = 1) => {
      const i = value();
      const a = laddr(0);
      const [m, one] = [konst(7), konst(1)];
      const and = mkOp('and', { operands: [i, m.results[0]], results: [value()] });
      const sh = mkOp('shl', { operands: [and.results[0], one.results[0]], results: [value()] });
      const plus = mkOp('add', { operands: [sh.results[0], one.results[0]], results: [value()] });
      const idx = masked ? [m, one, and, sh, plus] : [];
      const at = mkOp('add', { operands: [a.results[0], masked ? plus.results[0] : i], results: [value()] });
      const { uses } = classify([{ params: [i], ops: [a, ...idx, at, load(at.results[0], 0, width), ret()] }], {
        owned: { from: 0, to: 16 },
      });
      return uses.indexed.get(0)?.map((x) => x.reach);
    };
    expect(reachOf(true)).toEqual([{ lo: 1, hi: 16 }]);
    expect(reachOf(true, 2)).toEqual([{ lo: 1, hi: 17 }]);
    expect(reachOf(false)).toEqual([null]);
  });

  // `for (k = 0; k < n; k++) a[(u8)k * 2 + 1]` at sp+0, agbcc's latch `k + 1 <= n - 1`: the counter
  // holds 0..n-1, so with n = 8 a byte access reaches [1, 16) and with n = 9 it reaches [1, 18)
  test('records the bytes a loop counter its latch bounds may reach', () => {
    const reachOf = (n: number) => {
      const q = value();
      const a = laddr(0);
      const zero = konst(0);
      const [s24, s1, one, last] = [konst(24), konst(1), konst(1), konst(n - 1)];
      const up = mkOp('shl', { operands: [q, s24.results[0]], results: [value()] });
      const u8 = mkOp('shr_u', { operands: [up.results[0], s24.results[0]], results: [value()] });
      const sh = mkOp('shl', { operands: [u8.results[0], s1.results[0]], results: [value()] });
      const plus = mkOp('add', { operands: [sh.results[0], one.results[0]], results: [value()] });
      const at = mkOp('add', { operands: [a.results[0], plus.results[0]], results: [value()] });
      const next = mkOp('add', { operands: [q, one.results[0]], results: [value()] });
      const c = mkOp('icmp_ule', { operands: [next.results[0], last.results[0]], results: [value()] });
      const exit: Block = { params: [], ops: [ret()] };
      const head: Block = { params: [q], ops: [] };
      head.ops.push(s24, s1, one, last, up, u8, sh, plus, at, load(at.results[0], 0, 1), next, c);
      head.ops.push(
        mkOp('cond_br', {
          operands: [c.results[0]],
          successors: [
            { block: head, args: [next.results[0]] },
            { block: exit, args: [] },
          ],
        }),
      );
      const entry: Block = {
        params: [],
        ops: [a, zero, mkOp('br', { successors: [{ block: head, args: [zero.results[0]] }] })],
      };
      const { uses } = classify([entry, head, exit], { owned: { from: 0, to: 32 } });
      return uses.indexed.get(0)?.map((x) => x.reach);
    };
    expect(reachOf(8)).toEqual([{ lo: 1, hi: 16 }]);
    expect(reachOf(9)).toEqual([{ lo: 1, hi: 18 }]);
  });

  // IDO's `a[i % 32 + 32]` on a `u8 a[64]` at sp+0 folds the `+ 32` into the base, laddr@32, and
  // spells the remainder `t = i & 31; if (i < 0 && t != 0) t -= 32`: an index in [-32, 31], whose
  // words straddle zero, reaches [0, 64) from there; `(u8)t` of the same is [0, 255] and reaches
  // [32, 288)
  test('records the bytes a runtime index whose words straddle zero may reach, as signed integers', () => {
    const reachOf = (narrowed: boolean) => {
      const i = value();
      const [m, zero, minus] = [konst(31), konst(0), konst(-32)];
      const t = mkOp('and', { operands: [i, m.results[0]], results: [value()] });
      const neg = mkOp('icmp_slt', { operands: [i, zero.results[0]], results: [value()] });
      const nz = mkOp('icmp_eq', { operands: [t.results[0], zero.results[0]], results: [value()] });
      const down = mkOp('add', { operands: [t.results[0], minus.results[0]], results: [value()] });
      const j = value();
      const a = laddr(32);
      const up = mkOp('shl', { operands: [j], results: [value()], attrs: { imm: 24 } });
      const u8 = mkOp('shr_u', { operands: [up.results[0]], results: [value()], attrs: { imm: 24 } });
      const at = mkOp('add', { operands: [a.results[0], narrowed ? u8.results[0] : j], results: [value()] });
      const join: Block = {
        params: [j],
        ops: [a, ...(narrowed ? [up, u8] : []), at, load(at.results[0], 0, 1), ret()],
      };
      const lower: Block = {
        params: [],
        ops: [down, mkOp('br', { successors: [{ block: join, args: [down.results[0]] }] })],
      };
      const check: Block = {
        params: [],
        ops: [
          nz,
          mkOp('cond_br', {
            operands: [nz.results[0]],
            successors: [
              { block: join, args: [t.results[0]] },
              { block: lower, args: [] },
            ],
          }),
        ],
      };
      const entry: Block = {
        params: [i],
        ops: [
          m,
          zero,
          minus,
          t,
          neg,
          mkOp('cond_br', {
            operands: [neg.results[0]],
            successors: [
              { block: check, args: [] },
              { block: join, args: [t.results[0]] },
            ],
          }),
        ],
      };
      const { uses } = classify([entry, check, lower, join], { owned: { from: 0, to: 64 } });
      return uses.indexed.get(32)?.map((x) => x.reach);
    };
    expect(reachOf(false)).toEqual([{ lo: 0, hi: 64 }]);
    expect(reachOf(true)).toEqual([{ lo: 32, hi: 288 }]);
  });
});

describe('readWindow', () => {
  const windowOf = (blk: Block) => {
    const { facts, flow, uses } = classify([blk]);
    return readWindow(0, { at: opPositions([blk]), uses, flow, facts, target: ARMV4T_AGBCC });
  };

  test('bounds a device read by the control halfword armed after the publish', () => {
    expect(windowOf(published(2, 0x8100))).toEqual({ lo: 0, hi: 2, why: 'that reads through it' });
  });

  test('leaves a transfer this function never arms unbounded, and says so', () => {
    expect(windowOf(published(2))).toEqual({ lo: -Infinity, hi: Infinity, why: 'this function never arms' });
  });
});

describe('chooseFrameModel', () => {
  test('offers the one-object answer where every escape only reads and one reads without bound', () => {
    const blk = published(2);
    const { fail, facts, flow, uses } = classify([blk]);
    const model = chooseFrameModel({
      oneObject: undefined,
      uses,
      windows: escapeWindows([blk], uses, flow, facts, ARMV4T_AGBCC),
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      fail,
    });
    expect(model.onOffer).toBe(true);
    model.shapeRefused('two widths');
    expect(model.refused).toBe(true);
  });

  // the model a writer leaves: `laddr 0` stored to the memory `p` points at when `stored`, and
  // handed to `callee` at argument 0 — or, with `passed` false, `p` handed there instead
  const modelOf = (callee: string, { stored = false, passed = true } = {}) => {
    const p = value();
    const a = laddr(0);
    const blk: Block = {
      params: [p],
      ops: [a, ...(stored ? [store(p, a.results[0], 0, 4)] : []), call(callee, passed ? a.results[0] : p), ret()],
    };
    const { fail, facts, flow, uses } = classify([blk]);
    const windows = escapeWindows([blk], uses, flow, facts, ARMV4T_AGBCC);
    return chooseFrameModel({
      oneObject: undefined,
      uses,
      windows,
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      fail,
    });
  };

  test('offers the one-object answer where every writer is a callee it holds', () => {
    expect(modelOf('g').onOffer).toBe(true);
  });

  // `gp = buf; g(buf);` — the whole-area argument the untyped object is sized by holds the store
  // beside the call, so the one object holds it too
  test('offers the one-object answer where an address stored to memory is also handed to a callee', () => {
    expect(modelOf('g', { stored: true }).onOffer).toBe(true);
  });

  test('refuses a shape where it stands, naming the writer, when an address is only stored to memory', () => {
    const model = modelOf('g', { stored: true, passed: false });
    expect(model.onOffer).toBe(false);
    expect(() => model.shapeRefused('two widths')).toThrow(
      "cannot lift 'f': address-taken stack local — two widths — and the one object cannot hold every writer: " +
        'the captured address at [sp,#0): the address is published rather than passed as an argument',
    );
  });

  test('refuses a shape where it stands when a callee at argument 0 says nothing of its return', () => {
    const model = modelOf('k');
    expect(model.onOffer).toBe(false);
    expect(() => model.shapeRefused('two widths')).toThrow('two widths — and the one object cannot hold every writer');
  });

  // …and where nothing reaches without bound the answer is never on offer, so no writer is named
  test('refuses a shape with its own reason alone where no escape reaches without bound', () => {
    const blk = published(2, 0x8100);
    const { fail, facts, flow, uses } = classify([blk]);
    const windows = escapeWindows([blk], uses, flow, facts, ARMV4T_AGBCC);
    const model = chooseFrameModel({
      oneObject: undefined,
      uses,
      windows,
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      fail,
    });
    expect(model.onOffer).toBe(false);
    expect(() => model.shapeRefused('two widths')).toThrow(/two widths$/);
  });
});

describe('objectShapes', () => {
  test('types a scalar by the one width its accesses agree on', () => {
    const v = value();
    const a = laddr(4);
    const blk: Block = { params: [v], ops: [a, store(a.results[0], v, 0, 2), call('g', a.results[0]), ret()] };
    expect(shape([blk], []).shapes.extent.get(4)).toEqual({ width: 2, count: 1 });
  });

  test('sizes a buffer only a callee fills by the declared range', () => {
    const a = laddr(0);
    const blk: Block = { params: [], ops: [a, call('g', a.results[0]), ret()] };
    expect(shape([blk], [], { from: 0, to: 16 }).shapes.extent.get(0)).toEqual({ width: 1, count: 16 });
  });

  // [sp,#0..#0xc] are a licensed outgoing block's argument words, keyed as slots, and the
  // declared range starts above them
  test('sizes a buffer above the outgoing block by the declared range', () => {
    const a = laddr(0x10);
    const blk: Block = { params: [], ops: [a, call('g', a.results[0]), ret()] };
    const { shapes } = shape([blk], [0, 4, 8, 0xc], { from: 0, to: 0x18 }, { from: 0x10, to: 0x18 });
    expect(shapes.extent.get(0x10)).toEqual({ width: 1, count: 8 });
  });

  test('sets a buffer above the outgoing block over a slot in the declared range aside for the last refusal', () => {
    const a = laddr(0x10);
    const blk: Block = { params: [], ops: [a, call('g', a.results[0]), ret()] };
    const { shapes } = shape([blk], [0, 4, 8, 0xc, 0x14], { from: 0, to: 0x18 }, { from: 0x10, to: 0x18 });
    expect(shapes.overSlot).toEqual([[0x10, 8]]);
  });

  test('sets an object over a slot aside for the last refusal', () => {
    const v = value();
    const a = laddr(4);
    const blk: Block = { params: [v], ops: [a, store(a.results[0], v, 0, 4), call('g', a.results[0]), ret()] };
    expect(shape([blk], [4]).shapes.overSlot).toEqual([[4, 4]]);
  });

  // `u8 sp[4]; u32 sp4; h(x, sp, &sp4);` — neither capture is accessed, and neither is the whole area
  test('asks for the one object rather than sizing each of two captures by the whole area', () => {
    const x = value();
    const a = laddr(0);
    const b = laddr(4);
    const blk: Block = { params: [x], ops: [a, b, call('h', x, a.results[0], b.results[0]), ret()] };
    const { model, shapes } = shape([blk], []);
    expect(model.refused).toBe(true);
    expect(shapes.extent.size).toBe(0);
  });

  // `k` takes the address at argument 0 with nothing said of its return: not a writer the one
  // object holds
  test('refuses two widths where the one-object answer is not on offer', () => {
    const v = value();
    const a = laddr(0);
    const blk: Block = {
      params: [v],
      ops: [a, store(a.results[0], v, 0, 2), load(a.results[0], 0, 4), call('k', a.results[0]), ret()],
    };
    expect(() => shape([blk], [])).toThrow('disagree on width (2 vs 4)');
  });
});

describe('frameEscapes', () => {
  test('reads a writer escape as reaching the whole frame, and the first slot above the object', () => {
    const v = value();
    const a = laddr(0);
    const blk: Block = { params: [v], ops: [a, store(a.results[0], v, 0, 4), call('g', a.results[0]), ret()] };
    const { uses, windows, shapes, usedSlotOffsets } = shape([blk], [4]);
    const range = { from: 0, to: 8 };
    const escapes = frameEscapes({
      irBlocks: [blk],
      uses,
      windows,
      shapes,
      owned: range,
      declared: range,
      usedSlotOffsets,
    });
    expect(escapes).toEqual([
      {
        off: 0,
        lo: -Infinity,
        hi: Infinity,
        writes: true,
        how: 'is passed to a callee',
        objectReached: undefined,
        slotReached: { slot: 4, above: true },
        undefReached: undefined,
        unaccountedWord: undefined,
      },
    ]);
  });
});

// A relift's routing of a local-area word against the bytes kept as one object.
describe('keptInRelift', () => {
  test('a relift lifts a word outside the kept bytes as a slot, and refuses one across their edge', () => {
    const at = () => 'the access';
    expect(keptInRelift({ from: 8, to: 40 }, 8, 4, at, 'f')).toBe(true);
    expect(keptInRelift({ from: 8, to: 40 }, 40, 4, at, 'f')).toBe(false);
    expect(keptInRelift({ from: 8, to: 40 }, 4, 4, at, 'f')).toBe(false);
    expect(() => keptInRelift({ from: 8, to: 40 }, 38, 4, at, 'f')).toThrow(
      'the access reaches across an edge of the bytes [sp,#8) to [sp,#40) kept as one object',
    );
  });
});

// The first audit's answer where it asks for the one object: which bytes it asks for.
describe('reliftRange', () => {
  // `u8 a[4], b[4]; memcpy(a, s, 4); memcpy(b, t, nB); return a[3] + b[1];` in a `to`-byte area,
  // with `slots` the words the slot model keyed. `b` is: copied 4 bytes (`copy`), copied `wide`
  // bytes (8, so the copy reaches [sp,#8)), handed to a callee nothing bounds instead (`hand`),
  // copied and then handed (`copy+hand`), or only read (`read`)
  type B = 'copy' | 'wide' | 'hand' | 'copy+hand' | 'read';
  const asked = (to: number, slots: number[], b: B = 'copy', target: TargetDescription = ARMV4T_AGBCC) => {
    const [s, t] = [value(), value()];
    const [a, bo, k, k8] = [laddr(0), laddr(4), konst(4), konst(8)];
    const ops = [a, bo, k, k8, call('memcpy', a.results[0], s, k.results[0])];
    if (b === 'copy' || b === 'copy+hand') {
      ops.push(call('memcpy', bo.results[0], t, k.results[0]));
    }
    if (b === 'wide') {
      ops.push(call('memcpy', bo.results[0], t, k8.results[0]));
    }
    if (b === 'hand' || b === 'copy+hand') {
      ops.push(call('g', bo.results[0]));
    }
    ops.push(load(a.results[0], 3, 1), load(bo.results[0], 1, 1), ret());
    return auditFrameObjects({
      name: 'f',
      irBlocks: [{ params: [s, t], ops }],
      ownedLocals: { from: 0, to },
      declaredLocals: { from: 0, to },
      usedSlotOffsets: new Set(slots),
      capturedObjectIsTheWholeFrame: false,
      movedCaptures: new Set(),
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      symbols: undefined,
      target,
    });
  };

  test('hands a spill slot past every copy back to the slot model', () => {
    expect(asked(12, [8])).toEqual({ oneObject: { from: 0, to: 8 } });
    // …and the word nothing touches between it and the arrays
    expect(asked(16, [12])).toEqual({ oneObject: { from: 0, to: 8 } });
  });

  // `g` may write the slot word through the address it was handed
  test('keeps every word where an escape no literal count bounds may reach it', () => {
    expect(asked(12, [8], 'copy+hand')).toEqual({ oneObject: { from: 0, to: 12 } });
  });

  test('keeps a word a bounded copy reaches', () => {
    expect(asked(12, [8], 'wide')).toEqual({ oneObject: { from: 0, to: 12 } });
  });

  // one copy fills nothing a split could use, and PPC_MWCC splits nothing (no
  // `addressTakenArrayOrder`): handing the word back would only drop a stored-only member's store
  test('keeps every word where no split could follow', () => {
    expect(asked(12, [8], 'read')).toEqual({ oneObject: { from: 0, to: 12 } });
    expect(asked(12, [8], 'copy', PPC_MWCC)).toEqual({ oneObject: { from: 0, to: 12 } });
  });

  // a word nothing touches, with no scalar beyond it, is the arrays' own
  test('keeps a word nothing touches where no scalar lies past it', () => {
    expect(asked(12, [])).toEqual({ oneObject: { from: 0, to: 12 } });
  });
});

// The second audit, which judges the bytes a first one asked to keep as one object.
describe('keepAsOneObject', () => {
  const kept = (blk: Block, target: TargetDescription = ARMV4T_AGBCC, to = 8) =>
    auditFrameObjects({
      name: 'f',
      irBlocks: [blk],
      ownedLocals: { from: 0, to },
      declaredLocals: { from: 0, to },
      usedSlotOffsets: new Set(),
      capturedObjectIsTheWholeFrame: false,
      movedCaptures: new Set(),
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      symbols: undefined,
      target,
      oneObject: { from: 0, to },
    });
  // `u8 sp[4]; u32 sp4; h(x, sp, &sp4); return sp[0];` — two out-parameters of one callee, at
  // arguments 1 and 2, with `callee` taking the first at argument 0 instead when given
  const outParams = (callee?: string): Block => {
    const x = value();
    const a = laddr(0);
    const b = laddr(4);
    const args = callee === undefined ? [x, a.results[0], b.results[0]] : [a.results[0], b.results[0]];
    return { params: [x], ops: [a, b, call(callee ?? 'h', ...args), load(a.results[0], 0, 1), ret()] };
  };

  test('keeps two addresses a callee may write through as one byte array', () => {
    const blk = outParams();
    expect(kept(blk)).toEqual({ policy: 'one-object', sinks: [] });
    const [object] = blk.ops;
    expect(object.attrs).toMatchObject({ off: 0, width: 1, signed: false, count: 8 });
    expect(blk.ops.find((op) => op.opcode === 'call')!.operands[1]).toBe(object.results[0]);
  });

  test('refuses a writer whose address is only stored to memory', () => {
    const p = value();
    const a = laddr(0);
    const blk: Block = { params: [p], ops: [a, store(p, a.results[0], 0, 4), call('h', p), ret()] };
    expect(() => kept(blk)).toThrow(
      'the captured address at [sp,#0): the address is published rather than passed as an argument',
    );
  });

  // `gp = sp; h(x, sp, &sp4);` — stored to memory and handed to the callee, which is held
  test('keeps an address stored to memory that a callee is also handed', () => {
    const blk = outParams();
    const p = value();
    blk.params.push(p);
    blk.ops.splice(2, 0, store(p, blk.ops[0].results[0], 0, 4));
    expect(kept(blk)).toEqual({ policy: 'one-object', sinks: [] });
    expect(blk.ops[0].attrs).toMatchObject({ count: 8 });
    expect(blk.ops[0].attrs.volatile).toBeUndefined();
  });

  test('refuses an address a callee takes at argument 0 with nothing said of what it returns', () => {
    expect(() => kept(outParams('k'))).toThrow('`k` takes it at argument 0 and nothing says what that callee returns');
  });

  test('refuses the storage a callee returns its struct through', () => {
    const a = laddr(0);
    const s = mkValue(T.struct('S8', [], 8));
    const sret = mkOp('call', { operands: [a.results[0]], results: [s], attrs: { target: 'mk', sret: true } });
    expect(() => kept({ params: [], ops: [a, sret, ret()] })).toThrow('is where `mk` returns its struct');
  });

  // `u8 a[4], b[4]; memcpy(a, s, 4); memcpy(b, t, 4); return a[3] + b[1];` with each part's copy
  // `n` bytes long, and `extra` the uses added after the copies
  const copies = (
    n: [number, number],
    extra: (a: Value, b: Value, i: Value) => Op[] = (a, b) => [load(a, 3, 1), load(b, 1, 1)],
  ) => {
    const [s, t, i] = [value(), value(), value()];
    const a = laddr(0);
    const b = laddr(4);
    const [na, nb] = [konst(n[0]), konst(n[1])];
    const ops = [a, b, na, nb, call('memcpy', a.results[0], s, na.results[0])];
    ops.push(call('memcpy', b.results[0], t, nb.results[0]), ...extra(a.results[0], b.results[0], i), ret());
    return { params: [s, t, i], ops };
  };
  const objectsOf = (blk: Block) =>
    blk.ops.filter((op) => op.opcode === 'laddr').map((op) => [op.attrs.off, op.attrs.count]);

  test('splits the one object where literal-count copies and fixed accesses prove two', () => {
    const blk = copies([4, 4]);
    expect(kept(blk)).toEqual({ policy: 'one-object', sinks: [] });
    expect(objectsOf(blk)).toEqual([
      [0, 4],
      [4, 4],
    ]);
    const [a, b] = blk.ops;
    const loads = blk.ops.filter((op) => op.opcode === 'load');
    expect(loads.map((op) => [op.operands[0], op.attrs.off])).toEqual([
      [a.results[0], 3],
      [b.results[0], 1],
    ]);
    const calls = blk.ops.filter((op) => op.opcode === 'call');
    expect(calls.map((op) => op.operands[0])).toEqual([a.results[0], b.results[0]]);
  });

  // `x[(i & mask) + by]` read through the lower (`a`) or the upper (`b`) copy's address, with the
  // other copy read at a fixed offset
  const masked =
    (into: 'a' | 'b', mask: number, by: number) =>
    (a: Value, b: Value, i: Value): Op[] => {
      const [m, k] = [konst(mask), konst(by)];
      const and = mkOp('and', { operands: [i, m.results[0]], results: [value()] });
      const plus = mkOp('add', { operands: [and.results[0], k.results[0]], results: [value()] });
      const at = mkOp('add', { operands: [into === 'a' ? a : b, plus.results[0]], results: [value()] });
      const other = into === 'a' ? load(b, 1, 1) : load(a, 3, 1);
      return [m, k, and, plus, at, load(at.results[0], 0, 1), other];
    };

  // `u8 a[4], b[4]; memcpy(a, s, 4); memcpy(b, t, 4); return a[i & 3] + b[1];` — the index holds
  // 0..3 (ir/bits.ts `stridedRange`), so it reaches the lower copy's bytes and no other
  test('splits the one object where a runtime index provably stays inside one copy', () => {
    const lower = copies([4, 4], masked('a', 3, 0));
    expect(kept(lower)).toEqual({ policy: 'one-object', sinks: [] });
    expect(objectsOf(lower)).toEqual([
      [0, 4],
      [4, 4],
    ]);
    const [a] = lower.ops;
    const indexed = lower.ops.find((op) => op.opcode === 'add' && op.operands.includes(a.results[0]))!;
    expect(lower.ops.find((op) => op.opcode === 'load' && op.operands[0] === indexed.results[0])).toBeDefined();
    // …and based at the upper copy, `b[(i & 1) + 2]` reaches [6, 8)
    const upper = copies([4, 4], masked('b', 1, 2));
    expect(objectsOf(withKept(upper))).toEqual([
      [0, 4],
      [4, 4],
    ]);
  });

  test('keeps one object where a use proves no boundary between two addresses', () => {
    // a copy over both parts, then a read through the second address
    expect(objectsOf(withKept(copies([8, 4])))).toEqual([[0, 8]]);
    // the copies chain: the first one's last two bytes are the second's first two
    expect(objectsOf(withKept(copies([6, 4])))).toEqual([[0, 8]]);
    // a runtime index into the lower part may reach the upper one, even based at the lower copy's
    // own destination: declared apart, the recompile may keep a word of `b` in a register across
    // `((s32 *)a)[i] = v` (gcc 2.7.2 does)
    const indexed = copies([4, 4], (a, b, i) => {
      const at = mkOp('add', { operands: [a, i], results: [value()] });
      return [at, load(at.results[0], 0, 1), load(b, 1, 1)];
    });
    expect(objectsOf(withKept(indexed))).toEqual([[0, 8]]);
    // …and so may a masked index whose range crosses into it: `a[(i & 3) + 2]` reaches [2, 6),
    // and `a[i & 7]` [0, 8)
    expect(objectsOf(withKept(copies([4, 4], masked('a', 3, 2))))).toEqual([[0, 8]]);
    expect(objectsOf(withKept(copies([4, 4], masked('a', 7, 0))))).toEqual([[0, 8]]);
    // …and based in the middle of it
    const midIndexed = copies([4, 4], (a, b, i) => {
      const mid = laddr(2);
      const at = mkOp('add', { operands: [mid.results[0], i], results: [value()] });
      return [mid, at, load(at.results[0], 0, 1), load(a, 3, 1), load(b, 1, 1)];
    });
    expect(objectsOf(withKept(midIndexed))).toEqual([[0, 8]]);
    // the upper part handed to a callee nothing bounds
    expect(objectsOf(withKept(copies([4, 4], (a, b) => [load(a, 3, 1), call('g', b)])))).toEqual([[0, 8]]);
    // a byte no use names: [6, 8) is touched by nothing
    expect(objectsOf(withKept(copies([4, 2])))).toEqual([[0, 8]]);
    // a read through the lower address that lands in the upper part
    expect(objectsOf(withKept(copies([4, 4], (a) => [load(a, 5, 1)])))).toEqual([[0, 8]]);
    // the destination the first copy returns, read past its count: `p = memcpy(a, s, 4); p[5]`
    const returned = copies([4, 4]);
    const first = returned.ops.find((op) => op.opcode === 'call')!;
    first.results = [value()];
    returned.ops.splice(-1, 0, load(first.results[0], 5, 1));
    expect(objectsOf(withKept(returned))).toEqual([[0, 8]]);
    // words stored side by side, each through an address of its own, and no copy starting at
    // either: the one-object relift's spill of a struct passed by value
    const [a, b, v] = [laddr(0), laddr(4), value()];
    const words: Block = {
      params: [v],
      ops: [a, b, store(a.results[0], v, 0, 4), store(b.results[0], v, 0, 4), load(a.results[0], 1, 1), ret()],
    };
    expect(objectsOf(withKept(words))).toEqual([[0, 8]]);
  });

  // the parts are declared in the order the compiler places address-taken arrays against their
  // declarations, and not split at all on a compiler whose order is not known
  test('declares the parts in the target order, and keeps one object where the order is unknown', () => {
    const order = (o: 'descending' | undefined) => ({
      ...ARMV4T_AGBCC,
      compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, addressTakenArrayOrder: o },
    });
    const descending = copies([4, 4]);
    kept(descending, order('descending'));
    expect(objectsOf(descending)).toEqual([
      [4, 4],
      [0, 4],
    ]);
    const unknown = copies([4, 4]);
    kept(unknown, order(undefined));
    expect(objectsOf(unknown)).toEqual([[0, 8]]);
  });

  // `at` bytes stored at sp+0 and read back, then a copy of `n` bytes to sp+`at` read at its [1]
  const below = (at: number, n: number): Block => {
    const [x, s] = [value(), value()];
    const [a, b, k] = [laddr(0), laddr(at), konst(n)];
    const ops = [a, b, k, store(a.results[0], x, 0, at)];
    ops.push(call('memcpy', b.results[0], s, k.results[0]), load(a.results[0], 0, 1), load(b.results[0], 1, 1), ret());
    return { params: [x, s], ops };
  };
  // a copy of `at` bytes to sp+0 and one of `n` bytes to sp+`at`, read at [0] and [1]
  const pair = (at: number, n: number): Block => {
    const [s, t] = [value(), value()];
    const [a, b, ka, kb] = [laddr(0), laddr(at), konst(at), konst(n)];
    const ops = [a, b, ka, kb, call('memcpy', a.results[0], s, ka.results[0])];
    ops.push(call('memcpy', b.results[0], t, kb.results[0]), load(a.results[0], 0, 1), load(b.results[0], 1, 1), ret());
    return { params: [s, t], ops };
  };

  test('keeps one object where a part would be one byte or start off a word boundary', () => {
    // `struct { u8 n; u8 name[7]; } s; memcpy(&s, src, 1); memcpy(s.name, src2, 7)`: declared
    // alone, the one-byte part is a `u8` scalar agbcc keeps in a register (and verify refuses the stamp)
    expect(objectsOf(withKept(pair(1, 7)))).toEqual([[0, 8]]);
    // `struct { u16 n; u8 name[6]; }`: agbcc would place a separate `u8 name[6]` at sp+4
    expect(objectsOf(withKept(pair(2, 6)))).toEqual([[0, 8]]);
    // …and at a word boundary the split stands
    expect(objectsOf(withKept(pair(4, 4)))).toEqual([
      [0, 4],
      [4, 4],
    ]);
  });

  // gcc 2.7.2 on MIPS starts every address-taken array at a multiple of 8: `u8 a[4]` and `u8 b[12]`
  // are at sp+16 and sp+24, so a copy to sp+4 is the middle of one array there, not a second one
  test("splits only at the target's array alignment, and not at all where it is unknown", () => {
    const aligned = (n: 8 | undefined) => ({
      ...ARMV4T_AGBCC,
      compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, addressTakenArrayAlignment: n },
    });
    const off8 = pair(4, 4);
    kept(off8, aligned(8));
    expect(objectsOf(off8)).toEqual([[0, 8]]);
    const at8 = pair(8, 8);
    kept(at8, aligned(8), 16);
    expect(objectsOf(at8)).toEqual([
      [0, 8],
      [8, 8],
    ]);
    const unknown = pair(8, 8);
    kept(unknown, aligned(undefined), 16);
    expect(objectsOf(unknown)).toEqual([[0, 16]]);
  });

  // `u8 buf[8]; buf[0..3] = x; memcpy(&buf[4], s, 4)`: a copy into the middle of one array, below
  // which only stores lie, proves no second object — declared as two, agbcc's recompile reads
  // `buf[5]` through the base it holds for the copy where the target re-formed sp+5
  test('keeps one object where the lowest part starts at no copy', () => {
    expect(objectsOf(withKept(below(4, 4)))).toEqual([[0, 8]]);
    expect(objectsOf(withKept(below(1, 7)))).toEqual([[0, 8]]);
  });

  // `u32 w[4]; w[0..3] = …; memcpy(g1, w, 8); memcpy(g2, &w[2], 8)`: two copies reading OUT of
  // one array start no object — declared as two, agbcc's recompile holds the upper half's base in
  // a saved register where the target re-formed sp+8 for each store
  test('keeps one object where the parts start only at copies reading out of it', () => {
    const [x, g1, g2] = [value(), value(), value()];
    const [a, b, k] = [laddr(0), laddr(8), konst(8)];
    const ops = [a, b, k, store(a.results[0], x, 0, 4), store(a.results[0], x, 4, 4), store(b.results[0], x, 0, 4)];
    ops.push(store(b.results[0], x, 4, 4), call('memcpy', g1, a.results[0], k.results[0]));
    ops.push(call('memcpy', g2, b.results[0], k.results[0]), ret());
    const blk = { params: [x, g1, g2], ops };
    kept(blk, ARMV4T_AGBCC, 16);
    expect(objectsOf(blk)).toEqual([[0, 16]]);
  });
  const withKept = (blk: Block): Block => {
    kept(blk);
    return blk;
  };
  // `u16 a[2]; u32 b; … return ((u16 *)a)[i & mask] + b;` — a 2-byte index beside a 4-byte read
  // of the other copy: two widths meet only at a byte the index may reach
  test('asks the width rule of a bounded index only at the bytes it may reach', () => {
    const halves = (mask: number) =>
      copies([4, 4], (a, b, i) => {
        const [m, one] = [konst(mask), konst(1)];
        const and = mkOp('and', { operands: [i, m.results[0]], results: [value()] });
        const sh = mkOp('shl', { operands: [and.results[0], one.results[0]], results: [value()] });
        const at = mkOp('add', { operands: [a, sh.results[0]], results: [value()] });
        return [m, one, and, sh, at, load(at.results[0], 0, 2), load(b, 0, 4)];
      });
    // `i & 1` reaches [0, 4), the lower copy alone
    expect(kept(halves(1))).toEqual({ policy: 'one-object', sinks: [] });
    // `i & 3` reaches [0, 8), the word at 4 included
    expect(() => kept(halves(3))).toThrow(
      'the byte at [sp,#4] of the bytes [sp,#0) to [sp,#8) kept as one object is accessed 4 bytes wide and by a runtime index 2 bytes wide',
    );
  });
});

// A frame address reload spilled into a word of the one object it points into, and read back
// (frame-objects.ts `SelfHeldSlot`): agbcc's `mov r1, sp / adds r1, #4 / str r1, [sp,#16]` …
// `ldr r0, [sp,#16] / strh r2, [r0]`, the `&x` of a helper inlined into a loop that needs every
// register, and KMC gcc 2.7.2's `addu $8,$sp,40 / sw $8,244($sp)` … `lw $8,244($sp)`.
describe('a capture spilled into the one object', () => {
  const kept = (blk: Block, spillGates = SELF_HELD_SLOT_GATES) =>
    auditFrameObjects({
      name: 'f',
      irBlocks: [blk],
      ownedLocals: { from: 0, to: 24 },
      declaredLocals: { from: 0, to: 24 },
      usedSlotOffsets: new Set(),
      capturedObjectIsTheWholeFrame: false,
      movedCaptures: new Set(),
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      symbols: undefined,
      target: ARMV4T_AGBCC,
      spillGates,
      oneObject: { from: 0, to: 24 },
    });
  // `u8 a[16]` at 0 and the address of its element 4 spilled to [sp,#16]: the store, then
  // `writer(i, v, a)` (what else touches the frame), the reload, and `use(reload, i, v)`
  const spilled = (
    use: (r: Value, i: Value, v: Value) => Op[],
    writer: (i: Value, v: Value, a: Value) => Op[] = () => [],
  ): Block => {
    const [i, v] = [value(), value()];
    const [a, c, s1, s2] = [laddr(0), laddr(4), laddr(16), laddr(16)];
    const reload = load(s2.results[0], 0, 4);
    const ops = [a, c, s1, s2, store(s1.results[0], c.results[0], 0, 4), ...writer(i, v, a.results[0]), reload];
    ops.push(...use(reload.results[0], i, v), load(a.results[0], 0, 1), ret());
    return { params: [i, v], ops };
  };
  const halfThrough = (r: Value, _i: Value, v: Value): Op[] => [store(r, v, 0, 2)];
  const byteIndexed = (r: Value, i: Value, v: Value): Op[] => {
    const at = mkOp('add', { operands: [r, i], results: [value()] });
    return [at, store(at.results[0], v, 0, 1)];
  };
  // `a[i] = v` with nothing bounding `i`: it may land on the slot
  const indexWriter = (i: Value, v: Value, a: Value): Op[] => {
    const at = mkOp('add', { operands: [a, i], results: [value()] });
    return [at, store(at.results[0], v, 0, 1)];
  };
  const published = 'the captured address at [sp,#4): the address is published rather than passed as an argument';

  test('reads a reload of a slot only the capture is stored to as the capture', () => {
    const blk = spilled(halfThrough);
    expect(kept(blk)).toEqual({ policy: 'one-object', sinks: [] });
    // nothing is forwarded: the halfword store still goes through the reloaded word
    const reload = blk.ops.find((op) => op.opcode === 'load' && op.attrs.width === 4)!;
    const half = blk.ops.find((op) => op.opcode === 'store' && op.attrs.width === 2)!;
    expect(half.operands[0]).toBe(reload.results[0]);
    // no writer holds the address and no loop holds a store, so nothing is qualified
    expect(blk.ops.filter((op) => op.attrs.volatile === true)).toEqual([]);
  });

  // `for (;;) { … ((s32 *)sp0)[k] = n + 1; … }` round a poll: a store each time round, which the
  // loop pass may keep in a register where the loop makes no call (contracts.ts `sunkPollStore`)
  test('qualifies the stores of a loop that makes no call, and nothing else', () => {
    const looped = (callInLoop: boolean): Block[] => {
      const blk = spilled((r, i, v) => [...halfThrough(r, i, v), load(r, 0, 2)]);
      const tail = blk.ops.splice(blk.ops.length - 1);
      const c = value();
      const body: Block = { params: [], ops: [] };
      const exit: Block = { params: [], ops: tail };
      const [s, one] = [laddr(20), konst(1)];
      const n = load(s.results[0], 0, 4);
      const next = mkOp('add', { operands: [n.results[0], one.results[0]], results: [value()] });
      body.ops = [
        s,
        one,
        n,
        next,
        store(s.results[0], next.results[0], 0, 4),
        ...(callInLoop ? [call('use')] : []),
        mkOp('cond_br', {
          operands: [c],
          successors: [
            { block: body, args: [] },
            { block: exit, args: [] },
          ],
        }),
      ];
      const s0 = laddr(20);
      blk.ops.push(
        s0,
        store(s0.results[0], blk.params[0], 0, 4),
        mkOp('br', { successors: [{ block: body, args: [] }] }),
      );
      return [{ ...blk, params: [...blk.params, c] }, body, exit];
    };
    const audit = (blocks: Block[], target: TargetDescription = ARMV4T_AGBCC) =>
      auditFrameObjects({
        name: 'f',
        irBlocks: blocks,
        ownedLocals: { from: 0, to: 24 },
        declaredLocals: { from: 0, to: 24 },
        usedSlotOffsets: new Set(),
        capturedObjectIsTheWholeFrame: false,
        movedCaptures: new Set(),
        returnsWithoutHiddenPointer: declaresNoHiddenPointer,
        symbols: undefined,
        target,
        oneObject: { from: 0, to: 24 },
      });
    const qualified = (blocks: Block[]) =>
      blocks
        .flatMap((b) => b.ops)
        .filter((op) => op.attrs.volatile === true)
        .map((op) => op.attrs.width);
    const plain = looped(false);
    expect(audit(plain)).toEqual({ policy: 'one-object', sinks: [] });
    expect(qualified(plain)).toEqual([4]);
    expect(plain[1].ops.find((op) => op.opcode === 'store')!.attrs.volatile).toBe(true);
    const calling = looped(true);
    expect(audit(calling)).toEqual({ policy: 'one-object', sinks: [] });
    expect(qualified(calling)).toEqual([]);
    // …and only where the loop pass moves such a store at these flags (target.ts
    // `pollStoreMotionAt`), the stores `sunkPollStore` judges: not on a compiler that keeps it in
    // the loop (mwcc), nor at a level that moves no loop-invariant code (`-O0`)
    const behaving = (b: Partial<TargetDescription['compilerBehaviors']>): TargetDescription => ({
      ...ARMV4T_AGBCC,
      compilerBehaviors: { ...ARMV4T_AGBCC.compilerBehaviors, ...b },
    });
    for (const target of [behaving({ pollStoreMotion: undefined }), behaving({ keepsLoopInvariantReads: true })]) {
      const unmoved = looped(false);
      expect(audit(unmoved, target)).toEqual({ policy: 'one-object', sinks: [] });
      expect(qualified(unmoved)).toEqual([]);
    }
  });

  test('reads the reload as the capture under a writer that may reach the slot where only bytes go through it', () => {
    expect(kept(spilled(byteIndexed, indexWriter))).toEqual({ policy: 'one-object', sinks: [] });
  });

  test('a reload of a slot an index may reach is not read as the capture under a wide access', () => {
    expect(() => kept(spilled(halfThrough, indexWriter))).toThrow(published);
    expect(kept(spilled(halfThrough, indexWriter), without(SELF_HELD_SLOT_GATES, 'wide-access-under-writer'))).toEqual({
      policy: 'one-object',
      sinks: [],
    });
    // the object handed to a callee nothing bounds before a halfword store through
    // the reload — the callee may have written the slot
    const sink = (_i: Value, _v: Value, a: Value): Op[] => [call('sink', a)];
    expect(() => kept(spilled(halfThrough, sink))).toThrow(published);
  });

  // `s.p = s.buf; take(&s); while (*(vu8 *)&s.buf[0] == 0) n++;`: `take` may read the capture out
  // of the slot and hand it to an interrupt, so the store still publishes it, and unqualified the
  // poll compiles to a test of a register that never reads the byte again
  test('a slot an escape may reach still publishes its capture, and every access is qualified', () => {
    const byteThrough = (r: Value, _i: Value, v: Value): Op[] => [store(r, v, 0, 1)];
    // `g` is declared `void g(…)`: a callee handed the address that returns nothing through it
    const take = (_i: Value, _v: Value, a: Value): Op[] => [call('g', a)];
    const blk = spilled(byteThrough, take);
    expect(kept(blk)).toEqual({ policy: 'one-object', sinks: [] });
    const accesses = blk.ops.filter((op) => op.opcode === 'store' || (op.opcode === 'load' && op.attrs.width === 1));
    expect(accesses.map((op) => op.attrs.volatile)).toEqual([true, true, true]);
    // …and only an index reaching it holds no address: nothing is qualified
    const indexed = spilled(byteThrough, indexWriter);
    expect(kept(indexed)).toEqual({ policy: 'one-object', sinks: [] });
    expect(indexed.ops.filter((op) => op.attrs.volatile === true)).toEqual([]);
  });

  test('a reload of a slot an index may reach is not read as the capture when it escapes', () => {
    const handed = (r: Value, i: Value, v: Value): Op[] => [...byteIndexed(r, i, v), call('g', r)];
    expect(() => kept(spilled(handed, indexWriter))).toThrow(published);
    expect(kept(spilled(handed, indexWriter), without(SELF_HELD_SLOT_GATES, 'escape-under-writer'))).toEqual({
      policy: 'one-object',
      sinks: [],
    });
  });

  // agbcc spills `b`'s address, hands the reload to `memcpy(b, gS2, 64)` and reads `b[(u8)(k % 64)]`:
  // the index only READS, so it writes no byte of the slot, and the reload is still the capture
  test('an index that only loads is no writer of the slot it may reach', () => {
    const handed = (r: Value, _i: Value, v: Value): Op[] => {
      const n = konst(8);
      return [n, call('memcpy', r, v, n.results[0])];
    };
    const indexReader = (i: Value, _v: Value, a: Value): Op[] => {
      const at = mkOp('add', { operands: [a, i], results: [value()] });
      return [at, load(at.results[0], 0, 1)];
    };
    expect(kept(spilled(handed, indexReader))).toEqual({ policy: 'one-object', sinks: [] });
    // …and the same index storing still is one
    expect(() => kept(spilled(handed, indexWriter))).toThrow(published);
    // …and so is one whose loaded value leaves (`h(((u32 *)a)[i])`): it may read the capture out
    // of the slot and hand it to a callee that keeps it, directly or through arithmetic
    for (const width of [1, 4]) {
      const handsOn =
        (through: boolean) =>
        (i: Value, v: Value, a: Value): Op[] => {
          const at = mkOp('add', { operands: [a, i], results: [value()] });
          const x = load(at.results[0], 0, width);
          const sum = mkOp('add', { operands: [x.results[0], v], results: [value()] });
          return through ? [at, x, sum, call('h', sum.results[0])] : [at, x, call('h', x.results[0])];
        };
      expect(() => kept(spilled(handed, handsOn(false)))).toThrow(published);
      expect(() => kept(spilled(handed, handsOn(true)))).toThrow(published);
      // …and where only bytes go through the reload it is still the capture, published to that
      // callee as to an escape: every access qualified
      const blk = spilled((r, _i, v) => [store(r, v, 0, 1)], handsOn(false));
      expect(kept(blk)).toEqual({ policy: 'one-object', sinks: [] });
      expect(blk.ops.filter((op) => op.opcode === 'store').map((op) => op.attrs.volatile)).toEqual([true, true]);
    }
    // an accumulator agbcc spills to a frame word (`str r7, [sp,#0x84]`) keeps the value here, and
    // its reload carries it on: handed to `h` it leaves, only reloaded it does not
    const spillsOn =
      (handsOn: boolean) =>
      (i: Value, _v: Value, a: Value): Op[] => {
        const at = mkOp('add', { operands: [a, i], results: [value()] });
        const x = load(at.results[0], 0, 1);
        const [w1, w2] = [laddr(20), laddr(20)];
        const back = load(w2.results[0], 0, 4);
        const out = handsOn ? [call('h', back.results[0])] : [];
        return [at, x, w1, w2, store(w1.results[0], x.results[0], 0, 4), back, ...out];
      };
    expect(kept(spilled(handed, spillsOn(false)))).toEqual({ policy: 'one-object', sinks: [] });
    expect(() => kept(spilled(handed, spillsOn(true)))).toThrow(published);
    // …and a struct holding it passed by value (`t.p = ((u32 *)a)[i]; hv(t);`) hands it on too
    const byValue = (i: Value, _v: Value, a: Value): Op[] => {
      const at = mkOp('add', { operands: [a, i], results: [value()] });
      const x = load(at.results[0], 0, 4);
      const st = T.struct('P', [{ off: 0, type: T.u(32), name: 'p' }], 4);
      const w1 = laddr(20);
      const w2 = mkOp('laddr', { results: [mkValue(T.ptr(st))], attrs: { off: 20 } });
      const hv = mkOp('call', {
        operands: [w2.results[0]],
        results: [value()],
        attrs: { target: 'hv', byValue: [0, 0] },
      });
      return [at, x, w1, w2, store(w1.results[0], x.results[0], 0, 4), hv];
    };
    expect(() => kept(spilled(handed, byValue))).toThrow(published);
  });

  // a byte stored into the slot before the reload: the reload is no longer the capture, and read as
  // it the halfword store through it is booked to bytes it does not write
  test('a spill slot another access touches keeps its store a publication', () => {
    const byteOfSlot = (_i: Value, v: Value): Op[] => {
      const s = laddr(16);
      return [s, store(s.results[0], v, 1, 1)];
    };
    expect(() => kept(spilled(halfThrough, byteOfSlot))).toThrow(published);
    expect(kept(spilled(halfThrough, byteOfSlot), without(SELF_HELD_SLOT_GATES, 'other-access-at-slot'))).toEqual({
      policy: 'one-object',
      sinks: [],
    });
    // …and a halfword read of it
    const halfOfSlot = (r: Value, i: Value, v: Value): Op[] => {
      const s = laddr(16);
      return [...halfThrough(r, i, v), s, load(s.results[0], 0, 2)];
    };
    expect(() => kept(spilled(halfOfSlot))).toThrow(published);
  });

  // the spill store moved past the reload, so the reload reads what the frame held before
  test('a reload no spill store reaches first keeps the store a publication', () => {
    const late = (): Block => {
      const blk = spilled(halfThrough);
      const spill = blk.ops.find((op) => op.opcode === 'store' && op.attrs.width === 4)!;
      const ops = blk.ops.filter((op) => op !== spill);
      ops.splice(ops.length - 1, 0, spill);
      return { ...blk, ops };
    };
    expect(() => kept(late())).toThrow(published);
    expect(kept(late(), without(SELF_HELD_SLOT_GATES, 'reload-before-store'))).toEqual({
      policy: 'one-object',
      sinks: [],
    });
  });

  test('keeps the publication where a second capture is stored to the slot', () => {
    const other = (r: Value, i: Value, v: Value): Op[] => {
      const [s, c] = [laddr(16), laddr(8)];
      return [...halfThrough(r, i, v), s, c, store(s.results[0], c.results[0], 0, 4)];
    };
    expect(() => kept(spilled(other))).toThrow('the address is published rather than passed as an argument');
  });
});

// agbcc spills a `u16` with `str` and, Thumb having no sp-relative halfword load, reads it back
// with `mov rX, sp / ldrh rY, [rX,#k]`: two widths at one byte of the one object, beside a runtime
// index, which no union view is spelled for (frame-objects.ts `narrowReadsOfWords`).
describe('a narrow read of a word in the one object', () => {
  const kept = (blk: Block | Block[], target: TargetDescription = ARMV4T_AGBCC, to = 8) =>
    auditFrameObjects({
      name: 'f',
      irBlocks: Array.isArray(blk) ? blk : [blk],
      ownedLocals: { from: 0, to },
      declaredLocals: { from: 0, to },
      usedSlotOffsets: new Set(),
      capturedObjectIsTheWholeFrame: false,
      movedCaptures: new Set(),
      returnsWithoutHiddenPointer: declaresNoHiddenPointer,
      symbols: undefined,
      target,
      oneObject: { from: 0, to },
    });
  // `u8 a[4]` read at a runtime index, and the word at 4 accessed as `word` then as `narrow`, each
  // an `[op, width, displacement]`
  const spill = (word: ['load' | 'store', number], narrow: ['load' | 'store', number, number]): Block => {
    const [i, v] = [value(), value()];
    const [a, w1, w2] = [laddr(0), laddr(4), laddr(4)];
    const at = mkOp('add', { operands: [a.results[0], i], results: [value()] });
    const access = (to: Value, [kind, width, off]: ['load' | 'store', number, number]): Op =>
      kind === 'load' ? load(to, off, width) : store(to, v, off, width);
    const ops = [a, w1, w2, at, load(at.results[0], 0, 1), store(w1.results[0], v, 0, 4)];
    ops.push(access(w1.results[0], [word[0], 4, word[1]]), access(w2.results[0], narrow), ret());
    return { params: [i, v], ops };
  };
  const twoWidths = 'is accessed 4 and 2 bytes wide';

  // …where no union is spelled: in 10 bytes, which no view of words tiles
  test('reads a halfword load of a word low half as the word, narrowed', () => {
    const blk = spill(['load', 0], ['load', 2, 0]);
    expect(kept(blk, ARMV4T_AGBCC, 10)).toEqual({ policy: 'one-object', sinks: [] });
    const loads = blk.ops.filter((op) => op.opcode === 'load');
    expect(loads.map((op) => [op.attrs.off, op.attrs.width])).toEqual([
      [0, 1],
      [4, 4],
      [4, 4],
    ]);
    const narrowed = blk.ops[blk.ops.indexOf(loads[2]) + 1];
    expect(narrowed.opcode).toBe('zext');
    expect(narrowed.operands[0]).toBe(loads[2].results[0]);
    expect(narrowed.attrs.width).toBe(16);
  });

  // …and where a union is spelled it is the spelling, a low half included, beside a byte index as
  // without one; the word stays two widths, the views of one union, the byte index a subscript of
  // its byte view
  test('leaves the low half, the high half, a narrow store, and the other end of a big-endian word to a union', () => {
    const cases: [Block, TargetDescription][] = [
      [spill(['load', 0], ['load', 2, 0]), ARMV4T_AGBCC],
      [spill(['load', 0], ['load', 2, 2]), ARMV4T_AGBCC],
      [spill(['load', 0], ['store', 2, 0]), ARMV4T_AGBCC],
      [spill(['load', 0], ['load', 2, 0]), MIPS_GCC],
    ];
    for (const [blk, target] of cases) {
      expect(kept(blk, target)).toEqual({ policy: 'one-object', sinks: [] });
      expect(blk.ops[0].attrs.views).toEqual([4, 2, 1]);
      expect(blk.ops.some((op) => op.opcode === 'zext')).toBe(false);
    }
  });

  test('keeps the refusal beside a halfword index, which no view is spelled for', () => {
    const blk = spill(['load', 0], ['load', 2, 2]);
    const index = blk.ops.find((op) => op.opcode === 'load' && op.attrs.width === 1)!;
    index.attrs = { ...index.attrs, width: 2 };
    expect(() => kept(blk)).toThrow(twoWidths);
  });

  // `u16 *p = c ? &u.h : &gHalf; ... *p`: the halfword is read through a phi that holds the word
  // on one path and a pointer from outside the frame on the other, where read as a word it would
  // read two bytes the machine never touches, at a type gHalf's own stores do not alias — so it is
  // never narrowed, and stays a halfword read through the pointer beside the union's views
  test('never narrows a low-half load through a phi that may hold a pointer from outside the frame', () => {
    const through = (fromOutside: boolean): Block[] => {
      const [i, v, c, g, p] = [value(), value(), value(), value(), value()];
      const [a, w1, w2] = [laddr(0), laddr(4), laddr(4)];
      const at = mkOp('add', { operands: [a.results[0], i], results: [value()] });
      const join: Block = { params: [p], ops: [load(p, 0, 2), ret()] };
      const toJoin = (x: Value) => ({ block: join, args: [x] });
      const branch = mkOp('cond_br', {
        operands: [c],
        successors: [toJoin(w2.results[0]), toJoin(fromOutside ? g : w2.results[0])],
      });
      const ops = [a, w1, w2, at, load(at.results[0], 0, 1), store(w1.results[0], v, 0, 4), branch];
      return [{ params: [i, v, c, g], ops }, join];
    };
    const outside = through(true);
    expect(kept(outside)).toEqual({ policy: 'one-object', sinks: [] });
    expect(outside[0].ops[0].attrs.views).toEqual([4, 2, 1]);
    expect(outside[1].ops[0].attrs).toMatchObject({ width: 2 });
    expect(outside.flatMap((b) => b.ops).some((op) => op.opcode === 'zext')).toBe(false);
    expect(kept(through(false))).toEqual({ policy: 'one-object', sinks: [] });
  });

  test('reads the low half of a big-endian word at its highest address', () => {
    const blk = spill(['load', 0], ['load', 2, 2]);
    expect(kept(blk, MIPS_GCC, 10)).toEqual({ policy: 'one-object', sinks: [] });
    const loads = blk.ops.filter((op) => op.opcode === 'load');
    expect(loads.map((op) => [op.attrs.off, op.attrs.width])).toEqual([
      [0, 1],
      [4, 4],
      [4, 4],
    ]);
  });
});
