// asmlift structurer — the ANALYSIS phase. Pure derivation over the lifted fn — nothing here
// mutates the IR or depends on naming/emission state:
//   • use-site registry — every use of a value, POSITIONED (op + block + index);
//   • per-block SSA value liveness (backward dataflow) — consumed by structure.ts and
//     structure/namecoalesce.ts;
//   • the effect-ordering model — which defs must MATERIALIZE as named temps at their own
//     program position instead of inlining at their use (calls/loads for effect order, plus
//     the pure defs the homing rules claim);
//   • the HOMING-VARIATION ENUMERATION GATES — one export per structure variation, each answering
//     "does this function hold a value the variation would home at all" so rank.ts can skip a
//     variation whose candidate would only duplicate the default. Each mirrors its variation's scope in `namePureOp`
//     and states where it DIVERGES from it, in which direction, and what that costs.
//
// `analyze` runs stages — `analysisStages` wires `indexUses`, `edgeArgUses`, `makeRenderModel`,
// `makeInlineReach`, `makeLoopRules` and `homeScopes` — and then the rules over them: `namePureOp`,
// `nameAccess`, `namePreUpdateHelpers`. The fixpoint driver stays in `analyze` because it IS the
// order: reverse program order, the escape phase once every other rule has settled, the render
// caches cleared at the head of each sweep. `MaterializeState.materialize` is shared LIVE with the
// render model, the inline reach and the loop rules: a rule's verdict for one op turns on the names
// the same sweep has already given the ops after it.
import { disjointConstSlots, globalCellOf, mayWriteGlobal } from '../ir/alias';
import {
  Block,
  Fn,
  Op,
  Successor,
  Value,
  defOpMap,
  dominators,
  mergeClasses,
  opShape,
  predecessors,
  successorsOf,
} from '../ir/core';
import { counted, effectful, orderSensitive, placedAt, reevalUnsafe } from '../ir/discipline';
import { MEM_BASE_OPS, opSig } from '../ir/opcodes';

export interface UseSite {
  blk: Block;
  idx: number;
  op: Op;
}

/** Is the op's own value an ADDRESS — a pointer or array whose standalone rendering must carry a
 *  cast? Homed, `add(p, 8)` renders `(u16 *)(gPtr + 8)`: the cast lands outside the sum, so a byte
 *  offset becomes element arithmetic and the address moves. The VALUE-side counterpart of
 *  `coneHoldsAddr`, which is a different question rather than a weaker one — that walk crosses
 *  reads, so a rule whose clientele IS values over a load cannot ask it, and a pointer loaded from
 *  memory has no gaddr of its own for it to find. Each caller's refusal says which half it buys. */
function rendersAsAddress(op: Op): boolean {
  const t = op.results[0]?.type;
  return t?.kind === 'ptr' || t?.kind === 'array';
}

/** Values C evaluates only under a `&&`/`||`: the SECOND operand of every `logic_and`/`logic_or`
 *  and its transitive operand cone. raise/shortcircuit.ts lifts that cone into the block ABOVE the
 *  branch on the contract that the structurer inlines it back under C's own short circuit, so the
 *  def block of anything in it is a FOLD ARTIFACT — a rule that names one of these values there
 *  emits it above the guard the source wrote (`p != 0 && *p != 0` becoming `v0 = *p;` above its own
 *  null check). Asked by the def-block placement rule and by the merge-feed-home scope; the
 *  guarded-call rule asks the same set for the opposite answer, since a counted op is
 *  `speculationUnsafe` and so was never folded into the cone in the first place — and
 *  structure.ts asks it for a read placed only as structuring starts, which a fold saw as plain. */
export function shortCircuitGuardedValues(fn: Fn, defOf: Map<Value, Op>): Set<Value> {
  const guarded = new Set<Value>();
  const work: Value[] = [];
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      const rhs = op.opcode === 'logic_and' || op.opcode === 'logic_or' ? op.operands[1] : undefined;
      if (rhs !== undefined) {
        work.push(rhs);
      }
    }
  }
  while (work.length) {
    const v = work.pop()!;
    if (!guarded.has(v)) {
      guarded.add(v);
      work.push(...(defOf.get(v)?.operands ?? []));
    }
  }
  return guarded;
}

/** Any gaddr/laddr in the op's operand cone (the op included). Rendered standalone, an address
 *  computation over one loses the memAccess's inline byte-stride cast — the value changes, so a
 *  homing rule asking this refuses the cone (the cast-aware machinery in l3/basecse.ts,
 *  scopebase.ts and nearbase.ts serves those bases instead). The walk deliberately crosses loads —
 *  a gaddr reachable only through a load's address keeps its cast at that load's own deref, so
 *  over-refusal there costs a candidate, never soundness. That over-refusal is why the
 *  derived-read-home variation asks its own pair instead (an address in the cone OUTSIDE a read, plus
 *  `rendersAsAddress` on the value): reads over named globals are its whole clientele. */
function coneHoldsAddr(op0: Op, defOf: Map<Value, Op>): boolean {
  const seen = new Set<Value>();
  const cone = [op0];
  while (cone.length) {
    const d = cone.pop()!;
    if (d.opcode === 'gaddr' || d.opcode === 'laddr') {
      return true;
    }
    for (const x of d.operands) {
      if (!seen.has(x)) {
        seen.add(x);
        const dd = defOf.get(x);
        if (dd) {
          cone.push(dd);
        }
      }
    }
  }
  return false;
}

/** THE ADDRESS-HOME VARIATION'S SCOPE: every value whose MERGE CLASS (ir/core.ts `mergeClasses`) is
 *  used only as the base of memory accesses, and at 2+ of them.
 *
 *  WHY THE CLASS AND NOT THE VALUE. The question the variation asks is about a REGISTER — did the
 *  machine derive one address and dereference it at several sites — and a register that survives a
 *  branch merge is spelled in functional-form SSA as an edge argument plus a block parameter. So a
 *  base each arm derives and the join then reads is N+1 SSA values with one base use apiece, none
 *  of which reaches the 2-access threshold, while the register it describes reaches N+1 of them.
 *  Counting per value also mis-reads the edge itself: the terminator that carries the argument is
 *  a consumer that is not a memory access, so the per-value rule refuses on the very edge that
 *  makes the base shared.
 *
 *  An edge argument is therefore NOT a use that leaves the class — it feeds the parameter beside
 *  it, which `mergeClasses` has already unioned in. Everything else still disqualifies the whole
 *  class: a store's value slot, an `aload` index, arithmetic. The home is justified by the
 *  shared-base reuse alone, as it always was.
 *
 *  `ignoreRet` skips `ret` operands: `analyze` passes its own `returnsVoid` (where a ret operand
 *  is a phantom the use registry already drops), and rank.ts's enumeration gate passes true
 *  unconditionally, because it cannot know — see `hasHomeableSharedAddress`.
 *
 *  Block PARAMETERS are members like any other and can qualify here. Neither caller homes one —
 *  both filter by a DEF — but they must be counted, or the join half of every class is invisible.
 *
 *  IT IS NOT A SUPERSET OF THE PER-VALUE RULE IT REPLACED, and that is the price rather than a
 *  bug: a value whose CLASS MATE escapes is now refused where counting the value alone admitted
 *  it. Measured by running both predicates over every function in the four checkouts — 1487
 *  lifting functions, both symbol-map configurations — the widening admits new values in 25
 *  functions map-less and 8 map-ful, and REMOVES exactly one value from each of four functions
 *  map-less (kleod `sub_0804EB64`, marioparty3 `func_8010E344_25A994_rockin_raceway`,
 *  snowboardkids2 `func_8006FDA0_709A0` and `func_8006FDC8_709C8`), none map-ful. The function-
 *  level ENUMERATION gate is a clean superset over the same corpus, which is why a census taken
 *  at that scope reports no loss; this is the finer one.
 *
 *  NO LOOP-HEADER REFUSAL OF ITS OWN, AND THE REASON IS A GUARD THAT WAS ALREADY THERE. The
 *  scope's plan mandated one — refuse a class reaching a loop-header PARAMETER, because
 *  `structure.ts`'s `carriesPreUpdate` makes a loop variable's name denote different values at
 *  different points. Two things are true and only together do they answer it.
 *
 *  The FIRST is about which classes the widening adds. Of the 25+8 functions above exactly one
 *  carries a class reaching a loop-header parameter (marioparty3
 *  `func_80112508_523648_filesel`, 2 values, map-less), and neither value is one the variation could
 *  materialize; `addr-home.test.ts` pins both halves. A loop-carried pointer INDUCTION is refused
 *  by its own increment, a non-base use of a class member. The loop-header class that does survive
 *  has a back-edge value READ FROM MEMORY, so its only def is a `load` and the enumeration gate
 *  excludes it. So the widening adds no loop-header home, and the planned guard has no inhabitant
 *  among the values it would have been written for.
 *
 *  The SECOND is what stands there whatever the scope rule says, and it is NOT one of those two:
 *  the third scope's own `!multiBlockHeaders.has(b)` seat refusal, which predates this widening
 *  and refuses to materialize AT a multi-block loop header regardless of which class the value is
 *  in. It is load-bearing and measurable: replace that clause with `true` and marioparty3
 *  `func_8010923C_18E46C_cosmic_coaster` stops structuring at all — it throws the
 *  `carriesPreUpdate` StructureError this paragraph is about — while `func_80033910_34510` and
 *  `func_80033970_34570` go from variation-inert to changing their source. So the hazard is real; it is
 *  answered by WHERE a home may sit rather than by WHICH class may have one, which is a refusal
 *  the widening does not touch and the plan's class guard would have restated. Note what that
 *  implies about the enumeration gate: it deliberately
 *  omits the seat refusal (see `hasHomeableSharedAddress`), which is safe only because the seat
 *  refusal is applied HERE, in the scope, on every candidate the gate enumerates. */
export function sharedBaseClasses(fn: Fn, ignoreRet: boolean): Set<Value> {
  const classes = mergeClasses(fn);
  const baseUses = new Map<Value, Set<Op>>();
  const otherUse = new Set<Value>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (ignoreRet && op.opcode === 'ret') {
        continue;
      }
      op.operands.forEach((o, i) => {
        // BASE SLOT ONLY. `store p, p` — the address written as its own data — needs no clause
        // here and had one: the j>0 pass over the SAME operand list puts `p` into `otherUse`
        // regardless, and `otherUse` disqualifies the whole class below, so a base-slot entry for
        // an escaping value can never be read. Measured before removing it: over 1487 lifted
        // corpus functions the shape occurs at 10 sites and the predicate's output is identical
        // with the clause and without it, in both `ignoreRet` senses. What keeps the escape out is
        // therefore the `otherUse` sweep, and that is what `analysis.test.ts` pins — a clause that
        // cannot change an answer is not a guard, it is a claim that one exists.
        if (i === 0 && MEM_BASE_OPS.has(op.opcode)) {
          (baseUses.get(o) ?? baseUses.set(o, new Set()).get(o)!).add(op);
        } else {
          otherUse.add(o);
        }
      });
      for (const s of op.successors) {
        s.args.forEach((a, i) => {
          // Class-internal only up to the parameter list: an argument past the end binds nothing,
          // so `mergeClasses` never unioned it and it escapes like any other use.
          if (i >= s.block.params.length) {
            otherUse.add(a);
          }
        });
      }
    }
  }
  const out = new Set<Value>();
  for (const b of fn.blocks) {
    for (const v of [...b.params, ...b.ops.flatMap((op) => op.results)]) {
      const members = classes.get(v) ?? [v];
      if (members.some((m) => otherUse.has(m))) {
        continue;
      }
      const consumers = new Set<Op>();
      for (const m of members) {
        for (const c of baseUses.get(m) ?? []) {
          consumers.add(c);
        }
      }
      if (consumers.size >= 2) {
        out.add(v);
      }
    }
  }
  return out;
}

/** Is `d` a def one of the homing variations could seat in a local — a def at all, and a PURE
 *  non-memory one that is not a `const`? The three enumeration gates below share this filter and
 *  each then adds its own cone/address/shape refusals.
 *
 *  Named for what it tests rather than for the shape it excludes: a `const` IS a pure non-memory
 *  def, and it is out because a re-derived const is re-materialization — the compiler's own
 *  behaviour — not because it computes anything a home would preserve. */
function isHomeableDef(d: Op | undefined): d is Op {
  return !!d && d.opcode !== 'const' && d.opcode !== 'call' && d.opcode !== 'load' && d.opcode !== 'aload';
}

/** THE READ CONE of a pure def: the `load`/`aload` defs its operand tree stands on. The walk stops
 *  AT a read (a read's own address computation is the read's business, not this walk's) and
 *  REFUSES — null — as soon as the cone holds a `call`, whose re-render would re-execute it, or a
 *  `gaddr`/`laddr`, whose standalone rendering loses the memAccess's inline byte-stride cast.
 *
 *  Both callers gate `load`/`aload`/`call` out of `op0` itself before asking, and neither reads the
 *  order the reads come back in — one takes `length`/`every`, the other builds a `Set`. */
function readCone(op0: Op, defOf: Map<Value, Op>): Op[] | null {
  const reads: Op[] = [];
  const seen = new Set<Value>();
  const cone = [op0];
  while (cone.length) {
    const d = cone.pop()!;
    if (d.opcode === 'load' || d.opcode === 'aload') {
      reads.push(d);
      continue;
    }
    if (d.opcode === 'call' || d.opcode === 'gaddr' || d.opcode === 'laddr') {
      return null;
    }
    for (const x of d.operands) {
      if (!seen.has(x)) {
        seen.add(x);
        const dd = defOf.get(x);
        if (dd) {
          cone.push(dd);
        }
      }
    }
  }
  return reads;
}

/** rank.ts's enumeration gate for the `/addr-home` variation: does the function HAVE a value the
 *  variation would home — a non-const pure def whose merge class is a shared base, with no gaddr/laddr in
 *  its cone? Mirrors the variation's scope rule in `namePureOp` (the same `sharedBaseClasses` call), minus
 *  the loop-header seat refusal (that needs the loop model; a false positive costs one
 *  duplicate-collapsed candidate, never a wrong one).
 *
 *  `ignoreRet` is true here: a `ret` operand may be a void phantom, which `analyze` skips under
 *  `returnsVoid` and this gate cannot know. For a genuinely returned base the variation's own rule
 *  still refuses, costing one duplicate-collapsed candidate — the same trade as the loop-header
 *  divergence. */
export function hasHomeableSharedAddress(fn: Fn): boolean {
  const defOf = defOpMap(fn);
  for (const v of sharedBaseClasses(fn, true)) {
    const d = defOf.get(v);
    if (isHomeableDef(d) && !coneHoldsAddr(d, defOf)) {
      return true;
    }
  }
  return false;
}

/** rank.ts's enumeration gate for the `/expr-home` variation: does the function HAVE a value the
 *  variation would home — a pure non-const def with 2+ distinct consumers, at least one of them inside
 *  a loop the def sits outside, cone-free? Loops here are LAYOUT ranges (a successor at an
 *  equal-or-earlier block position closes one) where the variation's own rule uses the dominator model,
 *  and consumers here come from op operands only, where the rule counts `useSitesOf` and so counts
 *  branch args too — unlike hasHomeableSharedAddress this therefore diverges in BOTH directions. A
 *  false positive costs one duplicate-collapsed candidate. A false negative silently skips the arm:
 *  on IR whose block layout does not follow dominance, which every frontend avoids by laying blocks
 *  out in address order (a natural loop's back edge points backward), and on a value EITHER of
 *  whose two consumers is a branch arg, which the rule would home and this never enumerates. The
 *  second is unwitnessed over the 856-row bench the variation was measured on (#97), and costs a
 *  missing candidate, never a wrong one. */
export function hasLoopSharedPureValue(fn: Fn): boolean {
  const defOf = defOpMap(fn);
  const pos = new Map<Block, number>(fn.blocks.map((b, i) => [b, i]));
  const ranges: [number, number][] = [];
  for (const b of fn.blocks) {
    for (const sx of successorsOf(b)) {
      if (pos.get(sx)! <= pos.get(b)!) {
        ranges.push([pos.get(sx)!, pos.get(b)!]);
      }
    }
  }
  if (ranges.length === 0) {
    return false;
  }
  const consumers = new Map<Value, Set<Op>>();
  const opPos = new Map<Op, number>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      opPos.set(op, pos.get(b)!);
      for (const o of op.operands) {
        (consumers.get(o) ?? consumers.set(o, new Set()).get(o)!).add(op);
      }
    }
  }
  for (const [v, cs] of consumers) {
    const d = defOf.get(v);
    if (!isHomeableDef(d)) {
      continue;
    }
    const dp = opPos.get(d)!;
    if (
      cs.size >= 2 &&
      ranges.some(
        ([lo, hi]) => (dp < lo || dp > hi) && [...cs].some((c) => opPos.get(c)! >= lo && opPos.get(c)! <= hi),
      ) &&
      !coneHoldsAddr(d, defOf)
    ) {
      return true;
    }
  }
  return false;
}

