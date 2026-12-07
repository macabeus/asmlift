// asmlift IR — the access discipline: which ops the recompile must run where, and as often as, the
// asm ran them, and the questions every pass asks about that.
//
// Two kinds of fact meet here. The registry's flags (ir/opcodes.ts `OpSig`: `effects`, `reads`,
// `traps`) are facts about an OPCODE. A PLACEMENT is a fact about one OP, decided once by the pass
// that knew it: `call` is its own opcode; `helper` is the stamp `runtime-helpers.ts` `helperOp` puts
// on a value op the asm computed by calling a runtime routine; `device` is the `volatile` a frontend
// puts on a memory access, decided by pins — the device pin (frontend/device-pins.ts), for an
// access of a device register, and beside it the kept-store pin, for a store at ANY address the
// machine kept where the compiler deletes a redundant one (`pinOverwrittenStores`), or whose reload
// it kept past a store of the cell's bytes in another alias set, which cse would forward across
// (`pinKeptDeadStores`); the dead-read
// pin (frontend/dead-reads.ts), for a read at ANY address whose value the lifted function never
// uses; and the poll-read pin (frontend/poll-reads.ts); `declared` is the
// stamp raise/declared-volatile.ts puts on an access of an object the symbol map declares volatile —
// a read only where the compiler could have made it of a `volatile` — as the lift is made and again
// when structuring starts. Every question below takes the op, so a pass
// asks one question instead of re-deriving the combination, and `PLACEMENT_ANSWERS` is the one
// place a placement's answers are written, the attrs a rebuilt op carries it by among them.
//
// A new placement is three edits: its `Placement` member with a `PLACEMENT_ANSWERS` row, the
// `placedAt` clause that reads its stamp, and its key in contracts.ts `assertEffectsPreserved`,
// whose switch over `placedAt` does not compile until the member is keyed or answered as uncounted.
//
// NAMED RESIDUE. The sites below ask a registry question where a placement could change the answer,
// and keep the registry's answer. DELIBERATE: the placement does not bear on what the site asks.
// GAP: it does, and some input gets a wrong answer.
//
//   `speculationUnsafe` answers no for a plain read — DELIBERATE, argued at the function — and for
//   a trapping divide — GAP: raise/shortcircuit.ts hoists one the structurer may name above its guard.
//   A QUALIFIED read is one `qualified` answers yes for.
//   Two qualified reads commuting (`orderSensitive` without `effectful` on either side):
//     pattern/engine.ts `reordersUnsequenced` — DELIBERATE: the structurer's barrier scan names the
//       first of two qualified reads the fold would join in one expression.
//     structure/hazards.ts `movesPast` — DELIBERATE: the analysis names a qualified read another
//       qualified read stands between it and its render, so the scan never weighs two.
//   `effectful` as the barrier a read may not cross, without `isBarrier`'s helper and qualified-read
//   clauses (structure/analysis.ts):
//     structure/analysis.ts `writeBetween`, `standsOnMovableRead`, the multi-render rule — DELIBERATE:
//       each asks about a memory write, and a qualified read writes nothing.
//   The `call` placement alone, in structure/analysis.ts:
//     `callPos` — DELIBERATE: it asks which values live across the registers a call clobbers.
//     `readCone`, `isHomeableDef`, `copyInterdependentValues` — DELIBERATE: a qualified read is a
//       `load` there, which each already stops at.
//   `effectful` as block purity — structure.ts's exit ownership, preheader claim, header purity,
//   copied `ret` target, `ends` and latch effect roots; structure/hazards.ts `testSkipsAnEffect`;
//   structure/redundant-test.ts `testRereadsOnly` — DELIBERATE: a qualified read renders with its
//   block, once on each path that runs the block, or declines upstream.
//     raise/divpow2.ts's bias arm — GAP: the arm is deleted, and a dead qualified read in it with it.
//   And three accesses the deciders leave unplaced, where a placement would change an answer — GAP:
//     a device store a pinned read of the same cell re-reads in a loop, under the per-object policy
//       (frontend/device-pins.ts's header argues it);
//     a read of a map-declared volatile object through a base that reaches no name — a pointer
//       walked along the object in a loop, a join of two different addresses in it
//       (raise/declared-volatile.ts);
//     a read the stamp cannot place by byte — a runtime index, an `aload` — of an object the map
//       qualifies only some members of, which may reach a plain member (symbols.ts
//       `declaresVolatile`).
import type { Block, Op, Value } from './core';
import { MEM_BASE_OPS, type OpSig, opSig } from './opcodes';

