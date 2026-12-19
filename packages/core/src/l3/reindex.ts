// asmlift L3 — the walk→index RESPELL VARIATION, differ-ranked.
//
// A compiler strength-reduces a source-level `arr[i]` loop into a pointer WALK (`*p; p += 1`),
// so asmlift's faithful lift of the machine form emits the walk — but recompiling the walk
// rarely reproduces the bytes the INDEXED source produced (different induction variable,
// different regalloc). Which representation the source used is genuinely ambiguous from asm —
// exactly the class of ambiguity asmlift resolves by CANDIDATES, not guesses (rank.ts: "types
// are differ-ranked variations"). This module produces the indexed re-spelling of a structured
// function; enumerateCandidates emits BOTH and the objdiff score referees.
//
// v1 SCOPE (decline over approximate): a loop is re-spelled only when ALL hold —
//   • it is a `for`/`while` whose pointer induction var `p` (declared `T *`) steps by exactly
//     ONE element (`p = p + 1`) as the loop's `inc` (for) / LAST body statement;
//   • `p`'s init `p = <base>` is the `for` init or the statement immediately preceding the
//     `while`/`dowhile`, with `<base>` a plain var that is never written inside the loop;
//   • every other use of `p` in the loop is a deref base (`p[k]`) or the loop condition
//     comparing `p` against `<base> + N` (the inlined bound shape — `p < base + n`);
//   • `p` is not read after the loop (its post-loop value would be base + iterations).
// The rewrite: `i = 0` (a fresh s32 local) replaces the init, `p[k]` → `base[i + k]` (`base[i]`
// for k 0), the bound → `i <op> N`, the step → `i = i + 1`. Everything else declines — the
// function keeps only its walk spelling, and no candidate is emitted.
//
// v2 SCOPE — the GUARDED COUNTDOWN, the shape agbcc actually emits for `for(i=0;i<n;i++) a[i]`:
//
//     if (0 >= n) { C } else { C ⊎ { p = B; k = n }; do { BODY; p += 1; k -= 1 } while (k != 0) }
//
// re-spells as `C; p = B; for (i = 0; i < n; i++) BODY[p[c] → p[i + c]]`. The `for` tests at top,
// so the guard disappears (it IS the for-condition at entry), and the skip arm C disappears with
// it (its statements are the loop-preceding subset of the else arm, now unconditionally hoisted).
// The walk pointers KEEP their init and lose their step — gcc folds a loop-invariant pointer
// local into addressing, so `p = B; … p[i]` and `B[i]` compile identically, and keeping the
// local is what lets the `/volatile` variation qualify a numeric B. Several walk pointers share the
// one counter (`dotprod`'s a/b pair). Its OWN rules, on top of the shared table below —
//   • the guard tests THE SAME var the counter is initialised from, against 0, in the sense that
//     skips the loop; the do-while exit is exactly `k != 0`;
//   • the skip arm's statements equal, in order, the else arm's loop-preceding statements minus
//     the induction inits — anything left over means the arms are not the same computation;
//   • n is never assigned in the function (a moving bound has no single trip count).
// Everything else declines — the function keeps its countdown spelling, no candidate emitted.
//
// THE SHARED ADMISSION TABLE (`COUNTDOWN_GATES`) — the rules v2 and v4 both answer, as data, so
// "is this rule load-bearing?" is an ablation a test runs rather than an argument a reader
// audits. Each entry's `why` is its label; the argument is here:
//   • the counter is INTEGER-typed. A pointer's `k - 1` strides its element size, so the trip
//     count the rewrite computes would be a different loop's;
//   • the counter is a DECLARED local or param. The rewrite deletes its init and its decrement,
//     licensed by the four-roles rule proving nothing in THIS function reads it afterwards — not
//     a property a global has, whose final value every other caller, ISR and translation unit
//     observes. structure.ts spells a store to a bare scalar global as an `assign` like any
//     other, so a global counter arrives here looking exactly like a local one;
//   • neither the counter nor any walk pointer is declared `volatile`. Deleting the init, the
//     decrement or a `p += 1` deletes accesses another agent is expected to see — a DMA-published
//     frame slot (structure.ts stamps those) is the live shape;
//   • the counter appears in EXACTLY its four roles (init write, decrement write + read, exit
//     read), counted over the whole function; any other use — a leftover's read, the body's, a
//     nested loop's, or an ESCAPED ADDRESS (`&k`, which the mention count sees) — would survive
//     the deletion;
//   • no walk pointer is stepped TWICE in one body — two `p += 1` stride 2, which `p[i]` does
//     not. (That the tail holds a decrement and at least one step is shape recognition, not an
//     admission rule: without them there is no countdown here to refuse.);
//   • each walk pointer has an init ahead of the loop whose base the rewrite can leave standing:
//     a var, or a rematerializable address (see `rematerializableAddress`);
//   • every p is mentioned only inside the loop shape, and never by a leftover statement — a
//     leftover outlives the deleted step, and its skip-arm twin reads a pointer that path never
//     initialised;
//   • every deref of a walk pointer reads its own element size (a `*(u8 *)p` over an `s32 *`
//     walk strides 4 as a walk but 1 re-indexed — the v1 stride rule, same reason);
//   • BODY has no `break`/`continue` targeting this loop — the original steps sat in the body's
//     tail, which a `continue` skips, but a `for`'s inc runs: the two shapes genuinely differ.
// Past the table, the counter's DECLARATION is retired with its writes: nothing mentions it any
// more, and a declared-but-untouched local reads as the deliberate `uninit` slot it is not.
//
// v3 SCOPE — the up-counting walk with an EXPRESSION base (`p = (T *)(EXPR)` ahead of a
// counter-carried do-while): full rules at `tryExprWalk` below.
//
// v4 SCOPE — the UNGUARDED countdown, the shape agbcc emits for `for(i=0;i<C;i++) a[i]` with a
// LITERAL bound. A constant trip count needs no zero-trip guard, and the exit test agbcc writes
// for it is `>= 0` rather than v2's `!= 0`:
//
//     p = B; k = C; do { BODY; p += 1; k -= 1 } while (k >= 0)
//
// re-spells as `p = B; for (i = 0; i < C + 1; i++) BODY[p[c] → p[i + c]]` — k counts C…0, so the
// body runs C + 1 times. Everything downstream of the counter's init is v2's (respellCountdown);
// what this shape adds is its own two rules —
//   • the counter is declared SIGNED. `k >= 0` never fails for an unsigned k, so an unsigned
//     declaration describes a loop that does not terminate, and `C + 1` would be a fiction;
//   • C is a constant in [0, S32_MAX). Below zero `k = -1` runs the body once rather than
//     `C + 1 = 0` times; at the top C + 1 wraps negative and the `for` runs zero times.
// The induction inits are read out of the statements PRECEDING the do-while in its own list
// rather than out of a guard arm, and the counter's init is the only one the rewrite deletes.
import { IrType, T } from '../ir/types';
import {
  Expr,
  SFn,
  Stmt,
  SwitchCase,
  caseEndGotoLeaves,
  mapExprChildren,
  mapStmtExprs,
  mentionedName,
  rematerializableAddress,
  stmtChildren,
  stmtExprs,
  walkExprs,
} from './ast';
import { type Gate, firstRejection } from './gates';
import { takenNames } from './hoist';
import { calleeWritable, nameStorage } from './storage';
import { type VarTypes, declaredTypes } from './typing';

interface WalkLoop {
  p: string; // the pointer induction var
  base: string; // the var `p` was initialised from
}

/** Total mentions of `name` across a statement list (reads, writes, everywhere) — `mentionedName`'s
 *  whole vocabulary, because the accounting these recognizers rest on is "nothing else in the
 *  function touches this name", which a var-only count cannot say. `&x` is how a frame local's
 *  address renders (structure.ts laddrName), and an escaped address is a read of the object by
 *  whatever holds it. */