/** rank.ts's enumeration gate for the `/derived-home` variation: does the function HAVE a value the
 *  variation would home — a pure non-const, non-pointer def with 2+ consumers standing on a same-block
 *  memory read that is used nowhere else and reaches it with no write in between, and with no call
 *  or standalone address in the cone? A TRUE here DOUBLES the whole structuring cross for the
 *  function — not one candidate — so every refusal cheap enough to state without the positioned
 *  model is mirrored here; only the loop-header seat stays out.
 *
 *  Diverges in BOTH directions, like `hasLoopSharedPureValue` and unlike `hasHomeableSharedAddress`.
 *  Over: the write scan is straight-line within the one block, where the rule's is cycle-aware, so
 *  a write reaching only around a back edge is invisible here — a false positive costs a doubled
 *  cross whose every candidate the source dedup then collapses. Under: use counting here is by SLOT
 *  over operands and successor args, where `analyze` drops a void function's `ret` operand — so a
 *  read whose second use is a suppressed return is refused here and admitted there, silently
 *  skipping the alternative. That shape is a void function returning the very halfword it read, which no
 *  caller can observe; the variation's clientele reads to compute, not to return. */
export function hasDerivedReadHome(fn: Fn): boolean {
  const defOf = defOpMap(fn);
  const consumers = new Map<Value, Set<Op>>();
  const useSlots = new Map<Value, number>();
  const blockOf = new Map<Op, Block>();
  const idxOf = new Map<Op, number>();
  for (const b of fn.blocks) {
    b.ops.forEach((op, i) => {
      blockOf.set(op, b);
      idxOf.set(op, i);
      const use = (v: Value) => {
        (consumers.get(v) ?? consumers.set(v, new Set()).get(v)!).add(op);
        useSlots.set(v, (useSlots.get(v) ?? 0) + 1);
      };
      for (const o of op.operands) {
        use(o);
      }
      for (const s of op.successors) {
        for (const a of s.args) {
          use(a);
        }
      }
    });
  }
  /** any op that writes memory strictly between two ops of one block — the rule's `memWriteBetween`
   *  over the straight line the same-block requirement already pins */
  const writeBetween = (b: Block, lo: number, hi: number): boolean => b.ops.slice(lo + 1, hi).some(effectful);
  const standsOnRead = (op0: Op): boolean => {
    const reads = readCone(op0, defOf);
    if (reads === null) {
      return false;
    }
    const b = blockOf.get(op0)!;
    return (
      reads.length > 0 &&
      reads.every(
        (r) =>
          blockOf.get(r) === b &&
          (useSlots.get(r.results[0]) ?? 0) === 1 &&
          !writeBetween(b, idxOf.get(r)!, idxOf.get(op0)!),
      )
    );
  };
  for (const [v, cs] of consumers) {
    const d = defOf.get(v);
    if (cs.size >= 2 && isHomeableDef(d) && !rendersAsAddress(d) && standsOnRead(d)) {
      return true;
    }
  }
  return false;
}

/** The `/escape-home` variation's SCOPE, as one definition the variation's rule and its enumeration
 *  gate both read: a `zext`/`sext` with 2+ distinct consumers, none of them in its own block. A
 *  successor ARG counts as a use in the block whose terminator carries it, which is where the edge
 *  copy is emitted, so an edge-fed value is never mistaken for one that escaped.
 *
 *  `ignoreRet` is the one fact the gate cannot know, on the same terms as `sharedBaseClasses`':
 *  `analyze` drops a void function's `ret` operand as a phantom, and a dropped operand moves this
 *  answer in BOTH directions — it can take a value below two consumers, and it can remove the
 *  at-home use that disqualified one. Which is why the gate asks under both readings rather than
 *  picking the one that happens to admit more.
 *
 *  The seat refusal (`multiBlockHeaders`) is NOT here: it needs the loop model, it is a clause of
 *  the rule rather than of the scope, and over-admitting at the gate costs one duplicate-collapsed
 *  candidate. */
export function escapingExtensions(fn: Fn, ignoreRet: boolean): Set<Op> {
  const consumers = new Map<Value, Set<Op>>();
  const blockOf = new Map<Op, Block>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      blockOf.set(op, b);
      if (ignoreRet && op.opcode === 'ret') {
        continue;
      }
      const use = (v: Value) => (consumers.get(v) ?? consumers.set(v, new Set()).get(v)!).add(op);
      for (const o of op.operands) {
        use(o);
      }
      for (const sx of op.successors) {
        for (const a of sx.args) {
          use(a);
        }
      }
    }
  }
  const out = new Set<Op>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.opcode !== 'zext' && op.opcode !== 'sext') {
        continue;
      }
      const cs = consumers.get(op.results[0]);
      if (cs !== undefined && cs.size >= 2 && [...cs].every((c) => blockOf.get(c) !== b)) {
        out.add(op);
      }
    }
  }
  return out;
}

/** rank.ts's enumeration gate for `/escape-home`: does the function HAVE a value the variation
 *  would home? It RUNS the scope rather than restating it — see `escapingExtensions` for the one
 *  divergence left, and `sharedBaseClasses` for the shape this follows. */
export function hasEscapingExtension(fn: Fn): boolean {
  return escapingExtensions(fn, false).size > 0 || escapingExtensions(fn, true).size > 0;
}

interface NaturalLoop {
  header: Block;
  latch: Block;
  body: Set<Block>;
}

/** Natural loops: a back edge is `latch → header` with the header dominating the latch, and the
 *  body is the backward closure from the latch. Shared by the rules inside `analyze` and by the
 *  `/merge-home` gate below, so the two cannot disagree about what "inside a loop" means. */
function naturalLoops(fn: Fn, dom: Map<Block, Set<Block>>, predsOf: Map<Block, Block[]>): NaturalLoop[] {
  const loops: NaturalLoop[] = [];
  for (const latch of fn.blocks) {
    for (const header of successorsOf(latch)) {
      if (!dom.get(latch)?.has(header)) {
        continue;
      }
      const body = new Set<Block>([header]);
      const work = [latch];
      while (work.length) {
        const x = work.pop()!;
        if (!body.has(x)) {
          body.add(x);
          work.push(...(predsOf.get(x) ?? []));
        }
      }
      loops.push({ header, latch, body });
    }
  }
  return loops;
}

/** THE MERGE-FEED-HOME variation's scope (rank.ts `/merge-home`, AnalyzeOptions.homeMergeFeeds): the
 *  pure defs it materializes.
 *
 *  A merge parameter whose incoming edges render ONE value's expression twice or more is a value
 *  the source computed once and the copy machinery then sank into every arm that reads it — above
 *  the branch (`s32 m = (b & 1) ? 0x400 : 0;` becomes the whole `neg/orr/asr #31/and` chain in each
 *  arm, which agbcc if-converts per arm instead of holding the value in a register across the
 *  branch), or as a default set inside one arm and then overridden by a read-modify-write of itself
 *  (`v = K1; if (c) v |= K2;`). Homed at the def, it renders once and the arms read the name.
 *
 *  Neither the value's use count nor its multi-render alone is the evidence: the sibling scopes'
 *  clientele (a value re-derived at two ordinary uses) is a value the compiler DOES re-materialize
 *  for free. What a merge slot adds is that the two renders are mutually exclusive ARMS of one
 *  branch. Which side the source spelled is still not derivable (nothing stops a source from
 *  writing the expression twice), so this is a differ-refereed candidate variation, never a default.
 *
 *  Refusals:
 *    • a value whose cone holds a gaddr/laddr (`coneHoldsAddr`) — rendered standalone an `&g + i`
 *      loses the memAccess's inline byte-stride cast, the same soundness half the sibling scopes
 *      state.
 *    • a value that is ITSELF an address (`rendersAsAddress`). A SCOPE boundary rather than that
 *      same hazard: what it adds over `coneHoldsAddr` is the pointers with no gaddr/laddr anywhere
 *      in their cone — derived from, or loaded from, a pointer param — and there the backend does
 *      re-derive the byte cast (`v0 = (u8 *)*a1 + 6;` then `v0 = (u8 *)v0 + 2;`). Address-shaped
 *      bases belong to the cast-aware machinery in l3/basecse.ts, scopebase.ts and nearbase.ts;
 *      this variation does not offer a second spelling of them.
 *    • an op whose answer depends on WHERE it runs, or that can TRAP — `reevalUnsafe`, read
 *      from the registry rather than re-listed. Both halves carry: for a read WHERE it happens is
 *      the read rules' question, and a homed divide becomes an unconditional statement at a def
 *      block raise/shortcircuit.ts may have made, on paths C's own `&&` would have re-guarded —
 *      the gap ir/discipline.ts books against `speculationUnsafe`.
 *    • an `undef` — the variation's premise is a value the source COMPUTED once, and an
 *      uninitialised register was never computed at all: homed, it spells `v0 = uninit_r5;`,
 *      a copy of a value nothing wrote, which no asm can have.
 *    • a value in a `&&`/`||`'s guarded cone WHOSE CONE HOLDS a re-evaluation-unsafe op —
 *      raise/shortcircuit.ts put that cone above the branch on the contract that the structurer
 *      inlines it back under C's own short circuit, so its def block is a FOLD ARTIFACT rather than
 *      the block the asm computed in. Naming it there emits `v0 = *p | 1;` above `p != 0`, and
 *      `v0 = a2 / a0 | 1;` above the `a0 != 0` the source divided under — the trap half is the one
 *      that turns a re-spelling into a fault. Narrowed to that cone deliberately: a PURE guarded
 *      value re-spelled above the connective computes the same thing on the same paths, and
 *      refusing it outright costs `synthetic:modpow2:ido7.1` 4 → 6 for no soundness gain.
 *    • a def block or a join INSIDE A LOOP. A loop-carried merge parameter's "definition above the
 *      branch" is the loop's entry initializer, whose placement `/defsite/loop-entry` already
 *      decides; homing it here would answer the same question a second time, from a rule that
 *      cannot see the loop's kept guard. What it buys is fan on loop-shaped functions: klonoa's
 *      LoadBGTilemapData (89 blocks, 25 joins with params) is refused by this clause and no other,
 *      and lifting it takes that function's map-less enumeration 75264 → 150528 candidates,
 *      102s → 207s. A null there is this refusal, not an absent idiom. An edge LEAVING a loop is
 *      not refused: with the def and the join both outside, `v = b + 1; for (..) if (..) { v |= 4;
 *      break; }` is still one def.
 *  The `namePureOp` scope adds nothing to this list — the whole predicate is here, so the variation's
 *  enumeration gate can run it rather than approximate it. */
function mergeFeedHomes(
  fn: Fn,
  dom: Map<Block, Set<Block>>,
  defOf: Map<Value, Op>,
  inLoop: Set<Block>,
  aboveOnly: boolean,
): Set<Op> {
  // Every block's incoming COPY SITES — the places its edge assignments render, each once. Neither
  // the predecessor list nor the raw edge list: `predecessors` (ir/core.ts) lists a block once per
  // successor EDGE, so walking it against that block's own successors visits a join two of one
  // block's edges reach k² times, and a value carried on ONE of them then tallies 2.
  //
  // The shape to follow is structure.ts's Regime B: it groups the `switch_br`'s CASE slots by
  // target block (two naming one block are ONE arm carrying both `case` labels, args required to
  // agree), then emits the DEFAULT edge as an entry of its own with its own copies — so a block a
  // case slot and the default both name renders them TWICE. A `cond_br`'s two arms each emit their
  // own even when both name the join. Over-counting a site costs a candidate that homes a value
  // rendered once, which loses on score; under-counting costs the candidate outright.
  const copySitesOf = new Map<Block, Successor[]>();
  const addSite = (sx: Successor): void => {
    const at = copySitesOf.get(sx.block);
    if (at) {
      at.push(sx);
    } else {
      copySitesOf.set(sx.block, [sx]);
    }
  };
  for (const b of fn.blocks) {
    const term = b.ops[b.ops.length - 1];
    const succ = term?.successors ?? [];
    if (term?.opcode === 'switch_br' && succ.length > 0) {
      const seen = new Set<Block>();
      for (const sx of succ.slice(0, -1)) {
        if (!seen.has(sx.block)) {
          seen.add(sx.block);
          addSite(sx);
        }
      }
      addSite(succ[succ.length - 1]!);
    } else {
      for (const sx of succ) {
        addSite(sx);
      }
    }
  }
  const joins = fn.blocks.filter(
    (m) => m.params.length > 0 && (copySitesOf.get(m)?.length ?? 0) >= 2 && !inLoop.has(m),
  );
  if (joins.length === 0) {
    return new Set<Op>();
  }
  const blockOf = new Map<Op, Block>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      blockOf.set(op, b);
    }
  }
  // Every value an edge ARGUMENT renders — the argument itself plus its inlined operand cone,
  // memoized per value so one walk serves every slot. The walk stops DESCENDING at an
  // order-sensitive def: under a call or a memory read the value renders at that op's own position,
  // never at this edge. It crosses a trapping divide, which renders inline at the copy site with its
  // operands. `analyze` names some divides at their def (the helper clause, the pre-update exit
  // rule), after this walk, so their operands still count as rendered here: an extra render, which
  // costs a candidate that homes a value rendered once. The stopping op is still
  // recorded, so a membership test over the cone sees it.
  const coneCache = new Map<Value, Set<Value>>();
  const coneOf = (root: Value): Set<Value> => {
    const hit = coneCache.get(root);
    if (hit) {
      return hit;
    }
    const acc = new Set<Value>();
    const stack = [root];
    while (stack.length) {
      const x = stack.pop()!;
      if (acc.has(x)) {
        continue;
      }
      acc.add(x);
      const memo = coneCache.get(x);
      if (memo) {
        for (const y of memo) {
          acc.add(y);
        }
        continue;
      }
      const d = defOf.get(x);
      if (d && !orderSensitive(d)) {
        stack.push(...d.operands);
      }
    }
    coneCache.set(root, acc);
    return acc;
  };
  const scGuarded = shortCircuitGuardedValues(fn, defOf);
  /** Does anything in the value's cone answer differently, or trap, at another program point? The
   *  cone renders INSIDE the home, so both halves move with it — a read answers whichever stores
   *  ran before it, and a divide that only ever ran under a guard divides by zero above it. */
  const coneHoldsReevalUnsafe = (v: Value): boolean =>
    [...coneOf(v)].some((x) => {
      const d = defOf.get(x);
      return d !== undefined && reevalUnsafe(d);
    });
  /** may this op's result be materialized at its def — and is this variation the one to do it? */
  const eligible = (op: Op): boolean => {
    const v = op.results[0];
    return (
      v !== undefined &&
      !reevalUnsafe(op) &&
      op.opcode !== 'undef' &&
      !(scGuarded.has(v) && coneHoldsReevalUnsafe(v)) &&
      !rendersAsAddress(op) &&
      !coneHoldsAddr(op, defOf)
    );
  };
  const out = new Set<Op>();
  for (const m of joins) {
    for (let i = 0; i < m.params.length; i++) {
      const tally = new Map<Value, number>();
      const carried = new Set<Value>();
      for (const sx of copySitesOf.get(m)!) {
        const a = sx.args[i];
        if (a === undefined) {
          continue;
        }
        carried.add(a);
        for (const v of coneOf(a)) {
          tally.set(v, (tally.get(v) ?? 0) + 1);
        }
      }
      // The slot's feeders: rendered from 2+ of its edges, CARRIED unchanged by at least one of
      // them, by a def outside a loop.
      //
      // Both counts carry a different half of the evidence. The 2+ renders are the duplication;
      // what the carried edge adds is that the value IS the merge variable on some path — the
      // register the compiler had to reserve across the branch either way, so the sunk spelling is
      // strictly more work than the asm shows. Without it the scope reaches every shared
      // SUBEXPRESSION of two arms, which agbcc computes per arm — `armkeep` is the row that prices
      // that class, and `subexpr` the fixture that holds the line (armkeep's own arms share only a
      // block PARAMETER, which has no def op to home, so the row never reaches this clause).
      //
      // The def need NOT dominate the join. Every edge that renders it is dominated by it (SSA),
      // so the home is in scope at each render, and a non-dominating def is a shape the source
      // writes: a default set inside one arm and then overridden by a read-modify-write of itself
      // (`case 0: v = 0x80 << 3; if (b == 2) v |= 0x80 << 4; break;`), where the join's other
      // arms assign their own value and never run the def. agbcc keeps both constants and the
      // `orr` there and mwcc keeps `li; ori`, so the per-edge `v = K1 | K2` / `v = K1` is a
      // different object (sa3:sub_804D360, synthetic `rmwnest` and `rmwcase`).
      //
      // `aboveOnly` (the `/merge-above` restriction) keeps the dominating defs alone. The flag is
      // one candidate, so a function holding both kinds would otherwise lose the spelling that homes
      // the value above the branch and leaves the arm default per edge (`pokeemerald:GetMoveTarget`).
      const feeders: Op[] = [];
      for (const [v, n] of tally) {
        const d = n >= 2 && carried.has(v) ? defOf.get(v) : undefined;
        const b = d ? blockOf.get(d) : undefined;
        if (d && b && b !== m && !inLoop.has(b) && (!aboveOnly || dom.get(m)!.has(b)) && eligible(d)) {
          feeders.push(d);
        }
      }
      // Only the MAXIMAL ones. Where a slot has enough edges for two of its arguments to qualify
      // and one sits inside the other's cone, homing both spells `v0 = a1 & 1; v1 = v0 | 8;` where
      // the source spelled one expression. The inner one renders INSIDE the outer's home, so its
      // own is redundant; a feeder that is not covered stays, which is what keeps a second slot's
      // smaller feeder its home.
      const covered = new Set<Value>();
      for (const d of feeders) {
        for (const v of coneOf(d.results[0])) {
          if (v !== d.results[0]) {
            covered.add(v);
          }
        }
      }
      for (const d of feeders) {
        if (!covered.has(d.results[0])) {
          out.add(d);
        }
      }
    }
  }
  return out;
}