/** Why an op must run where the asm ran it. */
export type Placement = 'call' | 'helper' | 'device' | 'declared';

/** Where a qualified access's spelling carries its `volatile`: on a cast of its own address, or
 *  through the declaration of the object it names. */
export type Qualifier = 'cast' | 'declaration';

/** The attr raise/declared-volatile.ts stamps a `declared` access with. */
export const DECLARED_VOLATILE = 'declaredVolatile';

interface PlacementAnswers {
  /** spelled even when nothing reads the result */
  keptWhenDead: boolean;
  /** never run on a path that did not run it */
  speculationUnsafe: boolean;
  /** each render is one more execution, so it renders once on every path the asm ran it on */
  counted: boolean;
  /** an access whose spelling must carry `volatile`, and where it carries it */
  qualifiedBy: Qualifier | null;
  /** the attrs that put this placement on an op a pass builds to stand for `from` */
  carried: (from: Op) => Op['attrs'];
}

const PLACEMENT_ANSWERS: Readonly<Record<Placement, PlacementAnswers>> = {
  // The registry's `effects` flag gives a call the first two answers on its own, and its opcode is
  // its placement, which an op built to stand for it does not inherit.
  call: { keptWhenDead: true, speculationUnsafe: true, counted: true, qualifiedBy: null, carried: () => ({}) },
  // The value the helper computes is pure: nothing observes a divide nobody reads, a fold that
  // moves one under a guard drops the stamp (`forgetHelperPlacement`), and agbcc computes one
  // spelled twice once (`a / n + a / n` is one `bl __divsi3`).
  helper: {
    keptWhenDead: false,
    speculationUnsafe: false,
    counted: false,
    qualifiedBy: null,
    carried: (from) => ({ helper: from.attrs.helper }),
  },
  // The access is what is observable, not the value it yields, so its spelling is qualified.
  device: {
    keptWhenDead: true,
    speculationUnsafe: true,
    counted: true,
    qualifiedBy: 'cast',
    carried: () => ({ volatile: true }),
  },
  declared: {
    keptWhenDead: true,
    speculationUnsafe: true,
    counted: true,
    qualifiedBy: 'declaration',
    carried: () => ({ [DECLARED_VOLATILE]: true }),
  },
};

/** Every placement stamp an op carries, the one that places it first. An op can carry two: a read
 *  of an object the map declares volatile is `declared` and, kept by the lift's own pin (frontend/
 *  dead-reads.ts, frontend/device-pins.ts), `device` too.
 *
 *  A declaration that qualifies the object places the access before a lift's own stamp does: both
 *  say the access is `volatile`, and the declaration is the spelling the source used, so the
 *  access counts and spells as the object's (raise/declared-volatile.ts re-derives it per map, and
 *  under a map that declares nothing the lift's stamp places it again — which is why a rebuild
 *  carries both, `carryDiscipline`). */
function stampsOf(op: Op): Placement[] {
  if (op.opcode === 'call') {
    return ['call'];
  }
  const stamps: Placement[] = [];
  if (MEM_BASE_OPS.has(op.opcode) && op.attrs[DECLARED_VOLATILE] === true) {
    stamps.push('declared');
  }
  if (MEM_BASE_OPS.has(op.opcode) && op.attrs.volatile === true) {
    stamps.push('device');
  }
  // An `opaque` carries `helper` too, naming the call nothing could fold (`refuseUnmodelledHelpers`);
  // it is no value op, and its `effects` flag already places it.
  if (op.opcode !== 'opaque' && typeof op.attrs.helper === 'string') {
    stamps.push('helper');
  }
  return stamps;
}

/** The placement an op carries, or null for an op that may render wherever its value is used. */
export function placedAt(op: Op): Placement | null {
  return stampsOf(op)[0] ?? null;
}

const answered = (op: Op, q: 'keptWhenDead' | 'speculationUnsafe' | 'counted'): boolean => {
  const p = placedAt(op);
  return p !== null && PLACEMENT_ANSWERS[p][q];
};

/** Where this access's spelling carries the `volatile` the recompile needs to make it where, and as
 *  often as, the asm did — or null for an op whose spelling needs none. A spelling through the
 *  declaration needs a cast's qualifier too wherever it reaches the object through a cast, since a
 *  cast's pointee drops the declaration's qualifiers (l3/volstore.ts `castOffDeclaration`). */
