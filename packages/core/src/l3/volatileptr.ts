// L3 respell variation: declare a pointer local that holds a NUMERIC address as pointing to
// volatile data (`volatile u16 *p = (u16 *)0x3000010;`).
//
// A numeric address has no declaration anywhere — the project maps a symbol's volatility, but a
// raw constant is exactly the case with no symbol — so whether the original source read it
// through a `volatile` pointer is not derivable from the asm. It is codegen-visible all the
// same: a volatile MEM is barred from motion and combination, which reorders the loop
// optimizer's pseudos and lands the register allocator on different homes (on the row this was
// built for, the counter is copied out of r0 so the loaded value can have it — the target's
// allocation). So the qualified spellings are emitted alongside the plain one — the all-locals
// form as rank.ts `/volatile`, per-local subsets as its results named by subject — and the differ
// referees.
//
// SEMANTICS ARE PRESERVED BY CONSTRUCTION: `volatile` only RESTRICTS what a compiler may do
// with the accesses; every execution of the qualified spelling is an execution of the plain
// one. C89 also admits the assignment without a cast change — the qualifier is added on the
// pointee, and assignment may add pointee qualifiers.
//
// GATE: only a local of pointer type assigned a REMATERIALIZABLE address somewhere in the body
// (l3/ast.ts — any constant expression reading no variable and no memory, so a shift-encoded
// hardware base qualifies exactly like a pool word); a bare `0` is NULL, never an address. A value
// CONTAINING a global's address — `&gSym` at ANY depth: under a cast, inside interior-address
// arithmetic (`(u16 *)((u32)&gSym + 8)`) — VETOES the local, qualifying assignments on other paths
// notwithstanding, and the veto propagates through assignments to a FIXPOINT (`q` tainted,
// `p = q` taints `p`; conservatively, `p` assigned ANY expression mentioning a tainted name).
// The symbol map owns a declared global's volatility, and a mixed-feed local would read the
// mapped global through a volatile view the map never granted. A local through which a cell update
// (l3/preincr.ts) addresses its cell is VETOED too: agbcc, gcc 2.7.2 and KMC gcc compile
// `--p[1] == 0` over a volatile `p` with a second read of the cell after the store, a device read
// the asm the fold reads never made — the qualifier would change what the program does, not only
// how it may be compiled, so it is refused here as `/preincr`'s `cell-not-volatile` refuses a cell
// the tree already spells volatile. No qualifying local ⇒ decline (null), so the variation never
// emits a duplicate of the default.
import { addrConst, cellAddress, inRange } from './address';
import {
  type Expr,
  type SFn,
  assignsIn,
  mapExprChildren,
  rematerializableAddress,
  taintOverAssigns,
  walkExprs,
} from './ast';

const exprHas = (e: Expr, pred: (x: Expr) => boolean): boolean => {
  if (pred(e)) {
    return true;
  }
  let hit = false;
  mapExprChildren(e, (c) => {
    hit ||= exprHas(c, pred);
    return c;
  });
  return hit;
};

/** How many of this tree's `volatile` claims land on a DEVICE REGISTER — the gate on rank.ts's
 *  volatility tie-break, so it is counted here beside the variation that mints the claims.
 *
 *  Two spellings assert one: a `volatile` pointer cast over a numeric address (what
 *  l3/inlinebase.ts leaves at each use and what l3/volstore.ts mints at a device store), and a
 *  pointee-volatile pointer local, which asserts it at whichever numeric address feeds the local.
 *  A `volatile` SCALAR local (l3/volatileval.ts) asserts nothing about an address — it is a stack
 *  slot — so it is not counted.
 *
 *  A claim under a SUBSCRIPT is placed by the whole cell and not by the cast's own operand, which
 *  is the disagreement l3/address.ts warns about: `((volatile s32 *)0x03FFFFF0)[8]` denotes
 *  BG0HOFS, and asking the base alone reports EWRAM and counts nothing. Either reading landing in
 *  the window counts it, so a runtime subscript over an in-window base still does.
 *
 *  Nothing outside the window counts. A qualifier on ordinary memory is a claim about the source
 *  the differ cannot referee and the range cannot support, and preferring it corpus-wide buys one
 *  honest MMIO spelling at the price of many false ones. */
export function deviceVolatileClaims(sfn: SFn, window?: readonly [number, number]): number {
  if (window === undefined) {
    return 0;
  }
  const inWindow = (e: Expr) => inRange(addrConst(e), window);
  let n = 0;
  const underSubscript = new Set<Expr>();
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'index' && e.base.k === 'cast') {
      underSubscript.add(e.base);
    }
  }
  const assigns = assignsIn(sfn.body);
  for (const l of sfn.locals) {
    if (l.type.kind === 'ptr' && (l.pointeeVolatile !== undefined || l.volatile !== undefined)) {
      n += assigns.filter((a) => a.name === l.name && inWindow(a.value)).length;
    }
  }
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'index' && e.base.k === 'cast' && e.base.volatile === true) {
      if (inRange(cellAddress(e), window) || inWindow(e.base.e)) {
        n++;
      }
    } else if (e.k === 'cast' && e.volatile === true && !underSubscript.has(e) && inWindow(e.e)) {
      n++;
    }
  }
  return n;
}

