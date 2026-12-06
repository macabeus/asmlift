// UNIT tests for the shared L2 known-bits analysis (ir/bits.ts) — "how many significant bits can
// this value have". Hand-built ops, no CFG, no pipeline: the end-to-end consequences stay pinned
// by the bitfield-member tests, which consult it through the mask-and-insert fold's truncation
// bound. It is tested here because that is where a wrong answer is CHEAP to see: reached only
// through emitted C, one wrong opcode reads as a wrong address in a row nobody is looking at.
import { describe, expect, test } from 'vitest';

import {
  type BitsCtx,
  type WordCtx,
  constMask,
  constWord,
  demandedBits,
  mayAlwaysHold,
  overwrittenReads,
  possibleBits,
  provableBits,
  storeForwards,
} from '../src/ir/bits';
import { type Block, type Fn, type Op, type Value, mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';

const v = (): Value => mkValue(T.s(32));

const def = (
  defs: Map<Value, Op>,
  opcode: string,
  attrs: Record<string, number | string | boolean>,
  operands: Value[] = [],
): Value => {
  const r = v();
  const op = mkOp(opcode as Parameters<typeof mkOp>[0], { operands, results: [r], attrs });
  defs.set(r, op);
  return r;
};

const ctx = (defs: Map<Value, Op>, over: Partial<BitsCtx> = {}): BitsCtx => ({ defs, ...over });

describe('provableBits — what the instruction itself proves', () => {
  test('a value with no def at all is unbounded', () => {
    expect(provableBits(ctx(new Map()), v())).toBe(32);
  });

  test('a zero-fill shift right by n leaves 32 - n', () => {
    const defs = new Map<Value, Op>();
    expect(provableBits(ctx(defs), def(defs, 'shr_u', { imm: 27 }, [v()]))).toBe(5);
  });

  test('a zero-fill shift right of a bounded operand leaves n fewer of ITS bits, never below 0', () => {
    const defs = new Map<Value, Op>();
    const byte = def(defs, 'load', { width: 1, off: 0, signed: false }, [v()]);
    expect(provableBits(ctx(defs), def(defs, 'shr_u', { imm: 4 }, [byte]))).toBe(4);
    expect(provableBits(ctx(defs), def(defs, 'shr_u', { imm: 9 }, [byte]))).toBe(0);
    // a SIGNED byte carries all 32 bits, so the shift leaves 32 - n as of a word
    const sbyte = def(defs, 'load', { width: 1, off: 0, signed: true }, [v()]);
    expect(provableBits(ctx(defs), def(defs, 'shr_u', { imm: 4 }, [sbyte]))).toBe(28);
  });

  test('an ARITHMETIC shift right proves nothing — it fills from the sign bit', () => {
    const defs = new Map<Value, Op>();
    expect(provableBits(ctx(defs), def(defs, 'shr_s', { imm: 27 }, [v()]))).toBe(32);
  });

  test('an unsigned load leaves its own width', () => {
    const defs = new Map<Value, Op>();
    expect(provableBits(ctx(defs), def(defs, 'load', { width: 1, off: 0, signed: false }, [v()]))).toBe(8);
  });

  test('a SIGN-EXTENDING load of the same width proves nothing', () => {
    const defs = new Map<Value, Op>();
    expect(provableBits(ctx(defs), def(defs, 'load', { width: 1, off: 0, signed: true }, [v()]))).toBe(32);
  });

  test('an `and` with a non-negative constant leaves that constant s top set bit', () => {
    const defs = new Map<Value, Op>();
    const m = def(defs, 'const', { value: 0x1f });
    expect(provableBits(ctx(defs), def(defs, 'and', {}, [v(), m]))).toBe(5);
    expect(provableBits(ctx(defs), def(defs, 'and', { imm: 0xff }, [v()]))).toBe(8);
  });

  test('an `and` with a NEGATIVE mask leaves the top bits set, so it bounds nothing', () => {
    const defs = new Map<Value, Op>();
    const m = def(defs, 'const', { value: -16 });
    expect(provableBits(ctx(defs), def(defs, 'and', {}, [v(), m]))).toBe(32);
  });

  test('a MATERIALIZED mask is a variable at its use, not a literal', () => {
    const defs = new Map<Value, Op>();
    const m = def(defs, 'const', { value: 0x1f });
    const a = def(defs, 'and', {}, [v(), m]);
    expect(provableBits(ctx(defs), a)).toBe(5);
    expect(provableBits(ctx(defs, { materialize: new Set([defs.get(m)!]) }), a)).toBe(32);
  });

  test('a zero extension leaves its width, or fewer when its operand has fewer', () => {
    const defs = new Map<Value, Op>();
    // agbcc's `add r0, #1; lsl r0, #24; lsr r0, #24` on a u8 reads as `zext (a + 1) {width=8}`
    const sum = def(defs, 'add', {}, [v(), v()]);
    expect(provableBits(ctx(defs), def(defs, 'zext', { width: 8 }, [sum]))).toBe(8);
    const nib = def(defs, 'shr_u', { imm: 28 }, [v()]);
    expect(provableBits(ctx(defs), def(defs, 'zext', { width: 16 }, [nib]))).toBe(4);
    // a SIGN extension fills from the sign bit, so it proves nothing
    expect(provableBits(ctx(defs), def(defs, 'sext', { width: 8 }, [sum]))).toBe(32);
  });

  test('an `or` or `xor` leaves the widest of its operands, and a negative constant bounds nothing', () => {
    const defs = new Map<Value, Op>();
    const byte = def(defs, 'load', { width: 1, off: 0, signed: false }, [v()]);
    const nib = def(defs, 'shr_u', { imm: 28 }, [v()]);
    expect(provableBits(ctx(defs), def(defs, 'or', {}, [byte, nib]))).toBe(8);
    expect(provableBits(ctx(defs), def(defs, 'xor', {}, [nib, def(defs, 'const', { value: 0x81 })]))).toBe(8);
    expect(provableBits(ctx(defs), def(defs, 'or', { imm: 0x4000 }, [byte]))).toBe(15);
    expect(provableBits(ctx(defs), def(defs, 'or', {}, [byte, def(defs, 'const', { value: -2 })]))).toBe(32);
    expect(provableBits(ctx(defs), def(defs, 'xor', {}, [byte, v()]))).toBe(32);
  });
});

describe('possibleBits — the bits a value may set', () => {
  test('a value nothing narrows may set all 32', () => {
    const defs = new Map<Value, Op>();
    expect(possibleBits(ctx(defs), v())).toBe(-1);
    expect(possibleBits(ctx(defs), def(defs, 'shr_s', { imm: 8 }, [v()]))).toBe(-1);
  });

  test('an and keeps what every operand may set, an or what any may, and a shift moves it', () => {
    const defs = new Map<Value, Op>();
    const byte1 = def(defs, 'and', {}, [v(), def(defs, 'shl', { imm: 8 }, [def(defs, 'const', { value: 0xff })])]);
    expect(possibleBits(ctx(defs), byte1)).toBe(0xff00);
    expect(possibleBits(ctx(defs), def(defs, 'shr_u', { imm: 8 }, [byte1]))).toBe(0xff);
    expect(possibleBits(ctx(defs), def(defs, 'shl', { imm: 16 }, [byte1]))).toBe(0xff000000 | 0);
    const loaded = def(defs, 'load', { width: 1, off: 0, signed: false }, [v()]);
    expect(possibleBits(ctx(defs), def(defs, 'or', {}, [loaded, def(defs, 'const', { value: 0x100 })]))).toBe(0x1ff);
    expect(possibleBits(ctx(defs), def(defs, 'zext', { width: 8 }, [v()]))).toBe(0xff);
    // a sign-extending load sets the high bits
    const signed = def(defs, 'load', { width: 1, off: 0, signed: true }, [v()]);
    expect(possibleBits(ctx(defs), def(defs, 'shl', { imm: 16 }, [signed]))).toBe(0xffff0000 | 0);
  });

  test('a block parameter may set what any in-edge passes, and all 32 round a loop', () => {
    const defs = new Map<Value, Op>();
    const [flag, carried, entry] = [v(), v(), v()];
    const incoming = new Map<Value, (Value | undefined)[]>([
      [flag, [def(defs, 'const', { value: 0 }), def(defs, 'const', { value: 1 })]],
      [carried, [def(defs, 'const', { value: 1 }), def(defs, 'shl', { imm: 1 }, [carried])]],
      [entry, []],
    ]);
    expect(possibleBits({ defs, incoming }, flag)).toBe(1);
    expect(possibleBits({ defs, incoming }, def(defs, 'shl', { imm: 16 }, [flag]))).toBe(0x10000);
    expect(possibleBits({ defs, incoming }, carried)).toBe(-1);
    // a parameter no edge passes (the function's own) and an edge that passes nothing are unbounded
    expect(possibleBits({ defs, incoming }, entry)).toBe(-1);
    expect(possibleBits({ defs, incoming: new Map([[flag, [undefined]]]) }, flag)).toBe(-1);
  });
});

describe('demandedBits — the bits of a value any reader needs', () => {
  // one block of `ops`, the last a whole-word store of `stored`
  const fnOf = (defs: Map<Value, Op>, stored: Value): Fn => {
    const store = mkOp('store', { operands: [v(), stored], attrs: { off: 0, width: 4 } });
    return { name: 'f', blocks: [{ id: 0, params: [], ops: [...defs.values(), store] }] } as unknown as Fn;
  };

  test('an and with a constant needs what the constant keeps, an or what it leaves clear', () => {
    const defs = new Map<Value, Op>();
    const [root, x] = [v(), v()];
    const low = def(defs, 'and', {}, [root, def(defs, 'const', { value: 0xffff })]);
    expect(demandedBits(fnOf(defs, low), root, false)).toBe(0xffff);
    const set = def(defs, 'or', {}, [low, def(defs, 'const', { value: 0xff })]);
    expect(demandedBits(fnOf(defs, set), root, false)).toBe(0xff00);
    // an or with a value that varies passes every bit on
    expect(demandedBits(fnOf(defs, def(defs, 'or', {}, [low, x])), root, false)).toBe(0xffff);
  });

  test('the constant may be built: a shift of one, or the complement of one', () => {
    const defs = new Map<Value, Op>();
    const root = v();
    const top = def(defs, 'shl', { imm: 24 }, [def(defs, 'const', { value: 0xff })]);
    const set = def(defs, 'or', {}, [root, top]);
    expect(demandedBits(fnOf(defs, set), root, false)).toBe(0x00ffffff);
    const cleared = def(defs, 'and', {}, [set, def(defs, 'not', {}, [def(defs, 'const', { value: 0xffff })])]);
    expect(demandedBits(fnOf(defs, cleared), root, false)).toBe(0x00ff0000);
  });

  test('inserts that between them replace every bit leave none needed, through every reader', () => {
    const defs = new Map<Value, Op>();
    const [root, a, b] = [v(), v(), v()];
    const insert = (word: Value, keep: number, x: Value) =>
      def(defs, 'or', {}, [def(defs, 'and', {}, [word, def(defs, 'const', { value: keep })]), x]);
    const one = insert(insert(root, -0x10000, a), 0xffff, b);
    const other = insert(insert(root, 0xffff, b), -0x10000, a);
    const fn = fnOf(defs, one);
    fn.blocks[0].ops.push(mkOp('store', { operands: [v(), other], attrs: { off: 0, width: 4 } }));
    expect(demandedBits(fn, root, false)).toBe(0);
    // one member left out is its bits needed
    expect(demandedBits(fnOf(defs, insert(root, -0x10000, a)), root, false)).toBe(0xffff0000);
  });
});

describe("provableBits — a caller's declaration-backed bound", () => {
  test('a bound wins over the instruction rules, and null defers to them', () => {
    const defs = new Map<Value, Op>();
    const s = def(defs, 'shr_u', { imm: 27 }, [v()]);
    expect(provableBits(ctx(defs, { bound: () => 3 }), s)).toBe(3);
    expect(provableBits(ctx(defs, { bound: () => null }), s)).toBe(5);
  });
});

describe('constMask', () => {
  test('`bic` lifts as neg/not of a constant, and both spellings fold', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: 0x1f });
    expect(constMask(ctx(defs), def(defs, 'not', {}, [k]))).toBe(~0x1f);
    expect(constMask(ctx(defs), def(defs, 'neg', {}, [k]))).toBe(-0x1f);
  });

  test('anything else is not a compile-time mask', () => {
    const defs = new Map<Value, Op>();
    expect(constMask(ctx(defs), def(defs, 'add', {}, [v(), v()]))).toBeNull();
    expect(constMask(ctx(defs), v())).toBeNull();
  });
});

