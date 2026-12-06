// L3 respell variation: a loop INIT moves above the guard that encloses it, and the guard reads
// the initialized variable.
//
// `for (i = 0; i < n; i++)` compiles with the init BEFORE the zero-trip test (`mov r3,#0` then
// `cmp r3, r5`), while `if (0 < n) { i = 0; do … }` compiles with the init behind the branch.
// Both source forms lift to the SAME IR — a const has no position — so which the original spelled
// is not recoverable; this variation emits the init-first sibling and the differ referees:
//
//     if (0 < n) { v = 0; … }   →   v = 0; if (v < n) { … }
//
// Two rewrites (the guard re-spelling gated on the moved write being dead — see SCOPE):
//   • common-arm hoist — both arms of an `if` begin with the SAME pure-const assign
//     (`if (c) { v = 0; } else { v = 0; … }`, gcc's inverted-guard shape): the assign moves above
//     the `if`, and an emptied then-arm flips into its negated else form.
//   • guard re-spelling — an else-less `if` whose then-arm begins with `v = X` and whose
//     condition carries X ITSELF as a comparison side: the assign moves above and that side
//     becomes `v`. X is a const (`for (j = 0; j < n;…)`'s shape) or a pure NON-VOLATILE read
//     (`for (j = *p; j < size;…)` — guard and init read the same cell back to back, which the
//     local-spelling source reads ONCE; collapsing the adjacent pair is what the compiler saw).
//
// SCOPE (decline over approximate): both rewrites touch PRIVATE locals only — a bare-global
// assign stores memory other code observes, a VOLATILE local's store is itself observable (the
// escaped DMA scratch), and a local whose ADDRESS is taken anywhere can be read through the
// pointer where no name betrays it — all three stay put. The common-arm hoist carries pure
// CONST values only. A guard re-spell's X must be call-free and marker-free, may mention only
// the function's own non-volatile params/locals and the globals whose declarations add no
// qualifier to a read of them or through them (`SFn.plainGlobals`; any other global, or `&gSym`,
// could be project-declared volatile, and a volatile read may not be deduplicated) — and a read
// rooted at such a global must spell no `volatile` itself, so the guard's read and the init's are
// one read as printed — and the substitution must PRESERVE THE COMPARE'S MEANING: the variable's
// declared type can differ from X's rendered type, so the
// swap is admitted only when both sides were provably non-negative (every signedness reading
// agrees there) or the compare's rendered signedness is unchanged — anything indeterminate
// refuses. The condition must not read the variable (its pre-assign value dies in the move)
// and, for a READ X, must be effect-free as a whole (the hoist moves X's read above it). The
// guard re-spelling
// mints a write on a previously write-free path, so it needs that write to be DEAD there: the
// variable must be untouched after the `if` in its own list and in the tail of every ancestor
// list (a sibling arm of an ancestor `if` is not "after" — it never runs in the same entry).
// Under a loop or switch ancestor the tails stop describing what runs next (a back edge
// re-enters everything, a case can fall through), so there the variable must appear nowhere
// outside the rewritten `if` at all. Declines (null) when nothing changes.
//
// ONE ANSWER FOR THE WHOLE FUNCTION, so what X may be is not an additive rule: every hoist the
// rule admits is applied at once, and a function with two guards has no candidate that moves one
// init and leaves the other. Admitting one more kind of X therefore re-spells the /initfirst
// candidates of every function that already had a hoist, and their earlier spelling leaves the
// fan. `synthetic:bidxx_comb:agbcc` has an init that needs no global and a plain global's read
// (`for (k = gS; k < gN; k++)`): moving both scores one line worse than moving the first alone,
// on a row that matches under neither, and the both-moved form is the source's. A match that
// turns on one hoist without the other would need the hoists split by kind into tokens of their
// own.
import type { Expr, SFn, Stmt } from './ast';
import {
  NEGATE_REL,
  exprChildren,
  exprEquals,
  exprHasEffect,
  exprReadsVolatile,
  keepsHelperRel,
  mentionedName,
  stmtChildren,
  stmtExprs,
  walkExprs,
} from './ast';
import {
  arithConversionSignedness,
  declaredTypes,
  exprIntWidth,
  provablyNonNegative,
  rendersSignedOverUnsigned,
} from './typing';

const readsVar = (e: Expr, name: string): boolean =>
  mentionedName(e) === name || exprChildren(e).some((c) => readsVar(c, name));

// MENTIONS in an expression — a read, an `&v` a callee may read through, a `v++` that reads before
// it writes. A whole-statement write is what is benign (an `assign` overwrites the minted value on
// every path, and any read after it is that write's business), which is why the target of one is
// not consulted here; touchesOutside below is TOTAL because strong mode must know the name is
// absent, presence of any kind included.
const stmtTouches = (s: Stmt, name: string): boolean =>
  stmtExprs(s).some((e) => readsVar(e, name)) || stmtChildren(s).some((x) => stmtTouches(x, name));