/** rank.ts's enumeration gate for the `/merge-home` variation: does the function HAVE a value the
 *  variation would home? The scope itself rather than a restatement of it, so the gate and the rule cannot
 *  drift apart — admitting still says only that the rule fires, not that the tree changes. */
export function hasMergeFeedHome(fn: Fn): boolean {
  const dom = dominators(fn);
  const predsOf = predecessors(fn);
  const inLoop = new Set(naturalLoops(fn, dom, predsOf).flatMap((L) => [...L.body]));
  return mergeFeedHomes(fn, dom, defOpMap(fn), inLoop, false).size > 0;
}

/** rank.ts's enumeration gate for the `/merge-above` restriction of `/merge-home`: does keeping the
 *  dominating feeders alone home a set that is neither empty (the default's tree) nor the whole
 *  scope (`/merge-home`'s own tree)? Only a function holding both a value computed above a branch
 *  and a default set inside an arm passes. */
export function hasMergeFeedHomeAbove(fn: Fn): boolean {
  const dom = dominators(fn);
  const predsOf = predecessors(fn);
  const inLoop = new Set(naturalLoops(fn, dom, predsOf).flatMap((L) => [...L.body]));
  const defOf = defOpMap(fn);
  const above = mergeFeedHomes(fn, dom, defOf, inLoop, true);
  if (above.size === 0) {
    return false;
  }
  const all = mergeFeedHomes(fn, dom, defOf, inLoop, false);
  return all.size !== above.size || [...all].some((op) => !above.has(op));
}

export interface StructureAnalysis {
  /** every positioned use of a value; a value absent here is dead */
  useSitesOf: Map<Value, UseSite[]>;
  opIndex: Map<Op, number>;
  opBlock: Map<Op, Block>;
  /** SSA values live at each block's entry */
  liveIn: Map<Block, Set<Value>>;
  /** defs that must emit as named temps at their own position — calls/loads for effect order,
   *  plus the pure defs the homing rules claim */
  materialize: Set<Op>;
  /** the members of `materialize` that name a pre-update read: the escape rule's
   *  (`escapesAheadOfUpdate`), and a helper op or exit divide named over one */
  preUpdateHomes: Set<Op>;
  /** cached forward reachability (successors-transitive, excluding the start block itself) */
  reachFrom: (b: Block) => Set<Block>;
  /** the blocks `from` reaches without passing through `avoid` (`makeReach`) */
  reachAvoiding: (from: Block, avoid: Block) => Set<Block>;
  /** where a value's expression ultimately renders — the anchored consumer it inlines into,
   *  transitively; null = several places / unresolvable (callers treat conservatively) */
  emitPos: (op: Op) => { blk: Block; idx: number } | null;
  /** may an op `isWrite` accepts execute between `def` and a statement at `render`, on any
   *  def-avoiding path — the fold-ordering gate (see `makeMemWriteBetween`) */
  memWriteBetween: (def: Op, render: { blk: Block; idx: number }, isWrite: (x: Op) => boolean) => boolean;
}

export interface AnalyzeOptions {
  /** the fn's def map (`defOpMap`) — the structurer already holds one, so it is passed rather than
   *  rebuilt. Absent ⇒ the global-aware alias rule below cannot resolve anything and every write
   *  bars, exactly as before it existed. */
  defs?: Map<Value, Op>;
  /** Dominator sets, when the caller already holds them (structure() does) — consumed by the
   *  live-across-a-loop rule's back-edge detection. Absent ⇒ that rule stands down. */
  dom?: Map<Block, Set<Block>>;
  /** THE value-home variation (rank.ts `/reread-globals`). A read of a named global is barred from
   *  rendering at its use by any write in between — even a store to an unrelated global, which
   *  cannot possibly change what it sees. That over-conservatism is what invents the locals the
   *  round-5 dogfood measured as its highest-cost defect ("hoists what agbcc re-reads"):
   *
   *      gA = v; gB = v;   with `s32 v = gValue;`   where the source said `gA = gValue; gB = gValue;`
   *
   *  With this on, the barrier scan for a load whose address resolves to a named global uses THE
   *  shared disjointness query (ir/alias.ts) instead of "any write at all". Materializing a
   *  global's READ is always sound (the deref and its cast render at the def's position — contrast
   *  homeSharedAddresses below, where the materialized value is an address and soundness is
   *  scoped), so today's spelling is never wrong — only sometimes not the one the compiler was
   *  given.
   *  Which side matches is genuinely per-function (the same dogfood watched agbcc go both ways
   *  inside ONE function), so this is a differ-refereed candidate variation, never a default.
   *
   *  SCOPE, since `readsStayWhereWritten` below now answers the same question — read once and
   *  reuse, or read per use — with the opposite default: this variation owns renders in the read's OWN
   *  block, where nothing about placement is in evidence and both spellings really do compile.
   *  A read whose every render sits in a STRICTLY DOMINATED block is the default's, and on a
   *  target that declares it the variation cannot produce the re-read spelling there (the rule
   *  materializes first). That is a pre-emption, not a conflict: a per-arm source read compiles to
   *  a per-arm load on that compiler, so the sunk spelling is one it did not emit from this asm. */
  rereadGlobals?: boolean;
  /** The in-place-join variation (rank.ts `/inplace`). A load whose result is a `cond_br` successor
   *  ARG feeds a merge: rendered inline it has no name, so the merge param mints a fresh variable
   *  and BOTH arms must assign it. Materialized, the naming walk can home the merge in the load's
   *  own variable, the identity arm elides, and the `if` renders one-sided — `v = *p; if (v > 31)
   *  v = 32;` — which is also what reuses the load's register when recompiled. Whether the source
   *  spelled the temp or the overwrite is not derivable from the asm, so this is a differ-refereed
   *  candidate variation, never a default. Plain `br` args (loop-carried values) are out of scope:
   *  their homes are the loop-param machinery's question. */
  materializeJoinFeeds?: boolean;
  /** The address-home variation (rank.ts `/addr-home`). A pure computed address the asm derived ONCE
   *  and dereferenced at 2+ sites renders, by default, re-derived at each use — and the loads
   *  through it re-read per use — where the original source may have spelled a pointer local plus
   *  scalar temps (`u8 *entry = (u8 *)((a0 << 2) + base); type = entry[1]; idx = entry[0];`).
   *  The two spellings are codegen-visible (the re-derive folds each deref offset into its OWN
   *  pool literal; the home shares one base register across `[rN, #k]` accesses) and which one
   *  the source used is not derivable from asm, so this is a differ-refereed candidate variation,
   *  never a default. With it on: a non-const pure value whose MERGE CLASS is consumed ONLY as
   *  the base operand of 2+ memory accesses materializes (`sharedBaseClasses` — the class is what
   *  makes a base the arms derive and the join dereferences one register rather than three
   *  single-use values), and so does a multi-render `load` through such a base.
   *  Both rules only ADD materialization, which preserves semantics FOR THE VALUES THE SCOPE
   *  ADMITS — the gaddr/laddr cone refusal is the soundness half of that claim (rendered
   *  standalone, an address cone's value changes: the byte-stride cast lives at the use — see
   *  coneHoldsAddr; those bases stay with l3/basecse.ts, scopebase.ts and nearbase.ts), and the
   *  multi-block-loop-header seat refusal is the decline-avoidance half (same as
   *  liveAcrossLoop's). An L3 respell variation could not host this one: by structuring's end the loads
   *  have already rendered per-use inside separate arms, and only this phase's positioned
   *  memory model can merge them into pre-branch temps. */
  homeSharedAddresses?: boolean;
  /** The loop-expression-home variation (rank.ts `/expr-home`). A pure computed value defined outside
   *  a loop and consumed by 2+ distinct ops, at least one of them inside that loop, is one the
   *  compiler holds in a (callee-saved) register across the iterations — it never re-derives per
   *  use in a loop —
   *  where the default renders it re-derived at each use; the source may have spelled a typed
   *  local (`u32 size = 16 << t;` driving a loop bound, a product and a shift). The home's
   *  declared type is the IR value's recovered type, so a u32 value's compares stay unsigned
   *  through the local. Straight-line multi-use values stay OUT (the small-constant class the
   *  const-across-call scope's note records); shared memory-access bases are `/addr-home`'s.
   *  Same refusals as that variation: gaddr/laddr cones and multi-block-loop-header seats. Adding
   *  materialization preserves semantics for the admitted values, exactly as above. */
  homeLoopExprs?: boolean;
  /** The derived-read-home variation (rank.ts `/derived-home`). A memory read whose value is not used
   *  directly but through a pure computation with 2+ consumers puts the home on the WRONG node:
   *  the read materializes (its consumer resolves no single render position) and the computation
   *  then re-derives from that local at every use, where the asm computed it ONCE — the read's
   *  register died at the computation and the DERIVED value is what a register carried on
   *  (`eor r1,r1,r0` keeps `0x3FF ^ REG_KEYINPUT`, never the raw halfword). With this on, a pure
   *  non-const value with 2+ consumers whose operand cone bottoms out at a memory read
   *  materializes instead; the read then renders exactly once, inside the home.
   *
   *  A differ-refereed variation, not a fix: agbcc CSEs a re-derived expression back to one
   *  instruction often enough that both spellings do compile, and which one the source spelled is
   *  not derivable. What the cone's read supplies is the evidence the straight-line case otherwise
   *  lacks — `/expr-home` takes a loop as proof the value stayed in a register, and a
   *  freely-re-derivable value (the small-constant class) has no such proof at all, but a value
   *  standing on a read the source could not repeat is one the asm computed from a single access.
   *
   *  Refusals, all of them about the ONE access the home must reproduce. A cone read used anywhere
   *  but the cone (its second use resolves a second render position, so the read would render
   *  twice). A cone read outside this value's own block, barred from it by a write, or barred by a
   *  read outside the cone (moving the access across a branch, into a loop, or past another access
   *  changes which paths read, how often, and in what order). A cone crossing a `call` (homing
   *  would move a side effect). A standalone gaddr/laddr in the cone, or a value that is ITSELF an
   *  address (rendered standalone the byte-stride cast lands outside the sum — see
   *  `rendersAsAddress`). And the multi-block-loop-header seat the sibling variations refuse. */
  homeDerivedReads?: boolean;
  /** Name a float product a float add or subtract reads, so a contracting compiler cannot fuse the
   *  two (StructureOptions.contractsFloatProducts). */
  contractsFloatProducts?: boolean;
  /** The merge-feed-home variation (rank.ts `/merge-home`). A pure value one join's incoming edges
   *  render into the SAME parameter slot from 2+ places materializes at its def: the copy machinery
   *  has no name to reference, so the default re-derives the whole expression per arm
   *  (`m = (-(b & 1) | b & 1) >> 31 & 0x400;` in both) and agbcc if-converts each copy. The scope
   *  and every refusal it states are `mergeFeedHomes` above, which the enumeration gate also runs. */
  homeMergeFeeds?: boolean;
  /** Under `homeMergeFeeds`, home only the feeders whose def dominates their join — the value the
   *  source computed above the branch — and leave a default set inside an arm per edge (rank.ts
   *  `/merge-above`, enumerated only beside `/merge-home`). */
  homeMergeFeedsAboveOnly?: boolean;
  /** The escaping-extension-home variation (rank.ts `/escape-home`). A `zext`/`sext` with 2+ distinct
   *  consumers, none of them in its own block, renders by default re-evaluated at every consumer —
   *  `(u16)v` spelled once per use — where the asm narrowed once into a register and every later
   *  block read that register. Materialized, the truncation is a local computed at the def, which
   *  is where the asm computed it.
   *
   *  The MIRROR of `/expr-home`, which wants a def OUTSIDE a loop with a consumer inside: here every
   *  consumer is outside the def's block, and neither scope reaches the other's shape. Straight-line
   *  values whose def block also consumes them stay with the siblings — a consumer beside the def is
   *  what says the compiler could re-derive there. What is left reaches six corpus rows over two
   *  toolchains, which `bench diff`'s FAN section names, plus the synthetic row that pins it.
   *
   *  A THIRD SPELLING of the shape `raise/narrowlocal.ts` tabulates. That pass reads one extension
   *  over raw in-edges and picks between `u16 v` and `s32 v` + `(u16)v` off branch-shape evidence;
   *  this one leaves the width alone and gives the truncation a name where it happened. They do not
   *  overlap — narrowlocal judges a block PARAMETER, this an extension's result — and they are
   *  neighbours rather than alternatives.
   *
   *  A differ-refereed variation, never a default: `pokeemerald:AcroBikeHandleInputTurning` is a
   *  MATCH inside this scope, so forced on the spelling would be REPLACED across the fan rather than
   *  added to it. Adding materialization preserves semantics for the admitted values — an extension's
   *  own result is never an address, so `rendersAsAddress` has nothing to refuse here — and the
   *  multi-block-loop-header seat refusal is the same decline-avoidance the siblings make. */
  homeEscapingExtensions?: boolean;
  /** DEF-BLOCK PLACEMENT for memory reads — WHERE the read happens, not where the value lives.
   *  The sibling of the homing variations above: there the question is which register or offset holds a
   *  value, here which BLOCK performs the read. A read whose every render sits in a block its own
   *  block STRICTLY DOMINATES has no rule at all above — those variations want 2+ consumers or a shared
   *  base — so it sinks and each arm re-reads it: a second load either way, plus a second pool
   *  literal when the address folded to a constant.
   *
   *  A compiler behavior (TargetDescription.compilerBehaviors `readsStayWhereWritten`), not
   *  a differ-refereed variation, and that distinction is the argument: a variation exists where the asm
   *  UNDERDETERMINES the source, some pass having collapsed two spellings onto one output
   *  (`/signed-cmp`'s non-negativity proof is the type case). Where the compiler emits a read in the
   *  block the source spelled it in, re-spelling it at the block the asm read in reproduces that
   *  asm while the sunk spelling is one it emits only for a source that read per arm — nothing for
   *  the differ to referee, and the extra candidate is pure cost. Which compilers may declare
   *  that, and on what evidence, is at the target field; absent ⇒ the rule stands down entirely.
   *
   *  Materializing is the conservative DIRECTION — back to the read's own def position, never
   *  forward past a write — so it adds no barrier scan; SINKING is what needs one (the
   *  multi-render rule below) and that scan stays. It is NOT sound by construction: the def block
   *  is the asm's read block only while nothing moved the def and a branch really does lie
   *  between, which is what the refusals are for. Getting that wrong emits a read on a path the
   *  asm never ran it on.
   *
   *  Five refusals:
   *    • a multi-block loop HEADER, whose test-at-top condition seats no temp — `multiBlockHeaders`
   *    • a FALL-THROUGH between def and render, where the dominance is the frontend's
   *      block-per-label and no branch separates them — `fallThroughSeam`
   *    • a loop PREHEADER of the loop the renders are in, where loop invariant motion parks a read
   *      the source wrote in the BODY — `preheaderOfRenderLoop`
   *    • a read C evaluates only under a `&&`/`||`, whose def block raise/shortcircuit.ts made —
   *      `shortCircuitGuarded`
   *    • a read that IS a block parameter's incoming copy, where the seat manufactures a copy the
   *      compiler never emitted — `onlyFeedsBlockParams` */
  readsStayWhereWritten?: boolean;
}

/** THE def-block placement rule's loop refusal: is `b` a PREHEADER of some loop whose body holds
 *  one of the render blocks — outside the body, and a predecessor of the header?
 *
 *  Loop invariant motion (loop.c, which agbcc does compile and run at -O2) is the pass whose
 *  landing spot the source could not have spelled: it parks the read BELOW the loop guard, where
 *  a read the source wrote above the loop sits above it. Compiled,
 *  `for (i=0;i<n;i++) t += gK*i;` emits `mov r2,#0 / cmp r2,r3 / bge .L4 / ldr r0,.L8 /
 *  ldr r4,[r0]` — guard first, read after — while hoisting `gK` into a local above the loop by
 *  hand puts both `ldr`s ahead of the guard. So a read in the preheader is evidence of a read in
 *  the BODY, and inferring def-block placement there spells the one source the asm rules out.
 *  (With an aliasing store in the loop agbcc hoists only the address constant and leaves the
 *  `ldr` in the body — same conclusion, weaker premise.)
 *
 *  Narrow on purpose: a loop merely lying between def and render is not this shape. */
function preheaderOfRenderLoop(
  loopBodies: readonly { header: Block; body: Set<Block> }[],
  b: Block,
  renders: readonly Block[],
): boolean {
  return loopBodies.some(
    (L) => !L.body.has(b) && successorsOf(b).includes(L.header) && renders.some((x) => L.body.has(x)),
  );
}

/** THE def-block placement rule's seam refusal: does a FALL-THROUGH alone put a render below
 *  `b` — a chain of unconditional `br` edges, each into a block whose only predecessor is the
 *  one before it?
 *
 *  The frontends start a block at every LABEL, so a label nothing branches to cuts one straight
 *  line of asm in two and the upper half dominates the lower with no control flow between. The
 *  rule's premise is that the compiler will not move a read ACROSS a branch, which says nothing
 *  there — while WITHIN a straight line agbcc picks the order itself. Compiled, klonoa's
 *  StreamCmd_SetMusicParams (a stray `sub_0804E9AC:` between its last `ldrh r2,[r4]` and the
 *  `bl` consuming it) assembles byte-identical to its object from the inlined read and four
 *  bytes off from the named one, which swaps that `ldrh` with the `ldr r0,pool` beside it. Of
 *  the rule's 20 firings over the 464 klonoa agbcc functions, 13 were across such a seam. */
