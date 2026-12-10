// UNIT tests for the L2→L3 effect contract (contracts.ts assertEffectsPreserved): every call the
// asm makes is emitted, and none is emitted more times than the asm makes it ON ONE PATH.
//
// Hand-built IR + hand-built AST, the same way hazards.test.ts pins its predicates — the point is
// the rule itself, independent of whether today's structurer can produce the shape. The false-
// POSITIVE side matters as much as the true-positive one: structuring legitimately duplicates a
// region into exclusive arms, and a contract that declined those would cost matches.
import { describe, expect, test } from 'vitest';

import { assertEffectsPreserved } from '../src/contracts';
import { type Block, type Fn, mkOp, mkValue } from '../src/ir/core';
import { T } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { decompile } from '../src/pipeline';
import { PPC_MWCC, structureOptionsFor, targetFor } from '../src/target';

/** an IR fn whose (reachable) entry block calls each name in `calls`, plus an optional
 *  UNREACHABLE block calling `unreachable` */
const irWith = (calls: string[], unreachable: string[] = []): Fn => {
  const entry: Block = {
    params: [],
    ops: [...calls.map((t) => mkOp('call', { results: [mkValue(T.s(32))], attrs: { target: t } })), mkOp('ret', {})],
  };
  const dead: Block = {
    params: [],
    ops: [...unreachable.map((t) => mkOp('call', { results: [mkValue(T.s(32))], attrs: { target: t } })), mkOp('ret')],
  };
  return {
    name: 'F',
    blocks: unreachable.length ? [entry, dead] : [entry],
    writeOrder: undefined,
    slotHomes: undefined,
    paramEvidence: undefined,
    localObjects: undefined,
    asmLayout: undefined,
  };
};

const sfnWith = (body: Stmt[]): SFn => ({ name: 'F', params: [], locals: [], retType: T.void(), body });
const callExpr = (fn: string): Expr => ({ k: 'call', fn, args: [] });
const callStmt = (fn: string): Stmt => ({ k: 'exprstmt', value: callExpr(fn) });
const check = (calls: string[], body: Stmt[], unreachable: string[] = []) =>
  assertEffectsPreserved(irWith(calls, unreachable), sfnWith(body));

describe('assertEffectsPreserved — a dropped call', () => {
  test('a call with no counterpart in the tree fails at the structuring boundary', () => {
    expect(() => check(['f'], [])).toThrow(/dropped the call to 'f'/);
  });

  test('a call nested anywhere in the tree counts as emitted', () => {
    expect(() =>
      check(['f'], [{ k: 'if', cond: { k: 'const', value: 1 }, then: [callStmt('f')], else: [] }]),
    ).not.toThrow();
  });

  test('an UNREACHABLE block’s call is not required — structuring never emits it', () => {
    expect(() => check(['f'], [callStmt('f')], ['g'])).not.toThrow();
  });

  test('a function the asm never calls is not the contract’s business', () => {
    expect(() => check([], [callStmt('printf')])).not.toThrow();
  });
});

describe('assertEffectsPreserved — a call re-run on one path', () => {
  test('two renders in sequence of a single call fail', () => {
    expect(() => check(['f'], [callStmt('f'), callStmt('f')])).toThrow(/emitted 2 calls to 'f' on one path/);
  });

  test('a call inlined into two operands of one statement fails', () => {
    const both: Stmt = {
      k: 'exprstmt',
      value: { k: 'bin', op: '+', l: callExpr('f'), r: callExpr('f') },
    };
    expect(() => check(['f'], [both])).toThrow(/emitted 2 calls to 'f' on one path/);
  });

  test('TWO calls in the asm license two renders', () => {
    expect(() => check(['f', 'f'], [callStmt('f'), callStmt('f')])).not.toThrow();
  });
});

describe('assertEffectsPreserved — duplication that is legitimate', () => {
  test('the same call in both arms of an if is one execution per path', () => {
    const dup: Stmt = { k: 'if', cond: { k: 'const', value: 1 }, then: [callStmt('f')], else: [callStmt('f')] };
    expect(() => check(['f'], [dup])).not.toThrow();
  });

  test('exclusive switch arms sharing a body — the shape structuring duplicates', () => {
    const sw: Stmt = {
      k: 'switch',
      scrutinee: { k: 'var', name: 'x' },
      cases: [
        { values: [0], body: [callStmt('f')], fallsThrough: false },
        { values: [1], body: [callStmt('f')], fallsThrough: false },
      ],
      default: [callStmt('f')],
    };
    expect(() => check(['f'], [sw])).not.toThrow();
  });

  test('a loop body is counted ONCE — a trip count is not a syntactic occurrence', () => {
    const loop: Stmt = { k: 'while', cond: { k: 'const', value: 1 }, body: [callStmt('f')] };
    expect(() => check(['f'], [loop])).not.toThrow();
  });

  // A loop's exit tail copied into each of its two breaks: `if (a) { gA = f(); return x; } if (b) {
  // gA = f(); return x; }`. A path that takes the first return never reaches the second.
  const exitArm = (): Stmt => ({
    k: 'if',
    cond: { k: 'var', name: 'c' },
    then: [callStmt('f'), { k: 'return', value: { k: 'var', name: 'x' } }],
    else: [],
  });

  test('two sequenced arms that each return are one execution per path', () => {
    expect(() =>
      check(['f'], [{ k: 'while', cond: { k: 'const', value: 1 }, body: [exitArm(), exitArm()] }]),
    ).not.toThrow();
  });

  test('an arm that returns does not excuse a render on the path that falls past it', () => {
    const fallsPast: Stmt = { k: 'if', cond: { k: 'var', name: 'c' }, then: [callStmt('f')], else: [] };
    expect(() => check(['f'], [exitArm(), fallsPast, callStmt('f')])).toThrow(/emitted 2 calls to 'f' on one path/);
  });

  test('a break carries its calls to what follows the loop', () => {
    const brk: Stmt = { k: 'if', cond: { k: 'var', name: 'c' }, then: [callStmt('f'), { k: 'break' }], else: [] };
    const loop: Stmt = { k: 'while', cond: { k: 'const', value: 1 }, body: [brk] };
    expect(() => check(['f'], [loop, callStmt('f')])).toThrow(/emitted 2 calls to 'f' on one path/);
  });
});

describe('assertEffectsPreserved — a region no path reaches', () => {
  // The per-path count skips what follows a statement every path leaves, so a region the
  // structurer emitted there is refused rather than skipped: it holds statements the asm never ran,
  // and a duplicated compare chain hides in it (mwcc's DVDCancelStream shape: a `switch` whose arms
  // all `continue` or `return`, then the chain again with its calls).
  const allLeave: Stmt = {
    k: 'switch',
    scrutinee: { k: 'var', name: 's' },
    cases: [{ values: [1, 5], body: [callStmt('h'), { k: 'continue' }], fallsThrough: false }],
    default: [callStmt('h'), { k: 'return', value: { k: 'const', value: 0 } }],
  };

  test('statements after a switch whose arms all leave are refused', () => {
    const loop: Stmt = { k: 'while', cond: { k: 'const', value: 1 }, body: [allLeave, callStmt('h'), { k: 'break' }] };
    expect(() => check(['h', 'h'], [loop, callStmt('h')])).toThrow(/2 statement\(s\) no path reaches/);
  });

  test('the same switch with nothing after it is fine', () => {
    const loop: Stmt = { k: 'while', cond: { k: 'const', value: 1 }, body: [allLeave] };
    expect(() => check(['h', 'h'], [loop])).not.toThrow();
  });

  test('a statement after an if whose arms both return is refused', () => {
    const both: Stmt = {
      k: 'if',
      cond: { k: 'var', name: 'c' },
      then: [{ k: 'return', value: { k: 'const', value: 1 } }],
      else: [callStmt('f'), { k: 'return', value: { k: 'const', value: 0 } }],
    };
    expect(() => check(['f'], [both, callStmt('f')])).toThrow(/no path reaches/);
  });
});

