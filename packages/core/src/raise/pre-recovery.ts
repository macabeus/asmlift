// asmlift — the pre-recovery raise-pass sequence, as ONE shared ordered list.
//
// These recognizers run AFTER idiom-pattern folding and BEFORE type recovery, each rewriting the IR
// into a form recovery/structuring can reason about. Their ORDER and per-pass `dce`/gating semantics
// are load-bearing; this module is the single source of truth — add a pass HERE and every caller
// (pipeline, rank, report) picks it up. A pass added to one call site alone leaves the others
// hitting the unlowered op → a spurious noncompile.
//
// Callers supply an `afterPass` hook for their own per-pass concern (pipeline's raiseRecovered and
// rank's score-probe both verify; the report's trace entries ride pipeline's hook). The `dce` after a
// pass that changed the IR is INTRINSIC to the pass (it declares whether it leaves dead ops) and lives
// in the driver.
import { Block, Fn } from '../ir/core';
import { simplifyTrivialPhis } from '../ir/simplify';
import { NOT_FCMP_PATTERNS, applyPattern, dce } from '../pattern/engine';
import { type FnProto, declaresVoidReturn } from '../proto';
import type { TargetDescription } from '../target';
import { readDeclaredMembers } from './aggmembers';
import { recognizeArrays } from './arrays';
import { recognizeConsts } from './const';
import { recognizeDivPow2, recognizeSremPow2 } from './divpow2';
import {
  type PoolOrder,
  type ScaleRecord,
  emptyScaleRecord,
  foldScaledExtensions,
  foldsShiftPairCasts,
  poolOrderOf,
  restoreUnclaimedScales,
} from './extscale';
import { recognizeFloatHelpers } from './floathelpers';
import { numberPureValues } from './gvn';
import { recognizeMagicDivision } from './magicdiv';
import { memberWalks, recognizeMemberArrays } from './memberarrays';
import { rerootNarrowReads } from './narrow';
import { type MergeShape, mergeShapes, narrowBlockLocals } from './narrowlocal';
import { fuseParamPairs, refuseSplitWideParams } from './pairparams';
import { PARAM_READER_WIDTH_GATES, PARAM_WIDTH_GATES, narrowEntryParams, narrowExtendedParams } from './paramwidth';
import { type BranchShortCircuitOptions, recognizeBranchShortCircuit, recognizeShortCircuit } from './shortcircuit';
import { recognizeSoftDiv } from './softdiv';
import { seedNarrowStoreSigns } from './storesign';
import { recognizeStructArrays } from './struct-arrays';
import {
  type DisplacedOptions,
  type StructOptions,
  declaredIntegerPointerWords,
  foldDisplacedAccesses,
  recognizeStructs,
} from './structs';
import { TRUNC_LOAD_GATES, foldTruncatedLoads } from './truncload';
import { recognizeWideHelpers, refuseUnmodelledHelpers } from './widehelpers';

/** Per-call options for the pass list — ONE field per pass that takes any, named for the pass, so
 *  a caller reads which recognizer it is steering and a pass that takes none says so by absence.
 *  A field here selects between spellings its pass can already produce; none of them relaxes a
 *  soundness refusal, and each recognizer documents its own. */
export interface PreRecoveryOptions {
  /** raise/shortcircuit.ts `recognizeBranchShortCircuit` — the connective-vs-comparison-tree question. */
  shortCircuit?: BranchShortCircuitOptions;
  /** raise/paramwidth.ts `narrowExtendedParams` — the `/narrow-param` lift. */
  paramWidth?: ParamWidthOptions;
  /** raise/structs.ts `foldDisplacedAccesses` — the `/far-cast` lift. */
  displaced?: DisplacedOptions;
  /** raise/structs.ts `recognizeStructs` — the `/narrow-member` lift. */
  structs?: StructOptions;
  /** the context's own entry for this function (proto-context.ts `ownContextEntry`), where no stated
   *  prototype (`self`) is in hand: read by raise/floathelpers.ts, as the declaration a
   *  candidate that includes the header is compiled against, so no argument word or return it types
   *  an integer is read as a float; and by raise/structs.ts `recognizeStructs`, so no parameter it
   *  types a pointer to an integer is offered as a struct (`/narrow-member`). Every other pass
   *  bounds by it softly or not at all. */
  ownContext?: FnProto;
}

