// asmlift structurer — the block-argument copies an edge writes: the order the predecessor wrote
// their destinations in (`NO_RECORD`, `NO_WRITTEN_DESTINATIONS`, and `edgeCopyOrdersDiffer`, the
// `/copy-defpos` enumeration gate), and their sequentialisation into assignments that never
// clobber a value a later one still reads (`sequentialize`, `copySetIsCyclic`).
import { Fn, Value, defOpMap } from '../ir/core';
import type { IrType } from '../ir/types';
import { Expr, Stmt, exprChildren, exprHasEffect, mapExprChildren } from '../l3/ast';
import { exprVars, substVar } from './ast-rewrites';
import { StructureError } from './structure-error';

/** No evidence about where this copy goes — NOT "written before everything". A destination the
 *  predecessor never wrote is an argument passing through, and both orders put those first, so the
 *  record answers no question the assembly put to it. Priced where the sort runs. */
export const NO_RECORD = -1;
/** A MEASURED predecessor that recorded no destination of this edge — it wrote registers, none of
 *  them a key this edge copies. Distinct from an UNMEASURED pred, which has no record at all and
 *  falls back to the def-position proxy. */
export const NO_WRITTEN_DESTINATIONS: ReadonlyMap<Value, number> = new Map<Value, number>();

/** Does the write-order record order some edge's copies differently from the def-position proxy?
 *  rank.ts's enumeration gate for `/copy-defpos`: where the two orders agree, the sibling is the
 *  same tree and the fan does not grow.
 *
 *  A SUPERSET of the real sort, on purpose and in the safe direction — and the direction only
 *  holds because rank asks this of the SAME fn it then structures (a `perLiftGate`, evaluated on
 *  that lift's own fully-raised fn). Two gaps remain, both of which only say YES where the sort
 *  says nothing: `keepSlot`/`suppressedArgs` drop copies this still counts, and this asks of every
 *  edge where `preferDefPosCopyOrder` reorders only the acyclic ones (`copySetIsCyclic` needs the
 *  built copy list, which is not available here). So it can answer true for a pair that later
 *  collapses — the tree dedup then eats it — but never false for one that does not.
 *
 *  ASKED ANY EARLIER THE CLAIM FAILS, in both directions. The answer moves with the SYMBOL MAP
 *  (klonoa's `UpdateHUDCollectibleCount` answers false under the map and true without it, off one
 *  asm — test/corpus/agbcc-hudcount.s) and with the STAGE, because `raise/latch.ts` rewrites the
 *  record this reads (klonoa's `EntityGravityAndFloorCheck`: false after `recoverTypes`, true
 *  after `foldEmptyLatches` — a RECORD of a measurement, not a live check: that function is in no
 *  corpus row and no fixture here, so the claim cannot be re-run from this repo).
 *
 *  A SECOND, HAND-WRITTEN SPELLING of `edgeCopyRecords`' two comparators — including the stability
 *  that decides ties — not a call into them, and nothing forces the two to agree. A change to that
 *  sort has to be mirrored here BY HAND, or this gate keeps answering about an ordering the pass no
 *  longer produces. Unified deliberately not: this is `/copy-defpos`'s perLiftGate, so it decides
 *  which candidates are ENUMERATED and its predicate cannot move without moving rows. */