function countMentions(stmts: Stmt[], name: string): number {
  let n = 0;
  const inExpr = (e: Expr): void => {
    if (mentionedName(e) === name) {
      n++;
    }
    mapExprChildren(e, (c) => {
      inExpr(c);
      return c;
    });
  };
  const inStmt = (s: Stmt): void => {
    if (s.k === 'assign' && s.name === name) {
      n++;
    }
    stmtExprs(s).forEach(inExpr);
    stmtChildren(s).forEach(inStmt);
  };
  stmts.forEach(inStmt);
  return n;
}

/** The walk is sound to re-spell only when `base` and `p` are pointers of the SAME element size
 *  and every rewritten deref reads exactly that size — a stride disagreement makes the walk and
 *  the indexed form read DIFFERENT addresses (adversarially learned: `*(u8 *)p` over an `s32 *`
 *  walk strides 4; `((u8 *)base)[i]` strides 1). */
function strideAgrees(pT: IrType | undefined, baseT: IrType | undefined, derefWidths: number[]): boolean {
  if (pT?.kind !== 'ptr' || baseT?.kind !== 'ptr') {
    return false;
  }
  const es = pT.to.kind === 'int' ? pT.to.width / 8 : pT.to.kind === 'ptr' ? 4 : 0;
  const bs = baseT.to.kind === 'int' ? baseT.to.width / 8 : baseT.to.kind === 'ptr' ? 4 : 0;
  return es > 0 && es === bs && derefWidths.every((w) => w === es);
}

/** Every deref width of `p` in a statement list (for the stride check). */
function derefWidths(stmts: Stmt[], p: string): number[] {
  const out: number[] = [];
  const inExpr = (e: Expr): void => {
    if (e.k === 'index' && e.base.k === 'var' && e.base.name === p) {
      out.push(e.width);
    }
    mapExprChildren(e, (c) => {
      inExpr(c);
      return c;
    });
  };
  const inStmt = (s: Stmt): void => {
    stmtExprs(s).forEach(inExpr);
    stmtChildren(s).forEach(inStmt);
  };
  stmts.forEach(inStmt);
  return out;
}

/** Does `e` mention `name` anywhere — as a value or as an escaped address (see countMentions)? */
function mentionsVar(e: Expr, name: string): boolean {
  const own = mentionedName(e);
  if (own !== undefined) {
    return own === name;
  }
  let found = false;
  mapExprChildren(e, (c) => {
    found = found || mentionsVar(c, name);
    return c;
  });
  return found;
}

/** Is `name` the target of any assignment, at any depth? */
function stmtAssigns(s: Stmt, name: string): boolean {
  if (s.k === 'assign' && s.name === name) {
    return true;
  }
  return stmtChildren(s).some((x) => stmtAssigns(x, name));
}

/** One countdown loop as the shared admission rules read it: every fact collected before any rule
 *  runs. What is NOT here is the shape recognition — a body tail holding a decrement and at least
 *  one pointer step — because without it there is no countdown to admit or refuse. */
export interface CountdownCtx {
  /** the counter's declaration, as the tree spells it */
  kIsPointer: boolean;
  kIsDeclared: boolean;
  kIsVolatile: boolean;
  /** a walk pointer stepped twice in one body */
  dupStep: boolean;
  /** walk pointers declared `volatile` */
  volatileWalks: readonly string[];
  /** the body left after the induction tail carries a `break`/`continue` for this loop */
  coreHasExit: boolean;
  /** walk pointers with no init ahead of the loop, or one whose base the rewrite cannot keep */
  badBases: readonly string[];
  /** total mentions of the counter across the WHOLE function */
  kMentions: number;
  /** walk pointers mentioned outside the loop shape */
  unconfined: readonly string[];
  /** walk pointers whose derefs disagree with their own element size */
  badStrides: readonly string[];
  /** statements ahead of the loop that survive it and still mention a walk pointer */
  leakyLeftovers: number;
}

/** The admission rules v2 and v4 share, as data. The argument for each lives in the file header;
 *  `why` is the label. */
export const COUNTDOWN_GATES: readonly Gate<CountdownCtx>[] = [
  {
    id: 'pointer-counter',
    why: 'C pointer arithmetic strides the pointee, so `k - 1` on a pointer counts elements, not iterations',
    sound: true,
    guardedBy: 'reindex.test.ts: a pointer-typed counter declines',
    rejects: (c) => c.kIsPointer,
  },
  {
    id: 'global-counter',
    why: 'a global counter’s final value is observable to every other caller, interrupt handler and translation unit',
    sound: true,
    guardedBy: 'reindex.test.ts: the counter may not be a GLOBAL',
    rejects: (c) => !c.kIsDeclared,
  },
  {
    id: 'volatile-counter',
    why: 'the rewrite deletes the counter’s init and decrement, which a volatile object’s reader still expects',
    sound: true,
    guardedBy: 'reindex.test.ts: a volatile counter declines',
    rejects: (c) => c.kIsVolatile,
  },
  {
    id: 'volatile-walk',
    why: 're-basing the derefs off a plain local turns N accesses to volatile data into N plain ones',
    sound: true,
    guardedBy: 'reindex.test.ts: a volatile walk pointer declines',
    rejects: (c) => c.volatileWalks.length > 0,
  },
  {
    id: 'two-steps-one-pointer',
    why: 'a pointer stepped twice per iteration strides 2, which `p[i]` does not',
    sound: true,
    guardedBy: 'reindex.test.ts: a pointer stepped twice in one body declines',
    rejects: (c) => c.dupStep,
  },
  {
    id: 'body-exit',
    why: 'the steps sat at the end of the body, which a `continue` skips and a `for`’s increment does not',
    sound: true,
    guardedBy: 'reindex.test.ts: a `break` in the body declines',
    rejects: (c) => c.coreHasExit,
  },
  {
    id: 'walk-base',
    why: 'the kept init must be a value the rewrite can leave standing: a variable, or an address that can be loaded again',
    sound: true,
    guardedBy: 'reindex.test.ts: a walk pointer with no init ahead of the loop declines',
    rejects: (c) => c.badBases.length > 0,
  },
  {
    id: 'counter-roles',
    why: 'exactly four mentions — init write, decrement write and read, exit read — are what the rewrite deletes',
    sound: true,
    guardedBy: 'reindex.test.ts: a fifth mention of the counter declines',
    rejects: (c) => c.kMentions !== 4,
  },
  {
    id: 'walk-confined',
    why: 'a mention outside the loop shape reads a pointer whose step the rewrite deleted',
    sound: true,
    guardedBy: 'reindex.test.ts: a walk pointer read after the loop declines',
    rejects: (c) => c.unconfined.length > 0,
  },
  {
    id: 'walk-stride',
    why: 'a deref reading a width other than the pointee’s makes walk and index forms read different addresses',
    sound: true,
    guardedBy: 'reindex.test.ts: a byte deref of a word walk declines',
    rejects: (c) => c.badStrides.length > 0,
  },
  {
    id: 'leftover-walk',
    why: 'a statement left outside the deleted step still reads the walk pointer, which a path that skipped the step never set',
    sound: true,
    guardedBy: 'reindex.test.ts: a leftover mentioning a walk pointer declines',
    rejects: (c) => c.leakyLeftovers > 0,
  },
];

/** A `break`/`continue` that would target the ENCLOSING loop: found at if/switch depth, but not
 *  inside a nested loop (whose own exits target itself). A switch's own `break` (`ofSwitch`)
 *  leaves only its switch, and the loop's tail still runs after it, so it is not one. A case-end
 *  `goto` whose label lies outside `stmts` leaves every loop it sits in, at any depth. */
