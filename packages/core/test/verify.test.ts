// M0 — the verifier-negative suite. Each case is malformed IR the
// verifier MUST reject; an untested safety net is a claim, not a net. Some cases are
// constructed as object graphs because they cannot be expressed in well-formed syntax
// (undefined-use, double-def).
import { describe, expect, test } from 'vitest';

import { Block, Fn, mkOp, mkValue } from '../src/ir/core';
import { parse } from '../src/ir/parse';
import { T } from '../src/ir/types';
import { VerifyError, verify } from '../src/ir/verify';

const fnOf = (blocks: Block[]): Fn => ({
  name: 'bad',
  blocks,
  writeOrder: undefined,
  slotHomes: undefined,
  paramEvidence: undefined,
  localObjects: undefined,
  asmLayout: undefined,
});

test('rejects: block without a terminator', () => {
  expect(() => verify(parse(`fn f {\n^bb0():\n  %0: s32 = const {value=1}\n}\n`))).toThrow(VerifyError);
});

test('rejects: terminator not last (two terminators)', () => {
  expect(() => verify(parse(`fn f {\n^bb0():\n  ret\n  ret\n}\n`))).toThrow(VerifyError);
});

test('rejects: unknown opcode', () => {
  expect(() => verify(parse(`fn f {\n^bb0():\n  %0: s32 = frobnicate\n  ret %0\n}\n`))).toThrow(VerifyError);
});

test('rejects: successor arg count mismatches target block params', () => {
  expect(() => verify(parse(`fn f {\n^bb0():\n  br ^bb1()\n^bb1(%0: s32):\n  ret %0\n}\n`))).toThrow(VerifyError);
});