export interface ParamWidthOptions {
  /** also narrow a parameter every reader of which is an extension (`/narrow-param`) */
  extendedReaders?: boolean;
  /** called when a lift without `extendedReaders` has a parameter that would narrow with it */
  onExtendedReaders?: () => void;
  /** called when the `extendedReaders` lift narrows a parameter whose width no prototype declares */
  onUndeclaredWidth?: () => void;
}

/** CFG facts read off the function ONCE, before the first pass below rewrites it.
 *
 *  A pass that judges the SHAPE agbcc emitted cannot read that shape off `fn` when its turn comes:
 *  by then divpow2 has deleted a block, both short-circuit folds have rewritten edges, and the
 *  eight `dce: true` passes have changed op counts. So the driver reads it here and hands it down. */
export interface PreRecoveryFacts {
  /** the join shape of every block, for raise/narrowlocal.ts's `edge-extends` and, downstream of
   *  pre-recovery entirely, raise/retsink.ts's `pre-diamond`. Blocks a later pass creates are
   *  absent, and absent reads as "no diamond" — the refusing direction, in both readers. */
  mergeShapes: Map<Block, MergeShape>;
  /** which entry-block ops the machine ran after its first pool-loaded address, for
   *  raise/extscale.ts's behind-a-pool-load record. Read HERE because `addrnum`, the first pass,
   *  hoists duplicated addresses to the head of the entry block and that order is gone after it. */
  poolOrder: PoolOrder;
  /** THE ONE FACT A PASS WRITES rather than the lift: what raise/extscale.ts's fold made, for the
   *  two passes after it that read it — paramwidth's `fused-behind-pool` gate and
   *  `extscale-restore`. Empty until the fold runs. */
  scales: ScaleRecord;
}

export interface PreRecoveryPass {
  /** stable id — also the report's trace-stage key. */
  id: string;
  /** run the recognizer; returns a truthy value (a change count, or `true`) iff it CHANGED the IR.
   *  `self` is the prototype the caller supplied for the function being raised — read only by
   *  parameter-width, which checks its inference against a declared width. `lifted` is the
   *  pre-pass snapshot — read by narrow-local (its CFG) and scaled-extension (its entry order) —
   *  plus the fold's record, which scaled-extension writes and parameter-width and
   *  scaled-extension-restore read. */
  run: (
    fn: Fn,
    self: FnProto | undefined,
    opts: PreRecoveryOptions,
    target: TargetDescription,
    lifted: PreRecoveryFacts,
  ) => number | boolean;
  /** run `dce` after this pass changes the IR (the pass declares it leaves dead ops behind). */
  dce: boolean;
  /** optional target gate (soft-div only fires on a no-hardware-divide target — see raise/softdiv.ts). */
  gate?: (target: TargetDescription) => boolean;
}

/** THE ordered pre-recovery pass list — the single source of truth shared by pipeline / rank / report.
 *  address-numbering → const-materialize → magic-division → pow2-division → pow2-remainder →
 *  soft-division → scaled-extension → store-sign → array-legalize → truncated-load → struct-array →
 *  member-array → struct-pointer → short-circuit → branch-short-circuit → narrow-reads →
 *  narrow-local → parameter-width → scaled-extension-restore.
 *  See each recognizer's file for the rationale. */
