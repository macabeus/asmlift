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
// WHICH WRITES. Every one the contract names (contracts.ts `movedAccesses`), in one tree map, and
// then the contract runs once over the result as its verifier. Pinning every device store of a
// function is what frontend/device-pins.ts declines for the per-object policy, because a
// qualified base refuses the variations that home it (`synthetic:dmastride`,
// `synthetic:dmaptrsrc`). Each compiler's own motion decides what is named (contracts.ts
// `movedWrite`), so a target that moves no store at its flags (mwcc, any `-O0`) pins nothing.
// agbcc moves a qualified write with a plain access of its cell (contracts.ts `mergedWithPlain`),
// so the contract names that cell's plain reads too and they are pinned together (sa3's
// `Sio32MultiLoadMain`: `((s32 *)&g)[4] = ((s32 *)&g)[4] + …` takes the qualifier on both sides).
// Every other plain read at a fixed address in such a loop is named too (contracts.ts
// `invariantReads`): the compiler loads it once ahead of the loop, and the poll-read pin
// (frontend/poll-reads.ts) leaves it to the refusal this pass answers. A global read by its bare
// name has no access node to qualify, so a loop that reads one, its written global's or another's,
// stays refused: where any named access has no spelling, nothing is pinned.
//
// HOW IT IS SPELLED. A store through an indexed access takes the qualifier on its deref cast
// (volstore.ts `qualifiedAccess`), a struct member through the pointer it is reached by
// (`qualifiedMemoryAccess`), and a global assigned by its bare name becomes `*(volatile T *)&g`, T
// the width and signedness every store the IR makes at the global's own address agrees on. A read
// takes the qualifier as a store's target does. Each pinned access is marked `loopPinned`: its IR
// access is plain, so the effect count reads the qualified render as the plain access it is and
// not as a device register's (contracts.ts `effectsInExpr`).
//
// REFUSES, leaving the contract's own refusal standing, where no spelling states the qualifier: a
// member of a named global (`gSym.f`, whose declaration owns its qualifiers), a member whose
// pointer has no type to cast, a store to a member narrower than a word (agbcc reads it first, so
// the pin would add a read), a global read by its bare name, and a global whose stores the IR makes
// at more than one width or at none.
import {
  type EffectBehaviors,
  type IrEffects,
  type MemoryWrite,
  assertEffectsPreserved,
  irEffectsOnce,
  movedAccesses,
  qualifiedAccessChain,
} from '../contracts';
import { globalCellOf } from '../ir/alias';
import type { Fn, Op, Value } from '../ir/core';
import { type IrType, T, intWidth, scalarTypeForAccess } from '../ir/types';
import {
  type Expr,
  type SFn,
  type Stmt,
  exprEquals,
  mapExprChildren,
  mapFusedGuardTests,
  mapStmtExprs,
  mapStmtLists,
} from './ast';
import { declaredTypes, exprCType } from './typing';
import { qualifiedMemoryAccess } from './volstore';

/**
 * `sfn` with every write the effect contract names as moved out of its loop spelled `volatile`,
 * with the plain reads moved with them, and the contract run over the result: what it returns has
 * passed `assertEffectsPreserved` with `behaviors`, and what it throws is that contract's refusal,
 * a moved write's own where no spelling can state the qualifier. Read-only: the input tree is not
 * touched. `ir` is `fn`'s side of the contract (contracts.ts `irEffectsOnce`); a caller judging
 * several trees of one unchanged `fn` passes the same one to each.
 */
export function pinMovedWrites(
  fn: Fn,
  sfn: SFn,
  behaviors: EffectBehaviors = {},
  ir: () => IrEffects = irEffectsOnce(fn),
): SFn {
  const moved = movedAccesses(fn, sfn, behaviors, ir);
  const vt = declaredTypes(sfn);
  const typeOf = (x: Expr) => exprCType(x, vt);
  const pins = new Map<Stmt, Stmt>();
  const readPins = new Map<Expr, Expr>();
  for (const a of moved) {
    if (a.k === 'store' && qualifiedAccessChain(a.lval)) {
      continue; // named for the plain access of its cell beside it, which is pinned instead
    }
    const pinned = a.k === 'store' || a.k === 'assign' ? pinnedWrite(a, fn, typeOf) : pinnedAccess(a, typeOf);
    if (pinned === null) {
      // A read the contract names beside a moved write is refused only through that write: an
      // access left plain while its loop's writes are pinned would let the loop through.
      assertEffectsPreserved(fn, sfn, behaviors, ir());
      return sfn;
    }
    if (a.k === 'store' || a.k === 'assign') {
      pins.set(a, pinned as Stmt);
    } else {
      readPins.set(a, pinned as Expr);
    }
  }
  const tree = pins.size === 0 && readPins.size === 0 ? sfn : { ...sfn, body: replaced(sfn.body, pins, readPins) };
  assertEffectsPreserved(fn, tree, behaviors, ir());
  return tree;
}

/** `w` spelled through a `volatile` pointee and marked `loopPinned`, or null where no spelling
 *  states it, or where it already is qualified (named because its cell is also accessed plain). */
function pinnedWrite(w: MemoryWrite, fn: Fn, typeOf: (x: Expr) => IrType | undefined): Stmt | null {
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
      loopPinned: true,
    };
    return { k: 'store', lval, value: w.value };
  }
  // agbcc reads a `volatile` struct member narrower than a word before it stores it (COMPILED -O2:
  // `((volatile struct S *)p)->field_6 = a;` is `ldrh; strh`, `((volatile u16 *)p)[3] = a;` a lone
  // `strh`). The machine's own read is already in the tree, as the dead read the frontend renders,
  // so a member pin would read the cell twice where the machine read it once.
  if (w.lval.k === 'field') {
    const t = typeOf(w.lval);
    if (t === undefined || (intWidth(t) ?? 32) < 32) {
      return null;
    }
  }
  const lval = pinnedAccess(w.lval, typeOf);
  return lval === null ? null : { ...w, lval };
}

/** The access `e` spelled through a `volatile` pointee and marked `loopPinned`, or null where no
 *  spelling states it, or where it already is qualified. */
function pinnedAccess(e: Expr, typeOf: (x: Expr) => IrType | undefined): Expr | null {
  const q = qualifiedMemoryAccess(e, typeOf);
  // A named global's member comes back as it went in: its declaration owns its qualifiers.
  return q === null || exprEquals(q, e) || (q.k !== 'index' && q.k !== 'field') ? null : { ...q, loopPinned: true };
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
      // a FLOAT stored there has no integer access type, and through one C would convert it
      if (op.operands[1].type.kind === 'float') {
        return null;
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

/** `stmts` with each statement `pins` names (by identity) replaced, wherever it is nested, and
 *  then each expression `reads` names. */
function replaced(stmts: readonly Stmt[], pins: ReadonlyMap<Stmt, Stmt>, reads: ReadonlyMap<Expr, Expr>): Stmt[] {
  const one = (s: Stmt): Stmt => {
    const to = pins.get(s);
    if (to !== undefined) {
      return to;
    }
    const m = mapStmtLists(s, (l) => l.map(one));
    return m.k === 'for' ? { ...m, init: one(m.init), inc: m.inc.map(one) } : m;
  };
  const read = (e: Expr): Expr => reads.get(e) ?? mapExprChildren(e, read);
  const written = stmts.map(one);
  // mapStmtExprs recurses into nested statements itself; a fused guard's test renders the reads
  // its loop's condition does, and is keyed alike.
  return reads.size === 0 ? written : written.map((s) => mapFusedGuardTests(mapStmtExprs(s, read), read));
}
