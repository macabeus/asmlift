// UNIT tests for l3/pollpin.ts: the write the effect contract names as moved out of a loop that
// drives a device is spelled `volatile` (and marked `loopPinned`) rather than refused, each
// compiler by its own motion, with every plain read of its cell agbcc would merge it into, and the
// contract's refusal stands where no spelling states the qualifier.
//
// Hand-built IR + hand-built AST, as effects-contract.test.ts builds them.
import { describe, expect, test } from 'vitest';

import { ContractError, assertEffectsPreserved, irEffectsOnce, movedAccesses } from '../src/contracts';
import { type Fn, mkOp, mkValue } from '../src/ir/core';
import { type IrType, T } from '../src/ir/types';
import type { Expr, SFn, Stmt } from '../src/l3/ast';
import { pinMovedWrites } from '../src/l3/pollpin';

const REG = 0x4000006;
const CELL = 0x4000010;

/** an IR fn whose entry block makes one pinned u16 load of REG, then the plain `stores` (a word at
 *  each constant address, or at a named global's own address) */
const ir = (stores: (number | string)[] = []): Fn => {
  const ops = [];
  const reg = mkValue(T.ptr(T.u(16)));
  ops.push(mkOp('const', { results: [reg], attrs: { value: REG } }));
  ops.push(
    mkOp('load', {
      operands: [reg],
      results: [mkValue(T.u(16))],
      attrs: { off: 0, width: 2, signed: false, volatile: true },
    }),
  );
  for (const at of stores) {
    const base = mkValue(T.ptr(T.s(32)));
    ops.push(
      typeof at === 'number'
        ? mkOp('const', { results: [base], attrs: { value: at } })
        : mkOp('gaddr', { results: [base], attrs: { sym: at } }),
    );
    ops.push(mkOp('store', { operands: [base, mkValue(T.s(32))], attrs: { off: 0, width: 4 } }));
  }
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

const sfn = (body: Stmt[], locals: string[] = []): SFn => ({
  name: 'F',
  params: [],
  locals: locals.map((name) => ({ name, type: T.s(32) })),
  retType: T.void(),
  body,
});

const word = (addr: number, volatile = false): Extract<Expr, { k: 'index' }> => ({
  k: 'index',
  base: { k: 'cast', to: T.ptr(T.s(32)), e: { k: 'const', value: addr }, ...(volatile ? { volatile: true } : {}) },
  idx: { k: 'const', value: 0 },
  width: 4,
  signed: true,
});
const pollRead: Expr = {
  k: 'index',
  base: { k: 'cast', to: T.ptr(T.u(16)), volatile: true, e: { k: 'const', value: REG } },
  idx: { k: 'const', value: 0 },
  width: 2,
  signed: false,
};
const store = (lval: Expr, value = 1): Stmt => ({ k: 'store', lval, value: { k: 'const', value } });
const poll = (body: Stmt[]): Stmt => ({ k: 'while', cond: pollRead, body });

const sinks = { pollStoreMotion: 'sinks' } as const;
const hoists = { pollStoreMotion: 'hoists' } as const;

/** the store statements of a body, nested ones included */
const stores = (stmts: readonly Stmt[]): Extract<Stmt, { k: 'store' }>[] =>
  stmts.flatMap((s) =>
    s.k === 'store' ? [s] : s.k === 'while' || s.k === 'dowhile' ? stores(s.body) : s.k === 'if' ? stores(s.then) : [],
  );
const pinnedAccess = (e: Expr): boolean =>
  e.k === 'index' && e.loopPinned === true && e.base.k === 'cast' && e.base.volatile === true;
const qualifiedKept = (s: Extract<Stmt, { k: 'store' }>): boolean => pinnedAccess(s.lval);

describe('pinMovedWrites', () => {
  test('a plain store agbcc would sink out of a poll is spelled volatile, and the contract passes', () => {
    const fn = ir([CELL]);
    const tree = sfn([poll([store(word(CELL))])]);
    expect(() => assertEffectsPreserved(fn, tree, sinks)).toThrow(ContractError);
    const out = pinMovedWrites(fn, tree, sinks);
    expect(stores(out.body).map(qualifiedKept)).toEqual([true]);
    // the input tree is not touched
    expect(stores(tree.body).map(qualifiedKept)).toEqual([false]);
  });

  test('the store IDO or KMC would hoist ahead of the poll is pinned by the same pass', () => {
    const fn = ir([CELL]);
    const out = pinMovedWrites(fn, sfn([poll([store(word(CELL))])]), hoists);
    expect(stores(out.body).map(qualifiedKept)).toEqual([true]);
  });

  test('a target that moves no store pins nothing', () => {
    const fn = ir([CELL]);
    const tree = sfn([poll([store(word(CELL))])]);
    expect(pinMovedWrites(fn, tree, {})).toBe(tree);
    expect(pinMovedWrites(fn, tree, { ...sinks, keepsLoopInvariantReads: true })).toBe(tree);
  });

  test('a loop that drives the device from its body is pinned whatever its condition tests', () => {
    const fn = ir([CELL]);
    const k: Expr = { k: 'var', name: 'k' };
    const loop: Stmt = {
      k: 'while',
      cond: { k: 'bin', op: '>=', l: k, r: { k: 'const', value: 0 } },
      body: [
        store(word(CELL)),
        { k: 'exprstmt', value: pollRead },
        { k: 'assign', name: 'k', value: { k: 'bin', op: '-', l: k, r: { k: 'const', value: 1 } } },
      ],
    };
    const out = pinMovedWrites(fn, sfn([loop], ['k']), sinks);
    expect(stores(out.body).map(qualifiedKept)).toEqual([true]);
  });

  test('a global the loop assigns by name becomes a volatile store through its address', () => {
    const fn = ir(['gW']);
    const out = pinMovedWrites(fn, sfn([poll([{ k: 'assign', name: 'gW', value: { k: 'const', value: 1 } }])]), sinks);
    const [s] = stores(out.body);
    expect(qualifiedKept(s)).toBe(true);
    expect(s.lval).toMatchObject({ k: 'index', width: 4, base: { e: { k: 'addr', name: 'gW' }, to: T.ptr(T.s(32)) } });
    // no store at the global's own address in the IR: no width to spell it by, so refused
    expect(() =>
      pinMovedWrites(ir(), sfn([poll([{ k: 'assign', name: 'gW', value: { k: 'const', value: 1 } }])]), sinks),
    ).toThrow(/a loop that drives a device register writes memory at an address/);
  });

  test('every plain store to the cell is pinned with the one the contract names', () => {
    const fn = ir([CELL, CELL]);
    const out = pinMovedWrites(fn, sfn([poll([store(word(CELL), 1), store(word(CELL), 2)])]), sinks);
    expect(stores(out.body).map(qualifiedKept)).toEqual([true, true]);
  });

  // COMPILED on agbcc -O2: `while (*(volatile s32 *)P & 1) ((volatile u16 *)C)[0] = ((u16 *)C)[0] +
  // a;` writes C once after the loop. loop.c merges the qualified store into the plain read met
  // first. sa3's Sio32MultiLoadMain (`((s32 *)&g)[4] = ((s32 *)&g)[4] + …` in a do-while) compiled
  // to the same bytes plain, with the store pinned, and with the store and the read pinned.
  test('a plain read of the cell in the loop is pinned with the store', () => {
    const fn = ir([CELL]);
    const tree = sfn([
      poll([
        { k: 'store', lval: word(CELL), value: { k: 'bin', op: '+', l: word(CELL), r: { k: 'const', value: 1 } } },
      ]),
    ]);
    const [s] = stores(pinMovedWrites(fn, tree, sinks).body);
    expect(qualifiedKept(s)).toBe(true);
    expect(s.value.k === 'bin' && pinnedAccess(s.value.l)).toBe(true);
    // the input tree is not touched
    const [orig] = stores(tree.body);
    expect(orig.value.k === 'bin' && pinnedAccess(orig.value.l)).toBe(false);
    // the read pinned alone is no plain access, and a device read the IR never made
    expect(() =>
      assertEffectsPreserved(
        fn,
        sfn([
          poll([
            {
              k: 'store',
              lval: { ...word(CELL, true), loopPinned: true },
              value: { k: 'bin', op: '+', l: word(CELL, true), r: { k: 'const', value: 1 } },
            },
          ]),
        ]),
        sinks,
      ),
    ).toThrow(/emitted 1 reads/);
    // a qualified read of it is no such access
    const kept = sfn([
      poll([
        {
          k: 'store',
          lval: word(CELL),
          value: { k: 'bin', op: '+', l: word(CELL, true), r: { k: 'const', value: 1 } },
        },
      ]),
    ]);
    const fnRead = ir([CELL]);
    fnRead.blocks[0].ops.splice(
      fnRead.blocks[0].ops.length - 1,
      0,
      ...(() => {
        const base = mkValue(T.ptr(T.s(32)));
        return [
          mkOp('const', { results: [base], attrs: { value: CELL } }),
          mkOp('load', { operands: [base], results: [mkValue(T.s(32))], attrs: { off: 0, width: 4, volatile: true } }),
        ];
      })(),
    );
    expect(stores(pinMovedWrites(fnRead, kept, sinks).body).map(qualifiedKept)).toEqual([true]);
  });

  test('the contract judges a qualified store beside a plain access of its cell as moved', () => {
    // COMPILED on agbcc -O2 (-mthumb-interwork -fhex-asm): `while (*(volatile u16 *)0x4000006) { x
    // = *(s32 *)0x4000010; *(volatile s32 *)0x4000010 = x + 1; }` loads the cell once ahead of the
    // loop and stores it once after it. The verifier holds this rule itself, so a pinned store that
    // a later rewrite leaves beside a plain read is refused wherever the count runs.
    const fn = ir([CELL]);
    const base = mkValue(T.ptr(T.s(32)));
    fn.blocks[0].ops.splice(
      2,
      0,
      mkOp('const', { results: [base], attrs: { value: CELL } }),
      mkOp('load', { operands: [base], results: [mkValue(T.s(32))], attrs: { off: 0, width: 4 } }),
    );
    const x: Expr = { k: 'var', name: 'x' };
    const body = (pinned: Stmt): Stmt[] => [poll([{ k: 'assign', name: 'x', value: word(CELL) }, pinned])];
    const plus1: Expr = { k: 'bin', op: '+', l: x, r: { k: 'const', value: 1 } };
    const pinned: Stmt = { k: 'store', lval: { ...word(CELL, true), loopPinned: true }, value: plus1 };
    const tree = sfn(body(pinned), ['x']);
    const read = (tree.body[0] as Extract<Stmt, { k: 'while' }>).body[0] as Extract<Stmt, { k: 'assign' }>;
    expect(movedAccesses(fn, tree, sinks)).toEqual([pinned, read.value]);
    expect(movedAccesses(fn, tree, sinks)[1]).toBe(read.value);
    expect(() => assertEffectsPreserved(fn, tree, sinks)).toThrow(
      /drives a device register writes memory at an address/,
    );
    const out = pinMovedWrites(fn, sfn(body({ k: 'store', lval: word(CELL), value: plus1 }), ['x']), sinks);
    const [x0] = (out.body[0] as Extract<Stmt, { k: 'while' }>).body;
    expect(x0.k === 'assign' && pinnedAccess(x0.value)).toBe(true);
  });

  test('every moved write of the tree is named at once and pinned in one map', () => {
    const OTHER = 0x4000020;
    const fn = ir([CELL, OTHER]);
    const tree = sfn([poll([store(word(CELL), 1), store(word(OTHER), 2)])]);
    expect(movedAccesses(fn, tree, sinks)).toHaveLength(2);
    expect(stores(pinMovedWrites(fn, tree, sinks).body).map(qualifiedKept)).toEqual([true, true]);
    expect(movedAccesses(fn, tree, {})).toEqual([]);
  });

  test('a pinned store is no device write to the effect count', () => {
    const fn = ir([CELL]);
    const out = pinMovedWrites(fn, sfn([poll([store(word(CELL))])]), sinks);
    expect(() => assertEffectsPreserved(fn, out, sinks)).not.toThrow();
    // the same qualified spelling unmarked is a device write the IR never made
    const unmarked = sfn([poll([store(word(CELL, true))])]);
    expect(() => assertEffectsPreserved(fn, unmarked, sinks)).toThrow(/emitted 1 writes to/);
  });

  // COMPILED on agbcc -O2: `do { *(s32 *)0x3000010 = a; } while (--n >= 0);` keeps the store in the
  // loop followed by `gX = n;`, `x = a + 2;` (x read later), `return n;`, a trailing `return;`, or
  // nothing at a function's end; it writes the cell once after the loop where the loop ends an `if`
  // arm, ends a function an earlier `return` leaves, or is followed by another loop's top label.
  // `prescan_loop` gives `load_mems` no cell where the insn after the loop is not a label.
  test('agbcc moves nothing out of a do-while whose end no label follows', () => {
    const OTHER = 0x4000020;
    const fn = ir([CELL, OTHER]);
    const loop = (): Stmt => ({ k: 'dowhile', cond: pollRead, body: [store(word(CELL))] });
    const named = (body: Stmt[]) => movedAccesses(fn, sfn(body, ['x']), sinks).length;
    const x: Expr = { k: 'var', name: 'x' };
    expect(named([loop(), store(word(OTHER))])).toBe(0);
    // a local the function never reads may be deleted, and then what follows it follows the loop
    const setX: Stmt = { k: 'assign', name: 'x', value: { k: 'const', value: 2 } };
    expect(named([loop(), setX, store(word(OTHER))])).toBe(1);
    expect(named([loop(), setX, { k: 'store', lval: word(OTHER), value: x }])).toBe(0);
    expect(named([loop()])).toBe(0);
    expect(named([loop(), { k: 'return' }])).toBe(0);
    expect(named([{ k: 'if', cond: x, then: [{ k: 'return' }], else: [] }, loop()])).toBe(1);
    expect(named([{ k: 'if', cond: x, then: [loop()], else: [] }, store(word(OTHER))])).toBe(1);
    expect(named([loop(), loop()])).toBe(1);
    // IDO and KMC hoist the store ahead of the loop whatever follows it
    expect(movedAccesses(fn, sfn([loop(), store(word(OTHER))]), hoists)).toHaveLength(1);
  });

  // COMPILED on agbcc -O2: `do { *(vu32 *)A = a; s += *(vs32 *)B; } while (REG != 160); return s;`
  // keeps the store (no label ends the loop) but reads B once ahead of it when B is plain.
  test('a do-while whose end no label follows keeps its store plain and pins the reads beside it', () => {
    const RAM = 0x3000010;
    const OTHER = 0x4000020;
    const fn = ir([CELL, OTHER]);
    const tree = sfn(
      [
        { k: 'dowhile', cond: pollRead, body: [store(word(CELL)), { k: 'assign', name: 's', value: word(RAM) }] },
        store(word(OTHER)),
      ],
      ['s'],
    );
    const [st, s] = (pinMovedWrites(fn, tree, sinks).body[0] as Extract<Stmt, { k: 'dowhile' }>).body;
    expect(st.k === 'store' && pinnedAccess(st.lval)).toBe(false);
    expect(s.k === 'assign' && pinnedAccess(s.value)).toBe(true);
  });

  // COMPILED on agbcc -O2 (`synthetic:dmadoloop`): `do { DMA[0] = src; DMA[2] = M; DMA[2]; gC = gC +
  // 3; } while (--n >= 0);` keeps the read of gC beside its store: a cell the loop writes is no
  // invariant, so the read stays plain with the store.
  test('a do-while whose end no label follows names no read of a cell it writes', () => {
    const fn = ir([CELL, 'gC']);
    const gC: Expr = { k: 'var', name: 'gC' };
    const bump: Stmt = { k: 'assign', name: 'gC', value: { k: 'bin', op: '+', l: gC, r: { k: 'const', value: 3 } } };
    const tree = sfn([{ k: 'dowhile', cond: pollRead, body: [store(word(CELL)), bump] }, store(word(0x4000020))]);
    expect(movedAccesses(fn, tree, sinks)).toEqual([]);
    const [st, as] = (pinMovedWrites(fn, tree, sinks).body[0] as Extract<Stmt, { k: 'dowhile' }>).body;
    expect(st.k === 'store' && pinnedAccess(st.lval)).toBe(false);
    expect(as).toEqual(bump);
  });

  // COMPILED on agbcc -O2: `do { *(vs32 *)A = a; s += *(vs32 *)A; } while (REG != 160); return s;`
  // reads A after the store each time round, but with the read plain cse forwards the stored value
  // and the loop loads nothing; and the same through a global by its name.
  test('a do-while whose end no label follows pins a read its cell is written before', () => {
    const fn = ir([CELL, 'gC']);
    const tree = sfn(
      [
        {
          k: 'dowhile',
          cond: pollRead,
          body: [store(word(CELL)), { k: 'assign', name: 's', value: word(CELL) }],
        },
        store(word(0x4000020)),
      ],
      ['s'],
    );
    const [st, s] = (pinMovedWrites(fn, tree, sinks).body[0] as Extract<Stmt, { k: 'dowhile' }>).body;
    expect(st.k === 'store' && pinnedAccess(st.lval)).toBe(false);
    expect(s.k === 'assign' && pinnedAccess(s.value)).toBe(true);
    const gC: Expr = { k: 'var', name: 'gC' };
    const byName = sfn(
      [
        {
          k: 'dowhile',
          cond: pollRead,
          body: [
            store(word(CELL)),
            { k: 'assign', name: 'gC', value: { k: 'const', value: 1 } },
            { k: 'assign', name: 's', value: gC },
          ],
        },
        store(word(0x4000020)),
      ],
      ['s'],
    );
    expect(movedAccesses(fn, byName, sinks)).toEqual([gC]);
  });

  test('an assignment to a global register variable writes no memory a loop pass moves', () => {
    const fn = ir([CELL]);
    fn.blocks[0].ops.splice(
      2,
      0,
      mkOp('gaddr', { results: [mkValue(T.ptr(T.u(32)))], attrs: { sym: 'greg_r8', globalRegister: 'r8' } }),
    );
    const bump: Stmt = { k: 'assign', name: 'greg_r8', value: { k: 'const', value: 3 } };
    const tree = sfn([poll([bump])]);
    expect(movedAccesses(fn, tree, sinks)).toEqual([]);
    expect(pinMovedWrites(fn, tree, sinks)).toBe(tree);
    // nor does it keep IDO from hoisting a store beside it, as a write through a symbol would
    expect(movedAccesses(fn, sfn([poll([store(word(CELL)), bump])]), hoists)).toHaveLength(1);
  });

  test('the merge rule finds the cell of a global however its address is spelled', () => {
    const fn = ir();
    const u16At = (base: Expr, volatile: boolean): Extract<Expr, { k: 'index' }> => ({
      k: 'index',
      base: volatile ? { k: 'cast', to: T.ptr(T.u(16)), volatile: true, e: base } : base,
      idx: { k: 'const', value: 1 },
      width: 2,
      signed: false,
    });
    const gA: Expr = { k: 'addr', name: 'gA' };
    // `(u32)&gA + 2 - 2`, a base the printer casts to `u16 *`
    const offset: Expr = {
      k: 'bin',
      op: '-',
      l: { k: 'bin', op: '+', l: { k: 'cast', to: T.u(32), e: gA }, r: { k: 'const', value: 2 } },
      r: { k: 'const', value: 2 },
    };
    const tree = sfn(
      [
        poll([
          { k: 'store', lval: { ...u16At(gA, true), loopPinned: true }, value: { k: 'const', value: 1 } },
          { k: 'assign', name: 'x', value: u16At(offset, false) },
        ]),
      ],
      ['x'],
    );
    expect(() => assertEffectsPreserved(fn, tree, sinks)).toThrow(ContractError);
    const [, x] = (pinMovedWrites(fn, tree, sinks).body[0] as Extract<Stmt, { k: 'while' }>).body;
    expect(x.k === 'assign' && x.value.k === 'index' && x.value.loopPinned).toBe(true);
    // A byte of the halfword is another cell: `rtx_equal_p` compares the MEM's mode, so agbcc merges
    // nothing into the store, which the byte read conflicts with and keeps.
    const byte: Expr = {
      k: 'index',
      base: { k: 'cast', to: T.ptr(T.u(8)), e: gA },
      idx: { k: 'const', value: 2 },
      width: 1,
      signed: false,
    };
    const beside = sfn(
      [
        poll([
          { k: 'store', lval: { ...u16At(gA, true), loopPinned: true }, value: { k: 'const', value: 1 } },
          { k: 'assign', name: 'x', value: byte },
        ]),
      ],
      ['x'],
    );
    expect(movedAccesses(fn, beside, sinks)).toEqual([]);
    expect(() => assertEffectsPreserved(fn, beside, sinks)).not.toThrow();
  });

  // COMPILED on agbcc -O2: `while (*(vu16 *)0x4000006 != 160) { *(vu16 *)A = a; s += *(vs32
  // *)0x3000010; }` reads 0x3000010 each time round, and with that read plain loads it once ahead of
  // the loop, whether A is 0x4000004 or 0x3000012 (inside the word read): a poll-store pin that left
  // the read plain would print that loop.
  test('a plain read at a fixed address beside a moved store is pinned with it', () => {
    const RAM = 0x3000010;
    const half = (addr: number): Extract<Expr, { k: 'index' }> => ({
      k: 'index',
      base: { k: 'cast', to: T.ptr(T.u(16)), e: { k: 'const', value: addr } },
      idx: { k: 'const', value: 0 },
      width: 2,
      signed: false,
    });
    for (const at of [CELL, RAM + 2]) {
      const fn = ir([at]);
      const tree = sfn(
        [
          poll([
            { k: 'store', lval: half(at), value: { k: 'var', name: 'a' } },
            { k: 'assign', name: 's', value: word(RAM) },
          ]),
        ],
        ['a', 's'],
      );
      const [, s] = (pinMovedWrites(fn, tree, sinks).body[0] as Extract<Stmt, { k: 'while' }>).body;
      expect(s.k === 'assign' && pinnedAccess(s.value)).toBe(true);
      const [h] = (pinMovedWrites(fn, tree, hoists).body[0] as Extract<Stmt, { k: 'while' }>).body;
      expect(h.k === 'store' && pinnedAccess(h.lval)).toBe(true);
    }
    // a loop whose stores are kept names no read: the poll-read pin owns its reads
    const kept = sfn([poll([store(word(CELL, true)), { k: 'assign', name: 's', value: word(RAM) }])], ['s']);
    expect(movedAccesses(ir(), kept, sinks)).toEqual([]);
  });

  // COMPILED on agbcc -O2: `extern volatile s32 gW; while (*(vu16 *)0x4000006 != 160) gW = gW + x;`
  // keeps the read and the store in the loop. A global read by its bare name has no access node to
  // qualify, so neither is pinned and the contract's refusal stands; so too for another global's.
  test('a global read by its bare name beside a moved store is refused', () => {
    const gW: Expr = { k: 'var', name: 'gW' };
    const bump = (read: Expr): Stmt[] => [
      poll([{ k: 'assign', name: 'gW', value: { k: 'bin', op: '+', l: read, r: { k: 'var', name: 'x' } } }]),
    ];
    for (const read of [gW, { k: 'var', name: 'gOther' } satisfies Expr]) {
      expect(() => pinMovedWrites(ir(['gW']), sfn(bump(read), ['x']), sinks)).toThrow(
        /a loop that drives a device register writes memory at an address/,
      );
    }
    expect(() =>
      pinMovedWrites(
        ir([CELL]),
        sfn([poll([store(word(CELL)), { k: 'exprstmt', value: { k: 'var', name: 'gOther' } }])]),
        hoists,
      ),
    ).toThrow(ContractError);
  });

  // COMPILED on agbcc -O2: `((volatile struct S *)p)->field_6 = a;` is `ldrh; strh`, and
  // `((volatile u16 *)p)[3] = a;` a lone `strh`. A volatile member store's own read is in the tree
  // already, as the dead read the frontend renders, so a member pin would read the cell twice.
  test('a struct member narrower than a word is not pinned, and the refusal stands', () => {
    const S: IrType = {
      kind: 'struct',
      name: 'S',
      size: 16,
      fields: [
        { name: 'field_6', off: 6, type: T.u(16) },
        { name: 'field_12', off: 12, type: T.s(32) },
      ],
    };
    const p: Expr = { k: 'var', name: 'p' };
    const member = (name: string): Stmt => ({
      k: 'store',
      lval: { k: 'field', base: p, name },
      value: { k: 'const', value: 1 },
    });
    const tree = (name: string): SFn => ({ ...sfn([poll([member(name)])]), params: [{ name: 'p', type: T.ptr(S) }] });
    expect(() => pinMovedWrites(ir(), tree('field_6'), sinks)).toThrow(ContractError);
    const [w] = (pinMovedWrites(ir(), tree('field_12'), sinks).body[0] as Extract<Stmt, { k: 'while' }>).body;
    expect(w.k === 'store' && w.lval.k === 'field' && w.lval.loopPinned).toBe(true);
  });

  test('one read of the IR side serves the query and the count, and the count leaves it as it was', () => {
    const fn = ir([CELL]);
    const side = irEffectsOnce(fn);
    expect(side()).toBe(side());
    const devices = new Map(side().irDevices);
    const out = pinMovedWrites(fn, sfn([poll([store(word(CELL))])]), sinks, side);
    assertEffectsPreserved(fn, out, sinks, side());
    expect(side().irDevices).toEqual(devices);
  });
});