function hasLoopExit(stmts: Stmt[]): boolean {
  return caseEndGotoLeaves(stmts) || hasShallowLoopExit(stmts);
}

function hasShallowLoopExit(stmts: Stmt[]): boolean {
  return stmts.some((s) => {
    switch (s.k) {
      case 'break':
        return s.ofSwitch !== true;
      case 'continue':
        return true;
      case 'if':
        return hasShallowLoopExit(s.then) || hasShallowLoopExit(s.else);
      case 'switch':
        return s.cases.some((c) => hasShallowLoopExit(c.body)) || hasShallowLoopExit(s.default ?? []);
      default:
        return false;
    }
  });
}

function stmtMentions(s: Stmt, name: string): boolean {
  if (s.k === 'assign' && s.name === name) {
    return true;
  }
  const kids = stmtChildren(s);
  return stmtExprs(s).some((e) => mentionsVar(e, name)) || kids.some((k) => stmtMentions(k, name));
}

/** `x = x + 1` on ANY variable — the assigned name, or null. */
function isUnitIncrement(s: Stmt): string | null {
  if (s.k !== 'assign') {
    return null;
  }
  const v = s.value;
  const ok =
    v.k === 'bin' && v.op === '+' && v.l.k === 'var' && v.l.name === s.name && v.r.k === 'const' && v.r.value === 1;
  return ok ? s.name : null;
}

/** `assign(p, p + 1)` on a pointer-typed `p` — the walk's step; the assigned name, or null. */
function isUnitStep(s: Stmt, ptrVars: Map<string, IrType>): string | null {
  const n = isUnitIncrement(s);
  return n !== null && ptrVars.has(n) ? n : null;
}

/** ADVERSARIALLY LEARNED (reproduced as an uninitialized-read escape): the walk pointer must be
 *  mentioned NOWHERE in the function outside its init and its loop — counted GLOBALLY, because a
 *  suffix-only scan missed reads after an ENCLOSING construct, leaving the deleted init's var
 *  read uninitialized. One spelling for every recognizer. */
function confinedToWalk(fnBody: Stmt[], name: string, mentionsOutsideLoop: number, loop: Stmt): boolean {
  return countMentions(fnBody, name) === mentionsOutsideLoop + countMentions([loop], name);
}

/** Rewrite every deref of `p` into an indexed access off `base`, and every OTHER mention of `p`
 *  fails the walk (returns null): `p[k]` → `base[i + k]` (`base[i]` for k 0). */
function reindexExpr(e: Expr, walk: WalkLoop, iv: string): Expr | null {
  if (e.k === 'var' && e.name === walk.p) {
    return null; // a bare `p` outside a deref/condition — post-v1 shape, decline
  }
  if (e.k === 'index' && e.base.k === 'var' && e.base.name === walk.p) {
    if (mentionsVar(e.idx, walk.p)) {
      return null; // a p-dependent element offset — beyond the v1 shape
    }
    if (e.lead && e.lead.length > 0) {
      return null; // leading subscripts (a multidim array global) — the rebuild below would drop
      // them, turning an element access into a row's. Decline rather than reindex.
    }
    const idx: Expr =
      e.idx.k === 'const' && e.idx.value === 0
        ? { k: 'var', name: iv }
        : { k: 'bin', op: '+', l: { k: 'var', name: iv }, r: e.idx };
    // NOTE: this rebuilds the node from parts, so any field not named here is DROPPED — and the
    // `index` node has exactly five optional ones (ast.ts): `lead`, `baseElem`, `operandOff`,
    // `baseOrdered`, `baseAdvanced`. `lead` is declined above (the deref side); it cannot arrive on
    // the base side either, since the rebuilt base is the bare name `walk.base` with no subscript
    // of its own. Structuring puts `lead` on an array GLOBAL's name (structure/globalaccess.ts), a
    // map-declared MEMBER (structure/memory-access.ts `pointeeElement`) and a FRAME LOCAL declared
    // by its rows (`sp0[i][k]`, memory-access.ts's rows split) — the last a local `var` base, but
    // never one a walk steps through: frame-objects.ts `stampRows` refuses an object carried across
    // a block edge, which a walk's pointer is. Dropping the other four is right rather than merely
    // harmless: `baseElem` states the element type of a base the C type walk cannot type, and the
    // rebuilt base is `{k:'var', name: walk.base}` — a LOCAL pointer, whose declared type the walk
    // reads straight out of the print env, so a statement about the base it replaced would describe
    // a different base and the walk answers without one; `baseOrdered` is stamped per SYMBOL on an
    // order-licensed GLOBAL, which a local var base never is; `operandOff`'s readers
    // (l3/basecse.ts, l3/offmember.ts) ask about a CONSTANT subscript, which the rewritten
    // `i`/`i + k` index never is; and `baseAdvanced` describes an address the machine reached from
    // a CONSTANT one, which a walk pointer's is not.
    // `float` is KEPT: it says what the cell holds, not how its address was reached, and without it
    // the walk would read a float through `s32 *`.
    return {
      k: 'index',
      base: { k: 'var', name: walk.base },
      idx,
      width: e.width,
      signed: e.signed,
      ...(e.float === true ? { float: true as const } : {}),
    };
  }
  let failed = false;
  const out = mapExprChildren(e, (c) => {
    const r = reindexExpr(c, walk, iv);
    if (r === null) {
      failed = true;
      return c;
    }
    return r;
  });
  return failed ? null : out;
}

/** The loop bound `p <op> base + N` → `i <op> N`; `p <op> E` with any other E declines. */
function reindexCond(cond: Expr, walk: WalkLoop, iv: string): Expr | null {
  if (cond.k !== 'bin' || !['<', '<=', '>', '>=', '==', '!='].includes(cond.op)) {
    return null;
  }
  const [pSide, bound, swap] =
    cond.l.k === 'var' && cond.l.name === walk.p
      ? [cond.l, cond.r, false]
      : cond.r.k === 'var' && cond.r.name === walk.p
        ? [cond.r, cond.l, true]
        : [null, null, false];
  if (!pSide || !bound) {
    return null;
  }
  // bound must be the inlined `base + N` (N any p-free expr)
  if (bound.k !== 'bin' || bound.op !== '+') {
    return null;
  }
  const n =
    bound.l.k === 'var' && bound.l.name === walk.base
      ? bound.r
      : bound.r.k === 'var' && bound.r.name === walk.base
        ? bound.l
        : null;
  if (!n || mentionsVar(n, walk.p)) {
    return null;
  }
  const i: Expr = { k: 'var', name: iv };
  // A fresh node, so the compare's `unsignedCmp` evidence (l3/ast.ts) is dropped, and that is
  // PROVED rather than lost: `p < base + n` compared addresses, which C compares unsigned, and the
  // walk makes `p == base + i` (scaled), so `i < n` compares the same values. Kept, the evidence
  // would have rank.ts withhold the index spelling over an `s32` counter that the pointer
  // spelling, judged on the same rule, never owed.
  return swap ? { k: 'bin', op: cond.op, l: n, r: i } : { k: 'bin', op: cond.op, l: i, r: n };
}

function reindexStmts(stmts: Stmt[], walk: WalkLoop, iv: string): Stmt[] | null {
  const out: Stmt[] = [];
  for (const s of stmts) {
    const r = reindexStmt(s, walk, iv);
    if (r === null) {
      return null;
    }
    out.push(r);
  }
  return out;
}

