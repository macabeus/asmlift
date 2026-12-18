// asmlift — stage boundary contracts: semantic POSTCONDITIONS enforced in production at the
// stage boundaries, in every entry path (decompile / decompileTraced / the cli's
// decompileRanked / decompileWithReport).
// A pass that regresses fails AT its boundary with a diagnostic, not three stages later as
// wrong C.
import { constAddressOf, globalBaseOf } from './ir/alias';
import { type Fn, type Op, type Value, calleeName, reachableBlocks } from './ir/core';
import { placedAt } from './ir/discipline';
import { MEM_BASE_OPS } from './ir/opcodes';
import { type IrType, T, memberOf, typeToString } from './ir/types';
import { cellAddress, qualifiedBase } from './l3/address';
import {
  type BinOp,
  type Expr,
  type SFn,
  type Stmt,
  calleeOf,
  caseGotoViolation,
  exprEquals,
  isLoop,
  switchArmSuccessors,
} from './l3/ast';
import {
  assignsIn,
  exprChildren,
  fieldSpellsDot,
  gapReasonFor,
  mapExprChildren,
  mentionedName,
  stmtChildren,
  stmtExprs,
  stmtLists,
  taintOverAssigns,
  walkExprs,
} from './l3/ast';
import { mentionedLocals } from './l3/mentions';
import { localAddresses } from './l3/storage';
import { declaredTypes, derefStrideOk, exprCType } from './l3/typing';
import { castOffDeclaration, qualifiedMemoryAccess } from './l3/volstore';
import { pollStoreMotionAt } from './target';

export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

// An `unknown` may hide NESTED inside a pointer (`ptr(unknown)` prints as `unk32 *` — uncompilable,
// since `unk32` isn't a real typedef). Check the whole type, not just its top-level kind.
function hasUnknown(t: IrType): boolean {
  return t.kind === 'unknown' || (t.kind === 'ptr' && hasUnknown(t.to));
}

/** Post type-recovery: no SSA value may still be `unknown` (at any depth). Recovery is total by
 *  construction (it defaults every residual to s32), so a surviving `unknown` means a recovery pass
 *  stopped short — caught here, before it poisons a downstream type decision or the emitted
 *  signature. */
export function assertTypesRecovered(fn: Fn): void {
  const check = (v: Value, what: string) => {
    if (hasUnknown(v.type)) {
      throw new ContractError(`type recovery left ${what} unknown in '${fn.name}'`);
    }
  };
  for (const b of fn.blocks) {
    b.params.forEach((p, i) => check(p, `param #${i}`));
    for (const op of b.ops) {
      op.results.forEach((r, i) => check(r, `${op.opcode} result #${i}`));
    }
  }
}

/** Post structuring: the AST must reference no unresolved name. The structurer emits the sentinel
 *  var `"?"` when it cannot resolve a value (a dropped def, or an opcode it has no lowering for),
 *  which would print as uncompilable source. Fail at the boundary instead of emitting garbage.
 *
 *  `undefined` is the same failure from the other side — not a spelling the structurer chooses
 *  (`Expr` declares `name: string`) but a `varName.get(v)!` whose value was never adopted, printing
 *  as the token `undefined`. Both are checked on every ROUTE a name takes into the AST, and those
 *  are not all expressions: `var` / `addr` / `field` / `call` carry one, and so does an `assign`'s
 *  DESTINATION — a bare string field the expression walk never reaches. */
export function assertResolved(sfn: SFn): void {
  // Derived from the shared exprChildren/stmtExprs/stmtChildren traversal so no statement kind
  // can be missed. A gap `marker` is annotate-mode's DESIGNED spelling of an unresolved value
  // ("resolved" by construction); only its args could still hide a stray name — and args are
  // exactly its children.
  const badName = (n: string | undefined): boolean => n === '?' || n === undefined;
  // Every Expr kind that CARRIES a name, not just `var` — each is read through the same
  // `map.get(d)!` / `attrs.x as string` and prints straight into the source. `carriesName` is asked
  // separately because an ABSENT name is the case being caught: keying off `nameOf` alone refuses nothing.
  const carriesName = (e: Expr): boolean =>
    e.k === 'var' ||
    e.k === 'addr' ||
    e.k === 'field' ||
    (e.k === 'call' && typeof e.fn === 'string') ||
    e.k === 'postincr';
  const nameOf = (e: Expr): string | undefined =>
    e.k === 'call' ? calleeOf(e) : e.k === 'marker' ? undefined : (e as { name?: string }).name;
  const badExpr = (e: Expr): boolean => (carriesName(e) && badName(nameOf(e))) || exprChildren(e).some(badExpr);
  // An `assign`'s DESTINATION is a bare string field, so the expression walk never reaches it.
  const badStmt = (s: Stmt): boolean =>
    (s.k === 'assign' && badName(s.name)) || stmtExprs(s).some(badExpr) || stmtChildren(s).some(badStmt);
  if (sfn.body.some(badStmt)) {
    throw new ContractError(
      `structuring left an unresolved name ('?' or one never adopted) in '${sfn.name}' — ` +
        `a dropped def, an unlowered opcode, or a name the structurer assumed the naming pipeline gave it`,
    );
  }
}

// ── effects: executed once, never dropped ──────────────────────────────────────────────────
//
// The three contracts around this one are about TYPING and SPELLABILITY. Nothing checked the
// property the structurer's materialization model exists to preserve: an execution the asm makes
// must happen exactly as often in the emitted source. Its two failure modes are the two that hurt
// most — asmlift's first rule is that a loud failure beats a silently wrong answer, and both of
// these are silent:
//
//   • DROPPED — a call the asm makes has no counterpart in the tree at all;
//   • RE-RUN  — inlining a call's value at more than one render position (or a structuring copy
//     that duplicates a region onto a single path) makes one call execute twice. The round that
//     recovered switch fall-through hit exactly this shape, and only an adversarial reviewer
//     caught it.
//
// What is counted is what each render executes (ir/discipline.ts `counted`): a call, a memory access
// the lift pinned (the `device` placement), whose qualified spelling the recompile performs once per
// render, and a read of an object the symbol map declares volatile (`declared`), which the tree
// spells by the object's name. A store to such an object is checked for its spelling only.
// Deliberately narrow beyond that, so it never declines a function that is fine:
//
//   • CALLS AND QUALIFIED ACCESSES only. A plain load legitimately re-renders (that is the whole point
//     of the inline-at-use model, and the alias gate governs it); a plain store is checked by
//     neither direction because the readability DCE pass is allowed to drop a provably dead one.
//   • PER PATH, not per tree. Structuring may legitimately emit one block twice — two exclusive
//     switch arms sharing a body, a duplicated return merge, an exit tail copied into each
//     `if (…) { …; return; }` that leaves a loop — and each path still executes it once. So the
//     duplication rule compares the maximum over syntactic root-to-leaf paths (a branch takes the
//     max of its arms, a loop body counts once, a fall-through arm chains into the next, and a
//     `return` ends its path) against the IR's static count. What follows a statement every path
//     leaves is on no path, so it is refused rather than left uncounted: it is code the asm never
//     ran, and a region duplicated there would pass the count unseen.
//   • Names the IR does not have are ignored. A call through a register names no callee, so every
//     one is counted under the single key `call:(*pointer)`: the count holds for indirect calls as
//     a whole, and a pass that makes one of them call what another calls goes unseen.
//   • A pinned access is keyed by whether it reads or writes, and by the constant address both sides
//     can read off it — the IR's base and offset, the tree's `cellAddress` — or `?` where a side
//     cannot. A read never stands for a write. A `?` render may stand for any pinned access and a
//     `?` access may render at any address, and each render is one execution, so both rules are
//     Hall's condition over that compatibility: the renders on a path at any set of addresses are
//     at most those addresses' accesses plus the `?` accesses, and the accesses at any set of
//     addresses have at least as many renders there plus the `?` renders. An access through a named
//     global is counted for re-runs and never as dropped: its qualifier may be the global's
//     declaration, which leaves nothing in the tree.
//   • A declared read is keyed by the object it reads, and counted for re-runs only. The tree side
//     counts each access whose address is that object's name plus arithmetic, once, however it is
//     spelled — `gSym`, `gSym[i]`, `gSym.f`, `gPtr->f`, a `volatile` cast through `&gSym` — and
//     never a store target. An access whose base is another access is the inner one's: through
//     `gPtr->arr[i]` the object is read once. One that reaches the object through a cast with no
//     `volatile` — the tree's own, or the one the printer puts on a base that does not stride the
//     access (l3/volstore.ts `castOffDeclaration`) — is a plain read the compiler may hoist or
//     delete, and is refused. Objects the asm also reads unstamped are skipped, since nothing tells
//     their renders apart. A pinned access through the object's name may render as one of its
//     reads.
//   • A declared store is not counted: it renders at its own position, once. One spelled through a
//     cast with no `volatile` is a plain store the compiler may delete or sink, and is refused, as
//     the read is. Objects the asm also writes unstamped are skipped, as for reads.
//   • A skipped access the tree spells through a qualified cast of the object's address is one
//     execution of that object's. So where pinned accesses are judged, the qualified renders of a
//     skipped object on a path are at most its skipped accesses plus the pinned accesses through
//     its name, which leave the count at `?` for that one, plus the accesses through a join of
//     named globals that may be that object's, which a tree that copies the join into its arms
//     spells so. None is owed: each may render by the object's name, so that many qualified
//     renders pass whichever of them they are. A copied join's render spends the join's unit, so
//     every qualified render of one direction on a path, a skipped object's or not, is counted
//     under one key too, and is at most the accesses those bounds are made of.
//   • A declared access whose address names no one object — a join of two globals' addresses, a
//     pointer a loop steps along the object, a pointer global's pointee — has no name to render by:
//     the tree spells it through a qualified cast of that address. So it is counted as a pinned
//     access at no constant address is, read or write. Where every address it may be is a named
//     global's, it is counted for re-runs only, as a pinned access through a named global is: a
//     tree that copies the join into its arms (`/unmerge`) reaches each object by its name. A
//     function that counts nothing but such accesses is not judged for poll stores. KNOWN GAP:
//     `sunkStore` has no keep for a poll through a pointer read from memory or a join of symbols,
//     beside which agbcc keeps a byte store in the loop (`while (*gP != 160) gCount = 5;`), and
//     names that store in a function that counts anything else, so l3/pollpin.ts spells it
//     volatile: correct C, where the plain spelling would have kept the bytes.
/** Executions per key: `call:<target>`, or `call:(*pointer)` for every call through a register;
 *  `device:r:<0xaddress>` for a pinned read and `device:w:<0xaddress>` for a pinned write, with `?`
 *  for the address where the counting side cannot read one; `declared:<object>`; or, on the tree
 *  side, `skipped:r:<object>` and `skipped:w:<object>` for a qualified render of a skipped object,
 *  and `qualified:r` and `qualified:w` for every render one of those or a `device:` key counts. */
type EffectCounts = Map<string, number>;

/** per-key combine of two count maps (`sum` for sequence, `max` for exclusive alternatives) */
function combine(a: EffectCounts, b: EffectCounts, f: (x: number, y: number) => number): EffectCounts {
  const out = new Map(a);
  for (const [k, v] of b) {
    out.set(k, f(out.get(k) ?? 0, v));
  }
  return out;
}

const DECLARED = 'declared:';
const STRIPPED = 'stripped:';
const STRIPPED_WRITE = 'stripped-write:';
/** The one callee key every indirect call is counted under: no identifier can spell it. */
const INDIRECT_CALL = '(*pointer)';
type Direction = 'r' | 'w';
const deviceKey = (dir: Direction, addr: number | null): string =>
  `device:${dir}:${addr === null ? '?' : `0x${addr.toString(16)}`}`;
/** A qualified render of an object some of whose accesses the count skips, read or write. */
const skippedKey = (dir: Direction, object: string): string => `skipped:${dir}:${object}`;
/** Every qualified render no declaration places, a skipped object's or a pinned access's. */
const qualifiedKey = (dir: Direction): string => `qualified:${dir}`;

/** Is this access spelled through a `volatile` pointee? A dot member qualifies through the element
 *  or member it selects from, any other access through its own base's cast chain. */
export function qualifiedAccessChain(e: Expr): boolean {
  if (e.k === 'index') {
    return qualifiedBase(e.base);
  }
  if (e.k === 'field') {
    return fieldSpellsDot(e)
      ? (e.base.k === 'index' || e.base.k === 'field') && qualifiedAccessChain(e.base)
      : qualifiedBase(e.base);
  }
  return false;
}

/** The global an access's address is named by: its base through casts, address arithmetic and the
 *  element or member a dot member selects from, down to `&gSym`, or to a `gSym` that spells its own
 *  address — an array's name, which decays to it (`addresses`), or the struct a dot member selects
 *  from (`dotted`). Any other bare `gSym` is the object's VALUE: `*(u16 *)gPtr` reads what the
 *  pointer points at, not the pointer, so the access names no object. Null too when the base is
 *  anything else — another access, a local. */
function accessedObject(base: Expr, addresses: ReadonlySet<string>, dotted = false): string | null {
  switch (base.k) {
    case 'var':
      return dotted || addresses.has(base.name) ? base.name : null;
    case 'addr':
      return base.name;
    case 'cast':
      return accessedObject(base.e, addresses);
    case 'bin':
      return base.op === '+' || base.op === '-'
        ? (accessedObject(base.l, addresses) ?? accessedObject(base.r, addresses))
        : null;
    default:
      return null;
  }
}

/** What the tree side reads a render against: the objects whose every read the asm makes is
 *  declared, those whose every write is, and the rendered C type of an expression, which decides
 *  where the printer casts. */
interface TreeContext {
  /** the function's name, for a refusal's message */
  name: string;
  /** its parameters and locals: an assignment to any other name writes a global */
  locals: ReadonlySet<string>;
  declared: ReadonlySet<string>;
  written: ReadonlySet<string>;
  /** The skipped objects, each by the {@link skippedKey} of the direction it is skipped in. */
  skipped: ReadonlySet<string>;
  typeOf: (e: Expr) => IrType | undefined;
  /** The names whose bare spelling is the object's address: the array-declared globals the
   *  structurer subscripts by name (SFn.globals), and the array or struct statics it defines. */
  addresses: ReadonlySet<string>;
  /** Filled by the count: each guard-fused loop the tree holds, by its guard's `site`, one entry
   *  per copy of the loop ({@link fusedGuardCredit}). */
  fusedCopies: Map<number, FusedCopy[]>;
  /** How the compiler moves a plain store out of a poll loop ({@link sunkPollStore}), or undefined
   *  where it moves none at these flags. */
  motion: 'sinks' | 'hoists' | undefined;
  /** The locals the function assigns once, a constant: the address a base spelled through one
   *  denotes ({@link sunkPollStore}'s overlap). */
  literalLocals: ReadonlyMap<string, number>;
  /** The global register variables the function names (`greg_r8`): an assignment to one sets a
   *  register, and writes no memory a loop pass could move. */
  registers: ReadonlySet<string>;
  /** The `do … while` loops agbcc's loop pass moves nothing out of ({@link unlabelledExitsOf}). */
  unlabelledExits: ReadonlySet<Stmt>;
}

/** every call under `e`, counted by target name; every qualified memory access, by the address it
 *  denotes, or by its object where that object's reads are declared, and not at all where it is a
 *  write the object's declaration places; and every other access and bare global read, by the
 *  object it names — under `stripped:` (`stripped-write:` for a store target) where the access
 *  reaches a declared object through a cast that drops its qualifier. `selected` marks an element or member a dot
 *  member selects from: that is a part of the one access the member spells, not an access of its
 *  own. `named` marks the base of an access: a `gSym` there is the access's address, counted with
 *  it. `target` marks a store's target, which is a write. A `loopPinned` access (l3/ast.ts
 *  `LoopPinned`) is the plain access the IR makes, and no qualified one. `shallow` counts `e`
 *  alone, none of its sub-expressions: the write of a cell update and its read back, whose address
 *  its first read counts. */