describe('constWord — the word a value always holds', () => {
  const W = (defs: Map<Value, Op>, over: Partial<WordCtx> = {}): WordCtx => ({ defs, ...over });

  test('a pool word, and a shifted `mov`, by an immediate or a register amount', () => {
    const defs = new Map<Value, Op>();
    expect(constWord(W(defs), def(defs, 'const', { value: 0x80000000 }))).toBe(-0x80000000);
    const one = def(defs, 'const', { value: 1 });
    expect(constWord(W(defs), def(defs, 'shl', { imm: 31 }, [one]))).toBe(-0x80000000);
    expect(constWord(W(defs), def(defs, 'shl', {}, [one, def(defs, 'const', { value: 4 })]))).toBe(16);
  });

  test('any integer arithmetic over words, by an immediate or a register operand', () => {
    const defs = new Map<Value, Op>();
    const k = (n: number) => def(defs, 'const', { value: n });
    expect(constWord(W(defs), def(defs, 'sub', { imm: 1 }, [k(0x80000001)]))).toBe(-0x80000000);
    expect(constWord(W(defs), def(defs, 'add', {}, [k(0x7fffffff), k(1)]))).toBe(-0x80000000);
    expect(constWord(W(defs), def(defs, 'or', {}, [k(0x80000000), k(0)]))).toBe(-0x80000000);
    expect(constWord(W(defs), def(defs, 'xor', {}, [k(0x80000000), k(0)]))).toBe(-0x80000000);
    expect(constWord(W(defs), def(defs, 'mul', {}, [k(0x10000), k(0x8000)]))).toBe(-0x80000000);
    expect(constWord(W(defs), def(defs, 'neg', {}, [k(0x80000000)]))).toBe(-0x80000000);
  });

  test('an annihilator holds its word whatever the other operand is', () => {
    const defs = new Map<Value, Op>();
    const x = v();
    expect(constWord(W(defs), def(defs, 'and', {}, [x, def(defs, 'const', { value: 0 })]))).toBe(0);
    expect(constWord(W(defs), def(defs, 'and', { imm: 0 }, [x]))).toBe(0);
    expect(constWord(W(defs), def(defs, 'or', {}, [def(defs, 'const', { value: -1 }), x]))).toBe(-1);
    expect(constWord(W(defs), def(defs, 'sub', {}, [x, x]))).toBe(0);
    expect(constWord(W(defs), def(defs, 'xor', {}, [x, x]))).toBe(0);
    expect(constWord(W(defs), def(defs, 'sub', {}, [x, v()]))).toBeNull();
  });

  test('reads through a materialized def, which constMask does not', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: 7 });
    expect(constMask(ctx(defs, { materialize: new Set([defs.get(k)!]) }), k)).toBeNull();
    expect(constWord(W(defs), k)).toBe(7);
  });

  test('a variable anywhere in the chain is no word, and nor is a value the caller calls opaque', () => {
    const defs = new Map<Value, Op>();
    expect(constWord(W(defs), v())).toBeNull();
    expect(constWord(W(defs), def(defs, 'shl', { imm: 1 }, [v()]))).toBeNull();
    expect(constWord(W(defs), def(defs, 'add', {}, [def(defs, 'const', { value: 1 }), v()]))).toBeNull();
    const k = def(defs, 'const', { value: 1 });
    expect(constWord(W(defs, { opaque: (x) => x === k }), def(defs, 'shl', { imm: 3 }, [k]))).toBeNull();
  });

  test('the mathematical `neg_s` of INT_MIN is a constant and no word, so it MAY be any word', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: 0x80000000 });
    const negS = def(defs, 'neg_s', {}, [k]);
    expect(constWord(W(defs), negS)).toBeNull();
    expect(mayAlwaysHold(W(defs), negS, 0x80000000)).toBe(true);
    expect(constWord(W(defs), def(defs, 'neg_s', {}, [def(defs, 'const', { value: 5 })]))).toBe(-5);
  });

  test('an op it has no rule for is no word, but MAY be one', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: 0x80000000 });
    const rot = def(defs, 'rotr', {}, [k, def(defs, 'const', { value: 0 })]);
    expect(constWord(W(defs), rot)).toBeNull();
    expect(mayAlwaysHold(W(defs), rot, 0x80000000)).toBe(true);
    // A register shift by 32 or more: Thumb gives 0, MIPS masks the amount to five bits.
    const wide = def(defs, 'shl', {}, [def(defs, 'const', { value: 1 }), def(defs, 'const', { value: 32 })]);
    expect(constWord(W(defs), wide)).toBeNull();
    expect(mayAlwaysHold(W(defs), wide, 0x80000000)).toBe(true);
    expect(mayAlwaysHold(W(defs), def(defs, 'add', {}, [k, v()]), 0x80000000)).toBe(false);
    expect(mayAlwaysHold(W(defs), def(defs, 'const', { value: 5 }), 0x80000000)).toBe(false);
  });

  test('a block param holds a word every in-edge passes, itself included', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: 0x80000000 });
    const k2 = def(defs, 'const', { value: 0x80000000 });
    const join = v();
    // A diamond whose two arms each load the pool word.
    expect(constWord(W(defs, { incoming: new Map([[join, [k, k2]]]) }), join)).toBe(-0x80000000);
    // A loop that passes the param back to itself keeps the word it entered with...
    const inv = v();
    expect(constWord(W(defs, { incoming: new Map([[inv, [k, inv]]]) }), inv)).toBe(-0x80000000);
    // ...through a second param too...
    const p = v();
    const q = v();
    const twoParams = new Map<Value, (Value | undefined)[]>([
      [p, [k, q]],
      [q, [p, q]],
    ]);
    expect(constWord(W(defs, { incoming: twoParams }), q)).toBe(-0x80000000);
    // ...but a counter varies, and so do two arms that disagree or an edge that passes nothing.
    const i = v();
    const next = def(defs, 'add', { imm: 1 }, [i]);
    expect(constWord(W(defs, { incoming: new Map([[i, [def(defs, 'const', { value: 0 }), next]]]) }), i)).toBeNull();
    const split = v();
    expect(
      constWord(W(defs, { incoming: new Map([[split, [k, def(defs, 'const', { value: 5 })]]]) }), split),
    ).toBeNull();
    const short = v();
    expect(constWord(W(defs, { incoming: new Map([[short, [k, undefined]]]) }), short)).toBeNull();
    // A param nobody describes is an entry param: no word.
    expect(constWord(W(defs), join)).toBeNull();
  });

  test('the params settle to the same words in either order', () => {
    // p: [INT_MIN, p | (q & x)] and q: [0, q | q]. q is always 0, so `q & x` is 0 and p is always
    // INT_MIN. Read before q settles, `q & x` must answer unseen, not VAR, or with p first p drops to
    // VAR for good: mayAlwaysHold false, and the structurer's gap bypassed.
    for (const pFirst of [true, false]) {
      const defs = new Map<Value, Op>();
      const p = v();
      const q = v();
      const pArgs = [
        def(defs, 'const', { value: 0x80000000 }),
        def(defs, 'or', {}, [p, def(defs, 'and', {}, [q, v()])]),
      ];
      const qArgs = [def(defs, 'const', { value: 0 }), def(defs, 'or', {}, [q, q])];
      const incoming = new Map<Value, (Value | undefined)[]>(
        pFirst
          ? [
              [p, pArgs],
              [q, qArgs],
            ]
          : [
              [q, qArgs],
              [p, pArgs],
            ],
      );
      expect(mayAlwaysHold(W(defs, { incoming }), p, 0x80000000)).toBe(true);
      expect(constWord(W(defs, { incoming }), p)).toBe(-0x80000000);
      expect(constWord(W(defs, { incoming }), q)).toBe(0);
    }
  });

  test('a load reads the word a forwarded store wrote, and varies without one', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: 0x80000000 });
    const load = def(defs, 'load', { off: 0, width: 4, signed: true }, [v()]);
    expect(mayAlwaysHold(W(defs), load, 0x80000000)).toBe(false);
    const forwarded = new Map([[defs.get(load)!, [k]]]);
    expect(mayAlwaysHold(W(defs, { forwarded }), load, 0x80000000)).toBe(true);
    expect(constWord(W(defs, { forwarded }), def(defs, 'or', { imm: 0 }, [load]))).toBe(-0x80000000);
  });
});