/** The locals the variation would qualify — the per-local SUBSET enumeration's input (below):
 *  which pointers the original declared volatile is per-pointer knowledge the asm does not
 *  carry (an MMIO block and a plain RAM table can sit side by side, and qualifying the table
 *  blocks the read collapse its region wants), so each non-empty subset is its own candidate
 *  when few enough locals qualify, and the differ referees. */
function volatileEligibleLocals(sfn: SFn): string[] {
  return sfn.locals.filter(eligibility(sfn)).map((l) => l.name);
}

/** the value-side VETO of the header's GATE: `&gSym` at any depth, under a cast or inside interior
 *  address arithmetic. Named because the taint seed and `volatileEligibleValue` are the same test. */
const feedsSymbolAddress = (e: Expr): boolean => exprHas(e, (x) => x.k === 'addr');

/** Whether a pointer local fed exactly this value, and nothing else, would qualify — the header's
 *  GATE at its one-assignment case, where the taint fixpoint is its own seed.
 *
 *  Exported because a caller asking "would the spelling I am REPLACING have carried the qualifier?"
 *  has to ask this model rather than re-derive it. The const-vs-symbol answer is this file's: a
 *  numeric address has no declaration anywhere, a symbol's volatility is the map's, and a rule that
 *  hard-codes that split drifts the moment the veto moves (l3/homesplit.ts). */
export const volatileEligibleValue = (e: Expr): boolean => rematerializableAddress(e) && !feedsSymbolAddress(e);

/** The names a cell update's cell is addressed through: the header's second veto. */
function cellUpdateBases(sfn: SFn): Set<string> {
  const names = new Set<string>();
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'cellupdate') {
      exprHas(e.lv, (x) => {
        if (x.k === 'var') {
          names.add(x.name);
        }
        return false;
      });
    }
  }
  return names;
}

/** the shared eligibility predicate (the GATE in the header) for one function's locals */
function eligibility(sfn: SFn): (l: SFn['locals'][number]) => boolean {
  const assigns = assignsIn(sfn.body);
  const updatedThrough = cellUpdateBases(sfn);
  const numericFed = new Set(assigns.filter((a) => rematerializableAddress(a.value)).map((a) => a.name));
  const tainted = taintOverAssigns(
    assigns,
    assigns.filter((a) => feedsSymbolAddress(a.value)).map((a) => a.name),
    (a, t) => exprHas(a.value, (x) => x.k === 'var' && t.has(x.name)),
  );
  return (l) =>
    l.type.kind === 'ptr' &&
    l.volatile === undefined &&
    l.pointeeVolatile === undefined &&
    numericFed.has(l.name) &&
    !tainted.has(l.name) &&
    !updatedThrough.has(l.name);
}

/** The proper non-empty SUBSETS of the qualifying locals (within `within`, when given) as the
 *  results of a multi-result variation — one candidate per subset, its members named as the subject. Empty above
 *  three qualifiers: the arm is capped at 6 extra spellings, and the all-qualifiers form is the
 *  plain variation's own candidate. */
export function volatileSubsetCandidates(sfn: SFn, within?: ReadonlySet<string>): { merged: string; sfn: SFn }[] {
  const elig = volatileEligibleLocals(sfn).filter((n) => within === undefined || within.has(n));
  if (elig.length < 2 || elig.length > 3) {
    return [];
  }
  const out: { merged: string; sfn: SFn }[] = [];
  for (let mask = 1; mask < (1 << elig.length) - 1; mask++) {
    const subset = elig.filter((_, i) => (mask & (1 << i)) !== 0);
    const r = volatilePtrLocals(sfn, new Set(subset));
    if (r) {
      out.push({ merged: subset.join('-'), sfn: r });
    }
  }
  return out;
}

/** The `/volatile` candidate, or null when no local qualifies. Read-only: returns a fresh SFn
 *  sharing the (unmodified) body. `only` narrows the variation to the named locals — a /volatile
 *  composition (rank.ts) qualifies just the locals its first variation centres on (kept walk bases,
 *  created hoists), so the composition never degenerates into a general /volatile composition over
 *  the function's other locals — and the subset enumeration re-uses the same door. */
export function volatilePtrLocals(sfn: SFn, only?: ReadonlySet<string>): SFn | null {
  const eligible = eligibility(sfn);
  const qualifies = (l: SFn['locals'][number]): boolean => eligible(l) && (only === undefined || only.has(l.name));
  if (!sfn.locals.some(qualifies)) {
    return null;
  }
  return { ...sfn, locals: sfn.locals.map((l) => (qualifies(l) ? { ...l, pointeeVolatile: true } : l)) };
}