function effectsInExpr(
  e: Expr,
  into: EffectCounts,
  ctx: TreeContext,
  selected = false,
  named = false,
  target = false,
  shallow = false,
): void {
  const bump = (k: string) => into.set(k, (into.get(k) ?? 0) + 1);
  // `--lv` reads its cell and writes it: the read is its child, walked below like any read, and the
  // write is the cell alone as a store's target — its address is the read's, evaluated once. The
  // cell is counted read a SECOND time, alone. That is no one compiler's count but the least one
  // above the asm's: a volatile `--lv` compiles to 3 reads on agbcc, 2 on gcc 2.7.2 and KMC gcc and
  // 1 on IDO 7.1 and mwcc (l3/preincr.ts `cell-not-volatile`), and the asm a fold reads made 1. So
  // a volatile cell's update is refused on every toolchain — conservative on IDO 7.1 and mwcc,
  // where l3/preincr.ts offers none either. A plain cell's reads are counted by no key the asm's
  // side checks.
  if (e.k === 'cellupdate') {
    effectsInExpr(e.lv, into, ctx, false, false, true, true);
    effectsInExpr(e.lv, into, ctx, false, false, false, true);
  }
  const access = e.k === 'index' || e.k === 'field';
  const loopPinned = access && e.loopPinned === true;
  const inner = access && !selected ? dotSelectedAccess(e) : null;
  const object =
    inner === null ? null : accessedObject(inner.base, ctx.addresses, inner.k === 'field' && fieldSpellsDot(inner));
  const ofDeclared = object !== null && !target && ctx.declared.has(object);
  const writesDeclared = object !== null && target && ctx.written.has(object);
  if (e.k === 'call') {
    bump(`call:${calleeOf(e) ?? INDIRECT_CALL}`);
  } else if (!selected && !loopPinned && qualifiedAccessChain(e)) {
    const dir = target ? 'w' : 'r';
    if (object !== null && ctx.skipped.has(skippedKey(dir, object))) {
      bump(skippedKey(dir, object));
      bump(qualifiedKey(dir));
    } else if (ofDeclared) {
      bump(`${DECLARED}${object}`);
    } else if (!writesDeclared) {
      bump(deviceKey(dir, cellAddress(e)));
      bump(qualifiedKey(dir));
    }
  } else if (!selected && target && access) {
    if (writesDeclared && castOffDeclaration(e, ctx.typeOf)) {
      bump(`${STRIPPED_WRITE}${object}`);
    }
  } else if (!selected && access) {
    if (object !== null) {
      bump(`${ofDeclared && castOffDeclaration(e, ctx.typeOf) ? STRIPPED : DECLARED}${object}`);
    }
  } else if (!target && e.k === 'var' && !(named && (selected || ctx.addresses.has(e.name)))) {
    // A bare name is a read of the object's value unless it spells the address of an access, which
    // counts it: the struct a dot member selects from, or an array's decayed name.
    bump(`${DECLARED}${e.name}`);
  }
  if (shallow) {
    return;
  }
  const partOfThis = e.k === 'field' && fieldSpellsDot(e);
  exprChildren(e).forEach((c) =>
    effectsInExpr(c, into, ctx, partOfThis && c === e.base, access && c === e.base ? true : named && !access, false),
  );
}

type Access = Extract<Expr, { k: 'index' } | { k: 'field' }>;

/** A dot member's innermost access, past the element or member it selects from: its base is the
 *  address of the one access the member spells. */
function dotSelectedAccess(e: Access): Access {
  if (e.k === 'field' && fieldSpellsDot(e) && (e.base.k === 'index' || e.base.k === 'field')) {
    return dotSelectedAccess(e.base);
  }
  return e;
}

/** The executions on the paths through a statement list, split by how each path LEAVES it: falling off
 *  the end, or by a `return`, `break`, `continue` or case-end `goto` (`end`, which leaves every loop
 *  up to its switch arm and then the switch). Null when no path leaves that way. Each is the
 *  per-name maximum over the paths of that kind. */
interface PathCounts {
  through: EffectCounts | null;
  ret: EffectCounts | null;
  brk: EffectCounts | null;
  cont: EffectCounts | null;
  end: EffectCounts | null;
}

const sum = (a: EffectCounts, b: EffectCounts): EffectCounts => combine(a, b, (x, y) => x + y);
const most = (...xs: (EffectCounts | null)[]): EffectCounts | null =>
  xs.reduce<EffectCounts | null>((acc, x) => (x === null ? acc : acc === null ? x : combine(acc, x, Math.max)), null);
/** `c` run ahead of every path of `p` */
const after = (c: EffectCounts, p: PathCounts): PathCounts => ({
  through: p.through && sum(c, p.through),
  ret: p.ret && sum(c, p.ret),
  brk: p.brk && sum(c, p.brk),
  cont: p.cont && sum(c, p.cont),
  end: p.end && sum(c, p.end),
});
/** `a` then `b`: only a path that falls off the end of `a` reaches `b` */
const seq = (a: PathCounts, b: PathCounts): PathCounts =>
  a.through === null
    ? a
    : {
        through: b.through && sum(a.through, b.through),
        ret: most(a.ret, b.ret && sum(a.through, b.ret)),
        brk: most(a.brk, b.brk && sum(a.through, b.brk)),
        cont: most(a.cont, b.cont && sum(a.through, b.cont)),
        end: most(a.end, b.end && sum(a.through, b.end)),
      };
/** whichever of the alternatives runs */
const either = (...ps: PathCounts[]): PathCounts => ({
  through: most(...ps.map((p) => p.through)),
  ret: most(...ps.map((p) => p.ret)),
  brk: most(...ps.map((p) => p.brk)),
  cont: most(...ps.map((p) => p.cont)),
  end: most(...ps.map((p) => p.end)),
});
const falls = (c: EffectCounts): PathCounts => ({ through: c, ret: null, brk: null, cont: null, end: null });

/** One copy of a guard-fused loop: the reads its deleted guard's test renders that its own
 *  condition renders too (`credit`, each key capped at the condition's count), and the condition's
 *  own reads (`cond`). Only the device reads, the one kind the dropped rule counts by render. */
interface FusedCopy {
  credit: EffectCounts;
  cond: EffectCounts;
}

/** The qualified reads in `m` no declaration places: the pinned ones, and a skipped object's. */
const deviceReads = (m: EffectCounts): EffectCounts =>
  new Map([...m].filter(([k]) => k.startsWith('device:r:') || k.startsWith('skipped:r:')));

type Loop = Extract<Stmt, { k: 'while' } | { k: 'dowhile' } | { k: 'for' }>;

/** The statements a loop runs each time round: its body, and a `for`'s update. */
const loopStmts = (s: Loop): Stmt[] => (s.k === 'for' ? [...s.body, ...s.inc] : s.body);

/** Every statement in `stmts`, nested ones included. */
function everyStmt(stmts: readonly Stmt[]): Stmt[] {
  return stmts.flatMap((s) => [s, ...everyStmt(stmtChildren(s))]);
}

/** A statement that writes memory, or a global by its bare name. */
export type MemoryWrite = Extract<Stmt, { k: 'store' } | { k: 'assign' }>;
type Write = MemoryWrite;

/** What the loop pass moves out of a loop that drives a device ({@link sunkPollStore}): a write,
 *  a plain read of the cell a named store writes, which agbcc merges the store into and moves
 *  with it ({@link sunkStore}), or another plain read at an address the loop never changes, which
 *  the compiler loads once ahead of it ({@link invariantReads}): an access, or a global's bare
 *  name. */
export type MovedAccess = Write | Access | Extract<Expr, { k: 'var' }>;

/** A write to memory the tree spells plain: a store through no qualified pointer, or an assignment
 *  to a global's bare name, which the qualifier its declaration may carry is not in the tree for.
 *  An assignment to an object every write of which the IR placed by its declaration
 *  (`ctx.written`) is not one: the declaration the recompile reads is the one that made the
 *  machine's store volatile, so the name is spelled qualified where the tree cannot show it. Nor
 *  is one to a global register variable, which sets a register and writes no memory. */
const plainWrite = (s: Stmt, ctx: TreeContext): s is Write =>
  s.k === 'store' ? !qualifiedAccessChain(s.lval) : s.k === 'assign' && globalWrite(s, ctx) && !ctx.written.has(s.name);

/** An assignment that writes a global's memory: to no local, and to no global register variable. */
const globalWrite = (s: Extract<Stmt, { k: 'assign' }>, ctx: TreeContext): boolean =>
  !ctx.locals.has(s.name) && !ctx.registers.has(s.name);

/** The writes ({@link plainWrite}) in a loop that polls a pinned read which a compiler may keep in
 *  a register for the whole loop and write once after it, where the machine wrote them each time
 *  round; none when the loop holds none.
 *
 *  agbcc's loop pass (loop.c `load_mems`) moves a memory cell into a register for the duration of
 *  a loop when the cell's address does not change in it, the loop makes no call, and no other
 *  access in the loop conflicts with the cell (alias.c `true_dependence`), and stores it back at
 *  the exit. `volatile` is what keeps such a write in the loop, so one the asm makes there, in a
 *  loop with neither a call nor an aliasing access, was qualified in the source: a pointer the device pin left plain
 *  (frontend/device-pins.ts: the per-object policy pins no store a later one does not overwrite),
 *  or a `volatile` global the lift cannot see. Spelled plain, the recompile writes it once, after
 *  the loop, or never on a run that does not go round, and its read counts are unchanged.
 *
 *  Judged over the tree as the recompile would read it, and NAMED UNLESS THE TREE PROVES THE WRITE
 *  KEPT ({@link movedWrite}). The count refuses a tree with a named write; {@link movedAccesses} is
 *  the same judgment as a query, which l3/pollpin.ts answers by spelling each named write, and each
 *  plain read moved with one, `volatile` (`loopPinned`) before the count runs. Only a loop that
 *  drives a device is judged, the family the device pin exists for: a poll, whether its condition
 *  reads the register or its own body reads it into a local the condition tests (a rotated `v0 =
 *  REG; while (v0 & M) { …; v0 = REG; }`), and a loop whose own body renders a pinned access
 *  ({@link drivesDevice}), whatever its condition tests. Where the compiler hoists (`'hoists'`),
 *  which moves the write whatever the polled read's qualifier, a condition that reads a global is a
 *  poll too: IDO's `while (gF == 0) ((s32 *)B)[5] = a0;` writes once ahead of the loop compiled
 *  against `extern volatile s32 gF;`, the declaration the lift's bare `gF` is printed for. A plain
 *  write at a fixed address in a loop that drives no device is the same hazard where its source was
 *  `volatile`, and is not judged here. */
function sunkPollStore(s: Loop, ctx: TreeContext): MovedAccess[] {
  if (ctx.motion === undefined) {
    return [];
  }
  const stmts = loopStmts(s);
  const polled: EffectCounts = new Map();
  effectsInExpr(s.cond, polled, ctx);
  // A rotated poll reads the register into a local in its body and tests that: the reads assigned
  // to a name the condition reads count as the condition's. The loop's own statements, not a nested
  // loop's, which is judged as its own loop.
  const tested = new Set(
    [...walkExprs([{ k: 'exprstmt', value: s.cond }])].flatMap((e) =>
      e.k === 'var' && ctx.locals.has(e.name) ? [e.name] : [],
    ),
  );
  for (const st of ownStmts(stmts)) {
    if (st.k === 'assign' && tested.has(st.name)) {
      effectsInExpr(st.value, polled, ctx);
    }
  }
  const global = (k: string) => k.startsWith(DECLARED) && !ctx.locals.has(k.slice(DECLARED.length));
  const polls = deviceReads(polled).size > 0 || (ctx.motion === 'hoists' && [...polled.keys()].some(global));
  return polls || drivesDevice(s, ctx) ? movedWrite(s, ctx.motion, ctx) : [];
}

/** Does the loop's own body (not a nested loop's, which is judged as its own loop) render a pinned
 *  access, read or write, a device register's or a skipped volatile object's? Such a loop drives a
 *  device whatever its condition tests: sa3's `ProcessOamBuffers` copies with `DmaCopy16` in a
 *  `while (k >= 0)` loop, whose `dmaRegs[2];` read the dead-read pin keeps, and agbcc sinks its
 *  three plain DMA stores out of that loop and serves the read from the last of them. */
function drivesDevice(s: Loop, ctx: TreeContext): boolean {
  const own: EffectCounts = new Map();
  for (const st of ownStmts(loopStmts(s))) {
    stmtEffects(st, own, ctx);
  }
  return [...own.keys()].some((k) => k.startsWith('device:') || k.startsWith('skipped:'));
}

/** The effects `s`'s own expressions render (not its nested statements'), into `into`. */
function stmtEffects(s: Stmt, into: EffectCounts, ctx: TreeContext): void {
  stmtExprs(s).forEach((e) => effectsInExpr(e, into, ctx, false, false, s.k === 'store' && e === s.lval));
}

/** The statements of `stmts` and those nested in them, short of a nested loop's. */
function ownStmts(stmts: readonly Stmt[]): Stmt[] {
  return stmts.flatMap((st) =>
    st.k === 'while' || st.k === 'dowhile' || st.k === 'for' ? [] : [st, ...ownStmts(stmtChildren(st))],
  );
}

/** The loops nested in `stmts` that no other loop in them holds. */
function ownLoops(stmts: readonly Stmt[]): Loop[] {
  return stmts.flatMap((st) =>
    st.k === 'while' || st.k === 'dowhile' || st.k === 'for' ? [st] : ownLoops(stmtChildren(st)),
  );
}

/** The writes the loop pass moves out of `s` or out of the loops nested in it.
 *  Each loop is the pass's own unit: `load_mems` and IDO's hoist run on an inner loop as on the
 *  one around it, so a write in a nested loop is judged by that loop's keeps, not the outer one's.
 *  `do { v = DMA[2]; for (i = 0; i < n; i++) ((s32 *)0x40000e0)[1] = a0; } while (v & M);` keeps
 *  nothing of the outer loop's in a register, its `for` being a branch of it, but the `for` itself
 *  branches nowhere, and agbcc writes the cell once after it.
 *
 *  KEPT, by every compiler, whatever the loop's addresses: a call anywhere in the loop
 *  (loop.c:2444-2449; IDO and KMC gcc 2.7.2, measured, one under an `if` too). Past it, the
 *  compiler's own half: {@link sunkStore}, {@link hoistedStore}. */
function movedWrite(s: Loop, motion: 'sinks' | 'hoists', ctx: TreeContext): MovedAccess[] {
  const stmts = loopStmts(s);
  const inner = ownLoops(stmts).flatMap((l) => movedWrite(l, motion, ctx));
  const exprs = [...walkExprs([{ k: 'exprstmt', value: s.cond }, ...stmts])];
  if (exprs.some((e) => e.k === 'call')) {
    return inner;
  }
  const assigned = new Set(assignsIn([...stmts]).map((a) => a.name));
  const own = motion === 'hoists' ? hoistedStore(stmts, assigned, ctx) : sunkStore(stmts, exprs, assigned, ctx);
  // A `do … while` whose end no label follows keeps every cell from `load_mems`, but not its
  // invariant reads from `scan_loop`'s movables, which do not look at exit targets: COMPILED with
  // agbcc -O2, `do { p->v = a; s += p->h; } while (REG != 160); return s;` reads `p->h` once ahead
  // of the loop when it is plain. So the store stays plain and the reads beside it are named alone,
  // but not a read of a cell the loop writes only after it, which is no invariant (loop.c
  // `invariant_p` over `loop_store_mems`): `do { …; gCount = gCount + 3; } while (--n >= 0);` keeps
  // it beside its store. A read a write of its cell comes before in the loop is that write's value
  // again, which agbcc's cse forwards when the read is plain (`do { *(vs32 *)A = a; s += *(vs32
  // *)A; } while (REG != 160);` loads nothing), so it is named.
  if (motion === 'sinks' && ctx.unlabelledExits.has(s)) {
    if (own.length === 0) {
      return inner;
    }
    const order = everyStmt(stmts);
    const within = (x: Expr, e: Expr): boolean => x === e || exprChildren(x).some((c) => within(c, e));
    const writes = (st: Stmt, e: Expr): boolean =>
      st.k === 'store'
        ? plainOfCell(st.lval, [e], ctx).length > 0
        : st.k === 'assign' && e.k === 'var' && st.name === e.name;
    const reads = invariantReads(exprs, stmts, assigned, ctx).filter((e) => {
      // the statement the read is in; past the last when it is the condition's, read after the body
      const at = order.findIndex((st) => stmtExprs(st).some((x) => within(x, e)));
      return (
        !order.some((st) => writes(st, e)) || order.slice(0, at < 0 ? order.length : at).some((st) => writes(st, e))
      );
    });
    return [...inner, ...reads];
  }
  return [...inner, ...new Set([...own, ...(own.length > 0 ? invariantReads(exprs, stmts, assigned, ctx) : [])])];
}

