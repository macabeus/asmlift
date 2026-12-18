// L3 readability pass: dead-LOCAL-store elimination + empty-branch simplification.
//
// asmlift's SSA-destruction (structure.ts) can emit an assignment to a synthesized local whose
// value is never read afterwards — a merge/phi copy the structurer materialized for a value that
// turns out dead (classically, both arms of an `if` write a merge local that nothing downstream
// reads). The compiler DCEs these, so they never affect the MATCH, but they clutter the source:
//   if ((v0 - 1) << 16 != 0) { v0 = (v0 - 1) << 16; } else { flag = 1; v0 = 1; }
// with the two dead `v0 = …` gone the inner `if` has an empty then-arm, which flips to the clean
//   if ((v0 - 1) << 16 == 0) { flag = 1; }
//
// SOUNDNESS. This only ever REMOVES a statement (or flips a branch whose semantics a compiler
// normalizes identically), so it can never invent a false match: a wrongly-removed live store
// changes the recompiled bytes and shows up as a LOST match under the benchmark's zero-lost gate.
// The liveness below is a CONSERVATIVE over-approximation (loops/switches treat every in-scope
// read as live throughout), so a removal only happens when the local is provably dead. Only
// names in `locals` are eligible — globals (side effects, referenced by name from headers) and
// params are never touched — and a value carrying a side effect / gap signal / memory load is
// never dropped (see `mustKeep`). An `addr` node can now name a LOCAL as well as a global (the
// frame-local object a Thumb `laddr` declares — structure.ts), and an address-taken local's stores
// are observable through the escaped pointer whether or not any `var` read follows — so an `addr`
// name counts as a READ below, which pins the local and every store to it. For globals that is a
// no-op (they were never eligible), so the single rule covers both.
//
// Ordering: structureChecked runs `assertResolved` BEFORE this pass, so in strict mode an
// unresolved `?` value trips the contract first and never reaches DCE; `mustKeep` treating `?` as
// keep is defense-in-depth for any future caller that skips that check.
import type { Expr, SFn, Stmt } from './ast';
import { caseEndGotoLeaves, exprChildren, keepsHelperRel, negateCond, stmtChildren, stmtExprs } from './ast';

/** Accumulate every LOCAL-eligible `var` name read anywhere in `e` (recurses all sub-exprs). An
 *  `addr` name counts too: taking a local's address makes every store to it observable through the
 *  escaped pointer, so an address-taken local is never dead here. A `postincr` reads its name
 *  before it writes it, so it pins the store that reaches it — `n++` in a loop test is the only
 *  reader of the `n = 0` above the loop. */
function readsInto(e: Expr, out: Set<string>): void {
  if (e.k === 'var' || e.k === 'addr' || e.k === 'postincr') {
    out.add(e.name);
  }
  for (const c of exprChildren(e)) {
    readsInto(c, out);
  }
}

function reads(e: Expr): Set<string> {
  const s = new Set<string>();
  readsInto(e, s);
  return s;
}

/** True if `e` carries any reason NOT to speculatively delete its assignment/condition:
 *   - `call` — may write memory/globals (a side effect);
 *   - `marker` — the annotate-mode ASMLIFT_ERROR gap signal, which must survive so the gap stays loud;
 *   - `postincr` — its write is the loop update; deleting the assignment would delete the update;
 *   - `cellupdate` — its write is a memory cell's update, deleted with the assignment otherwise;
 *   - the strict-mode `?` unresolved sentinel (`{k:'var', name:'?'}`) — dropping it would let a
 *     value asmlift could NOT lift slip past `assertResolved`, silently downgrading a loud gap;
 *   - a memory load (`index`/`field`) — a deref's volatility is unknowable here, so a possibly-effectful read
 *     is never deleted (this pass never removes a memory access).
 *   - a read of a VOLATILE local (the frame object whose address escaped) — a volatile read is an
 *     observable access the machine performed; deleting the dead assignment would delete the read.
 *  A dead assignment whose value contains any of these is kept. */
function mustKeep(e: Expr, volatiles: ReadonlySet<string>): boolean {
  if (
    e.k === 'call' ||
    e.k === 'marker' ||
    e.k === 'postincr' ||
    e.k === 'cellupdate' ||
    e.k === 'index' ||
    e.k === 'field'
  ) {
    return true;
  }
  if (e.k === 'var' && (e.name === '?' || volatiles.has(e.name))) {
    return true;
  }
  return exprChildren(e).some((c) => mustKeep(c, volatiles));
}

/** Every local read anywhere within these statements (exprs + nested statements). Used to give
 *  loops/switches a conservative live-out so a store read on another iteration/case is never cut. */
function allReadsInto(stmts: Stmt[], out: Set<string>): void {
  for (const s of stmts) {
    for (const e of stmtExprs(s)) {
      readsInto(e, out);
    }
    allReadsInto(stmtChildren(s), out);
  }
}

/** Every name whose ADDRESS is taken anywhere within these statements. Globals land here too and
 *  are harmless — they were never store-eligible. */