function reindexStmt(s: Stmt, walk: WalkLoop, iv: string): Stmt | null {
  const rx = (e: Expr) => reindexExpr(e, walk, iv);
  switch (s.k) {
    case 'assign': {
      if (s.name === walk.p || s.name === walk.base) {
        return null;
      } // writes beyond the recognized init/step: decline
      const v = rx(s.value);
      return v ? { ...s, value: v } : null;
    }
    case 'store': {
      const lval = rx(s.lval);
      const value = rx(s.value);
      return lval && value ? { ...s, lval, value } : null;
    }
    case 'exprstmt': {
      const v = rx(s.value);
      return v ? { ...s, value: v } : null;
    }
    case 'return': {
      if (!s.value) {
        return s;
      }
      const v = rx(s.value);
      return v ? { ...s, value: v } : null;
    }
    case 'if': {
      const cond = rx(s.cond);
      const then = reindexStmts(s.then, walk, iv);
      const els = reindexStmts(s.else, walk, iv);
      return cond && then && els ? { ...s, cond, then, else: els } : null;
    }
    // nested loops that MENTION the walk vars decline (their own ivs are out of v1 scope);
    // p-free nested loops pass through untouched.
    case 'while':
    case 'dowhile':
      return stmtMentions(s, walk.p) ? null : s;
    case 'for':
      return stmtMentions(s, walk.p) ? null : s;
    case 'switch': {
      const scrutinee = rx(s.scrutinee);
      if (!scrutinee) {
        return null;
      }
      const cases = s.cases.map((c) => ({ ...c, body: reindexStmts(c.body, walk, iv) }));
      if (cases.some((c) => c.body === null)) {
        return null;
      }
      const dflt = s.default ? reindexStmts(s.default, walk, iv) : undefined;
      if (s.default && dflt === null) {
        return null;
      }
      return {
        ...s,
        scrutinee,
        cases: cases as SwitchCase[],
        default: dflt ?? undefined,
      };
    }
    case 'break':
    case 'continue':
    case 'goto':
    case 'caseEndGoto':
      return s;
  }
}

/** Whether any statement here, at any depth, writes memory (`store`). */
function stmtsStore(stmts: Stmt[]): boolean {
  return stmts.some((s) => s.k === 'store' || stmtsStore(stmtChildren(s)));
}

/** `e + c`, spelled `e - |c|` for a negative c and `e` alone for 0. */
function plusConst(e: Expr, c: number): Expr {
  return c === 0 ? e : { k: 'bin', op: c < 0 ? '-' : '+', l: e, r: { k: 'const', value: Math.abs(c) } };
}

// ── v3: the up-counting walk with an EXPRESSION base ─────────────────────────────────────────
//
//     i = S; p = (T *)(EXPR); do { … *p … ; p = p + 1; i = i + 1; } while (i < n);
//
// The loop already carries its own integer counter, so the walk pointer is pure strength
// reduction: deleting its init and step and spelling the deref as BASE[i - S + REST], REST in
// elements — the sole base addend of EXPR as the index base, the counter FIRST in the index sum —
// is the indexed source the compiler reduces back. One counter may carry SEVERAL walk pointers
// (KMC reduces `for (i = 1; …) { gH[i] = 7; gW[i] = 8; }` to one pointer per array): each keeps
// its own base and unit, and each re-spells on its own merits — one out of scope keeps walking,
// whatever the order of the steps. v3 SCOPE (decline over approximate):
//   • each `p` is a `T *` over an integer T of W bytes, and every deref of `p` reads W. EXPR's sum
//     counts in its BASE's unit. Over a W-element pointer base that is already elements, and REST
//     stays verbatim, symbolic addends included. Over a byte base (a non-pointer var, a byte
//     pointer, `(u32)&g`) a wider walk needs a constant total W divides (it is rescaled to
//     elements), and a symbolic addend, which would need dividing, stays in the BYTE sum instead:
//     the index base is `(T *)(BASE + SYM)`, the spelling `p = b + k; … p[i]` reduces back to;
//   • the inits `i = S` and `p_k = EXPR_k` are the run of assignments immediately ahead of the
//     `dowhile` (any order); EXPR (its pointer and 32-bit integer casts stripped; a narrowing cast
//     declines) flattens over `+` into exactly ONE base addend — a bare var declared a non-pointer,
//     a byte pointer or a pointer to W-byte integers (any other pointer strides a unit no element
//     index names), or an object's address, `(u32)&g` beside other addends or `&g` alone — plus
//     pure invariant addends (var/const/mul/shl trees whose vars the body never assigns, and,
//     beside a call or a store in the loop, only params and locals whose address never escapes);
//   • the body's contiguous TAIL is exactly one `p_k = p_k + 1` per walk pointer and one
//     `i = i + 1` (any order), with `i` read by the do-while condition; each `p_k` is mentioned
//     nowhere else in the function beyond its init, its step, and derefs AT OFFSET 0 inside this
//     body, and not by the condition;
//   • S is a constant and `i` a declared integer: any S at 32 bits, only S = 0 when narrower and
//     unsigned, never when narrower and signed. The index is `i - S + REST` in elements, which is
//     plain `i` for the init KMC folds from `for (i = S; …) base[i]`: `p = (u32)&g + S*W` over an
//     object, `p = a0 + S` over a W-element pointer.

/** One v3 walk pointer's re-spelling: its deref `*p` becomes `base[i - S + idx… + elems]`. */
interface ExprWalkSpelling {
  readonly p: string;
  readonly base: Expr;
  readonly idx: readonly Expr[];
  readonly elems: number;
}

/** The per-pointer half of v3: `init` (`p = EXPR`) decomposed into the index base and REST in
 *  elements, or null when `p`'s walk is out of scope. The loop-wide half is `tryExprWalkRun`. */