/** The plain reads at an address the loop never changes, in a loop one of whose writes the
 *  compiler moves ({@link movedWrite}): each a read the compiler may load once, ahead of the loop,
 *  where the machine read it each time round. COMPILED with agbcc -O2, `while (*(vu16 *)0x4000006
 *  != 160) { *(vu16 *)A = a; s += *(vs32 *)0x3000010; }` reads 0x3000010 in the loop, and the same
 *  loop with that read plain loads it once ahead of it, whether A is 0x4000004, a plain store, or
 *  0x3000012, inside the word read (its alias set orders no halfword store before it). The
 *  poll-read pin (frontend/poll-reads.ts) pins only the reads a loop that stores tests, those whose
 *  value leaves it and those it uses twice, and leaves the rest to the refusal of the write the loop moves, which l3/pollpin.ts answers by pinning that
 *  write: so these are named with it, for the pin to qualify alike, or, a global read by its bare
 *  name having no access to qualify, to refuse. A qualified read only forbids motion, so the pin is
 *  correct C whatever kept the read. A store's target is no read, nor is the element a dot member
 *  selects from, a part of the member's one access. */
function invariantReads(
  exprs: readonly Expr[],
  stmts: readonly Stmt[],
  assigned: ReadonlySet<string>,
  ctx: TreeContext,
): (Access | Extract<Expr, { k: 'var' }>)[] {
  const fixed = (e: Expr): boolean =>
    e.k !== 'call' &&
    e.k !== 'index' &&
    e.k !== 'field' &&
    e.k !== 'postincr' &&
    e.k !== 'cellupdate' &&
    !(e.k === 'var' && assigned.has(e.name) && !ctx.literalLocals.has(e.name)) &&
    exprChildren(e).every(fixed);
  const targets = new Set<Expr>(everyStmt(stmts).flatMap((st) => (st.k === 'store' ? [st.lval] : [])));
  const selected = new Set<Expr>(exprs.flatMap((e) => (e.k === 'field' && fieldSpellsDot(e) ? [e.base] : [])));
  return exprs.filter((e): e is Access | Extract<Expr, { k: 'var' }> =>
    e.k === 'var'
      ? !ctx.locals.has(e.name) && !ctx.registers.has(e.name) && !ctx.declared.has(e.name) && !ctx.addresses.has(e.name)
      : (e.k === 'index' || e.k === 'field') &&
        !targets.has(e) &&
        !selected.has(e) &&
        !qualifiedAccessChain(e) &&
        exprChildren(e).every(fixed),
  );
}

/** agbcc's half of {@link movedWrite}: the writes `load_mems` keeps in a register for the loop and
 *  writes once after it, and the plain reads of each such store's cell ({@link plainOfCell}): a
 *  store spelled `volatile` alone is merged into the first of them `load_mems` meets and moves with
 *  it, so the pin qualifies them together. A qualified read only forbids motion, so the pair is
 *  correct C, and with no plain access left in the cell the store is the cell's own and kept.
 *
 *  KEPT, the loop's every cell: a `do … while` whose end no label follows ({@link
 *  unlabelledExitsOf}), where {@link movedWrite} reads this half only for whether it names any. KEPT, whatever the
 *  RTL's register history is: control flow of the loop's own — a statement that
 *  branches (an `if`, a `switch`, a nested loop, a `break`, `continue`, `goto` or `return`) or a
 *  condition that does (`&&`, `||`). A loop left by a `return` or a `goto` has more than one exit
 *  target, and `load_mems` moves none of its cells (loop.c:2512-2525); any other branch sets
 *  `maybe_never` for the whole loop (loop.c:8889-8925, a label or a conditional jump with more of
 *  the loop after it), and then no cell that may trap is moved (8978-8981), which on Thumb is every
 *  cell but the frame's: its address is a register (rtlanal.c `may_trap_p`). Past it, an access
 *  whose bytes provably overlap the write's where one of the two is a byte, and the write itself
 *  qualified ({@link plainWrite}) — unless the loop also accesses its cell plain
 *  ({@link mergedWithPlain}). Every other write at a fixed address is returned.
 *  An address is fixed in the loop when it reads no memory, makes no call and names no local the
 *  loop assigns anything but the one constant the function gives it (`literalLocals`); a write
 *  whose width the tree does not say (a member, or a global assigned by its name) has no bytes to
 *  overlap, so only the other keeps can clear it. */
function sunkStore(
  stmts: readonly Stmt[],
  exprs: readonly Expr[],
  assigned: ReadonlySet<string>,
  ctx: TreeContext,
): MovedAccess[] {
  const straight = (st: Stmt): boolean => st.k === 'assign' || st.k === 'store' || st.k === 'exprstmt';
  if (!everyStmt(stmts).every(straight) || exprs.some((e) => e.k === 'bin' && (e.op === '&&' || e.op === '||'))) {
    return [];
  }
  const fixed = (e: Expr): boolean =>
    e.k !== 'call' &&
    e.k !== 'index' &&
    e.k !== 'field' &&
    e.k !== 'postincr' &&
    e.k !== 'cellupdate' &&
    !(e.k === 'var' && assigned.has(e.name) && !ctx.literalLocals.has(e.name)) &&
    exprChildren(e).every(fixed);
  const accesses = exprs.filter((e): e is Access => e.k === 'index' || e.k === 'field');
  // The bytes an element at a constant subscript covers: from a constant address — a literal, or a
  // local the function sets once to one — or from a base spelled alike, which the recompile reads as
  // one address register (`base` then the base).
  const bytesOf = (e: Access): { base: Expr | null; lo: number; width: number } | undefined => {
    if (e.k !== 'index' || e.idx.k !== 'const') {
      return undefined;
    }
    const lo = e.idx.value * e.width;
    const inner = e.base.k === 'cast' ? e.base.e : e.base;
    const literal =
      inner.k === 'const' ? inner.value : inner.k === 'var' ? ctx.literalLocals.get(inner.name) : undefined;
    return literal !== undefined
      ? { base: null, lo: literal + lo, width: e.width }
      : { base: e.base, lo, width: e.width };
  };
  // KEPT: a read or another store whose bytes provably overlap the write's, in an alias set the
  // write's conflicts with — a byte, which aliases anything (c-common.c:1892-1980) — and that is not
  // the write's own cell at its own width. Such an access conflicts with the cell whatever the
  // addresses' register history (alias.c `true_dependence`, `memrefs_conflict_p` answers overlap on
  // known addresses and conflict on unknown ones), so the written cell is not moved: a store that
  // conflicts with it (loop.c:8941-8952), as in `*(u16 *)0x4000104 = a0; *(u8 *)0x4000105 = a0;`,
  // whose two stores stay, or a read (8958-8976). The write's own cell at its own width is no such
  // proof: `insert_loop_mem` merges it with the write when their address registers are equal
  // (loop.c:8766-8773, `rtx_equal_p` ignores the qualifier), and then it moves with it, as in
  // `((u16 *)A)[10] = a0; ((volatile u16 *)A)[10];`, which sinks.
  const overlapped = (w: Access): boolean => {
    const at = bytesOf(w);
    return (
      at !== undefined &&
      accesses.some((a) => {
        const by = a === w ? undefined : bytesOf(a);
        return (
          by !== undefined &&
          (at.width === 1 || by.width === 1) &&
          !(by.lo === at.lo && by.width === at.width) &&
          (at.base === null ? by.base === null : by.base !== null && exprEquals(at.base, by.base)) &&
          by.lo < at.lo + at.width &&
          at.lo < by.lo + by.width
        );
      })
    );
  };
  // Every other plain write at a fixed address is named. Whether a disjoint access keeps it is
  // decided by which address registers carry a REG_EQUAL note after cse and jump (alias.c
  // `canon_rtx` knows a register's value only then, :1424-1432), which the tree does not show:
  // `while (((volatile s32 *)0x40000d4)[2] & M) ((s32 *)0x40000d4)[5] = a0;` keeps the store, and
  // the same loop reading through `s32 *p0 = (s32 *)0x40000d4` sinks it.
  const moves = (st: Stmt): st is Write =>
    (st.k === 'store' && mergedWithPlain(st.lval, exprs, ctx)) || plainWrite(st, ctx);
  const named = everyStmt(stmts).filter((st): st is Write => {
    if (!moves(st)) {
      return false;
    }
    if (st.k === 'assign') {
      return true; // a global's own cell, its width unsaid
    }
    const lval = st.lval;
    return (lval.k === 'index' || lval.k === 'field') && exprChildren(lval).every((c) => fixed(c)) && !overlapped(lval);
  });
  // A store's target is no read: a plain store of the cell is named itself, as a write.
  const targets = new Set(everyStmt(stmts).flatMap((st) => (st.k === 'store' ? [st.lval] : [])));
  const reads = named.flatMap((w) => {
    const pinned = w.k === 'store' ? qualifiedMemoryAccess(w.lval, ctx.typeOf) : null;
    return pinned === null
      ? []
      : plainOfCell(pinned, exprs, ctx).filter((e): e is Access => e.k !== 'var' && !targets.has(e));
  });
  return [...named, ...new Set(reads)];
}

/** Does the loop whose expressions are `exprs` access the cell the qualified store target `lval`
 *  writes, plain ({@link plainOfCell})? Then agbcc moves the qualified store as it would a plain
 *  one. */
const mergedWithPlain = (lval: Expr, exprs: readonly Expr[], ctx: TreeContext): boolean =>
  qualifiedAccessChain(lval) && plainOfCell(lval, exprs, ctx).length > 0;

/** The plain accesses in `exprs` of the cell the qualified store target `lval` writes. `load_mems`
 *  takes the first access of a cell it meets as the cell's, merges every later one whose address
 *  is the same RTL into it, qualifier or not (loop.c:8766-8773, `rtx_equal_p`), and asks only that
 *  first one whether it is volatile (8934). COMPILED at -O2: `while (*(volatile s32 *)P & 1)
 *  ((volatile u16 *)C)[0] = ((u16 *)C)[0] + a;` writes C once after the loop, as the plain
 *  spelling does. Judged whichever access comes first, which only names more: the plain access is
 *  the cell's, a read (`((u16 *)C)[0]`, or a global's bare name beside a store through its
 *  address) or another store that is plain. Same cell: the plain access spelled qualified is
 *  `lval`, or the two are elements of one width at one constant address, or at one constant offset
 *  into one global however the address is spelled (`((u16 *)((u32)&gA + 2 - 2))[1]` beside
 *  `((volatile u16 *)&gA)[1]`). An access of another width is another cell: `rtx_equal_p` compares
 *  the MEM's mode, and a byte read inside the store's halfword conflicts with it and keeps it. */
function plainOfCell(lval: Expr, exprs: readonly Expr[], ctx: TreeContext): Expr[] {
  const named = addressedGlobal(lval);
  const at = cellAddress(lval);
  const inGlobal = symbolCell(lval, ctx);
  return exprs.filter((e) => {
    if (e.k === 'var') {
      return e.name === named && !ctx.locals.has(e.name) && !ctx.addresses.has(e.name);
    }
    if ((e.k !== 'index' && e.k !== 'field') || qualifiedAccessChain(e)) {
      return false;
    }
    const q = qualifiedMemoryAccess(e, ctx.typeOf);
    if (q !== null && exprEquals(q, lval)) {
      return true;
    }
    if (lval.k !== 'index' || e.k !== 'index') {
      return false;
    }
    if (e.width !== lval.width) {
      return false;
    }
    const by = cellAddress(e);
    if (at !== null && by !== null) {
      return at === by;
    }
    const near = symbolCell(e, ctx);
    return inGlobal !== null && near !== null && near.name === inGlobal.name && near.lo === inGlobal.lo;
  });
}

/** The global and the byte offset into it an element at a constant subscript reads or writes: its
 *  base is the global's address (`&g`, or the bare name of an array global), through pointer casts
 *  and through constants added to or taken from it as a 32-bit integer (`(u32)&g + 2 - 2`, a base
 *  the printer casts to the element's pointer). Null for any other access, and for arithmetic on a
 *  pointer, which C scales. */
function symbolCell(e: Expr, ctx: TreeContext): { name: string; lo: number } | null {
  if (e.k !== 'index' || e.lead !== undefined || e.idx.k !== 'const') {
    return null;
  }
  const address = (x: Expr): { name: string; off: number; int: boolean } | null => {
    if (x.k === 'addr') {
      return { name: x.name, off: 0, int: false };
    }
    if (x.k === 'var') {
      return ctx.addresses.has(x.name) && !ctx.locals.has(x.name) ? { name: x.name, off: 0, int: false } : null;
    }
    if (x.k === 'cast') {
      const inner = address(x.e);
      const int = x.to.kind === 'int' && x.to.width === 32;
      return inner !== null && (int || x.to.kind === 'ptr') ? { ...inner, int } : null;
    }
    if (x.k === 'bin' && (x.op === '+' || x.op === '-') && x.r.k === 'const') {
      const inner = address(x.l);
      return inner !== null && inner.int
        ? { ...inner, off: inner.off + (x.op === '+' ? x.r.value : -x.r.value) }
        : null;
    }
    return null;
  };
  const base = address(e.base);
  return base === null ? null : { name: base.name, lo: base.off + e.idx.value * e.width };
}

/** The global a store through its own address writes — `*(volatile T *)&gSym`, element 0 through
 *  casts of `&gSym` — or null. */
function addressedGlobal(lval: Expr): string | null {
  if (lval.k !== 'index' || lval.idx.k !== 'const' || lval.idx.value !== 0) {
    return null;
  }
  let base = lval.base;
  while (base.k === 'cast') {
    base = base.e;
  }
  return base.k === 'addr' ? base.name : null;
}