test('rejects: wrong operand arity', () => {
  // 'add' expects 2 operands; give it 1.
  const x = mkValue(T.s());
  const block: Block = {
    params: [],
    ops: [
      mkOp('const', { results: [x], attrs: { value: 1 } }),
      mkOp('add', { operands: [x], results: [mkValue(T.s())] }),
      mkOp('ret', { operands: [x] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(VerifyError);
});

test('rejects: use of an undefined value', () => {
  const undef = mkValue(T.s()); // never defined by any op or param
  const block: Block = { params: [], ops: [mkOp('ret', { operands: [undef] })] };
  expect(() => verify(fnOf([block]))).toThrow(VerifyError);
});

test('rejects: value defined twice', () => {
  const x = mkValue(T.s());
  const block: Block = {
    params: [],
    ops: [
      mkOp('const', { results: [x], attrs: { value: 1 } }),
      mkOp('const', { results: [x], attrs: { value: 2 } }),
      mkOp('ret', { operands: [x] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(VerifyError);
});

test('rejects: missing required attr', () => {
  const x = mkValue(T.s());
  const block: Block = {
    params: [],
    ops: [
      mkOp('const', { results: [x] }), // missing 'value'
      mkOp('ret', { operands: [x] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(VerifyError);
});

// `laddr`'s attrs are DISJUNCTIVE — one element is a scalar the accesses typed, more than one is
// storage the frame-object audit sized without typing — and `count` is the only discriminator. The
// invariant is stated in `ir/opcodes.ts`, read in `structure.ts` and produced in `frontend/thumb.ts`,
// which is three files and no check; it is checked here. A frontend that sized an extent in WORDS
// rather than bytes is what makes this red.
test('rejects: a multi-element laddr carrying a typed element', () => {
  const x = mkValue(T.unk(32));
  const block: Block = {
    params: [],
    ops: [
      mkOp('laddr', { results: [x], attrs: { off: 0, width: 4, signed: false, count: 4 } }),
      mkOp('ret', { operands: [x] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(/must be unsigned bytes/);
});

test('rejects: an laddr of no elements at all', () => {
  const x = mkValue(T.unk(32));
  const block: Block = {
    params: [],
    ops: [
      mkOp('laddr', { results: [x], attrs: { off: 0, width: 1, signed: false, count: 0 } }),
      mkOp('ret', { operands: [x] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(/positive integer/);
});

test('accepts: the two shapes an laddr may carry', () => {
  const scalar = mkValue(T.unk(32));
  const bytes = mkValue(T.unk(32));
  const block: Block = {
    params: [],
    ops: [
      mkOp('laddr', { results: [scalar], attrs: { off: 0, width: 2, signed: true, count: 1 } }),
      mkOp('laddr', { results: [bytes], attrs: { off: 4, width: 1, signed: false, count: 16 } }),
      mkOp('ret', { operands: [scalar] }),
    ],
  };
  expect(() => verify(fnOf([block]))).not.toThrow();
});

// …and storage accessed at two widths carries the views a union of it declares
// (frontend/frame-objects.ts `unionViews`): two or more distinct element widths, each tiling it
test('views: a union of storage is two or more widths that tile it', () => {
  const withViews = (views: number[], count = 8): Fn => {
    const x = mkValue(T.unk(32));
    return fnOf([
      {
        params: [],
        ops: [
          mkOp('laddr', { results: [x], attrs: { off: 0, width: 1, signed: false, count, views } }),
          mkOp('ret', { operands: [x] }),
        ],
      },
    ]);
  };
  expect(() => verify(withViews([4, 2, -1]))).not.toThrow();
  expect(() => verify(withViews([4]))).toThrow(/two or more distinct element widths/);
  expect(() => verify(withViews([4, 4]))).toThrow(/two or more distinct element widths/);
  expect(() => verify(withViews([4, -4]))).toThrow(/two or more distinct element widths/);
  expect(() => verify(withViews([4, 2], 6))).toThrow(/tiling its 6 bytes/);
});

test('rejects: use before def within a block', () => {
  const a = mkValue(T.s());
  const b = mkValue(T.s());
  // 'add' uses b before b is defined by the later const.
  const block: Block = {
    params: [],
    ops: [
      mkOp('const', { results: [a], attrs: { value: 1 } }),
      mkOp('add', { operands: [a, b], results: [mkValue(T.s())] }),
      mkOp('const', { results: [b], attrs: { value: 2 } }),
      mkOp('ret', { operands: [a] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(VerifyError);
});

test('accepts: a well-formed function', () => {
  verify(parse(`fn f {\n^bb0(%0: s32):\n  %1: s32 = add %0, %0\n  ret %1\n}\n`));
});

// The shifts and `ret` are variadic, so their arity holes need bespoke verifier clauses (e.g. a
// 1-operand `shl` with no imm would pass a naive arity check). Malformed forms must fail at their
// source, not render `x << undefined` downstream.
test('rejects: shl with 1 operand and no imm attr', () => {
  const x = mkValue(T.s());
  const block: Block = {
    params: [],
    ops: [
      mkOp('const', { results: [x], attrs: { value: 1 } }),
      mkOp('shl', { operands: [x], results: [mkValue(T.s())] }),
      mkOp('ret', { operands: [x] }),
    ],
  };
  expect(() => verify(fnOf([block]))).toThrow(/'shl' must be 2 operands OR 1 operand/);
});

test('rejects: ret with more than one operand', () => {
  const x = mkValue(T.s());
  const block: Block = {
    params: [],
    ops: [mkOp('const', { results: [x], attrs: { value: 1 } }), mkOp('ret', { operands: [x, x, x] })],
  };
  expect(() => verify(fnOf([block]))).toThrow(/'ret' takes at most 1 operand/);
});

test('verify errors carry the fn/block/op location', () => {
  expect(() => verify(parse(`fn f {\n^bb0():\n  %0: s32 = frobnicate\n  ret %0\n}\n`))).toThrow(
    /\(fn 'f', block \^bb0, op 0\)/,
  );
});

// THE WRITE-ORDER RECORD'S CROSS-PASS OBLIGATION (ir/core.ts `WriteOrder`, `foldWriteOrder`). Its
// failure mode is silent — an unmeasured block's edge copies sort with no records, quietly
// changing their order and, on a cycle, which register is spilled — so it is checked, not trusted.
const MEASURED = `fn m {
^bb0(%0: s32, %1: s32):
  br ^bb1(%0, %1)
^bb1(%2: s32, %3: s32):
  ret %2
}`;
const measuredFn = (): Fn => {
  const fn = parse(MEASURED);
  const [entry, join] = fn.blocks;
  fn.writeOrder = {
    lastWrite: new Map([[entry, new Map([[join.params[1], 0]])]]),
    writes: new Map([
      [entry, 2],
      [join, 0],
    ]),
  };
  return fn;
};

test('accepts: a fully measured fn', () => {
  expect(() => verify(measuredFn())).not.toThrow();
});

test('rejects: a measured fn with a block carrying no write-order entry (a minted or unfolded block)', () => {
  const fn = measuredFn();
  fn.writeOrder!.writes.delete(fn.blocks[1]);
  expect(() => verify(fn)).toThrow(/carries no write-order entry/);
});

test("rejects: an ordinal outside its block's own write count (a fold that moved records without growing it)", () => {
  const fn = measuredFn();
  fn.writeOrder!.lastWrite.get(fn.blocks[0])!.set(fn.blocks[1].params[1], 7);
  expect(() => verify(fn)).toThrow(/outside its 2 writes/);
});

test('accepts: a fn with NO record at all — parsed IR is unmeasured, not measured-as-nothing', () => {
  expect(() => verify(parse(MEASURED))).not.toThrow();
});

// RULE 4, A FLOAT IN MEMORY: the result of a `load` or the value of a `store`, at its own width, and
// through no address type that says it holds something else. The FPU frontends' load and store
// (frontend/fpu.ts `fpMemoryOp`) mint them with an unrecovered address; recovery then types a
// 4-byte access's base `s32 *`, and a float through that pointee would print as an integer.
describe('rule 4: a float in memory', () => {
  const load = (addr: string, ty: string, width: number) =>
    `fn f {\n^bb0(%0: ${addr}):\n  %1: ${ty} = load %0 {off=0, width=${width}, signed=true}\n  ret %1\n}\n`;
  const store = (addr: string, ty: string, width: number) =>
    `fn f {\n^bb0(%0: ${addr}, %1: ${ty}):\n  store %0, %1 {off=4, width=${width}}\n  ret\n}\n`;

  test('accepts: a float loaded or stored at its width through an unrecovered address', () => {
    expect(() => verify(parse(load('unk32', 'f32', 4)))).not.toThrow();
    expect(() => verify(parse(load('unk32', 'f64', 8)))).not.toThrow();
    expect(() => verify(parse(store('unk32', 'f32', 4)))).not.toThrow();
  });

  test('accepts: through a pointer to that float', () => {
    expect(() => verify(parse(load('f32*', 'f32', 4)))).not.toThrow();
    expect(() => verify(parse(store('f64*', 'f64', 8)))).not.toThrow();
  });

  test('rejects: through the s32 pointee recovery gives a word access', () => {
    expect(() => verify(parse(load('s32*', 'f32', 4)))).toThrow(/moves a f32 through a .*that holds none at 0/);
    expect(() => verify(parse(store('s32*', 'f32', 4)))).toThrow(/holds none at 4/);
    expect(() => verify(parse(load('f64*', 'f32', 4)))).toThrow(VerifyError);
  });

  // The C backend spells an access its address does not type from the width alone: through an
  // integer address a float prints `*(s32 *)p`. A compare seeds the address an integer (`p < end`).
  test('rejects: through an integer address, recovered or constant', () => {
    expect(() => verify(parse(load('s32', 'f32', 4)))).toThrow(/moves a f32 through a s32 that holds none at 0/);
    expect(() => verify(parse(load('u32', 'f32', 4)))).toThrow(/through a u32/);
    expect(() => verify(parse(store('s32', 'f32', 4)))).toThrow(/through a s32 that holds none at 4/);
  });

  test('rejects: a float of no stated precision, which no load or store mints', () => {
    expect(() => verify(parse(load('unk32', 'f?', 4)))).toThrow(/a float of no stated precision/);
    expect(() => verify(parse(store('unk32', 'f?', 4)))).toThrow(/a float of no stated precision/);
  });

  test('rejects: at a width other than the float', () => {
    expect(() => verify(parse(load('unk32', 'f32', 8)))).toThrow(/of 8 bytes moves a f32, which is 4/);
    expect(() => verify(parse(store('unk32', 'f64', 4)))).toThrow(/of 4 bytes moves a f64, which is 8/);
  });

  test('rejects: a float as the address', () => {
    expect(() =>
      verify(parse('fn f {\n^bb0(%0: f32):\n  %1: s32 = load %0 {off=0, width=4, signed=true}\n  ret %1\n}\n')),
    ).toThrow(/a float is the address of a 'load'/);
  });

  test('accepts a struct member of that float at the offset, and rejects any other member', () => {
    const st = T.struct('S', [
      { name: 'i', off: 0, type: T.s() },
      { name: 'x', off: 4, type: T.f32() },
    ]);
    const fnWith = (off: number) => {
      const fn = parse(store('unk32', 'f32', 4));
      fn.blocks[0].params[0].type = T.ptr(st);
      fn.blocks[0].ops[0].attrs.off = off;
      return fn;
    };
    expect(() => verify(fnWith(4))).not.toThrow();
    expect(() => verify(fnWith(0))).toThrow(/holds none at 0/);
  });

  // An ELEMENT OF A FLOAT ARRAY: `s += a[i]` over `float *a`, which the raise folds to an `aload`
  // (marioparty4:fn_1_43AC's `a float value reaches 'astore'` before this).
  const aload = (addr: string, ty: string, elemSize: number, extra = '') =>
    `fn f {\n^bb0(%0: ${addr}, %1: unk32):\n  %2: ${ty} = aload %0, %1 {elemSize=${elemSize}, signed=true${extra}}\n  ret %2\n}\n`;
  const astore = (addr: string, ty: string, elemSize: number) =>
    `fn f {\n^bb0(%0: ${addr}, %1: unk32, %2: ${ty}):\n  astore %0, %1, %2 {elemSize=${elemSize}}\n  ret\n}\n`;

  test('accepts: the array forms, as an element of a float array at its width', () => {
    expect(() => verify(parse(aload('unk32', 'f32', 4)))).not.toThrow();
    expect(() => verify(parse(aload('f64*', 'f64', 8)))).not.toThrow();
    expect(() => verify(parse(astore('f32*', 'f32', 4)))).not.toThrow();
  });

  test('rejects: the array forms through an integer element, at another width, or at a member offset', () => {
    expect(() => verify(parse(aload('s32*', 'f32', 4)))).toThrow(/an 'aload' moves a f32 through a s32\*/);
    expect(() => verify(parse(astore('s32*', 'f32', 4)))).toThrow(/an 'astore' moves a f32 through a s32\*/);
    expect(() => verify(parse(aload('unk32', 'f32', 8)))).toThrow(/as no element of a f32 array/);
    expect(() => verify(parse(aload('unk32', 'f32', 4, ', fieldOff=4')))).toThrow(/at a member offset/);
    expect(() => verify(parse(aload('unk32', 'f?', 4)))).toThrow(/a float of no stated precision/);
  });

  test('rejects: a float as the index of an array form', () => {
    expect(() =>
      verify(
        parse('fn f {\n^bb0(%0: unk32, %1: f32):\n  %2: s32 = aload %0, %1 {elemSize=4, signed=true}\n  ret %2\n}\n'),
      ),
    ).toThrow(/a float is the address of a 'aload'/);
  });
});