export function edgeCopyOrdersDiffer(fn: Fn): boolean {
  const order = fn.writeOrder;
  if (order === undefined) {
    return false;
  }
  const defs = defOpMap(fn);
  for (const pred of fn.blocks) {
    if (!order.writes.has(pred)) {
      continue;
    }
    const rec = order.lastWrite.get(pred) ?? NO_WRITTEN_DESTINATIONS;
    const opAt = new Map(pred.ops.map((o, i) => [o, i] as const));
    for (const op of pred.ops) {
      for (const succ of op.successors) {
        if (succ.args.length < 2) {
          continue;
        }
        const slots = succ.args.map((_, i) => i);
        const proxyPos = (i: number) => {
          const d = defs.get(succ.args[i]);
          return d !== undefined && opAt.has(d) ? opAt.get(d)! : NO_RECORD;
        };
        const byRecord = [...slots].sort(
          (a, b) => (rec.get(succ.block.params[a]) ?? NO_RECORD) - (rec.get(succ.block.params[b]) ?? NO_RECORD),
        );
        const byProxy = [...slots].sort((a, b) => proxyPos(a) - proxyPos(b));
        if (byRecord.some((v, i) => v !== byProxy[i])) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Can some edge hold a copy that another copy on the same edge reads? `/copy-name`'s gate
 *  (rank-variations.ts, both its `sharedGate` and its `perLiftGate`): an edge whose slot `i` really
 *  copies (its argument is not the destination itself) while the argument of another slot `j` is
 *  computed, through this function's defining ops, from that destination's OLD value — the block
 *  param of slot `i`. Only there can `sequentialize` find a reader of a pending copy's
 *  destination, so where none exists the variation names nothing, and the structure-setting chain
 *  (rank.ts, which doubles at every variation its `sharedGate` admits) does not grow.
 *
 *  A SUPERSET of where it fires, in the safe direction: the walk follows every operand, while the
 *  structured copy reads only what is inlined into it, and it ignores the casts `castsReading`
 *  needs. It can answer true for an edge that then names nothing — the read-set skip withholds
 *  that sibling — but never false for one `sequentialize` would name: a copy reads a destination's
 *  name only where its value is built from that destination's value. */
export function hasClobberedCopyRead(fn: Fn): boolean {
  const defs = defOpMap(fn);
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      for (const succ of op.successors) {
        if (succ.args.length < 2) {
          continue;
        }
        const clobbered = new Set(succ.block.params.filter((p, i) => succ.args[i] !== p));
        if (clobbered.size === 0) {
          continue;
        }
        for (let j = 0; j < succ.args.length; j++) {
          const seen = new Set<Value>();
          const stack = [succ.args[j]];
          while (stack.length > 0) {
            const v = stack.pop()!;
            if (seen.has(v)) {
              continue;
            }
            seen.add(v);
            if (clobbered.has(v) && v !== succ.block.params[j]) {
              return true;
            }
            stack.push(...(defs.get(v)?.operands ?? []));
          }
        }
      }
    }
  }
  return false;
}

// Sequentialise a parallel copy: order the assignments so none writes a variable that a
// still-pending assignment reads; break a cycle by spilling one destination to a temp.
// `tmp` is the per-FUNCTION temp counter (threaded from structure()) so two independent
// parallel copies never reuse a temp name against conflicting types.
/** Does this edge's copy set contain a CYCLE — no copy emittable without overwriting a destination
 *  another still reads, so `sequentialize` has to spill one into a temp? `sequentialize`'s own
 *  emittability loop, run without emitting, so the two can never disagree about which sets are
 *  which.
 *
 *  It is the LICENCE BOUNDARY the edge-copy sort draws: on a cyclic set an instruction names the
 *  compiler's temp and the write-order record reproduces it, while on an acyclic one the record is
 *  only an assumption about layout order. `preferDefPosCopyOrder` asks for the proxy on the second
 *  kind only. */
export function copySetIsCyclic(copies: { name: string; value: Expr }[]): boolean {
  const pending = copies.map((c) => ({ name: c.name, reads: exprVars(c.value) }));
  for (;;) {
    const i = pending.findIndex((a) => !pending.some((b) => b !== a && b.reads.has(a.name)));
    if (i < 0) {
      return pending.length > 0;
    }
    pending.splice(i, 1);
  }
}

/** The CAST subtrees of `e` to name so that it stops reading `clobbered`: for each read, the
 *  INNERMOST non-volatile cast to an integer type around it that has no effect. Null when some read
 *  of `clobbered` is under no such cast. A cast is the one node whose C type the tree states
 *  exactly, so a local declared at it holds the value the cast yields wherever the cast stood; the
 *  innermost one is the value the reader computes first from the old one (on
 *  sa3:Base10DigitsToHexNibbles the `u8` digit, where naming the outer `u16` result costs 16 lines
 *  against the default's 8). Every name the cast reads still holds its OLD value when the temp is
 *  computed — no pending copy has been written yet — so naming it moves no read across a write. */
function castsReading(e: Expr, clobbered: string): Expr[] | null {
  // Memoized by node identity: a copy's value is a DAG whose subtrees the lift shares, and walked
  // as a tree it is exponential in its depth. The result is a set for the same reason — a shared
  // cast found along two paths is one node, named once.
  const memo = new Map<Expr, ReadonlySet<Expr> | null>();
  const visit = (x: Expr): ReadonlySet<Expr> | null => {
    if (memo.has(x)) {
      return memo.get(x)!;
    }
    let result: ReadonlySet<Expr> | null;
    if (x.k === 'var') {
      result = x.name === clobbered ? null : new Set();
    } else {
      const out = new Set<Expr>();
      result = out;
      for (const c of exprChildren(x)) {
        const found = visit(c);
        if (found === null) {
          result =
            x.k === 'cast' && x.volatile !== true && x.to.kind === 'int' && !exprHasEffect(x) ? new Set([x]) : null;
          break;
        }
        found.forEach((f) => out.add(f));
      }
    }
    memo.set(x, result);
    return result;
  };
  const found = visit(e);
  return found === null ? null : [...found];
}

/** `e` with each node of `named` (by identity) replaced by a read of its name. */
function replaceNodes(e: Expr, named: ReadonlyMap<Expr, string>): Expr {
  const n = named.get(e);
  return n !== undefined ? { k: 'var', name: n } : mapExprChildren(e, (c) => replaceNodes(c, named));
}

/**
 * Sequentialise a parallel copy (header above). `nameReads` is the `/copy-name` structure variation
 * (structure.ts `nameClobberedCopyReads`): asked only where it would change the emission, and when
 * it answers true the copies keep the order they arrived in wherever that is possible by NAMING.
 *
 * THE ALTERNATIVE IT SPELLS. The first copy `d = x` cannot go first because another copy still reads
 * `d` — `r = r | (u8)(d - q * 10) << s` beside `d = q`. The default emits the reader first. The
 * named spelling computes the reader's part that reads `d` into a temp at its own type, writes `d`,
 * and the reader follows: `t = (u8)(d - q * 10); d = q; r = r | t << s;`. Compiled on
 * sa3:Base10DigitsToHexNibbles' own context, agbcc writes the loop variable's register before the
 * OR, which only the named spelling reproduces; naming the digit while keeping the reader first
 * still differs. The two spellings are one program — the temp is computed from the same old
 * values the reader would have read — so which one the source wrote is the differ's question.
 *
 * WHERE IT NAMES. Only the innermost integer CASTS around each read of `d` (`castsReading`); a reader with a
 * read of `d` under no such cast leaves the copy to the default, as does a copy no one reads.
 */
export function sequentialize(
  copies: { name: string; value: Expr }[],
  varType: Map<string, IrType>,
  tmp: { n: number },
  fnName: string,
  nameReads?: () => boolean,
): Stmt[] {
  // Two writes to one destination have no correct order — that is two phi params coalesced onto
  // one name, which canTakeName prevents upstream. Fail loud, never pick one.
  const dests = new Set<string>();
  for (const c of copies) {
    if (dests.has(c.name)) {
      throw new StructureError(`cannot structure '${fnName}': parallel copy writes '${c.name}' twice (coalescing bug)`);
    }
    dests.add(c.name);
  }
  const pending = copies.map((c) => ({ ...c, reads: exprVars(c.value) }));
  const out: Stmt[] = [];
  while (pending.length) {
    const head = pending[0];
    const readers = pending.filter((b) => b !== head && b.reads.has(head.name));
    if (nameReads !== undefined && readers.length > 0) {
      const plans = readers.map((b) => castsReading(b.value, head.name));
      if (plans.every((p) => p !== null) && nameReads()) {
        readers.forEach((b, j) => {
          const named = new Map<Expr, string>();
          for (const cast of plans[j]!) {
            const t = `t${tmp.n++}`;
            varType.set(t, (cast as Extract<Expr, { k: 'cast' }>).to);
            out.push({ k: 'assign', name: t, value: cast });
            named.set(cast, t);
          }
          b.value = replaceNodes(b.value, named);
          b.reads = exprVars(b.value);
        });
        pending.shift();
        out.push({ k: 'assign', name: head.name, value: head.value });
        continue;
      }
    }
    const i = pending.findIndex((a) => !pending.some((b) => b !== a && b.reads.has(a.name)));
    if (i >= 0) {
      const a = pending.splice(i, 1)[0];
      out.push({ k: 'assign', name: a.name, value: a.value });
      continue;
    }
    // All remaining form a cycle: spill one destination into a temp, rewrite its readers, and
    // RECOMPUTE their read-sets — with stale sets the spilled copy never becomes emittable and
    // the loop mints fresh temps forever.
    const a = pending[0];
    const t = `t${tmp.n++}`;
    varType.set(t, varType.get(a.name)!);
    out.push({ k: 'assign', name: t, value: { k: 'var', name: a.name } });
    for (const b of pending) {
      if (b !== a) {
        b.value = substVar(b.value, a.name, t);
        b.reads = exprVars(b.value);
      }
    }
  }
  return out;
}