/** The `hoists` half of {@link movedWrite} (IDO 7.1, KMC gcc 2.7.2): the plain write the compiler
 *  makes each time round that it writes once AHEAD of the loop, or undefined. COMPILED at `-O2`: a
 *  lone store of a value the loop does not change, at an address it does not change, is hoisted to
 *  the preheader — `while (*(vu32 *)A & 3) ((s32 *)B)[5] = a0;`, the same with a global `gW = a0;`,
 *  a do-while, the store of a `for` nested in a poll — so the recompile writes it once, before the
 *  first test. Control flow beside it is no keep: IDO hoists it past an unrelated `if`, an `if (…)
 *  break;`, an early `return` and a `&&` in the condition, so only the loop's own statements outside
 *  every branch are candidates, and a write under an `if` is kept (measured on both). A value the
 *  loop computes keeps it (`x += …; B[5] = x;`, measured on both). A memory read is no change: KMC
 *  loads `B[1] = gV;`'s global once ahead of the loop and writes it there too, so only a local the
 *  loop assigns (anything but its one constant), a post-increment, a call or a qualified access (a
 *  declared global's included) moves a value or an address.
 *
 *  A second write to another cell keeps it only where IDO cannot tell the two apart, by what each
 *  address is based on ({@link writeRoot}), COMPILED on IDO 7.1 at `-O2` with every store plain:
 *   • a write at a constant address is kept beside any other cell's write (`{ B[1] = a0; C[2] =
 *     a1; }`, `{ B[1] = a0; B[2] = a1; }`, `{ B[1] = a0; gW = a1; }`, `{ B[1] = a0; p[3] = a1; }`);
 *   • a write through a symbol only beside one through a pointer, which may point at it (`{ gW =
 *     a0; p[3] = a1; }`, `{ gPtr[1] = a0; gW = a1; }`): beside a constant address or another symbol
 *     it is hoisted (`{ B[1] = a0; gW = a1; }` writes gW once, `{ gPA[1] = a0; gW = a1; }` and `{
 *     gVA[1] = a0; gVA[2] = a1; }` write both once);
 *   • a write through a pointer beside any other cell's write but one through the same pointer
 *     (`{ p[3] = a0; q[2] = a1; }` keeps both, `{ p[3] = a0; p[5] = a1; }` writes both once).
 *  A qualified write keeps by the same rule and is never itself moved. Two stores to one cell are
 *  one, and hoisted. KMC keeps every two-cell shape above; the rule is IDO's, so on KMC it costs
 *  a spelling only. */
function hoistedStore(stmts: readonly Stmt[], assigned: ReadonlySet<string>, ctx: TreeContext): Write[] {
  const fixed = (e: Expr): boolean =>
    e.k !== 'call' &&
    e.k !== 'postincr' &&
    e.k !== 'cellupdate' &&
    !((e.k === 'index' || e.k === 'field') && qualifiedAccessChain(e)) &&
    !(e.k === 'var' && ((assigned.has(e.name) && !ctx.literalLocals.has(e.name)) || ctx.declared.has(e.name))) &&
    exprChildren(e).every(fixed);
  // the loop's own statements on every path round it, past none of its branches
  const writes = stmts.filter((st): st is Write => st.k === 'store' || (st.k === 'assign' && globalWrite(st, ctx)));
  const sameCell = (x: Write, y: Write): boolean =>
    x.k === 'store' && y.k === 'store'
      ? exprEquals(x.lval, y.lval)
      : x.k === 'assign' && y.k === 'assign' && x.name === y.name;
  const keeps = (w: Write, x: Write): boolean => {
    const at = writeRoot(w, ctx);
    const by = writeRoot(x, ctx);
    switch (at.k) {
      case 'const':
        return by.k !== 'other';
      case 'symbol':
        return by.k === 'pointer';
      case 'pointer':
        return by.k !== 'other' && !(by.k === 'pointer' && exprEquals(by.base, at.base));
      default:
        return false;
    }
  };
  return writes.filter(
    (w) =>
      plainWrite(w, ctx) &&
      fixed(w.value) &&
      (w.k === 'assign' || ((w.lval.k === 'index' || w.lval.k === 'field') && exprChildren(w.lval).every(fixed))) &&
      !writes.some((x) => !sameCell(x, w) && keeps(w, x)),
  );
}

/** What a write's address is based on, as IDO's alias analysis tells writes apart
 *  ({@link hoistedStore}): a constant (a literal, or a local the function sets once to one), a
 *  symbol (a global assigned by name, or an access whose address names one), a pointer (a local or
 *  parameter, or a pointer read from memory, `base` the expression it is read from), or anything
 *  else. */
function writeRoot(
  w: Write,
  ctx: TreeContext,
): { k: 'const' } | { k: 'symbol' } | { k: 'pointer'; base: Expr } | { k: 'other' } {
  if (w.k === 'assign') {
    return { k: 'symbol' };
  }
  const lval = w.lval;
  if (lval.k !== 'index' && lval.k !== 'field') {
    return { k: 'other' };
  }
  if (accessedObject(lval.base, ctx.addresses, lval.k === 'field' && fieldSpellsDot(lval)) !== null) {
    return { k: 'symbol' };
  }
  let base = lval.base;
  for (let n = 0; n < 16; n++) {
    if (base.k === 'cast') {
      base = base.e;
    } else if (base.k === 'bin' && (base.op === '+' || base.op === '-') && base.r.k === 'const') {
      base = base.l;
    } else {
      break;
    }
  }
  if (base.k === 'const' || (base.k === 'var' && ctx.literalLocals.has(base.name))) {
    return { k: 'const' };
  }
  if (base.k === 'var' || base.k === 'index' || base.k === 'field') {
    return { k: 'pointer', base };
  }
  return { k: 'other' };
}

/** The reads the guard-fused loops in a tree stand for past their conditions' own renders, by key,
 *  which the dropped rule counts as rendered. Fusing deletes a guard whose test the loop's first
 *  evaluation makes (l3/ast.ts `FusedGuard`): in the asm that test is one read at the guard and one
 *  at the latch, and a lone loop renders it once, so its guard's reads are credited. The credit
 *  stands only for reads the loop's own condition renders, once for each, since the claim is that
 *  the condition's first evaluation is the guard's.
 *
 *  A guard is credited once however many copies of its loop the tree holds: the asm makes its reads
 *  once. Where a copied tail holds the loop twice, the two conditions already render as many reads
 *  as the guard and the latch make between them, so a copy's credit counts only past the renders
 *  the other copies add: at each key, the most any one copy is credited plus the most any one
 *  condition renders, less every copy's condition, and never below none. A lone loop is credited
 *  in full; two copies of one loop are credited nothing, as the tree would be counted were the
 *  guard kept. */
function fusedGuardCredit(fused: ReadonlyMap<number, readonly FusedCopy[]>): EffectCounts {
  const out: EffectCounts = new Map();
  for (const copies of fused.values()) {
    const credit = most(...copies.map((c) => c.credit)) ?? new Map<string, number>();
    const cond = most(...copies.map((c) => c.cond)) ?? new Map<string, number>();
    const rendered = copies.reduce<EffectCounts>((acc, c) => sum(acc, c.cond), new Map());
    for (const [k, n] of credit) {
      const past = n + (cond.get(k) ?? 0) - (rendered.get(k) ?? 0);
      if (past > 0) {
        out.set(k, (out.get(k) ?? 0) + past);
      }
    }
  }
  return out;
}

/** `total` = every occurrence in the tree; `paths` = the most any single syntactic path executes,
 *  by how it leaves `stmts`. A path that leaves by `return` runs nothing after it, so two sequenced
 *  `if (…) { f(); return; }` arms are one call on any path, not two. `unreached` collects every
 *  statement that follows one no path falls past: the path count skips it, so the caller refuses it
 *  rather than let a duplicated region hide there. A labelled `break;` no path falls into is not
 *  one of them while a case-end `goto` in an earlier statement of the list is still leaving
 *  (`paths.end`): the goto lands on it, or on a labelled `break;` further out that this one's
 *  `break` reaches too, so it is reached, and it holds no code a region could hide in. */
function countEffects(
  stmts: Stmt[],
  ctx: TreeContext,
  unreached: Stmt[] = [],
): { total: EffectCounts; paths: PathCounts } {
  let total: EffectCounts = new Map();
  let paths = falls(new Map());
  for (const s of stmts) {
    if (paths.through === null && !(s.k === 'break' && s.label !== undefined && paths.end !== null)) {
      unreached.push(s);
    }
    const own: EffectCounts = new Map();
    stmtEffects(s, own, ctx);
    total = sum(total, own);
    if ((s.k === 'while' || s.k === 'dowhile' || s.k === 'for') && sunkPollStore(s, ctx).length > 0) {
      throw new ContractError(
        `a loop that drives a device register writes memory at an address the loop never changes ` +
          `in '${ctx.name}' that a recompile may keep in a register and write once outside the loop ` +
          '— the machine made that write each time round',
      );
    }
    // A fused guard's reads run as the loop's first test, so the dropped rule counts them, once the
    // whole tree is counted (`fusedGuardCredit`). They are in no path count: on a path, the first
    // test is already the condition's own render.
    if ((s.k === 'while' || s.k === 'for') && s.fusedGuard !== undefined) {
      const test: EffectCounts = new Map();
      effectsInExpr(s.fusedGuard.test, test, ctx);
      const cond = deviceReads(own);
      // Credited in a loop that writes plain too: its condition renders the credited read, so the
      // loop is a poll, and {@link sunkPollStore} has refused every write in it the compiler's loop
      // pass moves, l3/pollpin.ts having pinned those it can spell. What it lets through stays in
      // the loop, as IDO keeps `while (REG & 3) { B[5] = a0; C[2] = a1; }`'s two stores.
      const credit = new Map([...deviceReads(test)].map(([k, n]) => [k, Math.min(n, cond.get(k) ?? 0)] as const));
      const copies = ctx.fusedCopies.get(s.fusedGuard.site) ?? [];
      ctx.fusedCopies.set(s.fusedGuard.site, [...copies, { credit, cond }]);
    }
    let here: PathCounts;
    if (s.k === 'if') {
      const t = countEffects(s.then, ctx, unreached);
      const e = countEffects(s.else, ctx, unreached);
      total = sum(total, sum(t.total, e.total));
      here = after(own, either(t.paths, e.paths));
    } else if (s.k === 'switch') {
      const arms = s.cases.map((c) => countEffects(c.body, ctx, unreached));
      const dflt = countEffects(s.default ?? [], ctx, unreached);
      total = arms.reduce((acc, a) => sum(acc, a.total), sum(total, dflt.total));
      // A fall-through arm continues into the NEXT one emitted (the last into `default`), so a
      // path through arm i runs the chain starting at i — the shape the fall-through round's
      // CRITICAL took. `chain[i]` is that arm's paths. An arm that ends `goto L;` continues into
      // the arm labelled L instead (`switchArmSuccessors`): the goto is its body's last top-level
      // statement (`assertCaseGotosNarrow`), so the paths that fall off its end are the goto's,
      // counted below as `through` (a `goto` ends nothing of its own). Memoised, since a goto may
      // name an arm above it; a chain that comes back to an arm it already runs is no tree the
      // structurer builds. The `default` is node `cases.length`.
      const next = switchArmSuccessors(s);
      const bodies = [...arms, dflt];
      const chain: (PathCounts | undefined)[] = new Array(bodies.length);
      const onChain = new Set<number>();
      const chainAt = (i: number): PathCounts => {
        const known = chain[i];
        if (known !== undefined) {
          return known;
        }
        if (onChain.has(i)) {
          throw new ContractError('a switch whose arms fall or jump round in a cycle');
        }
        onChain.add(i);
        const to = next[i];
        const then = to === undefined ? undefined : chainAt(to);
        onChain.delete(i);
        return (chain[i] = then === undefined ? bodies[i].paths : seq(bodies[i].paths, then));
      };
      const dfltChain = chainAt(arms.length);
      // No `default` is one more alternative: no arm runs. A `break` or a case-end `goto` leaves the
      // switch, so it continues after it as a fall-off-the-end does.
      const inner = either(...arms.map((_, i) => chainAt(i)), s.default ? dfltChain : falls(new Map()));
      here = after(own, {
        through: most(inner.through, inner.brk, inner.end),
        ret: inner.ret,
        brk: null,
        cont: inner.cont,
        end: null,
      });
    } else if (stmtChildren(s).length > 0) {
      // A loop: its sequenced children (a body, a `for`'s init/inc) counted ONCE — a loop's dynamic
      // trip count is not a syntactic occurrence, and the IR side is static too. A `break` or
      // `continue` in the body lands after the loop or at its test, and the test may exit without
      // running the body. A case-end `goto` leaves the loop for its switch's end.
      const body = countEffects(stmtChildren(s), ctx, unreached);
      total = sum(total, body.total);
      const p = body.paths;
      here = after(own, {
        through: most(p.through, p.brk, p.cont, new Map()),
        ret: p.ret,
        brk: null,
        cont: null,
        end: p.end,
      });
    } else if (s.k === 'return') {
      here = { through: null, ret: own, brk: null, cont: null, end: null };
    } else if (s.k === 'break') {
      here = { through: null, ret: null, brk: own, cont: null, end: null };
    } else if (s.k === 'continue') {
      here = { through: null, ret: null, brk: null, cont: own, end: null };
    } else if (s.k === 'caseEndGoto') {
      here = { through: null, ret: null, brk: null, cont: null, end: own };
    } else {
      here = falls(own);
    }
    paths = seq(paths, here);
  }
  return { total, paths };
}

/** Every `goto` keeps one of the two forms L3 allows it (l3/ast.ts `caseGotoViolation`): the last
 *  statement of a switch arm's own body naming a case label of that switch, or a case-end goto
 *  naming a labelled `break;` that ends the arm it sits in. The effect count below reads a goto
 *  that way, so a tree outside it is refused before it is counted. */
export function assertCaseGotosNarrow(sfn: SFn): void {
  const why = caseGotoViolation(sfn.body);
  if (why !== null) {
    throw new ContractError(`'${sfn.name}': ${why}`);
  }
}

/** The compiler behaviours the effect contract reads (target.ts, the fields): how a plain store
 *  moves out of a poll loop, and whether the level moves loop-invariant code at all. A caller that
 *  passes none is judged as moving no store. */
export interface EffectBehaviors {
  pollStoreMotion?: 'sinks' | 'hoists';
  keepsLoopInvariantReads?: boolean;
}

/** The `do … while` loops of `sfn` whose end the recompile reaches through no label: agbcc's loop
 *  pass moves no cell out of one. `prescan_loop` gives `load_mems` a loop's memory only where the
 *  insn after its end is a label (loop.c:2403-2405, `loop_has_multiple_exit_targets`), and a
 *  `do … while` falls out of its bottom test into whatever follows it, which is a label only where
 *  something else jumps there. COMPILED at -O2 (agbcc 2.9): `do { *(s32 *)0x3000010 = a; } while
 *  (--n >= 0);` keeps the store in the loop followed by `gX = n;`, `x = a + 2;` (x read after a
 *  join), `return n;`, or nothing at the end of a function with no other `return`; it writes the
 *  cell once after the loop where the loop ends an `if`'s arm (a join label follows) or ends a
 *  function an earlier `return` leaves (its return label follows). A `while` or `for` is entered
 *  through a test that jumps past it to a label, and is never one.
 *
 *  So a loop is one where the statement after it in its own list is one the recompile starts with
 *  an insn that no jump targets: a store, a call or a qualified read as a statement, an assignment
 *  to a global or to a local the function reads (one it never reads may be deleted, and what
 *  follows it then follows the loop), or a `return` of a value; or where the loop ends the
 *  function's own body, short of the `return;`s that end it (`… } while (--n >= 0); return; }`
 *  keeps it, COMPILED), and the function holds no other `return` and no `goto`. Every other
 *  statement after a loop — a loop, an `if`, a `switch`, a label — may begin with a label, and is
 *  not. Nor is a loop that jumps to its own end: one whose body breaks out of it, or whose test is
 *  a `&&` or `||` that leaves it from its first operand. */
function unlabelledExitsOf(sfn: SFn, locals: ReadonlySet<string>): Set<Stmt> {
  const read = new Set([...walkExprs(sfn.body)].flatMap((e) => (e.k === 'var' ? [e.name] : [])));
  const bareReturn = (s: Stmt): boolean => s.k === 'return' && s.value === undefined;
  let end = sfn.body.length;
  while (end > 0 && bareReturn(sfn.body[end - 1])) {
    end--;
  }
  const tail = new Set(sfn.body.slice(end));
  const leaves = everyStmt(sfn.body).some(
    (s) => (s.k === 'return' && !tail.has(s)) || s.k === 'goto' || s.k === 'caseEndGoto',
  );
  const startsUnlabelled = (s: Stmt): boolean => {
    switch (s.k) {
      case 'store':
        return true;
      case 'exprstmt':
        return (
          s.value.k === 'call' || ((s.value.k === 'index' || s.value.k === 'field') && qualifiedAccessChain(s.value))
        );
      case 'assign':
        return !locals.has(s.name) || read.has(s.name);
      case 'return':
        return s.value !== undefined && s.unspelled !== true;
      default:
        return false;
    }
  };
  const jumpsOut = (s: Extract<Stmt, { k: 'dowhile' }>): boolean =>
    ownStmts(s.body).some((st) => st.k === 'break') ||
    [...walkExprs([{ k: 'exprstmt', value: s.cond }])].some((e) => e.k === 'bin' && (e.op === '&&' || e.op === '||'));
  const out = new Set<Stmt>();
  const visit = (stmts: readonly Stmt[], body: boolean): void => {
    stmts.forEach((s, i) => {
      const next = stmts[i + 1];
      if (s.k === 'dowhile' && !jumpsOut(s) && (next === undefined ? body && !leaves : startsUnlabelled(next))) {
        out.add(s);
      }
      stmtLists(s).forEach((l) => visit(l, false));
    });
  };
  visit(sfn.body.slice(0, end), true);
  return out;
}