function fallThroughSeam(predsOf: Map<Block, Block[]>, b: Block, renders: readonly Block[]): boolean {
  const seen = new Set<Block>([b]);
  for (let cur = b; ;) {
    const t = cur.ops[cur.ops.length - 1];
    if (t?.opcode !== 'br') {
      return false;
    }
    const next = t.successors[0].block;
    if (predsOf.get(next)!.length !== 1 || seen.has(next)) {
      return false;
    }
    if (renders.includes(next)) {
      return true;
    }
    seen.add(next);
    cur = next;
  }
}

/** THE def→render path discipline. May an op `isWrite` accepts execute between `def` and a
 *  statement at `render`, on any def-avoiding path? The def block's tail, the render block's head,
 *  and every between-block on a path; a path re-crossing the def is the NEXT dynamic instance and
 *  does not count. Path-based on purpose: `fn.blocks` is ADDRESS order, so a linear-position scan
 *  misses a block laid out after the render that executes between def and render on the taken path
 *  (an audit round broke exactly that way). */
function makeMemWriteBetween(deps: {
  opBlock: Map<Op, Block>;
  opIndex: Map<Op, number>;
  reachAvoiding: (from: Block, avoid: Block) => Set<Block>;
}): (def: Op, render: { blk: Block; idx: number }, isWrite: (x: Op) => boolean) => boolean {
  const { opBlock, opIndex, reachAvoiding } = deps;
  return (def: Op, render: { blk: Block; idx: number }, isWrite: (x: Op) => boolean): boolean => {
    const b = opBlock.get(def)!;
    const oi = opIndex.get(def)!;
    const wDirty = (list: Op[], from: number, to: number): boolean => {
      for (let k = from; k < to; k++) {
        if (isWrite(list[k])) {
          return true;
        }
      }
      return false;
    };
    // Same block: the only def-avoiding path is the straight line between the two indices
    // (leaving and re-entering the block re-crosses the def). A render BEFORE the def cannot
    // happen — within a block, uses follow defs — and falls through to the path walk, whose
    // answer is the conservative one.
    if (render.blk === b && oi < render.idx) {
      return wDirty(b.ops, oi + 1, render.idx);
    }
    if (wDirty(b.ops, oi + 1, b.ops.length) || wDirty(render.blk.ops, 0, render.idx)) {
      return true;
    }
    // The between-blocks: every `x` the def's block reaches without re-crossing it from which the
    // render block is reached again in at least one step, by the same def-avoiding walk. The render
    // block itself counts only where it reaches itself so (its head is checked above); any other
    // block only where it lies on a def→render path.
    const forward = reachAvoiding(b, b);
    if (!forward.has(render.blk)) {
      return false; // every block on a def→render path is one the def's block reaches
    }
    const onPath = blocksReaching(forward, render.blk, b);
    for (const x of forward) {
      if (!successorsOf(x).some((s) => s !== b && onPath.has(s))) {
        continue; // not on a def→render path (or, for the render block, acyclic: head checked)
      }
      if (wDirty(x.ops, 0, x.ops.length)) {
        return true;
      }
    }
    return false;
  };
}

/** The blocks of `within` that reach `target` in zero or more steps without passing `avoid`,
 *  `target` included: one backward walk over `within`'s own edges.
 *
 *  `makeMemWriteBetween` asks, for each block `x` the def's block reaches, whether `target` is in
 *  `reachAvoiding(x, avoid)`. That is a forward walk per `x`, quadratic in the function's size per
 *  question, and the question is asked per op `analyze` names (`nameAccess`): Klonoa's
 *  sub_0800D188 (1,783 blocks) spent most of its structuring in those walks. `target` is in
 *  `reachAvoiding(x, avoid)` exactly where some successor of `x` other than `avoid` is in this set,
 *  since every block on such a path after `x` is in `within` (`within` being everything the def's
 *  block reaches without passing `avoid`, from which `x` was drawn). */
function blocksReaching(within: ReadonlySet<Block>, target: Block, avoid: Block): Set<Block> {
  const into = new Map<Block, Block[]>();
  for (const y of within) {
    if (y === avoid) {
      continue;
    }
    for (const s of successorsOf(y)) {
      if (s !== avoid && within.has(s)) {
        const list = into.get(s);
        if (list === undefined) {
          into.set(s, [y]);
        } else {
          list.push(y);
        }
      }
    }
  }
  const out = new Set<Block>();
  if (target === avoid) {
    return out;
  }
  out.add(target);
  for (const work = [target]; work.length;) {
    for (const y of into.get(work.pop()!) ?? []) {
      if (!out.has(y)) {
        out.add(y);
        work.push(y);
      }
    }
  }
  return out;
}

/** INTERDEPENDENT PARALLEL-COPY ARGS. A terminator's successor args are ONE parallel copy
 *  (argAssigns), whose every read means the PRE-copy value. An arg whose def-tree reads a SIBLING
 *  arg of the same edge cannot read it by name there — so the sibling's whole expression is
 *  re-derived inside this arg's copy, and `sequentialize` spills old-value temps to untangle the
 *  order: arithmetic the compiler performed once, emitted per reader (the coupled-recurrence loop,
 *  `a += b*c; d += a;`). The read sibling is the register the copy machinery cannot represent —
 *  its def is the one the caller materializes. The walk crosses pure defs only (a call/load render
 *  is those rules' question) and stops at params, which always carry a name. */
function copyInterdependentValues(fn: Fn, defOf: Map<Value, Op>): Set<Value> {
  const copyInterdependent = new Set<Value>();
  const pureReads = (root: Value, acc: Set<Value>) => {
    const stack = [root];
    while (stack.length) {
      const x = stack.pop()!;
      const d = defOf.get(x);
      if (!d || acc.has(x)) {
        continue;
      }
      acc.add(x);
      if (d.opcode !== 'call' && d.opcode !== 'load' && d.opcode !== 'aload') {
        stack.push(...d.operands);
      }
    }
  };
  for (const b of fn.blocks) {
    for (const s of b.ops[b.ops.length - 1]?.successors ?? []) {
      if (s.args.length < 2) {
        continue;
      }
      for (const w of s.args) {
        const d = defOf.get(w);
        if (!d || d.opcode === 'call' || d.opcode === 'load' || d.opcode === 'aload') {
          continue;
        }
        const reads = new Set<Value>();
        for (const o of d.operands) {
          pureReads(o, reads);
        }
        for (const v of s.args) {
          if (v !== w && reads.has(v)) {
            copyInterdependent.add(v);
          }
        }
      }
    }
  }
  return copyInterdependent;
}

/** PER-BLOCK LIVENESS of SSA values — backward dataflow. Successor args count as uses at the END
 *  of the predecessor (they render in the predecessor's argAssigns), so liveIn(B) means precisely
 *  "read at-or-after B's entry". Consumed by the coalescing interference check: merging two values
 *  that are ever simultaneously live into one variable name is the textbook silent clobber.
 *
 *  `returnsVoid` suppresses the phantom `ret` operand, the same way the use registry does. */
function blockLiveIn(fn: Fn, returnsVoid: boolean): Map<Block, Set<Value>> {
  const liveIn = new Map<Block, Set<Value>>();
  for (const b of fn.blocks) {
    liveIn.set(b, new Set());
  }
  for (let liveChanged = true; liveChanged;) {
    liveChanged = false;
    for (let bi = fn.blocks.length - 1; bi >= 0; bi--) {
      const b = fn.blocks[bi];
      const live = new Set<Value>();
      for (const s of successorsOf(b)) {
        for (const v of liveIn.get(s)!) {
          live.add(v);
        }
      }
      for (let oi = b.ops.length - 1; oi >= 0; oi--) {
        const op = b.ops[oi];
        for (const r of op.results) {
          live.delete(r);
        }
        for (const s of op.successors) {
          for (const a of s.args) {
            live.add(a);
          }
        }
        if (!(returnsVoid && op.opcode === 'ret')) {
          for (const u of op.operands) {
            live.add(u);
          }
        }
      }
      for (const p of b.params) {
        live.delete(p);
      }
      const cur = liveIn.get(b)!;
      if (live.size !== cur.size || ![...live].every((v) => cur.has(v))) {
        liveIn.set(b, live);
        liveChanged = true;
      }
    }
  }
  return liveIn;
}

/** FORWARD REACHABILITY over the CFG, in the two flavours the materialization rules ask for.
 *
 *  `reachFrom` is the plain successors-transitive set, excluding the start block itself, cached per
 *  factory — which is why this is a factory: the cache belongs to one `analyze` call.
 *
 *  `reachAvoiding` never passes THROUGH `avoid` — the def-block-avoiding form for per-iteration
 *  path checks: a path that re-enters the def's block re-executes the def, so writes on it belong
 *  to the NEXT dynamic instance (which re-renders anyway) and must not count against this one.
 *  Uncached (per-decision graphs are small). */
function makeReach(): {
  reachFrom: (b: Block) => Set<Block>;
  reachAvoiding: (from: Block, avoid: Block) => Set<Block>;
} {
  const reachCache = new Map<Block, Set<Block>>();
  const reachFrom = (b: Block): Set<Block> => {
    let r = reachCache.get(b);
    if (r) {
      return r;
    }
    r = new Set<Block>();
    const stack = [...successorsOf(b)];
    while (stack.length) {
      const x = stack.pop()!;
      if (r.has(x)) {
        continue;
      }
      r.add(x);
      stack.push(...successorsOf(x));
    }
    reachCache.set(b, r);
    return r;
  };
  const reachAvoiding = (from: Block, avoid: Block): Set<Block> => {
    const r = new Set<Block>();
    const stack = successorsOf(from).filter((s) => s !== avoid);
    while (stack.length) {
      const x = stack.pop()!;
      if (r.has(x)) {
        continue;
      }
      r.add(x);
      for (const s of successorsOf(x)) {
        if (s !== avoid && !r.has(s)) {
          stack.push(s);
        }
      }
    }
    return r;
  };
  return { reachFrom, reachAvoiding };
}

/** THE USE REGISTRY. Every use of a value, POSITIONED: the consuming op and its block/index.
 *  Successor args are uses AT the terminator (they render in argAssigns at block end). A void
 *  function's `ret` operand is a phantom, not a real use — skipping it lets a call whose result
 *  ONLY flows into the suppressed return read as a dead (side-effect) call, so `sideEffects()`
 *  emits it. One operand SLOT = one entry (an op reading a value twice records two uses — that
 *  count is what decides whether an inlined call would EXECUTE twice). */
interface UseIndex {
  /** every positioned use of a value; a value absent here is dead */
  useSitesOf: Map<Value, UseSite[]>;
  opIndex: Map<Op, number>;
  opBlock: Map<Op, Block>;
  blockPos: Map<Block, number>;
  /** True if `def`'s value is still needed after a call — a call lies strictly between the def and
   *  one of its `consumers`. Such a value survives in a callee-saved register (a local), which is
   *  what materializing it reproduces. */
  liveAcrossCall(def: Op, consumers: Op[]): boolean;
}

function indexUses(fn: Fn, returnsVoid: boolean): UseIndex {
  const useSitesOf = new Map<Value, UseSite[]>();
  const opIndex = new Map<Op, number>();
  const opBlock = new Map<Op, Block>();
  const blockPos = new Map<Block, number>();
  for (const b of fn.blocks) {
    blockPos.set(b, blockPos.size);
    b.ops.forEach((op, i) => {
      opIndex.set(op, i);
      opBlock.set(op, b);
    });
  }
  // Linear program position (block order, then op order): a call "between" a def and a use is one
  // whose position lies strictly between them. It checks position order, not reachability: a call
  // in a forward SIBLING branch (`def; if(c){call;ret} else {…use…use}`) counts, and back-edges are
  // not modelled. That is the chosen default: a reachability test inlines constants agbcc keeps in a
  // callee-saved register with no call on any def→use path (kl2dct sub_080481F4's DMA base) and
  // scores five gcc 2.7.2 switch rows worse. The sibling-arm reading it misses (pokeemerald
  // GiveBerryPowder, a literal written twice) is `/inlineconst`'s (l3/inlinebase.ts), the ranked
  // other side that writes the literal at each read: the asm does not say which the source had.
  // Position order is SOUND ONLY BECAUSE the caller materializes exactly `const` ops: a const is a
  // relocation-invariant leaf whose def dominates every use, so binding it to a local is
  // semantics-preserving on every path. RE-VERIFY this before widening the whitelist to a value that
  // is not path-independent or that carries a use-site cast (an address computation `&g + i`).
  const linPos = (op: Op): number => blockPos.get(opBlock.get(op)!)! * 1e6 + opIndex.get(op)!;
  const callPos: number[] = [];
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.opcode === 'call') {
        callPos.push(linPos(op));
      }
    }
  }
  const liveAcrossCall = (def: Op, consumers: Op[]): boolean => {
    const dp = linPos(def);
    const usePos = consumers.map(linPos);
    return callPos.some((c) => c > dp && usePos.some((u) => u > c));
  };
  for (const b of fn.blocks) {
    b.ops.forEach((op, i) => {
      if (returnsVoid && op.opcode === 'ret') {
        return;
      }
      const site: UseSite = { blk: b, idx: i, op };
      const add = (v: Value) => {
        const arr = useSitesOf.get(v);
        if (arr) {
          arr.push(site);
        } else {
          useSitesOf.set(v, [site]);
        }
      };
      for (const u of op.operands) {
        add(u);
      }
      for (const s of op.successors) {
        for (const a of s.args) {
          add(a);
        }
      }
    });
  }
  return { useSitesOf, opIndex, opBlock, blockPos, liveAcrossCall };
}

/** Which values ride a branch edge as a successor ARG, in two scopes with two different readers. */
interface EdgeArgUses {
  /** EVERY multi-successor terminator's, and it is a correctness fact: an edge argument is emitted
   *  INSIDE the arm it belongs to, so a value that renders only there runs only on that path. For a
   *  call that is an effect the IR performs unconditionally and the C performs sometimes, and a
   *  `switch_br` does it as readily as a `cond_br`. Plain `br` args are excluded because their edge
   *  copy is on the one path that reaches the successor, so nothing conditional happens to them. */
  branchArgFed: Set<Value>;
  /** the `/inplace` variation's narrower reading — a preference about where a load's value is
   *  homed, whose own scope note is on AnalyzeOptions.materializeJoinFeeds */
  condBrArgFed: Set<Value>;
  /** How many times each value rides a BACK edge (to a block that dominates its own: a loop's
   *  header), which `ridesEdge` weighs apart. Decided by dominance, not layout: a return tail laid
   *  out above the branch into it is still a forward edge, and its copy renders in the arm.
   *
   *  And only from a latch that is its loop's ONLY exit. Then the latch's test is the bottom test
   *  and its back-edge copy is the update the body runs on every iteration. When another block
   *  leaves the loop too, the structurer may keep that exit as the loop's own test and render the
   *  latch's branch as an `if` in the body, with the copy in one arm: agbcc's `while (n-- > 0) { q
   *  = q - 1; if (u == k) return *q; t = cg(t) + H[n & 3] & cb(q + 1); }` (with `u` 0) runs `bl
   *  cb` ahead of the latch's `bgt`, and inlined into the copy it ran only on the iterations that
   *  went round again. Such an edge weighs as a forward one. */
  backArgFed: Map<Value, number>;
}

function edgeArgUses(fn: Fn, domOf: Map<Block, Set<Block>>): EdgeArgUses {
  const branchArgFed = new Set<Value>();
  const condBrArgFed = new Set<Value>();
  const backArgFed = new Map<Value, number>();
  const soleExitLatch = new Set<Block>();
  for (const L of naturalLoops(fn, domOf, predecessors(fn))) {
    if (![...L.body].some((x) => x !== L.latch && successorsOf(x).some((t) => !L.body.has(t)))) {
      soleExitLatch.add(L.latch);
    }
  }
  const backEdge = (from: Block, to: Block): boolean => (domOf.get(from)?.has(to) ?? false) && soleExitLatch.has(from);
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      if (op.successors.length > 1) {
        for (const s of op.successors) {
          for (const a of s.args) {
            branchArgFed.add(a);
            if (op.opcode === 'cond_br') {
              condBrArgFed.add(a);
            }
            if (backEdge(b, s.block)) {
              backArgFed.set(a, (backArgFed.get(a) ?? 0) + 1);
            }
          }
        }
      }
    }
  }
  return { branchArgFed, condBrArgFed, backArgFed };
}

/** THE EFFECT-ORDERING MODEL — inline-at-use barriers. `expr()` renders a def's computation AT ITS
 *  USE, which silently MOVES it: a call executes once per rendered copy (`foo(a0)+foo(a0)`), a load
 *  reads memory at the render point (it can textually sink past an aliasing store). The model: a
 *  call/load/aload def may inline ONLY when rendering cannot change behavior — exactly one render
 *  position, and the program-order gap between def and render crosses no memory write (loads) / no
 *  memory access at all (calls, whose own reads+writes must not reorder against anything). Every
 *  other case gets a NAMED TEMP assigned at the def's own program position (sideEffects) — which is
 *  precisely the register the compiler used. */
interface MaterializeState {
  /** defs that must emit as named temps at their own position */
  materialize: Set<Op>;
  /** the members of `materialize` that name a pre-update read */
  preUpdateHomes: Set<Op>;
  /** the divides the pre-update exit rule named (`rebuiltPast`) */
  exitDivides: Set<Op>;
  /** result values the address-home variation materialized — the load rule's admission key */
  addressHomedBases: Set<Value>;
}

/** an op the asm reached by CALLING a runtime helper */
function isHelper(op: Op): boolean {
  return placedAt(op) === 'helper';
}