export const PRE_RECOVERY_PASSES: PreRecoveryPass[] = [
  // FIRST: collapsing duplicate address definitions removes block params every later recognizer
  // would otherwise have to reason around, and it can only shrink the value graph.
  {
    id: 'addrnum',
    // Numbering alone is not enough and not safe to ship alone: collapsing the duplicates leaves a
    // block param whose edges now all carry one value, and the structurer still destroys THAT into
    // a local (it only reuses a name a carrier already has, and an inlined `gaddr` has none).
    // Numbering alone cost kleod:UpdateHUDCounterDisplay its match (measured on kleod's
    // kl-eod-decomp rows, retired 2026-09-13), so the pair is the atomic unit, expressed as a body
    // rather than a sum of two unrelated counts. It was NOT monotone, which is worth knowing before
    // tuning either half: dropping the cleanup IMPROVED kleod:ConfigureEntityBehavior and
    // kleod:CountCollectedGems, neither of them near matching then.
    run: (fn) => {
      const n = numberPureValues(fn);
      return n + simplifyTrivialPhis(fn);
    },
    dce: false,
  },
  { id: 'const', run: recognizeConsts, dce: true },
  { id: 'magicdiv', run: recognizeMagicDivision, dce: true },
  // Position is NOT load-bearing, unlike its neighbours above and below, and saying so is the point:
  // no other pass can see this shape. magicdiv matches a `mulh` DAG; both short-circuit folds require
  // a boolean const arm or a `cond_br`-terminated second block, and this diamond has an `add` arm
  // ending in `br`. Verified by running it before and after each of them — same result. It sits
  // beside magicdiv so that a reader looking for division recovery finds both together.
  { id: 'divpow2', run: recognizeDivPow2, dce: true },
  // …and its remainder sibling, IDO's two-test diamond (raise/divpow2.ts `recognizeSremPow2`): no
  // other pass reads a three-edge merge whose last arm takes a power of two off the mask.
  { id: 'srempow2', run: recognizeSremPow2, dce: true },
  {
    id: 'softdiv',
    run: (fn, _self, _opts, target) => recognizeSoftDiv(fn, target),
    dce: false,
    gate: (t) => !t.capabilities.hwDivide,
  },
  // NOT gated, where `softdiv` is: a float helper computes on floats, which an ISA with no FPU has no
  // instruction for, and the target's runtime table is what says whether it calls one. A pass apart
  // from `widehelpers` because it re-types words as floats — a helper's, a parameter a callee
  // declares `double`, a literal — with its own closed-set refusal, and a single-precision helper
  // is a float helper that is not wide.
  // A fold re-runs the float compares' negation idioms (pattern/engine.ts `NOT_FCMP_PATTERNS`),
  // which ran before there was a float compare to negate.
  {
    id: 'floathelpers',
    run: (fn, self, opts, target) => {
      if (!recognizeFloatHelpers(fn, target, self ?? opts.ownContext)) {
        return false;
      }
      if (NOT_FCMP_PATTERNS.reduce((n, p) => n + applyPattern(fn, p, target), 0) > 0) {
        dce(fn);
      }
      return true;
    },
    dce: false,
  },
  // NOT gated, where `softdiv` is, and the asymmetry is the argument: a soft DIVISION is
  // a division the ISA has no instruction for, so a target with a divider never emits one — while
  // no ISA this repo targets has 64-bit integer arithmetic at all, so a 64-bit helper is software
  // on every one of them whatever `hwDivide` says.
  {
    id: 'widehelpers',
    run: (fn, _self, _opts, target) => recognizeWideHelpers(fn, target),
    dce: false,
  },
  // AFTER the three helper recognizers, because what it refuses is precisely what they declined: a
  // call to a name the target's runtime table carries that none of `softdiv`, `floathelpers` and
  // `widehelpers` folded.
  // Re-emitting the compiler's own runtime call as source is the one failure that MATCHES, so the
  // gap has to be written here rather than left to the backend. See raise/widehelpers.ts.
  //
  // `dce: false` — an `opaque` carries `effects`, so nothing it replaces becomes dead.
  {
    id: 'helperrefuse',
    run: (fn, _self, _opts, target) => refuseUnmodelledHelpers(fn, target),
    dce: false,
  },
  // AFTER it, because the `concat`s it reads are the ones the frontend built at the call the pass
  // above has just rewritten — and because a pair the rewrite refused is a pair this must not fuse
  // into a signature either.
  // It also refuses a declared 64-bit parameter the lift left in halves, which is the one place the
  // fusion's answer is final (`refuseSplitWideParams`).
  {
    id: 'pairparams',
    run: (fn, self) => {
      const fused = fuseParamPairs(fn);
      refuseSplitWideParams(fn, self);
      return fused;
    },
    dce: false,
  },
  // AFTER `const`, which folds a shift pair over a constant to the constant it computes, and BEFORE
  // the three array recognizers, whose input this pass produces: `shl(ext(x), k)` is an element
  // scale they legalize and the fused pair is not. `dce: true` — the `shl` a fold leaves readerless.
  // It reads `lifted.poolOrder`, the entry block's order before `addrnum` hoisted its addresses,
  // and writes `lifted.scales`.
  {
    id: 'extscale',
    run: (fn, _self, _opts, _target, lifted) => foldScaledExtensions(fn, lifted.poolOrder, lifted.scales),
    dce: true,
    gate: foldsShiftPairCasts,
  },
  // BEFORE `arrays` and `struct-arrays`, which carry the stamp into the `astore` they make (and
  // struct-arrays types a field only ever stored from it), and before `structs`, which does the
  // same for a constant-offset field. `member-arrays` overwrites an astore's `signed` with its
  // member's (raise/memberarrays.ts says why). It also re-reads the load of a read-modify-write it
  // stamps as sign-extending — a change to the value that load defines, sound only because the
  // load's one reader is a bitwise op whose one reader is the narrow store (raise/storesign.ts).
  // `dce: false` — it removes no op and leaves none without a reader.
  {
    id: 'storesign',
    run: (fn, self, _opts, target) => seedNarrowStoreSigns(fn, target, self),
    dce: false,
  },
  { id: 'arrays', run: recognizeArrays, dce: true },
  // BEFORE the three struct synthesizers, and that is what the pass is FOR: `raise/structs.ts` is
  // the pass that refuses one offset read at two widths, and it can only see one width per offset
  // if the fold has already run. Below it the fold is dead — moved after `structs`,
  // `pokeemerald:AnimTask_FlashHealthboxOnLevelUp_Step:agbcc` declines again on the same throw.
  //
  // EVERY POSITION ABOVE `structs` IS FREE, and that is measured rather than argued: two full
  // `bench sweep --json` runs, this seat against the entry moved to index 0 — above `addrnum`,
  // `const`, the three division recognizers, `extscale` and `arrays` — agree on all 2,430 records
  // over 1,215 rows, compared by ROW IDENTITY on `src`/`len`/`diag`/`marks`/`asm`. (The 84
  // `af:*:ido7.1` records whose `opts` digest churns between any two sweeps are the corpus-wide
  // defect, which moves whatever anyone does; a LINE diff would report them as disagreement.)
  //
  // So the seat is a READING ORDER rather than a constraint: the three struct synthesizers follow
  // each other here, and a reader looking for what happens to a base's access set finds them
  // together. The one position that LOOKS like a prerequisite is `addrnum` — the fold groups
  // accesses by base VALUE identity, so collapsing duplicate address definitions first reads as
  // one. It is not, and index 0 is the run that shows it.
  //
  // `dce: false` — the rewrite retires nothing (the base keeps its use in the load the fold makes).
  {
    id: 'truncload',
    run: (fn, _self, _opts, target) =>
      foldTruncatedLoads(fn, target.capabilities.endianness === 'little', TRUNC_LOAD_GATES),
    dce: false,
  },
  // struct-arrays AFTER arrays (scalar stride==width shapes are claimed first — see the
  // discriminator note in raise/struct-arrays.ts) and BEFORE structs (an element's field
  // accesses must not be re-derived as constant-offset struct-pointer accesses).
  {
    id: 'struct-arrays',
    run: (fn, _self, _opts, target) => recognizeStructArrays(fn, target.compilerBehaviors.aggregateBoundary),
    dce: true,
  },
  // member-arrays AFTER struct-arrays, and that order IS load-bearing — but the order alone does
  // not deconflict them, because the two passes claim different VALUES: struct-arrays types the
  // materialized `add(P, K)` and member-arrays groups on `P`, so `P->tbl[i].f` reaches both. What
  // deconflicts them is member-arrays' `claimed-access` gate, reading the marks struct-arrays
  // leaves. Its position before `structs` is NOT load-bearing — a base carrying both of THOSE
  // shapes is refused on either side (`direct-access` here, the `unknown` check there) — and it
  // sits there so the three struct synthesizers read in the order of their evidence. `narrowlocal`
  // reads the carrier's extension chain rather than any address, so nothing here orders against it.
  { id: 'member-arrays', run: (fn) => recognizeMemberArrays(fn), dce: true },
  // RIGHT BEFORE `structs`, whose input it widens: an access through a materialised `add(p, K)`
  // joins `p`'s access set at `off + K`. After `truncload`, `struct-arrays` and `member-arrays`, so
  // none of them sees a folded access, and a displacement either of the last two typed is refused.
  // `dce: true` — the `add` chain a fold leaves readerless. `opts.displaced` is `/far-cast`.
  {
    id: 'displaced',
    run: (fn, self, opts, target) =>
      foldDisplacedAccesses(fn, opts.displaced, target.compilerBehaviors, declaresVoidReturn(self)),
    dce: true,
  },
  // `memberWalks` is read HERE, after `displaced`, so the walks it hands over are keyed on the
  // bases `recognizeStructs` sees; it only reads the graph, and a walk is stamped only once its
  // member is seated (raise/structs.ts `seatMemberWalks`).
  {
    id: 'structs',
    // The own declaration (`self`, else the context's own entry, as floathelpers reads it) is what
    // `/narrow-member` reads a parameter's declared pointee off (`declaredIntegerPointerWords`).
    run: (fn, self, opts, target) =>
      recognizeStructs(
        fn,
        target.compilerBehaviors.aggregateBoundary,
        memberWalks(fn),
        opts.structs,
        declaredIntegerPointerWords(self ?? opts.ownContext, target),
      ),
    dce: false,
  },
  // AFTER `structs`, which synthesizes layouts for bases it can type and never for a frame object
  // the audit already typed as a declared struct — the only base this reads.
  {
    id: 'aggmembers',
    run: (fn, _self, _opts, target) => readDeclaredMembers(fn, target.capabilities.endianness === 'little'),
    dce: true,
  },
  { id: 'shortcircuit', run: recognizeShortCircuit, dce: true },
  // The control-flow sibling, value form FIRST.
  //
  // Their input SHAPES are disjoint (the value form's second block ends in `br` carrying a phi
  // argument, this one's ends in `cond_br`), so neither can eat the other's literal pattern. The
  // order is not otherwise load-bearing: this pass REWRITES its head's condition into a
  // `logic_or`/`logic_and`, and the value form takes a fused head — both siblings negate a
  // connective by De Morgan (`negateCondOps`, raise/shortcircuit.ts). Running this one first can
  // still cost a value fold wherever that helper refuses the fused cone (a non-negatable leaf, or a
  // cone over its budget), but instrumenting the value form's head gate over the benchmark corpus
  // counts 0 fused heads across the 782 rows that lift map-lessly, so the hazard has no producer
  // there. The reverse direction never could: the value form replaces its head's `cond_br` with a
  // `br`, which this pass never matches.
  // The `target` argument is read by ONE conjunct of ONE gate, as at `narrowlocal` below:
  // `read-behind-effect`'s "a local costs a second load", compiled on all five bench toolchains and
  // true on agbcc alone (raise/shortcircuit.ts, target.ts `reloadsLocalReread`).
  {
    id: 'branch-shortcircuit',
    run: (fn, _self, opts, target) =>
      recognizeBranchShortCircuit(fn, {
        ...opts.shortCircuit,
        reloadsLocalReread: target.compilerBehaviors.reloadsLocalReread,
      }),
    dce: true,
  },
  // LAST, and the position IS load-bearing: this pass reads the CFG's edge arguments to find a
  // loop variable's next value, and both short-circuit folds above rewrite the very edges it reads.
  // `dce: false` — the rewrite orphans nothing, since the operand it drops keeps its other use.
  { id: 'narrow', run: rerootNarrowReads, dce: false },
  // The two WIDTH passes, last of the recognizers and in either order relative to each other: each
  // only DELETES an extension and retypes the parameter that fed it, so every recognizer above sees
  // the shape it was written against and neither can match a shape the other creates. They are
  // disjoint by construction — `narrowlocal` refuses an entry parameter, `paramwidth` reads only
  // entry parameters — and `narrowlocal` cannot take an extension `narrow` above wants either, since
  // a parameter carrying BOTH a `zext` and a `sext` has two readers and is refused.
  // `dce: false` on both — the extension each drops is spliced out in place, and its result has no
  // other reader.
  // The `target` argument is read by ONE conjunct of ONE gate — see raise/narrowlocal.ts's
  // `NarrowLocalOptions`. A whole-pass `gate` would be wrong: the pass's SOUND rules are claims
  // about C and run everywhere; only the join-shape evidence is a claim about gcc 2.x's optimizer.
  // That same conjunct is why it reads `lifted.mergeShapes`: every pass above it can rewrite the
  // CFG whose shape it judges.
  {
    id: 'narrowlocal',
    run: (fn, _self, _opts, target, lifted) =>
      narrowBlockLocals(
        fn,
        undefined,
        { hoistsSingleSetArm: target.compilerBehaviors.hoistsSingleSetArm },
        lifted.mergeShapes,
      ),
    dce: false,
  },
  // The `target` argument is read by TWO of this pass's gates, and unlike `narrowlocal`'s single
  // conjunct it is not a tuning knob: `narrowParamWitness` says WHICH fact in the object settles a
  // parameter's declared width on this compiler, and a target that names none refuses outright.
  //
  // `opts.paramWidth` adds the `/narrow-param` lift after it, over the parameters it left wide
  // (raise/paramwidth.ts, EVERY READER AN EXTENSION), or asks whether that lift would narrow any.
  {
    id: 'paramwidth',
    run: (fn, self, opts, target, lifted) =>
      narrowParamWidths(fn, self, opts.paramWidth, target, lifted, PARAM_WIDTH_GATES, PARAM_READER_WIDTH_GATES),
    dce: false,
  },
  // LAST, after every pass that can CLAIM what `extscale` exposed — the two width passes above take
  // an extension, the array recognizers a scale. What none of them took goes back to the pair the
  // frontend lifted (raise/extscale.ts, WHAT NOBODY CLAIMED). `dce: true` — the extension it leaves
  // readerless.
  {
    id: 'extscale-restore',
    run: (fn, _self, _opts, _target, lifted) => restoreUnclaimedScales(fn, lifted.scales),
    dce: true,
    gate: foldsShiftPairCasts,
  },
];