/** Each local `sfn` assigns only one constant (or a cast of one), by the constant, however many
 *  times it assigns it — a constant address the register allocator re-materialises in a loop; never
 *  a parameter, whose entry value is a second definition, nor a local a `++` steps. */
function literalLocalsOf(sfn: SFn): Map<string, number> {
  const params = new Set([
    ...sfn.params.map((v) => v.name),
    ...[...walkExprs(sfn.body)].flatMap((e) => (e.k === 'postincr' ? [e.name] : [])),
  ]);
  const sets = new Map<string, Expr[]>();
  for (const a of assignsIn(sfn.body)) {
    sets.set(a.name, [...(sets.get(a.name) ?? []), a.value]);
  }
  const out = new Map<string, number>();
  const literal = (v: Expr): number | undefined => {
    const e = v.k === 'cast' ? v.e : v;
    return e.k === 'const' ? e.value : undefined;
  };
  for (const [name, values] of sets) {
    const k = literal(values[0]);
    if (!params.has(name) && k !== undefined && values.every((v) => literal(v) === k)) {
      out.set(name, k);
    }
  }
  return out;
}

/**
 * Post structuring: every call and pinned access the asm makes is emitted, and none of those or of
 * its declared volatile reads is emitted more times than the asm makes it on any one path. See the
 * note above for what this deliberately does not cover. `ir` is `fn`'s side of the count
 * ({@link irEffects}), for a caller that judges more than one tree of one function to read once.
 */
export function assertEffectsPreserved(
  fn: Fn,
  sfn: SFn,
  behaviors: EffectBehaviors = {},
  ir: IrEffects = irEffects(fn),
): void {
  assertCaseGotosNarrow(sfn);
  const {
    irCalls,
    pinnedThrough,
    irDeclared,
    irJoined,
    declaredWritten,
    irSkipped,
    irOpaques,
    stackUnplaced,
    judgesPolls,
  } = ir;
  // Copies: the count below adjusts these, and `ir` may be read again.
  const irDevices = new Map(ir.irDevices);
  const namedDevices = new Map(ir.namedDevices);
  // DROPPED only, not the RE-RUN half: a gap rendered twice is a diagnostic printed twice, which
  // costs nothing because nothing recompiles it, and structuring legitimately duplicates a shared
  // arm — so a per-path count here would fire on correct output.
  //
  // Bites only in ANNOTATE mode (under `strict` the gap is the `?` sentinel and structure() has
  // already thrown), which is where it is needed: that is the CLI and benchmark default, and the
  // only mode with no other backstop against a silently dropped opaque.
  if (irOpaques.size) {
    const emitted = new Set<string>();
    for (const e of walkExprs(sfn.body)) {
      if (e.k === 'marker') {
        emitted.add(e.reason);
      }
    }
    for (const reason of irOpaques) {
      if (!emitted.has(reason)) {
        throw new ContractError(
          `structuring dropped the ${reason} in '${sfn.name}' — an instruction asmlift could not model left no trace`,
        );
      }
    }
  }
  if (!judgesPolls && !irJoined.size) {
    return;
  }
  for (const [key, n] of irJoined) {
    irDevices.set(key, (irDevices.get(key) ?? 0) + n);
  }
  // A skipped access switches no rule on: its object's renders are judged where pinned accesses are.
  const judgesDevices = irDevices.size > 0;
  // A pinned access through a skipped object's name renders under that object's key, not at `?`.
  for (const { dir, object } of irSkipped) {
    const through = pinnedThrough[dir].get(object) ?? 0;
    const key = deviceKey(dir, null);
    irDevices.set(key, (irDevices.get(key) ?? 0) - through);
    namedDevices.set(key, (namedDevices.get(key) ?? 0) - through);
  }
  const unreached: Stmt[] = [];
  const ctx = treeContext(sfn, ir, behaviors);
  const counted = countEffects(sfn.body, ctx, unreached);
  const paths = counted.paths;
  const total = sum(counted.total, fusedGuardCredit(ctx.fusedCopies));
  if (unreached.length) {
    throw new ContractError(
      `structuring emitted ${unreached.length} statement(s) no path reaches in '${sfn.name}', after one every path leaves`,
    );
  }
  const path = most(paths.through, paths.ret, paths.brk, paths.cont) ?? new Map<string, number>();
  for (const [name, n] of irCalls) {
    if (!(total.get(`call:${name}`) ?? 0)) {
      throw new ContractError(`structuring dropped the call to '${name}' in '${sfn.name}' — its effect is lost`);
    }
    const p = path.get(`call:${name}`) ?? 0;
    if (p > n) {
      throw new ContractError(
        `structuring emitted ${p} calls to '${name}' on one path in '${sfn.name}', where the asm makes ${n}`,
      );
    }
  }
  if (judgesDevices) {
    devicesPreserved(sfn.name, irDevices, namedDevices, total, path, stackUnplaced);
    for (const { dir, object, made } of irSkipped) {
      const p = path.get(skippedKey(dir, object)) ?? 0;
      if (p > made) {
        throw new ContractError(
          `structuring emitted ${p} qualified ${NOUNS[dir].many} the volatile object '${object}' on one path ` +
            `in '${sfn.name}', where the asm makes ${made}`,
        );
      }
    }
    // A join's access rendered under an object's key and at `?` on one path is rendered twice.
    for (const dir of ['r', 'w'] as const) {
      const p = path.get(qualifiedKey(dir)) ?? 0;
      const made = oneDirection(irDevices, dir).all + irSkipped.reduce((n, s) => n + (s.dir === dir ? s.own : 0), 0);
      if (p > made) {
        throw new ContractError(
          `structuring emitted ${p} qualified ${NOUNS[dir].many} device registers or volatile objects on one ` +
            `path in '${sfn.name}', where the asm makes ${made}`,
        );
      }
    }
  }
  for (const object of declaredWritten) {
    if (total.has(`${STRIPPED_WRITE}${object}`)) {
      throw new ContractError(
        `structuring spelled a write to the volatile object '${object}' in '${sfn.name}' through a cast that ` +
          'drops its qualifier',
      );
    }
  }
  for (const [key, n] of irDeclared) {
    const object = key.slice(DECLARED.length);
    if (total.has(`${STRIPPED}${object}`)) {
      throw new ContractError(
        `structuring spelled a read of the volatile object '${object}' in '${sfn.name}' through a cast that ` +
          'drops its qualifier',
      );
    }
    const p = path.get(key) ?? 0;
    const made = n + (pinnedThrough.r.get(object) ?? 0);
    if (p > made) {
      throw new ContractError(
        `structuring emitted ${p} reads of the volatile object '${object}' on one path in '${sfn.name}', ` +
          `where the asm makes ${made}`,
      );
    }
  }
}

/** The effects the IR makes, as the effect contract counts them against the tree: calls, pinned
 *  and declared accesses by key and by object, the declared objects the asm also accesses unplaced
 *  (`irSkipped`), the unmodelled instructions, whether the function counts anything that switches
 *  the poll-store judgment on (`judgesPolls`), and the global register variables it names
 *  (`registers`). Read-only to every caller: one value serves every tree of `fn` judged. */
export function irEffects(fn: Fn) {
  // Reachable blocks only: an unreachable block's call is legitimately never emitted.
  const seen = reachableBlocks(fn);
  const irCalls: EffectCounts = new Map();
  const irDevices: EffectCounts = new Map();
  // Pinned accesses through a named global: in `irDevices` too, and exempt from the dropped rule.
  const namedDevices = new Map<string, number>();
  // …and each of them by the object it names, whose renders may be counted as that object's.
  const pinnedThrough: Record<Direction, EffectCounts> = { r: new Map(), w: new Map() };
  const irDeclared: EffectCounts = new Map();
  // Declared accesses whose address names no one object, by the `irDevices` key they are counted under.
  const irJoined: EffectCounts = new Map();
  // …and those of them through a join of named globals, by each object the join may be.
  const joinedThrough: Record<Direction, EffectCounts> = { r: new Map(), w: new Map() };
  // Objects some unplaced read reads too, whose renders the tree side cannot tell from a declared one.
  const plainlyRead = new Set<string>();
  // Objects a declared store writes, and those some unplaced store writes too.
  const declaredWritten = new Set<string>();
  const plainlyWritten = new Set<string>();
  // The declared stores of each object, which `declaredWritten` does not count.
  const declaredWrites: EffectCounts = new Map();
  // Unmodelled instructions, by the mnemonic the frontend stamped. Same "never dropped" property as
  // a call, and it needs its own tally because an `opaque` carries no `target`.
  const irOpaques = new Set<string>();
  // The global register variables the function names: a write to one sets a register, no memory.
  const registers = new Set<string>();
  const defs = new Map<Value, Op>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.results.forEach((r) => defs.set(r, op));
      if (op.opcode === 'gaddr' && typeof op.attrs.globalRegister === 'string') {
        registers.add(op.attrs.sym as string);
      }
    }
  }
  const bump = (m: EffectCounts, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  // Of the unplaced qualified accesses, those whose address may be a stack object the frame audit
  // qualified, so a refusal names that object rather than a device register.
  const stackUnplaced: Record<Direction, StackUnplaced> = { r: { may: 0, only: 0 }, w: { may: 0, only: 0 } };
  const incoming = phiIncoming(fn);
  const reachOf = addressReach(defs, incoming);
  for (const b of seen) {
    for (const op of b.ops) {
      const reads = op.opcode === 'load' || op.opcode === 'aload';
      const placement = placedAt(op);
      switch (placement) {
        case 'call':
          bump(irCalls, calleeName(op) ?? INDIRECT_CALL);
          break;
        case 'helper':
          // Placed, not counted: the value it computes is pure.
          break;
        case 'device': {
          const plain = op.opcode === 'load' || op.opcode === 'store';
          const dir = reads ? 'r' : 'w';
          const key = deviceKey(dir, plain ? constAddressOf(defs, op.operands[0], op.attrs.off as number) : null);
          bump(irDevices, key);
          const reach = key === deviceKey(dir, null) ? reachOf(op.operands[0]) : null;
          if (reach?.stack === true) {
            stackUnplaced[dir].may++;
            if (!reach.other) {
              stackUnplaced[dir].only++;
            }
          }
          const object = globalBaseOf(defs, op.operands[0]);
          if (object !== null) {
            bump(namedDevices, key);
            bump(pinnedThrough[dir], object);
          }
          break;
        }
        case 'declared': {
          const object = globalBaseOf(defs, op.operands[0]);
          if (object !== null && reads) {
            bump(irDeclared, `${DECLARED}${object}`);
          } else if (object !== null) {
            declaredWritten.add(object);
            bump(declaredWrites, object);
          } else {
            const key = deviceKey(reads ? 'r' : 'w', null);
            bump(irJoined, key);
            const reach = reachOf(op.operands[0]);
            if (!reach.stack && !reach.other) {
              bump(namedDevices, key);
              for (const name of namedGlobalsAt(defs, incoming, op.operands[0])) {
                bump(joinedThrough[reads ? 'r' : 'w'], name);
              }
            }
          }
          break;
        }
        case null:
          if (op.opcode === 'opaque') {
            irOpaques.add(gapReasonFor(op.attrs));
          } else if (MEM_BASE_OPS.has(op.opcode)) {
            const object = globalBaseOf(defs, op.operands[0]);
            if (object !== null) {
              (reads ? plainlyRead : plainlyWritten).add(object);
            }
          }
          break;
        default: {
          // A new placement is keyed here before it is counted, or answered as not counted.
          const unkeyed: never = placement;
          throw new ContractError(`the effect contract keys no '${unkeyed as string}' placement`);
        }
      }
    }
  }
  // The declared accesses of each object the asm also accesses unplaced, and the pinned accesses
  // through its name with them (`own`); with the accesses through a join that may be that object,
  // what a qualified render of it may be (`made`).
  const irSkipped: { dir: Direction; object: string; own: number; made: number }[] = [];
  const skip = (dir: Direction, object: string, n: number) => {
    if (n > 0) {
      const own = n + (pinnedThrough[dir].get(object) ?? 0);
      irSkipped.push({ dir, object, own, made: own + (joinedThrough[dir].get(object) ?? 0) });
    }
  };
  for (const object of plainlyRead) {
    skip('r', object, irDeclared.get(`${DECLARED}${object}`) ?? 0);
    irDeclared.delete(`${DECLARED}${object}`);
  }
  for (const object of plainlyWritten) {
    if (declaredWritten.delete(object)) {
      skip('w', object, declaredWrites.get(object) ?? 0);
    }
  }
  const judgesPolls = irCalls.size > 0 || irDevices.size > 0 || irDeclared.size > 0 || declaredWritten.size > 0;
  return {
    irCalls,
    irDevices,
    namedDevices,
    pinnedThrough,
    irDeclared,
    irJoined,
    declaredWritten,
    irSkipped,
    irOpaques,
    stackUnplaced,
    judgesPolls,
    registers,
  };
}

/** What the tree side of the effect contract reads a render against ({@link TreeContext}), from the
 *  IR's declared reads and writes, skipped objects and register variables. The compiler's loop
 *  motion is judged only where the function counts a call or a placed access (`judgesPolls`). */
function treeContext(
  sfn: SFn,
  ir: Pick<IrEffects, 'irDeclared' | 'declaredWritten' | 'irSkipped' | 'judgesPolls' | 'registers'>,
  behaviors: EffectBehaviors,
): TreeContext {
  const vt = declaredTypes(sfn);
  const locals = new Set([...sfn.params, ...sfn.locals].map((v) => v.name));
  return {
    name: sfn.name,
    locals,
    declared: new Set([...ir.irDeclared.keys()].map((k) => k.slice(DECLARED.length))),
    written: ir.declaredWritten,
    registers: ir.registers,
    skipped: new Set(ir.irSkipped.map((s) => skippedKey(s.dir, s.object))),
    typeOf: (e) => exprCType(e, vt),
    addresses: new Set([
      ...(sfn.globals ?? []).map((g) => g.name),
      ...[...(sfn.statics ?? []), ...(sfn.images ?? [])]
        .filter((st) => st.type.kind === 'array' || st.type.kind === 'struct')
        .map((st) => st.name),
    ]),
    fusedCopies: new Map(),
    literalLocals: literalLocalsOf(sfn),
    motion: ir.judgesPolls ? pollStoreMotionAt(behaviors) : undefined,
    unlabelledExits: unlabelledExitsOf(sfn, locals),
  };
}

/** The writes a compiler's loop pass would move out of a loop that drives a device in `sfn`, and
 *  the plain reads it would move with them ({@link sunkPollStore}): the same judgment the count
 *  makes when it refuses such a tree, as a query over every loop. Each is the very node of the
 *  tree, for l3/pollpin.ts to spell qualified; none where the target moves no store or the tree has
 *  no loop. `ir` gives `fn`'s side of the count, asked only where a loop is judged. */