function allAddrNamesInto(stmts: Stmt[], out: Set<string>): void {
  const walk = (e: Expr) => {
    if (e.k === 'addr') {
      out.add(e.name);
    }
    for (const c of exprChildren(e)) {
      walk(c);
    }
  };
  for (const s of stmts) {
    for (const e of stmtExprs(s)) {
      walk(e);
    }
    allAddrNamesInto(stmtChildren(s), out);
  }
}

/** Where a `break` and a `continue` at this depth land, as the set live there. A jump does not fall
 *  through to the statement after it: the live set at a jump is its TARGET's, not what the rest of
 *  the enclosing block reads. `break` targets the innermost loop or switch, `continue` the innermost
 *  loop; each is that statement's conservative in-scope set (everything read anywhere in it plus
 *  what is live after it), which also covers the loop's own next test and update. */
interface JumpLive {
  brk: ReadonlySet<string>;
  cont?: ReadonlySet<string>; // absent in a switch no loop encloses
  /** live at a case label of the innermost switch: what its `goto` (l3/ast.ts) lands on — absent
   *  where no switch encloses the statement, or a loop stands between it and the switch */
  caseLabel?: ReadonlySet<string>;
  /** live at the end of the innermost switch arm around the statement, loops between included: what
   *  a case-end `goto` lands on — absent where no switch encloses it */
  caseEnd?: ReadonlySet<string>;
}

/** The conservative set live throughout a loop: what is live after it and every read in it, and,
 *  where a case-end `goto` in its body leaves it, what is live at the arm's end that goto lands on —
 *  a later iteration may take it. */
function loopLiveOf(s: Stmt & { body: Stmt[] }, live: ReadonlySet<string>, jumps: JumpLive | null): Set<string> {
  const loopLive = new Set(live);
  allReadsInto([s], loopLive);
  if (jumps?.caseEnd && caseEndGotoLeaves(s.body)) {
    jumps.caseEnd.forEach((n) => loopLive.add(n));
  }
  return loopLive;
}

/** Backward live-variable walk over one block. `liveOut` is the set of locals live on exit;
 *  returns the rewritten block and the set live on entry. */