const isConstAssign = (s: Stmt): s is Extract<Stmt, { k: 'assign' }> & { value: { k: 'const'; value: number } } =>
  s.k === 'assign' && s.value.k === 'const';

/** Peel value-preserving `(s32)`/`(u32)` casts. Width 32 only: a narrower target truncates. A
 *  `volatile` cast is never peeled — the qualifier is the access's meaning, and the differ cannot
 *  referee its loss. */
const stripWideIntCast = (e: Expr): Expr =>
  e.k === 'cast' && e.to.kind === 'int' && e.to.width === 32 && e.volatile !== true ? stripWideIntCast(e.e) : e;

/** Every deref rooted at a var through casts only. The var-root rule is a TWO-WORLD argument, not a
 *  volatility proof: a deref through a plain-declared pointer local may still be MMIO, but the
 *  /volatile variation enumerates the qualified sibling — where this variation refuses — so both worlds reach
 *  the differ and collapsing reads here is the plain world's own premise. A raw `*(u16 *)CONST` deref
 *  has NO local for /volatile to qualify, so no sibling carries the volatile world and the collapse
 *  would silently discard it. */
const varRooted = (e: Expr): boolean => (e.k === 'var' ? true : e.k === 'cast' ? varRooted(e.e) : false);

/** A guard re-spell's X: call/marker/post-increment-free, every named leaf a non-volatile param/local
 *  of THIS function or a global in `plainGlobals`, whose declarations qualify no read of it or
 *  through it (any other global, or `&gSym`, could be project-declared volatile), and every deref
 *  `varRooted`. */
const hoistableRead = (
  e: Expr,
  ownNames: ReadonlySet<string>,
  volatileLocals: ReadonlySet<string>,
  plainGlobals: ReadonlySet<string>,
): boolean => {
  if (e.k === 'call' || e.k === 'marker' || e.k === 'postincr' || e.k === 'addr') {
    return false;
  }
  if (e.k === 'var' && !plainGlobals.has(e.name) && (!ownNames.has(e.name) || volatileLocals.has(e.name))) {
    return false;
  }
  if ((e.k === 'index' || e.k === 'field') && !varRooted(e.base)) {
    return false;
  }
  return exprChildren(e).every((c) => hoistableRead(c, ownNames, volatileLocals, plainGlobals));
};

const namesAny = (e: Expr, names: ReadonlySet<string>): boolean =>
  (e.k === 'var' && names.has(e.name)) || exprChildren(e).some((c) => namesAny(c, names));

/** A compare operand and the init's value denote the same 32-bit value under different SPELLINGS
 *  when a width-32 cast is all that separates them: the unsigned-compare spelling wraps one side in
 *  `(u32)` to make the branch unsigned, and on a zero-trip guard that side is the very const the
 *  init assigns.
 *  The swap is still exact — `v = X` stores X's 32 bits and `v` is 32-bit-declared
 *  (meaningPreserved refuses otherwise), so `v` and `(u32)X` carry the same bit pattern and only
 *  the compare's rendered signedness can differ, which meaningPreserved checks separately. A
 *  NARROWING cast changes the value and never matches, and a `volatile` one is not peeled at all. */
const sameValue = (a: Expr, b: Expr): boolean => exprEquals(stripWideIntCast(a), stripWideIntCast(b));

/** The compare-meaning gate (see SCOPE): substituting `v` for X may change the compare's
 *  rendered signedness through v's declared type. Sufficiency: v's declared width must be 32
 *  (the assignment `v = X` then represents any 32-bit-or-narrower X exactly, so v's runtime
 *  value EQUALS X's — a narrow-declared v would truncate and no signedness reasoning survives
 *  that), and then (a) both original sides provably in [0, 2^31) ⇒ signed and unsigned
 *  compares agree on the actual values whatever the swap does to rendered signedness; (b)
 *  otherwise a defined, UNCHANGED rendered signedness over equal values gives the identical
 *  result. Anything indeterminate refuses. */
const meaningPreserved = (
  l: Expr,
  r: Expr,
  side: 'l' | 'r',
  v: string,
  env: ReturnType<typeof declaredTypes>,
): boolean => {
  const vt = env(v);
  if (vt?.kind !== 'int' || vt.width !== 32) {
    return false;
  }
  // …AND SO MUST X, which the premise above states and the check did not: `v = X` represents X
  // exactly only while X fits in v, so a 64-bit X assigned to a 32-bit v truncates and every
  // signedness argument below it is about a value the program does not have.
  if (exprIntWidth(side === 'l' ? l : r, env) !== 32) {
    return false;
  }
  if (provablyNonNegative(l, env) && provablyNonNegative(r, env)) {
    return true;
  }
  const before = arithConversionSignedness(l, r, env);
  const vv: Expr = { k: 'var', name: v };
  const after = side === 'l' ? arithConversionSignedness(vv, r, env) : arithConversionSignedness(l, vv, env);
  return before !== undefined && before === after;
};