/** one the helper clause named: a statement sequenced as a named call is */
function namedHelper(materialize: ReadonlySet<Op>, op: Op): boolean {
  return materialize.has(op) && isHelper(op);
}

/** WHERE A VALUE'S EXPRESSION RENDERS, read off `materialize` as it stands when asked. The two
 *  position caches hold until `invalidate()`. */
interface RenderModel {
  /** an op that renders AT ITS OWN position: a statement, a terminator, a materialized or dead def */
  anchored(op: Op): boolean;
  consumersOf(op: Op): Op[];
  /** Does `op`'s value reach a float add or subtract, directly or through negations only? */
  feedsFloatAdd(op: Op): boolean;
  /** Where a value's expression is ultimately EMITTED: the anchored consumer (statement op,
   *  terminator, materialized def) it inlines into, transitively through single-use pure ops.
   *  null = renders in several places / unresolvable (treated conservatively by the caller). */
  emitPos(op: Op): { blk: Block; idx: number } | null;
  /** EVERY position a value's expression renders at — `emitPos` generalized to the whole set (it
   *  answers one place or gives up), by following ALL consumers transitively. That matters for the
   *  value-home variation: a pure expression with two consumers (`gOut = e; return e;`) has no
   *  single emit position, so `emitPos` answers null and every memory read feeding it is forced
   *  into a local — even when re-reading at both places is provably equivalent. Null only for a
   *  genuine cycle (defensive: SSA use-def is acyclic through ops), which the caller treats as
   *  unresolvable.
   *
   *  NEVER for a call: two render positions mean two executions, so a call whose consumer renders
   *  in several places must keep answering null and materialize. */
  emitPositions(op: Op): { blk: Block; idx: number }[] | null;
  /** clears both position caches */
  invalidate(): void;
}

function makeRenderModel(uses: UseIndex, materialize: ReadonlySet<Op>): RenderModel {
  const { useSitesOf, opIndex, opBlock, blockPos } = uses;
  const emitPosCache = new Map<Op, { blk: Block; idx: number } | null>();
  const anchored = (op: Op): boolean =>
    op.successors.length > 0 ||
    op.opcode === 'ret' ||
    op.opcode === 'store' ||
    op.opcode === 'astore' ||
    materialize.has(op) ||
    !op.results.length ||
    !useSitesOf.has(op.results[0]);
  const consumersOf = (op: Op): Op[] => [...new Set((useSitesOf.get(op.results[0]) ?? []).map((s) => s.op))];
  const feedsFloatAdd = (op: Op): boolean =>
    consumersOf(op).some(
      (c) => c.opcode === 'fadd' || c.opcode === 'fsub' || (c.opcode === 'fneg' && feedsFloatAdd(c)),
    );
  const emitPos = (op: Op): { blk: Block; idx: number } | null => {
    if (emitPosCache.has(op)) {
      return emitPosCache.get(op)!;
    }
    let res: { blk: Block; idx: number } | null;
    if (anchored(op)) {
      res = { blk: opBlock.get(op)!, idx: opIndex.get(op)! };
    } else {
      const consumers = consumersOf(op);
      res = consumers.length === 1 ? emitPos(consumers[0]) : null;
    }
    emitPosCache.set(op, res);
    return res;
  };
  const emitPosSetCache = new Map<Op, { blk: Block; idx: number }[] | null>();
  const emitPositions = (op: Op, visiting: Set<Op> = new Set()): { blk: Block; idx: number }[] | null => {
    const hit = emitPosSetCache.get(op);
    if (hit !== undefined) {
      return hit;
    }
    if (visiting.has(op)) {
      return null;
    }
    let res: { blk: Block; idx: number }[] | null;
    if (anchored(op)) {
      res = [{ blk: opBlock.get(op)!, idx: opIndex.get(op)! }];
    } else {
      visiting.add(op);
      const seenPos = new Set<string>();
      const acc: { blk: Block; idx: number }[] = [];
      res = acc;
      for (const c of consumersOf(op)) {
        const sub = emitPositions(c, visiting);
        if (!sub) {
          res = null;
          break;
        }
        for (const p of sub) {
          const key = `${blockPos.get(p.blk)}:${p.idx}`;
          if (!seenPos.has(key)) {
            seenPos.add(key);
            acc.push(p);
          }
        }
      }
      visiting.delete(op);
    }
    emitPosSetCache.set(op, res);
    return res;
  };
  const invalidate = (): void => {
    emitPosCache.clear();
    emitPosSetCache.clear();
  };
  return { anchored, consumersOf, feedsFloatAdd, emitPos, emitPositions, invalidate };
}

interface InlineReach {
  ridesEdge(call: Op): boolean;
  spelledTwice(call: Op): boolean;
}

function makeInlineReach(uses: UseIndex, edges: EdgeArgUses, materialize: ReadonlySet<Op>): InlineReach {
  const { useSitesOf } = uses;
  const { branchArgFed, backArgFed } = edges;
  /** Does `hit` hold of `call`'s value, or of any value it reaches through the ops it would be
   *  inlined into? Such an op renders where its consumer does. A load is a read, not an effect, so
   *  the walk passes through it: `*f()` read twice spells `f()` twice. The walk stops at a named op,
   *  which renders at its own position, and at another effect, which these same rules place. That
   *  makes it narrower than `!anchored`: a call whose value is used is not anchored, and the walk
   *  still stops there. */
  const reachesThroughInline = (call: Op, hit: (x: Value, sites: readonly UseSite[]) => boolean): boolean => {
    const seen = new Set<Value>();
    const walk = (x: Value): boolean => {
      if (seen.has(x)) {
        return false;
      }
      seen.add(x);
      const sites = useSitesOf.get(x) ?? [];
      return (
        hit(x, sites) ||
        sites.some(
          (u) =>
            !effectful(u.op) &&
            u.op.successors.length === 0 &&
            !materialize.has(u.op) &&
            u.op.results.length > 0 &&
            walk(u.op.results[0]),
        )
      );
    };
    return walk(call.results[0]);
  };
  /** Does `call`'s value reach an edge argument through the ops it would be inlined into, and
   *  so render where that edge copy does? Such an op renders where its consumer does, so a call under
   *  `f(x) + 1` or `*f(x)` rides the copy exactly as a bare `f(x)` does.
   *
   *  A FORWARD edge's copy renders in an arm or after the loop, and a value two back-edge args carry
   *  renders twice, so reaching either is enough. A value ONE back-edge arg carries renders once, in
   *  the update copy at the foot of the body, and a forward edge carrying it too reads the loop
   *  variable that copy wrote. That copy moves the call only past what the latch runs after it, and
   *  the barrier scan in `nameAccess` already weighs exactly that: a store, a call or a read in
   *  another part of the terminator bars the call and names it, and a read in the same copy renders
   *  after the call, as every compiler evaluates it. So `s = s + g(i)` stays inline (`for (…) s = s
   *  + g(i);`). */
  const ridesEdge = (call: Op): boolean =>
    reachesThroughInline(call, (x) => {
      const carried = backArgFed.get(x) ?? 0;
      return carried > 1 || (carried === 0 && branchArgFed.has(x));
    });
  /** Does `call`'s value, through the ops it would be inlined into, reach ONE op that reads it
   *  twice? That op spells it twice — both operands of `s * s`, or both edge copies of a `br
   *  ^bb3(%9, %9)` — and the call runs once per spelling. A multi-successor terminator's arguments
   *  are `ridesEdge`'s question, which weighs a do-while's exit copy reading the loop variable its
   *  update copy wrote. */
  const spelledTwice = (call: Op): boolean =>
    reachesThroughInline(call, (_, sites) =>
      sites.some((u, i) => u.op.successors.length <= 1 && sites.findIndex((v) => v.op === u.op) !== i),
    );
  return { ridesEdge, spelledTwice };
}

/** A natural loop whose latch's terminator branches back to the header: the test sits at the
 *  bottom of the body. */
type BottomTestedLoop = NaturalLoop & { term: Op; back: Successor };

/** The natural loops, from the caller's dominators, and the loop rules over them. With no `dom`
 *  there are no loops and every rule stands down — the same posture as the `defs`-carried rules. */
interface LoopRules {
  loopBodies: NaturalLoop[];
  /** Never seat a materialized def in a MULTI-BLOCK loop header: a test-at-top `while`'s condition
   *  has no seat for a materialized temp (the structurer's headerPure gate), so materializing there
   *  trades a structuring function for a decline. Self-loop headers stay eligible — their
   *  kept-guard do-while form hosts the temp. */
  multiBlockHeaders: Set<Block>;
  bottomTested: BottomTestedLoop[];
  /** The def's value enters some loop's header live and every consumer sits outside that loop, as
   *  does the def: the value is carried ACROSS the loop, not into it. */
  liveAcrossLoop(def: Op, r: Value, consumers: Op[]): boolean;
  /** `liveAcrossLoop`, and neither the def nor any consumer sits in any loop, enclosing ones
   *  included: never a value the compiler could have hoisted out of one. */
  carriedPastLoops(def: Op, r: Value, consumers: Op[]): boolean;
  /** Does `r`, computed by `op` in `L`'s body, read a loop variable the update overwrites? */
  readsPreUpdate(L: BottomTestedLoop, op: Op, r: Value): boolean;
  escapesAheadOfUpdate(op: Op, r: Value, consumers: Op[]): boolean;
  rebuiltPast(op: Op, r: Value): boolean;
  /** Is `r` read where the update has run: after the loop, or by its bottom test? */
  readAfterUpdate(L: BottomTestedLoop, r: Value, consumers: Op[]): boolean;
}

function makeLoopRules(a: {
  fn: Fn;
  dom: Map<Block, Set<Block>> | undefined;
  predsOf: Map<Block, Block[]>;
  liveIn: Map<Block, Set<Value>>;
  uses: UseIndex;
  defOf: Map<Value, Op>;
  render: RenderModel;
  materialize: ReadonlySet<Op>;
}): LoopRules {
  const { fn, dom, predsOf, liveIn, defOf, render, materialize } = a;
  const { opBlock } = a.uses;
  const loopBodies = dom ? naturalLoops(fn, dom, predsOf) : [];
  const multiBlockHeaders = new Set(loopBodies.filter((L) => L.body.size > 1).map((L) => L.header));
  const liveAcrossLoop = (def: Op, r: Value, consumers: Op[]): boolean =>
    !multiBlockHeaders.has(opBlock.get(def)!) &&
    loopBodies.some(
      (L) =>
        liveIn.get(L.header)!.has(r) &&
        !L.body.has(opBlock.get(def)!) &&
        consumers.every((c) => !L.body.has(opBlock.get(c)!)),
    );
  const carriedPastLoops = (def: Op, r: Value, consumers: Op[]): boolean =>
    liveAcrossLoop(def, r, consumers) &&
    loopBodies.every((L) => !L.body.has(opBlock.get(def)!) && consumers.every((c) => !L.body.has(opBlock.get(c)!)));
  /** THE PRE-UPDATE ESCAPE. A value a bottom-tested loop computes and the code after it reads,
   *  whose expression reads a loop variable — `do { s = &f->v; f = f->next; } while (--n); *out =
   *  s;`. Inlined at the post-loop read it re-reads that variable's NAME, which by then holds the
   *  value the update wrote, one iteration past the one the value was computed from. agbcc kept the
   *  computed value in its own register instead (`add r3, r0, #4` inside the loop, `str r3, [r2]`
   *  after it), and naming the def at its own position is that register. Without the name the
   *  structurer declines the loop (`loopEscapeHazard`, hazards.ts); an exit-edge ARG carrying the
   *  same value is the sink's.
   *
   *  Naming a def at its own position never changes a value, and `loopEscapeHazard` stays the
   *  check. What the name does change is which functions structure at all, and a function this rule
   *  lets through is spelled by the rest of the structurer, whose naming has shapes it gets wrong.
   *  So it is kept to the shape the listing has, A SELF-LOOP: in a body of more than one block a
   *  differential fuzz over generated IR found functions it unlocked that were then spelled wrong —
   *  a loop variable's name adopted in place ahead of a read of its old value, the calls of a bottom
   *  test reordered — each wrong on shapes that already structure, too. In a self-loop every reader
   *  outside the body lies past the latch's exit, where the update has run. The structurer adds one
   *  refusal of its own, on names (`preUpdateHomes`, structure.ts).
   *
   *  Asked only once every other rule has settled (`escapePhase` in `analyze`), so the walk stops at
   *  each def those rules name: a materialized def renders as its name. It stops at a BACK-EDGE ARG
   *  too — reading it is reading the post-update value, which is what the name holds. */
  const bottomTested = loopBodies.flatMap((L) => {
    const term = L.latch.ops[L.latch.ops.length - 1];
    const back = term.successors.find((sc) => sc.block === L.header);
    return back ? [{ ...L, term, back }] : [];
  });
  const escapeLoops = bottomTested.filter((L) => L.body.size === 1);
  const readsPreUpdate = (L: BottomTestedLoop, op: Op, r: Value): boolean => {
    const seen = new Set<Value>();
    const readsUpdated = (x: Value): boolean => {
      if (seen.has(x) || L.back.args.includes(x)) {
        return false;
      }
      seen.add(x);
      if (L.header.params.includes(x)) {
        return true;
      }
      const d = defOf.get(x);
      if (!d || !L.body.has(opBlock.get(d)!) || (d !== op && materialize.has(d))) {
        return false;
      }
      return d.operands.some(readsUpdated);
    };
    return readsUpdated(r);
  };
  const escapesAheadOfUpdate = (op: Op, r: Value, consumers: Op[]): boolean =>
    escapeLoops.some(
      (L) =>
        L.body.has(opBlock.get(op)!) &&
        !consumers.every((c) => L.body.has(opBlock.get(c)!)) &&
        readsPreUpdate(L, op, r),
    );
  /** Would a value that reads `op`'s result `r` past the update be rebuilt BEHIND a memory access
   *  or an effect the asm ran after `op`? `op` sits in a block every iteration runs (the latch, or
   *  one dominating it), and `r` reads a loop variable, so where that value renders the variable's
   *  name no longer holds what `op` read, and the value is rebuilt from `op`'s operands:
   *   • an arg of the latch's exit edge, rebuilt at the latch op computing it (`preUpdateCopyHome`,
   *     hazards.ts) — by the sink, or where it is the back edge's arg too, by the update copy at
   *     the foot of the body, which runs later still;
   *   • a latch op read after the loop, rebuilt there. One the escape rule names first
   *     (`escapesAheadOfUpdate`, a self-loop) is a materialized def this walk stops at, so it is
   *     spelled at its own position with the divide inline.
   *  Either way what `op` is carried past is everything the iteration runs between `op` and the
   *  latch op the value is computed at.
   *
   *  Never for a divide in a multi-block loop header with an edge out of `L`: named, it is a
   *  pre-update home (`preUpdateHomes`), and the structurer refuses a home in a loop whose
   *  variable's name a block after the loop also holds (`sharesALoopName`), where the loop lifts
   *  with the divide unnamed. mwcc's `do { t = k / n; if (*q == 5) break; … } while (--n);` puts
   *  the `divw` ahead of the header's `beq` out. */
  const rebuiltPast = (op: Op, r: Value): boolean =>
    bottomTested.some((L) => {
      const ob = opBlock.get(op)!;
      if (!L.body.has(ob) || !dom!.get(L.latch)!.has(ob) || !readsPreUpdate(L, op, r)) {
        return false;
      }
      if (ob !== L.latch && multiBlockHeaders.has(ob) && successorsOf(ob).some((s) => !L.body.has(s))) {
        return false;
      }
      const seen = new Set<Value>();
      const reaches = (x: Value): boolean => {
        if (x === r) {
          return true;
        }
        if (seen.has(x)) {
          return false;
        }
        seen.add(x);
        const d = defOf.get(x);
        return !!d && L.body.has(opBlock.get(d)!) && !materialize.has(d) && d.operands.some(reaches);
      };
      // The ops between `op` and latch index `to`: the rest of `op`'s block, then every body block
      // it reaches ahead of the latch, then the latch's own ops ahead of `to`.
      const between = (to: number): Op[] => {
        if (ob === L.latch) {
          return L.latch.ops.slice(L.latch.ops.indexOf(op) + 1, to);
        }
        const mid = new Set<Block>();
        const stack = successorsOf(ob);
        while (stack.length > 0) {
          const b = stack.pop()!;
          if (b !== L.header && b !== L.latch && L.body.has(b) && !mid.has(b)) {
            mid.add(b);
            stack.push(...successorsOf(b));
          }
        }
        return [
          ...ob.ops.slice(ob.ops.indexOf(op) + 1),
          ...[...mid].flatMap((b) => b.ops),
          ...L.latch.ops.slice(0, to),
        ];
      };
      const crossesAt = (home: Op): boolean =>
        home !== op &&
        opBlock.get(home) === L.latch &&
        between(L.latch.ops.indexOf(home)).some((x) => orderSensitive(x) || namedHelper(materialize, x));
      const exitArg = L.term.successors.some(
        (sc) =>
          !L.body.has(sc.block) &&
          sc.args.some((a) => {
            const home = defOf.get(a);
            return !!home && reaches(a) && crossesAt(home);
          }),
      );
      return (
        exitArg ||
        L.latch.ops.some(
          (h) =>
            h.results[0] !== undefined &&
            render.consumersOf(h).some((c) => !L.body.has(opBlock.get(c)!)) &&
            reaches(h.results[0]) &&
            crossesAt(h),
        )
      );
    });
  const readAfterUpdate = (L: BottomTestedLoop, r: Value, consumers: Op[]): boolean => {
    if (!consumers.every((c) => L.body.has(opBlock.get(c)!))) {
      return true;
    }
    const seen = new Set<Value>();
    const inTest = (x: Value): boolean => {
      if (x === r) {
        return true;
      }
      if (seen.has(x)) {
        return false;
      }
      seen.add(x);
      const d = defOf.get(x);
      return !!d && L.body.has(opBlock.get(d)!) && !materialize.has(d) && d.operands.some(inTest);
    };
    return L.term.opcode === 'cond_br' && inTest(L.term.operands[0]);
  };
  return {
    loopBodies,
    multiBlockHeaders,
    bottomTested,
    liveAcrossLoop,
    carriedPastLoops,
    readsPreUpdate,
    escapesAheadOfUpdate,
    rebuiltPast,
    readAfterUpdate,
  };
}