export function movedAccesses(
  fn: Fn,
  sfn: SFn,
  behaviors: EffectBehaviors = {},
  ir: () => IrEffects = () => irEffects(fn),
): MovedAccess[] {
  const loops = everyStmt(sfn.body).filter(isLoop);
  if (loops.length === 0 || pollStoreMotionAt(behaviors) === undefined) {
    return [];
  }
  const ctx = treeContext(sfn, ir(), behaviors);
  return [...new Set(loops.flatMap((l) => sunkPollStore(l, ctx)))];
}

/** `fn`'s side of the effect contract ({@link irEffects}). */
export type IrEffects = ReturnType<typeof irEffects>;

/** {@link irEffects} of `fn`, read the first time it is asked for and kept: what a caller that
 *  judges several trees of one unchanged `fn` passes to each judgment. */
export function irEffectsOnce(fn: Fn): () => IrEffects {
  let ir: IrEffects | undefined;
  return () => (ir ??= irEffects(fn));
}

/** One direction of a device count map: the count at each address it reads off, and at `?`. */
function oneDirection(m: EffectCounts, dir: Direction): { at: Map<string, number>; unplaced: number; all: number } {
  const prefix = `device:${dir}:`;
  const at = new Map<string, number>();
  let unplaced = 0;
  let all = 0;
  for (const [k, v] of m) {
    if (k.startsWith(prefix)) {
      all += v;
      if (k === `${prefix}?`) {
        unplaced = v;
      } else {
        at.set(k.slice(prefix.length), v);
      }
    }
  }
  return { at, unplaced, all };
}

/** The values each block parameter takes, over every edge into its block. */
function phiIncoming(fn: Fn): Map<Value, Value[]> {
  const incoming = new Map<Value, Value[]>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      for (const s of op.successors ?? []) {
        s.args.forEach((arg, i) => {
          const param = s.block.params[i];
          if (param !== undefined) {
            (incoming.get(param) ?? incoming.set(param, []).get(param)!).push(arg);
          }
        });
      }
    }
  }
  return incoming;
}

/** The named globals an address may be an address of: through the phis it joins, and the base an
 *  `add` or `sub` moves, as {@link addressReach} follows them. */
function namedGlobalsAt(
  defs: ReadonlyMap<Value, Op>,
  incoming: ReadonlyMap<Value, readonly Value[]>,
  addr: Value,
  seen = new Set<Value>(),
  names = new Set<string>(),
): Set<string> {
  if (seen.has(addr)) {
    return names;
  }
  seen.add(addr);
  const d = defs.get(addr);
  const from =
    d === undefined
      ? (incoming.get(addr) ?? [])
      : d.opcode === 'add'
        ? d.operands
        : d.opcode === 'sub'
          ? d.operands.slice(0, 1)
          : [];
  if (d?.opcode === 'gaddr') {
    names.add(d.attrs.sym as string);
  }
  from.forEach((v) => namedGlobalsAt(defs, incoming, v, seen, names));
  return names;
}

/** What an address may be: a stack object, something else, or either; neither is a named global. */
interface AddressReach {
  stack: boolean;
  other: boolean;
}

/** What each address may be: a stack object (a `laddr`, moved by `add`/`sub`), anything but a named
 *  global, or — through a phi whose incoming values differ — either; neither, where every address
 *  it may be is a named global's. A fixpoint, so a loop phi stepped from a `laddr` is a stack
 *  object only. */
function addressReach(
  defs: ReadonlyMap<Value, Op>,
  incoming: ReadonlyMap<Value, readonly Value[]>,
): (addr: Value) => AddressReach {
  const NONE: AddressReach = { stack: false, other: false };
  const OTHER: AddressReach = { stack: false, other: true };
  const known = new Map<Value, AddressReach>();
  // A value not yet reached stays NONE, so an `add` waiting on one does not call itself `other`.
  // One the fixpoint never steps, a parameter of the function, is no named global's address.
  const at = (v: Value) => known.get(v) ?? (defs.has(v) || incoming.has(v) ? NONE : OTHER);
  const step = (v: Value): AddressReach => {
    const d = defs.get(v);
    if (d === undefined) {
      const from = incoming.get(v) ?? [];
      return from.length === 0
        ? { stack: false, other: true }
        : { stack: from.some((a) => at(a).stack), other: from.some((a) => at(a).other) };
    }
    if (d.opcode === 'laddr') {
      return { stack: true, other: false };
    }
    // An access through a named global is exempt from the dropped rule, so a phi side that names
    // one is not what a refusal names.
    if (d.opcode === 'gaddr') {
      return NONE;
    }
    if (d.opcode !== 'add' && d.opcode !== 'sub') {
      return { stack: false, other: true };
    }
    const roots = (d.opcode === 'add' ? d.operands : d.operands.slice(0, 1)).map(at);
    const bases = roots.filter((r) => r.stack);
    if (bases.length > 0) {
      return { stack: true, other: bases.some((r) => r.other) };
    }
    return roots.some((r) => !r.other) ? NONE : { stack: false, other: true };
  };
  const values = [...defs.keys(), ...incoming.keys()];
  for (let changed = true; changed;) {
    changed = false;
    for (const v of values) {
      const was = at(v);
      const now = step(v);
      const joined = { stack: was.stack || now.stack, other: was.other || now.other };
      if (joined.stack !== was.stack || joined.other !== was.other) {
        known.set(v, joined);
        changed = true;
      }
    }
  }
  return at;
}

/** How many unplaced qualified accesses may be a stack object, and how many can be nothing else. */
interface StackUnplaced {
  may: number;
  only: number;
}

/** What an unplaced qualified access may be, given how many of `unplaced` may or must be a stack
 *  object. */
function unplacedNoun(stack: StackUnplaced, unplaced: number): { one: string; many: string } {
  if (stack.may === 0) {
    return { one: 'a device register', many: 'device registers' };
  }
  if (stack.only >= unplaced) {
    return { one: 'an address-taken stack local', many: 'address-taken stack locals' };
  }
  return { one: 'a device register or a stack local', many: 'device registers or a stack local' };
}

const NOUNS: Readonly<Record<Direction, { one: string; many: string }>> = {
  r: { one: 'read of', many: 'reads of' },
  w: { one: 'write to', many: 'writes to' },
};

/** The pinned-access half of {@link assertEffectsPreserved}, over the counts keyed by `deviceKey`:
 *  first that no access is dropped, then that none is re-run, each direction on its own. */
function devicesPreserved(
  name: string,
  ir: EffectCounts,
  named: EffectCounts,
  total: EffectCounts,
  path: EffectCounts,
  stackUnplaced: Readonly<Record<Direction, StackUnplaced>>,
): void {
  const directions = ['r', 'w'] as const;
  for (const dir of directions) {
    const made = oneDirection(ir, dir);
    const exempt = oneDirection(named, dir);
    const renders = oneDirection(total, dir);
    // An access through a named global needs no render of its own.
    const owed = (a: string) => Math.max(0, (made.at.get(a) ?? 0) - (exempt.at.get(a) ?? 0));
    const short = [...made.at.keys()].filter((a) => owed(a) > (renders.at.get(a) ?? 0));
    const deficit = short.reduce((n, a) => n + owed(a) - (renders.at.get(a) ?? 0), 0);
    if (deficit > renders.unplaced) {
      // A render at no constant address may stand for an access at any of the short addresses, so
      // with some of them only the count past them is known to be lost, and not where.
      const lost = deficit - renders.unplaced;
      throw new ContractError(
        short.length === 1
          ? `structuring dropped the ${NOUNS[dir].one} the device register at ${short[0]} in '${name}' — ` +
              'the machine made it and the source does not'
          : renders.unplaced > 0
            ? `structuring dropped ${lost} of the ${NOUNS[dir].many} the device registers at ${short.join(', ')} ` +
              `in '${name}' — the machine made them and the source does not, and the source's ` +
              `${renders.unplaced} at no constant address may stand for the others`
            : `structuring dropped ${NOUNS[dir].many} the device registers at ${short.join(', ')} in '${name}' — ` +
              'the machine made them and the source does not',
      );
    }
    const owedAll = [...made.at.keys()].reduce((n, a) => n + owed(a), 0) + Math.max(0, made.unplaced - exempt.unplaced);
    if (owedAll > renders.all) {
      throw new ContractError(
        `structuring dropped a ${NOUNS[dir].one} ${unplacedNoun(stackUnplaced[dir], made.unplaced).one} in ` +
          `'${name}' — the machine made it and the source does not`,
      );
    }
  }
  for (const dir of directions) {
    const made = oneDirection(ir, dir);
    const onPath = oneDirection(path, dir);
    let excess = 0;
    for (const [a, p] of onPath.at) {
      const n = made.at.get(a) ?? 0;
      if (p > n + made.unplaced) {
        throw new ContractError(
          `structuring emitted ${p} ${NOUNS[dir].many} the device register at ${a} on one path in '${name}', ` +
            `where the asm makes ${n + made.unplaced}`,
        );
      }
      excess += Math.max(0, p - n);
    }
    if (excess > made.unplaced || onPath.all > made.all) {
      // past the unplaced count, the excess is at the addresses, every one a device register
      const what = excess > made.unplaced ? 'device registers' : unplacedNoun(stackUnplaced[dir], made.unplaced).many;
      throw new ContractError(
        `structuring emitted ${onPath.all} ${NOUNS[dir].many} ${what} on one path in '${name}', where the ` +
          `asm makes ${made.all}`,
      );
    }
  }
}

/** Post structuring: a local the body READS must be WRITTEN somewhere in it. A materialized value
 *  renders as one `v = …` statement at its def's position while every use reads the bare name, so
 *  any pass that DISCARDS the statement's position — a collapsed switch test block, a suppressed
 *  edge copy — leaves the reads standing over whatever the register allocator left behind. That is
 *  the one wrongness the byte differ rewards rather than catches: the candidate compiles, scores,
 *  and can win.
 *
 *  PRESENCE, not reaching definitions. The stronger question needs path sensitivity through
 *  `switch` fall-through, `do-while` and `break`, where a false positive DECLINES a function that
 *  is fine; assigned nowhere at all needs none of that and has no legitimate producer. Two local
 *  kinds are exempt and both say so in their declaration: an `uninit` local stands on an `undef`,
 *  where the missing assignment IS the recovery, and a `frame` local is the machine's own slot,
 *  whose store the readability passes between here and L3 may have dropped. */
export function assertLocalsWritten(sfn: SFn): void {
  const suspect = new Set(sfn.locals.filter((l) => !l.frame && !l.uninit).map((l) => l.name));
  if (!suspect.size) {
    return;
  }
  const read = new Set<string>();
  const written = new Set<string>();
  // `&v` is a write channel this walk cannot follow — the callee/store behind it may fill the
  // object — so it counts as one.
  const walkExpr = (e: Expr): void => {
    if ((e.k === 'var' || e.k === 'addr') && suspect.has(e.name)) {
      (e.k === 'addr' ? written : read).add(e.name);
    }
    // `v++` is a read and a write, so it answers both sides.
    if (e.k === 'postincr' && suspect.has(e.name)) {
      read.add(e.name);
      written.add(e.name);
    }
    // `--ret.a` writes the local struct it updates a member of, as a store to that member does
    const member = e.k === 'cellupdate' ? memberOf(e.lv) : undefined;
    if (member !== undefined && suspect.has(member)) {
      written.add(member);
    }
    exprChildren(e).forEach(walkExpr);
  };
  // A store to a member of a local struct (`ret.a = v`) writes that local, and so does a store to
  // a subscripted element of an array member of one (`sp0.word[1] = v`, a frame union's view).
  const memberOf = (e: Expr): string | undefined =>
    e.k === 'field' && e.dot === true
      ? e.base.k === 'var'
        ? e.base.name
        : memberOf(e.base)
      : e.k === 'index' && e.subscript === true && e.base.k === 'field' && e.base.dot === true
        ? memberOf(e.base)
        : undefined;
  const walkStmt = (st: Stmt): void => {
    if (st.k === 'assign' && suspect.has(st.name)) {
      written.add(st.name);
    }
    const member = st.k === 'store' ? memberOf(st.lval) : undefined;
    if (member !== undefined && suspect.has(member)) {
      written.add(member);
    }
    stmtExprs(st).forEach(walkExpr);
    stmtChildren(st).forEach(walkStmt);
  };
  sfn.body.forEach(walkStmt);
  const orphans = [...read].filter((n) => !written.has(n));
  if (orphans.length) {
    throw new ContractError(
      `structuring emitted local(s) ${orphans.map((n) => `'${n}'`).join(', ')} in '${sfn.name}' read but ` +
        `never assigned — a def whose assignment no render position emitted`,
    );
  }
}

/** Post structuring, and after every respell variation: a `postincr` is the ONLY mention of its
 *  local inside the full expression holding it.
 *
 *  C89 leaves a program undefined when an object is modified and also read elsewhere between two
 *  sequence points, so `v1++ <= 9 && v1 != 0` is not a spelling asmlift may emit — the compiler
 *  picks either value, and the candidate still compiles and scores. The producer establishes the
 *  property on the tree it builds (structure.ts's `emitDoWhile`, judged by `PREUPDATE_COND_GATES`);
 *  what this catches is a later pass bringing a SECOND mention into that expression — `l3/coalesce.ts`
 *  renames one local onto another over a whole body, and asks nothing about this.
 *
 *  PER FULL EXPRESSION, not per function: a statement boundary is a sequence point, so the loop
 *  body reading the same name is well-defined, and a pass that duplicates a whole expression owes
 *  the evaluation-trace argument to `exprHasEffect` rather than to this contract. */
export function assertPostIncrUnshared(sfn: SFn): void {
  const overUpdated = (e: Expr): string | undefined => {
    const mentions = new Map<string, number>();
    const updated = new Set<string>();
    const walk = (x: Expr): void => {
      if (x.k === 'var' || x.k === 'addr' || x.k === 'postincr') {
        mentions.set(x.name, (mentions.get(x.name) ?? 0) + 1);
      }
      if (x.k === 'postincr') {
        updated.add(x.name);
      }
      exprChildren(x).forEach(walk);
    };
    walk(e);
    return [...updated].find((n) => mentions.get(n)! > 1);
  };
  const bad = (s: Stmt): string | undefined =>
    stmtExprs(s).map(overUpdated).find(Boolean) ?? stmtChildren(s).map(bad).find(Boolean);
  const name = sfn.body.map(bad).find(Boolean);
  if (name !== undefined) {
    throw new ContractError(
      `'${name}' is updated by a post-increment and read again in the same expression in '${sfn.name}' — ` +
        `C89 leaves which value the other read sees undefined`,
    );
  }
}

/** After a respell variation: a local a pass DELETED from the declaration list is named nowhere in the tree it
 *  produced.
 *
 *  THE FAILURE THIS CATCHES is the mirror of `assertLocalsWritten` above, and the three contracts
 *  beside it do not see it. A pass that consumes a local — l3/unmerge.ts substituting a merge temp
 *  into the arms, l3/coalesce.ts folding two names into one, l3/inlinebase.ts deleting a
 *  const-address pointer — drops the name from `sfn.locals` on the strength of an in-pass count
 *  that it is no longer mentioned. If that count is ever wrong the result is not a loud variation
 *  error: it is a candidate handed to the compiler with an undeclared identifier. Normally that is
 *  a dropped candidate, but in the REAL tier the candidate is compiled inside the project's
 *  vendored translation unit, where an orphaned name that collides with a context symbol compiles
 *  and scores. Measured on the shape that inhabits it — `locals = [p]`, body `p = 0; v16 = 1;
 *  *p = v16;` — `assertResolved`, `assertDerefsTyped` and `assertLocalsWritten` all pass: the name
 *  is neither `?` nor `undefined`, it is well-typed, and the question the third one asks is the
 *  OPPOSITE one (read but never written).
 *
 *  A DIFFERENTIAL, and that is what makes it safe to run on every respelled tree. "Every name the tree
 *  mentions is declared" is NOT the invariant and would refuse correct output everywhere:
 *  structure.ts spells a write to a scalar global as a bare `assign` whose name is declared in the
 *  project's headers and nowhere in the tree (`gBlendValue = v;` — 71 such occurrences across 22
 *  winning sources, per l3/unmerge.ts's own note), and `SFn.globals` is the symbol-map-shaped
 *  subset, not that population. So the check speaks only about names the tree ITSELF declared a
 *  moment ago and the pass then removed — a set with no legitimate inhabitant, because a pass that
 *  drops a declaration is asserting exactly this.
 *
 *  `addr` counts, like everywhere else: `&v` names the object as surely as a read does. */