describe('storeForwards — the store a load must read', () => {
  const blk = (ops: Op[]): Block => ({ params: [], ops });
  const k = (n: number) => {
    const r = v();
    return { r, op: mkOp('const', { results: [r], attrs: { value: n } }) };
  };
  const st = (base: Value, val: Value, off = 0, width = 4) =>
    mkOp('store', { operands: [base, val], attrs: { off, width } });
  const ld = (base: Value, off = 0, width = 4) =>
    mkOp('load', { operands: [base], results: [v()], attrs: { off, width, signed: true } });
  const ret = () => mkOp('ret', {});

  test('the last store to the same address, with nothing between that writes memory', () => {
    const base = v();
    const c = k(5);
    const l = ld(base);
    expect(storeForwards([blk([c.op, st(base, c.r), l, ret()])]).get(l)).toEqual([c.r]);
    const later = k(6);
    const l2 = ld(base);
    expect(storeForwards([blk([c.op, later.op, st(base, c.r), st(base, later.r), l2, ret()])]).get(l2)).toEqual([
      later.r,
    ]);
  });

  test('another address, another width, a store elsewhere or a call between: no forward', () => {
    const base = v();
    const c = k(5);
    for (const [ops, l] of (() => {
      const a = ld(base, 4);
      const b = ld(base, 0, 2);
      const d = ld(base);
      const e = ld(base);
      return [
        [[st(base, c.r), a], a],
        [[st(base, c.r), b], b],
        [[st(base, c.r), st(v(), c.r), d], d],
        [[st(base, c.r), mkOp('call', { operands: [], results: [v()], attrs: { target: 'g' } }), e], e],
      ] as [Op[], Op][];
    })()) {
      expect(storeForwards([blk([c.op, ...ops, ret()])]).has(l)).toBe(false);
    }
  });

  test("two `gaddr`s of one symbol are one base, and a block's only predecessor is every path", () => {
    const g1 = v();
    const g2 = v();
    const c = k(5);
    const l = ld(g2, 4);
    const tail = blk([l, ret()]);
    const head = blk([
      c.op,
      mkOp('gaddr', { results: [g1], attrs: { sym: 'gX' } }),
      mkOp('gaddr', { results: [g2], attrs: { sym: 'gX' } }),
      st(g1, c.r, 4),
      mkOp('br', { successors: [{ block: tail, args: [] }] }),
    ]);
    expect(storeForwards([head, tail]).get(l)).toEqual([c.r]);
    // A second way in is a path the store may not be on.
    const other = blk([mkOp('br', { successors: [{ block: tail, args: [] }] })]);
    const entry = blk([
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: head, args: [] },
          { block: other, args: [] },
        ],
      }),
    ]);
    expect(storeForwards([entry, head, other, tail]).has(l)).toBe(false);
  });

  test('one cell however the address is spelled: a base held in another value, an addend in the pool word', () => {
    // `str r1, [r3, #4]; add r2, r3, #4; ldr r2, [r2]` — and its mirror through `.word gX+4`.
    const base = v();
    const c = k(5);
    const four = k(4);
    const moved = v();
    const l = ld(moved);
    const ops = [c.op, four.op, st(base, c.r, 4), mkOp('add', { operands: [base, four.r], results: [moved] }), l];
    expect(storeForwards([blk([...ops, ret()])]).get(l)).toEqual([c.r]);
    const g1 = v();
    const g2 = v();
    const sum = v();
    const lg = ld(g2, 4);
    const gops = [
      c.op,
      four.op,
      mkOp('gaddr', { results: [g1], attrs: { sym: 'gX' } }),
      mkOp('add', { operands: [g1, four.r], results: [sum] }),
      st(sum, c.r),
      mkOp('gaddr', { results: [g2], attrs: { sym: 'gX' } }),
      lg,
    ];
    expect(storeForwards([blk([...gops, ret()])]).get(lg)).toEqual([c.r]);
    // `sub` of the same constant walks back to the root; a byte-overlapping narrow store forgets it.
    const back = v();
    const lb = ld(back, 4);
    const subOps = [c.op, st(base, c.r, 4), mkOp('sub', { operands: [moved], results: [back], attrs: { imm: 4 } })];
    expect(
      storeForwards([
        blk([four.op, mkOp('add', { operands: [base, four.r], results: [moved] }), ...subOps, lb, ret()]),
      ]).get(lb),
    ).toEqual([c.r]);
    const lh = ld(base, 4);
    expect(storeForwards([blk([c.op, st(base, c.r, 4), st(base, c.r, 6, 1), lh, ret()])]).has(lh)).toBe(false);
    // A disjoint cell on the same root is no write to it.
    const ld2 = ld(base, 4);
    expect(storeForwards([blk([c.op, st(base, c.r, 4), st(base, c.r, 8), ld2, ret()])]).get(ld2)).toEqual([c.r]);
  });

  test('a join meets its in-edges, and a back edge that writes nothing keeps the word a loop entered with', () => {
    const base = v();
    const a = k(5);
    const b = k(5);
    const l = ld(base);
    const join = blk([l, ret()]);
    const br = (to: Block) => mkOp('br', { successors: [{ block: to, args: [] }] });
    const left = blk([a.op, st(base, a.r), br(join)]);
    const right = blk([b.op, st(base, b.r), br(join)]);
    const head = blk([
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: left, args: [] },
          { block: right, args: [] },
        ],
      }),
    ]);
    expect(storeForwards([head, left, right, join]).get(l)).toEqual([a.r, b.r]);
    // One arm without the store: the join does not know the cell.
    const l2 = ld(base);
    const join2 = blk([l2, ret()]);
    const left2 = blk([a.op, st(base, a.r), br(join2)]);
    const head2 = blk([
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: left2, args: [] },
          { block: join2, args: [] },
        ],
      }),
    ]);
    expect(storeForwards([head2, left2, join2]).has(l2)).toBe(false);

    // entry: store; loop: reload, then back to itself or out.
    const ll = ld(base);
    const exitB = blk([ret()]);
    const loop: Block = { params: [], ops: [] };
    loop.ops.push(
      ll,
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: loop, args: [] },
          { block: exitB, args: [] },
        ],
      }),
    );
    const entry = blk([a.op, st(base, a.r), br(loop)]);
    expect(storeForwards([entry, loop, exitB]).get(ll)).toEqual([a.r]);
    // The body stores another value: the header reads either.
    const lw = ld(base);
    const other = v();
    const loopW: Block = { params: [], ops: [] };
    loopW.ops.push(
      lw,
      st(base, other),
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: loopW, args: [] },
          { block: exitB, args: [] },
        ],
      }),
    );
    expect(storeForwards([blk([a.op, st(base, a.r), br(loopW)]), loopW, exitB]).get(lw)).toEqual([a.r, other]);
    // The body calls out: the header knows nothing.
    const lc = ld(base);
    const loopC: Block = { params: [], ops: [] };
    loopC.ops.push(
      lc,
      mkOp('call', { operands: [], results: [v()], attrs: { target: 'g' } }),
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: loopC, args: [] },
          { block: exitB, args: [] },
        ],
      }),
    );
    expect(storeForwards([blk([a.op, st(base, a.r), br(loopC)]), loopC, exitB]).has(lc)).toBe(false);
  });

  test('a forwarded load is a loop-carried param: storing it back keeps the word it entered with', () => {
    const defs = new Map<Value, Op>();
    const m = def(defs, 'const', { value: 0x80000000 });
    const load = def(defs, 'load', { off: 0, width: 4, signed: true }, [v()]);
    const forwarded = new Map([[defs.get(load)!, [m, load]]]);
    expect(mayAlwaysHold({ defs, forwarded }, load, 0x80000000)).toBe(true);
    // Stored back through an `or 0`, it still holds it; plus 1, it varies.
    const or0 = def(defs, 'or', { imm: 0 }, [load]);
    expect(mayAlwaysHold({ defs, forwarded: new Map([[defs.get(load)!, [m, or0]]]) }, load, 0x80000000)).toBe(true);
    const inc = def(defs, 'add', { imm: 1 }, [load]);
    expect(mayAlwaysHold({ defs, forwarded: new Map([[defs.get(load)!, [m, inc]]]) }, load, 0x80000000)).toBe(false);
  });

  test('a read every path reaches past a write that may land on it is a constant nobody can name', () => {
    const base = v();
    const c = k(0x80000000);
    // Another root (a pointer that may be this one), an unknown cell, a call: overwritten.
    for (const write of [st(v(), c.r), mkOp('astore', { operands: [base, v(), c.r], attrs: { elemSize: 4 } })]) {
      const l = ld(base);
      expect(overwrittenReads([blk([c.op, write, l, ret()])]).has(l)).toBe(true);
    }
    const al = mkOp('aload', { operands: [base, v()], results: [v()], attrs: { elemSize: 4, signed: true } });
    expect(overwrittenReads([blk([c.op, st(base, c.r), al, ret()])]).has(al)).toBe(true);
    // A disjoint cell on the same root, no write before it, or one path in without the write: the
    // caller's memory, which varies.
    const disjoint = ld(base, 4);
    expect(overwrittenReads([blk([c.op, st(base, c.r), disjoint, ret()])]).has(disjoint)).toBe(false);
    const first = ld(base);
    expect(overwrittenReads([blk([first, st(base, c.r), ret()])]).has(first)).toBe(false);
    const l = ld(base);
    const join = blk([l, ret()]);
    const left = blk([c.op, st(base, c.r), mkOp('br', { successors: [{ block: join, args: [] }] })]);
    const head = blk([
      mkOp('cond_br', {
        operands: [v()],
        successors: [
          { block: left, args: [] },
          { block: join, args: [] },
        ],
      }),
    ]);
    expect(overwrittenReads([head, left, join]).has(l)).toBe(false);
    // A block the entry does not reach is no write-free way in, and no edge that empties memory.
    const lj = ld(base);
    const joinD = blk([lj, ret()]);
    const brTo = () => mkOp('br', { successors: [{ block: joinD, args: [] }] });
    const blocksD = [blk([c.op, st(base, c.r), st(v(), c.r), brTo()]), blk([brTo()]), joinD];
    expect(overwrittenReads(blocksD).has(lj)).toBe(true);
    const lf = ld(base);
    const joinF = blk([lf, ret()]);
    const toF = () => mkOp('br', { successors: [{ block: joinF, args: [] }] });
    expect(storeForwards([blk([c.op, st(base, c.r), toF()]), blk([toF()]), joinF]).get(lf)).toEqual([c.r]);
    // The structurer reads an overwritten load as a constant it cannot compute.
    const defs = new Map<Value, Op>();
    const load = def(defs, 'load', { off: 0, width: 4, signed: true }, [v()]);
    expect(mayAlwaysHold({ defs }, load, 0x80000000)).toBe(false);
    expect(mayAlwaysHold({ defs, overwritten: new Set([defs.get(load)!]) }, load, 0x80000000)).toBe(true);
  });

  test('a load every path reaches with INT_MIN always holds it; one path with another word does not', () => {
    const defs = new Map<Value, Op>();
    const m1 = def(defs, 'const', { value: 0x80000000 });
    const m2 = def(defs, 'shl', { imm: 31 }, [def(defs, 'const', { value: 1 })]);
    const five = def(defs, 'const', { value: 5 });
    const load = def(defs, 'load', { off: 0, width: 4, signed: true }, [v()]);
    const at = (vals: Value[]): WordCtx => ({ defs, forwarded: new Map([[defs.get(load)!, vals]]) });
    expect(mayAlwaysHold(at([m1, m2]), load, 0x80000000)).toBe(true);
    expect(mayAlwaysHold(at([m1, five]), load, 0x80000000)).toBe(false);
  });
});