function exprWalkSpelling(
  init: Stmt & { k: 'assign' },
  dw: Stmt & { k: 'dowhile' },
  ptrVars: Map<string, IrType>,
  declTypes: VarTypes,
  volatileLocals: ReadonlySet<string>,
  calleeWrites: (n: string) => boolean,
): ExprWalkSpelling | null {
  const p = init.name;
  const pT = ptrVars.get(p);
  if (pT?.kind !== 'ptr' || pT.to.kind !== 'int' || pT.to.width % 8 !== 0 || volatileLocals.has(p)) {
    return null;
  }
  const W = pT.to.width / 8;
  if (!derefWidths([dw], p).every((w) => w === W)) {
    return null;
  }
  // EXPR decomposition. Only casts that keep all 32 bits are stripped — a pointer cast, or an
  // integer cast at 32 bits. A narrowing cast over EXPR (`(u16 *)(s16)((u32)&g + 2)`) truncates the
  // address, which no index off the untruncated base reproduces, so it stays and the walk declines.
  let expr: Expr = init.value;
  while (expr.k === 'cast' && (expr.to.kind === 'ptr' || (expr.to.kind === 'int' && expr.to.width === 32))) {
    expr = expr.e;
  }
  const addends: Expr[] = [];
  const flatten = (e: Expr): void => {
    if (e.k === 'bin' && e.op === '+') {
      flatten(e.l);
      flatten(e.r);
    } else {
      addends.push(e);
    }
  };
  flatten(expr);
  // The base candidates: a bare var, or an object's address. Beside other addends the address
  // must sit under a 32-bit integer cast — the cast is what makes EXPR's `+` byte arithmetic (a
  // bare `&g + 2` strides g's own size). ALONE it needs no cast: there is no `+` to stride, and
  // the zero-offset init structure prints is `p = (T *)&g`, whose casts the strip above removed.
  const addrOf = (a: Expr): Extract<Expr, { k: 'addr' }> | null =>
    a.k === 'addr' && addends.length === 1
      ? a
      : a.k === 'cast' && a.to.kind === 'int' && a.to.width === 32 && a.e.k === 'addr'
        ? a.e
        : null;
  const bases = addends.filter((a) => a.k === 'var' || addrOf(a) !== null);
  if (bases.length !== 1) {
    return null;
  }
  const rest = addends.filter((a) => a !== bases[0]);
  const base: Extract<Expr, { k: 'var' | 'addr' }> = bases[0].k === 'var' ? bases[0] : addrOf(bases[0])!;
  // The UNIT EXPR's `+` counts in is the base's own stride (declTypes carries params, locals AND
  // globals). KMC folds `for (i = S; …) a0[i]` over a `u16 *a0` to `p = a0 + S`, element
  // arithmetic. A var declared nowhere has an unknowable stride (its project declaration decides).
  // An address needs no declaration: `&g` is g's address whatever g's type, and the printer always
  // casts it to the access width (cfamily.ts legalizedIndexBase: the type walk answers nothing for
  // an `addr`, so even a g declared with W-byte elements prints the cast).
  let unit = 1;
  if (base.k === 'var') {
    const baseT = declTypes(base.name);
    if (baseT === undefined) {
      return null;
    }
    if (baseT.kind === 'ptr') {
      if (baseT.to.kind !== 'int' || (baseT.to.width !== 8 && baseT.to.width !== W * 8)) {
        return null;
      }
      unit = baseT.to.width / 8;
    }
  }
  const pure = (e: Expr): boolean =>
    e.k === 'var' || e.k === 'const'
      ? true
      : e.k === 'bin' && (e.op === '*' || e.op === '+' || e.op === '<<')
        ? pure(e.l) && pure(e.r)
        : e.k === 'cast'
          ? pure(e.e)
          : false;
  const restVars = new Set<string>();
  const collectVars = (e: Expr): void => {
    if (e.k === 'var') {
      restVars.add(e.name);
    }
    mapExprChildren(e, (c) => {
      collectVars(c);
      return c;
    });
  };
  rest.forEach(collectVars);
  if (base.k === 'var') {
    restVars.add(base.name);
  }
  // INVARIANT across the loop, because the indexed spelling re-reads every name on every pass
  // where the walk read it once, at the init: no `assign` in the body writes it, and — unless
  // `calleeWritable` (storage.ts) clears it: a param or a local whose address is never taken, or
  // an array name, which decays to its link-time address — no call and no memory store in the loop
  // can either. A scalar global (`p = (u16 *)(b + gK * 2)`, `g()` in the body) or an escaped local
  // is written by a callee or through an aliasing pointer with no `assign` in sight.
  // (a `postincr` is an assign in expression clothing, a `cellupdate` a store in it; a `marker` is an
  // instruction nobody modelled)
  const loopExprs = [...walkExprs([dw])];
  const loopWritesMemory =
    loopExprs.some((e) => e.k === 'call' || e.k === 'marker' || e.k === 'cellupdate') || stmtsStore(dw.body);
  if (
    !rest.every(pure) ||
    [...restVars].some(
      (n) =>
        volatileLocals.has(n) ||
        dw.body.some((st) => stmtAssigns(st, n)) ||
        loopExprs.some((e) => e.k === 'postincr' && e.name === n) ||
        (loopWritesMemory && calleeWrites(n)),
    )
  ) {
    return null;
  }
  // REST in ELEMENTS. Counted in the walk's own unit (a byte walk, or a W-element pointer base)
  // it is already elements: the symbolic addends stay verbatim and the constants fold into one.
  // Counted in bytes under a wider walk, the constants must total a multiple of W (rescaled to
  // elements), and the symbolic addends would need dividing — so they stay in the BYTE sum, which
  // becomes the index base: `(T *)(a0 + (a1 << 1))`, every non-constant addend in EXPR's order,
  // the address keeping its `(u32)` (the printer casts the sum to the access width).
  const consts = rest.filter((a): a is Extract<Expr, { k: 'const' }> => a.k === 'const');
  const symbolic = rest.filter((a) => a.k !== 'const');
  const restUnits = consts.reduce((acc, c) => acc + c.value, 0) | 0; // the 32-bit sum, signed
  if (unit === W) {
    return { p, base: { ...base }, idx: symbolic, elems: restUnits };
  }
  if (restUnits % W !== 0) {
    return null;
  }
  const byteSum = addends
    .filter((a) => a.k !== 'const')
    .reduce<Expr | null>((acc, a) => (acc === null ? a : { k: 'bin', op: '+', l: acc, r: a }), null)!;
  return { p, base: symbolic.length === 0 ? { ...base } : byteSum, idx: [], elems: restUnits / W };
}

/** A local that is only a name: no frame object, spill home or initializer holds it, and it is
 *  not `volatile`, so a body that no longer mentions it has no use for its declaration. */
function isBareLocal(l: SFn['locals'][number]): boolean {
  return (
    !l.volatile &&
    l.frame === undefined &&
    l.init === undefined &&
    l.uninit === undefined &&
    l.slots === undefined &&
    (l.type.kind === 'int' || l.type.kind === 'ptr')
  );
}

/** v3 on one do-while: `out` is the statement list already walked ahead of it. Returns the
 *  re-spelled loop and the statements that replace `out`'s trailing init run (the counter's init
 *  kept, the walk pointers' deleted), or null. Tries the longest init run first. */
function tryExprWalk(
  out: readonly Stmt[],
  dw: Stmt & { k: 'dowhile' },
  ptrVars: Map<string, IrType>,
  fnBody: Stmt[],
  declTypes: VarTypes,
  volatileLocals: ReadonlySet<string>,
  calleeWrites: (n: string) => boolean,
): { loop: Stmt; run: number; kept: Stmt[]; subsumed: string[] } | null {
  let nTail = 0;
  while (nTail < dw.body.length && isUnitIncrement(dw.body[dw.body.length - 1 - nTail]) !== null) {
    nTail++;
  }
  let nInit = 0;
  while (nInit < out.length && out[out.length - 1 - nInit].k === 'assign') {
    nInit++;
  }
  for (let n = Math.min(nTail, nInit); n >= 2; n--) {
    const r = tryExprWalkRun(
      out.slice(-n) as (Stmt & { k: 'assign' })[],
      n,
      dw,
      ptrVars,
      fnBody,
      declTypes,
      volatileLocals,
      calleeWrites,
    );
    if (r) {
      return r;
    }
  }
  return null;
}

/** v3 with the last `n` statements of the body as the step tail and `inits` (the last `n` ahead
 *  of the loop) as their inits: one counter, n - 1 walk pointers. */