export function assertNoOrphanedLocals(before: SFn, after: SFn): void {
  const kept = new Set(after.locals.map((l) => l.name));
  const dropped = new Set(before.locals.map((l) => l.name).filter((n) => !kept.has(n)));
  if (!dropped.size) {
    return;
  }
  // `l3/mentions.ts`'s walk, not a third copy of the node vocabulary — this is the LOUD BACKSTOP
  // for the mistake that predicate guards, so it is the last place that should own its own.
  // Locals only, deliberately: no L3 respell variation drops `SFn.params` (`pruneDeadParams` is L1 block
  // params, ir/simplify.ts), so a params arm here would be a refusal with no inhabitant.
  const found = mentionedLocals(after.body, dropped);
  if (found.size) {
    throw new ContractError(
      `a respell variation deleted the declaration of ${[...found]
        .sort()
        .map((n) => `'${n}'`)
        .join(', ')} in '${after.name}' ` +
        `while the tree still names ${found.size > 1 ? 'them' : 'it'} — an undeclared identifier in the candidate`,
    );
  }
}

/** The types a tree reads or writes LOCAL STORAGE at, other than an integer — the frame bytes
 *  reached by address (l3/storage.ts `localAddresses`), each access typed as it is spelled
 *  (`exprCType`: the cast on the storage, or the element struct's field). An aggregate is the
 *  element a `.field` selects from, not an access, so only scalars count. */
function localStorageNonIntegers(sfn: SFn): Set<string> {
  const { isAddress, accessAddress } = localAddresses(sfn);
  const vt = declaredTypes(sfn);
  const out = new Set<string>();
  for (const e of walkExprs(sfn.body)) {
    if ((e.k === 'index' || e.k === 'field') && isAddress(accessAddress(e))) {
      const t = exprCType(e, vt);
      if (t !== undefined && t.kind !== 'int' && t.kind !== 'struct' && t.kind !== 'array') {
        out.add(typeToString(t));
      }
    }
  }
  return out;
}

/** After a respell variation: no access to LOCAL STORAGE is re-typed to a non-integer.
 *
 *  The frame audit's licence for a runtime index wider than a byte (frontend/frame-objects.ts
 *  `indexedWidth`) rests on what L3 SPELLS: agbcc at -O2 keeps a read ordered after a store to the
 *  same bytes only while both are integers of one width, and gives a pointer (or `long`, or a
 *  float) an alias set of its own, so a variation that re-types the bytes' reads hands the
 *  compiler a stale read the asm never had — C that compiles, scores, and is wrong. `/ptr-field`'s
 *  `over-local-storage` gate is the refusal that names itself; this is the backstop for the next
 *  variation that re-types, failing at its own stage rather than three away.
 *
 *  A DIFFERENTIAL, like `assertNoOrphanedLocals`: it judges only a non-integer type the tree it
 *  derives from did not already read the storage at. The default tree is the frame audit's
 *  answer, and a type it gives a local object (a header-typed out-parameter's pointer member, say)
 *  is the source's own spelling, not a variation's claim. */
export function assertLocalStorageStaysInteger(before: SFn, after: SFn): void {
  const had = localStorageNonIntegers(before);
  const added = [...localStorageNonIntegers(after)].filter((t) => !had.has(t));
  if (added.length) {
    throw new ContractError(
      `a respell variation re-typed an access to local storage in '${after.name}' as ${added
        .sort()
        .map((t) => `'${t}'`)
        .join(', ')} — not an integer, so agbcc may read it stale past an integer store to the same bytes`,
    );
  }
}

/** The frame unions `sfn` declares (frontend/frame-objects.ts `unionViews`, structure/memory-access.ts
 *  `laddrType`), whether an expression is an address into one (`reaches`: `&u` under casts and
 *  `+`/`-`, or a local ever assigned such a value), and whether it is one on EVERY path
 *  (`onlyFrame`: a local every assignment of which is such an address, as frame-objects.ts
 *  `frameOnEveryPath` reads a phi of the frame on every edge). None where it declares no union. */
function frameUnionAddresses(sfn: SFn):
  | {
      unions: ReadonlyMap<string, IrType>;
      reaches: (e: Expr) => boolean;
      onlyFrame: (e: Expr) => boolean;
      isView: (e: Expr) => boolean;
    }
  | undefined {
  const unions = new Map(sfn.locals.filter((l) => l.type.kind === 'union').map((l) => [l.name, l.type]));
  if (unions.size === 0) {
    return undefined;
  }
  const reaches = (e: Expr, held: ReadonlySet<string>): boolean => {
    switch (e.k) {
      case 'addr':
        return unions.has(e.name);
      case 'var':
        return held.has(e.name);
      case 'cast':
        return reaches(e.e, held);
      case 'bin':
        return (e.op === '+' || e.op === '-') && (reaches(e.l, held) || reaches(e.r, held));
      default:
        return false;
    }
  };
  const assigns = assignsIn(sfn.body);
  const held = taintOverAssigns(assigns, [], (a, t) => reaches(a.value, t));
  const onlyFrame = (e: Expr, only: ReadonlySet<string>): boolean => {
    switch (e.k) {
      case 'addr':
        return unions.has(e.name);
      case 'var':
        return only.has(e.name);
      case 'cast':
        return onlyFrame(e.e, only);
      case 'bin':
        return (e.op === '+' || e.op === '-') && (onlyFrame(e.l, only) || onlyFrame(e.r, only));
      default:
        return false;
    }
  };
  // the greatest set of held locals every assignment of which is a frame address given the set:
  // a parameter holds its caller's value before any assignment, so it is never one
  const params = new Set(sfn.params.map((p) => p.name));
  const only = new Set([...held].filter((n) => !params.has(n)));
  for (let shrank = true; shrank;) {
    shrank = false;
    for (const a of assigns) {
      if (only.has(a.name) && !onlyFrame(a.value, only)) {
        only.delete(a.name);
        shrank = true;
      }
    }
  }
  return {
    unions,
    reaches: (e) => reaches(e, held),
    onlyFrame: (e) => onlyFrame(e, only),
    isView: (e) => e.k === 'field' && e.dot === true && e.base.k === 'var' && unions.has(e.base.name),
  };
}

/** Why a frame union read or written through a POINTER to its bytes may be reordered past another
 *  access, or null. Such an access is one a phi carries there (`v0 = c ? (u16 *)((u32)&sp0 + 8) :
 *  (u16 *)&gHalf; … *v0`), which names no view, so agbcc orders it by its own type's alias set
 *  (c-common.c `c_get_alias_set`): a view is set 0 and a character type is too, both conflicting
 *  with every set, and the signed and unsigned integers of one width share one. Any other set is
 *  disjoint, and agbcc moves one access past the other — compiled, it hoists the read out of the
 *  loop the store is in, where the machine reloaded it. So, views and bytes aside, every access the
 *  pointer access may be reordered across (every store beside a read, every access beside a store)
 *  is held to the pointer's one width and to a type the tree itself states as an integer:
 *    - an element through a cast, a local or a parameter, whose type `exprCType` reads;
 *    - never a global's bare name, nor an element or member reached from one, nor a member at
 *      all: those are typed by a declaration, which may be an enum, a pointer or a `long` at the
 *      pointer's width (compiled, a `u8 *` store, an `enum` store and a `long` store each let the
 *      `s32` read be hoisted). The structurer spells every global through its cast where this
 *      applies (structure.ts, beside the declaration-shape override).
 *  A pointer that holds the union's address on every path (`onlyFrame`) reaches no other object,
 *  so the accesses beside it are held to nothing. The pointer accesses themselves are one width
 *  and an integer type. Judged on the printed tree
 *  because the types are the printer's: the frame audit's width rule (`pointerAccessRefusal`)
 *  only tells which frames may reach here. */
export function frameUnionPointerRefusal(sfn: SFn): string | null {
  const at = frameUnionAddresses(sfn);
  if (at === undefined) {
    return null;
  }
  const vt = declaredTypes(sfn);
  const own = new Set([...sfn.params, ...sfn.locals, ...(sfn.statics ?? []), ...(sfn.images ?? [])].map((x) => x.name));
  type Index = Extract<Expr, { k: 'index' }>;
  const through: { e: Index; store: boolean }[] = [];
  // every other access: an element, a member, or a global's bare name
  const others: { e: Expr; store: boolean }[] = [];
  const visit = (e: Expr, store: boolean): void => {
    if (at.isView(e)) {
      return;
    }
    if (e.k === 'index' && at.isView(e.base)) {
      visit(e.idx, false);
      return;
    }
    if (e.k === 'index' && e.width !== 1) {
      (at.reaches(e.base) ? through : others).push({ e, store });
    } else if (e.k === 'field' || (e.k === 'var' && !own.has(e.name))) {
      others.push({ e, store });
    } else if (e.k === 'postincr' && !own.has(e.name)) {
      others.push({ e, store: true });
    } else if (e.k === 'cellupdate') {
      // a cell update writes its cell: judged as the store it is (and the read beside it with it)
      visit(e.lv, true);
      return;
    }
    exprChildren(e).forEach((x) => visit(x, false));
  };
  const walk = (list: readonly Stmt[]): void => {
    for (const st of list) {
      if (st.k === 'store') {
        visit(st.lval, true);
        visit(st.value, false);
      } else {
        if (st.k === 'assign' && !own.has(st.name)) {
          others.push({ e: { k: 'var', name: st.name }, store: true });
        }
        stmtExprs(st).forEach((e) => visit(e, false));
      }
      stmtLists(st).forEach(walk);
      if (st.k === 'for') {
        walk([st.init, ...st.inc]);
      }
    }
  };
  walk(sfn.body);
  if (through.length === 0) {
    return null;
  }
  const widths = new Set(through.map(({ e }) => e.width));
  if (widths.size > 1) {
    return `accesses a frame union through pointers to its bytes at ${[...widths].join(' and ')} bytes wide`;
  }
  const [w] = widths;
  if (through.some(({ e }) => exprCType(e, vt)?.kind !== 'int')) {
    return 'accesses a frame union through a pointer to its bytes at a type that is no integer';
  }
  const isPointer = (e: Expr): boolean => {
    const t = exprCType(e, vt);
    return t?.kind === 'ptr' || t?.kind === 'array';
  };
  // whether the type `exprCType` reads off an expression is one a declaration states: a global's
  // bare name, a member, or an element printed bare (no cast: backend/cfamily.ts
  // `legalizedIndexBase`) off a base that is one, or that only its `baseElem` types
  const byDeclaration = (e: Expr): boolean => {
    switch (e.k) {
      case 'var':
        return !own.has(e.name);
      case 'addr':
      case 'field':
        return true;
      case 'bin':
        return (
          (e.op === '+' || e.op === '-') && (isPointer(e.l) ? byDeclaration(e.l) : isPointer(e.r) && byDeclaration(e.r))
        );
      case 'index': {
        const bt = exprCType(e.base, vt);
        const bare = derefStrideOk(
          bt ?? (e.baseElem === undefined ? undefined : T.ptr(e.baseElem)),
          e.width,
          e.signed,
          e.float === true,
        );
        return bare && (bt === undefined || byDeclaration(e.base));
      }
      default:
        return false;
    }
  };
  // only a pointer that may hold another object's address meets that object's accesses: one that
  // holds the union on every path reaches its bytes alone, beside views and bytes of set 0 and the
  // other pointer accesses held to its width above (frame-objects.ts stamps `throughPointer`, and
  // structure.ts casts the globals, on the same reading)
  const escaping = through.filter(({ e }) => !at.onlyFrame(e.base));
  if (escaping.length === 0) {
    return null;
  }
  const writes = escaping.some(({ store }) => store);
  for (const { e, store } of others) {
    if (!store && !writes) {
      continue;
    }
    const what = `${store ? 'writes' : 'reads'} memory beside an access of a frame union through a pointer to its bytes`;
    if (e.k !== 'index') {
      return `${what}, at the type a declaration gives it, which may not share the pointer's alias set`;
    }
    if (e.width === 1) {
      continue;
    }
    if (byDeclaration(e) || exprCType(e, vt)?.kind !== 'int' || e.width !== w) {
      return `${what}, ${e.width} bytes wide at a type that may not share the ${w}-byte pointer access's alias set`;
    }
  }
  return null;
}

/** A FRAME UNION IS READ AND WRITTEN ONLY THROUGH ITS VIEWS. The frame audit declares storage
 *  accessed at two widths over one byte as a union of per-width views (frontend/frame-objects.ts
 *  `unionViews`, structure/memory-access.ts `laddrType`), because agbcc gives an access through a union member
 *  alias set 0 and reorders nothing past it — where a cast on the same bytes is read stale past a
 *  store of the other width. That licence holds only while EVERY access is a member access:
 *    - the union's name appears only as the base of a view (`u.half`), and an element of an array
 *      view is subscripted, element 0 included — `*u.half` dereferences the view's decay, an
 *      INDIRECT_REF agbcc types by its pointee and reads stale exactly as the cast (compiled);
 *    - and subscripted at the view's own type, never through a cast on it: `((u16 *)u.half)[0]`,
 *      which the printer makes of a subscript at another type (backend/cfamily.ts
 *      `legalizedIndexBase`), is an INDIRECT_REF too, and agbcc hoisted a read through a pointer a
 *      phi carries past such a store (compiled);
 *    - nothing is accessed through its ADDRESS (`&u`, under casts and `+`/`-`, or a local ever
 *      assigned such a value, as the base of a subscript or a deref) except as
 *      `frameUnionPointerRefusal` admits — the cast spelling again, typed by its own width, which
 *      is what a pointer a phi carries there reads and writes — and an arrow (a member read
 *      through the address) is refused outright. The address itself may go anywhere a value goes
 *      — a call's argument, a device's source register — since handing it on accesses nothing.
 *  ABSOLUTE, not a differential: the default tree satisfies it by construction, save for the
 *  pointer clause, which structure refuses there first (pipeline.ts `structureChecked`), so any
 *  tree that does not was made by a variation. Checked on the default tree (pipeline.ts) and on
 *  every respelled one (rank.ts, beside `assertLocalStorageStaysInteger`). */
export function assertFrameUnionsViewed(sfn: SFn): void {
  const at = frameUnionAddresses(sfn);
  if (at === undefined) {
    return;
  }
  const { unions, reaches, isView } = at;
  const bad = (why: string): never => {
    throw new ContractError(`'${sfn.name}' ${why} — agbcc may read the frame union stale through it`);
  };
  const underCasts = (e: Expr): Expr => (e.k === 'cast' ? underCasts(e.e) : e);
  const visit = (e: Expr): void => {
    if (e.k === 'field' && isView(e)) {
      if (memberOf(unions.get((e.base as { name: string }).name), e.name) === undefined) {
        bad(`names '${e.name}', which is no view of the frame union`);
      }
      return;
    }
    if (e.k === 'index' && isView(e.base)) {
      if (e.idx.k === 'const' && e.idx.value === 0 && e.subscript !== true) {
        bad('dereferences a view of a frame union (`*u.view`) instead of subscripting it');
      }
      const view = memberOf(
        unions.get((e.base as { base: { name: string } }).base.name),
        (e.base as { name: string }).name,
      );
      if (view !== undefined && !derefStrideOk(view.type, e.width, e.signed, e.float === true)) {
        bad(`subscripts the view '${view.name}' of a frame union at another type, which prints through a cast on it`);
      }
      visit(e.base);
      visit(e.idx);
      return;
    }
    if (e.k === 'index' && e.base.k === 'cast' && isView(underCasts(e.base))) {
      bad('subscripts a view of a frame union through a cast on it');
    }
    if (e.k === 'field' && e.dot !== true && reaches(e.base)) {
      bad('accesses a frame union through a pointer to its bytes');
    }
    if (e.k === 'var' && unions.has(e.name)) {
      bad(`uses the frame union '${e.name}' other than through a view`);
    }
    exprChildren(e).forEach(visit);
  };
  const walk = (list: readonly Stmt[]): void => {
    for (const st of list) {
      if (st.k === 'assign' && unions.has(st.name)) {
        bad(`assigns the frame union '${st.name}' whole`);
      }
      stmtExprs(st).forEach(visit);
      // a `for`'s init and inc are statements of their own, outside both lists
      stmtLists(st).forEach(walk);
      if (st.k === 'for') {
        walk([st.init, ...st.inc]);
      }
    }
  };
  walk(sfn.body);
  const why = frameUnionPointerRefusal(sfn);
  if (why !== null) {
    bad(why);
  }
}