describe("mayAlwaysHold — a word the value's ops cannot produce", () => {
  const INT_MIN = 0x80000000;
  const overwritten = (defs: Map<Value, Op>, ...vs: Value[]): WordCtx => ({
    defs,
    overwritten: new Set(vs.map((x) => defs.get(x)!)),
  });

  test('an overwritten reload narrower than a word is a constant it cannot compute, but never INT_MIN', () => {
    const defs = new Map<Value, Op>();
    const narrow = [1, 2].flatMap((width) =>
      [false, true].map((signed) => def(defs, 'load', { off: 0, width, signed }, [v()])),
    );
    for (const l of narrow) {
      expect(constWord(overwritten(defs, l), l)).toBeNull();
      expect(mayAlwaysHold(overwritten(defs, l), l, INT_MIN)).toBe(false);
    }
    // A whole word may be anything this function wrote: it still refuses.
    const word = def(defs, 'load', { off: 0, width: 4, signed: false }, [v()]);
    expect(mayAlwaysHold(overwritten(defs, word), word, INT_MIN)).toBe(true);
  });

  test('the bound is the range the width and signedness leave, not merely "not INT_MIN"', () => {
    const defs = new Map<Value, Op>();
    const u16 = def(defs, 'load', { off: 0, width: 2, signed: false }, [v()]);
    const s16 = def(defs, 'load', { off: 0, width: 2, signed: true }, [v()]);
    const u8 = def(defs, 'load', { off: 0, width: 1, signed: false }, [v()]);
    const ctx = overwritten(defs, u16, s16, u8);
    expect(mayAlwaysHold(ctx, u16, 0xffff)).toBe(true);
    expect(mayAlwaysHold(ctx, u16, -1)).toBe(false);
    expect(mayAlwaysHold(ctx, s16, -1)).toBe(true);
    expect(mayAlwaysHold(ctx, s16, -0x8000)).toBe(true);
    expect(mayAlwaysHold(ctx, s16, 0x8000)).toBe(false);
    expect(mayAlwaysHold(ctx, u8, 0x100)).toBe(false);
  });

  test('a narrow read shifted back up to the sign bit may be INT_MIN: 0x8000 << 16 is', () => {
    const defs = new Map<Value, Op>();
    const h = def(defs, 'load', { off: 0, width: 2, signed: false }, [v()]);
    const up = def(defs, 'shl', { imm: 16 }, [h]);
    expect(mayAlwaysHold(overwritten(defs, h), up, INT_MIN)).toBe(true);
  });

  test('a narrowing cast of anything is never INT_MIN; the constant itself still is', () => {
    const defs = new Map<Value, Op>();
    const k = def(defs, 'const', { value: INT_MIN });
    expect(mayAlwaysHold({ defs }, k, INT_MIN)).toBe(true);
    for (const op of ['zext', 'sext']) {
      for (const width of [8, 16]) {
        expect(mayAlwaysHold({ defs }, def(defs, op, { width }, [k]), INT_MIN)).toBe(false);
      }
    }
    // provableBits' bound: a zero-fill shift right or a non-negative mask leaves fewer than 32 bits.
    expect(mayAlwaysHold({ defs }, def(defs, 'shr_u', { imm: 1 }, [k]), INT_MIN)).toBe(false);
    expect(mayAlwaysHold({ defs }, def(defs, 'and', { imm: 0x7fffffff }, [k]), INT_MIN)).toBe(false);
  });

  test('a param whose every in-edge passes an overwritten narrow reload is never INT_MIN', () => {
    // agbcc's `m = c ? gA : gD` (u16, u8) after a store that may land on either: the word evaluator
    // meets two constants it cannot compute, but the range their widths leave is [0, 0xffff].
    const defs = new Map<Value, Op>();
    const a = def(defs, 'load', { off: 0, width: 2, signed: false }, [v()]);
    const d = def(defs, 'load', { off: 0, width: 1, signed: false }, [v()]);
    const s8 = def(defs, 'load', { off: 0, width: 1, signed: true }, [v()]);
    const word = def(defs, 'load', { off: 0, width: 4, signed: false }, [v()]);
    const m = v();
    const at = (args: Value[], entry: Set<Value> | null = new Set()): WordCtx => ({
      defs,
      overwritten: new Set([a, d, s8, word].map((x) => defs.get(x)!)),
      incoming: new Map([[m, args]]),
      ...(entry === null ? {} : { entry }),
    });
    expect(mayAlwaysHold(at([a, d]), m, INT_MIN)).toBe(false);
    // a signed arm straddles zero, and still holds no INT_MIN
    expect(mayAlwaysHold(at([a, s8]), m, INT_MIN)).toBe(false);
    expect(mayAlwaysHold(at([a, s8]), m, -1)).toBe(true);
    // one whole-word arm may be what the store left: it refuses
    expect(mayAlwaysHold(at([a, word]), m, INT_MIN)).toBe(true);
    // a function parameter arrives from a caller whatever its back edges pass
    expect(mayAlwaysHold(at([a, d], new Set([m])), m, INT_MIN)).toBe(true);
    // a caller that names no entry params gets no param bound at all
    expect(mayAlwaysHold(at([a, d], null), m, INT_MIN)).toBe(true);
  });

  test('a negative constant arm beside a narrow reload is unioned as integers, so it is never INT_MIN', () => {
    // agbcc's `v = c ? -1 : gA` (s16) and `v = c ? -2 : gB` (u8) after an overwriting store: moved
    // into one word first, -1 is 0xffffffff and its union with [-32768, 32767] spans 0x80000000;
    // as integers the arms are [-32768, 32767] and [-2, 255], and neither holds INT_MIN.
    const defs = new Map<Value, Op>();
    const s16 = def(defs, 'load', { off: 0, width: 2, signed: true }, [v()]);
    const u8 = def(defs, 'load', { off: 0, width: 1, signed: false }, [v()]);
    const word = def(defs, 'load', { off: 0, width: 4, signed: false }, [v()]);
    const minus1 = def(defs, 'const', { value: -1 });
    const minus2 = def(defs, 'const', { value: -2 });
    const big = def(defs, 'const', { value: 0x7fffff00 });
    const m = v();
    const at = (args: Value[]): WordCtx => ({
      defs,
      overwritten: new Set([s16, u8, word].map((x) => defs.get(x)!)),
      incoming: new Map([[m, args]]),
      entry: new Set(),
    });
    expect(mayAlwaysHold(at([minus1, s16]), m, INT_MIN)).toBe(false);
    expect(mayAlwaysHold(at([minus2, u8]), m, INT_MIN)).toBe(false);
    // 2^31 - 256 beside the s16 reload: as integers [-32768, 0x7fffff00], no INT_MIN; moved into
    // one word first the reload's negatives sit at 0xffff8000.. and the union spans 0x80000000.
    // The constant arm meets the reload to KONST, so only the integer union answers false here
    // (two distinct constant arms would meet to VAR and answer false without any range).
    expect(mayAlwaysHold(at([big, s16]), m, INT_MIN)).toBe(false);
    // a whole-word arm still refuses, whichever way the constant arm is read
    expect(mayAlwaysHold(at([minus1, word]), m, INT_MIN)).toBe(true);
  });

  test('a coefficient past 2^53 bounds nothing, so a rounded one cannot cancel to a false range', () => {
    // `b = w & 1` of an overwritten whole word, then `(b<<30<<30<<30) + (b<<16<<15) - (b<<30<<30<<30)`:
    // the word is b << 31, INT_MIN whenever b is 1. As doubles 2^90 + 2^31 rounds to 2^90, and
    // the sub cancels it to 0, a range of {0} that would wrongly exclude INT_MIN.
    const defs = new Map<Value, Op>();
    const word = def(defs, 'load', { off: 0, width: 4, signed: false }, [v()]);
    const b = def(defs, 'and', { imm: 1 }, [word]);
    const shl = (x: Value, imm: number) => def(defs, 'shl', { imm }, [x]);
    const big = shl(shl(shl(b, 30), 30), 30);
    const sum = def(defs, 'add', {}, [big, shl(shl(b, 16), 15)]);
    const out = def(defs, 'sub', {}, [sum, big]);
    expect(mayAlwaysHold(overwritten(defs, word), out, INT_MIN)).toBe(true);
    // the same word spelled directly refuses too
    expect(mayAlwaysHold(overwritten(defs, word), shl(shl(b, 16), 15), INT_MIN)).toBe(true);
  });

  test("a struct-array aload's elemSize is its stride, which bounds nothing", () => {
    const defs = new Map<Value, Op>();
    const flat = def(defs, 'aload', { elemSize: 2, signed: false }, [v(), v()]);
    const field = def(defs, 'aload', { elemSize: 2, signed: false, fieldOff: 0 }, [v(), v()]);
    const ctx = overwritten(defs, flat, field);
    expect(mayAlwaysHold(ctx, flat, INT_MIN)).toBe(false);
    expect(mayAlwaysHold(ctx, field, INT_MIN)).toBe(true);
  });
});