describe('assertEffectsPreserved — fall-through chains', () => {
  // The switch round's CRITICAL: an arm that falls through RUNS the next arm's body too, so the
  // two counts add on that path even though each arm spells the call once.
  const chained = (fallsThrough: boolean): Stmt => ({
    k: 'switch',
    scrutinee: { k: 'var', name: 'x' },
    cases: [
      { values: [0], body: [callStmt('f')], fallsThrough },
      { values: [1], body: [callStmt('f')], fallsThrough: false },
    ],
  });

  test('a fall-through arm adds the next arm’s calls to its own path', () => {
    expect(() => check(['f'], [chained(true)])).toThrow(/emitted 2 calls to 'f' on one path/);
  });

  test('the same two arms with a break between them are exclusive', () => {
    expect(() => check(['f'], [chained(false)])).not.toThrow();
  });

  test('the LAST arm falls through into the default', () => {
    const sw: Stmt = {
      k: 'switch',
      scrutinee: { k: 'var', name: 'x' },
      cases: [{ values: [0], body: [callStmt('f')], fallsThrough: true }],
      default: [callStmt('f')],
    };
    expect(() => check(['f'], [sw])).toThrow(/emitted 2 calls to 'f' on one path/);
  });
});

// mwcc, `int e3(int *q){ int r = 0, e; e = f(); while (1) { int s = q[3]; if (s != 1 && s != 5)
// break; h(0); q[3] = g(s); } h(e); return r; }`. The structurer emits the compare chain twice, once
// as a `switch` whose arms all leave and once as a dead tail with its own read and calls after it.
const MWCC_DEAD_TAIL = `00000000 <e3>:
   0:\tstwu    r1,-32(r1)
   4:\tmflr    r0
   8:\tstw     r0,36(r1)
   c:\tstw     r31,28(r1)
  10:\tstw     r30,24(r1)
  14:\tstw     r29,20(r1)
  18:\tmr      r29,r3
  1c:\tbl      1c <e3+0x1c>
\t\t\t1c: R_PPC_REL24\tf
  20:\tmr      r31,r3
  24:\tlwz     r30,12(r29)
  28:\tcmpwi   r30,1
  2c:\tbeq-    38 <e3+0x38>
  30:\tcmpwi   r30,5
  34:\tbne-    50 <e3+0x50>
  38:\tli      r3,0
  3c:\tbl      3c <e3+0x3c>
\t\t\t3c: R_PPC_REL24\th
  40:\tmr      r3,r30
  44:\tbl      44 <e3+0x44>
\t\t\t44: R_PPC_REL24\tg
  48:\tstw     r3,12(r29)
  4c:\tb       24 <e3+0x24>
  50:\tmr      r3,r31
  54:\tbl      54 <e3+0x54>
\t\t\t54: R_PPC_REL24\th
  58:\tlwz     r0,36(r1)
  5c:\tli      r3,0
  60:\tlwz     r31,28(r1)
  64:\tlwz     r30,24(r1)
  68:\tlwz     r29,20(r1)
  6c:\tmtlr    r0
  70:\taddi    r1,r1,32
  74:\tblr
`;

test('a lift carrying a region no path reaches declines through the pipeline', () => {
  const prototypes = { e3: { params: 1 }, f: { params: 0 }, g: { params: 1 }, h: { params: 1, returnsVoid: true } };
  expect(() => decompile('e3', MWCC_DEAD_TAIL, PPC_MWCC, { prototypes })).toThrow(/no path reaches/);
});