/** The variation scopes and the placement sets the rules read, each settled before the fixpoint:
 *  none reads `materialize`. */
interface HomeScopes {
  /** Would naming THIS op's own result change its value? Yes when the result is an ADDRESS built
   *  over a gaddr/laddr: rendered standalone an `&g + i` loses the memAccess's inline byte-stride
   *  cast, and the cast-aware base machinery in l3/ serves those bases instead. Asked by the rules
   *  that home an address; a rule homing the SCALAR a load returns is not this case — the name
   *  holds the loaded value and the address stays inline at the deref, which is why the load rules
   *  (live-across-a-loop, join feeds, /addr-home's, def-block placement) do not ask it. */
  addressCone(op0: Op): boolean;
  /** The address-home variation's scope. Over the MERGE CLASS, so a base the arms derive and the
   *  join dereferences counts as the one register it is — see `sharedBaseClasses`. Computed only
   *  under the variation. */
  sharedBaseClass: Set<Value>;
  /** The seventh scope's members, read the same way and for the same reason — one definition, run
   *  under this function's own `returnsVoid` where the gate must ask under both. */
  escapeHomeOps: Set<Op>;
  /** The address-home question asked of the VALUE ALONE, which is what the loop-expression and
   *  derived-read scopes need: their "shared bases stay the address-home scope's" exclusion is a
   *  hand-off between scopes, and widening it to the class would make them refuse values the
   *  address-home scope only claims when its own variation is ON — a candidate lost with no
   *  candidate gained. Where both variations run the two scopes may claim one value, which is a
   *  no-op: `materialize` is a set and the address-home scope, running first, is what registers
   *  `addressHomedBases`. */
  usedOnlyAsSharedBase(v: Value): boolean;
  /** The merge-feed-home variation's ops: the scope reads the IR alone (no render positions, no
   *  `materialize`), so it cannot change as the set grows. Unlike the rules that stand down without
   *  the caller's `dom`, this one computes its own: rank.ts has already admitted the candidate on
   *  `hasMergeFeedHome`, which runs the same scope, so standing down here would be a refusal nothing
   *  reports. */
  mergeFeedOps: Set<Op>;
  /** The loop-expression-home variation's scope: 2+ distinct consumers of the value, at least one of
   *  them inside a loop the def's block is outside (loop model = the caller's dominators; absent ⇒
   *  never).
   *
   *  The two counts carry different halves of the evidence. ONE consumer inside the loop is what
   *  says the compiler held the value in a callee-saved register across the iterations — it does
   *  not re-derive per use in a loop, and a value crossing the loop boundary is pinned for the
   *  whole nest. The SECOND consumer, anywhere, is what makes the home observable at all: a
   *  single-use value inlines at its one use with the same bytes either way, so homing it can only
   *  add a copy. Values consumed only OUTSIDE any loop are the straight-line class `/derived-home`
   *  serves on its own evidence. */
  loopSharedConsumers(v: Value, defBlk: Block): boolean;
  /** The derived-read-home variation's scope: does `op0` stand on a memory READ that may render at
   *  `op0`'s own position?
   *
   *  The cone walk STOPS at a read — its address stays inline at the deref, so nothing below it is
   *  ever rendered standalone — and refuses on anything else that cannot move to `op0`: a `call`
   *  (a side effect), and a gaddr/laddr reached OUTSIDE a read's address (rendered standalone an
   *  `&g + i` loses the memAccess's byte-stride cast). `coneHoldsAddr` cannot answer this: it
   *  crosses reads, so it refuses every value standing on a named global's load — which is this
   *  variation's whole clientele.
   *
   *  At least one read is required. A value derivable from locals and constants alone is one the
   *  compiler re-materializes for free, and homing it only adds copies — the small-constant class
   *  the const scope's note records.
   *
   *  Each read must then sit in `op0`'s OWN BLOCK, and reach `op0`'s position with nothing that
   *  writes memory able to execute in between — homing renders the read at `op0`, so both are
   *  about moving it there.
   *
   *  A read OUTSIDE the cone bars it too. The default's "loads never bar a load" holds for reads
   *  the compiler leaves unsequenced inside ONE expression, which is what the cone's own reads
   *  become; a foreign read renders in a different statement, so moving past it reorders two
   *  accesses — for two MMIO cells (this variation's clientele) an observable swap, as when `A`'s
   *  derived value sits below `B`'s and homing both puts `B`'s read first.
   *
   *  And each read's value must go NOWHERE BUT the cone: exactly one use site. Homing resolves a
   *  render position for a read that had none, so a SECOND use resolves a second one, and the
   *  multi-render load rule then inlines the read at BOTH — two accesses where the asm has one
   *  `ldrh`, which for a volatile cell is precisely the duplication the `declared` placement refuses. Two
   *  homed values over one read is the same shape from the other side (each is the other's second
   *  use), so one test covers both. This is what makes "renders once, inside the home" a property
   *  rather than an aspiration: without it the variation silently doubles a hardware read.
   *
   *  The same block is what makes the variation's claim true at all: the register handoff it reproduces
   *  is one straight-line run of the asm, `ldrh` into `eor` into three uses. Across blocks WHICH
   *  BLOCK reads is `readsStayWhereWritten`'s question, not this one, and answering it here goes
   *  wrong in both directions — a value below a branch pulls the read into an arm that may not
   *  run, a value inside a loop pulls it in to run per iteration. Neither is a write, so no
   *  barrier sees either; for an ordinary cell they are worse spellings, and for a volatile one
   *  they are a missing access and a duplicated one. */
  standsOnMovableRead(op0: Op, blk: Block): boolean;
  /** 2+ distinct consuming ops — the multi-use the pure-op rule reads as a reused register. */
  multiConsumer(v: Value): boolean;
  /** Values C evaluates only under a `&&`/`||` — the SECOND operand of every
   *  `logic_and`/`logic_or`, and everything it reads. Two rules read it and they read it the
   *  opposite way round, because the fold that built the connective treats a READ and an EFFECT
   *  differently.
   *
   *  raise/shortcircuit.ts recovers a connective by hoisting the guarded arm's whole pure body,
   *  memory reads included, into the block ABOVE the branch (its value form and its control-flow
   *  form both splice that body into the head). ir/discipline.ts states the safety argument as the
   *  reason a plain read is not `speculationUnsafe`: the structurer inlines it back
   *  into the `&&`/`||` right-hand side, where C's own short circuit re-guards it. So for a READ
   *  the def block is a FOLD ARTIFACT rather than the block the asm read in, and the def-block
   *  placement rule stands down. Naming it also breaks the re-guard: `p != 0 && *p != 0` would
   *  emit `v0 = *p;` above its own null check. That argument is about which SPELLING matches, and
   *  a plain read is the only one it covers.
   *
   *  A COUNTED op — a call, a qualified read — is `speculationUnsafe`, so no fold ever lifted one
   *  out of the arm it guards: one that reached this cone ran ABOVE the branch, unconditionally, and
   *  the guarded-call rule materializes it there rather than letting C's short circuit skip it.
   *  agbcc emits `int t = gVolReg; if (a > 0 && t != 0)` with the `ldrh` above the `cmp`, and
   *  `if (a > 0 && gVolReg != 0)` with it past the `ble`, where the fold leaves it in its arm and
   *  no connective is built. The same holds of an op
   *  the asm reached by calling a runtime helper and the fold did not hoist — one it hoists loses
   *  the stamp — and the helper clause names it by the same argument.
   *
   *  Only the guarded side is SEEDED. A connective's own operand[0] is evaluated whenever the
   *  connective is, so neither rule wants it — but an inner connective sitting under an outer guard
   *  is reached through the outer's cone, operand[0] included, which is what C does with it. */
  shortCircuitGuarded: Set<Value>;
  /** THE def-block placement rule's copy refusal: is every use of the value a successor ARGUMENT,
   *  i.e. is the value nothing but a block parameter's incoming copy?
   *
   *  Then the parameter IS the read's home. Inlined, the edge assignment is the read
   *  (`v1 = mplay->tracks;`); materialized it becomes two names and a copy between them
   *  (`v0 = mplay->tracks; … v1 = v0;`) where the asm loaded straight into the register the
   *  parameter became — `ldr r1,[r4,#0x2C]` once, never a `mov`. Six of klonoa's matched m4a
   *  functions are that shape, and the manufactured copy costs more than the placement gains:
   *  scored against their own objects, dropping the refusal takes m4aMPlayVolumeControl 26→33,
   *  m4aMPlayPitchControl 36→39, m4aMPlayLFOSpeedSet 28→31 and FadeOutBody 69→73.
   *
   *  Note what this does NOT claim: those reads really do sit above the loop guard in the asm, so
   *  the placement inference was right and the SPELLING is what fails. Seating the read above the
   *  guard AND as the loop variable is loop-init hoisting, a capability this rule does not have. */
  onlyFeedsBlockParams(v: Value): boolean;
}

function homeScopes(a: {
  fn: Fn;
  returnsVoid: boolean;
  opts: AnalyzeOptions;
  uses: UseIndex;
  defOf: Map<Value, Op>;
  predsOf: Map<Block, Block[]>;
  loops: LoopRules;
  memWriteBetween: StructureAnalysis['memWriteBetween'];
}): HomeScopes {
  const { fn, returnsVoid, opts, defOf, predsOf, loops, memWriteBetween } = a;
  const { useSitesOf, opIndex, opBlock } = a.uses;
  const { dom } = opts;
  const addressCone = (op0: Op): boolean => coneHoldsAddr(op0, defOf);
  const sharedBaseClass = opts.homeSharedAddresses ? sharedBaseClasses(fn, returnsVoid) : new Set<Value>();
  const escapeHomeOps = opts.homeEscapingExtensions ? escapingExtensions(fn, returnsVoid) : new Set<Op>();
  const usedOnlyAsSharedBase = (v: Value): boolean => {
    const sites = useSitesOf.get(v) ?? [];
    const consumers = new Set(sites.map((s) => s.op));
    return (
      consumers.size >= 2 &&
      [...consumers].every(
        (c) => MEM_BASE_OPS.has(c.opcode) && c.operands[0] === v && !c.operands.some((o, i) => i > 0 && o === v),
      )
    );
  };
  let mergeFeedOps = new Set<Op>();
  if (opts.homeMergeFeeds) {
    const mdom = dom ?? dominators(fn);
    const mloops = mdom === dom ? loops.loopBodies : naturalLoops(fn, mdom, predsOf);
    mergeFeedOps = mergeFeedHomes(
      fn,
      mdom,
      defOf,
      new Set(mloops.flatMap((L) => [...L.body])),
      opts.homeMergeFeedsAboveOnly === true,
    );
  }
  const loopSharedConsumers = (v: Value, defBlk: Block): boolean => {
    const consumers = [...new Set((useSitesOf.get(v) ?? []).map((s) => s.op))];
    return (
      consumers.length >= 2 &&
      loops.loopBodies.some((L) => !L.body.has(defBlk) && consumers.some((c) => L.body.has(opBlock.get(c)!)))
    );
  };
  const standsOnMovableRead = (op0: Op, blk: Block): boolean => {
    const reads = readCone(op0, defOf);
    if (reads === null) {
      return false;
    }
    const at = { blk, idx: opIndex.get(op0)! };
    const coneReads = new Set(reads);
    const bars = (x: Op): boolean =>
      effectful(x) || ((x.opcode === 'load' || x.opcode === 'aload') && !coneReads.has(x));
    return (
      reads.length > 0 &&
      reads.every(
        (r) =>
          opBlock.get(r) === blk && (useSitesOf.get(r.results[0])?.length ?? 0) === 1 && !memWriteBetween(r, at, bars),
      )
    );
  };
  const multiConsumer = (v: Value): boolean => new Set((useSitesOf.get(v) ?? []).map((s) => s.op)).size >= 2;
  const shortCircuitGuarded = shortCircuitGuardedValues(fn, defOf);
  const argUsedValues = new Set<Value>();
  const operandUsedValues = new Set<Value>();
  // Both sets serve the copy refusal alone, so they are built only where it can fire — the same
  // posture `condBrArgFed` takes (every other target pays nothing for a behavior it never declares).
  if (opts.readsStayWhereWritten) {
    for (const b of fn.blocks) {
      for (const op of b.ops) {
        for (const v of op.operands) {
          operandUsedValues.add(v);
        }
        for (const sc of op.successors) {
          for (const v of sc.args) {
            argUsedValues.add(v);
          }
        }
      }
    }
  }
  const onlyFeedsBlockParams = (v: Value): boolean => argUsedValues.has(v) && !operandUsedValues.has(v);
  return {
    addressCone,
    sharedBaseClass,
    escapeHomeOps,
    usedOnlyAsSharedBase,
    mergeFeedOps,
    loopSharedConsumers,
    standsOnMovableRead,
    multiConsumer,
    shortCircuitGuarded,
    onlyFeedsBlockParams,
  };
}

/** Every stage output the materialization rules read. */
interface MaterializeRules {
  opts: AnalyzeOptions;
  uses: UseIndex;
  edges: EdgeArgUses;
  render: RenderModel;
  reach: InlineReach;
  loops: LoopRules;
  scopes: HomeScopes;
  defOf: Map<Value, Op>;
  predsOf: Map<Block, Block[]>;
  memWriteBetween: StructureAnalysis['memWriteBetween'];
  copyInterdependent: Set<Value>;
}

/** The rules for a PURE value-producing op (a constant, an address computation, arithmetic — NOT a
 *  memory access), in order. The helper clause and the exit-divide rule end the walk when they name
 *  the op; every rule after them runs whatever an earlier one decided, so the address-home scope
 *  registers `addressHomedBases` even for an op a rule ahead of it already named.
 *
 *  A value with ≥2 distinct-STATEMENT uses in the SSA is one the compiler kept in a register and
 *  reused: the frontend never dedups, so multi-use exists ONLY because the asm loaded/computed the
 *  value once and read the same register again. Inlining it re-derives the value at each use (a
 *  fresh pool load / repeated address arithmetic) — which the compiler did NOT do — so materialize
 *  it into a local instead, reproducing that register. Pure ⇒ every render is value-identical, so
 *  (unlike a load) no intervening memory write can invalidate a later render: multi-consumer
 *  suffices, no barrier scan. Scope: a `const` that is LIVE ACROSS A CALL. A value the compiler
 *  needs after a call must survive in a CALLEE-SAVED register — i.e. a local — because the call
 *  clobbers the caller-saved ones; the compiler therefore loads it ONCE and keeps it, exactly what
 *  materializing into a local reproduces (the base of `((s32 *)C)[i]` reused across `foo(...)`
 *  calls). WITHOUT a call in its live range the const is instead cheaply re-materialized at each
 *  use (a bare `movs r, #0` per init), so materializing it would ADD pointless copies and MISS —
 *  hence the call gate (the small-constant regression). Cheap deref casts still land on the `index`
 *  node at the use, preserving byte strides. Second scope: a NON-const read by a sibling
 *  parallel-copy arg (`copyInterdependent`) — the one place a pure value's inlining is not
 *  value-identical rendering but a re-derivation the copy machinery is forced into. Address cones
 *  are excluded from it (an `&g + i` rendered standalone loses the memAccess's inline `(u8 *)` cast
 *  — cast-aware base materialization is separate), and consts are not in it at all: a re-derived
 *  const is re-materialization, which is the compiler's own behavior. */