function tryExprWalkRun(
  inits: (Stmt & { k: 'assign' })[],
  n: number,
  dw: Stmt & { k: 'dowhile' },
  ptrVars: Map<string, IrType>,
  fnBody: Stmt[],
  declTypes: VarTypes,
  volatileLocals: ReadonlySet<string>,
  calleeWrites: (n: string) => boolean,
): { loop: Stmt; run: number; kept: Stmt[]; subsumed: string[] } | null {
  // BOTH kinds of step as the body's contiguous TAIL (any order): every deref then runs with `i`
  // completed steps equal to each `p`'s, which is what `BASE[i + REST]` states. A step anywhere
  // earlier (the `*++p` walk, a deref straddling the step) reads a different address. The tail
  // and the init run name the same variables, each once.
  const tail = dw.body.slice(-n);
  const tailNames = tail.map((st) => isUnitIncrement(st)!);
  const initNames = inits.map((st) => st.name);
  if (
    new Set(tailNames).size !== n ||
    new Set(initNames).size !== n ||
    !initNames.every((x) => tailNames.includes(x))
  ) {
    return null;
  }
  const counters = inits.filter((st) => !ptrVars.has(st.name));
  if (counters.length !== 1) {
    return null;
  }
  const ivInit = counters[0];
  const iv = ivInit.name;
  if (!mentionsVar(dw.cond, iv)) {
    return null;
  }
  // The counter starts at a CONSTANT S and its ONLY write anywhere in the body is the tail step:
  // k completed steps put each `p` at EXPR + k*W and `i` at S + k, so the deref is
  // BASE[i - S + REST]. That holds while `i` takes the values S + k, which a DECLARED integer
  // counter does: at 32 bits always (it wraps with the address), and narrower only from S = 0 and
  // unsigned, where it names elements 0 … 2^w - 1 before it wraps. A signed narrow counter wraps
  // at 2^(w-1) (an s8 goes 127 -> -128 and names an element 256 behind the walk), and from a
  // nonzero S `i - S` wraps sooner still; an undeclared one has no width to argue from.
  if (ivInit.value.k !== 'const') {
    return null;
  }
  const start = ivInit.value.value | 0;
  const ivT = declTypes(iv);
  if (ivT?.kind !== 'int' || !(ivT.width === 32 || (start === 0 && !ivT.signed)) || volatileLocals.has(iv)) {
    return null;
  }
  if (dw.body.slice(0, -n).some((st) => stmtAssigns(st, iv))) {
    return null;
  }
  // Each walk pointer re-spells on its OWN merits: one out of scope (its init, an off-0 deref, a
  // mention outside the walk, a mention in the condition) keeps walking, init and step in place,
  // beside the ones that re-spell — each `p` is its own address, so deleting one walk changes no
  // other. Which pointers re-spell is therefore a property of each, not of the tail's step order.
  // Dropping one can only remove rewrites, so the loop below shrinks the set to a fixpoint.
  const spellings = new Map<string, ExprWalkSpelling>();
  for (const st of inits) {
    if (st === ivInit || mentionsVar(dw.cond, st.name)) {
      continue;
    }
    const s = exprWalkSpelling(st, dw, ptrVars, declTypes, volatileLocals, calleeWrites);
    if (s !== null) {
      spellings.set(s.p, s);
    }
  }
  const idxOf = (s: ExprWalkSpelling): Expr =>
    plusConst(
      s.idx.reduce<Expr>((acc, r) => ({ k: 'bin', op: '+', l: acc, r }), { k: 'var', name: iv }),
      (s.elems - start) | 0,
    );
  while (spellings.size > 0) {
    // rewrite the derefs, then verify nothing of any re-spelled `p` survives
    const offsetDerefs = new Set<string>();
    const rewriteExpr = (e: Expr): Expr => {
      const m = mapExprChildren(e, rewriteExpr);
      const s = m.k === 'index' && m.base.k === 'var' ? spellings.get(m.base.name) : undefined;
      if (m.k === 'index' && s !== undefined) {
        if (m.idx.k !== 'const' || m.idx.value !== 0) {
          offsetDerefs.add(s.p);
          return m;
        }
        return { ...m, base: { ...s.base }, idx: idxOf(s) };
      }
      return m;
    };
    const steps = new Set(tail.filter((st) => spellings.has(isUnitIncrement(st)!)));
    const body = dw.body.filter((st) => !steps.has(st)).map((st) => mapStmtExprs(st, rewriteExpr));
    const dw2: Stmt = { ...dw, body };
    const failed = inits.filter(
      (st) =>
        spellings.has(st.name) &&
        (offsetDerefs.has(st.name) ||
          !confinedToWalk(fnBody, st.name, countMentions([st], st.name), dw) ||
          countMentions([dw2], st.name) !== 0),
    );
    if (failed.length === 0) {
      return {
        loop: dw2,
        run: n,
        kept: inits.filter((st) => !spellings.has(st.name)),
        subsumed: [...spellings.keys()],
      };
    }
    failed.forEach((st) => spellings.delete(st.name));
  }
  return null;
}

/** Try the walk→index re-spelling on one function. Returns the transformed COPY when at least
 *  one loop re-spelled, or null (no candidate) when nothing fired — callers emit the extra
 *  candidate only on non-null. Pure: never mutates the input SFn. `keptWalks` collects the names
 *  of the pointers each fired loop kept as its base — v1 the walk's base (a param lands in the
 *  set too, inertly: the volatile variation marks only declared locals), v2 the walk pointers
 *  themselves — the locals the /indexed/volatile composition (rank.ts) narrows the volatile variation
 *  to. A v3 loop contributes nothing: it DELETES its pointer, and its base is qualified through
 *  the /livebase pairings instead. `gates` is the shared countdown admission table — a parameter
 *  so a test can ablate one entry and re-run the real pass. */
