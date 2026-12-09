// L3 pass: spell `volatile` the write the compiler's loop pass would move out of a loop that drives
// a device (contracts.ts `sunkPollStore`), so the recompile makes it each time round, as the
// machine did.
//
// WHY A PIN AND NOT A REFUSAL. The effect contract judges a loop that polls or drives a device
// register over the tree as the recompile would read it, and names a plain write at an address the
// loop never changes that the compiler's own loop rule moves: agbcc's `load_mems` keeps the cell in
// a register and writes it once after the loop (loop.c:8877), IDO 7.1 and KMC gcc 2.7.2 write it
// once ahead of it (target.ts `pollStoreMotion`). The machine made that write each time round, so
// the compiler that built it did not move it — the source had it qualified (a `vu16 *` DMA channel,
// a `volatile` global the lift cannot see), or something the tree does not show kept it (sa3's
// `Sio32MultiLoadMain` keeps a counter by the `int` alias set it shares with a read). Either way a
// `volatile` spelling of exactly that write is CORRECT C: the qualifier only restricts what a
// compiler may do with an access, so every execution of the qualified write is one of the plain
// one, and none is moved. It is the spelling the source most likely had, and the only one that
// keeps the write where the machine made it; where something else kept it, it costs bytes and never
// an access.
//
// WHICH WRITES. Only the one the contract names, then again until it names none: pinning every
// device store of a function is what frontend/device-pins.ts declines for the per-object policy,
// because a qualified base refuses the variations that home it (`synthetic:dmastride`,
// `synthetic:dmaptrsrc`). Each compiler's own motion decides what is named (contracts.ts
// `movedWrite`), so a target that moves no store at its flags (mwcc, any `-O0`) pins nothing.
//
// HOW IT IS SPELLED. A store through an indexed access takes the qualifier on its deref cast
// (volstore.ts `qualifiedAccess`), a struct member through the pointer it is reached by
// (`qualifiedMemoryAccess`), and a global assigned by its bare name becomes `*(volatile T *)&g`, T
// the width and signedness every store the IR makes at the global's own address agrees on. The
// pinned store is marked `kept`: its IR store is plain, so the effect count reads the qualified
// render as the plain write it is and not as a device register's (contracts.ts `effectsInExpr`).
//
// REFUSES, leaving the contract's own refusal standing, where no spelling states the qualifier: a
// member of a named global (`gSym.f`, whose declaration owns its qualifiers), a member whose
// pointer has no type to cast, and a global whose stores the IR makes at more than one width or at
// none.
import { type EffectBehaviors, MovedWriteError, assertEffectsPreserved, qualifiedAccessChain } from '../contracts';
import { globalCellOf } from '../ir/alias';
import type { Fn, Op, Value } from '../ir/core';
import { type IrType, T, scalarTypeForAccess } from '../ir/types';
import { cellAddress } from './address';
import { type Expr, type SFn, type Stmt, exprEquals, stmtChildren, walkExprs } from './ast';
import { declaredTypes, exprCType } from './typing';
import { qualifiedMemoryAccess } from './volstore';

type Write = MovedWriteError['write'];

/** No tree has more plain writes in its loops than this; past it the contract's refusal stands. */
const MAX_PINS = 64;

/**
 * `sfn` with every write the effect contract names as moved out of its loop spelled `volatile`,
 * and the contract run over the result: what it returns has passed `assertEffectsPreserved` with
 * `behaviors`, and what it throws is that contract's refusal, the moved write's own where no
 * spelling can state the qualifier. Read-only: the input tree is not touched.
 */
export function pinMovedWrites(fn: Fn, sfn: SFn, behaviors: EffectBehaviors = {}): SFn {
  let tree = sfn;
  for (let n = 0; ; n++) {
    try {
      assertEffectsPreserved(fn, tree, behaviors);
      return tree;
    } catch (e) {
      if (!(e instanceof MovedWriteError) || n >= MAX_PINS) {
        throw e;
      }
      const pins = cellPins(e.write, fn, tree);
      if (pins === null) {
        throw e;
      }
      tree = { ...tree, body: replaced(tree.body, pins) };
    }
  }
}

/** The pins that keep the cell `w` writes in the loop: `w` and every other plain write to that cell
 *  in the outermost loop holding it, each spelled qualified. Null where one cannot be spelled so, or
 *  where that loop reads the cell plain.
 *
 *  A WRITE PINNED ALONE IS NOT KEPT where a plain access of its cell comes first in the loop. agbcc's
 *  loop pass takes the first access of a cell it meets as the cell's, merges every later one whose
 *  address is the same RTL with it, qualifier or not (loop.c:8766-8773, `rtx_equal_p`), and asks
 *  only that first one whether it is volatile (8934). COMPILED: `while (*(volatile s32 *)P & 1)
 *  ((volatile u16 *)C)[0] = ((u16 *)C)[0] + a;` writes C once after the loop, as the plain spelling
 *  does, and `{ ((u16 *)C)[0] = a; ((volatile u16 *)C)[0] = b; }` would too. So every plain write
 *  to the cell is pinned with it, and a plain read of it refuses: qualified, that read would be a
 *  device access the effect count cannot place. The scope is the outermost loop around the write,
 *  since the pass gathers the cells of a loop's every insn, an inner loop's included. */