export function qualifiedBy(op: Op): Qualifier | null {
  const p = placedAt(op);
  return p === null ? null : PLACEMENT_ANSWERS[p].qualifiedBy;
}

/** Must this access's spelling carry `volatile`? */
export function qualified(op: Op): boolean {
  return qualifiedBy(op) !== null;
}

const sigOf = (op: Op): OpSig | undefined => opSig(op.opcode);

/** Does each render of this op execute it — a call, or a qualified access? Such an op is spelled
 *  once on every path the asm ran it on, at the position it ran: named where a second use, an edge
 *  or another block would render it again or elsewhere. */
export function counted(op: Op): boolean {
  return answered(op, 'counted');
}

/** Has an observable side effect: a memory write, a call, an unmodelled instruction. The question a
 *  block-purity test asks, and the write a memory read may not cross. */
export function effectful(op: Op): boolean {
  return sigOf(op)?.effects === true;
}

/** May a dead result be deleted? Registered, no effect, not control flow, and not an op whose
 *  placement keeps it. A memory read whose value the RAW lift never uses is never asked: the
 *  frontend stamps it `volatile` first (frontend/dead-reads.ts), because a compiler deletes every
 *  plain read nobody uses, so one still in the target was qualified. What reaches this question
 *  plain is a read only asmlift's own rewrites orphaned, or one that pass's gates refused. */
export function deletableWhenDead(op: Op): boolean {
  const sig = sigOf(op);
  return !!sig && !sig.effects && !sig.terminator && !answered(op, 'keptWhenDead');
}

/** THE DEAD OPS of these blocks: each op `deletableWhenDead` answers yes for whose single result no
 *  op outside the set reads, as an operand or as a successor's argument, to a fixed point. The ONE
 *  definition of dead: pattern/engine.ts `dce` deletes exactly this set, and the dead-read pin
 *  (frontend/dead-reads.ts) asks it of the raw lift before anything is deleted, so the pin's "dead"
 *  cannot drift from what the pass would delete.
 *
 *  `usesOperands` says whether an op's operands are uses at all. Every op's are, for `dce`; the pin
 *  passes the one exception a declaration makes: the `ret` of a function its own prototype declares
 *  void, whose operand the structurer suppresses (structure/analysis.ts `indexUses`).
 *
 *  `joinUses` says whether a block parameter uses the arguments it is passed whatever reads it.
 *  Each does, for `dce`, which deletes no parameter. One that does not uses them only where a kept
 *  op reads it, as an operand that counts or as an argument to a parameter that is used: the pin
 *  passes the joins that carry a value to that unused `ret` operand. */
export function deadOps(
  blocks: readonly Block[],
  usesOperands: (op: Op) => boolean = () => true,
  joinUses: (param: Value) => boolean = () => true,
): Set<Op> {
  const dead = new Set<Op>();
  let changed = true;
  while (changed) {
    changed = false;
    const used = new Set<Value>();
    const feeds: [Value, Value][] = [];
    for (const b of blocks) {
      for (const op of b.ops) {
        if (dead.has(op)) {
          continue;
        }
        if (usesOperands(op)) {
          for (const o of op.operands) {
            used.add(o);
          }
        }
        for (const s of op.successors) {
          s.args.forEach((a, i) => {
            const param = s.block.params[i] as Value | undefined;
            if (param === undefined || joinUses(param)) {
              used.add(a);
            } else {
              feeds.push([param, a]);
            }
          });
        }
      }
    }
    // An argument is used where its parameter is, to a fixed point over the joins.
    for (let grew = feeds.length > 0; grew;) {
      grew = false;
      for (const [param, a] of feeds) {
        if (used.has(param) && !used.has(a)) {
          used.add(a);
          grew = true;
        }
      }
    }
    for (const b of blocks) {
      for (const op of b.ops) {
        if (!dead.has(op) && deletableWhenDead(op) && op.results.length === 1 && !used.has(op.results[0])) {
          dead.add(op);
          changed = true;
        }
      }
    }
  }
  return dead;
}

/** Must the structurer still SPELL this op when nothing consumes its result — an effect, or a
 *  memory read?
 *
 *  The read half points the opposite way from `deletableWhenDead`, and both are right. That one is
 *  the C claim: nothing observes a load nobody reads. This one is the COMPILER claim: an optimizing
 *  compiler deletes every dead read it is allowed to delete, so one still in the target is evidence
 *  the source's access was `volatile`. A yes here only says the op may not be dropped silently;
 *  whether the read was `volatile` is decided once, by the dead-read pin (frontend/dead-reads.ts),
 *  and the caller spells a read only where it is `qualified` (structure.ts `volatileQualifiable`),
 *  dropping one the pin left plain.
 *
 *  Its own function and not `orderSensitive`, though the two agree on every registered opcode: they
 *  ask different questions, and a registry change that splits them is a decision to make at each. */