/** The `paramwidth` entry's body, taking both of its tables, so a census can pass wrapped ones. */
export function narrowParamWidths(
  fn: Fn,
  self: FnProto | undefined,
  opts: ParamWidthOptions | undefined,
  target: TargetDescription,
  lifted: PreRecoveryFacts,
  prologueGates: typeof PARAM_WIDTH_GATES,
  readerGates: typeof PARAM_READER_WIDTH_GATES,
): number {
  const witness = target.compilerBehaviors.narrowParamWitness ?? 'none';
  const n = narrowEntryParams(fn, witness, self, prologueGates, lifted.scales.behindPool);
  if (opts?.extendedReaders) {
    const lifted = narrowExtendedParams(fn, witness, self, readerGates);
    if (lifted.some((c) => c.declared === undefined)) {
      opts.onUndeclaredWidth?.();
    }
    return n + lifted.length;
  }
  if (opts?.onExtendedReaders && narrowExtendedParams(fn, witness, self, readerGates, false).length > 0) {
    opts.onExtendedReaders();
  }
  return n;
}

/** Run the pre-recovery passes in order. For each pass whose gate passes and that CHANGES the IR, run
 *  `dce` when the pass declares it, then invoke `afterPass(pass, result)` (the caller's verify/trace
 *  hook), if given.
 *
 *  RETURNS the facts it read, because a pass AFTER pre-recovery needs one of them too:
 *  `raise/retsink.ts`'s `pre-diamond` asks whether a return merge was a diamond in the ROM, and
 *  by its turn `raise/shortcircuit.ts` has manufactured diamonds that were not. The map is the
 *  driver's to compute — it is the only place that sees `fn` before the first pass — so handing it
 *  back is cheaper and truer than recomputing something later that cannot be recomputed. */
export function runPreRecovery(
  fn: Fn,
  target: TargetDescription,
  afterPass?: (pass: PreRecoveryPass, result: number | boolean) => void,
  self?: FnProto,
  opts: PreRecoveryOptions = {},
): PreRecoveryFacts {
  const lifted: PreRecoveryFacts = {
    mergeShapes: mergeShapes(fn),
    poolOrder: poolOrderOf(fn),
    scales: emptyScaleRecord(),
  };
  for (const pass of PRE_RECOVERY_PASSES) {
    if (pass.gate && !pass.gate(target)) {
      continue;
    }
    const result = pass.run(fn, self, opts, target, lifted);
    if (result) {
      if (pass.dce) {
        dce(fn);
      }
      afterPass?.(pass, result);
    }
  }
  return lifted;
}