/** After a respell variation: every read of a MINTED local — its ADDRESS being taken included — must sit where
 *  that local's assignment has already run.
 *
 *  THE failure a placing variation can ship, and the only one the byte differ rewards: a base local whose
 *  assignment does not reach a use is a DIFFERENT VARIABLE — C that compiles, scores, and can win
 *  (the shape #106 shipped). `contracts.ts`'s `assertLocalsWritten` does not see it: it accumulates
 *  reads and writes as SETS over the whole body, so a local assigned in one arm and read after the
 *  `if` is written somewhere and passes.
 *
 *  Checked on the EMITTED tree rather than argued from the plan, because the plan is what a bug
 *  would be in. `rank.ts`'s `respell` catches the throw and drops the candidate, so the wrong
 *  answer becomes a reported variation error instead of a scored spelling.
 *
 *  IT LIVES HERE, beside `assertLocalsWritten`, because it has that check's population and that
 *  check's call site: respell variations that place a def — l3/sinkinit.ts, l3/basecse.ts's first-use policy,
 *  l3/nearbase.ts, l3/reindex.ts, l3/scopebase.ts, l3/argbase.ts — are the population that can
 *  produce the failure, so the check belongs on every respelled tree rather than on one variation's.
 *
 *  Called ABSOLUTELY by the placing variations that put an init inside a nested list, each over its own
 *  plan; everywhere else it is reached through `assertPlacementSurvives` below, which is a
 *  DIFFERENTIAL — so a placement no respelled tree ever satisfied is not judged, and a variation that
 *  mints nothing is not judged at all.
 *
 *  A nested list gets a COPY of the reaching set, so an assignment inside one arm does not count as
 *  reaching anything after the `if`. */
export function assertHoistsDominate(sfn: SFn, minted: ReadonlySet<string>): void {
  if (minted.size === 0) {
    return;
  }
  const readUndominated = (e: Expr, live: ReadonlySet<string>): string | null => {
    // `&p` COUNTS, the same mention the placing passes query on (l3/hoist.ts): the address is what
    // a callee reads the cell through, so an init has to precede it as surely as it must precede a
    // read. `mentionedName` is the vocabulary rather than a pair of arms here for that reason.
    const n = mentionedName(e);
    if (n !== undefined && minted.has(n) && !live.has(n)) {
      return n;
    }
    let bad: string | null = null;
    mapExprChildren(e, (c) => {
      bad ??= readUndominated(c, live);
      return c;
    });
    return bad;
  };
  const judge = (heads: readonly Expr[], live: ReadonlySet<string>): void => {
    for (const e of heads) {
      const bad = readUndominated(e, live);
      if (bad) {
        throw new ContractError(
          `'${sfn.name}' reads '${bad}' where its assignment does not reach — ` +
            `a def placed below a use it claims to serve`,
        );
      }
    }
  };
  const walk = (list: Stmt[], live: Set<string>): void => {
    for (const st of list) {
      // A `for`'s INIT runs once, before the condition, the inc and the body — so its assignment
      // reaches all three, and the loop's own parts are statements with their own nested lists.
      // `l3/reindex.ts` mints an induction variable whose ONLY def is that init, so reading the
      // `for` as one flat head list rejects every counted walk it spells.
      if (st.k === 'for') {
        walk([st.init], live);
        judge(stmtExprs(st), live);
        walk(st.inc, new Set(live));
        walk(st.body, new Set(live));
        continue;
      }
      judge(stmtExprs(st), live);
      for (const child of stmtLists(st)) {
        walk(child, new Set(live));
      }
      if (st.k === 'assign' && minted.has(st.name)) {
        live.add(st.name);
      }
    }
  };
  walk(sfn.body, new Set());
}

/** The same guarantee across a re-spelling that MOVES statements over a placement another pass
 *  already made — `rank.ts`'s stacked variations (`/initfirst`, `/pollguard`, `/pollread`), derived
 *  onto every respelled tree after the variation placed its defs, and the variation-on-variation compositions in
 *  the same file where a def-moving pass (`sinkInitsToFirstUse`, `nearBaseClusters`,
 *  `reindexWalks`) runs on a tree a placing variation built. `pollReads` folds a materialized re-read
 *  back into a loop condition, which is exactly such a move.
 *
 *  A DIFFERENTIAL, which is what makes it safe on every variation: the walk judges the reshaped tree
 *  only where it already described the unshaped one, so a placement it cannot model (a def inside
 *  a loop body read earlier in the same body is assigned on every iteration but the first) is not
 *  judged either way. `minted` may name a local `before` does not carry — a mover mints its own —
 *  and that one is judged absolutely, which is the same thing: a name absent from `before` is
 *  never read there. */
export function assertPlacementSurvives(before: SFn, after: SFn, minted: ReadonlySet<string>): void {
  if (minted.size === 0) {
    return;
  }
  try {
    assertHoistsDominate(before, minted);
  } catch {
    return;
  }
  assertHoistsDominate(after, minted);
}

/** Post structuring: the AST's memory accesses and operators must be SPELLABLE — a `field`
 *  node's base a pointer-to-struct (`->`) or a struct value (`.`, an array element) carrying
 *  that field; no pointer operand under an operator C rejects; and every SCALAR `index` node's
 *  width a real C scalar width (a regressing pass emitting width 3 would print as the
 *  nonexistent `(u24 *)` typedef and fail at candidate compile three stages later). Index BASES
 *  are deliberately not checked: the width-carrying node makes every base legalizable — the C
 *  family casts at the node's width, Pascal declines loud — so a non-pointer base is a backend
 *  spelling decision, not an ill-formed tree. Only DEFINITE violations throw: an expression
 *  whose C type is not statically knowable here (a call's return, a gap marker) passes. */
export function assertDerefsTyped(sfn: SFn): void {
  const vt = declaredTypes(sfn);
  const ctype = (e: Expr): IrType | undefined => exprCType(e, vt);
  const bad: string[] = [];
  // A `void` function must not RETURN A VALUE. Holds by construction today — returnType() answers
  // void only when every `ret` is operand-less — but `retType` has two producers (the recovered
  // type and the prototype's `returnsVoid`) and the value-suppression lives in a third place
  // (structure.ts's return lowering), so a regressing edit to any of them prints `return expr;`
  // inside a void function. That is ill-formed C the candidate compiler only rejects two stages
  // later, with a diagnostic pointing at the symptom rather than the pass. Cheap to state here.
  if (sfn.retType.kind === 'void') {
    const valued = (stmts: Stmt[]): boolean =>
      stmts.some((s) => (s.k === 'return' && s.value !== undefined) || valued(stmtChildren(s)));
    if (valued(sfn.body)) {
      bad.push(`function '${sfn.name}' is typed void but a return carries a value`);
    }
  }
  // Ops C rejects outright on a pointer operand (the additive ops and &&/|| are legal C).
  const NO_PTR_OPS = new Set<BinOp>(['&', '|', '^', '<<', '>>', '>>>', '*', '/', '/u', '%', '%u']);
  // The comparison operators — where a bare `&SYM` operand is SIGN-ambiguous, not ill-formed.
  const CMP_OPS = new Set(['<', '<=', '>', '>=', '==', '!=']);
  // 1/2/4 only. `s64` IS in the typedef vocabulary now (target.ts C_TYPEDEFS), and the 8-byte
  // ACCESS still is not: nothing in this pipeline recognises a pair of word loads as one 64-bit
  // read, so a width-8 index here would be a claim no pass makes. The rule pre-empts the
  // three-stages-later failure either way. (If f64 loads ever land they are floats, not a scalar
  // width here.) Adding 8 would also silently under-report in `l3/typing.ts` `exprIntWidth`, whose
  // soundness rests on memory not being a way a 64-bit value enters a rendered expression.
  const SCALAR_WIDTHS = new Set([1, 2, 4]);
  // Dot-form field bases (struct-array elements) carry the struct STRIDE as their width — any
  // stride matching the element size is legal there (the tree-level struct cast governs the
  // spelling; a stride/size MISMATCH types scalar in exprCType and the field rule flags it).
  // Collected as fields are visited, BEFORE recursing into their children — which is what makes
  // `walkExprs`' PRE-ORDER load-bearing here rather than incidental: the exemption is recorded on
  // the `field` node and read at the `index` node beneath it. Identity-keyed: a future
  // subtree-SHARING pass (CSE-style) would leak the exemption to aliased bare uses — trees are
  // freshly built per node today (structure.ts), which this relies on.
  const structElem = new Set<Expr>();
  // AN ELEMENT OF AN ARRAY OF POINTERS, subscripted by the array's own name (a global the
  // structurer typed a pointer to pointers: structure/globalaccess.ts `bareElementType`), is a
  // POINTER in the emitted C, and the machine read and wrote a word. Its value is therefore read
  // only through a cast (`(s32)gArr[i]`, structure.ts `pointerElementRead`) and written only as
  // the whole target of a store: bare under `+` it adds pointees where the asm added bytes, bare
  // under a compare it compares unsigned whatever the asm's branch was, and neither is ill-formed
  // C a compiler would reject. A pass that rebuilds such a read without its cast is refused here
  // rather than published.
  //
  // Decided by POSITION, not by node: each store target and each cast operand is one spelled
  // position of its node, and a node the walk reaches more often than it was spelled sits bare
  // somewhere. A leak here is not `structElem`'s, which the compiler rejects: the bare
  // `gArr[i] + 8` compiles. So a tree that shares one element node between a store's target and its
  // value, or between a cast and a bare argument, is refused like one that built two. The walk is
  // pre-order, so a cast is counted before its operand is reached; a store's target is counted
  // before the walk starts.
  const shadowed = new Set([...sfn.params, ...sfn.locals].map((v) => v.name));
  const pointerArrays = new Set(
    (sfn.globals ?? [])
      .filter((g) => g.type.kind === 'ptr' && g.type.to.kind === 'ptr' && !shadowed.has(g.name))
      .map((g) => g.name),
  );
  const pointerElementOf = (e: Expr): string | undefined =>
    e.k === 'index' && e.base.k === 'var' && pointerArrays.has(e.base.name) ? e.base.name : undefined;
  const spelledPositions = new Map<Expr, number>();
  const spelledAt = (e: Expr): void => {
    if (pointerElementOf(e) !== undefined) {
      spelledPositions.set(e, (spelledPositions.get(e) ?? 0) + 1);
    }
  };
  if (pointerArrays.size > 0) {
    for (const s of everyStmt(sfn.body)) {
      if (s.k === 'store') {
        spelledAt(s.lval);
      }
    }
  }
  for (const e of walkExprs(sfn.body)) {
    // …and an 8-byte FLOAT access is a double (l3/ast.ts `index.float`), the f64 load that note
    // anticipates: a float, not an integer width, so `exprIntWidth` never sees it.
    if (e.k === 'index' && !structElem.has(e) && !SCALAR_WIDTHS.has(e.width) && !(e.float === true && e.width === 8)) {
      bad.push(`index width ${e.width} is not a C scalar width`);
    }
    if (e.k === 'cast') {
      spelledAt(e.e);
    }
    const pointerArray = pointerElementOf(e);
    if (pointerArray !== undefined) {
      const left = (spelledPositions.get(e) ?? 0) - 1;
      spelledPositions.set(e, left);
      if (left < 0) {
        bad.push(`pointer element '${pointerArray}[…]' read with no cast to the integer the assembly read`);
      }
    }
    // The emitter legalizes pointer operands away from these ops (structure/pointer-spelling.ts
    // `ARITH_ROWS`, its `bitwise` row); a pointer surviving here is ill-typed C the compiler will
    // reject.
    if (e.k === 'bin' && NO_PTR_OPS.has(e.op)) {
      for (const side of [e.l, e.r]) {
        if (ctype(side)?.kind === 'ptr') {
          bad.push(`pointer operand under '${e.op}'`);
        }
      }
    }
    // A bare global ADDRESS `&SYM` under `+`/`-` is an ESCAPING interior pointer: C scales the byte
    // offset by sizeof(SYM), which is unknown for a header-typed global, so `&SYM + N` is byte-
    // inexact. Nothing emits this shape anymore: a load/store base folds byte-correctly (globalOf
    // turns `&SYM + N` into an `index`/`field` node whose base is a bare `addr`), and the additive
    // lowering intifies every other `addr` operand to `(u32)&SYM` (structure/pointer-spelling.ts
    // ARITH_ROWS — the cast types int, so it never lands here). A bare `addr` reaching a `+`/`-`
    // operand is therefore a lowering REGRESSION — flag it rather than emit wrong bytes.
    if (e.k === 'bin' && (e.op === '+' || e.op === '-')) {
      const addrSide = e.l.k === 'addr' ? e.l : e.r.k === 'addr' ? e.r : undefined;
      if (addrSide) {
        bad.push(`interior pointer arithmetic on the global address '&${addrSide.name}'`);
      }
    }
    // A bare global address `&SYM` as a COMPARISON operand is the same unspelled escape under a
    // different operator — and worse than ill-formed: the compare's SIGNEDNESS is spelled by the
    // operand TYPES (the structurer maps icmp_ult and icmp_slt to the same '<'), and `&SYM`'s C
    // type is the project's own declaration, unknowable here — so the emitted compare can flip
    // signedness against the asm's, silently. The cmp lowering intifies it signedness-aware
    // (`(u32)`/`(s32)&SYM` — structure.ts intifyAddrCmp; the cast types int, so it never lands
    // here). A bare `addr` reaching a comparison operand is therefore a lowering REGRESSION —
    // flag it rather than emit sign-ambiguous C.
    if (e.k === 'bin' && CMP_OPS.has(e.op)) {
      for (const side of [e.l, e.r]) {
        if (side.k === 'addr') {
          bad.push(`bare global address '&${side.name}' as a comparison operand`);
        }
      }
    }
    // `!p` is legal C (pointer truthiness); `-p`/`~p` are not.
    if (e.k === 'un' && e.op !== '!' && ctype(e.e)?.kind === 'ptr') {
      bad.push(`pointer operand under unary '${e.op}'`);
    }
    if (e.k === 'field') {
      if (fieldSpellsDot(e)) {
        structElem.add(e.base);
      }
      const bt = ctype(e.base);
      if (bt) {
        // type-check against the same dot-vs-arrow spelling the printer will use (shared rule)
        const st = fieldSpellsDot(e) ? bt : bt.kind === 'ptr' ? bt.to : undefined;
        if (!st || (st.kind !== 'struct' && st.kind !== 'union')) {
          bad.push(`member access '${e.name}' on a non-struct base (C type '${typeToString(bt)}')`);
        } else if (memberOf(st, e.name) === undefined) {
          bad.push(`member access '${e.name}' not declared on '${typeToString(st)}'`);
        }
      }
    }
  }
  if (bad.length) {
    throw new ContractError(
      `structuring emitted ill-typed C in '${sfn.name}': ${bad[0]}${bad.length > 1 ? ` (+${bad.length - 1} more)` : ''}`,
    );
  }
}