function cellPins(w: Write, fn: Fn, sfn: SFn): Map<Stmt, Stmt> | null {
  const vt = declaredTypes(sfn);
  const typeOf = (x: Expr) => exprCType(x, vt);
  const pinned = pinnedWrite(w, fn, typeOf);
  if (pinned === null || pinned.k !== 'store') {
    return null;
  }
  const cell = pinned.lval;
  const scope = outermostLoop(sfn.body, w) ?? [w];
  const pins = new Map<Stmt, Stmt>([[w, pinned]]);
  const targets = new Set<Expr>();
  for (const st of everyStmt(scope)) {
    if (st.k === 'store') {
      targets.add(st.lval);
    }
    const writesCell =
      st !== w &&
      ((st.k === 'assign' && w.k === 'assign' && st.name === w.name) ||
        (st.k === 'store' && sameCell(qualified(st.lval, typeOf), cell)));
    if (writesCell && !(st.k === 'store' && qualifiedAccessChain(st.lval))) {
      const also = pinnedWrite(st as Write, fn, typeOf);
      if (also === null) {
        return null;
      }
      pins.set(st, also);
    }
  }
  for (const e of walkExprs(scope)) {
    const read =
      (w.k === 'assign' && e.k === 'var' && e.name === w.name) ||
      ((e.k === 'index' || e.k === 'field') &&
        !targets.has(e) &&
        !qualifiedAccessChain(e) &&
        sameCell(qualified(e, typeOf), cell));
    if (read) {
      return null;
    }
  }
  return pins;
}

/** `e` spelled through a `volatile` pointee, the same node where it already is (or cannot be). */
function qualified(e: Expr, typeOf: (x: Expr) => IrType | undefined): Expr {
  const q = qualifiedMemoryAccess(e, typeOf);
  return q === null || exprEquals(q, e) ? e : q;
}

/** Do two qualified accesses name one cell: one spelling, or bytes of one constant address that
 *  overlap? */
function sameCell(a: Expr, b: Expr): boolean {
  if (exprEquals(a, b)) {
    return true;
  }
  const at = cellAddress(a);
  const by = cellAddress(b);
  return at !== null && by !== null && a.k === 'index' && b.k === 'index' && at < by + b.width && by < at + a.width;
}

/** `w` spelled through a `volatile` pointee and marked `kept`, or null where no spelling states it. */
function pinnedWrite(w: Write, fn: Fn, typeOf: (x: Expr) => IrType | undefined): Stmt | null {
  if (w.k === 'assign') {
    const t = storedType(fn, w.name);
    if (t === null) {
      return null;
    }
    const lval: Expr = {
      k: 'index',
      base: { k: 'cast', to: T.ptr(t.type), volatile: true, e: { k: 'addr', name: w.name } },
      idx: { k: 'const', value: 0 },
      width: t.width,
      signed: t.signed,
    };
    return { k: 'store', lval, value: w.value, kept: true };
  }
  const lval = qualifiedMemoryAccess(w.lval, typeOf);
  // A named global's member comes back as it went in: its declaration owns its qualifiers.
  return lval === null || exprEquals(lval, w.lval) ? null : { ...w, lval, kept: true };
}

/** The statements of the outermost loop in `stmts` that holds `s`, a `for`'s update included. */
function outermostLoop(stmts: readonly Stmt[], s: Stmt): Stmt[] | undefined {
  for (const st of stmts) {
    const inner = st.k === 'for' ? [st.init, ...st.inc, ...st.body] : stmtChildren(st);
    if (!everyStmt(inner).includes(s)) {
      continue;
    }
    return st.k === 'while' || st.k === 'dowhile' || st.k === 'for' ? [st] : outermostLoop(inner, s);
  }
  return undefined;
}

/** Every statement in `stmts`, nested ones (a `for`'s init and update too) included. */
function everyStmt(stmts: readonly Stmt[]): Stmt[] {
  return stmts.flatMap((s) => [s, ...everyStmt(s.k === 'for' ? [s.init, ...s.inc, ...s.body] : stmtChildren(s))]);
}

/** The one width and signedness of every store the IR makes at global `name`'s own address, as the
 *  access type that writes it; null where it makes none there, or stores of two widths. */
function storedType(fn: Fn, name: string): { type: IrType; width: number; signed: boolean } | null {
  const defs = new Map<Value, Op>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.results.forEach((r) => defs.set(r, op));
    }
  }
  let found: { width: number; signed: boolean } | null = null;
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.opcode !== 'store') {
        continue;
      }
      const cell = globalCellOf(defs, op.operands[0], (op.attrs.off as number | undefined) ?? 0);
      if (cell?.name !== name || cell.byte !== 0) {
        continue;
      }
      const width = op.attrs.width as number;
      const signed = op.attrs.signed === true && width < 4;
      if (found !== null && (found.width !== width || found.signed !== signed)) {
        return null;
      }
      found = { width, signed };
    }
  }
  return found === null ? null : { ...found, type: scalarTypeForAccess(found.width, found.signed) };
}

/** `stmts` with each statement `pins` names (by identity) replaced, wherever it is nested. */
function replaced(stmts: readonly Stmt[], pins: ReadonlyMap<Stmt, Stmt>): Stmt[] {
  const list = (xs: readonly Stmt[]): Stmt[] => xs.map(one);
  const one = (s: Stmt): Stmt => {
    const to = pins.get(s);
    if (to !== undefined) {
      return to;
    }
    switch (s.k) {
      case 'if':
        return { ...s, then: list(s.then), else: list(s.else) };
      case 'while':
      case 'dowhile':
        return { ...s, body: list(s.body) };
      case 'for':
        return { ...s, init: one(s.init), inc: list(s.inc), body: list(s.body) };
      case 'switch':
        return {
          ...s,
          cases: s.cases.map((c) => ({ ...c, body: list(c.body) })),
          ...(s.default ? { default: list(s.default) } : {}),
        };
      default:
        return s;
    }
  };
  return list(stmts);
}