function namePureOp(rules: MaterializeRules, state: MaterializeState, op: Op, b: Block, escapePhase: boolean): void {
  const { opts, uses, render, reach, loops, scopes, memWriteBetween, copyInterdependent } = rules;
  const { useSitesOf } = uses;
  const { materialize } = state;
  const pr = op.results[0];
  // AN OP THE ASM CALLED A HELPER FOR is placed as the call it was (`isHelper`: `bl
  // __divsi3` for `k / n` and `k / 5` on agbcc, `bl __ashrdi3` for a 64-bit `>>`, `bl
  // __div2i` for a 64-bit `/` on mwcc). A call runs once, where the asm ran it, and agbcc,
  // with no scheduler, EMITS the call where the source spells the operation, so naming it
  // where the asm ran it recompiles to that asm; inlined at its use it moves there. One
  // direction only, as target.ts `readsStayWhereWritten` says of reads: the asm's position
  // is not always where the source computed it — loop.c hoists an invariant `bl __divsi3`
  // into the loop's guarded preheader, and naming it there is what recompiles. So it is
  // named at its def when:
  //   • an effect, or another helper named there, lies between the def and a place it
  //     renders — `t = k / n; *q = n; return t + 1;` is `bl; str`, and inlined it comes
  //     back `*q = n; return k / n + 1;`, `str; bl`. A named one bars what the barrier
  //     scan in `nameAccess` places, as a named call does, so a call the asm ran ahead of it
  //     stays ahead of it;
  //   • it renders in a block other than its own, or rides a branch's edge copy
  //     (`ridesEdge`): then it runs on the paths that render it, not where the asm ran it
  //     once. `t = k / n; if (c) return t + 1; return t - 3;` is one `bl`
  //     above the `cmp`, and inlined into both arms it recompiles to one per arm;
  //   • it sits in a `&&`/`||` guarded cone. raise/shortcircuit.ts drops the stamp from a
  //     helper op it hoists out of the arm it guards (`forgetHelperPlacement`), so one that
  //     still carries it ran above the branch, and C's short circuit would skip it (the
  //     guarded-call rule in `nameAccess`).
  // A divide the ISA computes is none of these: kmc, IDO and mwcc compile `t = k / n; *q
  // = n;` and `*q = n; … k / n` to the same object, so naming it buys no byte. The rule
  // after this one names it only where the loop's exit value needs the name.
  if (isHelper(op) && pr && useSitesOf.has(pr)) {
    const at = render.emitPositions(op);
    if (
      !at ||
      scopes.shortCircuitGuarded.has(pr) ||
      reach.ridesEdge(op) ||
      at.some((p) => p.blk !== b) ||
      at.some((p) => memWriteBetween(op, p, (x) => effectful(x) || namedHelper(materialize, x)))
    ) {
      materialize.add(op);
      return;
    }
  }
  // A DIVIDE THE ISA COMPUTES, in a value read past the loop's update that reads a loop
  // variable, is named at its def when that value would be rebuilt behind a memory access
  // or an effect the asm ran after it (`rebuiltPast`) — once every other rule has settled
  // (`escapePhase`), as the escape rule is. kmc's `do { t = k / n; *q = n; r = t + 1; }
  // while (--n);` is `div; …; sw; …; addiu v0, v1, 1`. Unnamed, the loop declines —
  // `arg-safe-to-reevaluate` (hazards.ts) refuses the sink's move, and a read after the loop
  // re-reads the updated counter — or, where the back edge carries the value too, the
  // update copy rebuilds the divide behind the store. Named, the value reads the name and
  // the divide stays where the asm ran it.
  if (escapePhase && opSig(op.opcode)?.traps && pr && useSitesOf.has(pr) && loops.rebuiltPast(op, pr)) {
    materialize.add(op);
    state.exitDivides.add(op);
    return;
  }
  if (op.opcode === 'const' && pr && useSitesOf.has(pr)) {
    const cons = [...new Set((useSitesOf.get(pr) ?? []).map((s) => s.op))];
    if (cons.length > 1 && uses.liveAcrossCall(op, cons)) {
      materialize.add(op);
    }
  } else if (op.opcode !== 'const' && pr && copyInterdependent.has(pr) && !scopes.addressCone(op)) {
    materialize.add(op);
  }
  // A PURE VALUE CARRIED ACROSS A LOOP, computed and read outside every loop, as `nameAccess` names
  // a read (`carriedPastLoops`; a value read inside a loop is `/expr-home`'s question, where loop.c's
  // invariant motion may have put it). `j = n * 3; for (…) { if (t[i] == 7) { gHit = j; break; } }`
  // computes `j` ahead of the loop and holds it in a register to the break arm, which sits outside
  // the natural loop. Inlined, `gHit = n * 3` moves the computation into the arm, and every profile
  // compiles it there (IDO scores the two alike). A `const` is re-materialized where it is used, and
  // an address loses its inline byte-stride cast standing alone and is what a compiler CSEs and
  // moves freely, so neither is named.
  if (op.opcode !== 'const' && pr && useSitesOf.has(pr) && !scopes.addressCone(op) && !rendersAsAddress(op)) {
    const cons = [...new Set((useSitesOf.get(pr) ?? []).map((s) => s.op))];
    if (loops.carriedPastLoops(op, pr, cons)) {
      materialize.add(op);
    }
  }
  // A float PRODUCT read by a float add or subtract, directly or through a negation, is named
  // on a compiler that contracts (target.ts `contractsFloatProducts`): it fuses only WITHIN
  // one expression, so the inline `a * b + c` recompiles to one `fmadds` — one rounding, a
  // different value — while `t = a * b; t + c` is the unfused pair the object holds.
  // KNOWN GAP: not at a multi-block loop header, the seat the scopes below refuse too.
  if (
    opts.contractsFloatProducts &&
    op.opcode === 'fmul' &&
    render.feedsFloatAdd(op) &&
    !loops.multiBlockHeaders.has(b)
  ) {
    materialize.add(op);
  }
  // Folding the FIVE VARIATION scopes below into one predicate-parameterized scope is BOOKED
  // in docs/level-tower.md and deliberately unpaid; what it cannot absorb is named there,
  // along with the gate duplication that is its price.
  // Third scope, under the address-home variation only (see AnalyzeOptions.homeSharedAddresses):
  // a non-const pure value whose MERGE CLASS is used only as the base of 2+ memory
  // accesses.
  if (
    opts.homeSharedAddresses &&
    op.opcode !== 'const' &&
    pr &&
    scopes.sharedBaseClass.has(pr) &&
    !scopes.addressCone(op) &&
    !loops.multiBlockHeaders.has(b)
  ) {
    materialize.add(op);
    state.addressHomedBases.add(pr);
  }
  // Fourth scope, under the loop-expression-home variation (AnalyzeOptions.homeLoopExprs): a
  // pure non-const value with 2+ distinct consumers, at least one of them inside a loop the
  // def sits outside. Shared bases stay the previous scope's (its load rule needs the
  // registration).
  if (
    opts.homeLoopExprs &&
    op.opcode !== 'const' &&
    pr &&
    !scopes.usedOnlyAsSharedBase(pr) &&
    scopes.loopSharedConsumers(pr, b) &&
    !scopes.addressCone(op) &&
    !loops.multiBlockHeaders.has(b)
  ) {
    materialize.add(op);
  }
  // Fifth scope, under the derived-read-home variation (AnalyzeOptions.homeDerivedReads): a
  // pure non-const value with 2+ consumers standing on a memory read. Shared bases stay
  // the third scope's and values consumed across a loop the fourth's; what this one adds
  // is the straight-line case, which neither reaches.
  if (
    opts.homeDerivedReads &&
    op.opcode !== 'const' &&
    pr &&
    !scopes.usedOnlyAsSharedBase(pr) &&
    !rendersAsAddress(op) &&
    scopes.multiConsumer(pr) &&
    scopes.standsOnMovableRead(op, b) &&
    !loops.multiBlockHeaders.has(b)
  ) {
    materialize.add(op);
  }
  // Sixth scope, under the merge-feed-home variation (AnalyzeOptions.homeMergeFeeds) —
  // `mergeFeedHomes` above. The only one of the FIVE VARIATION scopes that admits a `const`; the
  // other const clientele is the first scope, a const live across a call. For the sibling
  // variations a re-derived const is re-materialization, the compiler's own behavior, while a
  // const the arms of a branch merge is one it held in a register across them
  // (`mov r5, #0` once, not per arm).
  if (opts.homeMergeFeeds && scopes.mergeFeedOps.has(op)) {
    materialize.add(op);
  }
  // Seventh scope, under the escaping-extension-home variation
  // (AnalyzeOptions.homeEscapingExtensions) — `escapingExtensions` above, which the
  // enumeration gate also runs. The siblings all admit a value the def block also consumes;
  // this one admits only the value that left, which is the register the asm carried across
  // the boundary. The seat refusal is the rule's, not the scope's — and unlike the third
  // scope's, which `sharedBaseClasses` prices with a named row, it has NO structurable
  // inhabitant here: four constructions of a header defining a multi-consumer escaping
  // value decline before any variation is consulted, `xor` included
  // (`escape-home.test.ts`). It stands because the seat is a property of the block.
  if (opts.homeEscapingExtensions && scopes.escapeHomeOps.has(op) && !loops.multiBlockHeaders.has(b)) {
    materialize.add(op);
  }
}

/** A read or call the barrier scan places at its one render position. */
interface PlacedAccess {
  op: Op;
  /** `counted(op)`: it EXECUTES at each render */
  once: boolean;
  sites: UseSite[];
  pos: { blk: Block; idx: number };
  /** which part of its anchor the op renders in (`partOf`) */
  ownPart: string | null;
  /** under the value-home variation, the writes that may reach the global cell the op reads */
  barsThisRead: ((x: Op) => boolean) | null;
}

/** Which part of its anchor `x` renders in: '' when the anchor is not a terminator, null when it
 *  has no one part. A terminator renders in parts — its own operands, then one copy per edge
 *  argument, each a statement of its own. */
function partOf(render: RenderModel, x: Op): string | null {
  for (let cur = x; ;) {
    const cons = render.consumersOf(cur);
    if (cons.length !== 1) {
      return null;
    }
    const [c] = cons;
    if (c.successors.length > 0) {
      const v = cur.results[0];
      const parts = [
        ...c.operands.flatMap((o, i) => (o === v ? [`op${i}`] : [])),
        ...c.successors.flatMap((sc, si) => sc.args.flatMap((a, ai) => (a === v ? [`${si}:${ai}`] : []))),
      ];
      return parts.length === 1 ? parts[0] : null;
    }
    if (render.anchored(c)) {
      return '';
    }
    cur = c;
  }
}

/** Does `x` render in the same statement as the placed access: the same anchor, and the same part
 *  of it? */
function sameStatement(render: RenderModel, access: PlacedAccess, x: Op): boolean {
  const q = render.emitPos(x);
  return (
    q !== null &&
    q.blk === access.pos.blk &&
    q.idx === access.pos.idx &&
    access.ownPart !== null &&
    partOf(render, x) === access.ownPart
  );
}

/** Is every use of the placed access inside `call`'s arguments, as rendered? */
function onlyFeedsCall(defOf: Map<Value, Op>, materialize: ReadonlySet<Op>, access: PlacedAccess, call: Op): boolean {
  const cone = new Set<Op>([call]);
  const walk = (v: Value): void => {
    const d = defOf.get(v);
    if (d !== undefined && d !== access.op && !cone.has(d) && !materialize.has(d)) {
      cone.add(d);
      d.operands.forEach(walk);
    }
  };
  call.operands.forEach(walk);
  return access.sites.every((u) => cone.has(u.op));
}

/** A between-op is a BARRIER when it renders as a sequenced statement the def would cross:
 *  stores/opaque always; a call/load that is dead (statement), materialized (statement), or
 *  inlined into a DIFFERENT statement. Loads never bar a load (reads don't conflict).
 *
 *  Inside ONE statement the order is the compiler's, and every compiler the corpus builds
 *  with evaluates a call before the memory reads beside it — agbcc, IDO 7.1, both gcc 2.7.2
 *  builds and mwcc all compile `*p + cb(p)`, `cb(p) - *p`, `(*p ^ 3) * cb(p)` and `*p <<
 *  cb(p)` to the call, then the load. So a CALL ahead of a read it shares a statement with
 *  is the order the recompile gives back, and bars nothing. A READ ahead of such a call is
 *  the order no single expression gives back — `int t = *p; return t + cb(p);` compiles
 *  `ldr; bl; add`, and inlined as `*p + cb(p)` it recompiles `bl; ldr` — so that call bars
 *  the read, which is named where it ran. Unless the read is only the call's argument,
 *  which every compiler evaluates first; read a second time beside the call (`G & cg(G)`
 *  for one `ldr`), that second read comes back after it.
 *
 *  TWO CALLS in one statement have no such order: agbcc calls `cg(k) - cb(p)` in operand
 *  order and mwcc in its own, so `bl cb; bl cg` inlined as that comes back reversed. A call
 *  ahead of another is named too, unless its value is only the later call's argument.
 *
 *  AND A TERMINATOR IS NOT ONE STATEMENT. It renders in parts (`partOf`), so a read in one edge
 *  copy and a call in its sibling are sequenced, whatever order the copies come out in: agbcc's
 *  `bl cb; ldr r1, [r5]` into a merge came back `a1 = *a0; a2 = cb(a0) + a2;`. Two ops share a
 *  statement only when they render in the same part. */
function isBarrier(rules: MaterializeRules, materialize: ReadonlySet<Op>, access: PlacedAccess, x: Op): boolean {
  const { op, once, barsThisRead } = access;
  const isCall = op.opcode === 'call';
  // Value-home variation: a store/astore this read is PROVABLY disjoint from (a different named
  // global) does not sequence against it, so the read may still render at its use.
  if (barsThisRead && (x.opcode === 'store' || x.opcode === 'astore') && !barsThisRead(x)) {
    return false;
  }
  if (x.opcode === 'store') {
    // A store to a PROVABLY-DISJOINT slot of the same base never aliases the load
    // (`disjointConstSlots`, ir/alias.ts). Anything less certain bars — and so does every
    // store to a qualified read: a device register answers by when it is read, not only by
    // which bytes were last written (REG_IF read after the REG_IE write it preceded).
    if (!once && op.opcode === 'load' && disjointConstSlots(op, x)) {
      return false;
    }
    return true;
  }
  if (x.opcode === 'astore' || x.opcode === 'opaque' || namedHelper(materialize, x)) {
    return true;
  }
  if (x.opcode === 'call') {
    return (
      !x.results.length ||
      !rules.uses.useSitesOf.has(x.results[0]) ||
      materialize.has(x) ||
      !sameStatement(rules.render, access, x) ||
      !onlyFeedsCall(rules.defOf, materialize, access, x)
    );
  }
  // Two qualified reads are two accesses in an order. Rendered in one expression, the
  // order is the compiler's to choose (`gY = VCOUNT - TM0CNT_L` reads VCOUNT first); a
  // qualified read spelled as a bare statement because nothing uses it is an access too.
  if (once && !isCall && (x.opcode === 'load' || x.opcode === 'aload') && counted(x)) {
    return !interchangeableReads(rules, x, op);
  }
  if (!isCall) {
    return false;
  } // a plain load never bars a load
  if (x.opcode === 'load' || x.opcode === 'aload') {
    return !x.results.length || !rules.uses.useSitesOf.has(x.results[0])
      ? false // dead load: never emitted at all
      : materialize.has(x) || !sameStatement(rules.render, access, x);
  }
  return false;
}

const COMMUTATIVE_OPS: ReadonlySet<string> = new Set(['add', 'mul', 'and', 'or', 'xor']);

/** Do two values name the same address: one value, or two `gaddr`s of one symbol? */
function sameAddress(defOf: Map<Value, Op>, a: Value, b: Value): boolean {
  if (a === b) {
    return true;
  }
  const da = defOf.get(a);
  const db = defOf.get(b);
  return (
    da !== undefined &&
    db !== undefined &&
    da.opcode === 'gaddr' &&
    db.opcode === 'gaddr' &&
    opShape(da) === opShape(db)
  );
}

/** Are two qualified reads of ONE cell interchangeable in the one expression they feed: the same
 *  access of the same address, each the sole use of its value up a chain of ops alike but for it,
 *  the two chains meeting as the two operands of one commutative op? Then the expression's value is
 *  the same whichever read the compiler makes first, and its order is the compiler's to choose:
 *  `gR + gR` over `extern volatile u32 gR;` and `*gPV + *gPV` over `u16 *volatile gPV` read the
 *  object twice, in an order the source never stated, so naming the first read into a temp spells
 *  an order the source did not have (ido 7.1 loads `gR + gR` in the other order). The meeting op
 *  may also be a sum both reads enter with one sign, past a reassociation (`sameSignInOneSum`).
 *  `gR - gR` is not symmetric — the order decides which read is the minuend — and stays sequenced.
 *  `a` is the later read, `b` the earlier one placed past it. */
function interchangeableReads(rules: MaterializeRules, a: Op, b: Op): boolean {
  const { defOf } = rules;
  if (
    a === b ||
    opShape(a) !== opShape(b) ||
    a.operands.length !== b.operands.length ||
    !a.operands.every((v, i) => sameAddress(defOf, v, b.operands[i]))
  ) {
    return false;
  }
  return mirroredChains(rules, a, b) || sameSignInOneSum(rules, b, a);
}

/** The two reads' sole-use chains are alike but for them and meet as the two operands of one
 *  commutative op: `(gR << 1) * (gR << 1)`. */
function mirroredChains(rules: MaterializeRules, a: Op, b: Op): boolean {
  const { useSitesOf } = rules.uses;
  let ca = a;
  let cb = b;
  for (let depth = 0; depth < 8; depth++) {
    const va = ca.results[0];
    const vb = cb.results[0];
    const ua = va === undefined ? undefined : useSitesOf.get(va);
    const ub = vb === undefined ? undefined : useSitesOf.get(vb);
    if (ua?.length !== 1 || ub?.length !== 1) {
      return false;
    }
    const na = ua[0].op;
    const nb = ub[0].op;
    if (na === nb) {
      return (
        COMMUTATIVE_OPS.has(na.opcode) &&
        na.successors.length === 0 &&
        na.operands.length === 2 &&
        ((na.operands[0] === va && na.operands[1] === vb) || (na.operands[0] === vb && na.operands[1] === va))
      );
    }
    if (
      opShape(na) !== opShape(nb) ||
      na.successors.length > 0 ||
      nb.successors.length > 0 ||
      (MEM_BASE_OPS.has(na.opcode) && counted(na)) ||
      na.operands.length !== nb.operands.length ||
      !na.operands.every((v, i) => (v === va ? nb.operands[i] === vb : v === nb.operands[i] && v !== vb))
    ) {
      return false;
    }
    ca = na;
    cb = nb;
  }
  return false;
}