function dceBlock(
  stmts: Stmt[],
  liveOut: ReadonlySet<string>,
  locals: ReadonlySet<string>,
  volatiles: ReadonlySet<string>,
  jumps: JumpLive | null,
): { out: Stmt[]; liveIn: Set<string> } {
  const live = new Set(liveOut);
  const rev: Stmt[] = [];
  const setLive = (next: Set<string>) => {
    live.clear();
    for (const n of next) {
      live.add(n);
    }
  };
  for (let i = stmts.length - 1; i >= 0; i--) {
    const s = stmts[i];
    switch (s.k) {
      case 'assign': {
        if (locals.has(s.name) && !live.has(s.name) && !mustKeep(s.value, volatiles)) {
          continue; // dead local store — drop it; liveness is unchanged (it was a no-op)
        }
        live.delete(s.name); // the write kills the name for statements before it …
        for (const r of reads(s.value)) {
          live.add(r); // … then its own reads (incl. a self-reference like v = v - 1) are live
        }
        rev.push(s);
        break;
      }
      case 'store': {
        for (const r of reads(s.lval)) {
          live.add(r);
        }
        for (const r of reads(s.value)) {
          live.add(r);
        }
        rev.push(s);
        break;
      }
      case 'exprstmt': {
        for (const r of reads(s.value)) {
          live.add(r);
        }
        rev.push(s);
        break;
      }
      case 'return': {
        if (s.value) {
          for (const r of reads(s.value)) {
            live.add(r);
          }
        }
        rev.push(s);
        break;
      }
      // The jump lands on the `break;` that ends its arm (l3/ast.ts, contracts.ts
      // `assertCaseGotosNarrow`), whose every read the switch below already counts live.
      case 'caseEndGoto': {
        if (!jumps?.caseEnd) {
          throw new Error('dce: a case-end goto outside a switch arm');
        }
        setLive(new Set(jumps.caseEnd));
        rev.push(s);
        break;
      }
      case 'goto': {
        // The jump lands on a case label of the switch it sits in (l3/ast.ts, contracts.ts
        // `assertCaseGotosNarrow`), whose every read the switch below already counts live.
        if (!jumps?.caseLabel) {
          throw new Error('dce: a goto outside the switch whose case it names');
        }
        setLive(new Set(jumps.caseLabel));
        rev.push(s);
        break;
      }
      case 'break':
      case 'continue': {
        // A mid-body `if (c) { v = x; break; }` carries the loop's exit value in `v`, while the
        // statements after the `if` overwrite `v` for the next iteration. Leaving `live` as the
        // fall-through set would judge the carried copy dead and drop it.
        const target = s.k === 'break' ? jumps?.brk : jumps?.cont;
        if (target) {
          setLive(new Set(target));
        }
        rev.push(s);
        break;
      }
      case 'if': {
        const t = dceBlock(s.then, live, locals, volatiles, jumps);
        const e = dceBlock(s.else, live, locals, volatiles, jumps);
        const nlive = new Set<string>();
        for (const r of reads(s.cond)) {
          nlive.add(r);
        }
        for (const r of t.liveIn) {
          nlive.add(r);
        }
        for (const r of e.liveIn) {
          nlive.add(r);
        }
        setLive(nlive);
        if (t.out.length === 0 && e.out.length === 0) {
          // both arms empty: keep only if the condition itself has a side effect
          if (mustKeep(s.cond, volatiles)) {
            rev.push({ k: 'exprstmt', value: s.cond });
          }
        } else if (t.out.length === 0 && !keepsHelperRel(s.cond)) {
          rev.push({ k: 'if', cond: negateCond(s.cond), then: e.out, else: [] });
        } else {
          rev.push({ k: 'if', cond: s.cond, then: t.out, else: e.out });
        }
        break;
      }
      case 'while':
      case 'dowhile': {
        // Conservative: any local read anywhere in the loop is live throughout it, so a
        // loop-carried store is never cut. Body DCE removes only what is dead on EVERY path.
        const loopLive = loopLiveOf(s, live, jumps);
        const b = dceBlock(s.body, loopLive, locals, volatiles, {
          brk: loopLive,
          cont: loopLive,
          caseEnd: jumps?.caseEnd,
        });
        const nlive = new Set(loopLive);
        for (const r of b.liveIn) {
          nlive.add(r);
        }
        setLive(nlive);
        rev.push({ ...s, body: b.out });
        break;
      }
      case 'for': {
        const loopLive = loopLiveOf(s, live, jumps);
        const b = dceBlock(s.body, loopLive, locals, volatiles, {
          brk: loopLive,
          cont: loopLive,
          caseEnd: jumps?.caseEnd,
        });
        const nlive = new Set(loopLive);
        for (const r of b.liveIn) {
          nlive.add(r);
        }
        setLive(nlive);
        rev.push({ ...s, body: b.out }); // init/inc left intact (never DCE'd)
        break;
      }
      case 'switch': {
        // Conservative: fall-through makes a case's live-out include later cases, so treat every
        // read anywhere in the switch as live throughout — no case-body store is ever cut.
        const swLive = new Set(live);
        allReadsInto([s], swLive);
        const inSwitch: JumpLive = { brk: swLive, cont: jumps?.cont, caseLabel: swLive, caseEnd: swLive };
        const cases = s.cases.map((c) => ({ ...c, body: dceBlock(c.body, swLive, locals, volatiles, inSwitch).out }));
        const def = s.default ? dceBlock(s.default, swLive, locals, volatiles, inSwitch).out : s.default;
        const nlive = new Set(swLive);
        for (const r of reads(s.scrutinee)) {
          nlive.add(r);
        }
        setLive(nlive);
        rev.push({ ...s, cases, default: def });
        break;
      }
      default: {
        // Exhaustiveness guard: a new Stmt kind must be handled here explicitly, never silently
        // dropped (matches the l3/ast.ts "exhaustive under noImplicitReturns" walker discipline).
        const _never: never = s;
        throw new Error(`dce: unhandled statement kind ${(_never as Stmt).k}`);
      }
    }
  }
  rev.reverse();
  return { out: rev, liveIn: live };
}

/** Every local name still referenced (read or assigned) in the final body — used to prune local
 *  declarations that became unused after DCE. */
function referencedNames(stmts: Stmt[], out: Set<string>): void {
  for (const s of stmts) {
    if (s.k === 'assign') {
      out.add(s.name);
    }
    for (const e of stmtExprs(s)) {
      readsInto(e, out);
    }
    referencedNames(stmtChildren(s), out);
  }
}

/** Remove dead local stores and simplify the branches they empty out, then drop any local
 *  declaration left unreferenced. Returns a new SFn; the input is not mutated. */
export function eliminateDeadStores(sfn: SFn): SFn {
  // AN ADDRESS-TAKEN local is never eligible, whatever its qualifiers: every store to it is
  // observable through the escaped pointer wherever it sits, and this walk is BACKWARD, so the
  // `addr`-as-read pin above only ever protected the stores UPSTREAM of an `&sp0` occurrence.
  // Publish-the-address-then-fill (`g(&sp0); sp0 = v;`) puts one downstream, and this very pass
  // deleted it. `volatile` stays in the test beside it because the qualifier is a separate reason
  // (an MMIO cell the frontend never rendered an `&` for), not a spelling of this one.
  const addressTaken = new Set<string>();
  allAddrNamesInto(sfn.body, addressTaken);
  const volatiles = new Set(sfn.locals.filter((l) => l.volatile).map((l) => l.name));
  const locals = new Set(sfn.locals.filter((l) => !l.volatile && !addressTaken.has(l.name)).map((l) => l.name));
  const body = dceBlock(sfn.body, new Set<string>(), locals, volatiles, null).out;
  const used = new Set<string>();
  referencedNames(body, used);
  return { ...sfn, body, locals: sfn.locals.filter((l) => used.has(l.name) || l.volatile) };
}