/** `cond` with one side read through `v`, AFTER `meaningPreserved` said yes. That answer is a
 *  value proof the finished tree cannot repeat: `v` holds X, but `v`'s declaration does not say
 *  what range X had, so rank.ts's judgment of the tree (typing.ts `signedOverUnsignedCompare`)
 *  would call an unsigned compare whose ORIGINAL operands were both non-negative signed, and
 *  withhold a spelling that compares the same values. So a compare that was value-faithful before
 *  the swap is marked proved: its `unsignedCmp` evidence is dropped. One that was not keeps it. */
const swapSide = (
  cond: Extract<Expr, { k: 'bin' }>,
  side: 'l' | 'r',
  v: string,
  env: ReturnType<typeof declaredTypes>,
): Expr => {
  const out: Extract<Expr, { k: 'bin' }> = { ...cond, [side]: { k: 'var', name: v } };
  if (cond.unsignedCmp === true && !rendersSignedOverUnsigned(cond.l, cond.r, env)) {
    delete out.unsignedCmp;
  }
  return out;
};

/** TOTAL (reads and pure writes) — see the note on stmtTouches. Runs against the pre-rewrite
 *  tree (`skip` is an original-tree statement, found by identity); the rewrites never change a
 *  name's presence in a subtree, so the verdict carries over to the rewritten one. */
const touchesOutside = (list: Stmt[], skip: Stmt, name: string): boolean =>
  list.some(
    (st) =>
      st !== skip &&
      (stmtExprs(st).some((e) => readsVar(e, name)) ||
        (st.k === 'assign' && st.name === name) ||
        touchesOutside(stmtChildren(st), skip, name)),
  );

/** Every name whose ADDRESS this function takes anywhere — a local read through the captured
 *  pointer with no name in sight. */
function addressTakenNames(sfn: SFn): Set<string> {
  const taken = new Set<string>();
  for (const e of walkExprs(sfn.body)) {
    if (e.k === 'addr') {
      taken.add(e.name);
    }
  }
  return taken;
}