export function spelledWhenDead(op: Op): boolean {
  const sig = sigOf(op);
  return !!sig && (!!sig.effects || !!sig.reads);
}

/** May this op NOT be speculated — run on a path that did not run it? An effect, or an op whose
 *  placement forbids it.
 *
 *  A plain memory read answers no, and that is the answer worth arguing. The consumer is
 *  raise/shortcircuit.ts, which hoists an arm's body into the block above, and the structurer
 *  inlines an unnamed value back into the `&&`/`||` right-hand side, where C's own short circuit
 *  re-guards it. Answering yes for plain reads refuses every connective whose arm reads memory,
 *  which branch-shortcircuit.test.ts's `refusals` pin. A qualified read is the read the re-guard
 *  argument does not cover — it moves an access, not a value — so its placement answers yes.
 *
 *  The trapping divides answer no as well, and there the re-guard argument does NOT carry: a hoisted
 *  `sdiv` the structurer NAMES becomes an unconditional statement. `reevalUnsafe` answers yes for
 *  them, so the pre-update sink is not exposed to it.
 *
 *  THE EXEMPTION IS NOT TRANSFERABLE. A consumer asking "would gcc have speculated this arm above a
 *  compare", where nothing re-guards anything, must refuse single-load arms (`gcc/jump.c:483`'s
 *  `! may_trap_p`); `raise/narrowlocal.ts` asks `reevalUnsafe`, and asking this instead loses
 *  `synthetic:mergeldcast:agbcc` its byte match. Ask this only where a C-level re-guard at the new
 *  point actually holds. */
export function speculationUnsafe(op: Op): boolean {
  return effectful(op) || answered(op, 'speculationUnsafe');
}

/** Does this op's answer depend on WHERE it runs on one path? An effect (its order against other
 *  effects is observable) or a memory read (it answers whichever stores ran before it). */
export function orderSensitive(op: Op): boolean {
  const sig = sigOf(op);
  return !!sig && (!!sig.effects || !!sig.reads);
}

/** May this op NOT be re-evaluated at another program point — order-sensitive, or trapping? The trap
 *  half separates it from `orderSensitive`: it matters only when the new point can be reached on a
 *  path the old one was not. A collapsed switch re-renders a test block's ops at their uses, each
 *  dominated by the def, so on a subset of the original paths — a narrowing, never a speculation —
 *  and asks `orderSensitive` instead. */
export function reevalUnsafe(op: Op): boolean {
  const sig = sigOf(op);
  return !!sig && (!!sig.effects || !!sig.reads || !!sig.traps);
}

/** Drop the `helper` placement from an op a pass moves out of the block the asm called it in, and
 *  return the op. The stamp is read as WHERE the call ran, so an op moved elsewhere must stop
 *  claiming it and renders as the pure value it computes. raise/shortcircuit.ts hoists a `&&`/`||`
 *  guarded arm's body above the branch, and there C's short circuit re-guards the op at its use:
 *  agbcc's `if (a > 0 && k / n != 0)` runs the `bl __divsi3` under the first compare, and named at
 *  its hoisted def it would divide on the path the `&&` skips. */
export function forgetHelperPlacement(op: Op): Op {
  if (placedAt(op) === 'helper') {
    const { helper: _, ...rest } = op.attrs;
    op.attrs = rest;
  }
  return op;
}

/** `attrs`, plus every placement stamp of `from`, for an op a pass builds to stand for `from`: a
 *  memory access keeps its `volatile` and its `declared` stamp, a value op its `helper`. Every op
 *  rebuilder carries the stamps through here, so a placement decided once is not lost to a rebuild
 *  that forgot to copy it. EVERY stamp, not only the one that places the op: a read carrying both
 *  `declared` and `device` that kept only `declared` would be left plain — and deleted as dead — by
 *  a later stamp that no longer finds the declaration. */
export function carryDiscipline(from: Op, attrs: Op['attrs']): Op['attrs'] {
  return stampsOf(from).reduce((acc, p) => ({ ...acc, ...PLACEMENT_ANSWERS[p].carried(from) }), attrs);
}