// A memory access the lift pinned (`volatile`, the `device` placement) is an execution the way a
// call is: the qualified spelling makes the recompile perform it once per render.
describe('assertEffectsPreserved — a pinned device access', () => {
  const REG = 0x4000006;
  /** an IR fn whose entry block makes one pinned `load` of each address in `reads` (null: through a
   *  runtime-indexed base), one plain load of each in `plain`, and one pinned `store` of each in
   *  `writes` */
  const irReading = (reads: (number | null)[], plain: number[] = [], writes: (number | null)[] = []): Fn => {
    const ops = [];
    const access = (addr: number | null, volatile: boolean, write: boolean) => {
      const base = mkValue(T.ptr(T.u(16)));
      if (addr === null) {
        const idx = mkValue(T.s(32));
        ops.push(mkOp('add', { operands: [mkValue(T.ptr(T.u(16))), idx], results: [base] }));
      } else {
        ops.push(mkOp('const', { results: [base], attrs: { value: addr } }));
      }
      const attrs = { off: 0, width: 2, ...(volatile ? { volatile: true } : {}) };
      ops.push(
        write
          ? mkOp('store', { operands: [base, mkValue(T.u(16))], attrs })
          : mkOp('load', { operands: [base], results: [mkValue(T.u(16))], attrs: { ...attrs, signed: false } }),
      );
    };
    reads.forEach((a) => access(a, true, false));
    plain.forEach((a) => access(a, false, false));
    writes.forEach((a) => access(a, true, true));
    ops.push(mkOp('ret', {}));
    return {
      name: 'F',
      blocks: [{ params: [], ops }],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    };
  };
  const at = (addr: Expr, volatile: boolean): Expr => ({
    k: 'index',
    base: { k: 'cast', to: T.ptr(T.u(16)), e: addr, ...(volatile ? { volatile: true as const } : {}) },
    idx: { k: 'const', value: 0 },
    width: 2,
    signed: false,
  });
  const read = (addr: number, volatile = true): Stmt => ({
    k: 'exprstmt',
    value: at({ k: 'const', value: addr }, volatile),
  });
  const readThrough = (base: string): Stmt => ({ k: 'exprstmt', value: at({ k: 'var', name: base }, true) });
  const write = (addr: number): Stmt => ({
    k: 'store',
    lval: at({ k: 'const', value: addr }, true),
    value: { k: 'const', value: 1 },
  });
  /** `locals` are the tree's own names: an assignment to any other is a write to a global */
  const checkReads = (fn: Fn, body: Stmt[], locals: string[] = []) =>
    assertEffectsPreserved(
      fn,
      { ...sfnWith(body), locals: locals.map((name) => ({ name, type: T.s(32) })) },
      { pollStoreMotion: 'sinks' },
    );

  test('one pinned read rendered twice in sequence fails', () => {
    expect(() => checkReads(irReading([REG]), [read(REG), read(REG)])).toThrow(
      /emitted 2 reads of the device register at 0x4000006 on one path/,
    );
  });

  test('one pinned read rendered once in each of two exclusive arms passes', () => {
    const arms: Stmt = { k: 'if', cond: { k: 'var', name: 'c' }, then: [read(REG)], else: [read(REG)] };
    expect(() => checkReads(irReading([REG]), [arms])).not.toThrow();
  });

  test('two pinned reads of one register license two renders', () => {
    expect(() => checkReads(irReading([REG, REG]), [read(REG), read(REG)])).not.toThrow();
  });

  test('a pinned read with no qualified render fails as dropped', () => {
    expect(() => checkReads(irReading([REG]), [read(REG, false)])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
  });

  test('a plain read is not counted, rendered however often', () => {
    expect(() => checkReads(irReading([], [REG]), [read(REG, false), read(REG, false)])).not.toThrow();
  });

  test('a render the contract cannot place may stand for a read at a known address', () => {
    expect(() => checkReads(irReading([REG]), [readThrough('p')])).not.toThrow();
  });

  test('one render the contract cannot place stands for one read, not for every one', () => {
    expect(() => checkReads(irReading([REG, REG + 2, REG + 4]), [readThrough('p')])).toThrow(
      /dropped 2 of the reads of the device registers at 0x4000006, 0x4000008, 0x400000a in 'F'/,
    );
    expect(() =>
      checkReads(irReading([REG, REG + 2, REG + 4]), [readThrough('p'), readThrough('q'), readThrough('r')]),
    ).not.toThrow();
  });

  // Which addresses lost the read is unknown where a render at no constant address may stand for
  // any of them, so the message says how many were lost, not that each one was.
  test('a refusal with renders at no constant address counts the reads lost among the short addresses', () => {
    expect(() =>
      checkReads(irReading([REG, REG, REG + 2, REG + 2, REG + 4]), [
        read(REG),
        readThrough('p'),
        read(REG + 2),
        read(REG + 4),
      ]),
    ).toThrow(
      /dropped 1 of the reads of the device registers at 0x4000006, 0x4000008 in 'F' — .* the source's 1 at no constant address may stand for the others/,
    );
  });

  test('a read at no constant address needs a render no placed access already needs', () => {
    expect(() => checkReads(irReading([null], [], [REG]), [write(REG)])).toThrow(
      /dropped a read of a device register in 'F'/,
    );
    expect(() => checkReads(irReading([null], [], [REG]), [write(REG), readThrough('p')])).not.toThrow();
  });

  // The frame audit qualifies the accesses of a stack object a writer may hold; those are unplaced
  // too, and a dropped one is that local's read, not a register's.
  test('a dropped read at no constant address that may be a stack object names the stack local', () => {
    const fn = irReading([]);
    const object = mkValue(T.ptr(T.u(8)));
    fn.blocks[0].ops.unshift(
      mkOp('laddr', { results: [object], attrs: { off: 0, width: 1, count: 8 } }),
      mkOp('load', { operands: [object], results: [mkValue(T.u(8))], attrs: { off: 0, width: 1, volatile: true } }),
    );
    expect(() => checkReads(fn, [])).toThrow(/dropped a read of an address-taken stack local in 'F'/);
    const both = irReading([null]);
    both.blocks[0].ops.unshift(...fn.blocks[0].ops.slice(0, 2));
    expect(() => checkReads(both, [])).toThrow(/dropped a read of a device register or a stack local in 'F'/);
  });

  /** `p = c ? buf : <other>; *p` — one qualified read through a phi of a stack object and `other`. */
  const readThroughPhi = (other: (into: ReturnType<typeof mkValue>) => ReturnType<typeof mkOp>): Fn => {
    const object = mkValue(T.ptr(T.u(8)));
    const second = mkValue(T.ptr(T.u(8)));
    const p = mkValue(T.ptr(T.u(8)));
    const join: Block = {
      params: [p],
      ops: [
        mkOp('load', { operands: [p], results: [mkValue(T.u(8))], attrs: { off: 0, width: 1, volatile: true } }),
        mkOp('ret', {}),
      ],
    };
    const entry: Block = {
      params: [],
      ops: [
        mkOp('laddr', { results: [object], attrs: { off: 0, width: 1, count: 8 } }),
        other(second),
        mkOp('cond_br', {
          operands: [mkValue(T.s(32))],
          successors: [
            { block: join, args: [object] },
            { block: join, args: [second] },
          ],
        }),
      ],
    };
    return { ...irReading([]), blocks: [entry, join] };
  };

  test('a dropped read through a phi of a stack object and a register address names both', () => {
    const fn = readThroughPhi((r) => mkOp('const', { results: [r], attrs: { value: 0x4000004 } }));
    expect(() => checkReads(fn, [])).toThrow(/dropped a read of a device register or a stack local in 'F'/);
  });

  // An access through a named global is exempt from the dropped rule, so that side is not named.
  test('a dropped read through a phi of a stack object and a named global names the stack local', () => {
    const fn = readThroughPhi((r) => mkOp('gaddr', { results: [r], attrs: { sym: 'gOther' } }));
    expect(() => checkReads(fn, [])).toThrow(/dropped a read of an address-taken stack local in 'F'/);
  });

  test('a dropped read through a loop phi stepped from a stack object names the stack local', () => {
    const object = mkValue(T.ptr(T.u(8)));
    const p = mkValue(T.ptr(T.u(8)));
    const next = mkValue(T.ptr(T.u(8)));
    const one = mkValue(T.s(32));
    const loop: Block = { params: [p], ops: [] };
    loop.ops.push(
      mkOp('load', { operands: [p], results: [mkValue(T.u(8))], attrs: { off: 0, width: 1, volatile: true } }),
      mkOp('const', { results: [one], attrs: { value: 1 } }),
      mkOp('add', { operands: [p, one], results: [next] }),
      mkOp('br', { successors: [{ block: loop, args: [next] }] }),
    );
    const entry: Block = {
      params: [],
      ops: [
        mkOp('laddr', { results: [object], attrs: { off: 0, width: 1, count: 8 } }),
        mkOp('br', { successors: [{ block: loop, args: [object] }] }),
      ],
    };
    const fn: Fn = { ...irReading([]), blocks: [entry, loop] };
    expect(() => checkReads(fn, [])).toThrow(/dropped a read of an address-taken stack local in 'F'/);
  });

  test('a read does not stand for a write, nor a write for a read', () => {
    expect(() => checkReads(irReading([REG], [], [REG]), [read(REG), read(REG)])).toThrow(
      /dropped the write to the device register at 0x4000006/,
    );
    expect(() => checkReads(irReading([REG], [], [REG]), [write(REG), write(REG)])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
    expect(() => checkReads(irReading([REG], [], [REG]), [write(REG), read(REG)])).not.toThrow();
  });

  test('a member of a qualified element is one write, where it is a store’s target', () => {
    // `astore` through `0x40000B0 + ch * 12`, rendered `((volatile struct S *)0x40000B0)[ch].f = 1;`
    const base = mkValue(T.ptr(T.u(32)));
    const fn = irReading([]);
    fn.blocks[0].ops.unshift(
      mkOp('const', { results: [base], attrs: { value: 0x40000b0 } }),
      mkOp('astore', {
        operands: [base, mkValue(T.s(32)), mkValue(T.u(32))],
        attrs: { elemSize: 12, fieldOff: 0, volatile: true },
      }),
    );
    const element: Expr = {
      k: 'index',
      base: {
        k: 'cast',
        to: T.ptr({ kind: 'struct', name: 'S', size: 12, fields: [] }),
        volatile: true,
        e: { k: 'const', value: 0x40000b0 },
      },
      idx: { k: 'var', name: 'ch' },
      width: 12,
      signed: false,
    };
    const member: Stmt = {
      k: 'store',
      lval: { k: 'field', base: element, name: 'f' },
      value: { k: 'const', value: 1 },
    };
    expect(() => checkReads(fn, [member])).not.toThrow();
    expect(() => checkReads(fn, [])).toThrow(/dropped a write to a device register in 'F'/);
  });

  test('a read at no constant address licenses one render on a path, wherever it lands', () => {
    expect(() => checkReads(irReading([null]), [readThrough('p')])).not.toThrow();
    expect(() => checkReads(irReading([null]), [readThrough('p'), readThrough('p')])).toThrow(
      /emitted 2 reads of device registers on one path in 'F', where the asm makes 1/,
    );
  });

  // A guard-fused `while` (structure.ts, the guard fusion): the asm reads at the guard and at the
  // latch, and the condition renders once. The fusion hands the loop the guard's test (`fusedGuard`),
  // as its kept form would render it, and the guard's `site`.
  const readAt = (addr: number): Expr => at({ k: 'const', value: addr }, true);
  const fusedWhile = (test: Expr | undefined, cond: Expr = readAt(REG), site = 0): Stmt => ({
    k: 'while',
    cond,
    body: [],
    ...(test === undefined ? {} : { fusedGuard: { site, test } }),
  });

  test('a fused guard’s read is credited to the loop, and nothing else is', () => {
    expect(() => checkReads(irReading([REG, REG]), [fusedWhile(undefined)])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
    expect(() => checkReads(irReading([REG, REG]), [fusedWhile(readAt(REG))])).not.toThrow();
    // the credit stands for the guard only: a read the tree really lost still refuses
    expect(() => checkReads(irReading([REG, REG, REG]), [fusedWhile(readAt(REG))])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
    expect(() => checkReads(irReading([REG, REG, REG]), [read(REG), fusedWhile(readAt(REG))])).not.toThrow();
    // a guard that read another address covers nothing here
    expect(() => checkReads(irReading([REG, REG]), [fusedWhile(readAt(0x4000008))])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
  });

  // The credit claims the condition's first evaluation is the guard's, so the contract checks it
  // against the condition: it stands for a read only where the condition renders one, once each.
  test('a fused guard’s credit stands only for reads its own condition renders', () => {
    expect(() =>
      checkReads(irReading([REG, REG]), [read(REG), fusedWhile(readAt(REG), { k: 'var', name: 'x' })]),
    ).toThrow(/dropped the read of the device register at 0x4000006/);
    const twice: Expr = { k: 'bin', op: '+', l: readAt(REG), r: readAt(REG) };
    expect(() => checkReads(irReading([REG, REG, REG]), [fusedWhile(twice)])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
  });

  // The guard's test is keyed as the tree's renders are, so a guard through a named base, which
  // renders at no constant address, is credited where its condition renders the same way.
  test('a fused guard read through a named base is credited at no constant address', () => {
    const named = at({ k: 'var', name: 'v0' }, true);
    expect(() => checkReads(irReading([REG, REG]), [fusedWhile(undefined, named)])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
    expect(() => checkReads(irReading([REG, REG]), [fusedWhile(named, named)])).not.toThrow();
    expect(() => checkReads(irReading([REG, REG]), [fusedWhile(readAt(REG), named)])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
  });

  // The asm makes a guard's reads once, so a tree holding its loop twice (a copied tail) is credited
  // for that guard once, past the renders the second copy's condition adds: two copies' conditions
  // already render the guard's read and the latch's.
  test('a guard credited by two copies of its loop is credited once for both', () => {
    const arms = (then: Stmt[], other: Stmt[]): Stmt => ({ k: 'if', cond: { k: 'var', name: 'k' }, then, else: other });
    const copy = () => [read(REG), fusedWhile(readAt(REG))];
    // the asm: the discarded read, the guard and the latch, once
    expect(() => checkReads(irReading([REG, REG, REG]), [arms(copy(), copy())])).not.toThrow();
    // both copies lost the discarded read: the conditions stand for the guard and the latch only
    expect(() =>
      checkReads(irReading([REG, REG, REG]), [arms([fusedWhile(readAt(REG))], [fusedWhile(readAt(REG))])]),
    ).toThrow(/dropped the read of the device register at 0x4000006/);
    // two guards, each fused into its own loop, are two credits
    expect(() =>
      checkReads(irReading([REG, REG, REG, REG]), [
        arms([fusedWhile(readAt(REG), readAt(REG), 0)], [fusedWhile(readAt(REG), readAt(REG), 1)]),
      ]),
    ).not.toThrow();
  });

  test('a `for` carries the credit as a `while` does', () => {
    const counter = (value: Expr): Stmt => ({ k: 'assign', name: 'i', value });
    const fusedFor = (test: Expr | undefined): Stmt => ({
      k: 'for',
      init: counter({ k: 'const', value: 0 }),
      cond: { k: 'bin', op: '<', l: { k: 'var', name: 'i' }, r: readAt(REG) },
      inc: [counter({ k: 'bin', op: '+', l: { k: 'var', name: 'i' }, r: { k: 'const', value: 1 } })],
      body: [],
      ...(test === undefined ? {} : { fusedGuard: { site: 0, test } }),
    });
    expect(() => checkReads(irReading([REG, REG]), [fusedFor(undefined)], ['i'])).toThrow(
      /dropped the read of the device register at 0x4000006/,
    );
    expect(() => checkReads(irReading([REG, REG]), [fusedFor(readAt(REG))], ['i'])).not.toThrow();
  });

  // A word store at a fixed address, spelled plain, which no access in the loop (all of them u16)
  // may alias: agbcc keeps such a cell in a register for the loop and stores it once at the exit.
  const plainWord = (addr: Expr = { k: 'const', value: 0x4000010 }): Stmt => ({
    k: 'store',
    lval: {
      k: 'index',
      base: { k: 'cast', to: T.ptr(T.s(32)), e: addr },
      idx: { k: 'const', value: 0 },
      width: 4,
      signed: true,
    },
    value: { k: 'const', value: 1 },
  });
  const pollWhile = (body: Stmt[], fused = false): Stmt => ({
    k: 'while',
    cond: readAt(REG),
    body,
    ...(fused ? { fusedGuard: { site: 0, test: readAt(REG) } } : {}),
  });

  // The credit is for loops the plain count refused; one that writes memory at an address keeps
  // that refusal, whatever the write.
  test('a fused loop that writes memory at an address is credited nothing', () => {
    expect(() =>
      checkReads(irReading([REG, REG], [], [0x4000010]), [pollWhile([write(0x4000010)], true)]),
    ).not.toThrow();
    // a u16 store beside the u16 poll at another address: no access proves it kept, so the
    // poll-store rule refuses it
    const plainHalf: Stmt = {
      k: 'store',
      lval: at({ k: 'const', value: 0x4000010 }, false),
      value: { k: 'const', value: 1 },
    };
    expect(() => checkReads(irReading([REG, REG]), [pollWhile([plainHalf], true)])).toThrow(
      /writes memory at an address/,
    );
    // a local's assignment writes no memory
    const local: Stmt = { k: 'assign', name: 'x', value: readAt(REG) };
    expect(() => checkReads(irReading([REG, REG, REG]), [pollWhile([local], true)], ['x'])).not.toThrow();
  });

  test('a poll that stores plain at a fixed address no access in the loop may alias is refused', () => {
    expect(() => checkReads(irReading([REG]), [pollWhile([plainWord()])])).toThrow(
      /a loop that drives a device register writes memory at an address the loop never changes in 'F'/,
    );
    // a global assigned by its bare name is a cell too
    expect(() =>
      checkReads(irReading([REG]), [pollWhile([{ k: 'assign', name: 'gFlag', value: { k: 'const', value: 1 } }])]),
    ).toThrow(/writes memory at an address/);
    // the same store, qualified, stays in the loop
    const qualified = plainWord({ k: 'const', value: 0x4000010 });
    if (qualified.k === 'store' && qualified.lval.k === 'index' && qualified.lval.base.k === 'cast') {
      qualified.lval.base.volatile = true;
    }
    expect(() => checkReads(irReading([REG], [], [0x4000010]), [pollWhile([qualified])])).not.toThrow();
  });

  // Two plain elements of one base at constant subscripts whose bytes miss each other are one
  // address register and two displacements to agbcc: neither keeps the other in the loop, and
  // both sink out of it.
  test('two plain stores through one base at apart subscripts are each refused', () => {
    const element = (i: number): Stmt => {
      const st = plainWord();
      if (st.k === 'store' && st.lval.k === 'index') {
        st.lval.idx = { k: 'const', value: i };
      }
      return st;
    };
    expect(() => checkReads(irReading([REG]), [pollWhile([element(5), element(1)])])).toThrow(
      /a loop that drives a device register writes memory at an address the loop never changes in 'F'/,
    );
    // the same element twice is one cell, which loop.c keeps in one register for both stores
    expect(() => checkReads(irReading([REG]), [pollWhile([element(1), element(1)])])).toThrow(
      /writes memory at an address/,
    );
    // through two different bases, whether one keeps the other is the compiler's register history,
    // which the tree does not show: refused too
    const other = plainWord({ k: 'var', name: 'p' });
    expect(() => checkReads(irReading([REG]), [pollWhile([element(5), other])], ['p'])).toThrow(
      /writes memory at an address/,
    );
  });

  // A rotated poll reads the register into a local in its body and tests the local.
  test('a poll that reads the register into the local its condition tests is judged', () => {
    const v0: Expr = { k: 'var', name: 'v0' };
    const rotated = (body: Stmt[]): Stmt => ({ k: 'while', cond: v0, body });
    expect(() =>
      checkReads(irReading([REG]), [rotated([plainWord(), { k: 'assign', name: 'v0', value: readAt(REG) }])], ['v0']),
    ).toThrow(/writes memory at an address/);
    // a body that reads the register into nothing the condition tests is no poll, but it drives the
    // device, so it is judged all the same
    expect(() =>
      checkReads(
        irReading([REG]),
        [rotated([plainWord(), { k: 'assign', name: 'x', value: readAt(REG) }])],
        ['v0', 'x'],
      ),
    ).toThrow(/writes memory at an address/);
  });

  // sa3's `ProcessOamBuffers`: `DmaCopy16` in a `while (k >= 0)` loop. The condition reads no
  // register, but the body renders the pinned `dmaRegs[2];` read, and agbcc sinks the plain DMA
  // stores out of the loop and serves that read from the last of them.
  test('a loop whose body renders a pinned access is judged whatever its condition tests', () => {
    const k: Expr = { k: 'var', name: 'k' };
    const counted = (body: Stmt[]): Stmt => ({
      k: 'while',
      cond: { k: 'bin', op: '>=', l: k, r: { k: 'const', value: 0 } },
      body: [...body, { k: 'assign', name: 'k', value: { k: 'bin', op: '-', l: k, r: { k: 'const', value: 1 } } }],
    });
    expect(() => checkReads(irReading([REG]), [counted([plainWord(), read(REG)])], ['k'])).toThrow(
      /a loop that drives a device register writes memory at an address the loop never changes in 'F'/,
    );
    // a pinned write in the body drives the device too
    expect(() => checkReads(irReading([], [], [0x4000020]), [counted([plainWord(), write(0x4000020)])], ['k'])).toThrow(
      /writes memory at an address/,
    );
    // a loop whose body renders no pinned access is not judged
    expect(() => checkReads(irReading([REG]), [read(REG), counted([plainWord()])], ['k'])).not.toThrow();
  });

  // A global every write of which the IR placed by its declaration is assigned volatile by the
  // header the recompile reads, though the tree spells it by its bare name.
  test('a poll assigning a global its declaration makes volatile is not refused', () => {
    const fn = irReading([REG]);
    const ops = fn.blocks[0].ops;
    const cell = mkValue(T.ptr(T.u(32)));
    ops.splice(
      ops.length - 1,
      0,
      mkOp('gaddr', { results: [cell], attrs: { sym: 'gWW' } }),
      mkOp('store', { operands: [cell, mkValue(T.u(32))], attrs: { off: 0, width: 4, declaredVolatile: true } }),
    );
    const assign: Stmt = { k: 'assign', name: 'gWW', value: { k: 'const', value: 1 } };
    expect(() => checkReads(fn, [pollWhile([assign])])).not.toThrow();
    // another global, whose writes the IR did not place by a declaration, is still refused
    expect(() => checkReads(fn, [pollWhile([{ ...assign, name: 'gFlag' }])])).toThrow(/writes memory at an address/);
  });

  // gcc's loop pass, `load_mems` with it, runs from `-O1`: compiled, agbcc `-O0` keeps
  // `while (((volatile u16 *)0x4000006)[0]) ((s32 *)0x3000000)[1] = 1;`'s store in the loop.
  test('agbcc at -O0, which runs no loop pass, judges no poll store', () => {
    const at = (level: string) => structureOptionsFor(targetFor('agbcc', ['-mthumb-interwork', level]).target, true);
    expect(() =>
      assertEffectsPreserved(irReading([REG]), sfnWith([pollWhile([plainWord()])]), at('-O0')),
    ).not.toThrow();
    expect(() => assertEffectsPreserved(irReading([REG]), sfnWith([pollWhile([plainWord()])]), at('-O2'))).toThrow(
      /writes memory at an address/,
    );
  });

  test('a plain store a poll may keep in the loop is not refused', () => {
    // its address moves with a local the loop assigns
    const walk: Stmt[] = [
      plainWord({ k: 'bin', op: '+', l: { k: 'const', value: 0x4000010 }, r: { k: 'var', name: 'i' } }),
      { k: 'assign', name: 'i', value: { k: 'bin', op: '+', l: { k: 'var', name: 'i' }, r: { k: 'const', value: 4 } } },
    ];
    expect(() => checkReads(irReading([REG]), [pollWhile(walk)], ['i'])).not.toThrow();
    // the loop makes a call
    expect(() => checkReads(irReading([REG]), [pollWhile([plainWord(), callStmt('g')])])).not.toThrow();
    // a byte store into the polled register's bytes: a byte aliases anything, and the bytes overlap
    const byte: Stmt = {
      k: 'store',
      lval: {
        k: 'index',
        base: { k: 'const', value: REG + 1 },
        idx: { k: 'const', value: 0 },
        width: 1,
        signed: false,
      },
      value: { k: 'const', value: 1 },
    };
    expect(() => checkReads(irReading([REG]), [pollWhile([byte])])).not.toThrow();
    // the store under an `if` of the loop: agbcc moves no cell that may trap out of a loop that
    // branches
    const guarded: Stmt = { k: 'if', cond: { k: 'var', name: 'k' }, then: [plainWord()], else: [] };
    expect(() => checkReads(irReading([REG]), [pollWhile([guarded])], ['k'])).not.toThrow();
    // a u16 store beside the u16 poll at another address proves nothing: refused
    const half: Stmt = {
      k: 'store',
      lval: at({ k: 'const', value: 0x4000010 }, false),
      value: { k: 'const', value: 1 },
    };
    expect(() => checkReads(irReading([REG]), [pollWhile([half])])).toThrow(/writes memory at an address/);
    // a loop that polls nothing pinned is not judged
    expect(() =>
      checkReads(
        irReading([REG]),
        [read(REG), { k: 'while', cond: { k: 'var', name: 'k' }, body: [plainWord()] }],
        ['k'],
      ),
    ).not.toThrow();
  });

  test('a fused guard’s credit licenses no re-run on a path', () => {
    expect(() => checkReads(irReading([REG, REG]), [read(REG), read(REG), fusedWhile(readAt(REG))])).toThrow(
      /emitted 3 reads of the device register at 0x4000006 on one path/,
    );
  });
});

// A read of an object the symbol map declares volatile (`declaredVolatile`, the `declared` placement)
// is an execution too: the tree spells it by the object's name, whose declaration qualifies it, so
// each render is a read the recompile makes. Counted for re-runs only, by the object it reads.
describe('assertEffectsPreserved — a read of a declared volatile object', () => {
  /** an IR fn whose entry block reads `gVolReg` once per entry of `reads`, stamped declared where
   *  the entry is true, plus `pinned` reads the lift pinned */
  const irReading = (reads: boolean[], pinned = 0): Fn => {
    const ops = [];
    const base = mkValue(T.ptr(T.u(16)));
    ops.push(mkOp('gaddr', { results: [base], attrs: { sym: 'gVolReg' } }));
    const read = (attrs: Record<string, boolean>) =>
      ops.push(
        mkOp('load', {
          operands: [base],
          results: [mkValue(T.u(16))],
          attrs: { off: 0, width: 2, signed: false, ...attrs },
        }),
      );
    reads.forEach((declared) => read(declared ? { declaredVolatile: true } : {}));
    Array.from({ length: pinned }, () => read({ volatile: true }));
    ops.push(mkOp('ret', {}));
    return {
      name: 'F',
      blocks: [{ params: [], ops }],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    };
  };
  const scalar: Expr = { k: 'var', name: 'gVolReg' };
  // `((volatile u16 *)&gVolReg)[i]`, or `((u16 *)&gVolReg)[i]`
  const element = (i: number, volatile = true): Expr => ({
    k: 'index',
    base: { k: 'cast', to: T.ptr(T.u(16)), e: { k: 'addr', name: 'gVolReg' }, ...(volatile ? { volatile: true } : {}) },
    idx: { k: 'const', value: i },
    width: 2,
    signed: false,
  });
  const use = (e: Expr): Stmt => ({ k: 'store', lval: { k: 'var', name: 'gOut' }, value: e });
  const checkReads = (fn: Fn, body: Stmt[]) => assertEffectsPreserved(fn, sfnWith(body));

  test('one read rendered twice in sequence fails', () => {
    expect(() => checkReads(irReading([true]), [use(scalar), use(scalar)])).toThrow(
      /emitted 2 reads of the volatile object 'gVolReg' on one path in 'F', where the asm makes 1/,
    );
  });

  test('one read spelled twice in one expression fails', () => {
    expect(() => checkReads(irReading([true]), [use({ k: 'bin', op: '*', l: scalar, r: scalar })])).toThrow(
      /emitted 2 reads of the volatile object 'gVolReg'/,
    );
  });

  test('one read rendered once in each of two exclusive arms passes', () => {
    const arms: Stmt = { k: 'if', cond: { k: 'var', name: 'c' }, then: [use(scalar)], else: [use(scalar)] };
    expect(() => checkReads(irReading([true]), [arms])).not.toThrow();
  });

  test('two reads license two renders, through any spelling of the object', () => {
    expect(() => checkReads(irReading([true, true]), [use(scalar), use(element(0))])).not.toThrow();
    expect(() => checkReads(irReading([true, true]), [use(element(0)), use(element(0)), use(scalar)])).toThrow(
      /emitted 3 reads of the volatile object 'gVolReg'/,
    );
  });

  test('a write to the object is not a read', () => {
    const write: Stmt = { k: 'store', lval: scalar, value: { k: 'const', value: 1 } };
    expect(() => checkReads(irReading([true]), [write, use(scalar)])).not.toThrow();
  });

  test('an unstamped read is not counted, rendered however often', () => {
    expect(() => checkReads(irReading([false]), [use(scalar), use(scalar)])).not.toThrow();
  });

  test('an object the asm also reads unstamped is not counted: its renders cannot be told apart', () => {
    expect(() => checkReads(irReading([true, false]), [use(scalar), use(scalar), use(scalar)])).not.toThrow();
  });

  test('a read the lift pinned through the object’s name may be rendered as one of its reads', () => {
    expect(() => checkReads(irReading([true], 1), [use(scalar), use(element(0))])).not.toThrow();
    expect(() => checkReads(irReading([true], 1), [use(scalar), use(scalar), use(scalar)])).toThrow(
      /emitted 3 reads of the volatile object 'gVolReg' on one path in 'F', where the asm makes 2/,
    );
  });

  test('a read spelled through a cast that drops the qualifier fails', () => {
    expect(() => checkReads(irReading([true]), [use(element(0, false))])).toThrow(
      /read of the volatile object 'gVolReg' in 'F' through a cast that drops its qualifier/,
    );
    // `(&gVolReg)[0]` is the same render: the printer casts a base that does not stride the access
    const bare: Expr = { ...(element(0) as Extract<Expr, { k: 'index' }>), base: { k: 'addr', name: 'gVolReg' } };
    expect(() => checkReads(irReading([true]), [use(bare)])).toThrow(/through a cast that drops its qualifier/);
  });

  test('a read never rendered is not refused', () => {
    expect(() => checkReads(irReading([true]), [])).not.toThrow();
  });
});

describe('assertEffectsPreserved — a write to a declared volatile object', () => {
  /** an IR fn whose entry block stores to `gVolReg` once per entry of `writes`, stamped declared
   *  where the entry is true */
  const irWriting = (writes: boolean[]): Fn => {
    const base = mkValue(T.ptr(T.u(16)));
    const value = mkValue(T.u(16));
    const ops = [
      mkOp('gaddr', { results: [base], attrs: { sym: 'gVolReg' } }),
      mkOp('const', { results: [value], attrs: { value: 1 } }),
      ...writes.map((declared) =>
        mkOp('store', {
          operands: [base, value],
          attrs: { off: 2, width: 2, ...(declared ? { declaredVolatile: true } : {}) },
        }),
      ),
      mkOp('ret', {}),
    ];
    return {
      name: 'F',
      blocks: [{ params: [], ops }],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    };
  };
  // `((volatile u16 *)&gVolReg)[1] = 1;`, or the same through `(u16 *)`
  const write = (volatile: boolean): Stmt => ({
    k: 'store',
    lval: {
      k: 'index',
      base: { k: 'cast', to: T.ptr(T.u(16)), e: { k: 'addr', name: 'gVolReg' }, ...(volatile ? { volatile } : {}) },
      idx: { k: 'const', value: 1 },
      width: 2,
      signed: false,
    },
    value: { k: 'const', value: 1 },
  });
  const check = (fn: Fn, body: Stmt[]) => assertEffectsPreserved(fn, sfnWith(body));

  test('a write spelled through a cast that drops the qualifier fails', () => {
    expect(() => check(irWriting([true, true]), [write(false), write(false)])).toThrow(
      /write to the volatile object 'gVolReg' in 'F' through a cast that drops its qualifier/,
    );
  });

  test('a write whose cast carries the qualifier passes', () => {
    expect(() => check(irWriting([true, true]), [write(true), write(true)])).not.toThrow();
  });

  test('an object the asm also writes unstamped is not checked', () => {
    expect(() => check(irWriting([true, false]), [write(false), write(false)])).not.toThrow();
  });
});

// A declared access whose address is a join names no one object: the compiler cross-jumps a store
// two arms make to two different volatile globals into one store through the joined address, and a
// loop walks a pointer along a volatile array. The tree spells it through a qualified cast of the
// joined pointer, which is an execution at no constant address.
describe('assertEffectsPreserved — a declared volatile access through a joined address', () => {
  /** `p = c ? &gRegA : &gRegB;`, then one access through `p` stamped declared: a store, or a read.
   *  `pinned` puts a read the lift pinned at a constant address ahead of it. `pointee` joins the
   *  pointer global `gP`'s value in place of `&gRegB`, an address no name spells. */
  const irJoined = (kind: 'store' | 'load', pinned = false, pointee = false): Fn => {
    const a = mkValue(T.ptr(T.u(16)));
    const b = mkValue(T.ptr(T.u(16)));
    const gp = mkValue(T.ptr(T.ptr(T.u(16))));
    const p = mkValue(T.ptr(T.u(16)));
    const reg = mkValue(T.ptr(T.u(16)));
    const attrs = { off: 0, width: 2, declaredVolatile: true };
    const join: Block = {
      params: [p],
      ops: [
        kind === 'store'
          ? mkOp('store', { operands: [p, mkValue(T.u(16))], attrs })
          : mkOp('load', { operands: [p], results: [mkValue(T.u(16))], attrs: { ...attrs, signed: false } }),
        mkOp('ret', {}),
      ],
    };
    const entry: Block = {
      params: [],
      ops: [
        ...(pinned
          ? [
              mkOp('const', { results: [reg], attrs: { value: 0x4000006 } }),
              mkOp('load', {
                operands: [reg],
                results: [mkValue(T.u(16))],
                attrs: { off: 0, width: 2, signed: false, volatile: true },
              }),
            ]
          : []),
        mkOp('gaddr', { results: [a], attrs: { sym: 'gRegA' } }),
        ...(pointee
          ? [
              mkOp('gaddr', { results: [gp], attrs: { sym: 'gP' } }),
              mkOp('load', { operands: [gp], results: [b], attrs: { off: 0, width: 4, signed: false } }),
            ]
          : [mkOp('gaddr', { results: [b], attrs: { sym: 'gRegB' } })]),
        mkOp('cond_br', {
          operands: [mkValue(T.s(32))],
          successors: [
            { block: join, args: [a] },
            { block: join, args: [b] },
          ],
        }),
      ],
    };
    return {
      name: 'F',
      blocks: [entry, join],
      writeOrder: undefined,
      slotHomes: undefined,
      paramEvidence: undefined,
      localObjects: undefined,
      asmLayout: undefined,
    };
  };
  const through = (addr: Expr): Expr => ({
    k: 'index',
    base: { k: 'cast', to: T.ptr(T.u(16)), e: addr, volatile: true },
    idx: { k: 'const', value: 0 },
    width: 2,
    signed: false,
  });
  // `*(volatile u16 *)0x4000006;`, `*(volatile u16 *)p = 1;` and `*(volatile u16 *)p;`
  const poll: Stmt = { k: 'exprstmt', value: through({ k: 'const', value: 0x4000006 }) };
  const store: Stmt = { k: 'store', lval: through({ k: 'var', name: 'p' }), value: { k: 'const', value: 1 } };
  const read: Stmt = { k: 'exprstmt', value: through({ k: 'var', name: 'p' }) };
  const check = (fn: Fn, body: Stmt[], behaviors: Parameters<typeof assertEffectsPreserved>[2] = {}) =>
    assertEffectsPreserved(fn, { ...sfnWith(body), locals: [{ name: 'p', type: T.ptr(T.u(16)) }] }, behaviors);

  test('a store through the join rendered once passes, beside a pinned read', () => {
    expect(() => check(irJoined('store', true), [poll, store])).not.toThrow();
  });

  test('a read through the join rendered once passes, beside a pinned read', () => {
    expect(() => check(irJoined('load', true), [poll, read])).not.toThrow();
  });

  test('one store through the join rendered twice in sequence fails', () => {
    expect(() => check(irJoined('store', true), [poll, store, store])).toThrow(
      /emitted 2 writes to device registers on one path in 'F', where the asm makes 1/,
    );
  });

  test('one read through the join rendered twice in sequence fails', () => {
    expect(() => check(irJoined('load', true), [poll, read, read])).toThrow(/on one path in 'F'/);
  });

  test('a store through the join rendered once in each of two exclusive arms passes', () => {
    const arms: Stmt = { k: 'if', cond: { k: 'var', name: 'c' }, then: [store], else: [store] };
    expect(() => check(irJoined('store', true), [poll, arms])).not.toThrow();
  });

  test('an access through a join no name spells fails as dropped with no qualified render', () => {
    expect(() => check(irJoined('store', true, true), [poll])).toThrow(/dropped a write to a device register in 'F'/);
    expect(() => check(irJoined('load', true, true), [poll])).toThrow(/dropped a read of a device register in 'F'/);
  });

  // `/unmerge` copies the join into its arms, where each store reaches its object by name, and a
  // store by name to an object the function writes declared is not counted.
  test('an access through a join of two named globals needs no qualified render', () => {
    expect(() => check(irJoined('store', true), [poll])).not.toThrow();
    expect(() => check(irJoined('load', true), [poll])).not.toThrow();
    expect(() => check(irJoined('store', true), [poll, store, store])).toThrow(/on one path in 'F'/);
  });

  test('the store does not stand for a read, nor the read for a store', () => {
    expect(() => check(irJoined('store', true), [poll, read])).toThrow(/in 'F'/);
    expect(() => check(irJoined('load', true), [poll, store])).toThrow(/in 'F'/);
  });

  test('the access is counted where the lift pinned nothing', () => {
    expect(() => check(irJoined('store'), [store])).not.toThrow();
    expect(() => check(irJoined('store'), [store, store])).toThrow(
      /emitted 2 writes to device registers on one path in 'F', where the asm makes 1/,
    );
    expect(() => check(irJoined('store', false, true), [])).toThrow(/dropped a write to a device register in 'F'/);
  });

  // `x = *(s16 *)&gS; x += *(volatile u8 *)&gS;` over `extern volatile s16 gS;`: agbcc's `ldrsh`
  // is a read the lift cannot stamp, so `gS`'s declared byte read is skipped under its own key,
  // and its qualified render is counted against that object's skipped reads.
  /** `fn` with a plain and a declared read of `gS` ahead of its entry block's ops, and a read of
   *  `gS` the lift pinned where `pinned` */
  const alsoReadingGS = (fn: Fn, pinned = false): Fn => {
    const gs = mkValue(T.ptr(T.s(16)));
    const off = { off: 0, signed: false };
    fn.blocks[0]!.ops.unshift(
      mkOp('gaddr', { results: [gs], attrs: { sym: 'gS' } }),
      mkOp('load', { operands: [gs], results: [mkValue(T.s(16))], attrs: { ...off, width: 2, signed: true } }),
      mkOp('load', {
        operands: [gs],
        results: [mkValue(T.u(8))],
        attrs: { ...off, width: 1, declaredVolatile: true },
      }),
      ...(pinned
        ? [mkOp('load', { operands: [gs], results: [mkValue(T.u(8))], attrs: { ...off, width: 1, volatile: true } })]
        : []),
    );
    return fn;
  };
  // `*(volatile u8 *)&gS;` and `gS;`
  const byte: Stmt = {
    k: 'exprstmt',
    value: {
      k: 'index',
      base: { k: 'cast', to: T.ptr(T.u(8)), e: { k: 'addr', name: 'gS' }, volatile: true },
      idx: { k: 'const', value: 0 },
      width: 1,
      signed: false,
    },
  };
  const byName: Stmt = { k: 'exprstmt', value: { k: 'var', name: 'gS' } };
  /** an IR fn that reads through a value no op defines, a parameter, once and pinned */
  const irThroughParameter = (): Fn => ({
    ...irJoined('load'),
    blocks: [
      {
        params: [],
        ops: [
          mkOp('load', {
            operands: [mkValue(T.ptr(T.u(16)))],
            results: [mkValue(T.u(16))],
            attrs: { off: 0, width: 2, signed: false, volatile: true },
          }),
          mkOp('ret', {}),
        ],
      },
    ],
  });

  test('a declared read of an object the asm also reads plain may render qualified beside the join', () => {
    const fn = alsoReadingGS(irJoined('load'));
    expect(() => check(fn, [byte, read])).not.toThrow();
    expect(() => check(fn, [read])).not.toThrow();
    expect(() => check(fn, [byte, byte, read])).toThrow(
      /emitted 2 qualified reads of the volatile object 'gS' on one path in 'F', where the asm makes 1/,
    );
  });

  test('a skipped read rendered by name leaves no second render to a read through another address', () => {
    expect(() => check(alsoReadingGS(irThroughParameter()), [byName, byName, read])).not.toThrow();
    expect(() => check(alsoReadingGS(irThroughParameter()), [byName, byName, read, read])).toThrow(
      /emitted 2 reads of device registers on one path in 'F', where the asm makes 1/,
    );
    expect(() => check(alsoReadingGS(irJoined('load')), [byName, byName, read, read])).toThrow(
      /emitted 2 reads of device registers on one path in 'F', where the asm makes 1/,
    );
  });

  test('a pinned read through a skipped object’s name is one of that object’s renders', () => {
    const fn = () => alsoReadingGS(irThroughParameter(), true);
    expect(() => check(fn(), [byte, byte, read])).not.toThrow();
    expect(() => check(fn(), [byName, byName, byName, read])).not.toThrow();
    expect(() => check(fn(), [byte, byte, byte, read])).toThrow(
      /emitted 3 qualified reads of the volatile object 'gS' on one path in 'F', where the asm makes 2/,
    );
    expect(() => check(fn(), [byte, read, read])).toThrow(
      /emitted 2 reads of device registers on one path in 'F', where the asm makes 1/,
    );
  });

  // `if (e) x = *(s16 *)&gS + *(volatile u8 *)&gS; if (c) y = gS; else y = gRegB;`: agbcc
  // cross-jumps the two arms' reads into one through the joined address, and `/unmerge` copies it
  // back into its arms, where the `gS` arm is one more qualified render of the skipped object.
  describe('a join that may be a skipped object', () => {
    /** the join of `&gS` and `&gRegB`, read once, beside a plain and a declared read of `gS` */
    const irJoiningGS = (): Fn => {
      const fn = irJoined('load');
      fn.blocks[0]!.ops.find((op) => op.attrs.sym === 'gRegA')!.attrs.sym = 'gS';
      return alsoReadingGS(fn);
    };
    const arm = (name: string): Stmt => ({ k: 'exprstmt', value: through({ k: 'addr', name }) });
    const copied: Stmt = { k: 'if', cond: { k: 'var', name: 'c' }, then: [arm('gS')], else: [arm('gRegB')] };

    test('the join copied into its arms renders the object once more than its own accesses', () => {
      expect(() => check(irJoiningGS(), [byte, copied])).not.toThrow();
      expect(() => check(irJoiningGS(), [byte, read])).not.toThrow();
      expect(() => check(irJoiningGS(), [byName, copied])).not.toThrow();
    });

    test('a third qualified render of the object on one path fails', () => {
      expect(() => check(irJoiningGS(), [byte, byte, copied])).toThrow(
        /emitted 3 qualified reads of the volatile object 'gS' on one path in 'F', where the asm makes 2/,
      );
    });

    test('the copied arm does not leave the join a render of its own on the same path', () => {
      expect(() => check(irJoiningGS(), [byte, arm('gS'), read])).toThrow(
        /emitted 3 qualified reads of device registers or volatile objects on one path in 'F', where the asm makes 2/,
      );
    });

    test('a join that cannot be the object adds nothing to its bound', () => {
      expect(() => check(alsoReadingGS(irJoined('load')), [byte, arm('gS'), arm('gRegB')])).toThrow(
        /emitted 2 qualified reads of the volatile object 'gS' on one path in 'F', where the asm makes 1/,
      );
    });
  });

  // `*(volatile u16 *)((u8 *)gP + i) = v;`: the offset is a parameter, which no op defines.
  test('a pointer global’s pointee moved by a parameter still owes a render', () => {
    const gp = mkValue(T.ptr(T.ptr(T.u(16))));
    const base = mkValue(T.ptr(T.u(16)));
    const addr = mkValue(T.ptr(T.u(16)));
    const entry: Block = {
      params: [],
      ops: [
        mkOp('gaddr', { results: [gp], attrs: { sym: 'gP' } }),
        mkOp('load', { operands: [gp], results: [base], attrs: { off: 0, width: 4, signed: false } }),
        mkOp('add', { operands: [base, mkValue(T.s(32))], results: [addr] }),
        mkOp('store', {
          operands: [addr, mkValue(T.u(16))],
          attrs: { off: 0, width: 2, declaredVolatile: true },
        }),
        mkOp('ret', {}),
      ],
    };
    const fn: Fn = { ...irJoined('store'), blocks: [entry] };
    expect(() => check(fn, [store])).not.toThrow();
    expect(() => check(fn, [])).toThrow(/dropped a write to a device register in 'F'/);
  });

  // `while (*(volatile u16 *)p != 160) gCount = 5;`: agbcc keeps the byte store in the loop where
  // the poll goes through a joined pointer, and `sunkStore` has no keep for it.
  test('a poll loop is judged only where the function counts something else', () => {
    const loop: Stmt = {
      k: 'while',
      cond: { k: 'bin', op: '!=', l: through({ k: 'var', name: 'p' }), r: { k: 'const', value: 160 } },
      body: [{ k: 'assign', name: 'gCount', value: { k: 'const', value: 5 } }],
    };
    const sinks = { pollStoreMotion: 'sinks' } as const;
    expect(() => check(irJoined('load'), [loop], sinks)).not.toThrow();
    expect(() => check(irJoined('load', true), [poll, loop], sinks)).toThrow(/a loop that drives a device register/);
  });
});