export function initFirstGuards(sfn: SFn): SFn | null {
  let changed = false;
  // the names both rewrites may move a write of: this function's params and its non-volatile
  // locals, minus everything whose address escapes
  const addressTaken = addressTakenNames(sfn);
  const fnLocal = new Set(
    [...sfn.params.map((d) => d.name), ...sfn.locals.filter((l) => l.volatile !== true).map((l) => l.name)].filter(
      (n) => !addressTaken.has(n),
    ),
  );
  const volatileLocals = new Set(
    sfn.locals.filter((l) => l.volatile === true || l.pointeeVolatile === true).map((l) => l.name),
  );
  const ownNames = new Set([...sfn.params.map((p) => p.name), ...sfn.locals.map((l) => l.name)]);
  // a name of this function's shadows the global (`ownNames` is asked first of a var)
  const plainGlobals = new Set((sfn.plainGlobals ?? []).filter((n) => !ownNames.has(n)));
  const env = declaredTypes(sfn);

  // `tails`: for each ancestor list, the statements after the ancestor on the path here.
  // `strong`: a loop or switch ancestor exists, so tails stop bounding what runs after.
  interface Ctx {
    tails: Stmt[][];
    strong: boolean;
  }
  // Assigns this pass itself hoisted to an arm head's parent list. An ancestor `if` whose arm now
  // BEGINS with one would otherwise re-spell it again — rewriting its own condition's accidental
  // matching const into the variable and stealing the arrangement the inner guard needed.
  const moved = new Set<Stmt>();
  const rewriteList = (list: Stmt[], ctx: Ctx): Stmt[] => {
    const out: Stmt[] = [];
    for (let i = 0; i < list.length; i++) {
      const s0 = list[i];
      const s = recurse(s0, { tails: [...ctx.tails, list.slice(i + 1)], strong: ctx.strong });
      if (s.k !== 'if') {
        out.push(s);
        continue;
      }
      let { cond, then, else: els } = s;
      // common-arm hoist
      const hoisted: { name: string; value: number }[] = [];
      for (;;) {
        const t0 = then[0];
        const e0 = els[0];
        if (
          t0 === undefined ||
          e0 === undefined ||
          moved.has(t0) ||
          moved.has(e0) ||
          !isConstAssign(t0) ||
          !isConstAssign(e0) ||
          !fnLocal.has(t0.name) ||
          t0.name !== e0.name ||
          t0.value.value !== e0.value.value ||
          readsVar(cond, t0.name)
        ) {
          break;
        }
        out.push(t0);
        moved.add(t0);
        hoisted.push({ name: t0.name, value: t0.value.value });
        changed = true;
        then = then.slice(1);
        els = els.slice(1);
      }
      if (then.length === 0 && els.length > 0 && !keepsHelperRel(cond)) {
        const neg = cond.k === 'bin' ? NEGATE_REL[cond.op] : undefined;
        if (neg !== undefined && cond.k === 'bin') {
          cond = { ...cond, op: neg };
          [then, els] = [els, then];
          changed = true;
        }
      }
      // a COMMON-hoisted variable holds its const on both paths, so the condition's matching
      // const operand reads through it unconditionally — no tail gate needed.
      // A BARE const only, where the guard re-spelling below uses the cast-tolerant `sameValue`:
      // peeling a `(u32)` here would put a re-rendered signedness on the table with no cast left to
      // say which. The name's DECLARED type can re-render it too — `if (a1 > 0)` read through a
      // `u32 v` that holds the 0 is `a1 != 0` — so the swap asks `meaningPreserved` as the guard
      // re-spelling does.
      for (const hv of hoisted) {
        if (cond.k === 'bin' && NEGATE_REL[cond.op]) {
          if (cond.l.k === 'const' && cond.l.value === hv.value) {
            if (meaningPreserved(cond.l, cond.r, 'l', hv.name, env)) {
              cond = swapSide(cond, 'l', hv.name, env);
            }
          } else if (cond.r.k === 'const' && cond.r.value === hv.value) {
            if (meaningPreserved(cond.l, cond.r, 'r', hv.name, env)) {
              cond = swapSide(cond, 'r', hv.name, env);
            }
          }
        }
      }
      // guard re-spelling — X a const or a hoistable read, matched as a whole comparison side
      if (
        els.length === 0 &&
        then.length > 0 &&
        then[0].k === 'assign' &&
        !moved.has(then[0]) &&
        fnLocal.has(then[0].name) &&
        cond.k === 'bin' &&
        NEGATE_REL[cond.op]
      ) {
        const init = then[0];
        const rest = list.slice(i + 1);
        const side =
          isConstAssign(init) ||
          (hoistableRead(init.value, ownNames, volatileLocals, plainGlobals) &&
            // the two-world argument at `varRooted` covers a local base, which /volatile can qualify;
            // a global has no such sibling, so a read rooted at one carries no `volatile` at all
            !(namesAny(init.value, plainGlobals) && exprReadsVolatile(init.value, sfn)))
            ? sameValue(cond.l, init.value)
              ? ('l' as const)
              : sameValue(cond.r, init.value)
                ? ('r' as const)
                : null
            : null;
        const deadAfter = ctx.strong
          ? !touchesOutside(sfn.body, s0, init.name)
          : !rest.some((t) => stmtTouches(t, init.name)) &&
            ctx.tails.every((tail) => !tail.some((t) => stmtTouches(t, init.name)));
        if (
          side !== null &&
          !readsVar(cond, init.name) &&
          deadAfter &&
          // A READ X's hoist moves its evaluation ABOVE the whole condition, so the condition must
          // carry no effect it could cross (a call there could write the cell X reads); a CONST
          // init crosses nothing and keeps the wider admission.
          (isConstAssign(init) || !exprHasEffect(cond)) &&
          meaningPreserved(cond.l, cond.r, side, init.name, env)
        ) {
          out.push(init);
          moved.add(init);
          cond = swapSide(cond, side, init.name, env);
          then = then.slice(1);
          changed = true;
        }
      }
      out.push({ ...s, cond, then, else: els });
    }
    return out;
  };

  const recurse = (s: Stmt, ctx: Ctx): Stmt => {
    const strong = { ...ctx, strong: true };
    switch (s.k) {
      case 'if':
        return { ...s, then: rewriteList(s.then, ctx), else: rewriteList(s.else, ctx) };
      case 'while':
      case 'dowhile':
        return { ...s, body: rewriteList(s.body, strong) };
      case 'for':
        return { ...s, body: rewriteList(s.body, strong) };
      case 'switch':
        return {
          ...s,
          cases: s.cases.map((c) => ({ ...c, body: rewriteList(c.body, strong) })),
          ...(s.default ? { default: rewriteList(s.default, strong) } : {}),
        };
      default:
        return s;
    }
  };

  const body = rewriteList(sfn.body, { tails: [], strong: false });
  return changed ? { ...sfn, body } : null;
}