export function reindexWalks(
  sfn: SFn,
  keptWalks?: Set<string>,
  gates: readonly Gate<CountdownCtx>[] = COUNTDOWN_GATES,
): SFn | null {
  const ptrVars = new Map<string, IrType>();
  const declTypes = declaredTypes(sfn);
  // BOTH volatility facts (ast.ts SFn.locals): the object-volatile counter, and the pointer whose
  // POINTEE is volatile — which is the one the `/volatile` variation mints, and the one a walk carries.
  const volatileLocals = new Set(
    sfn.locals.filter((l) => l.volatile === true || l.pointeeVolatile === true).map((l) => l.name),
  );
  const storage = nameStorage(sfn);
  // v3's invariant-addend test: can a callee or an aliasing store write the name (storage.ts)
  const calleeWrites = calleeWritable(sfn);
  for (const v of [...sfn.params, ...sfn.locals]) {
    if (v.type.kind === 'ptr') {
      ptrVars.set(v.name, v.type);
    }
  }
  if (ptrVars.size === 0) {
    return null;
  }

  let fired = 0;
  const taken = takenNames(sfn);
  const locals = [...sfn.locals];

  // SOUNDNESS GATE (adversarially learned; every rule REPRODUCED as a wrong-bytes or crash
  // escape without it):
  //   • p !== base (a self-walk's bound chases the stepped var — divergent trip counts);
  //   • base and p must be pointers of the SAME element size, and every deref of p must read
  //     exactly that size — otherwise the walk (strides p's pointee) and the indexed form
  //     (strides base's) read different addresses;
  //   • confinedToWalk — the global mention accounting, shared with v3.
  const soundWalk = (walk: WalkLoop, mentionsOutsideLoop: number, loop: Stmt): boolean =>
    walk.p !== walk.base &&
    strideAgrees(ptrVars.get(walk.p), ptrVars.get(walk.base), derefWidths([loop], walk.p)) &&
    confinedToWalk(sfn.body, walk.p, mentionsOutsideLoop, loop);

  // walk a statement LIST so the `while` shape can see its preceding init statement
  const walkList = (stmts: Stmt[]): Stmt[] => {
    const out: Stmt[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      // `for (p = base; p < base + n; p = p + 1)` — the self-contained shape
      if (s.k === 'for') {
        const p = s.inc.length === 1 ? isUnitStep(s.inc[0], ptrVars) : null;
        const init = s.init;
        if (
          p &&
          init.k === 'assign' &&
          init.name === p &&
          init.value.k === 'var' &&
          // a `for`'s init lives inside the loop node, so confinedToWalk already counts it
          soundWalk({ p, base: init.value.name }, 0, s)
        ) {
          const walk: WalkLoop = { p, base: init.value.name };
          const iv = nextIv();
          const cond = reindexCond(s.cond, walk, iv);
          const body = cond ? reindexStmts(s.body, walk, iv) : null;
          if (cond && body) {
            declareIv(iv);
            out.push({
              k: 'for',
              init: { k: 'assign', name: iv, value: { k: 'const', value: 0 } },
              cond,
              inc: [
                {
                  k: 'assign',
                  name: iv,
                  value: { k: 'bin', op: '+', l: { k: 'var', name: iv }, r: { k: 'const', value: 1 } },
                },
              ],
              body,
              ...(s.fusedGuard === undefined ? {} : { fusedGuard: s.fusedGuard }),
            });
            fired++;
            keptWalks?.add(walk.base);
            continue;
          }
        }
      }
      // `p = base; while (p < base + n) { …; p = p + 1; }`
      if (s.k === 'while' && i > 0) {
        const prev = out[out.length - 1];
        const last = s.body[s.body.length - 1];
        const p = last ? isUnitStep(last, ptrVars) : null;
        if (
          p &&
          prev?.k === 'assign' &&
          prev.name === p &&
          prev.value.k === 'var' &&
          soundWalk({ p, base: prev.value.name }, 1, s)
        ) {
          const walk: WalkLoop = { p, base: prev.value.name };
          const iv = nextIv();
          const cond = reindexCond(s.cond, walk, iv);
          const body = cond ? reindexStmts(s.body.slice(0, -1), walk, iv) : null;
          if (cond && body) {
            declareIv(iv);
            out[out.length - 1] = { k: 'assign', name: iv, value: { k: 'const', value: 0 } };
            out.push({
              k: 'while',
              cond,
              body: [
                ...body,
                {
                  k: 'assign',
                  name: iv,
                  value: { k: 'bin', op: '+', l: { k: 'var', name: iv }, r: { k: 'const', value: 1 } },
                },
              ],
              ...(s.fusedGuard === undefined ? {} : { fusedGuard: s.fusedGuard }),
            });
            fired++;
            keptWalks?.add(walk.base);
            continue;
          }
        }
      }
      // v3 — the up-counting walk with an expression base: `p = (T *)(EXPR)` immediately
      // ahead of a counter-carried do-while (see tryExprWalk)
      if (s.k === 'dowhile') {
        const v3 = tryExprWalk(out, s, ptrVars, sfn.body, declTypes, volatileLocals, calleeWrites);
        if (v3) {
          // the walk inits are subsumed by the indexed spelling; the counter's init stays
          out.splice(out.length - v3.run, v3.run, ...v3.kept);
          // and so is each re-spelled pointer: its init, its step and every deref were all its
          // mentions (`confinedToWalk`), so its declaration goes with them, as the countdown's
          // counter's does. A PARAM keeps its declaration, and so does a local the frame or a
          // declaration initializer still holds.
          for (const p of v3.subsumed) {
            const at = locals.findIndex((l) => l.name === p);
            if (at >= 0 && isBareLocal(locals[at])) {
              locals.splice(at, 1);
            }
          }
          out.push(recurse(v3.loop));
          fired++;
          continue;
        }
        // v4 — the unguarded constant-trip countdown (see the header)
        const cd = respellConstCountdown(out, s);
        if (cd) {
          out.length = 0;
          out.push(...cd.pre, cd.counted);
          fired++;
          continue;
        }
      }
      // the guarded countdown (v2 — see the header): an `if` whose one arm is skip-copies C and
      // whose other arm is C ⊎ inductions followed by the do-while
      if (s.k === 'if') {
        const r = respellGuardedCountdown(s);
        if (r) {
          out.push(...r);
          fired++;
          continue;
        }
      }
      // recurse into compound statements without re-spelling them
      out.push(recurse(s));
    }
    return out;
  };

  const recurse = (s: Stmt): Stmt => {
    switch (s.k) {
      case 'if':
        return { ...s, then: walkList(s.then), else: walkList(s.else) };
      case 'while':
      case 'dowhile':
        return { ...s, body: walkList(s.body) };
      case 'for':
        return { ...s, body: walkList(s.body) };
      case 'switch':
        return {
          ...s,
          cases: s.cases.map((c) => ({ ...c, body: walkList(c.body) })),
          default: s.default ? walkList(s.default) : undefined,
        };
      default:
        return s;
    }
  };

  /** The countdown machinery the guarded (v2) and the unguarded constant-trip (v4) shapes share:
   *  everything downstream of "which statement inits the counter, and what is the trip count".
   *  Recognizes the shape, collects what `gates` reads, and refuses on the first entry that
   *  rejects. `confineTo` names the statements every mention of the counter and of each walk
   *  pointer must live in, given the induction inits this found; `accept` is the caller's own
   *  admission. Returns the inits it consumed, `pre` minus them, and the counted `for` — or null
   *  (decline). */
  function respellCountdown(
    loop: Stmt & { k: 'dowhile' },
    pre: Stmt[],
    k: string,
    kInit: Stmt & { k: 'assign' },
    trip: Expr,
    confineTo: (induction: Stmt[]) => Stmt[],
    accept?: (leftovers: Stmt[]) => boolean,
  ): { inductionInits: Set<Stmt>; leftovers: Stmt[]; counted: Stmt & { k: 'for' } } | null {
    // SHAPE RECOGNITION — the body's contiguous tail is `k -= 1` and one `p += 1` per walk
    // pointer. Not an admission rule: without a decrement and a step there is no countdown here
    // at all, and the facts the rules read are derived from what this scan found.
    const isDec = (x: Stmt): boolean =>
      x.k === 'assign' &&
      x.name === k &&
      x.value.k === 'bin' &&
      x.value.op === '-' &&
      x.value.l.k === 'var' &&
      x.value.l.name === k &&
      x.value.r.k === 'const' &&
      x.value.r.value === 1;
    const walks: string[] = [];
    let cut = loop.body.length;
    let sawDec = false;
    let dupStep = false;
    for (let i = loop.body.length - 1; i >= 0; i--) {
      const x = loop.body[i];
      const p = isUnitStep(x, ptrVars);
      if (p !== null) {
        dupStep ||= walks.includes(p);
        walks.push(p);
        cut = i;
        continue;
      }
      if (!sawDec && isDec(x)) {
        sawDec = true;
        cut = i;
        continue;
      }
      break;
    }
    if (!sawDec || walks.length === 0) {
      return null;
    }
    const bodyCore = loop.body.slice(0, cut);
    const inits = new Map<string, Stmt & { k: 'assign' }>();
    const badBases: string[] = [];
    for (const p of walks) {
      const init = pre.find((x): x is Stmt & { k: 'assign' } => x.k === 'assign' && x.name === p);
      const bOk =
        init &&
        (init.value.k === 'var' ? init.value.name !== p && init.value.name !== k : rematerializableAddress(init.value));
      if (bOk) {
        inits.set(p, init);
      } else {
        badBases.push(p);
      }
    }
    const shape = confineTo([kInit, ...inits.values(), loop]);
    const inductionInits = new Set<Stmt>([kInit, ...inits.values()]);
    const leftovers = pre.filter((x) => !inductionInits.has(x));
    const elemSize = (t: IrType | undefined): number =>
      t?.kind === 'ptr' ? (t.to.kind === 'int' ? t.to.width / 8 : t.to.kind === 'ptr' ? 4 : 0) : 0;
    const ctx: CountdownCtx = {
      kIsPointer: ptrVars.has(k),
      kIsDeclared: storage.get(k) === 'local' || storage.get(k) === 'param',
      kIsVolatile: volatileLocals.has(k),
      dupStep,
      volatileWalks: walks.filter((p) => volatileLocals.has(p)),
      coreHasExit: hasLoopExit(bodyCore),
      badBases,
      kMentions: countMentions(sfn.body, k),
      unconfined: walks.filter((p) => countMentions(sfn.body, p) !== countMentions(shape, p)),
      badStrides: walks.filter((p) => {
        const es = elemSize(ptrVars.get(p));
        return es === 0 || !derefWidths([loop], p).every((w) => w === es);
      }),
      leakyLeftovers: leftovers.filter((x) => walks.some((w) => stmtMentions(x, w))).length,
    };
    if (firstRejection(gates, ctx) !== null) {
      return null;
    }
    // The caller's own admission. It runs before anything is minted, and so does every rule
    // above: the rewrite below is the first statement in this function that mutates `locals` or
    // `keptWalks`, so a decline has nothing to undo.
    if (accept && !accept(leftovers)) {
      return null;
    }
    // rewrite: each walk pointer is its OWN base (kept local, step dropped)
    const iv = nextIv();
    let body: Stmt[] | null = bodyCore;
    for (const p of walks) {
      body = body === null ? null : reindexStmts(body, { p, base: p }, iv);
    }
    if (body === null) {
      return null;
    }
    declareIv(iv);
    for (const p of walks) {
      keptWalks?.add(p);
    }
    // Nothing mentions the counter past this point: its init, its decrement and the exit test are
    // all gone, and the four-roles rule says those were every mention it had. Its declaration goes
    // with them — a local declared, never written and never read reads as the deliberately
    // uninitialized slot `uninit` exists to mark. A PARAM keeps its declaration, having one for a
    // reason the body does not decide.
    const kDecl = locals.findIndex((l) => l.name === k);
    if (kDecl >= 0) {
      locals.splice(kDecl, 1);
    }
    return {
      inductionInits,
      leftovers,
      counted: {
        k: 'for',
        init: { k: 'assign', name: iv, value: { k: 'const', value: 0 } },
        cond: { k: 'bin', op: '<', l: { k: 'var', name: iv }, r: trip },
        inc: [
          {
            k: 'assign',
            name: iv,
            value: { k: 'bin', op: '+', l: { k: 'var', name: iv }, r: { k: 'const', value: 1 } },
          },
        ],
        body,
      },
    };
  }

  /** v2: `s` re-spelled as [C…, walk inits…, for], or null (decline). */
  function respellGuardedCountdown(s: Stmt & { k: 'if' }): Stmt[] | null {
    // which arm holds the loop, and does the guard skip it in the right sense?
    const armWith = (arm: Stmt[]): { pre: Stmt[]; loop: Stmt & { k: 'dowhile' } } | null => {
      const last = arm[arm.length - 1];
      return last?.k === 'dowhile' ? { pre: arm.slice(0, -1), loop: last } : null;
    };
    const inElse = armWith(s.else);
    const inThen = armWith(s.then);
    const c = s.cond;
    const guardSkips = (n: string, loopInElse: boolean): boolean => {
      if (c.k !== 'bin') {
        return false;
      }
      const zl = c.l.k === 'const' && c.l.value === 0 && c.r.k === 'var' && c.r.name === n;
      const zr = c.r.k === 'const' && c.r.value === 0 && c.l.k === 'var' && c.l.name === n;
      // loop in else ⇒ cond true skips: 0 >= n / n <= 0. Loop in then ⇒ cond true enters: 0 < n / n > 0.
      return loopInElse ? (zl && c.op === '>=') || (zr && c.op === '<=') : (zl && c.op === '<') || (zr && c.op === '>');
    };
    const pick = inElse ?? inThen;
    const skipArm = inElse ? s.then : s.else;
    if (!pick || (inElse && inThen)) {
      return null;
    }
    const { pre, loop } = pick;
    // the do-while exit: exactly `k != 0`
    const lc = loop.cond;
    if (lc.k !== 'bin' || lc.op !== '!=' || lc.l.k !== 'var' || lc.r.k !== 'const' || lc.r.value !== 0) {
      return null;
    }
    const k = lc.l.name;
    // the counter's init `k = N`, N a var the guard tests
    const kInit = pre.find((x): x is Stmt & { k: 'assign' } => x.k === 'assign' && x.name === k);
    if (!kInit || kInit.value.k !== 'var') {
      return null;
    }
    const n = kInit.value.name;
    if (n === k || !guardSkips(n, pick === inElse)) {
      return null;
    }
    if (sfn.body.some((x) => stmtAssigns(x, n))) {
      return null; // a moving bound
    }
    // the skip arm must be, in order, exactly `pre` minus the induction inits
    const skipArmMatches = (leftovers: Stmt[]): boolean =>
      skipArm.length === leftovers.length &&
      skipArm.every((x, i) => JSON.stringify(x) === JSON.stringify(leftovers[i]));
    const r = respellCountdown(loop, pre, k, kInit, { k: 'var', name: n }, () => [s], skipArmMatches);
    if (!r) {
      return null;
    }
    return [...pre.filter((x) => x !== kInit), r.counted];
  }

  /** v4: the UNGUARDED constant-trip countdown (see the header). `out` holds the statements
   *  already emitted before `dw`, the induction inits among them. Returns the list replacing
   *  `out` (itself minus the counter's init) and the counted `for`, or null (decline). */
  function respellConstCountdown(out: Stmt[], dw: Stmt & { k: 'dowhile' }): { pre: Stmt[]; counted: Stmt } | null {
    // the do-while exit: exactly `k >= 0` / `0 <= k`
    const lc = dw.cond;
    if (lc.k !== 'bin') {
      return null;
    }
    const kv =
      lc.op === '>=' && lc.l.k === 'var' && lc.r.k === 'const' && lc.r.value === 0
        ? lc.l.name
        : lc.op === '<=' && lc.r.k === 'var' && lc.l.k === 'const' && lc.l.value === 0
          ? lc.r.name
          : null;
    if (kv === null) {
      return null;
    }
    // `k >= 0` terminates only for a SIGNED counter — an unsigned one never goes below zero, and
    // the compiler that emitted this test proved it signed (`bge`). A declaration asmlift settled
    // on unsigned describes a different loop, so the trip count `C + 1` would be a fiction.
    const kT = declTypes(kv);
    if (kT?.kind !== 'int' || !kT.signed) {
      return null;
    }
    // the counter's init `k = C`, C a NON-NEGATIVE constant: the loop runs while k counts C…0, so
    // the trip count is C + 1. That is a count only while BOTH ends are representable in the
    // counter's OWN type — below zero `k = -1` runs the body once rather than `C + 1 = 0` times,
    // and above its maximum `k = 200` in an `s8` is -56, which fails `k >= 0` at the first test
    // and runs the body once where `i < 201` runs it 201 times.
    const kMax = 2 ** (kT.width - 1) - 1;
    const kInit = out.find((x): x is Stmt & { k: 'assign' } => x.k === 'assign' && x.name === kv);
    if (!kInit || kInit.value.k !== 'const' || kInit.value.value < 0 || kInit.value.value >= kMax) {
      return null;
    }
    const r = respellCountdown(dw, out, kv, kInit, { k: 'const', value: kInit.value.value + 1 }, (i) => i);
    if (!r) {
      return null;
    }
    return { pre: out.filter((x) => x !== kInit), counted: r.counted };
  }

  /** The next free induction name: the lowest `i<N>` nothing in `sfn` already claims and no
   *  earlier mint has COMMITTED. Pipeline naming is `a`/`v`/`t` prefixed, but a global is
   *  referenced by bare name and future naming (DWARF) may import real source ones, so the
   *  collision set is `takenNames`' — declarations, mentions, call targets and assignment
   *  targets alike — not the declaration lists.
   *
   *  PURE: it reads that snapshot and the locals `declareIv` committed, so a recognizer that
   *  mints and then declines leaves the next mint returning the same name. Callers hold at most
   *  one uncommitted name at a time — every mint site rewrites and commits before the walk
   *  recursion can reach another loop. */
  function nextIv(): string {
    let n = 0;
    while (taken.has(`i${n}`) || locals.some((x) => x.name === `i${n}`)) {
      n++;
    }
    return `i${n}`;
  }
  /** Commit a minted name: the ONE place the induction local is declared, called only once the
   *  rewrite has succeeded. */
  function declareIv(name: string): void {
    locals.push({ name, type: T.s(32) });
  }

  const body = walkList(sfn.body);
  if (!fired) {
    return null;
  }
  return { ...sfn, locals, body };
}