/** Each read's sole-use chain up through `add`/`sub` ops, as the ops it passes and the read's sign in
 *  each: entering an `add`, or a `sub` as its minuend, keeps the sign; entering a `sub` as its
 *  subtrahend flips it. The value of every op on the chain is then that sign times the read, plus
 *  terms the read is not in. */
function additiveChain(rules: MaterializeRules, read: Op): Map<Op, { sign: number; operand: number }> {
  const { useSitesOf } = rules.uses;
  const chain = new Map<Op, { sign: number; operand: number }>();
  let v = read.results[0];
  let sign = 1;
  for (let depth = 0; depth < 8 && v !== undefined; depth++) {
    const uses = useSitesOf.get(v);
    if (uses?.length !== 1) {
      break;
    }
    const n = uses[0].op;
    const operand = n.operands.indexOf(v);
    if (
      (n.opcode !== 'add' && n.opcode !== 'sub') ||
      n.operands.length !== 2 ||
      n.results.length !== 1 ||
      n.successors.length > 0 ||
      n.operands.lastIndexOf(v) !== operand
    ) {
      break;
    }
    sign = n.opcode === 'sub' && operand === 1 ? -sign : sign;
    chain.set(n, { sign, operand });
    v = n.results[0];
  }
  return chain;
}

/** The two reads meet in one sum with the same sign: their sole-use chains run through `add`/`sub`
 *  ops only, to an op one reaches through each operand, where each counts with the same sign. The
 *  sum is then the same whichever read is made first, however the compiler reassociated it:
 *  ido 7.1 compiles `(gR - x) + (gR - x)` as `((gR - x) + gR) - x`, where one read passes a `sub`
 *  before the `add` they meet in and the other does not, so the chains are not mirrored. `gR - gR`
 *  meets with opposite signs and stays sequenced. Wrapping arithmetic keeps the sum associative.
 *  The value is then right in either order, but the match is not: the earlier read must also be
 *  the one the expression spells first, entering the meeting op as its left operand, or a compiler
 *  that reads operands left to right reverses the asm's two loads. mwcc 2.4.2 reads
 *  `gMS.f + ((t + gMS.f) + t)`'s right-hand `gMS.f` first, so spelling both in one expression
 *  there puts the asm's second load first. */
function sameSignInOneSum(rules: MaterializeRules, earlier: Op, later: Op): boolean {
  const ofEarlier = additiveChain(rules, earlier);
  if (ofEarlier.size === 0) {
    return false;
  }
  for (const [n, inLater] of additiveChain(rules, later)) {
    const inEarlier = ofEarlier.get(n);
    if (inEarlier !== undefined) {
      return inEarlier.operand === 0 && inLater.operand === 1 && inEarlier.sign === inLater.sign;
    }
  }
  return false;
}

/** The rules for a memory access — a `call`, `load` or `aload` — in order; the first that names
 *  the op ends the walk. */
function nameAccess(rules: MaterializeRules, state: MaterializeState, op: Op, b: Block): void {
  const { opts, uses, edges, render, reach, loops, scopes, predsOf, memWriteBetween } = rules;
  const { useSitesOf } = uses;
  const { materialize } = state;
  const { defs, dom } = opts;
  const r = op.results[0];
  if (!r || !useSitesOf.has(r)) {
    return;
  } // dead call → exprstmt (unchanged)
  // A call, or a read whose spelling is qualified (a device read the lift pinned, a read of an
  // object the map declares volatile), EXECUTES at each render, where a plain duplicate read is
  // one agbcc CSEs away. It takes the two-site, edge, guarded-operand and one-position rules
  // below. And it stays in order against every other qualified access, which `isBarrier` says.
  const once = counted(op);
  // Under the value-home variation: which named global cell this op reads, if any. A constant-
  // offset `load` only — an `aload`'s runtime index names no single cell, and a call reads
  // everything. Null ⇒ every write bars.
  const cell =
    opts.rereadGlobals && defs && op.opcode === 'load' && !once
      ? globalCellOf(defs, op.operands[0], op.attrs.off as number)
      : null;
  const barsThisRead = cell && defs ? mayWriteGlobal(defs, cell.name) : null;
  if (opts.materializeJoinFeeds && op.opcode === 'load' && edges.condBrArgFed.has(r)) {
    materialize.add(op);
    return;
  }
  const sites = useSitesOf.get(r)!;
  const consumers = [...new Set(sites.map((s) => s.op))];
  // A call must EXECUTE once — any second operand slot duplicates it → named temp.
  if (once && sites.length > 1) {
    materialize.add(op);
    return;
  }
  // …and ONCE means once on EVERY path the asm runs it on, which the multi-site rule above
  // does not say. `anchored` calls a terminator a single render position, but a branch's edge
  // copies are emitted inside the ARMS, so a call whose only consumer is an edge argument
  // renders in one arm and is skipped on the others. Compiled: `s32 t = f2(a); if (a > 0) {
  // return t; } return 0;` gives `bl f2` ahead of the `cmp`, and inlined at the edge the
  // recovered C calls `f2` only in the `else`; a `switch_br` arm hides it the same way.
  // Materializing puts it back at the position the asm executed it. Sole-use only in
  // practice — a second use already materialized above.
  //
  // And the same under the ops it is inlined into (`ridesEdge`): `f1(a0) - v` riding a
  // do-while's exit edge renders the call after the loop, once, where the body ran it every
  // iteration; riding the back edge of a loop that also exits elsewhere it renders in an arm;
  // riding two edge args it renders twice. And one op reading it twice spells it twice
  // (`spelledTwice`).
  if (once && (edges.branchArgFed.has(r) || reach.ridesEdge(op) || reach.spelledTwice(op))) {
    materialize.add(op);
    return;
  }
  // …and a `&&`/`||` skips its guarded operand the same way, without a branch of its own to
  // give it away. Two independent facts. A def DOMINATES its uses (ir/verify.ts), so a call
  // or a qualified read the connective reads ran on every path that evaluates it, while the
  // inlined C runs it on fewer — agbcc compiles `do { r = cb(p); } while (i++ <= n && r !=
  // 0);` to a `bl cb` ahead of both compares. And the DEF is where to put it back because a
  // counted op is `speculationUnsafe`, so no fold lifted one into this cone
  // (raise/shortcircuit.ts refuses an arm that holds one; structure.ts declines on a read
  // placed after the folds ran). `opaque`, the other hoist-unsafe
  // op with a result, needs no placement — neither position spells compilable C — and a
  // bottom test holding one still declines in `testSkipsAnEffect`, which is that guard's
  // remaining population.
  if (once && scopes.shortCircuitGuarded.has(r)) {
    materialize.add(op);
    return;
  }
  // Live across a LOOP neither side belongs to: the access ran before the loop and the
  // value crossed it in a callee-saved register (hipress's `keep = p[1]`, homed in r8 and
  // touched only by `mov`). Rendering at the use would re-schedule the access to the far
  // side of the loop — the same refusal liveAcrossCall makes for a call, applied to a loop.
  if (loops.liveAcrossLoop(op, r, consumers)) {
    materialize.add(op);
    return;
  }
  // ── DEF-BLOCK PLACEMENT (readsStayWhereWritten; see AnalyzeOptions) ──────────────────
  // Every render in a block this one strictly dominates, with a branch between ⇒ the asm
  // read once above that branch, and re-spelling the read there reproduces it. ONE render
  // suffices — the short-circuit-into-a-call shape has exactly one — and an unresolvable
  // render position refuses, as everywhere else. Both memory reads, spelled positively: a
  // `call` is the enclosing arm's other member and has its own execute-once rules above.
  if (
    (op.opcode === 'load' || op.opcode === 'aload') &&
    opts.readsStayWhereWritten &&
    dom &&
    !loops.multiBlockHeaders.has(b) &&
    !scopes.shortCircuitGuarded.has(r) &&
    !scopes.onlyFeedsBlockParams(r)
  ) {
    const at = consumers.map((c) => render.emitPos(c));
    const rb = at.some((p) => p === null) ? null : [...new Set(at.map((p) => p!.blk))];
    if (
      rb &&
      rb.length > 0 &&
      rb.every((x) => x !== b && dom.get(x)!.has(b)) &&
      !preheaderOfRenderLoop(loops.loopBodies, b, rb) &&
      !fallThroughSeam(predsOf, b, rb)
    ) {
      materialize.add(op);
      return;
    }
  }
  // Address-home variation: a multi-render load THROUGH a base this variation homed re-reads what the
  // asm read once into the register the home just reproduced — home the value too, at the
  // load's own position. Only through variation-homed bases (the fixpoint's later sweep sees them
  // even though reverse order visits the load first); the general multi-render re-read stays
  // the default rule below. addressHomedBases registers on the same sweep that materializes the
  // base — safe because no other rule can pre-empt a value the variation would home: base-slot-only
  // means no successor-arg use (outside copyInterdependent's read set), and the variation's scope
  // excludes consts, the const arm's only clientele.
  if (
    opts.homeSharedAddresses &&
    op.opcode === 'load' &&
    consumers.length > 1 &&
    state.addressHomedBases.has(op.operands[0]) &&
    !loops.multiBlockHeaders.has(b)
  ) {
    materialize.add(op);
    return;
  }
  // A MULTI-RENDER load re-reads memory at each render — which is exactly what the original
  // per-use source spelling did (`while (*s != EOS) *d = *s;` reads *s twice per iteration),
  // so it is sound iff every render still sees the def-time memory: NO write anywhere
  // between the def and ANY render (cycle-aware, conservative write set). Otherwise a temp.
  //
  // WHERE it renders. Without the variation: one position per consumer, and a consumer with no
  // single position (its own value renders in several places) refuses. With the variation a load
  // resolves the whole SET instead — the second half of the value-home defect, where the
  // local is invented not by a barrier but because the pure expression downstream is itself
  // duplicated (`gOut = (gValue << 1) + gValue; return (gValue << 1) + gValue;`). Never for a
  // call or a marked read: several positions there mean several executions.
  const poss =
    opts.rereadGlobals && !once
      ? render.emitPositions(op)
      : consumers.length > 1
        ? consumers.map((c) => render.emitPos(c))
        : [render.emitPos(consumers[0])];
  if (!poss || poss.some((p) => p === null)) {
    materialize.add(op);
    return;
  }
  // A named helper op bars it too, as it bars the single render below: it is the call the asm
  // made, and a value read before it and used after it was read once and kept across it
  // (`v = gB; t = v / n; … q[1] = v;` is one `ldr` ahead of the `bl __divsi3`).
  if (poss.length > 1) {
    const writes = barsThisRead ?? effectful;
    const isWrite = (x: Op): boolean => writes(x) || namedHelper(materialize, x);
    if (poss.some((p) => memWriteBetween(op, p!, isWrite))) {
      materialize.add(op);
    }
    return;
  }
  const pos = poss[0]!;
  const access: PlacedAccess = { op, once, sites, pos, ownPart: partOf(render, op), barsThisRead };
  // A CROSS-BLOCK call or qualified read would run on the render block's paths instead of
  // its own — always materialize. Within its own block it is judged like everything else, by the
  // barrier scan below.
  if (once && pos.blk !== b) {
    materialize.add(op);
    return;
  }
  // Otherwise: inline only if no barrier stands on any def-avoiding def→render path.
  if (memWriteBetween(op, pos, (x) => isBarrier(rules, materialize, access, x))) {
    materialize.add(op);
  }
}

/** A helper op the helper clause named, or a divide the exit rule did, is a pre-update home too
 *  when its value reads a loop variable and is read where the update has run. Named, it lifts the
 *  loop the pre-update hazard declines, in a body of any size — so the structurer's refusal on
 *  homes (`preUpdateHomes`) must see it, as it sees the escape rule's.
 *  KNOWN GAP: `readAfterUpdate` asks of the op's own consumers, so a divide whose value leaves the
 *  loop only through a body op it feeds (`t + 1`) is not a home. Walked through that op, it would
 *  be one, and the refusal would decline every such loop over a counter the function takes as a
 *  parameter: its post-loop names include the entry block's. */
function namePreUpdateHelpers(rules: MaterializeRules, state: MaterializeState): void {
  const { uses, render, loops } = rules;
  for (const op of state.materialize) {
    const r = op.results[0];
    if (!r || state.preUpdateHomes.has(op) || !(isHelper(op) || state.exitDivides.has(op))) {
      continue;
    }
    const consumers = render.consumersOf(op);
    if (
      loops.bottomTested.some(
        (L) =>
          L.body.has(uses.opBlock.get(op)!) && loops.readAfterUpdate(L, r, consumers) && loops.readsPreUpdate(L, op, r),
      )
    ) {
      state.preUpdateHomes.add(op);
    }
  }
}

/** Every stage `analyze` runs ahead of its fixpoint, over an empty `MaterializeState`. */
function analysisStages(
  fn: Fn,
  returnsVoid: boolean,
  opts: AnalyzeOptions,
): {
  liveIn: Map<Block, Set<Value>>;
  reachFrom: (b: Block) => Set<Block>;
  reachAvoiding: (from: Block, avoid: Block) => Set<Block>;
  state: MaterializeState;
  rules: MaterializeRules;
} {
  const { dom } = opts;
  const uses = indexUses(fn, returnsVoid);
  const edges = edgeArgUses(fn, dom ?? dominators(fn));
  const liveIn = blockLiveIn(fn, returnsVoid);
  const state: MaterializeState = {
    materialize: new Set(),
    preUpdateHomes: new Set(),
    exitDivides: new Set(),
    addressHomedBases: new Set(),
  };
  const { materialize } = state;
  const render = makeRenderModel(uses, materialize);
  const reach = makeInlineReach(uses, edges, materialize);
  const { reachFrom, reachAvoiding } = makeReach();
  const memWriteBetween = makeMemWriteBetween({ opBlock: uses.opBlock, opIndex: uses.opIndex, reachAvoiding });
  const defOf = opts.defs ?? defOpMap(fn);
  const predsOf = predecessors(fn);
  const loops = makeLoopRules({ fn, dom, predsOf, liveIn, uses, defOf, render, materialize });
  const scopes = homeScopes({ fn, returnsVoid, opts, uses, defOf, predsOf, loops, memWriteBetween });
  const copyInterdependent = copyInterdependentValues(fn, defOf);
  const rules = {
    opts,
    uses,
    edges,
    render,
    reach,
    loops,
    scopes,
    defOf,
    predsOf,
    memWriteBetween,
    copyInterdependent,
  };
  return { liveIn, reachFrom, reachAvoiding, state, rules };
}

export function analyze(fn: Fn, returnsVoid: boolean, opts: AnalyzeOptions = {}): StructureAnalysis {
  const { liveIn, reachFrom, reachAvoiding, state, rules } = analysisStages(fn, returnsVoid, opts);
  const { materialize, preUpdateHomes } = state;
  const { uses, render, loops } = rules;
  // Decide in REVERSE program order so a consumer's own materialization is settled before any
  // producer asks for its emit position (SSA: uses follow defs in dominance/layout order) — and
  // iterate to a fixpoint for IR whose block layout does not follow dominance (hand-built IR):
  // materialize only GROWS, and growing it only moves render positions closer / adds barriers,
  // so the loop is monotone and converges.
  //
  // Then the same fixpoint again with the pre-update escape rule on. The rule stops its walk at a
  // materialized def, so it must see every name the other rules give; it adds its homes on the first
  // sweep, and the rest of the phase is the other rules settling around them.
  let escapePhase = false;
  for (let sizeBefore = -1; sizeBefore !== materialize.size || !escapePhase;) {
    if (sizeBefore === materialize.size) {
      escapePhase = true;
    }
    sizeBefore = materialize.size;
    render.invalidate(); // both render-position caches read `materialize`, which just grew
    for (let bi = fn.blocks.length - 1; bi >= 0; bi--) {
      const b = fn.blocks[bi];
      for (let oi = b.ops.length - 1; oi >= 0; oi--) {
        const op = b.ops[oi];
        if (materialize.has(op)) {
          continue;
        }
        // A call needs no rule: read outside its block it is named by `nameAccess`'s cross-block rule.
        const er = op.results[0];
        if (
          escapePhase &&
          op.opcode !== 'call' &&
          er &&
          uses.useSitesOf.has(er) &&
          loops.escapesAheadOfUpdate(op, er, render.consumersOf(op))
        ) {
          materialize.add(op);
          preUpdateHomes.add(op);
          continue;
        }
        if (op.opcode !== 'call' && op.opcode !== 'load' && op.opcode !== 'aload') {
          namePureOp(rules, state, op, b, escapePhase);
        } else {
          nameAccess(rules, state, op, b);
        }
      }
    }
  }
  namePreUpdateHelpers(rules, state);
  return {
    useSitesOf: uses.useSitesOf,
    opIndex: uses.opIndex,
    opBlock: uses.opBlock,
    liveIn,
    materialize,
    preUpdateHomes,
    reachFrom,
    reachAvoiding,
    emitPos: render.emitPos,
    memWriteBetween: rules.memWriteBetween,
  };
}

/** Internal surface for this module's own tests, and for nothing else. `@asmlift/core` exports
 *  every source path under `./*`, so a plain `export` here would put the stages `analyze` runs into the
 *  package's public API, where no consumer should be able to depend on them. The name says what it
 *  is; nothing in `src` reads it. */
export const __testing = {
  analysisStages,
  blockLiveIn,
  indexUses,
  edgeArgUses,
  makeRenderModel,
  makeLoopRules,
  namePureOp,
  nameAccess,
};
