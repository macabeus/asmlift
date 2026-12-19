// asmlift — candidate ENUMERATION, split from scoring. Type recovery is genuinely ambiguous
// from asm alone (is this value signed or unsigned? which branch sense did the source spell?).
// Rather than guess, asmlift emits a small set of CANDIDATES and lets an external differ score
// pick the winner — the differ is the fitness function; types/branch-sense are differ-ranked
// variations, not asserted truths.
//
// This module owns only the PURE half: producing the distinct candidates. It has NO
// scorer (that stays out of @asmlift/core, which is browser-pure). `rankBy` takes an INJECTED
// scoreFn, so the same enumeration feeds the cli's Node/objdiff scorer and the webapp's
// wasm/objdiff scorer alike.
//
// THREE SIBLING FILES, one job each — never a `rank/` directory, which beside `rank.ts` is a
// resolver trap:
//   rank.ts        this file: the enumeration DRIVER and the two ranking drivers over it.
//   rank-variations.ts   the TABLES the driver walks — structure variations, stacked and pre-respell
//                  variations, the base-CSE hoist rosters. Their DECLARATION ORDER is published behaviour
//                  (`compareScored` breaks a score tie by enumeration order), so reordering one
//                  is a behaviour change and never a tidy-up.
//   rank-declare.ts  the DECLARATION half: what a candidate's own asm says about the globals it
//                  names, and which of those names a declaration must refuse to claim.
import { cBackend } from './backend/c';
import {
  assertCaseGotosNarrow,
  assertDerefsTyped,
  assertFrameUnionsViewed,
  assertLocalStorageStaysInteger,
  assertLocalsWritten,
  assertNoOrphanedLocals,
  assertPlacementSurvives,
  assertPostIncrUnshared,
  assertResolved,
  irEffectsOnce,
} from './contracts';
import type { AsmData } from './frontend/asmdata';
import type { CalleeBodies } from './frontend/callee-body';
import { hasSetupArgsNarrowing, narrowToSetupArgs, setupArgsDiscardsPassedResult } from './frontend/ssa';
import { Fn, Value, defOpMap } from './ir/core';
import { T } from './ir/types';
import { verify } from './ir/verify';
import { advancedBases } from './l3/advance';
import { materializeArgBases } from './l3/argbase';
import { argCopyCandidates } from './l3/argcopy';
import { type LanguageBackend, type SFn, emitDraft } from './l3/ast';
import { type BaseKey, admittedBases, hoistBaseLocals } from './l3/basecse';
import { splitCallArgs } from './l3/callsplit';
import { armDisjointCandidates, coalesceCandidates } from './l3/coalesce';
import type { Gate } from './l3/gates';
import type { HoistPlacement } from './l3/hoist';
import { homeSplitTag, homeSplitWithholds, splitHomeBases } from './l3/homesplit';
import {
  inlinableConstBases,
  inlineConstBases,
  inlineConstScalars,
  inlineConstSubsetCandidates,
} from './l3/inlinebase';
import { integerCells } from './l3/intcell';
import { mulFirstSums } from './l3/mulfirst';
import { nearBaseClusters } from './l3/nearbase';
import { spellOperandMembers } from './l3/offmember';
import { parkParamsFirst } from './l3/parkfirst';
import { pinMovedWrites } from './l3/pollpin';
import { pointerFields } from './l3/ptrfield';
import { type RegcopyTail, copyParamIntoProduct, registerishSpellings, stageLoopBounds } from './l3/regspell';
import { reindexWalks } from './l3/reindex';
import { hoistScopedBases } from './l3/scopebase';
import { sinkInitsIntoScope, sinkInitsToFirstUse } from './l3/sinkinit';
import { entryAddressOrder, hoistStructGlobals } from './l3/structbase';
import type { SymbolRef } from './l3/symbol-refs';
import { signedOverUnsignedCompare } from './l3/typing';
import { type UnreduceResult, unreduceAccumulators } from './l3/unreduce';
import { deviceVolatileClaims, volatilePtrLocals, volatileSubsetCandidates } from './l3/volatileptr';
import { volatileValueLocals } from './l3/volatileval';
import { volatileDeviceStores } from './l3/volstore';
import { zeroSubNegates } from './l3/zerosub';
import { RewritePattern } from './pattern/engine';
import {
  applyIdiomPatterns,
  liftStamped,
  offsetNameBehaviorsFor,
  raiseRecovered,
  sourceLineCount,
  structureChecked,
  structureReturnTailReading,
} from './pipeline';
import { type FnProto, type Prototypes, declaresVoidReturn, prototypesFromSymbols } from './proto';
import { type ContextGlobals, splitOwnContext } from './proto-context';
import { inferGlobalArrays, orderLicensedGlobals, sameDerivedShape } from './raise/globalshape';
import { OFFSET_NAME_PASS } from './raise/offsetnames';
import { runPreRecovery } from './raise/pre-recovery';
import { recoverTypes } from './raise/recover';
import { sinkStoreTails } from './raise/tailsink';
import {
  type RefusedDeclarationReason,
  bareGlobalAccessFacts,
  bareGlobalSymbols,
  initAddressSymbols,
  makeRefCollector,
} from './rank-declare';
import {
  BASEFOLD_HOISTS,
  type BaseHoist,
  LIVEBASE_HOISTS,
  NO_PIN_KINDS,
  ORDERBASE_HOISTS,
  PRE_RESPELL_VARIATIONS,
  SHAPE_READINGS,
  SIGNEDNESS,
  STACKED_SUBSETS,
  STRUCTURE_VARIATIONS,
  type StackedCells,
  StackedMemberThrew,
  type StackedMemo,
  type StructureVariation,
  UNFOLDED_HOISTS,
  applyStacked,
  createdLocals,
  firstFired,
  isShapeReading,
  sameBases,
} from './rank-variations';
import { shapeHabitCount } from './shape-habits';
import { type Stillborn, stillbornVerdict } from './stillborn';
import {
  DefaultAcceptsMemo,
  FOR_BOUND_GATES,
  StructureError,
  StructureFactsMemo,
  StructureMemoMisuse,
  type TrackedOption,
  TrackedSettings,
  type TrackedValues,
  hasDivergentSharedRet,
} from './structure/structure';
import { structuringOptions } from './structuring-options';
import {
  type SymbolInfo,
  type SymbolMap,
  arrayInnerExtents,
  declaresBitfields,
  isPtrField,
  symbolsByName,
} from './symbols';
import type { TargetDescription } from './target';
import {
  type SubjectVariationName,
  type Variation,
  type VariationName,
  offeredOn,
  withSubject,
} from './variation-tokens';

/** Pin every SCALAR entry param (index not in `ptrIdx`) to the candidate signedness, before
 *  recovery. Answers whether any param was PINNABLE — not whether its type moved: which of the
 *  two passes writes first is an accident of enumeration order, and the two signedness candidates
 *  differ exactly where a param can be written at all.
 *
 *  A param NARROWED by raise/paramwidth.ts is not pinnable: the extension it was narrowed at states
 *  the signedness as well as the width — agbcc's shift pair by its `asr`/`lsr`, PPC's `extsb`/`extsh`
 *  by the opcode — so there is no question for the signedness variation to put to the differ, and pinning would
 *  widen it back to 32 bits.
 *
 *  Nor is a param NOTHING READS. Its declared signedness reaches no instruction, so the two
 *  candidates would differ only in the signature's text and compile to the same object. The frontend
 *  mints such params on purpose: an argument register below the highest one read keeps its slot
 *  (`frontend/ssa.ts` mintArgSlotHoles). Counting one as pinnable would double the fan of every
 *  function whose only scalar params are unread. */
function pinScalarParams(fn: Fn, signed: boolean, ptrIdx: Set<number>): boolean {
  const read = new Set<Value>();
  for (const b of fn.blocks) {
    for (const op of b.ops) {
      op.operands.forEach((v) => read.add(v));
      op.successors.forEach((s) => s.args.forEach((v) => read.add(v)));
    }
  }
  let pinnable = false;
  fn.blocks[0].params.forEach((p, i) => {
    if (ptrIdx.has(i) || !read.has(p)) {
      return;
    }
    // AT THE PARAMETER'S OWN WIDTH. The pin answers a question the asm does not — whether the
    // source declared this parameter signed — and a 64-bit parameter has that question too; what
    // it does not have is a spare 32 bits to lose to a constant here. A width the machine already
    // narrowed (a declared `u8`) is not a scalar this variation re-decides, so it is left alone.
    if (p.type.kind === 'unknown' || (p.type.kind === 'int' && p.type.width >= 32)) {
      pinnable = true;
      p.type = T.int(p.type.width, signed);
    }
  });
  return pinnable;
}

/** Re-exported so `@asmlift/core/rank` keeps its published surface: `onRefusedDeclaration`'s
 *  reason type is declared beside the refusals themselves (rank-declare.ts) and consumed from
 *  here. */
export type { RefusedDeclarationReason };

export interface EnumerateOptions {
  patterns?: RewritePattern[];
  backend?: LanguageBackend;
  prototypes?: Prototypes;
  asmData?: AsmData;
  /** address→symbol map (symbols.ts) — same contract as DecompileOptions.symbols */
  symbols?: SymbolMap;
  /** same contract as DecompileOptions.contextGlobals */
  contextGlobals?: ContextGlobals;
  /** same contract as DecompileOptions.ownContextProto */
  ownContextProto?: FnProto;
  /** same contract as DecompileOptions.calleeBodies */
  calleeBodies?: CalleeBodies;
  /** same contract as DecompileOptions.asmIncludes */
  asmIncludes?: ReadonlyMap<string, string>;
  /** Called when a respell variation THROWS or fails a boundary contract, so the failure is visible
   *  instead of the candidate silently not existing. Enumeration continues either way — the default
   *  candidate is unaffected — but a variation that never fires because it always throws is a defect,
   *  and without this it looks identical to a variation that correctly declined.
   *
   *  `variations` is NOT a candidate's name: it lists what the throwing step itself applied, in
   *  name order. A lift or structure setting reports its lift and structure variations
   *  (`['defsite']`). A respell or pre-respell step reports only its pre-respell and respell
   *  variations (`['unmerge', 'vol-slot']`), never the lift, structure, signedness or symbol-map
   *  variations of the tree it ran on. So one failure is reported once per signedness, symbol-map
   *  setting and structured tree it recurs on, each time with the same list, and `[]` means a
   *  structured tree's own source could not be spelled. */
  onEnumerationError?: (variations: readonly string[], error: string) => void;
  /** Called once per (name, reason) when the declaration synthesis REFUSES a name the tree
   *  references (see `RefusedDeclarationReason`). The name then stays undeclared and the
   *  candidate fails loudly in a self-declared world — this is what lets the consumer say which
   *  undeclared name was asmlift's own refusal rather than a symbol it never saw. */
  onRefusedDeclaration?: (name: string, reason: RefusedDeclarationReason) => void;
  /** Called with the variation's name (`defsite`) each time a STRUCTURE variation's shared gate says this
   *  function has no inhabitant for it, so the alternative is never enumerated.
   *
   *  The two callbacks below report the enumeration's two SILENT candidate-deleting sites, and
   *  they exist for `onEnumerationError`'s reason read one level up: a candidate that was never
   *  enumerated is indistinguishable, from outside, from one the differ simply did not pick, and
   *  nothing else in the pipeline reports it. A gate that has stopped firing and a gate that
   *  correctly declines on every corpus row look identical without this.
   *
   *  They ride `EnumerateOptions` rather than `RankedResult` deliberately: these are facts about
   *  the enumeration's INTERNALS, and `RankedResult` is the published candidate set.
   *
   *  Nothing shipped passes either one, so a channel that had stopped firing would be invisible in
   *  exactly the way the channel exists to prevent. `test/enumerate-signals.test.ts` pins that both
   *  reach a caller. */
  onVariationGated?: (variation: string) => void;
  /** Called once per structure setting whose structured tree an earlier setting already produced —
   *  the tree dedup, which is where most of the cross's factors of two go. See `onVariationGated` for why both
   *  are here rather than on the result. */
  onTreeDeduped?: () => void;
  /** PROBE (`ASMLIFT_PERSITE_SENSE`, wired in the cli): fork the two per-FUNCTION branch-sense
   *  booleans into one bit per SITE, crossing every sense setting with all 2^n masks over the first
   *  `n` sense sites. Costs a factor of 2^n on the whole fan, which is the measurement — see the
   *  per-site sense measurement in the enumeration below. 0/absent = the shipped per-function sense. */
  perSiteSenseBits?: number;
  /** FOR TESTS: audit the memo of the facts every structuring of one lifted fn shares
   *  (structure/facts-memo.ts `StructureFactsMemo`). Each answer it gives is derived afresh as well
   *  and a difference ends the enumeration with a `StructureFactsMemoMisuse`. It costs more than
   *  the memo saves; `onStructureFactsShared` reports how many answers were audited. */
  auditStructureFacts?: boolean;
  /** Called once per facts memo the enumeration is done with, with how many analyses it answered
   *  from the memo: what says an audit was not vacuous. */
  onStructureFactsShared?: (hits: number) => void;
  /** FOR TESTS AND PROOFS: audit the read-set skip (THE READ-SET SKIP in the enumeration). Every
   *  setting the skip would leave unstructured is structured anyway, and the enumeration ends with
   *  an `InertSkipAuditMisuse` unless its tree, its tracked reads, the witnesses it fired and the
   *  return-tail reading it did not publish all equal the sibling's it would have stood on. The
   *  candidate list is the one the skip produces; the time is the one it saves. */
  auditInertSkips?: boolean;
  /** Called once per structure setting the read-set skip left unstructured (under
   *  `auditInertSkips`, structured and found equal), with its structure variations: what says an
   *  audit was not vacuous. */
  onInertSkip?: (variations: readonly string[]) => void;
  /** FOR TESTS: builds the tracked settings of each structuring in place of
   *  `TrackedSettings.recording`, so a test can hand in settings that drop a read and show the
   *  audit catches it. */
  trackedSettings?: (values: TrackedValues) => TrackedSettings;
}

/** The READ-TRACKED variations and the tracked option each one is: the two branch senses, which
 *  the enumeration builds by hand, and the `STRUCTURE_VARIATIONS` entries that name one. Only
 *  these are ever skipped on a read set (THE READ-SET SKIP in the enumeration); a variation that
 *  is not here is structured wherever the other gates let it through. */
const TRACKED_VARIATIONS: readonly { readonly name: Variation; readonly option: TrackedOption }[] = [
  { name: 'flip-branch', option: 'preserveDivergentBranchSense' },
  { name: 'flip-join', option: 'negateJoinedBranchSense' },
  ...STRUCTURE_VARIATIONS.flatMap((variation) =>
    variation.tracked !== undefined ? [{ name: variation.name, option: variation.tracked }] : [],
  ),
];

/** What a structured setting leaves for the read-set skip to stand on: the tracked options its
 *  structuring read, the witnesses it fired, and whether it kept an unpublished return-tail
 *  reading. `audit` holds what `auditInertSkips` compares, and is built only under it. */
interface InertBase {
  readonly reads: ReadonlySet<TrackedOption>;
  readonly fired: Set<NonNullable<StructureVariation['offWitness']>>;
  readonly unpublished: boolean;
  readonly audit?: { readonly treeKey: string; readonly unpublishedKey: string | undefined };
}

/** `auditInertSkips` structured a setting the read-set skip would have left unstructured, and it
 *  did not come out as its sibling: a defect in what is tracked, never a dropped variation. */
export class InertSkipAuditMisuse extends StructureMemoMisuse {
  constructor(message: string) {
    super(`read-set skip audit: ${message}`);
    this.name = 'InertSkipAuditMisuse';
  }
}

/** What differs between the sibling a skip would stand on and the setting structured anyway, or
 *  `undefined` where nothing does. */
function inertSkipDifference(sibling: InertBase, own: InertBase): string | undefined {
  const sameSet = <T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean =>
    a.size === b.size && [...a].every((x) => b.has(x));
  if (sibling.audit?.treeKey !== own.audit?.treeKey) {
    return 'tree';
  }
  if (!sameSet(sibling.reads, own.reads)) {
    return `read set (${[...sibling.reads].join(',')} against ${[...own.reads].join(',')})`;
  }
  if (!sameSet(sibling.fired, own.fired)) {
    return 'fired witness set';
  }
  if (sibling.unpublished !== own.unpublished || sibling.audit?.unpublishedKey !== own.audit?.unpublishedKey) {
    return 'unpublished return-tail reading';
  }
  return undefined;
}

/** One distinct candidate — one combination of variations (signedness × branch sense ×
 *  def-site anchoring × bitfield spelling × symbol map, plus the respell variations) —
 *  emitted to source. */
export interface Candidate {
  /** the variations this candidate applied, in enumeration order — signedness first. This list IS
   *  the candidate's name; `joinVariations` prints it. */
  variations: readonly string[];
  source: string;
  /** Which PREFERENCE this candidate carries — the symbol-map setting's index (0 = the map's own
   *  named spellings, 1 = their `/raw-globals` siblings). Enumeration emits the settings in
   *  preference order, and a lower preference WINS a score tie: when both compile to the same bytes the
   *  reader should get `gCounter.field`, not a byte offset off a hoisted `(u8 *)` base.
   *
   *  Carried structurally rather than left to enumeration order because the readability tie-break
   *  (compareScored) must compare only spellings that are genuinely alternatives of the same
   *  thing. Ranking a named spelling against a raw-address one on cast count is not a readability
   *  comparison at all — the raw form's `(u8 *)` base is not counted, so it would win by
   *  construction, trading named struct fields for anonymous byte offsets. */
  preference: number;
  /** the DECLARABLE VALUE references this candidate's tree contains — what the scoring layer's
   *  declaration synthesis renders. DERIVED, never carried: computed once from the exact tree
   *  this candidate's source was emitted from, at the moment the candidate is finalized
   *  (l3/symbol-refs.ts — no pipeline stage caches refs, so they cannot go stale). Present on
   *  EVERY candidate that names such symbols — including '/raw-globals', whose tree still
   *  names pool/reloc-derived globals (it only drops the map's shaped SPELLINGS).
   *
   *  PRESENT WITHOUT A MAP TOO: a name is read out of the asm's own literal pool or relocation,
   *  so "a candidate only names symbols the map knows" is false. Where a map DOES know the name
   *  its facts win; the rest are
   *  synthesized name-only symbols (`bareGlobalSymbols`) and carry `synthesized: true` — a
   *  consumer publishing a byte-exact verdict must show those declarations, because they were
   *  fitted to the same asm the verdict is about (see SymbolRef.synthesized). */
  symbolRefs?: SymbolRef[];
  /** `volatile` claims this spelling makes on one of the target's device registers — the
   *  volatility tie-break's input (compareScored). DERIVED from the tree the source was emitted
   *  from, like `symbolRefs`, because the qualifier and the address it applies to are often two
   *  statements apart and the rendered text cannot pair them. */
  deviceVolatile?: number;
  /** PUBLISHABLE ONLY WHERE THE DIFFER PROVES IT — a byte-exact score, nothing else.
   *
   *  The third admission ground, and the narrowest. A respell variation must preserve semantics by
   *  construction (the POLICY note at the respell site), because on a nonmatch row the best
   *  spelling is what the user is shown. Two spellings cannot meet that bar from inside the pass,
   *  each for its own fact (`PROOF_OBLIGATIONS` states them):
   *
   *   • `l3/unreduce.ts` moves a memory read into a loop whose stores are all device registers, and
   *     on this board a device store can make the DEVICE write ordinary memory (a DMA trigger),
   *     which no gate over the C can rule out;
   *   • `l3/intcell.ts` spells a global as the integer a project may have declared it, where a
   *     pointer declaration scales the offset it adds, and no declaration is in the asm.
   *
   *  A third obligation is judged on the finished tree rather than declared by a variation
   *  (`signedUnsignedCompare` below):
   *
   *   • `/signed-cmp`, or a respell over its tree, spells an unsigned compare over signed-rendering
   *     operands, which compiles to a signed compare unless the operands are non-negative, and the
   *     compiler's proof of that is not in the asm.
   *
   *  What settles all three instead is the object: a candidate that assembles to the target's own
   *  bytes IS the program, whatever a gate could have proved. So the spelling is offered, scored, and then
   *  either wins on proof or is WITHHELD — never shown as a best-effort answer. Both ranking drivers
   *  ask `withheldReason`, so neither can publish what the other would not. */
  matchOnly?: true;
  /** The tree this source was emitted from spells some unsigned compare so that C evaluates it
   *  signed (l3/typing.ts `signedOverUnsignedCompare`, judged on the finished tree), which makes it
   *  `matchOnly` and names the fact it owes. Set for whichever variation got it there: emission
   *  under `/signed-cmp`, or a respell that substituted into a compare emission had pinned. It is
   *  the only place this obligation is decided: a pass that rebuilds a compare spreads the node to
   *  keep its `unsignedCmp` evidence (l3/regspell.ts), a merge that keeps one of two equal nodes
   *  keeps the evidence of both (l3/ast.ts `unionEvidence`), or drops it only where its own gate proved
   *  the new spelling compares the same values (l3/initfirst.ts `swapSide`, l3/reindex.ts). */
  signedUnsignedCompare?: true;
  /** This candidate's lift is `/setup-args` and drops an earlier callee's result that a call through
   *  a register is passed (frontend/call-arity.ts `setupArgsDiscardsPassedResult`). It loses every score
   *  tie (compareScored): a tie refutes neither reading, and a shorter spelling must not win by
   *  dropping a value the callee may read. */
  discardsPassedResult?: true;
  /** This candidate's lift is `/narrow-param` and declares a parameter narrow that no prototype
   *  declares (raise/pre-recovery.ts `onUndeclaredWidth`). It loses every score tie
   *  (compareScored): a tie refutes neither declaration, and the narrow one changes the bytes of
   *  every prototyped caller, which this function's score cannot see. */
  guessesParamWidth?: true;
  /** This candidate's lift is `/far-cast` and spells a far member store through a cast of its
   *  base. It loses every score tie (compareScored): a tie means the compiler built the member's
   *  object too, and the member is the spelling that names the field. */
  farStoreCast?: true;
}
/** A candidate paired with its score `S` (the injected scorer's result shape — must carry `.score`). */
export interface Scored<S> extends Candidate {
  score: S;
}
/** A candidate the scorer REFUSED — its C did not build. Recorded rather than discarded: a
 *  spelling that fails to compile is a defect in the emitter or in the facts it was given, and a
 *  scoring harness that shows only the surviving sibling reports a clean win over a hidden
 *  failure. */
export interface DroppedCandidate {
  variations: readonly string[];
  /** the scorer's first error line (a compiler diagnostic, usually) */
  error: string;
}

/** A candidate that BUILT and SCORED and was then withheld for want of proof (`Candidate.
 *  matchOnly`). Kept apart from `dropped`, which means "the scorer refused it": a spelling that
 *  compiled fine and simply did not earn publication is a different fact, and folding the two
 *  would make the `[dropped]` line report compile failures that never happened. */
export interface WithheldCandidate {
  variations: readonly string[];
  score: number;
  /** the denominator that score was measured against — objdiff's row count for THIS candidate's
   *  alignment, so it moves with the spelling. Present whenever the injected scorer supplies one
   *  (the cli and webapp objdiff scorers both do); a scorer whose result carries no `rows` leaves
   *  it absent rather than inventing a scale. A withheld score is read across runs exactly like a
   *  published one, and a bare numerator there invites the same subtraction on a scale that moved. */
  rows?: number;
  /** one line: why publication needed a proof this score did not supply */
  why: string;
}

/** A candidate that was NEVER COMPILED: the fan was declared stillborn (stillborn.ts) before its
 *  turn came. Kept apart from `dropped`, which means "the scorer refused it" — nothing refused
 *  this one, and a count that folded the two would report compiles that never ran. */
export interface NotCompiledCandidate {
  variations: readonly string[];
  /** the text the stop bet the compiler would refuse: a stop is re-placed whenever it changes, and
   *  the benchmark keys its STOP report on it (`fanNotCompiledDigest`) */
  source: string;
}

/** EVERY candidate refused — `rankBy` has no ranked result to return, so it throws this.
 *
 *  The lists ride on the error, and that is the point of having a class at all: on a row where
 *  nothing scored, the three of them ARE the whole fan, and a bare `Error` discards it. A caller that
 *  prints one candidate's failure (the `cause`) is showing the LAST spelling the scorer refused,
 *  which is neither the first nor a representative one — the benchmark's own noncompile rows have
 *  up to a thousand siblings behind that single line. The MESSAGE is load-bearing and must stay
 *  byte-identical: `bench fidelity` matches it verbatim to recognise a reproduced noncompile
 *  row. */
export class NoScorableCandidateError extends Error {
  readonly dropped: DroppedCandidate[];
  readonly withheld: WithheldCandidate[];
  /** empty unless the fan was declared stillborn; `dropped` is then only what WAS compiled */
  readonly notCompiled: NotCompiledCandidate[];
  constructor(
    message: string,
    dropped: DroppedCandidate[],
    withheld: WithheldCandidate[],
    notCompiled: NotCompiledCandidate[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'NoScorableCandidateError';
    this.dropped = dropped;
    this.withheld = withheld;
    this.notCompiled = notCompiled;
  }
}

/** EVERY spelling refused BY THE BACKEND, before anything was compiled — `enumerateCandidates`
 *  has no fan to return, so it throws this.
 *
 *  It is a sibling of `NoScorableCandidateError` and a DIFFERENT fact, which is the whole reason
 *  it is a class: nothing was scored there because nothing COMPILED, and nothing was scored here
 *  because nothing was ever spelled. A surface that cannot tell the two apart prints one of them
 *  under the other's name. The message is load-bearing too
 *  (`packages/core/test/rank-backend-decline.test.ts` matches it). */
export class NoSpellableCandidateError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NoSpellableCandidateError';
  }
}

export interface RankedResult<S> {
  winner: Scored<S>; // lowest score
  candidates: Scored<S>[]; // sorted best (lowest) first
  /** candidates whose scoreFn threw — empty when every spelling built */
  dropped: DroppedCandidate[];
  /** candidates withheld for want of a byte-exact proof — empty unless a `matchOnly` candidate scored a nonmatch */
  withheld: WithheldCandidate[];
}

/** THE publication rule for a `matchOnly` spelling, in one place because there are TWO ranking
 *  drivers over one enumeration (this module's sync `rankBy` and the webapp's async await-loop),
 *  and a filter written twice is how they come to publish different answers. Null ⇒ publish.
 *
 *  `score === 0` is objdiff's byte-exact match (@match-kit/scoring states the equivalence), which is
 *  why a bare `.score` suffices and the generic needs no `match` field. */
export function withheldReason<S extends { score: number }>(c: Candidate, score: S): string | null {
  if (c.matchOnly !== true || score.score === 0) {
    return null;
  }
  const facts = c.variations.flatMap((v) => PROOF_OBLIGATIONS.get(v) ?? []);
  if (c.signedUnsignedCompare === true) {
    facts.push(SIGNED_COMPARE_OBLIGATION);
  }
  const fact = facts.length > 0 ? facts.join(' and on ') : 'a fact no gate over the C can settle';
  return `this spelling rests on ${fact}; only a byte-exact score proves it`;
}

/** The fact each proof-carrying variation (`needsProof`) rests on, as `withheldReason` publishes it. */
const PROOF_OBLIGATIONS: ReadonlyMap<string, string> = new Map<VariationName, string>([
  ['unreduce', 'a device-behaviour fact no gate over the C can settle'],
  ['int-cell', 'the project declaring the global an integer, which the assembly does not show'],
]);

/** The fact `Candidate.signedUnsignedCompare` rests on. Keyed by the flag, not by `/signed-cmp`:
 *  that name is on candidates that owe nothing (a compare over a `u32` operand) and missing from
 *  respells that do. */
const SIGNED_COMPARE_OBLIGATION = "the compiler having proved every unsigned compare's operands non-negative";

/** What a respell variation hands `respell`: its tree, or — when the variation cannot establish the
 *  candidate's semantics from inside the pass — the tree paired with that fact. `undefined`/`null`
 *  is a decline. */
type RespellResult = SFn | { sfn: SFn; needsProof: boolean } | null | undefined;

/** REQUIRE-ALL composition of respell variations, and the ONE place a proof obligation crosses
 *  from one variation to the next.
 *
 *  `RespellResult` is a union, so a hand-written composition can spell the obligation away by
 *  accident and stay type-correct: `return pointerFields(u.sfn);` in place of
 *  `return { sfn: t, needsProof: u.needsProof };` compiles, passes tsc and passes every suite,
 *  and publishes as asmlift's answer a spelling that was supposed to be withheld unless byte-exact.
 *  Composing through here makes dropping it INEXPRESSIBLE — a caller lists the stages and never
 *  touches the flag.
 *
 *  The obligation is MONOTONE, which is what lets it be an `or`: it says "no gate over this C can
 *  settle the fact this spelling rests on", and a later respell variation cannot settle a fact about an
 *  earlier one. `/ptr-field` re-types a field and never moves a read, so it carries `/unreduce`'s
 *  obligation through unchanged rather than discharging it.
 *
 *  REQUIRE-ALL, never skip-on-decline: one declining stage declines the whole composition, so the
 *  candidate's variations always name exactly the ones that fired. That is the property the pairing site turns
 *  on, and the reason it rejects `applyStacked` — see the POLICY note there. */
export function composeRespellVariations(sfn: SFn, stages: readonly ((s: SFn) => RespellResult)[]): RespellResult {
  let cur = sfn;
  let needsProof = false;
  for (const stage of stages) {
    const made = stage(cur);
    if (!made) {
      return null;
    }
    cur = 'sfn' in made ? made.sfn : made;
    needsProof = needsProof || ('sfn' in made && made.needsProof);
  }
  return needsProof ? { sfn: cur, needsProof } : cur;
}

/** What one `respellTree` call produced: the sources it emitted, plus the DEFAULT source's emit refusal
 *  where the backend declined the tree it was handed.
 *
 *  RETURNED rather than written to the enumeration's shared `lastEmitError`, because only ONE
 *  caller may record one. `respellTree` runs over the row's own tree and over each pre-respell variation's
 *  REWRITTEN tree, and a backend refusal of a rewrite is not a refusal of the row's spelling —
 *  letting it reach `lastEmitError` would put the wrong cause on the row's "no spellable
 *  candidate" throw. With the value returned, the caller over the row's own tree records and the
 *  pre-respell caller does not, which is the rule made structural instead of saved and restored around the call.
 *
 *  A DISCRIMINATED FIELD, not a nullable error: a variation that throws a falsy value is still
 *  recorded, where `?? ` would read it as "nothing was thrown". */
interface TreeSources {
  sources: TreeSource[];
  emit?: { error: unknown };
}

/** One source emitted from a structured tree: the variations that produced it,
 *  the rendered source, and the tree-derived facts `compareScored` ranks by. */
interface TreeSource {
  variations: readonly Variation[];
  source: string;
  /** the backend's text before its readability polish (`emitDraft`): what two candidates are
   *  duplicates by */
  draft: string;
  symbolRefs?: SymbolRef[];
  deviceVolatile?: number;
  /** see `Candidate.matchOnly` — set by a variation that cannot establish its own semantics */
  matchOnly?: true;
  /** see `Candidate.signedUnsignedCompare` */
  signedUnsignedCompare?: true;
}

/** A tree's published text and its draft (`LanguageBackend.draft`), one string where the polish
 *  changed nothing — and printed once on a backend with no polish, whose draft IS its text. */
function emitted(backend: LanguageBackend, t: SFn): { source: string; draft: string } {
  const source = backend.emit(t);
  const draft = backend.draft ? backend.draft(t) : source;
  return { source, draft: draft === source ? source : draft };
}

/** The duplicate key of a candidate's draft (`TreeSource.draft`), kept in place of the draft itself.
 *
 *  The key is a pure, injective function of the draft text. The draft is split into lines, each line
 *  is replaced by its index in a table of the lines seen so far, and the indices are written out in a
 *  prefix-free code: an index below 0x8000 is one UTF-16 unit, and a larger one is two units whose
 *  first has the top bit set. Splitting on `\n` round-trips through `join`, the table only grows,
 *  and the code reads back unambiguously from the left. So two keys are equal exactly when the two
 *  drafts are equal. It is still a comparison of values, never a hash, so no two drafts can merge.
 *
 *  This is a matter of size and nothing else. A draft differs from its published text wherever the
 *  polish re-spells something, and holding one per candidate doubled the strings a fan keeps alive
 *  while it is being enumerated. On `kleod:PauseMenuScreenHandler:agbcc` (2026-11-15, its fan of
 *  55,360, `bench fan --enumerate`) every one of the 55,360 drafts differed, 365 MB of them, and the
 *  heap after the last full collection was 1540 MB, which left a shard too little room to rank the
 *  row. Keyed this way the keys are 9.3 MB over a table of 1,075 lines, that heap is 1185 MB, and the
 *  enumerated fan is the same list. A function's candidates repeat the same lines, so the table
 *  stays small and a key costs about one unit per line. */
export class DraftKeys {
  readonly #lines = new Map<string, number>();

  key(draft: string): string {
    const units: number[] = [];
    for (const line of draft.split('\n')) {
      let id = this.#lines.get(line);
      if (id === undefined) {
        id = this.#lines.size;
        this.#lines.set(line, id);
      }
      if (id < 0x8000) {
        units.push(id);
      } else {
        units.push(0x8000 | (id >>> 15), id & 0x7fff);
      }
    }
    let out = '';
    for (let i = 0; i < units.length; i += 4096) {
      out += String.fromCharCode(...units.slice(i, i + 4096));
    }
    return out;
  }
}

/** Did `bound-plus-one-counter-wraps` CAUSE this structuring's decline? The rule fires from every
 *  attempt `forPlanAt` makes, committed or not, and on loops the thrown refusal never reaches
 *  (held-pin-decline.test.ts's sw_gotocase_inner with its `goto` in a loop fires it and declines on
 *  its switches' cases), so its firing alone says nothing about the decline. The question is asked
 *  the one way that answers it: the same structuring with that rule off. Where that one structures, the refusal was the rule's, and
 *  the other pin, whose counter the rule admits, can take the loop; where it still throws, the
 *  decline is the function's and the row aborts as any other default decline does. The tree the
 *  ablated run builds is discarded — it is the `for` the rule refuses as wrong under this pin.
 *  Not holding every pinnable decline instead: that would let the signed pin past any structure
 *  refusal that reads a declared type, not only this one, and re-lift every declined row. */
function declinesOnCounterSign(fn: Fn, opts: Parameters<typeof structureChecked>[1]): boolean {
  try {
    structureChecked(fn, opts, {
      forBoundGates: FOR_BOUND_GATES.filter((g) => g.id !== 'bound-plus-one-counter-wraps'),
    });
    return true;
  } catch {
    return false;
  }
}

/** Emit the DISTINCT type/branch-sense candidates for `name` — PURE, no scoring.
 *  It differs from `decompile()` in exactly two arguments to the shared spine — the signedness
 *  pin, injected between pre-recovery and recoverTypes via the `beforeRecover` hook, and the
 *  `pre.shortCircuit` connective owner (the raiseRecovered call below states both).
 *  Duplicate sources are collapsed so the scorer never
 *  recompiles an identical spelling, and the respell set runs once per distinct STRUCTURED TREE
 *  rather than once per structure setting — a structure variation inert on this function reaches a
 *  tree an earlier setting already produced, and every respell variation is a pure function of that
 *  tree. */
export function enumerateCandidates(
  name: string,
  asm: string,
  target: TargetDescription,
  opts: EnumerateOptions = {},
): Candidate[] {
  const backend = opts.backend ?? cBackend;
  /** The SHAPE READINGS this backend can spell (rank-variations.ts SHAPE_READINGS `needs`). */
  const shapeReadings = SHAPE_READINGS.filter((r) => r.needs === undefined || backend[r.needs]);
  /** What the stacked members read of this compiler (rank-variations.ts `StackedCells`). */
  const stackedCells: StackedCells = {
    reassociatesConstantOperand: target.compilerBehaviors.reassociatesConstantOperand,
  };
  /** Report a setting that THREW through `onEnumerationError`, as the variations it names (none for
   *  the function's own tree). */
  const reportThrow = (variations: readonly Variation[], e: unknown): void =>
    opts.onEnumerationError?.(variations, firstLine(e));
  /** The last refusal from a backend asked to spell a tree — what the empty-enumeration check
   *  below reports, so "this backend can spell nothing here" names its reason. */
  let lastEmitError: unknown = null;
  /** THE UNSIGNED PIN'S DECLINE, HELD FOR THE SIGNED ONE. The default candidate's structuring aborts
   *  the row (`abortsRow`) on the premise that a structure refusal does not depend on the pin. One
   *  does: `forPlanAt`'s `bound-plus-one-counter-wraps` reads the counter's declared type, so IDO's
   *  counted loop (`synthetic:sw_gotocase2:ido7.1`) takes its `for` under the `s32` pin and not the
   *  `u32` one, and without the `for` the switch's loop exit cannot be spelled at all. The decline is
   *  held only where that rule CAUSED it (`declinesOnCounterSign`), and then the rest of the unsigned
   *  pin is skipped: its other settings would run behind a declined default, which `abortsRow` exists
   *  to forbid. The signed pin runs as it would have; a row that then produces no candidate declines
   *  with the held error. Nothing the signed pin builds is new: it is the same pass, under its own
   *  default setting and its own gates. */
  let heldPinDecline: unknown = undefined;
  // Same merge as `decompile`: the project's DWARF signatures fill in what the caller did not
  // state, so both the annotate pass and the ranked candidates reason about one prototype table.
  const ownContext = splitOwnContext(opts.prototypes, name, opts.ownContextProto);
  const prototypes = prototypesFromSymbols(opts.symbols, ownContext.prototypes ?? {});
  // See the same call in pipeline.ts: a backend that cannot print switch fall-through must not be
  // handed a tree carrying one, because its refusal costs the whole candidate (and, when every
  // candidate carries it, the whole row). Left out on purpose, each added per candidate below:
  //   - `inferredSymbols` / `orderLicensedGlobals`: each lift setting reads its own lifted fn, and
  //     the shapes are filtered against the map and `declSymbols` first. `structOpts` spreads them
  //     straight after this object, where the builder would have put them.
  //   - `copyReturnTails` and `joinPastReturns`: the return-tail reading is a ranked variation here
  //     (the `/ret-copy` alternative, and `copiesBarred` on the default pass).
  //   - `onGap`: candidates are compiled and a gap marker never compiles, so structure()'s default
  //     'strict' is the policy.
  const baseOpts = structuringOptions({
    target,
    name,
    returnsVoid: declaresVoidReturn(prototypes[name]),
    prototypes,
    backend,
    symbols: opts.symbols ? symbolsByName(opts.symbols) : undefined,
    contextGlobals: opts.contextGlobals,
    ownContextProto: ownContext.ownContextProto,
  });
  // Branch-sense is a differ-ranked VARIATION, the same class as param signedness: a divergent `if`
  // can be spelled with either sense (`if (c) A else B` vs `if (!c) B else A`), and which one the
  // source compiler emitted is genuinely ambiguous from asm. There is no safe global heuristic
  // (`ifor` wants positive, `simpleif` wants negated, `diamond` wants positive) — emit BOTH senses
  // and let the differ referee. The default sense is always among them, so this never scores
  // worse; it only wins where the flip matches.
  // Read off the base options' own settings (`structureOptionsFor`), which record nothing.
  const defSense = baseOpts.tracked?.read('preserveDivergentBranchSense') ?? true;
  // `/defsite` — def-site-anchored constant merge copies (structure.ts anchorConstCopies) — is a
  // structure variation on the same footing as branch sense: where the asm materialized a merge
  // constant is placement evidence, but whether the SOURCE spelled it there is genuinely
  // ambiguous, so both placements are emitted and the differ referees. Crossed with branch sense
  // (an anchored copy empties an arm, which is exactly what changes which sense wins); the dedup
  // below collapses every candidate the anchoring left unchanged.
  //
  // `/defsite/loop-entry` widens it to a LOOP HEADER's entry const (`int s = 0;` above the guard
  // rather than on the edge into the loop). Its own setting rather than a widening of `/defsite`
  // because it is a SECOND placement decision: a function carrying both kinds of anchorable const
  // has THREE spellings, and folding the two decisions into one boolean would delete the middle
  // one — measured on klonoa's TransitionSelfRemoveFadeIn, where 448 of the 896 sources `/defsite`
  // reaches became unreachable. Enumerated as a CHAIN (none ⊂ plain ⊂ plain + entry) rather than a
  // 2×2 cross: the fourth setting costs another quarter of the whole fan — the anchor dimension
  // multiplies everything below it — and no row has been shown to need it.
  //
  // The spelling booleans hand-carried outside `STRUCTURE_VARIATIONS`
  // (`bitfields`, `ptrElems`, `declRank` and the anchor pair) start from one record, so the
  // default setting lives in one place instead of six literals that can disagree. Each entry
  // states only what it VARIES — which is the whole content of the chain above.
  const STRUCTURE_DEFAULTS = { anchor: false, entry: false, bitfields: true, ptrElems: true, declRank: true };
  const senseAnchor: (typeof STRUCTURE_DEFAULTS & { variations: readonly Variation[]; sense: boolean })[] = [
    { ...STRUCTURE_DEFAULTS, variations: [], sense: defSense },
    { ...STRUCTURE_DEFAULTS, variations: ['flip-branch'], sense: !defSense },
    { ...STRUCTURE_DEFAULTS, variations: ['defsite'], sense: defSense, anchor: true },
    { ...STRUCTURE_DEFAULTS, variations: ['flip-branch', 'defsite'], sense: !defSense, anchor: true },
    { ...STRUCTURE_DEFAULTS, variations: ['defsite', 'loop-entry'], sense: defSense, anchor: true, entry: true },
    {
      ...STRUCTURE_DEFAULTS,
      variations: ['flip-branch', 'defsite', 'loop-entry'],
      sense: !defSense,
      anchor: true,
      entry: true,
    },
  ];
  // `/flip-join` — the JOINED-if sibling of `/flip-branch` (structure.ts
  // negateJoinedBranchSense): a reconverging two-armed if reads the same fall-through-is-then
  // layout evidence the divergent case does, so the DEFAULT sense is the divergent one's and
  // this variation emits the other. Read off the TARGET's sense, not this candidate's `s.sense`, so
  // `/flip-branch` still moves only divergent ifs and the two variations stay independent. The name
  // therefore names a sense RELATIVE to the target's default: a candidate's variations quoted from a
  // log identify a candidate only together with the tree that produced it, which is what the `[asmlift source
  // <commit>]` stamp on the `[ranked]` line is for (docs/ranked-repro.md).
  // Crossed with the pair above. The two senses are two different sources wherever a two-armed
  // joined `if` exists at all — agbcc emits different bytes for the arms-swapped spelling — and
  // all three things that invert the polarity are per-SITE where this variation is per-function, so no
  // per-function predicate decides it: a short-circuit fold choosing the orientation, a
  // conditional branch relayed past Thumb's ±256-byte reach, and a rotated loop's zero-trip guard,
  // where the `if` is the compiler's own and no source sense exists to be faithful to. The FIRST
  // of the three is now decided per site rather than enumerated — `/site-sense` (rank-variations.ts)
  // reads the orientation the fold records — and this variation stays because the other two are not.
  // The third
  // is what keeps the residue on targets that have neither: rows still win on the variation under
  // gcc2.7.2 / gcc2.7.2kmc / mwcc, with no `short-circuit` tag and no Thumb branch range to
  // explain them, and most of those carry `loop`. A function with no two-armed joined if emits identical
  // source and the dedup collapses it before any compile.
  const senseOnly = [
    ...senseAnchor.map((s) => ({ ...s, join: false })),
    ...senseAnchor.map((s): typeof s & { join: boolean } => ({
      ...s,
      variations: [...s.variations, 'flip-join'],
      join: true,
    })),
  ];
  // THE PER-SITE SENSE MEASUREMENT, a structure variation never enumerated by default: every mask
  // over the sense sites, crossed with the whole fan. It exists to price the fork the two booleans above cannot express
  // — 2^n on a function with n sites, which is the number a decidable predicate would replace —
  // and to say whether the target's configuration is REACHABLE at all. Not enumerated unless the
  // caller asks; `structure()`'s own `branchSenseFlipSites` is the seam it drives.
  const maskSites = (m: number): ReadonlySet<number> => new Set([...Array(32).keys()].filter((i) => (m >> i) & 1));
  const senseMasks = Array.from({ length: 1 << (opts.perSiteSenseBits ?? 0) }, (_, m) => m);
  const baseSense = senseMasks.flatMap((m) =>
    senseOnly.map((s) => ({
      ...s,
      ...(m === 0 ? {} : { variations: [...s.variations, withSubject('sense', String(m))] }),
      // Always present, `undefined` at mask 0: an optional key added on one arm of a ternary would
      // make the two arms different object TYPES, and the list is what the whole fan spreads from.
      flipSites: m === 0 ? undefined : maskSites(m),
    })),
  );
  // `/no-bitfield` — keep the honest shift spelling where the map would name a bitfield member.
  // The named read recompiles at the DECLARATION's access width; where that diverges from the
  // asm's load width, the shifts are the spelling that matches — so both are emitted and the
  // differ referees. Enumerated only when the map carries any bitfield member at all (checked
  // below), so the 2× cross is paid exactly by the functions it can help; the dedup collapses
  // every candidate where no fold fired.
  const bitfieldSettings =
    opts.symbols !== undefined && declaresBitfields(opts.symbols)
      ? [
          ...baseSense,
          ...baseSense.map((s): typeof s => ({ ...s, variations: [...s.variations, 'no-bitfield'], bitfields: false })),
        ]
      : baseSense;
  // `/connective`'s enumeration gate, read off the pass's OWN refusal rather than from a second
  // copy of its matcher: the fold reports every site where the PAIRWISE comparison-tree refusal is
  // the ONE thing stopping it — asked after `sameArgs` and the negatability check, so a report
  // means a candidate that DIFFERS, not a refusal merely reached — and a function with none has no
  // inhabitant for the variation.
  //
  // PER SYMBOL-MAP SETTING, on a lift of its OWN, for the reason the `/setup-args` gate below states
  // for itself: no lift may be governed by a fact measured on a different one. The pin and
  // `/setup-args` cannot move this answer — neither a parameter's type nor a call's argument list
  // moves a `cond_br` — but a SYMBOL MAP can, by lifting a pool-loaded comparison constant as a
  // `gaddr` the const-test test then does not read. Measured once and NOT re-derived since: over
  // the real rows that lifted, 21 sites mapped and 21 raw with no per-row divergence. Read that as
  // the REASON the gate is asked per symbol-map setting, not as a fact about today's corpus — it carries no
  // commit stamp. The SYNTHETIC tier is inside that comparison rather than exempt from it: 9 of
  // its 770 rows carry a map (`SynthSpec.symbols`) in the committed artifact, and that count moves
  // every time a map row is added, so re-derive it rather than carrying this one forward. So this
  // buys no candidate; what
  // it buys is that a lift-time change which splits them enumerates both settings rather than
  // silently dropping one, the failure nothing reports.
  let sharedLiftTreeOwned = false;
  let sharedLiftExtendedReaders = false;
  let sharedLiftFoldedStore = false;
  let sharedLiftNarrowMembers = false;
  // Shared lift: recover ONCE with no signedness pin, to learn which entry params are
  // pointers/aggregates so they are excluded from the signedness variation (see NO_PIN_KINDS). One
  // extra lift+recover, no compile. (The shared lift deliberately stops after recoverTypes — it only reads the param KINDS, so
  // the totality contract / return-sinking of the full spine are not run on it.)
  const sharedLift = liftStamped(
    name,
    asm,
    target,
    prototypes,
    opts.asmData,
    opts.symbols,
    opts.contextGlobals,
    { calleeBodies: opts.calleeBodies, asmIncludes: opts.asmIncludes },
    ownContext.ownContextProto,
  );
  // The ARRAY SHAPES the input assembly evidences (raise/globalshape.ts), for the DECLARATION
  // half. Read off the shared lift's LIFTED form — before the fold below and the tower rewrite it —
  // because the base-materialization order the derivation's licence reads does not survive them.
  // Derived from the shared lift like `accessFacts` beside it, and for the same reason: it is a
  // lift-time fact. The candidate half reads its OWN lift (each symbol-map setting lifts
  // differently), just as the structure variations do.
  const sharedLiftShapes = inferGlobalArrays(sharedLift, target);
  // The order the entry block loads global addresses in, off the same LIFTED form and for the same
  // reason: `/structbase` takes a pointer only to a global this block loads before its first call, in that order
  // (l3/structbase.ts), and the folds below may move the loads it reads.
  const entryLoads = entryAddressOrder(sharedLift);
  applyIdiomPatterns(sharedLift, target, opts.patterns);
  runPreRecovery(sharedLift, target, () => verify(sharedLift), prototypes[name], {
    shortCircuit: {
      onTreeOwned: () => {
        sharedLiftTreeOwned = true;
      },
    },
    paramWidth: {
      onExtendedReaders: () => {
        sharedLiftExtendedReaders = true;
      },
    },
    displaced: {
      onFoldedStore: () => {
        sharedLiftFoldedStore = true;
      },
    },
    structs: {
      onNarrowMembers: () => {
        sharedLiftNarrowMembers = true;
      },
    },
    ownContext: ownContext.ownContextProto,
  });
  recoverTypes(sharedLift);
  const ptrIdx = new Set<number>(
    sharedLift.blocks[0].params.flatMap((p, i) => (NO_PIN_KINDS.has(p.type.kind) ? [i] : [])),
  );
  // Access facts for name-only symbol declarations (see bareGlobalAccessFacts) — derived once
  // from the shared lift: widths/offsets are lift-time facts, identical across every candidate.
  // Ungated on `opts.symbols`: map-less candidates now carry name-only refs too (see
  // `bareGlobalSymbols`), and these facts are their declarations' WIDTH AUTHORITY — without them
  // every map-less decl would be the `extern u32` fallback and a bare `gCell = x` would compile
  // to `str` where the target says `strh`. One IR walk; on a function with no `gaddr` at all
  // (every synthetic corpus row) it returns the same empty map the gate used to hand back.
  const accessFacts = bareGlobalAccessFacts(sharedLift);
  //
  // The MAPPED setting reads it off the shared lift below, itself a lift in exactly that
  // configuration — reuse, not inheritance. Only a setting lifting under DIFFERENT symbols pays a
  // lift of its own, so the price is one per `/raw-globals` setting and zero on a map-less row,
  // never per candidate.
  //
  // DECLARED AFTER THE SHARED LIFT'S OWN `runPreRecovery` ON PURPOSE, and that placement is the
  // memo's precondition: the mapped case returns `sharedLiftTreeOwned`, which is only the answer once the
  // shared lift's `onTreeOwned` hook has had its chance to fire. Called any earlier it would report a confident
  // `false` for a function that owns a tree. As a `const` below that call, an early call is a TDZ
  // ReferenceError instead — a wrong answer traded for a loud one.
  //
  // `/narrow-param`'s gate is read off the same lift the same way: the width pass reports a
  // parameter the variation's lift would narrow (raise/pre-recovery.ts `ParamWidthOptions`). So is
  // `/far-cast`'s: the displaced-access fold reports a store it moved into a struct. And
  // `/narrow-member`'s: struct recovery reports an array-shaped base it would declare as a struct.
  const liftReportsIn = (
    symbols: typeof opts.symbols,
  ): { treeOwned: boolean; extendedReaders: boolean; foldedStore: boolean; narrowMembers: boolean } => {
    if (symbols === opts.symbols) {
      return {
        treeOwned: sharedLiftTreeOwned,
        extendedReaders: sharedLiftExtendedReaders,
        foldedStore: sharedLiftFoldedStore,
        narrowMembers: sharedLiftNarrowMembers,
      };
    }
    const p = liftStamped(
      name,
      asm,
      target,
      prototypes,
      opts.asmData,
      symbols,
      opts.contextGlobals,
      { calleeBodies: opts.calleeBodies, asmIncludes: opts.asmIncludes },
      ownContext.ownContextProto,
    );
    applyIdiomPatterns(p, target, opts.patterns);
    const seen = { treeOwned: false, extendedReaders: false, foldedStore: false, narrowMembers: false };
    runPreRecovery(p, target, () => verify(p), prototypes[name], {
      shortCircuit: {
        onTreeOwned: () => {
          seen.treeOwned = true;
        },
      },
      paramWidth: {
        onExtendedReaders: () => {
          seen.extendedReaders = true;
        },
      },
      displaced: {
        onFoldedStore: () => {
          seen.foldedStore = true;
        },
      },
      structs: {
        onNarrowMembers: () => {
          seen.narrowMembers = true;
        },
      },
      ownContext: ownContext.ownContextProto,
    });
    return seen;
  };
  // `/no-ptr-elem` — keep the honest byte arithmetic where the map would spell a whole-element
  // subscript through a pointer MEMBER (`gBg.pMap[i + 157]`). The two are the same address and
  // DIFFERENT objects — measured against agbcc, they differ in which register the `add` targets at
  // every constant tested — so which side matches is per-function knowledge the asm does not
  // carry, and the differ referees it exactly as it referees `/no-bitfield`.
  //
  // THE CROSS IS EXPENSIVE AND THE GATE IS WHAT BOUNDS IT, so the gate is asked of THIS FUNCTION,
  // not of the map: a pointer member is only ever spelled off a container the function names, and
  // every named global reaches the IR as a `gaddr`. A map-wide `some` would charge the cross to
  // every function lifted alongside such a symbol, which is co-occurrence, not reach. The map must
  // still declare a pointee WIDTH of 1, 2 or 4 — nothing else is an element — and `isPtrField` is
  // the shared two-fact test, so this gate and the rule it gates cannot disagree about what a
  // pointer member is.
  //
  // (`/no-bitfield` above still asks the MAP rather than the function; narrowing it would be this
  // same edit against a different measurement. Its cross is censused below beside this one.)
  //
  // Where it DOES reach, the cross is the honest price of an alternative the differ has to referee,
  // and on the corpus's largest fan it is large: `kleod:ProcessInputAndUpdateEntities` enumerates
  // 58,752 candidates of which 23,040 carry this variation, so removing it leaves 35,712 — a factor of 1.65,
  // not a doubling. A ROUNDER NUMBER IS NOT A SAFER ONE: re-measure rather than reaching for a
  // vaguer word. The instrument is `decompileRanked`'s own enumeration, and a direct
  // `enumerateCandidates` call from a standalone script is NOT it (an ESM/CJS duplicate of this
  // module answers 544 where the harness answers 952 on `SetupBG3WindowOverlay`).
  //
  // The two variations are also NESTED rather than independent — `ptrElemSettings` is built by doubling
  // `bitfieldSettings`, so this variation's candidates include the `/no-bitfield` ones and adding the
  // two families' counts double-counts the overlap: on that same row 12,672 of the 23,040 carry BOTH
  // variations, which is half of `/no-bitfield`'s own 25,344. A per-family price read off either
  // variation alone therefore double-counts more than half of this row's cross.
  //
  // EXACTLY ONE WINNER IN THE ARTIFACT CARRIES `/no-ptr-elem` — `synthetic:ptrelem:agbcc`,
  // match at 0. READ THAT ONE, NOT A ZERO: the variation is two-sided where it fires. Compile the byte
  // spelling and the element spelling of the SAME address with the klonoa checkout's own agbcc,
  // lift each back with that project's own map, and the `/no-ptr-elem` candidate is the ONLY one that matches the
  // byte target while the default is the only one that matches the element target — on a constant
  // element offset, at one element in, at a pointee width of 1, and on a STORE.
  // `cli/test/matching/ptr-elem-variation.test.ts` is that measurement, and deleting the `ptrElemSettings`
  // cross turns 8 of its 13 assertions red — the four BYTE-target ones (each scoring 1
  // rather than 0) and the four that check the variation is enumerated at all — while its four
  // ELEMENT-target ones stay green, which is the two-sidedness itself. A low count over the REAL
  // tier counts something else: klonoa's map declares a sized pointer member at ONE address, and
  // every decompiled caller of it happens to be written in the element form.
  //
  // WHERE IT GENUINELY DOES NOT REACH, measured on the same probes: at element offset ZERO the two
  // spellings emit the IDENTICAL source (`((u16 *)gSym.pMap)[a0]`, because with no constant left there
  // is nothing for the byte form to spell differently), the tree dedup collapses the pair — 10
  // candidates, not 12 — and neither matches a byte-form target. That is an open gap in the
  // spelling, not a refusal of this variation.
  //
  // STATE THE DENOMINATOR, AND DERIVE IT FROM REACH RATHER THAN FROM CO-OCCURRENCE — the same
  // distinction the paragraph above draws about the gate, applied to the gate's own price.
  // "Offered only where a symbol map exists" is true and useless: all 252 real rows carry a map,
  // so that framing hands back 151 rows with a winner, which is the map-wide `some` this gate was
  // written to avoid. The gate is per-FUNCTION, so census the FUNCTIONS. Enumerating every real
  // case (candidates only, `ASMLIFT_CANDCACHE=0`, the harness's own inputs) and counting rows with
  // any surviving `/no-ptr-elem` candidate: TWO — `kleod:ProcessInputAndUpdateEntities` (23040 of
  // its 58752) and `kleod:SetupBG3WindowOverlay` (128 of 952), and only the first has a
  // winner at all, the second being `noncompile`. THE TWO-ROW REACH IS STABLE AND THE
  // COUNTS ARE NOT — they move with every fan-widening variation, so re-run the census rather than
  // quoting these. So the REAL tier's "0 winners carry it" is 0 of ONE here, not 0 of 151 and not
  // 0 of the artifact's row count. That census enumerates 155 of the 252 real rows — the
  // 151 with a winner plus its 4 `noncompile` rows — and the 97 it cannot enumerate are
  // exactly the rows the artifact declines. What makes "no row is LOST" a proof rather than a
  // sample is the soundness rule instead: this variation only ADDS candidates, so a row whose winner
  // does not carry it cannot move when it is removed. The same census prices `/no-bitfield`: it
  // survives dedup on FIVE real rows — `ProcessInputAndUpdateEntities` 25344, `CountCollectedGems`
  // 192, `UpdateWorldMapNodeAnim` 168, `UpdateHUDCounterDisplay` 96, `CopyBGScrollTiles` 4 — every
  // one of them a row with a winner, and none of the five wins under it. So its map-wide
  // enumeration gate buys a candidate cross on 5 functions and the dedup collapses it everywhere
  // else.
  //
  // WHERE THE WINNERS ARE, since the REAL tier has none for either variation: the SYNTHETIC tier
  // carries rows that hand asmlift a map (`SynthSpec.symbols`), and both variations win on one —
  // `/no-bitfield` on `bfwordread` and `bfwordwrite`, `/no-ptr-elem` on `ptrelem`, each a match at
  // 0 that becomes a NONMATCH when its own variation is ablated. A CENSUS OF WINNERS' VARIATIONS IS
  // SCOPED TO ITS TIER AND ITS COMMIT: say which tier a count is over, and re-derive it rather than carrying it
  // forward.
  // The name-keyed map `baseOpts` already built, not a second `symbolsByName` walk over the same
  // input: the function is deterministic and unmemoized, nothing in packages/core mutates a
  // SymbolMap or a map it returns, and `baseOpts` is never reassigned — so this is the same map,
  // 25-47 ms cheaper on the large vendored ones. The same idiom `mapSymbols` below uses.
  const byName = baseOpts.symbols;
  const fnHasSizedPtrFields =
    byName !== undefined &&
    [...bareGlobalSymbols(sharedLift).keys()].some((n) => {
      const i = byName.get(n);
      return (
        i !== undefined &&
        [...(i.layout ?? []), ...(i.pointee?.layout ?? [])].some(
          (f) => isPtrField(f) && (f.pointeeSize === 1 || f.pointeeSize === 2 || f.pointeeSize === 4),
        )
      );
    });
  const ptrElemSettings = fnHasSizedPtrFields
    ? [
        ...bitfieldSettings,
        ...bitfieldSettings.map((s): typeof s => ({
          ...s,
          variations: [...s.variations, 'no-ptr-elem'],
          ptrElems: false,
        })),
      ]
    : bitfieldSettings;
  // `/flat-rank` — spell a multidimensional global's access as the FLAT byte arithmetic
  // (`*(u16 *)((r << 11) + (i << 1) + (u32)&g)`) where the default recovers the map's declared
  // subscripts (`g[r][i]`). The recovery's evidence is a term at the declared ROW stride, and that
  // is evidence the residual carries a row — NOT evidence about which of the two spellings that
  // both produce it was written. Compiled (structure.ts `spellDeclaredSubscripts` carries the
  // table): the two differ only in where the pool load sits under agbcc, kmc and mwcc, and are
  // BYTE-IDENTICAL under IDO, which also distributes the flat sum into the same separate scales.
  // So the asm underdetermines it on every compiler measured, and the differ referees — the same
  // posture as `/no-ptr-elem` and `/no-bitfield`.
  //
  // THE GATE IS ASKED OF THIS FUNCTION, not of the map, for `/no-ptr-elem`'s reason: a declared
  // subscript is only ever recovered off a global the function NAMES, and every named global
  // reaches the IR as a `gaddr`. `arrayInnerExtents` is the recovery's own rank test, called here
  // rather than re-spelled, so the gate cannot be narrower than the rule it gates. It is still a
  // superset — it does not know the access WIDTH, and it cannot know whether any residual carries
  // a row term — so where the variation changes nothing the tree dedup below collapses the pair and the
  // fan does not grow. OVER THE ARTIFACT'S 957 ROWS: 10 name such a symbol at all — 9 of them in
  // their winning `symbolsUsed`, the tenth (`kleod:SetupBG3WindowOverlay`) in a source its row
  // cannot compile, which is why the count is taken off the emitted sources and not off
  // `symbolsUsed`, where a row with no winner is invisible. RE-DERIVE THIS PAIR RATHER THAN
  // RE-ANCHORING IT: adding one map-bearing row moves it, and one of the nine is exactly that —
  // `synthetic:sbscope:agbcc`, whose map declares `dims: [4, 1024]`.
  //
  // THE GATE READS THE MAP **OR** THE DERIVED SHAPES, and the map half alone was a live bug: since
  // raise/globalshape.ts, `structure()` builds the symbol render context from the UNION of the
  // project map and the shapes the asm evidences, so a MAP-LESS function whose own strides nest
  // (`synthetic:tblrank2:agbcc`) now spells `gPtrTbl[a0][a1]` by default while its flat sibling
  // `*(s32 *)((a1 << 2) + (a0 << 3) + (u32)&gPtrTbl)` — a genuinely different tree — was
  // enumerated nowhere. A variation exists BECAUSE the asm underdetermines the question; supplying the
  // rank from a new place does not make it determined, and nothing reports a candidate that was
  // never enumerated. Map first, exactly as everywhere else: a name the map knows is answered by
  // the map.
  const derivedOrMapped = (n: string): SymbolInfo | undefined => byName?.get(n) ?? sharedLiftShapes.get(n);
  const fnNamesMultidimArray = [...bareGlobalSymbols(sharedLift).keys()].some((n) => {
    const i = derivedOrMapped(n);
    return i !== undefined && i.shape === 'array' && (arrayInnerExtents(i)?.length ?? 0) > 0;
  });
  const declRankSettings = fnNamesMultidimArray
    ? [
        ...ptrElemSettings,
        ...ptrElemSettings.map((s): typeof s => ({
          ...s,
          variations: [...s.variations, 'flat-rank'],
          declRank: false,
        })),
      ]
    : ptrElemSettings;
  // The structure-variation chain, derived from STRUCTURE_VARIATIONS: each admitted variation doubles
  // the list, the settings without it first — order is load-bearing for the dropped-default skip
  // below (every default sibling enumerates before the alternative that applies the variation, so
  // an alternative's stripped-key lookup always finds a sibling that has already run or been
  // condemned). Each variation's rationale lives on its table
  // entry; both settings are always emitted and the differ referees, never a fixed default — the
  // dedup below collapses a pair wherever the variation changed nothing.
  const sharedLiftDefs = defOpMap(sharedLift);
  type StructureSetting = (typeof ptrElemSettings)[number] & Record<StructureVariation['flag'], boolean>;
  /** Every structure variation OFF — seeded from the table so an added variation is one table entry and not a second
   *  hand-edited literal, in table order like everything else derived from it.
   *
   *  WHAT THE CAST CANNOT CATCH: a `StructureVariation['flag']` union member with NO table entry.
   *  `Object.fromEntries` types its result by the key type it was handed, not by the union, so the
   *  assertion is taken on trust where the hand-written literal was checked. Such a member is
   *  inert either way — every reader of these flags iterates `STRUCTURE_VARIATIONS`, so a flag with no
   *  entry is never read — but it stops being a type error and becomes an absent field. */
  const allStructureVariationsOff = Object.fromEntries(
    STRUCTURE_VARIATIONS.map((variation) => [variation.flag, false]),
  ) as Record<StructureVariation['flag'], boolean>;
  let structureSettings: StructureSetting[] = declRankSettings.map((s) => ({ ...s, ...allStructureVariationsOff }));
  // `beside` doubles only the settings already carrying the variation it names, so that one must come
  // earlier in the table: a reorder would otherwise drop all its candidates without a word.
  const enumerated = new Set<StructureVariation['flag']>();
  // the variations past their gates: only these have an ON sibling for an OFF witness to skip
  const admitted = new Set<StructureVariation['flag']>();
  for (const variation of STRUCTURE_VARIATIONS) {
    if (variation.beside !== undefined && !enumerated.has(variation.beside)) {
      throw new Error(
        `STRUCTURE_VARIATIONS lists /${variation.name} ahead of the variation it is enumerated beside (${variation.beside})`,
      );
    }
    enumerated.add(variation.flag);
    // the registry's target gate first (variation-tokens.ts `offeredOn`, the drawer's target line): a
    // variation withheld on this compiler is never crossed into its settings
    if (
      !offeredOn(target, [variation.name]) ||
      (variation.sharedGate !== undefined && !variation.sharedGate(sharedLift, sharedLiftDefs))
    ) {
      opts.onVariationGated?.(variation.name);
      continue;
    }
    admitted.add(variation.flag);
    // a variation enumerated only `beside` another doubles only the settings carrying that one
    const besideOf = variation.beside;
    structureSettings = [
      ...structureSettings,
      ...structureSettings
        .filter((s) => besideOf === undefined || s[besideOf])
        .map((s) => {
          const on: StructureSetting = { ...s, variations: [...s.variations, variation.name] };
          on[variation.flag] = true;
          return on;
        }),
    ];
  }
  /** Is this a setting where no structure variation is on, other than `/flip-branch`? The default-setting abort guard's
   *  other half: at the default LIFT setting a failure here aborts the row, because it says the lift
   *  is broken rather than that one variation cannot spell this tree.
   *
   *  `s.variations.length === 0` IS NOT THE SAME TEST, which is why this is a named predicate rather than
   *  the length check it looks like. `/flip-branch` names a branch sense RELATIVE to the target's
   *  default, so both of its senses pass this test: the flipped one carries a variation, and `sense` is
   *  not among the flags read here. `/flip-join` does not pass, because `join` is one of the five
   *  hand-carried booleans below. The table's own flags decide, plus those five. */
  const isDefaultSetting = (s: StructureSetting): boolean =>
    !s.anchor &&
    !s.join &&
    s.bitfields &&
    s.ptrElems &&
    s.declRank &&
    STRUCTURE_VARIATIONS.every((variation) => !s[variation.flag]);
  /** Does a failure ABORT THE ROW, rather than drop the setting that threw? Only on the default
   *  candidate's own path: no variation named by the symbol-map setting or the lift setting —
   *  `settingVariations` is both, as the candidate spells them — and, where a structure setting is
   *  named, the default one. Anywhere else the failure is a dropped variation, reported through
   *  `onEnumerationError` under the same names. The lift, the raise and the structuring all ask
   *  this one predicate, so a setting that names a new variation is seen by all three. */
  const abortsRow = (settingVariations: readonly Variation[], s?: StructureSetting): boolean =>
    settingVariations.length === 0 && (s === undefined || isDefaultSetting(s));

  /** keyed by `draftKeys.key(draft)`, never by the draft itself (DraftKeys says why) */
  const seen = new Map<string, Candidate>();
  const draftKeys = new DraftKeys();
  const seenTrees = new Set<string>();
  /** the pre-respell variations' own tree dedup — see their loop for why it is not `seenTrees` */
  const seenPreRespell = new Set<string>();
  const out: Candidate[] = [];
  // The map-derived VALUE references one emitted tree contains, applied at every point a candidate
  // is finalized and derived from the tree that candidate emitted. No pipeline stage carries refs
  // (SFn has no such field), so a future l3 pass that rewrites the tree can never leave a stale ref
  // behind: whatever tree reaches emit is the tree the refs describe, by construction. Collected
  // against the FULL name-keyed map for EVERY candidate — the '/raw-globals' sibling drops
  // the map's shaped SPELLINGS, but its tree still NAMES pool/reloc-derived globals (ARM
  // `.word gSym`, MIPS `%lo(gSym)`), and those references need declarations in the self-declared
  // scoring world exactly like the named candidate's (without them every raw sibling fails to compile
  // there, and the eval-winning raw candidate becomes unreproducible outside project headers).
  // The volatility tie-break's input, derived at the same moment as the refs and for the same
  // reason: whatever tree reaches emit is the tree it describes. Absent on a target that declares
  // no device window, which is how every non-GBA target opts out.
  const volOf = (tree: SFn): { deviceVolatile?: number } => {
    const n = deviceVolatileClaims(tree, target.capabilities.deviceRegisters);
    return n > 0 ? { deviceVolatile: n } : {};
  };
  // Every refusal is reported at most once per (name, reason): `refsOf` runs per CANDIDATE over
  // the same dictionary derived from the shared lift, so without this the caller would hear the
  // same refusal once per candidate in the fan (hundreds of times on a wide row).
  const refusalsSeen = new Set<string>();
  const refuse = (name: string, reason: RefusedDeclarationReason): void => {
    if (refusalsSeen.has(`${name}\u0000${reason}`)) {
      return;
    }
    refusalsSeen.add(`${name}\u0000${reason}`);
    opts.onRefusedDeclaration?.(name, reason);
  };
  // The names the tree spells are read out of the asm's own literal pool / relocations and
  // synthesized as name-only symbols (`bareGlobalSymbols`); where a symbol MAP knows a name, the
  // map's facts WIN. A UNION rather than an either/or: the per-CALL fallback it replaced
  // (`opts.symbols ?? bareGlobalSymbols(...)`) let ONE map entry switch the synthesis off for
  // every OTHER name in the function, so supplying more information made the tool strictly
  // worse. A union cannot — each name is declared by whichever half knows more about it.
  // SCOPE: `declSymbols` is used ONLY here. It must never reach `opts.symbols`/`baseOpts.symbols`
  // or `liftStamped` — feeding it to the lift would turn on pool promotion, interior
  // attribution and the `/raw-globals` variation, which is a different (and source-moving) change.
  // THREE halves now, in increasing authority: the name-only pool/reloc symbols, the array shapes
  // the asm evidences for them (raise/globalshape.ts — an `extern u16 gTbl[];` where the bare
  // spelling needs one, and the declaration a candidate spelling `gTbl[i]` cannot compile
  // without), and the project map, which knows more than either.
  const mapSymbols = baseOpts.symbols;
  const targetSymbols = new Map<string, SymbolInfo>([
    ...initAddressSymbols(sharedLift),
    ...bareGlobalSymbols(sharedLift),
    ...sharedLiftShapes,
  ]);
  const declSymbols = new Map<string, SymbolInfo>([...targetSymbols, ...(mapSymbols ?? [])]);
  // The four per-enumeration constants named at the seam rather than captured across 60 lines of
  // closure (rank-declare.ts states why they belong on one object).
  const refsOf = makeRefCollector({
    declSymbols,
    accessFacts,
    mapSymbols,
    targetNames: new Set(targetSymbols.keys()),
    // The MERGED table, the same one the frontend was handed above, so the declaration a candidate
    // carries and the lift that produced it cannot state different things about a callee.
    prototypes,
    target,
    refuse,
    own: Object.hasOwn(prototypes, name) ? prototypes[name] : ownContext.ownContextProto,
  });
  // THE RESPELL SET, as a function whose PARAMETER LIST is the invariant the tree skip below
  // rests on: every source here is a pure function of the structured tree and this call's own
  // constants, so a tree an earlier structure setting already produced can only re-emit sources
  // `seen` already holds. Inline in that loop the invariant would be a comment asking future respell
  // variations not to read `fn` or the structure flags; as a signature, a variation that needs one
  // has to widen it in front of a reviewer. The same argument l3/ast.ts's `walkExprs` header makes
  // for its own shape, and it counts for more here: a variation reading `fn` would not misprint a
  // candidate, it would DELETE one,
  // and nothing in the harness reports a candidate that was never enumerated.
  // `preRespellVariations` names the tree this call re-spells, and it is a diagnostic argument only: it
  // reaches `onEnumerationError` and nothing else, so the invariant the parameter list states above —
  // every source is a pure function of the tree and this call's own constants — is untouched by
  // it. It exists because the pre-respell variations call this on a REWRITTEN tree, where a refusal
  // of the default source is a refusal of the rewrite, not of the row's own tree.
  //
  // IT PREFIXES EVERY `onEnumerationError` IN THIS FUNCTION, not just the default emit's, and that is
  // the whole point rather than a detail: every one of them is reachable from both calls, and the
  // variations each one already carries are, on a pre-respell tree, variations applied to the
  // rewrite. Reported without this prefix, a refusal of `/unmerge/volatile` reads as a refusal
  // of `/volatile` — a candidate that did not fail and is still in the fan. The order
  // is the candidates' own (`[pf.name, ...sp.variations]`), so a reported name and an enumerated
  // candidate's variations name the same candidate the same way.
  //
  // THE COMPARE-SIGNEDNESS PROOF, asked of every tree a source is emitted from rather than of the
  // passes that build them. Emission pins each unsigned compare it lowers (structure.ts), but a
  // respell that substitutes into a compare — `/unmerge` putting an arm's `s16` global where the
  // pinned `u32` local stood, against an `s32` parameter — re-renders it signed. So the finished
  // tree is judged here, and a signed rendering of an `icmp_u*` is `matchOnly` whoever produced it.
  const cmpProof = (tree: SFn): { matchOnly?: true; signedUnsignedCompare?: true } =>
    signedOverUnsignedCompare(tree) ? { matchOnly: true, signedUnsignedCompare: true } : {};
  const respellTree = (sfn: SFn, preRespellVariations: readonly Variation[] = []): TreeSources => {
    // The walk→index respell variation (l3/reindex.ts) is a THIRD variation on the same footing as
    // signedness and branch sense: whether the source spelled `*p; p++` or `arr[i]` is
    // genuinely ambiguous from asm (compilers strength-reduce the latter into the former), so
    // when a loop re-spells, BOTH representations are emitted and the differ referees. The
    // respelled tree passes the same boundary contracts as the default; one that fails them is
    // dropped here — never scored, never able to win.
    const sources: TreeSource[] = [];
    // The DEFAULT source takes the same posture as every respell variation below: a backend that
    // declines by throwing costs this tree — its default source and the respelled sources built
    // from it — never the row. The opposite posture from the STRUCTURE refusal below, which aborts
    // the row at the default setting, and for the reason that separates them: that one says the lift is
    // broken, this one that the target language has no spelling for a tree the lift got right
    // (structuring is language-neutral, and the signedness pins it inserts are `cast` nodes the
    // Pascal backend loud-declines). Refusing EVERY tree is still loud — the empty-enumeration
    // check at the end raises the last refusal.
    try {
      sources.push({ variations: [], ...emitted(backend, sfn), ...refsOf(sfn), ...volOf(sfn), ...cmpProof(sfn) });
    } catch (e) {
      reportThrow(preRespellVariations, e);
      return { sources, emit: { error: e } };
    }
    // Respell variations — each on the same footing as signedness/branch sense, each guarded:
    // it must pass the same boundary contracts as the default AND emit (a backend that declines
    // by throwing — Pascal loud-fails unspellable shapes — drops the candidate, never aborts the
    // enumeration). A dropped respell variation loses nothing: the default remains.
    //
    // POLICY: respell variations derive from the tree they are handed, un-respelled (its default
    // source), only — they do not compose unless
    // one of these compositions sanctions it, each with its own admission bar: `/volatile`
    // narrowed onto a variation's own locals, the STACKED variations and the PAIRINGS, which all
    // derive from or compose onto a source, plus the PRE-RESPELL variations (PRE_RESPELL_VARIATIONS,
    // applied to the TREE before this respell set runs over it; its admission bar is stated at the
    // table) —
    // plus MULTI-RESULT variations: one variation whose single application has several legitimate
    // results (which locals a coalesce merges, which pointers /volatile qualifies) emits
    // each as its own candidate via `respellEach`, capped at the variation, with the default
    // retained; the results may also ride an already-sanctioned composition (the /livebase/volatile
    // subsets), since they add no new variation to it.
    // `/volatile` composes only onto a variation whose output CENTRES ON a
    // numeric-address pointer local — the joint spelling is reachable from neither variation
    // alone, each composition narrows /volatile to that variation's own locals (volatilePtrLocals'
    // `only`), and each needed a row to demand it. The STACKED variations (STACKED_VARIATIONS) are
    // derived onto EVERY source: statement order/shape, and the width a narrow local is declared
    // at, are each orthogonal to what any respell variation outside that table changes — the same
    // kind of independent dimension as signedness —
    // so they are crossed with every source rather than paired (two members of the table may
    // compete for one node, and its order decides; rank-variations.ts); a third blanket composition needs
    // the same argument, not just a row. The SHAPE READINGS are that third one, on that argument and
    // narrower: each composed ALONE onto each respell variation's source, crossed with nothing
    // (rank-variations.ts SHAPE_READINGS). And a specific PAIRING is admitted on one of two
    // grounds, never on "it might help". FIRST, a row demands the joint spelling AND that
    // spelling is reachable from neither variation alone: /livebase × /indexed, × /sinkinit,
    // × /nearbase and × /coalesce, /scopebase × /coalesce, plus /vol-store × /unreduce and that
    // pair × /ptr-field —
    // each with its demanding row at the respell site. (A TRIPLE is admitted on the same ground
    // and no weaker one: it is one joint spelling with one demanding row, and the pairs BELOW it
    // are not thereby admitted — on synthetic:dmaptrsrc the two intermediate pairs measure 27 and
    // 32 against the triple's 0, and neither is in the fan.) SECOND, a
    // variation COMMITS a policy the differ would otherwise never see — /nearbase × /sinkinit,
    // where `l3/nearbase.ts` picks one of two init orderings inside the pass, so without the
    // pairing that decision decides a match with no candidate beside it to lose to. The second
    // ground is narrower than it looks: it needs a committed decision INSIDE a variation with an
    // existing variation that expresses the alternative, not a variation one could imagine wanting
    // twice. Anything else stays un-composed. A pairing is admitted for the hoist mechanism, not per
    // entry, so it runs over every LIVEBASE_HOISTS entry that sets `pairings`: adding an entry
    // changes which bases get bound, not what pairing a hoist with /coalesce means.
    // And a respell variation must PRESERVE SEMANTICS by construction: the differ referees
    // byte-exactness (a wrong candidate can never fake a score-0 match), but on a NONMATCH row the
    // best-scoring source is shown to the user — a semantically-wrong respelled source there is
    // plausible-but-wrong output, the defect class this project exists to avoid. THE ONE
    // EXCEPTION IS THE SAME RULE READ FORWARD: where a variation cannot establish its semantics from
    // inside the pass — `l3/unreduce.ts` moving a read into a loop whose device stores may make
    // the DEVICE write memory — the spelling is marked `Candidate.matchOnly` and published ONLY
    // at a byte-exact score, which is the clause in brackets above used as a licence instead of a
    // consolation. It is never shown as a best-effort answer, so the nonmatch case the sentence
    // is about cannot arise. Hence each
    // variation's decline-over-approximate gates, adversarially audited.
    // Takes a THUNK, so the variation's own computation is inside the try too. A variation that
    // threw from the pass itself — rather than from the contracts or the backend — would escape and
    // abort the whole enumeration for this row, default included: the one way a variation can cost
    // a match. Making that structural rather than per-call-site means no variation can opt out.
    //
    // WHICH boundary contracts run here, and why it is three of the four. A respell variation gets
    // the tree `structureChecked` already validated, so what these re-check is what a VARIATION can
    // break, not what structuring can. `assertResolved` and `assertDerefsTyped` catch an
    // unspellable tree — a candidate the compiler would reject, which the harness would report
    // as a dropped candidate with no cause. `assertLocalsWritten` catches the one wrongness the
    // differ REWARDS: a pass that moves or suppresses an assignment and never emits it leaves
    // the reads standing over whatever the allocator left behind, and that candidate compiles,
    // scores, and can win (the shape #106 shipped). Respell variations that place a def —
    // l3/sinkinit.ts, l3/basecse.ts's first-use policy, l3/nearbase.ts, l3/scopebase.ts,
    // l3/argbase.ts — are exactly the ones that can produce it, so the check belongs on every
    // respelled tree rather than on theirs. It cost nothing when measured: 0 violations over the 34357 trees the
    // artifact's agbcc rows enumerated in both symbol-map configurations. A count with no commit
    // stamp — re-run it rather than reading it as today's.
    // `assertEffectsPreserved` is the fourth and is NOT here: it needs the L1 `fn`, and
    // `respellTree`'s parameter list is the invariant the tree-dedup skip rests on (see its header).
    // Widening it for a contract is a defensible change and an argued one — not a silent import.
    // The PRE-RESPELL loop below has `fn` in scope and no such invariant, so it runs it there.
    // A respell variation returns its tree, or `{ sfn, needsProof }` when it cannot establish its own
    // semantics from inside the pass (Candidate.matchOnly carries the argument).
    let onlyRespelled: typeof SHAPE_READINGS | undefined;
    const readsOnlyRespelled = (): typeof SHAPE_READINGS =>
      (onlyRespelled ??= shapeReadings.filter((r) => {
        if (!offeredOn(target, [r.name])) {
          return false;
        }
        try {
          return r.apply(sfn) === null;
        } catch {
          return false; // its own `respell` below reports the throw
        }
      }));
    /** The boundary contracts a tree derived from `from` is held to, in ONE copy: the respelled
     *  tree against the default, and every tree composed onto a respelled one (the shape readings,
     *  the stacked shapes). With `minted`, the placement differential too (`assertPlacementSurvives`):
     *  a composition may MOVE statements a placing variation put — `/ret-split` lifts an arm out
     *  below its `if`, `/for-read` moves an init and a step into a `for` header, a stacked shape
     *  reorders — so a def it moved below a read of the local the variation placed is dropped,
     *  whichever composition moved it. */
    const assertDerivedContracts = (from: SFn, to: SFn, minted?: ReadonlySet<string>): void => {
      assertResolved(to);
      assertDerefsTyped(to);
      assertLocalsWritten(to);
      assertPostIncrUnshared(to);
      assertNoOrphanedLocals(from, to);
      assertLocalStorageStaysInteger(from, to);
      assertFrameUnionsViewed(to);
      assertCaseGotosNarrow(to);
      if (minted !== undefined) {
        assertPlacementSurvives(from, to, minted);
      }
    };
    const respell = (variations: readonly Variation[], make: () => RespellResult, alreadyShaped = false): void => {
      if (!offeredOn(target, variations)) {
        return;
      }
      try {
        const made = make();
        if (!made) {
          return; // the variation declined to fire — no candidate, not a duplicate of the default
        }
        const alt = 'sfn' in made ? made.sfn : made;
        const proof: { matchOnly?: true } = 'sfn' in made && made.needsProof ? { matchOnly: true } : {};
        // The locals this variation minted, for the placement differential every tree derived from
        // `alt` is held to (`assertDerivedContracts`): a name diff, computed once and only if a
        // derived tree is built.
        let mintedByAlt: ReadonlySet<string> | undefined;
        const minted = (): ReadonlySet<string> => (mintedByAlt ??= createdLocals(sfn, alt));
        assertDerivedContracts(sfn, alt);
        sources.push({
          variations,
          ...emitted(backend, alt),
          ...refsOf(alt),
          ...volOf(alt),
          ...proof,
          ...cmpProof(alt),
        });
        // STACKED variations, derived onto EVERY source (the POLICY note above carries the
        // admission argument). Each is a statement-order/shape or declaration-width fact
        // orthogonal to the respell variations outside the table; subsets compose in the fixed
        // table order, which decides between two members that compete for one node. A stacked variation that
        // never fires declines and costs nothing.
        // The SHAPE READINGS composed onto this respell variation's source, each alone
        // (rank-variations.ts SHAPE_READINGS carries the admission argument). Not onto a reading's
        // own source, nor a stacked one: the readings are offered on the un-respelled tree, and on
        // the stacked sources derived from it, by their own `respell` below. And only a reading
        // that finds no site on the un-respelled tree (`readsOnlyRespelled`): there the shape
        // exists only because a respell variation built it.
        if (!alreadyShaped && !variations.some(isShapeReading)) {
          for (const reading of readsOnlyRespelled()) {
            try {
              const read = reading.apply(alt);
              if (read === null) {
                continue;
              }
              assertDerivedContracts(alt, read, minted());
              sources.push({
                variations: [...variations, reading.name],
                ...emitted(backend, read),
                ...refsOf(read),
                ...volOf(read),
                ...proof,
                ...cmpProof(read),
              });
            } catch (e) {
              reportThrow([...preRespellVariations, ...variations, reading.name], e);
            }
          }
        }
        if (!alreadyShaped) {
          // A shape may REORDER statements, and it is derived after a variation has placed its defs —
          // so the placement is re-checked on the shaped tree (contracts.ts). Differential: judged
          // only where the unshaped tree already satisfied the walk, so a variation whose placement
          // it never described is not dropped on the strength of a model that does not apply.
          //
          // `minted` is a NAME DIFF, so for a RENAMING variation (`/regspell`, `/merge-names`) it
          // also holds locals the variation never PLACED. Harmless and deliberate: the differential's
          // early return absorbs a name the unshaped tree already fails on, and a renamed local
          // whose def a shape moved below a read is the same wrongness as a placed one.
          //
          // KNOWN GAP on the other side of the same diff: a variation that RELOCATES a local it did not
          // mint contributes no name, so the shape differential does not judge it. The `scope`
          // placement is the one that does this — it sinks the run `structureChecked` already
          // committed (l3/basecse.ts judges those itself, over the placer's own report of the
          // motion) — and closing it here needs that report threaded out to this level. Not widened
          // to every relocated local instead: judging those would drop candidates across the whole
          // fan with nothing measured to license it. What keeps it uninhabited is `initFirstGuards`,
          // which moves only const or pure-read assigns and so cannot lift a read of a base local
          // above its init.
          const firedSets = new Set<string>();
          const stackedMemo: StackedMemo = new WeakMap();
          for (const subset of STACKED_SUBSETS) {
            // ONE TRY PER SHAPE — a shape is its own candidate and fails as its own candidate.
            // Sharing the respell variation's outer try would let a throw deriving one subset
            // discard every later one, under that variation's name, which names no shape.
            // A throw past applyStacked is reported under the fired set, the candidate's own name.
            let shapeVariations: readonly Variation[] = [];
            try {
              const shaped = applyStacked(subset, alt, stackedMemo, stackedCells);
              if (shaped !== null && firstFired(firedSets, shaped.variations)) {
                shapeVariations = shaped.variations;
                assertDerivedContracts(alt, shaped.out, minted());
                sources.push({
                  variations: [...variations, ...shaped.variations],
                  ...emitted(backend, shaped.out),
                  ...refsOf(shaped.out),
                  ...volOf(shaped.out),
                  // a shape derived from a proof-gated spelling inherits the requirement
                  ...proof,
                  ...cmpProof(shaped.out),
                });
              }
            } catch (e) {
              const step = e instanceof StackedMemberThrew ? e.variations : shapeVariations;
              reportThrow([...preRespellVariations, ...variations, ...step], e);
            }
          }
        }
      } catch (e) {
        // A throwing variation, a contract failure, or an unspellable respelled tree: keep the
        // default. REPORTED, not swallowed. `dropped` (below) records only candidates the SCORER
        // refused, so without this a variation that fails here vanishes with no trace — indistinguishable
        // from one that correctly declined, which is exactly the hidden failure
        // DroppedCandidate exists to surface.
        reportThrow([...preRespellVariations, ...variations], e);
      }
    };
    // `/argbase` — name a call's argument bases before the call (l3/argbase.ts). A variation on the
    // same footing as the others: the default inline spelling stays in the list, so the differ
    // referees and this can never cost a match.
    const firedSets = new Set<string>();
    const stackedMemo: StackedMemo = new WeakMap();
    for (const subset of STACKED_SUBSETS) {
      // the truthful variations need the pass to RUN first, so this bypasses respell's
      // variations-then-thunk shape: same try posture, variations from the fired members
      try {
        const shaped = applyStacked(subset, sfn, stackedMemo, stackedCells);
        if (shaped !== null && firstFired(firedSets, shaped.variations)) {
          // the ONE call whose variations already name shapes — say so, rather than making `respell`
          // read them back out of the variations it was handed
          respell(shaped.variations, () => shaped.out, true);
        }
      } catch (e) {
        // `respell` reports its own throws, so only a member can throw here
        const step = e instanceof StackedMemberThrew ? e.variations : subset.map((x) => x.name);
        reportThrow([...preRespellVariations, ...step], e);
      }
    }
    respell(['argbase'], () => materializeArgBases(sfn));
    // `/zerosub` — spell a negate of a SHARED subtraction as `0 - x` (l3/zerosub.ts). gcc 2.9
    // folds `-(a - b)` into `(b - a)` before CSE but leaves `0 - (a - b)` as a negate of the
    // subtraction itself, so over a value the function also uses elsewhere the two spellings are
    // a computation and a register apart — and both are reachable from a real source. The differ
    // referees; its gate keeps it off every shape where the fold rule does not apply, which is
    // every operand but a shared subtraction.
    respell(['zerosub'], () => zeroSubNegates(sfn));
    // The SHAPE READINGS (rank-variations.ts SHAPE_READINGS; each module states its compiled
    // pairs), offered here on the un-respelled tree; `respell` composes each onto every other
    // respell variation's source. `/ret-split`'s polarity is the structured tree's, so `/flip-join`
    // gives the other one.
    for (const reading of shapeReadings) {
      respell([reading.name], () => reading.apply(sfn));
    }
    // `/volatile` — declare a pointer local holding a NUMERIC address as pointing to volatile
    // data (l3/volatileptr.ts). A raw constant has no declaration anywhere, so the original
    // qualifier is not derivable — and it is codegen-visible (a volatile MEM is barred from
    // motion, which lands the allocator on different homes). Both spellings are emitted and
    // the differ referees.
    respell(['volatile'], () => volatilePtrLocals(sfn));
    // `/vol-slot` — declare a STACK-HOMED scalar local volatile (l3/volatileval.ts). The
    // qualifier takes away the allocator's freedom to keep the value in a callee-saved
    // register across a call, and which of the three ways a slot can arise (a volatile local,
    // an address-taken one, plain register pressure) the source used is not derivable from
    // the asm. A DECLARATION respell variation, not a structure variation (docs/level-tower.md's
    // third fork): it changes nothing structure() decides, so it rides each structured tree as `structure()`
    // produced it, like its `/volatile` sibling, rather than doubling every enumeration, and its frame-flag gate
    // costs nothing on a function with no slot.
    respell(['vol-slot'], () => volatileValueLocals(sfn));
    /** `/vol-store`'s pass with the target's device-register window handed over — the window that
     *  keeps it off ordinary memory. Written once because five call sites take it. */
    const volStore = (from: SFn): SFn | null => volatileDeviceStores(from, target.capabilities.deviceRegisters);
    // `/vol-store` — pin a store at a fixed DEVICE-REGISTER address `volatile` (l3/volstore.ts).
    // Where `/volatile` above qualifies a pointer LOCAL holding the address, this qualifies the
    // access itself, which is the spelling a `REG_*` macro produces and the one structure.ts
    // leaves when the address re-materializes at each use. Codegen-visible: agbcc's `load_mems`
    // hoists an unpinned fixed-address store clean out of a loop (gcc/loop.c:8934), so the pinned
    // spelling is the only one that reproduces a device-driving loop body at all. Its window gate
    // is the target's own `deviceRegisters` range, which is what keeps it off ordinary memory.
    respell(['vol-store'], () => volStore(sfn));
    /** `/unreduce` with both halves of the device model handed over — the SPELLING range and the
     *  MEMORY-MODEL trigger list (target.ts). Written once because three call sites take it. */
    const unreduced = (from: SFn): UnreduceResult | null =>
      unreduceAccumulators(from, target.capabilities.deviceRegisters, target.capabilities.deviceMemoryWriters);
    // `/unreduce` — delete a loop-carried accumulator and spell each read as its closed form
    // (l3/unreduce.ts). Strength reduction is a compiler pass, so the accumulated form is what the
    // asm shows whichever form the source had; the un-reduced form is the other pre-image, and it
    // reaches a preheader slot no C statement can (a compiler-created giv init is inserted after
    // the invariant hoist, gcc/loop.c:1151 then :1173). The scalar-value sibling of `/indexed`,
    // which makes the same argument for a pointer walk.
    respell(['unreduce'], () => unreduced(sfn));
    // `/ptr-field` — declare a recovered WORD field a pointer (l3/ptrfield.ts). raise/structs.ts
    // types a field from the access width alone, and on a 32-bit target `void *` fits that
    // evidence exactly — but not the compiler's alias analysis, which is what lets a pointer
    // field's load leave a loop an `s32` store pins it inside. Both are enumerated.
    respell(['ptr-field'], () => pointerFields(sfn));
    // `/offmember` — spell a leaf base's constant subscript as a struct MEMBER (l3/offmember.ts),
    // so the offset stays in the load's displacement instead of folding into the pool literal.
    // The SECOND source of the shape `/basefold` already reads: that row answers the same
    // evidence with a named base, this one with an aggregate member, and the two are different C
    // and different register pressure. Offered only where the target declares the fold (its registry
    // entry's target gate, which `respell` asks): MIPS and PPC put the addend in the instruction by
    // construction, so nothing there says a member put it there, exactly as with BASEFOLD_HOISTS.
    respell(['offmember'], () => spellOperandMembers(sfn));
    // The `/vol-store` × `/unreduce` PAIRING — row-demanded (synthetic:dmafill), and the joint
    // spelling is reachable from neither variation alone: pinning the stores keeps three of them in
    // the loop body, which is what makes the loop's register pressure — and so the placement of
    // the induction init — observable at all. Alone the two score 19 and 34 against the row's own
    // 30; together, 0. The TRIPLE adds `/ptr-field` for synthetic:dmaptrsrc, whose closed form
    // reads a struct field the un-reduce puts back inside the loop: 27 · 35 · 42 alone, 0
    // together. The intermediate pairs are not admitted, and the reason is that NO ROW DEMANDS
    // ONE — neither could win where they are reachable: compiled on synthetic:dmaptrsrc, VT TIES
    // `/vol-store`'s 27 and RT LOSES to it at 32. Rank a pair against the BEST already-admitted
    // candidate (on synthetic:dmaptrsrc the triple, at 0), not against any admitted variation: VT
    // only ties `/vol-store`'s 27, and RT's 32 beats the admitted standalone `/unreduce`'s 35, so
    // "worse than an admitted variation" would exclude neither.
    //
    // WHAT THE STANDALONE LINES COST, since the two variations rarely win an artifact row ALONE —
    // `apps/benchmark/test/census.test.ts` names every `/unreduce` and `/ptr-field` winner outside
    // a `/vol-store` pairing, and fails on one it does not name. They are kept because a
    // variation has to be able to LOSE on its own terms: the admission posture (compareScored orders
    // by score) is what makes a wrong respelled source harmless, and it is only observable when the
    // single-variation candidate is in the fan —
    // `synthetic:dmastride` exists to show exactly that for `/unreduce`, at 33 against its match.
    //
    // AND THE SUBSET APPLIER IS NOT THE RIGHT MECHANISM HERE, though it looks like it: rebuilding
    // this as a STACKED_SUBSETS-style table would admit VT and RT by construction, because
    // `applyStacked` is SKIP-ON-DECLINE and would emit "everything that fired" on any tree where
    // one of the three declines. That is the property the stacked variations are designed around and
    // the one the pairing policy forbids — a pair reaches the fan only when a row demands it.
    //
    // Both compose through `composeRespellVariations`, which carries `/unreduce`'s proof obligation across
    // the stages after it — hand-writing that carry made dropping it a type-correct edit.
    respell(['vol-store', 'unreduce'], () => composeRespellVariations(sfn, [volStore, unreduced]));
    respell(['vol-store', 'unreduce', 'ptr-field'], () =>
      composeRespellVariations(sfn, [volStore, unreduced, pointerFields]),
    );
    // `/inlinebase` — spell a CONSTANT-address pointer local at its uses instead
    // (l3/inlinebase.ts). The local is structure/analysis.ts's value home for a `const` the
    // asm kept in a callee-saved register across a call; the register is real, but a constant
    // re-spelled per use is CSEd back into that same one, so which the source had is not
    // derivable. Its own bare-`const`-initializer gate keeps it off l3/basecse.ts's reuse
    // hoists, whose placement variations already answer that question.
    //
    // TWO RESULTS, not a composition: deleting the local also deletes the only place
    // a `volatile` POINTEE could be written, and a raw address has no declaration anywhere
    // else to carry it. So the qualified spelling is emitted too, `/volatile` narrowed to
    // exactly the locals this variation deletes. Usually the bytes separate them and the score
    // decides (11 against 12 on pokeemerald:EReader_Reset), but where the compiler was not
    // exploiting the non-volatility they are byte-identical — as they are on that row's
    // WINNING shape, the one that also qualifies the slot — and `compareScored`'s device-
    // volatility term picks the qualified candidate, 0x4000208 being REG_IME.
    //
    // COST — it fires broadly: on 33 of the 69 klonoa functions that lift with no symbol map
    // (a symbol-map sweep sees fewer, since an absolute pool constant lifts to a `gaddr`
    // there). Both outputs together add 766 candidates over 47058, +1.6%, and up to +67% on
    // one function (EntityPositionFromLevelTable) — the same class of price the enumeration
    // already pays for `/volatile`, and cheaper than a structure variation over the same question
    // would be — the decision the variation's header argues. `/vol-slot` adds nothing at all there: no
    // klonoa function reaches its frame gate.
    const inlineVolatile = (): SFn | null => {
      const only = new Set(inlinableConstBases(sfn));
      const q = only.size ? volatilePtrLocals(sfn, only) : null;
      return q ? inlineConstBases(q) : null;
    };
    respell(['inlinebase', 'volatile'], inlineVolatile);
    respell(['inlinebase'], () => inlineConstBases(sfn));
    // The `/inlinebase` × `/vol-slot` PAIRING — row-demanded, and the joint spelling is
    // reachable from neither variation alone: on pokeemerald:EReader_Reset the default scores 11,
    // `/inlinebase` alone 11 and `/vol-slot` alone 2, and the pair 0. The two touch disjoint
    // locals (one pointer-typed, one a scalar frame slot), so applying them in either order
    // gives the same spelling — and each of `/inlinebase`'s two outputs carries it.
    respell(['inlinebase', 'volatile', 'vol-slot'], () => {
      const r = inlineVolatile();
      return r ? volatileValueLocals(r) : null;
    });
    respell(['inlinebase', 'vol-slot'], () => {
      const r = inlineConstBases(sfn);
      return r ? volatileValueLocals(r) : null;
    });
    // `/inlineconst` — the same question for a SCALAR constant (l3/inlinebase.ts): a local the value
    // home named for a `const` read past a call by position, written as the literal at each read.
    // agbcc CSEs a literal written twice into one register past a sibling arm's call (pokeemerald
    // GiveBerryPowder) and hoists a loop's literal bound into one, so the name is not in the asm.
    respell(['inlineconst'], () => inlineConstScalars(sfn));
    // Its per-local subsets ride with `/volatile`'s below, where `respellEach` is in scope.
    // `/scopebase` — name a reused global base at the INNERMOST scope holding its uses
    // (l3/scopebase.ts). Distinct from basecse's function-top hoist, which the default already
    // carries: this one fires exactly where that placement would extend a live range the
    // original never had.
    // `/scopebase`, and its COALESCED results. Which locals a register allocator shared is not
    // derivable from the tree — on the row this was built for the two legal merges score 18 and
    // 40 against a no-merge 21, so committing to one by declaration order costs 19 points and
    // discards the winner. Every result is emitted and the differ referees, exactly as
    // `/regcopy` does for its allocator-ambiguous tail decision.
    //
    // POLICY NOTE: this is a PAIRING, `/scopebase` × `/coalesce`, admitted for the row above, which
    // demands the joint spelling (18 against the no-merge 21). `respellEach` makes the coalesce's
    // results from the tree `/scopebase` produced, in the one place that knows the hoist happened.
    // Unlike the `/livebase` × `/coalesce` pairings it takes `coalesceCandidates`' whole merge set,
    // not the arm-disjoint subset. The name lists both variations because both were applied. A
    // candidate's variations name what was applied, not a route a deletion must remove: these
    // results are minted by their own `respellEach` call, so deleting `respell(['scopebase'], …)` does
    // not delete them. The un-coalesced `/scopebase` stays in the list, so nothing is lost.
    //
    // EVERY pass invocation stays INSIDE a thunk — see the paragraph above on why a pass that
    // runs outside `respell`'s try is the one way a variation can cost a match. `respellEach` re-runs
    // the hoist per candidate, which is pure and cheap, rather than caching it outside the guard.
    respell(['scopebase'], () => hoistScopedBases(sfn));
    // `/regionbase` — the same pass under its second region rule: a base the source spells inside N
    // disjoint regions becomes N locals, one per region, rather than one at function scope. A VARIATION
    // beside `/scopebase`, not a replacement for it: both spellings and the un-hoisted default stay
    // in the list, so the differ settles which allocation the original had.
    const regionbase = (): SFn | null => hoistScopedBases(sfn, { regions: 'per-region' });
    respell(['regionbase'], regionbase);
    // …and its `/volatile` composition, narrowed to exactly the locals this variation mints — the
    // same composition `/livebase` and `/inlinebase` already carry, for the same reason. The shape
    // this variation exists for is a DEVICE base (the DMA block at 0x040000D4), and the project's own
    // reference spells it `vu32 *dmaRegs`; without the composition every region local this variation
    // wins with is published UNqualified, and `compareScored`'s `deviceVolatile` term — which prefers
    // the qualified candidate on a tie — never sees a qualified candidate to prefer. It is a candidate like
    // any other where the qualifier costs bytes, and the differ referees.
    const regionVolatile = (): SFn | null => {
      const r = regionbase();
      return r ? volatilePtrLocals(r, createdLocals(sfn, r)) : null;
    };
    respell(['regionbase', 'volatile'], regionVolatile);
    // …and the `/vol-store` triple, the pairing this variation is the first to inhabit (see
    // l3/volstore.ts, where the two qualifiers' reach over a tree's OWN locals is disjoint).
    // `/volatile` qualifies a pointer LOCAL and `/vol-store` a STORE SITE, and this variation leaves
    // both in one function: it homes the regions holding two or more direct uses and leaves every
    // other spelling of the same device address inline. On `synthetic:dmascope` that residue is
    // the write to REG_DMA0CNT that STARTS the transfer, and without the triple it is published
    // bare beside three `volatile s32 *` region locals.
    respell(['regionbase', 'volatile', 'vol-store'], () => {
      const v = regionVolatile();
      return v ? volStore(v) : null;
    });
    /** The results of a multi-result variation, under the same guard `respell` gives a
     *  single-result one: a throw costs this variation and nothing else. Run at statement level
     *  instead, a throwing source takes the WHOLE row with it — `reportThrow` never runs, so the
     *  DEFAULT candidate is lost too and the row goes `noncompile`. A multi-result source is a
     *  `for`-loop subject rather than a thunk, which is why the guard is a helper and not a try
     *  inside `respell`. */
    const candidatesOf = (
      variations: readonly Variation[],
      from: () => SFn | null | undefined,
      resultsOf: (s: SFn) => { merged: string; sfn: SFn }[],
    ): { merged: string; sfn: SFn }[] => {
      try {
        const base = from();
        return base ? resultsOf(base) : [];
      } catch (e) {
        reportThrow([...preRespellVariations, ...variations], e);
        return [];
      }
    };
    /** One candidate per result of a multi-result variation, `name` applied to the result's own
     *  subject after `prefix`. */
    const respellEach = (
      prefix: readonly Variation[],
      name: SubjectVariationName,
      from: () => SFn | null | undefined,
      resultsOf: (s: SFn) => { merged: string; sfn: SFn }[] = coalesceCandidates,
    ): void => {
      if (!offeredOn(target, [...prefix, name])) {
        return;
      }
      for (const c of candidatesOf([...prefix, name], from, resultsOf)) {
        respell([...prefix, withSubject(name, c.merged)], () => c.sfn);
      }
    };
    respellEach(['scopebase'], 'coalesce', () => hoistScopedBases(sfn));
    respellEach([], 'coalesce', () => sfn);
    // `/volatile`'s per-local SUBSETS: which pointers the source declared volatile is
    // per-pointer knowledge (an MMIO block and a plain RAM table sit side by side, and
    // qualifying the table blocks the read collapse its region wants), so each proper
    // non-empty subset is its own candidate — the same alternative-OUTPUTS mechanism as the
    // coalesce merges, not a pairing (l3/volatileptr.ts volatileSubsetCandidates carries the
    // ≤3 cap). The all-qualifiers form is plain `/volatile` above; the `/livebase/volatile`
    // composition's subsets ride below with that composition's own `only` scope.
    respellEach(
      [],
      'volatile',
      () => sfn,
      (s) => volatileSubsetCandidates(s),
    );
    // `/inlineconst`'s per-local SUBSETS, for the same reason: which constants the source named is
    // per constant, so a function naming one and writing another as a literal is matched only by
    // the candidate deleting the one (l3/inlinebase.ts carries the ≤3 cap).
    respellEach([], 'inlineconst', () => sfn, inlineConstSubsetCandidates);
    respell(['indexed'], () => reindexWalks(sfn));
    respell(['indexed', 'volatile'], () => {
      const kept = new Set<string>();
      const r = reindexWalks(sfn, kept);
      return r ? volatilePtrLocals(r, kept) : null;
    });
    // `/livebase` — hoist a reused leaf base the default basecse pass REFUSED (l3/basecse.ts,
    // LIVEBASE_GATES): its `loop` and `repeated-const-offset` rules predict re-materialization,
    // and an MMIO poll (store then re-read the same fixed offset while it spins) is the shape
    // where the prediction is wrong — the compiler holds ONE base register across stores, the
    // loop, and the read-back. The default already carries every base those rules admit, so a
    // hoist-nothing result means the variation has nothing to add and declines.
    // One family per hoist; a hoist binding exactly what an earlier hoist bound is the same
    // source under different variations, so it declines for that too. `/basefold`'s TWO hoists and
    // `/unfolded` stay on the roster where the target declares the fold, and `/orderbase` where it
    // declares the array-shape fork (each registry entry's target gate), so a target with neither is
    // offered the two `/livebase` hoists and nothing else. The array-shape fork is the opt-in
    // raise/globalshape.ts carries: with it off nothing is stamped, so `order-licensed` would refuse
    // every key anyway and the filter only saves the census.
    const hoists: readonly BaseHoist[] = [
      ...LIVEBASE_HOISTS,
      ...BASEFOLD_HOISTS,
      ...UNFOLDED_HOISTS,
      ...ORDERBASE_HOISTS,
    ].filter((h) => offeredOn(target, h.variations));
    // AND THE SAME SKIP KEYED ON THE LICENCE ITSELF WOULD BUY NOTHING, which is worth a paragraph
    // because this hoist is where the next reader will propose it. `orderLicensedGlobals` is decidable
    // on the lifted fn, so the hoist could also be dropped wherever THAT set is empty. It would be
    // sound, and it would be inert, for the same one reason: an empty licence stamps no
    // `baseOrdered` (structure/ast-rewrites.ts `stampOrderedBases`), so `order-licensed` refuses every key, so
    // `hoist` returns null and this hoist's three emission sites — two `respell`s and the `respellEach`
    // whose generator fans over volatile SUBSETS, so the third is a set and not one spelling — emit
    // nothing. Which GENERALIZES to every variation carrying a licence: a skip like it is sound exactly
    // where the variation would have emitted no candidate, so a sound one shrinks the fan by zero, so it
    // removes no COMPILE, and one compile per candidate is where a ranked run's cost is; what it
    // saves is one `admittedBases` walk per tree. `docs/level-tower.md` carries the general form.
    // Measured on klonoa's `LoadBGTilemapData`, the checkout function whose 112,896-candidate fan
    // raises the question: the licence is empty on every lift setting of BOTH symbol-map configurations —
    // four named symbols DO reach the licence table map-ful and the ADDRESS gates refuse all four,
    // so "the pool spells no names" is not the reason — and the skip fires on every tree there and
    // removes not one candidate.
    //
    // IF IT IS EVER BUILT ANYWAY, IT IS `orderLicensedGlobals(fn, target)` READ AT THE SITE BELOW
    // that hands `orderLicensed` to the structuring call, PER LIFT SETTING — never per function,
    // and never either of the two predicates standing beside it in that same loop. All three wrong
    // readings delete the SAME four live candidates on `sub_806800C` in the sa3 checkout, in BOTH
    // symbol-map configurations: `unsigned/setup-args/orderbase` and its `/flip-join`, `/derived-home` and
    // `/flip-join/derived-home` siblings.
    //   · PER FUNCTION — `/setup-args` narrows the lift and can license a name the default lift does
    //     not, so the first lift setting's answer is not the function's.
    //   · `inferGlobalArrays`, seven lines above the licence call and off the same `fn` — a
    //     documented strict SUBSET (`raise/globalshape.ts`), and measurably empty on functions
    //     where the licence is not, several of them carrying `/orderbase` candidates.
    //   · the licence RECOMPUTED after `raiseRecovered` — not the next statement but the third,
    //     ten lines down, past the map-precedence delete over `inferredSymbols` and
    //     `applyIdiomPatterns`. `raise/globalshape.ts` says in its own module note that the raising
    //     tower destroys the order evidence, but the tempting next step — "so it reads empty
    //     everywhere and the skip is free" — is FALSE: it reads NON-empty on a function whose
    //     `/orderbase` candidates it then deletes anyway. Firing less often is not a defence.
    // A per-row variations/source diff catches the last two, and CANNOT catch the first. Both of those
    // delete `unsigned/orderbase` off `synthetic:bgarr:agbcc`, the exact source that row publishes
    // as its score-0 MATCH — a row carrying no symbol map, so its single configuration is the one the
    // gate actually runs. The per-function reading needs `/setup-args` AND `/orderbase` in ONE
    // candidate's variations, and NO published winner carries both — so a green corpus gate is evidence about two of
    // these readings and none at all about the third. That property is the gate, not a count:
    // apps/benchmark/test/census.test.ts asserts it over the committed artifact.

    // The CENSUS is a pure function of (this tree, that table) and every hoist asks for every
    // earlier hoist's, from thunks each composition re-invokes — quadratic in the roster, times the
    // number of compositions. Memoized on the gate table's identity. The value is a list of key
    // STRINGS whose two readers here only compare and count it, so a memo hit shares no tree.
    const censuses = new Map<readonly Gate<BaseKey>[], readonly string[]>();
    const census = (g: readonly Gate<BaseKey>[]): readonly string[] => {
      const hit = censuses.get(g);
      if (hit) {
        return hit;
      }
      const v = admittedBases(sfn, g);
      censuses.set(g, v);
      return v;
    };
    /** Does an EARLIER hoist already bind exactly `bound` at this placement? Then this hoist is
     *  that hoist's source under different variations and declines.
     *
     *  Same bases in the same POSITION is the same spelling; the same bases somewhere else is not,
     *  which is why the placement is a conjunct and not an afterthought. `rows` is the slice's
     *  own list, so the two readers scope it differently — the roster hoist asks over the whole
     *  hoist roster, the homesplit pairing over the PAIRED hoists only, because a skip there
     *  must never drop a withhold no other hoist enumerates. Captures `census`, so a repeated table
     *  costs one memo lookup rather than a second walk. */
    const shadowedByEarlier = (
      rows: readonly { placement: HoistPlacement; gates: readonly Gate<BaseKey>[] }[],
      i: number,
      placement: HoistPlacement,
      bound: readonly string[],
    ): boolean => rows.slice(0, i).some((r) => r.placement === placement && sameBases(bound, census(r.gates)));
    const livebases = hoists.map(({ variations, gates, placement, pairings }, i) => {
      const hoist = (): SFn | null => {
        const bound = census(gates);
        if (bound.length === 0) {
          return null;
        }
        return shadowedByEarlier(hoists, i, placement, bound) ? null : hoistBaseLocals(sfn, gates, placement);
      };
      const volatiles = (): SFn | null => {
        const r = hoist();
        return r ? volatilePtrLocals(r, createdLocals(sfn, r)) : null;
      };
      return { variations, hoist, volatiles, pairings, gates, placement };
    });
    // THE PLACEMENT DIFFERENTIAL, one composition inwards. `respell` re-checks a variation's
    // placement across the stacked variations derived onto it; the variation-on-variation
    // compositions below are the same hazard in the same file and are outside it, because the
    // composition happens INSIDE one `make()` thunk and the intermediate tree never reaches
    // `respell`'s check. A def-MOVING pass (`sinkInitsToFirstUse`, `nearBaseClusters`,
    // `reindexWalks`) running on a tree a PLACING variation built can move a def below a use exactly
    // as a shape can. Same
    // differential, so a placement neither pass can model is not judged either way, and the throw
    // lands inside the thunk — a reported, dropped candidate.
    //
    // BOTH SIDES' minted locals, because the mover MINTS TOO: `nearBaseClusters` creates the
    // cluster base it then places, and `reindexWalks` creates the induction variable, so the
    // outer variation's name diff alone is empty for a standalone mover and a strict subset for a
    // composition — the mover's own stranding of its own local walks straight through. Judging a
    // name the BEFORE tree does not carry keeps the differential honest rather than turning it
    // absolute: a name absent from `before` is never read there, so that walk passes and only the
    // `after` placement is judged.
    const survives = (before: SFn | null, after: SFn | null): SFn | null => {
      if (before !== null && after !== null) {
        assertPlacementSurvives(before, after, new Set([...createdLocals(sfn, before), ...createdLocals(sfn, after)]));
      }
      return after;
    };
    // Every composition below runs over the hoists a demanding row earned, never the whole roster.
    const paired = livebases.filter((l) => l.pairings);
    for (const { variations, hoist, volatiles } of livebases) {
      respell(variations, hoist);
      respell([...variations, 'volatile'], volatiles);
      respellEach(variations, 'volatile', hoist, (r) => volatileSubsetCandidates(r, createdLocals(sfn, r)));
    }
    // The livebase × indexed PAIRINGS (see POLICY): row-demanded, and the joint spelling is
    // reachable from neither variation alone (the
    // frame-copy + DMA shape).
    for (const { variations, hoist, volatiles } of paired) {
      respell([...variations, 'indexed'], () => {
        const r = hoist();
        return r ? survives(r, reindexWalks(r)) : null;
      });
      respell([...variations, 'volatile', 'indexed'], () => {
        const r = volatiles();
        return r ? survives(r, reindexWalks(r)) : null;
      });
    }
    // The livebase × sinkinit PAIRINGS — the same admission again: row-demanded
    // (kleod:DecompressDma, on kl-eod-decomp's source, before 2026-09-13), and the joint spelling is reachable from neither variation alone. The
    // bases whose placement moves the row are the ones only this variation's ablation binds, and
    // `/sinkinit` alone reads the DEFAULT hoist's head, which does not carry them.
    for (const { variations, hoist, volatiles } of paired) {
      respell([...variations, 'sinkinit'], () => {
        const r = hoist();
        return r ? survives(r, sinkInitsToFirstUse(r)) : null;
      });
      respell([...variations, 'volatile', 'sinkinit'], () => {
        const r = volatiles();
        return r ? survives(r, sinkInitsToFirstUse(r)) : null;
      });
    }
    // The livebase x homesplit PAIRINGS, row-demanded (see POLICY; synthetic:dmapoll): ONE base
    // kept at the head and a SECOND split per region, which neither variation spells alone because
    // each applies its own policy to every base it binds: compiled
    // against that row's own object, the score reaches 0 only where the two policies land on
    // DIFFERENT bases, and every uniform choice is worse. The endpoint figures live in
    // l3/homesplit.ts, which is the measurement's one home, along with why this is a PIPE and
    // never a merge.
    //
    // WHICH key is withheld is not derivable, so every admitted key is its own candidate, with that
    // key as the variation's SUBJECT — a candidate's variations are its identity, and one name over
    // two withholds names two programs. `HOMESPLIT_FAN_GATES`' `homesplit-fan-cap` is what bounds the
    // pairing. ADDITIVE, like every variation here: `/livebase-block`, `/regionbase`, `/scopebase`
    // and the un-hoisted default all stay in the list, which is what keeps `synthetic:dmaflat` — where the
    // composed spelling scores 13 against its own 0 — at MATCH.
    for (const [i, { variations, gates, placement }] of paired.entries()) {
      const bound = census(gates);
      // The ROSTER's dedup, which `hoist` applies to every other composition and this loop has to
      // ask for itself: every pairing piped from a shadowed hoist is that hoist's source under
      // different variations too. Asked over the PAIRED hoists only — the earlier hoist runs the identical pipe and
      // emits the identical source. Without it both run and `seen` collapses the pair afterwards,
      // having paid a head hoist, region plan, rewrite and emit for each.
      if (shadowedByEarlier(paired, i, placement, bound)) {
        continue;
      }
      // The function-level half of the pairing's admission, asked ONCE over the census: both its
      // rules read the key count and nothing else, so inside the pipe they would cost that whole
      // pipe to report a fact this loop already holds.
      for (const key of homeSplitWithholds(bound)) {
        const homesplitVariations = [...variations, withSubject('homesplit', homeSplitTag(key))];
        const homesplit = (): SFn | null => {
          const p = splitHomeBases(sfn, {
            gates,
            placement,
            key,
            ...(target.capabilities.deviceRegisters ? { deviceRegisters: target.capabilities.deviceRegisters } : {}),
          });
          return p ? survives(p.homed, p.split) : null;
        };
        const homesplitVolatile = (): SFn | null => {
          const r = homesplit();
          return r ? volatilePtrLocals(r, createdLocals(sfn, r)) : null;
        };
        respell(homesplitVariations, homesplit);
        respell([...homesplitVariations, 'volatile'], homesplitVolatile);
        respell([...homesplitVariations, 'volatile', 'vol-store'], () => {
          const v = homesplitVolatile();
          return v ? volStore(v) : null;
        });
      }
    }
    // `/mulfirst` — product-first commutative sums (l3/mulfirst.ts): IDO/mwcc schedule the
    // independent operand's load above the product's mflo/mullw, so def order re-spells a
    // product-first source as load-first. Both orders are emitted; the differ referees.
    respell(['mulfirst'], () => mulFirstSums(sfn));
    // `/nearbase` — neighbor absolute addresses derive from one shared base local
    // (l3/nearbase.ts): one object's cells anchored as separate pool constants re-spell as
    // offsets off its lowest address, within the target's declared derivation reach. Both
    // spellings are emitted; the differ referees.
    const nearSpan = target.compilerBehaviors.nearBaseSpan;
    const near = (base: SFn | null): SFn | null =>
      base !== null && nearSpan !== undefined ? survives(base, nearBaseClusters(base, nearSpan)) : null;
    // …and WHERE its cluster inits sit, which is a second question with its own answer.
    // `l3/nearbase.ts` places them above the run already there, and that is a committed choice
    // made on one row (`synthetic:dmafield`) rather than on a compiler fact — a cluster base is
    // reached at 2+ addresses by construction, so "first touched late" says nothing about it, and
    // which order the source wrote is per-function knowledge the asm does not carry. With no
    // second candidate that choice decides a MATCH rather than a candidate, which is the whole
    // reason this row is here. `/sinkinit` here is the same transform it is everywhere else — each leading base init at its own first use — applied to a run whose order
    // `prepend` chose, so where first use does not separate two inits the cluster base still leads
    // (that tie is the one thing this is NOT identical to `placeBaseLocals(…, 'first-use')` on;
    // pinned in test/sinkinit.test.ts). Priced over the corpus at 590 candidate sources on 15 of
    // 1140 observations — where the two orderings agree the sink declines and nothing is added.
    const nearSunk = (base: SFn | null): SFn | null => {
      const r = near(base);
      return r ? survives(r, sinkInitsToFirstUse(r)) : null;
    };
    respell(['nearbase'], () => near(sfn));
    respell(['nearbase', 'sinkinit'], () => nearSunk(sfn));
    // `/advance` — a pointer local the source MOVED between two accesses (l3/advance.ts), read off
    // the `add` the target performed on an address register that already held an address it used.
    //
    // THE `/volatile` COMPOSITION IS THE ONE THAT PAYS, and both halves are measured on
    // `kleod:StreamCmd_SetWindowRegs:agbcc`. Against the INDEXED spelling of the same minted local
    // the advance buys nothing — agbcc folds `p = p + 1; *p` back into `strh [r3, #2]`, so
    // `/advance` and `/nearbase` both score 15/23 there — and against the qualified one it is the
    // match: `/advance/volatile` 0/22, because `volatile` bars that fold and leaves the `add` the
    // target records.
    //
    // WHY THE CONJUNCTION IS A VARIATION AND NOT A COMPILER BEHAVIOR, since the four corners in
    // test/advance.test.ts's header read as a FUNCTION from the asm: on agbcc a surviving
    // `adds r3,#2` between two accesses through one address register is produced by exactly one of
    // the four sources, so volatility and the advance are both determined once the stamp is there.
    // What the mapping is a function OF is one compiler — agbcc — and the accesses that carry the
    // stamp: every access agbcc DID fold carries no stamp, so an always-on rewrite gated by a compiler
    // behavior would never see them, but nothing says the next compiler's fold has the same shape. It stays a variation for
    // as long as agbcc is the only target that reaches the stamp (the corpus census below), and the
    // day a second one does, `compilerBehaviors` is where this belongs rather than a variation.
    //
    // THE PLAIN `/advance` IS GATED ON THE COMPILER BEHAVIOUR IT IS INERT UNDER — its registry entry's
    // target gate names a `compilerBehaviors` flag, as `foldsConstAddrOffset` keys `/offmember` above,
    // but with the POLARITY REVERSED: that flag admits a variation where the compiler folds, this one
    // withholds one. agbcc FOLDS the advance back (`compilerBehaviors.foldsPointerAdvance`, its four
    // compiled corners in test/advance.test.ts's header), so the plain spelling emits the same stores
    // as the indexed one this roster already offers, and it never wins on a row that reaches it:
    // `/advance` 15/23 against this row's 0/22 match, and it LOSES outright on the other four — `offhi_split`
    // 33/64 vs 12/61 · `offhi_fused` 31/63 vs 0/58 · `dma_fill_uninit` 76/114 vs 0/103 ·
    // `volwalk` 5/7 vs 0/7 (2026-09-12).
    //
    // THOSE `/advance` HALVES ARE NOT REPRODUCIBLE BY A BARE `bench fan`, because this withhold is
    // what removes them from every agbcc fan. The falsifying command is the ablation: flip
    // `foldsPointerAdvance` to `false` in target.ts and re-run `pnpm bench fan <sym>` on the five
    // rows — the plain `/advance` reappears at the scores above, or these numbers are wrong.
    //
    // ABSENT ⇒ FALSY ⇒ THE VARIATION SHIPS, so every compiler whose pair nobody has compiled keeps
    // exactly the coverage it had: a compiler that does not fold `p = p + 1; *p` back would score
    // the spelling apart, and that is the case the variation exists for. `/advance/volatile` is not
    // gated — `volatile` is what bars the fold, and that composition is this row's match.
    //
    // NO `/vol-store` COMPOSITION. That variation pins a store whose WHOLE ADDRESS is a device constant,
    // and this one has just replaced those constants with a local — so on the shape `/advance`
    // fires for, the pair reaches only whatever OTHER const-addressed device store the function
    // still has, which no row on the corpus has beside an advanced chain. A pairing with no
    // inhabitant is candidates without a row behind them.
    //
    // AND NO `/nearbase` OR `/livebase` PAIRING, which is a different answer from the one those two
    // give each other ("each variation's constants are invisible to the other's model"). Here they are
    // not: all three mint a local for a const address, and `l3/advance.ts` needs its members to
    // still BE const-addressed accesses (`cellAddress`), which is exactly what a nearbase cluster
    // or a livebase hoist has already replaced. Running `/advance` on such a tree is a NO-REACH,
    // not a decline — the same hazard `l3/nearbase.ts` records for committed base-CSE, which
    // `/advance` inherits: where `structureChecked` has already hoisted the chain's pool word, the
    // members arrive as a `var` base and this pass enumerates nothing at all.
    //
    // AND IT IS MAP-LESS ONLY, which is what caps its reach: with a symbol map the pool word
    // promotes to `&REG_WININ` and `l3/address.ts`'s `cellAddress` answers null, so every
    // `/advance` candidate on this row carries `/raw-globals` (`bench fan
    // kleod:StreamCmd_SetWindowRegs:agbcc --enumerate`, 2026-09-12: 17 candidates, the one
    // advanced candidate `unsigned/advance/volatile/raw-globals`). A capability that reads a CONST
    // address does not survive the symbol-map direction unless `cellAddress` learns the promoted
    // form; test/advance.test.ts records that at the row it exists for.
    const advance = (): SFn | null => survives(sfn, advancedBases(sfn));
    respell(['advance'], advance);
    respell(['advance', 'volatile'], () => {
      const a = advance();
      return a ? volatilePtrLocals(a, createdLocals(sfn, a)) : null;
    });
    // The livebase × nearbase PAIRINGS — the same admission as livebase × indexed above:
    // the volatile triple is the row-demanded one, and the joint spelling is reachable from
    // neither variation alone (a neighbor-cell object and a multi-index MMIO block in one
    // function — each variation's constants are invisible to the other's model); the plain
    // sibling rides for symmetry with /livebase/indexed.
    for (const { variations, hoist, volatiles } of paired) {
      respell([...variations, 'nearbase'], () => near(hoist()));
      respell([...variations, 'volatile', 'nearbase'], () => near(volatiles()));
      respell([...variations, 'nearbase', 'sinkinit'], () => nearSunk(hoist()));
      respell([...variations, 'volatile', 'nearbase', 'sinkinit'], () => nearSunk(volatiles()));
    }
    // The livebase × coalesce PAIRINGS — same admission again: the volatile triple is the
    // row-demanded one, the joint spelling reachable from neither variation alone (an MMIO base
    // worth homing and a counter shared across both arms of one if, in one function); the
    // plain sibling rides for symmetry.
    // ARM-DISJOINT merges only: the demanding row's shared counter is that class, and the
    // span-model merges already ride the plain /coalesce variation — pairing them too would
    // multiply candidates with no row behind it.
    for (const { variations, hoist, volatiles } of paired) {
      respellEach(variations, 'coalesce', hoist, armDisjointCandidates);
      respellEach([...variations, 'volatile'], 'coalesce', volatiles, armDisjointCandidates);
    }
    // `/argcopy` — a pointer parameter copied into a local for ONE region (l3/argcopy.ts): the
    // copy frees the parameter's incoming register for that region, and every legal region is its
    // own candidate.
    //
    // PAIRED WITH `/coalesce`, because a freed register is worth nothing until something takes it:
    // on pokeemerald:SetMauvilleOldManLanguage the copy frees r5 and the counter shared between two
    // switch arms is what moves into it, and neither spelling alone reaches the bytes.
    if (offeredOn(target, ['argcopy'])) {
      for (const c of candidatesOf(['argcopy'], () => sfn, argCopyCandidates)) {
        const copied = withSubject('argcopy', c.merged);
        respell([copied], () => c.sfn);
        respellEach([copied], 'coalesce', () => c.sfn);
      }
    }
    // `/parkfirst` — incoming-argument parks lead the entry prefix (l3/parkfirst.ts): the
    // park's `mov` lifts to pure SSA aliasing, so its position is unrecoverable and the
    // default order is emission's. Both orders are emitted; the differ referees.
    respell(['parkfirst'], () => parkParamsFirst(sfn));
    // `/sinkinit` — each leading pointer-base init sinks to its own first use (l3/sinkinit.ts):
    // the base hoist places every init at the head of the body, which keeps the base live across
    // everything above its first use and can cost a callee-saved register the original avoided.
    // Which placement the source used is not derivable from the asm, so both are emitted and the
    // differ referees.
    respell(['sinkinit'], () => sinkInitsToFirstUse(sfn));
    // `/sinkinit-scoped` — the same run at `scope`: an init whose every use sits inside one nested
    // list goes into it, at its first use there (l3/sinkinit.ts `sinkInitsIntoScope`). Declines
    // where that is `first-use`'s tree or lands in a loop body, so it adds a candidate only where
    // the arm placement is a third program.
    respell(['sinkinit-scoped'], () => sinkInitsIntoScope(sfn));
    // `/callsplit` — a call's one narrowed call argument written as its own statement first,
    // `v = g(x); f((u8)a, (u8)v);` (l3/callsplit.ts), wherever the outer call sits in a statement's
    // value. Offered only where nothing evaluated beside it can observe the inner call, so the two
    // spellings are one program; the differ referees.
    respell(['callsplit'], () => splitCallArgs(sfn, prototypes));
    // `/structbase` — a declared struct global's members reached through a pointer local taken at
    // entry, `struct S *p = &gS; p->m` (l3/structbase.ts), for each global the entry block loads
    // before its first call, in that block's load order.
    // Needs the map's layout, so map-less trees never carry it; the local is typed as the context
    // declares the global where one does. The dot spelling rides beside it and the differ referees.
    respell(['structbase'], () =>
      mapSymbols ? hoistStructGlobals(sfn, (n) => mapSymbols.get(n), opts.contextGlobals, entryLoads) : null,
    );
    // `/int-cell` — every pointer cell spelled as the integer a project may have declared it,
    // `g = g + K` and no conversions (l3/intcell.ts). The default's `g = (void *)((u8 *)g + K)` is
    // right under a pointer declaration of g and rejected by CodeWarrior under an integer one, where
    // this is the source; which the project declared is not in the asm, so it is published only at
    // a byte-exact score.
    respell(['int-cell'], () =>
      integerCells(sfn, (n) => {
        const shape = mapSymbols?.get(n)?.shape;
        return shape !== undefined && shape !== 'scalar';
      }),
    );
    // the register-copy variation (l3/regspell.ts): 0–3 results (base; tail assign-back reusing
    // the dead value var; tail assign-back into a fresh var — the tail decision is allocator-
    // ambiguous, so both are ranked).
    //
    // NAMED BY THE TAIL THE RESULT CARRIES, NEVER BY ITS INDEX. The reuse tail exists only
    // where R1 fired, so the list is 1, 2 or 3 long and the fresh tail sits at no fixed position;
    // an index-keyed table names the fresh spelling `/regcopy-ret` on every R1-less function
    // — the dead-var-reuse name on the one spelling that has no dead var — and `winnerVariations` is
    // what every census in this repo counts, `bench diff` included. The exhaustive record is the
    // pin: a new tail kind is a type error here rather than a silent `/regcopy-3`.
    // `cli/test/matching/regspell-candidate.test.ts` holds the correspondence.
    const REGCOPY_VARIATION: Record<RegcopyTail, Variation> = {
      none: 'regcopy',
      reuse: withSubject('regcopy', 'ret'),
      fresh: withSubject('regcopy', 'ret-fresh'),
    };
    registerishSpellings(sfn).forEach((alt) => respell([REGCOPY_VARIATION[alt.tail]], () => alt.sfn));
    // `/bound-local` — a loop's constant bound held in a local (l3/regspell.ts): offered only where
    // the target builds the held bound apart from the literal (`buildsLocalBoundApart`). On agbcc
    // the strict compare the lift reads is evidence of the register the source compared; on MIPS
    // it is a ranked guess, the register operand being what the lift erased.
    respell(['bound-local'], () => stageLoopBounds(sfn));
    // `/argmul` — a product of a parameter built in a copy of it (l3/regspell.ts): offered only where
    // the target builds the two spellings apart (`copiesParamIntoProduct`).
    respell(['argmul'], () => copyParamIntoProduct(sfn));
    return { sources };
  };
  // The SYMBOL-MAP spelling is itself a ranked VARIATION on the same footing as signedness/branch
  // sense: naming a global changes agbcc's codegen (the eager-load effect), and which side
  // byte-wins is genuinely per-function — the dogfood's landed matches split between extern
  // spellings and raw-address macros. So when a map is present the raw-global spelling is ALSO
  // enumerated ('/raw-globals') and the differ referees; the dedup below collapses the pair
  // wherever the map changed nothing, so this never scores worse than either side alone.
  //
  // Does the `/raw-globals` setting have a RANK of its own to spell? Read off the DERIVED shapes the
  // map does not answer for — the only ones a map-less structuring ever sees — because those are
  // exactly the shapes `/flat-rank`'s decline just below is about. A superset of what the raw
  // setting's own lift derives (it is read off the shared lift's), for the reason the
  // structure-variation gate above is one too: this only ADDS an alternative, and where it changes
  // nothing the tree dedup collapses it.
  const rawDerivesRank = [...sharedLiftShapes].some(
    ([n, i]) => byName?.get(n) === undefined && (arrayInnerExtents(i)?.length ?? 0) > 0,
  );
  const symbolSettings: { variations: readonly Variation[]; symbols?: typeof opts.symbols }[] = opts.symbols
    ? [
        { variations: [], symbols: opts.symbols },
        { variations: ['raw-globals'], symbols: undefined },
      ]
    : [{ variations: [] }];
  // The map's POINTER declarations go to the raw setting all the same: a raw name is still a
  // pointer in the project's file, so arithmetic on its value scales unless spelled in bytes. So
  // do the context's pointers the map gives no shape (structuring-options.ts `contextPointersOf`),
  // which the base options already carry.
  const pointerGlobals = new Set([
    ...(baseOpts.pointerGlobals ?? []),
    ...[...(baseOpts.symbols?.entries() ?? [])].filter(([, info]) => info.shape === 'pointer').map(([n]) => n),
  ]);
  for (const [symbolIndex, symbolSetting] of symbolSettings.entries()) {
    const symbolSettingOpts = symbolSetting.symbols ? baseOpts : { ...baseOpts, symbols: undefined, pointerGlobals };
    // `/no-bitfield` names a spelling the MAP makes available, so it has no inhabitant on the
    // symbol-map setting that structures without one: structure() normalizes `spellBitfieldMembers`
    // to false when `symbols` is absent, so both settings structure the identical tree whatever
    // reads it. This declines to build the second one rather than leaving the tree skip to collapse it, which is
    // worth 512 of LoadBGTilemapData's 1536 structurings under docs/ranked-repro.md's flags.
    // Declining is not pruning — same posture as the signedness decline below, and the same
    // candidate list; bitfield-members.test.ts pins the normalization the decline rests on.
    // …and `/no-ptr-elem` names a spelling only the MAP makes available, for the same reason:
    // structure() normalizes `spellPtrMemberElements` to false without `symbols`, so both settings
    // structure the identical tree on the raw setting. `/flat-rank` IS NOT a third such spelling,
    // and the difference is why its decline is asked of the EVIDENCE and not of the map: the
    // declared subscripts come off a render context structure() builds from the UNION of the map
    // and the shapes this function's own strides evidence (raise/globalshape.ts), so the raw setting
    // derives a rank of its own. The decline therefore stands only where no derived shape carries
    // a rank for that setting to spell — the condition under which both settings really do structure
    // the identical tree.
    const usableStructureSettings = symbolSetting.symbols
      ? structureSettings
      : structureSettings.filter((s) => s.bitfields && s.ptrElems && (s.declRank || rawDerivesRank));
    // THE `/raw-globals` SETTING IS A VARIATION, so a lift that declines without the map drops it
    // and keeps the map's candidates (`abortsRow`). The two lifts can disagree on whether a
    // function lifts at all: a name only the map places is, without it, a pointer the frame-object
    // audit cannot bound. This is the setting's first lift, and every later one is the same lift
    // again.
    let treeOwnedFold: boolean;
    let extendedReaders: boolean;
    let foldedStore: boolean;
    let narrowMembers: boolean;
    try {
      ({
        treeOwned: treeOwnedFold,
        extendedReaders,
        foldedStore,
        narrowMembers,
      } = liftReportsIn(symbolSetting.symbols));
    } catch (e) {
      if (abortsRow(symbolSetting.variations)) {
        throw e;
      }
      reportThrow(symbolSetting.variations, e);
      continue;
    }
    // The signedness variation DECLINES where the pin has nothing to pin. `pinScalarParams` writes only
    // over an entry param still `unknown`/`int` that is not one of the recovered pointers/
    // aggregates `ptrIdx` excludes; where no param is left, the second pass re-lifts, re-raises and
    // re-structures a function BYTE-IDENTICAL to the first, reaching a tree the first pass already
    // spelled. Declining is not pruning: the candidate list is the same list, reached without
    // building the duplicates. What the decline saves is therefore invisible in the candidates —
    // signedness-variation.test.ts counts LIFTS, the one reading of the enumeration that it moves.
    //
    // Read off the pin's OWN call, per symbol-map setting — the `/raw-globals` setting lifts without
    // the map and answers for itself, so no lift is governed by a fact measured on a different one.
    let pinnable = false;
    pins: for (const cand of SIGNEDNESS) {
      if (cand.signed && !pinnable) {
        break;
      }
      let tailSlot = false;
      const base = liftStamped(
        name,
        asm,
        target,
        prototypes,
        opts.asmData,
        symbolSetting.symbols,
        opts.contextGlobals,
        {
          onTailSlot: () => {
            tailSlot = true;
          },
          calleeBodies: opts.calleeBodies,
          asmIncludes: opts.asmIncludes,
        },
        ownContext.ownContextProto,
      );
      // `/setup-args` — pass a prototype-less callee only what the CALLING BLOCK set up; which of
      // the two readings the source spelled is genuinely ambiguous, and frontend/call-arity.ts
      // narrowToSetupArgs carries the argument for why the differ is what settles it.
      //
      // A LIFT VARIATION, in the same position in a candidate's variations as the signedness pin and
      // the symbol-map setting — not a respell variation under the POLICY note below. Dropping an
      // argument changes the IR every structure variation then reads: the value the argument carried loses a
      // consumer, so what materializes changes with it, and a row whose callee arities are GUESSED
      // can need the narrowed lift to reach a spelling neither side reaches alone —
      // `kleod:ReadKeyInput` did, until its manifest declared those arities to asmlift as its own
      // `ctx` already declared them to m2c; it now matches on the default lift, at
      // `unsigned/derived-home`, enumerating no alternative lift at all.
      // Only sources the narrowing actually changed reach a compiler: one that changes nothing
      // downstream emits the default source and the dedup collapses it, and a DECLARED
      // arity records nothing and enumerates no alternative lift at all. What survives the dedup is
      // the variation's real price, and it is not free: it added 1201 distinct candidates, all of
      // them in the 13 rows whose narrowing changes anything downstream. Quoted as a DELTA with no
      // denominator, because the agbcc row count it was taken over has moved since — measured
      // before those six kleod rows declared their callee arities,
      // and declaring one takes its row out of that count.
      //
      // `/connective` — spell a same-scrutinee const-test chain as `x == 0 || x == 2` rather than
      // leaving it to switch recovery. They are mutually exclusive within one raise
      // (raise/shortcircuit.ts's REFUSALS note has the mechanism: a folded `logic_or` is not the
      // `icmp` switch-recover.ts requires), so no predicate settles it — the differ does.
      // Enumerated only where THIS LIFT SETTING's lift reports the PAIRWISE refusal, which a handful of
      // corpus rows do.
      //
      // WHAT IT IS *NOT* FOR: the shared-arm spelling `switch (x) { case 0: case 2: … }`. That is
      // the structurer's DEFAULT (switch-recover.ts groups case values sharing a body), and it is
      // the same object as the `||` only in the DEGENERATE shape — one case group plus `default:`,
      // where the dispatch has nothing to balance (agbcc 12 instructions each and one .text md5,
      // IDO 64 bytes each and one md5). A second group parts them: agbcc 20 against 16, the switch
      // building a balanced `bgt` dispatch where the chain tests sequentially; IDO 80 bytes each,
      // different bytes. So on a recovered MULTI-GROUP switch the connective is a genuine second
      // spelling, and this variation is the only thing that reaches it.
      //
      // WHERE IT IS WORTH 0 POINTS IT IS STILL NOT WORTH NOTHING, and the two kinds of row differ.
      // On `kleod:ProcessInputAndUpdateEntities` the grouping alone reaches the same score the
      // variation reaches with it, yet the published winner there carries `/connective` and spells its
      // site `gUnk_030034C0 == 0 || gUnk_030034C0 == 2` — so deleting the variation moves that row's
      // SOURCE. It moves the SCORE on the other kind of row, where switch recovery declined
      // ENTIRELY and the tree came out as nested `if`s: `kleod:CountCollectedGems` and
      // `kleod:CheckWorldCompletion`, neither with a `switch` at all. Telling the two apart needs
      // an L3 fact (did recovery produce a grouped arm?) at a raise-level hook, which is a level
      // inversion; the fan is the price instead. NO ABLATION PAIR IS QUOTED HERE: the artifact
      // carries only the with-variation score, so half a refreshed pair would manufacture a delta
      // across two bases — re-run the ablation to price it.
      //
      // It is a LIFT variation because the raise mutates in place: a second raise policy needs
      // its own copy of the lifted fn, exactly as `/setup-args` needs one to narrow. Crossed with
      // `/setup-args` rather than nested under it — dropping a call argument and choosing this
      // shape are independent, and the four combinations dedup down to whatever the trees differ on.
      const connectiveSettings: { variations: readonly Variation[]; connective: boolean }[] = treeOwnedFold
        ? [
            { variations: [], connective: false },
            { variations: ['connective'], connective: true },
          ]
        : [{ variations: [], connective: false }];
      const narrowSettings: { variations: readonly Variation[]; narrow: boolean }[] = hasSetupArgsNarrowing(base)
        ? [
            { variations: [], narrow: false },
            { variations: ['setup-args'], narrow: true },
          ]
        : [{ variations: [], narrow: false }];
      // `/narrow-param` — declare a parameter every reader of which is an extension at the widest
      // reader's width (raise/paramwidth.ts, EVERY READER AN EXTENSION). A lift variation for the
      // reason `/connective` is: the raise mutates in place, and the parameter's width is what
      // recovery and every later stage read. Enumerated only where this symbol-map setting's lift
      // reports such a parameter; crossed with the other two, and the dedup collapses what agrees.
      const paramSettings: { variations: readonly Variation[]; extendedReaders: boolean }[] = extendedReaders
        ? [
            { variations: [], extendedReaders: false },
            { variations: ['narrow-param'], extendedReaders: true },
          ]
        : [{ variations: [], extendedReaders: false }];
      // `/kept-slot` — keep the delay slot of a MIPS `b`/`j` whose slot ends a common tail both arms
      // spell, where the default lift retargets it to the copy before its target and merges the
      // arms (frontend/mips.ts `normaliseBranchLikely`: the two are one object, and which the source
      // wrote is the differ's to say). A LIFT variation because the rewrite is the CFG every later
      // stage reads. Enumerated only where this setting's default lift reports such a slot; crossed
      // with the others, and the dedup collapses what agrees. An IDO reading: GCC 2.7.2 and KMC
      // cross-jump a tail both arms spell before they fill a slot, so they leave no such tail.
      const tailSettings: { variations: readonly Variation[]; keepTailSlots: boolean }[] = tailSlot
        ? [
            { variations: [], keepTailSlots: false },
            { variations: ['kept-slot'], keepTailSlots: true },
          ]
        : [{ variations: [], keepTailSlots: false }];
      // `/far-cast` — keep each store the displaced-access fold would move into a struct on the
      // address it was reached through (raise/structs.ts `foldDisplacedAccesses`). On agbcc the
      // member store and the cast store are two objects (target.ts `farMemberStoreOrder`), and a
      // hoisted pointer the source held builds the cast's. Elsewhere a folded store stops aliasing
      // the loads beside it and a held pointer is spelled as members, which KMC, GCC 2.7.2 and mwcc
      // build into other objects. So which one the source wrote is the differ's to say, on every
      // target. A LIFT variation because the fold decides which struct the stores join, which
      // recovery and every later stage read. Enumerated only where this setting's lift folded a
      // store.
      const castSettings: { variations: readonly Variation[]; keepStores: boolean }[] =
        foldedStore && offeredOn(target, ['far-cast'])
          ? [
              { variations: [], keepStores: false },
              { variations: ['far-cast'], keepStores: true },
            ]
          : [{ variations: [], keepStores: false }];
      // `/narrow-member` — declare an array-shaped base whose narrow stores could have been written
      // through struct members as that struct (raise/structs.ts `narrowMemberSet`). On agbcc a narrow
      // member store and a subscript store are two objects (target.ts `narrowMemberStoreDiffers`),
      // so which one the source wrote is the differ's to say; elsewhere the two build one object and
      // the variation is withheld. A LIFT variation because the struct is a type every later stage
      // reads. Enumerated only where this setting's lift left such a base an array.
      const memberSettings: { variations: readonly Variation[]; narrowMembers: boolean }[] =
        narrowMembers && offeredOn(target, ['narrow-member'])
          ? [
              { variations: [], narrowMembers: false },
              { variations: ['narrow-member'], narrowMembers: true },
            ]
          : [{ variations: [], narrowMembers: false }];
      const liftSettings = narrowSettings.flatMap((l) =>
        connectiveSettings.flatMap((c) =>
          paramSettings.flatMap((w) =>
            tailSettings.flatMap((k) =>
              castSettings.flatMap((f) =>
                memberSettings.map((m) => ({
                  ...l,
                  ...c,
                  ...w,
                  ...k,
                  ...f,
                  ...m,
                  variations: [
                    ...l.variations,
                    ...c.variations,
                    ...w.variations,
                    ...k.variations,
                    ...f.variations,
                    ...m.variations,
                  ],
                })),
              ),
            ),
          ),
        ),
      );
      for (const liftSetting of liftSettings) {
        let fn: Fn;
        let discardsPassedResult = false;
        let guessesParamWidth = false;
        let inferredSymbols = new Map<string, SymbolInfo>();
        let orderLicensed: ReadonlySet<string> = new Set<string>();
        try {
          // A SETTING THAT NAMES ANY VARIATION IS WHAT NEEDS ITS OWN COPY, the catch below's spelling: naming the
          // flags here would leave a fourth lift variation sharing the default's already-mutated `base`.
          fn =
            liftSetting.variations.length === 0
              ? base
              : liftStamped(
                  name,
                  asm,
                  target,
                  prototypes,
                  opts.asmData,
                  symbolSetting.symbols,
                  opts.contextGlobals,
                  {
                    keepTailSlots: liftSetting.keepTailSlots,
                    calleeBodies: opts.calleeBodies,
                    asmIncludes: opts.asmIncludes,
                  },
                  ownContext.ownContextProto,
                );
          if (liftSetting.narrow && !narrowToSetupArgs(fn)) {
            continue; // nothing to cut after all — the default lift's own candidates already cover it
          }
          discardsPassedResult = liftSetting.narrow && setupArgsDiscardsPassedResult(fn);
          verify(fn);
          // This lift's OWN array-shape evidence, off its own lifted fn (a symbol map promotes
          // numeric pool words to `gaddr`, so the `/raw-globals` setting genuinely answers differently).
          //
          // NEVER A NAME THE PROJECT MAP KNOWS, and the filter is here rather than left to
          // structure()'s map-first lookup because THE `/raw-globals` SETTING STRUCTURES WITH NO MAP
          // AND DECLARES WITH ONE. `declSymbols` is derived from the shared lift and map-last (the map
          // wins every name it knows), so on an asm whose pool NAMES its globals the raw setting could spell a
          // subscript off THIS function's strides — `gFoo[i][j]`, inner extent 2 — while the
          // declaration beside it came from the map — `extern u32 gFoo[][8];` — and the emitted C
          // would stride by 8. Compiling, and the wrong address. One name the map describes is
          // one name this derivation does not claim, on either setting.
          //
          // AND NEVER A SHAPE THE DECLARATION BLOCK WILL NOT CARRY, which is the same hazard one
          // step further out. `declSymbols` is built ONCE, off the shared lift; this map is built
          // per lift, off that lift's own. Where the two lifts disagree about a name the map
          // does NOT know, the map-precedence delete above says nothing and the raw setting would
          // again spell from one shape and declare from another. So the test is not "the map
          // knows this name" but "whatever will be DECLARED for this name says the same thing" —
          // a name the two answer differently keeps the cast form, which needs no declaration.
          inferredSymbols = inferGlobalArrays(fn, target);
          // The ORDER half, off the same lift. NO map-precedence filter, and the
          // asymmetry is the point: a shape is a DECLARATION, so a name the map describes must
          // not be spelled from this function's strides — a licence declares nothing, and the
          // spelling it enables keeps the cast (`(T *)&gSym`), which is byte-correct under any
          // declaration. A map that names the symbol an array takes the access to a bare `var`
          // base anyway, which carries no licence: the two never meet.
          orderLicensed = orderLicensedGlobals(fn, target);
          // …and the NAMES the map holds for the addresses this lift built by arithmetic off a
          // named one (raise/offsetnames.ts). Per lift setting, off that setting's own map: the
          // `/raw-globals` sibling has no map and so no name to reach. AFTER the two readings, and
          // the staleness that leaves them is priced in pipeline.ts's copy of this note, which also
          // states the one-spelling-per-cell decline the pass throws from here.
          if (symbolSetting.symbols) {
            OFFSET_NAME_PASS.run(fn, symbolSetting.symbols, offsetNameBehaviorsFor(target, opts.contextGlobals));
          }
          for (const [n, si] of [...inferredSymbols]) {
            if (baseOpts.symbols?.has(n) === true || !sameDerivedShape(declSymbols.get(n), si)) {
              inferredSymbols.delete(n);
            }
          }
          applyIdiomPatterns(fn, target, opts.patterns);
          // The shared tower spine (pipeline.ts). TWO differences from `decompile()`, both passed
          // here: the signedness pin, injected between pre-recovery and recoverTypes via the
          // `beforeRecover` hook, and the `pre.shortCircuit` connective owner, which `decompile()`
          // leaves at its default. Stated in full so this copy and pipeline.ts's cannot silently
          // diverge again — a third argument added here is a third line in both.
          raiseRecovered(
            fn,
            target,
            {
              beforeRecover: () => {
                pinnable = pinScalarParams(fn, cand.signed, ptrIdx) || pinnable;
              },
            },
            prototypes[name],
            {
              shortCircuit: { foldTreeOwned: liftSetting.connective },
              paramWidth: {
                extendedReaders: liftSetting.extendedReaders,
                onUndeclaredWidth: () => {
                  guessesParamWidth = true;
                },
              },
              displaced: { keepStores: liftSetting.keepStores },
              structs: { narrowMembers: liftSetting.narrowMembers },
              ownContext: ownContext.ownContextProto,
            },
          );
        } catch (e) {
          // THE DEFAULT CARRIES NO VARIATION, by construction: every lift variation appends one, so
          // an empty list is the only spelling of "no lift variation is on" that stays correct
          // when a fourth is added — the same reason the structure half below reads its table
          // instead of naming its flags.
          const settingVariations = [...liftSetting.variations, ...symbolSetting.variations];
          if (abortsRow(settingVariations)) {
            throw e; // the default lift keeps its behavior: a raising failure aborts the row
          }
          // A dropped variation, never an aborted enumeration — the same posture as `respell`.
          reportThrow(settingVariations, e);
          continue;
        }
        // THE OTHER RETURN-TAIL READING, `/ret-copy` or `/ret-join`, in its own `reading` pass
        // between the follow and the sink. The default pass structures each setting both ways where
        // the join past early returns took a join somewhere (`onJoinPastReturns`), and publishes one
        // (pipeline.ts `structureReturnTailReading`). On a target that declares the join its default
        // (`joinPastReturnsByDefault`: mwcc 2.4.2 and 2.3.3) it structures the join first
        // and publishes the copies (`copyReturnTails`) only where they spell the function in fewer
        // lines, the layout shows a cross-jumped return tail, or an early return keeps a
        // branch-proven constant unfolded. On every other target it structures the copies first and publishes them, and the
        // join only where the copies refuse. This pass
        // enumerates the tree it did not publish, so neither reading is structured twice:
        //   - `/ret-copy`, the copies, where the join was published. A chain of `if`s each holding
        //     an early `return;` has no CFG join (`synthetic:retchain`), and where the early returns
        //     cross-jump into one return tail the follow lands on that tail
        //     (`synthetic:retchain_xj`); without the join both copy the code below every such `if`
        //     into its arms, and a switch with a `case` that returns early likewise. The copies are
        //     kept as a candidate because some rows' bytes are them (`synthetic:sw_fall:ido7.1`);
        //   - `/ret-join`, the join, where the copies were published: the join copies a return tail
        //     into each early return in its turn, and where that is the longer spelling it is kept
        //     as a candidate beside the copies.
        // A setting whose structuring never took the join has one reading, and pays no candidate.
        // With both in the fan, the bound moves a ranked score nowhere: `compareScored` orders a
        // score tie by goto, cast and line counts before enumeration order.
        //
        // The shared-tail passes below structure with the copies too: their follow and sink were
        // ranked against the copies, their winners hold those trees, and crossing them with the join
        // is a reading nothing has measured.
        //
        // THE SHARED-TAIL VARIATIONS: the same raised fn, structured again with `followEarlyReturns`,
        // in two passes after the default one.
        //   - `/shared-ret` is the follow ALONE, on the fn as raised. Some divergent `if` shares a
        //     `ret` the compiler left in place (`synthetic:gcseinner`).
        //   - `/shared-tail` is the follow after `sinkStoreTails` has rewritten the fn in place, which
        //     is safe because `structure()` writes nothing on `fn` but the `declared` stamps, which it
        //     re-derives from its map on every call, so the earlier passes are done with it.
        //     It is enumerated only where the sink changed something AND some divergent `if` of the
        //     SUNK fn shares a `ret`. That is the sink's price gate: without it, a tail copied into
        //     arms no `if` shares adds a candidate spelling it in each — 204 synthetic candidates on 8
        //     rows (`gcsedup`, `gcseinnerdup`, `armexpr`, `mergeu16`, `ladder4`, `ladder5`,
        //     `ladidx2`, `revlad5s`), every one of them MATCH today.
        // They are lift variations rather than structure variations because the sink is an IR
        // rewrite, and they run here rather than in pipeline.ts's spine because that costs no second
        // lift. Neither is the default: the same IR comes from both sources (raise/tailsink.ts), and
        // the follow alone as a default costs `synthetic:sw_fallguard:ido7.1` 13/19 → 19/23 and
        // `synthetic:gcseflat:agbcc` 19/53 → 22/54.
        //
        // TWO BITS, NOT ONE, because the sink can DELETE the follow. A store tail that is itself the
        // `ret` both sides of an `if` reach is copied into its `br` sources, and then no shared `ret`
        // is left. `synthetic:gcsejoin:agbcc` is ordinary loop-free C of that shape, and it scored
        // 7/37 while the follow was tried only behind the sink. No per-tail predicate on this IR picks
        // between the two: refusing to sink a tail that is already a follow costs
        // `synthetic:gcseflat:agbcc` 0/49 → 19/53 and `synthetic:gcsearms6:agbcc` 0/84 → 23/87, and
        // those two need a tail that is BOTH. So the follow-alone candidate is enumerated wherever
        // the fn as raised has a follow, sunk or not. Its price over a single bundled follow-and-sink
        // pass is +76 synthetic candidates, on those two rows, and +0 real: where the sink does not
        // fire only the `/shared-ret` pass runs, and on every real row where it fires the fn as
        // raised has no follow.
        //
        // EACH BIT IS PER LIFT, not per site: the `/shared-tail` pass sinks every store tail
        // and follows every divergent `if` at once, so a function with two sites gets the both-on
        // candidate only. Counted over both tiers (`ProcessInputAndUpdateEntities` excepted), three
        // functions carry two of something: `synthetic:maskchain:agbcc` two follow sites,
        // `synthetic:gcsearms6:agbcc` two sunk tails — both MATCH — and
        // `pokeemerald:SetMauvilleOldManLanguage:agbcc` two sunk tails after which no `if` shares a
        // `ret`, so the price gate above refuses and its fan is unchanged. Every other function
        // carries at most one of each.
        //
        // `droppedDefault` is the DEFAULT pass's drops. Each shared-tail pass reads it and keeps its
        // own drops in a copy, so one pass's structuring failure never removes the other's candidate.
        const droppedDefault = new Set<string>();
        // Per DEFAULT-pass setting whose structuring was a choice between the join past early
        // returns and the return-tail copies (pipeline.ts `structureReturnTailReading`), the reading
        // it did not publish: the only trees the `reading` pass enumerates, as `/ret-copy` where the
        // join was published and `/ret-join` where the copies were.
        const unpublishedDefault = new Map<string, { readonly reading: 'copies' | 'join'; readonly sfn: SFn }>();
        // DEFAULT-pass settings whose copies were dropped (they declined or failed a boundary
        // contract) or barred: the strip closure over them, as `dropped` is over whole settings, so
        // `X/merge-names` never publishes or offers the copies where `X`'s copies failed.
        const copiesDropped = new Set<string>();
        // DEFAULT-pass settings the read-set skip left unstructured whose sibling kept an
        // unpublished reading: each is that reading's twin in the `reading` pass.
        const inertReadings = new Set<string>();
        // What `assertDefaultAccepts` learned about this fn, shared by every setting structured from it.
        let acceptsMemo = new DefaultAcceptsMemo(fn);
        // What every structuring reads off this fn alone, derived once and shared by them all.
        let factsMemo = new StructureFactsMemo(fn, { audit: opts.auditStructureFacts });
        // The effect contract's IR side, read once for every rewritten tree checked against this fn.
        let irSide = irEffectsOnce(fn);
        for (const pass of ['default', 'follow', 'reading', 'sink'] as const) {
          if (pass === 'follow' && !hasDivergentSharedRet(fn)) {
            continue;
          }
          if (pass === 'reading' && unpublishedDefault.size === 0) {
            continue;
          }
          if (pass === 'sink') {
            let sunk: boolean;
            try {
              sunk = sinkStoreTails(fn);
              // The sink rewrites fn in place, so nothing either memo learned before it holds after it.
              acceptsMemo = new DefaultAcceptsMemo(fn);
              opts.onStructureFactsShared?.(factsMemo.hits);
              factsMemo = new StructureFactsMemo(fn, { audit: opts.auditStructureFacts });
              irSide = irEffectsOnce(fn);
              if (sunk) {
                verify(fn);
              }
            } catch (e) {
              reportThrow([...liftSetting.variations, 'shared-tail', ...symbolSetting.variations], e);
              break;
            }
            // Unsunk, this fn is the `/shared-ret` pass's again.
            if (!sunk || !hasDivergentSharedRet(fn)) {
              break;
            }
          }
          const alternative = pass !== 'default';
          const dropped = alternative ? new Set(droppedDefault) : droppedDefault;
          const liftVariations: readonly Variation[] =
            pass === 'follow'
              ? [...liftSetting.variations, 'shared-ret']
              : pass === 'sink'
                ? [...liftSetting.variations, 'shared-tail']
                : liftSetting.variations;
          // the per-lift gates, on THIS lift's fn — see the table doc
          const offForThisLift = STRUCTURE_VARIATIONS.filter(
            (variation) => variation.perLiftGate !== undefined && !variation.perLiftGate(fn),
          );
          const settingsForLift = usableStructureSettings.filter((s) =>
            offForThisLift.every((variation) => !s[variation.flag]),
          );
          // Per setting key structured in THIS pass, the `offWitness` hooks its structuring fired.
          const witnessed = new Map<string, Set<NonNullable<StructureVariation['offWitness']>>>();
          // Per setting key structured in THIS pass that a read-set skip may stand on (THE READ-SET
          // SKIP below), what its structuring read and built.
          const inertBase = new Map<string, InertBase>();
          // `/merge-names` combinations whose un-merged sibling was DROPPED. `structure()` already
          // refuses to let the variation unlock a function the default declines, but it can only see its own
          // refusals — a boundary contract fails out here, in `structureChecked`. Without this a
          // `/reread-globals/merge-names` candidate could ship where plain `/reread-globals` did not,
          // which is the same trade one level up. `structureSettings` puts each `mergeNames:false` sibling
          // first, so the entry is always recorded before its merged sibling is reached.
          //
          // The shared-tail passes read the DEFAULT pass's set as well: neither `X/shared-ret` nor
          // `X/shared-tail` ever ships where `X` was dropped. The follow and the sink each give the
          // structurer a shape it can accept where the default declined — sound, but the same
          // trade one level up again.
          for (const s of settingsForLift) {
            const key = s.variations.join('/');
            if (alternative && droppedDefault.has(key)) {
              continue;
            }
            // THE OTHER RETURN-TAIL READING: the tree the default pass structured and did not publish,
            // enumerated as it is. It is the same setting's, so the witness and the strip closure
            // below already answered for it there.
            const otherReading = pass === 'reading' ? unpublishedDefault.get(key) : undefined;
            if (pass === 'reading' && otherReading === undefined) {
              // A setting the read-set skip left unstructured whose sibling kept an unpublished
              // reading: its own would be that tree again, deduped here as the sibling's twin.
              if (inertReadings.has(key)) {
                opts.onTreeDeduped?.();
              }
              continue;
            }
            const settingLiftVariations: readonly Variation[] =
              otherReading === undefined
                ? liftVariations
                : [...liftSetting.variations, otherReading.reading === 'copies' ? 'ret-copy' : 'ret-join'];
            // THE OFF-SIBLING WITNESS (`StructureVariation.offWitness`): a setting whose variation's
            // OFF sibling structured without firing the witness would rebuild that sibling's tree, so
            // it is skipped and reported as the tree dedup it is. A sibling not structured in this
            // pass (dropped, or skipped above) witnessed nothing, and the setting is structured.
            //
            // A setting skipped HERE builds its sibling's structuring, so it fires the hooks the
            // sibling fired, and it is recorded with the sibling's set. Without that the gate does
            // not compose: a setting carrying two witnessed variations (`tail-copies/for-continue`)
            // finds each sibling unrecorded and is structured however inert both are. A setting
            // skipped here in the default pass has no reading of its own in the `reading` pass:
            // the sibling's fired set is the union of both its readings' (`structureReturnTailReading`),
            // so both of this setting's readings are the sibling's trees, which the sibling enumerates.
            const sameAs = STRUCTURE_VARIATIONS.flatMap((variation) => {
              if (otherReading !== undefined || variation.offWitness === undefined || !s[variation.flag]) {
                return [];
              }
              const sibling = s.variations.filter((v) => v !== variation.name).join('/');
              const seen = witnessed.get(sibling);
              return seen !== undefined && !seen.has(variation.offWitness) ? [seen] : [];
            });
            if (sameAs.length > 0) {
              witnessed.set(key, sameAs[0]);
              opts.onTreeDeduped?.();
              continue;
            }
            const stripped = (set: ReadonlySet<string>): boolean =>
              STRUCTURE_VARIATIONS.some(
                (variation) =>
                  variation.strip &&
                  s[variation.flag] &&
                  set.has(s.variations.filter((v) => v !== variation.name).join('/')),
              );
            if (otherReading === undefined && stripped(dropped)) {
              // A SKIPPED setting is recorded exactly like a dropped one, or the closure would not be
              // transitive: with plain X dropped and X/inplace skipped-but-unrecorded,
              // X/inplace/merge-names would find neither stripped key and run — shipping a
              // candidate carrying two variations where its ancestor failed the boundary contracts.
              dropped.add(key);
              continue;
            }
            // THE READ-SET SKIP (`TRACKED_VARIATIONS`, structure/tracked-settings.ts): a setting
            // carrying a read-tracked variation whose OFF sibling structured in this pass without
            // reading that variation's option. `structure()` can get the option's value only by a
            // recorded read, so up to its first read the setting's structuring is the sibling's
            // step for step, and with no read at all it is the sibling's to the end: the same
            // tree, the same reads, the same witnesses, the same unpublished reading. It would be
            // deduped below as that tree, so it is skipped here and reported as that dedup.
            //
            // What the two structurings share besides the options is the same by construction:
            // the fn (a structuring writes only the `declared` stamps, re-derived from the map on
            // every call, and the late-stamp memory, which the first structuring of this fn
            // settled), the hooks (no tracked variation has an `offWitness`, so both settings wire
            // the same ones) and the two memos (a memo answer replays the reads of the run it
            // stands for). What this loop adds is checked here: only a sibling that STRUCTURED is
            // stood on, so a setting that throws keeps its own report, and in the default pass
            // neither may have had its copies barred or dropped, which changes the reading asked.
            //
            // AFTER the strip closure above, which drops a setting without structuring it and
            // records it as dropped: skipped first, it would be reported as a dedup instead and
            // its own descendants would no longer find it dropped.
            //
            // The skipped setting is recorded with the sibling's reads and witnesses, so the gate
            // composes with itself and with the witness gate above: a setting two inert variations
            // away finds its sibling recorded. In the `reading` pass it is the sibling's twin
            // again (`inertReadings`).
            const inertAs =
              otherReading === undefined && !(pass === 'default' && stripped(copiesDropped))
                ? TRACKED_VARIATIONS.flatMap(({ name: variationName, option }) => {
                    if (!s.variations.includes(variationName)) {
                      return [];
                    }
                    const base = inertBase.get(s.variations.filter((v) => v !== variationName).join('/'));
                    return base !== undefined && !base.reads.has(option) ? [base] : [];
                  }).at(0)
                : undefined;
            if (inertAs !== undefined && opts.auditInertSkips !== true) {
              inertBase.set(key, inertAs);
              witnessed.set(key, inertAs.fired);
              if (inertAs.unpublished) {
                inertReadings.add(key);
              }
              opts.onInertSkip?.(s.variations);
              opts.onTreeDeduped?.();
              continue;
            }
            // structure() produces a fresh SFn and writes nothing on `fn` but the `declared` stamps,
            // which it re-derives from its map on every call, so both branch senses structure the same
            // recovered function without re-lifting.
            let sfn: SFn;
            const fired = new Set<NonNullable<StructureVariation['offWitness']>>();
            const witnessHooks = Object.fromEntries(
              STRUCTURE_VARIATIONS.flatMap((variation) =>
                variation.offWitness !== undefined && admitted.has(variation.flag) && !s[variation.flag]
                  ? [[variation.offWitness, () => fired.add(variation.offWitness!)]]
                  : [],
              ),
            );
            let counterSignRefused = false;
            const trackedValues: TrackedValues = {
              preserveDivergentBranchSense: s.sense,
              negateJoinedBranchSense: s.join ? !defSense : defSense,
              ...Object.fromEntries(
                STRUCTURE_VARIATIONS.flatMap((variation) =>
                  variation.tracked !== undefined ? [[variation.tracked, s[variation.flag]]] : [],
                ),
              ),
            };
            const tracked = opts.trackedSettings?.(trackedValues) ?? TrackedSettings.recording(trackedValues);
            // Whether a later setting may stand on this one (THE READ-SET SKIP above), and the
            // reading this one's structuring did not publish.
            let inertClean = true;
            let unpublishedReading: { readonly reading: 'copies' | 'join'; readonly sfn: SFn } | undefined;
            const structOpts = {
              ...symbolSettingOpts,
              ...(inferredSymbols.size ? { inferredSymbols } : {}),
              ...(orderLicensed.size ? { orderLicensedGlobals: orderLicensed } : {}),
              tracked,
              ...(s.flipSites ? { branchSenseFlipSites: s.flipSites } : {}),
              anchorConstCopies: s.anchor,
              anchorLoopEntryConsts: s.entry,
              spellBitfieldMembers: s.bitfields,
              spellPtrMemberElements: s.ptrElems,
              spellDeclaredSubscripts: s.declRank,
              ...STRUCTURE_VARIATIONS.reduce(
                (acc, variation) => ({ ...acc, ...variation.options(s[variation.flag]) }),
                {},
              ),
              ...(alternative ? { followEarlyReturns: true, copyReturnTails: true } : {}),
            };
            const hooks = {
              ...witnessHooks,
              onCounterSignRefused: () => {
                counterSignRefused = true;
              },
            };
            try {
              if (otherReading !== undefined) {
                sfn = otherReading.sfn;
              } else if (pass === 'default') {
                // THE RETURN-TAIL READING, bounded by size and read off the layout (pipeline.ts
                // `structureReturnTailReading`): on a target that declares the join past early
                // returns its default, the join, or the copies where they spell this setting's
                // function shorter or the asm layout or an unfolded return marks them; on every other
                // target the copies, structured first, and the join only where they refuse, with
                // their refusal reported under `ret-copy` (the reading the fan then cannot hold). A
                // setting fails only where both refuse, and that failure is handled below as any
                // structuring failure. The losing tree is kept for the `reading` pass, so neither
                // reading is structured twice.
                const copiesBarred = stripped(copiesDropped);
                const read = structureReturnTailReading(
                  fn,
                  { ...structOpts, joinPastReturns: copiesBarred },
                  (t) => emitDraft(backend, t),
                  hooks,
                  acceptsMemo,
                  factsMemo,
                );
                sfn = read.sfn;
                inertClean = !copiesBarred && !(read.unpublished !== undefined && 'error' in read.unpublished);
                if (read.unpublished === undefined) {
                  if (copiesBarred) {
                    copiesDropped.add(key);
                  }
                } else if ('error' in read.unpublished) {
                  copiesDropped.add(key);
                  reportThrow(
                    [...liftVariations, 'ret-copy', ...s.variations, ...symbolSetting.variations],
                    read.unpublished.error,
                  );
                } else {
                  unpublishedDefault.set(key, read.unpublished);
                  unpublishedReading = read.unpublished;
                }
                witnessed.set(key, fired);
              } else {
                sfn = structureChecked(fn, structOpts, hooks, acceptsMemo, factsMemo);
                witnessed.set(key, fired);
              }
            } catch (e) {
              if (e instanceof StructureMemoMisuse) {
                throw e; // a memo wired to the wrong fn is a defect here, never a dropped variation
              }
              if (inertAs !== undefined) {
                throw new InertSkipAuditMisuse(
                  `${name}: /${key} threw where the sibling it would be skipped for structured: ${firstLine(e)}`,
                );
              }
              if (abortsRow([...liftVariations, ...symbolSetting.variations], s)) {
                if (!(
                  counterSignRefused &&
                  !cand.signed &&
                  pinnable &&
                  e instanceof StructureError &&
                  declinesOnCounterSign(fn, structOpts)
                )) {
                  throw e; // the default lift's default setting keeps its behavior: a failure aborts the row
                }
                // THE UNSIGNED PIN'S DECLINE, HELD FOR THE SIGNED ONE — and the rest of the unsigned
                // pin is not built: every other setting of it would run behind a declined default.
                heldPinDecline ??= e;
                continue pins;
              }
              // Recorded for EVERY dropped setting: a candidate with more variations on looks its siblings
              // up by stripping one variation at a time, and the stripped key can itself carry the other.
              dropped.add(key);
              // an anchored setting that fails structuring or its contracts is a dropped variation, never
              // an aborted enumeration — same rule as respell below
              reportThrow([...liftVariations, ...s.variations, ...symbolSetting.variations], e);
              continue;
            }
            // A TREE another structure setting already produced. `respellTree` reads the tree and this
            // call's own constants, nothing that varies per setting — its signature is the argument —
            // so a repeated tree can only re-emit sources `seen` already holds: the candidate list,
            // its order and its variations are exactly the ones the whole fan produces, reached
            // without re-deriving forty passes. A structure variation is INERT on most functions
            // (nothing to re-read, no bitfield member, no joined if), and an inert one is a factor of
            // two in the cross that changes nothing: on the klonoa checkout's `LoadBGTilemapData`
            // under docs/ranked-repro.md's flags, 640 of 1024 structure settings (62.5%) re-derive a
            // tree an earlier one already emitted.
            //
            // Keyed on the JSON text, in a Set of STRINGS — a value comparison, so it can never
            // merge two trees the way a hash could. Its one direction of error is a MISS (a
            // differing key order re-runs a respell set whose sources then dedup as they do today), and
            // the property that rules the other direction out — that the text determines the tree —
            // is pinned by rank-tree-key.test.ts rather than assumed.
            //
            // The key therefore spans EVIDENCE fields too, `index.operandOff` among them, which
            // `exprEquals` deliberately ignores (l3/ast.ts). The two are right to disagree: two
            // trees identical but for that field denote the same cells, so a CSE may collapse them,
            // and they admit different bases under `BASEFOLD_GATES`, so a fan may not. Dropping it
            // from the key would be the direction the paragraph above rules out. It carries a
            // DISPLACEMENT rather than a presence flag, so it can split two trees that print the
            // same subscript off different addends — re-priced when it widened, over klonoa's
            // `LoadBGTilemapData` under docs/ranked-repro.md's flags: 66816 candidates either way,
            // and all 66816 `[score]` lines identical. It splits 0 keys, so the miss it can cause
            // has no inhabitant.
            const treeKey = JSON.stringify(sfn);
            if (otherReading === undefined && inertClean) {
              const built: InertBase = {
                reads: tracked.reads(),
                fired,
                unpublished: unpublishedReading !== undefined,
                ...(opts.auditInertSkips === true
                  ? {
                      audit: {
                        treeKey,
                        unpublishedKey:
                          unpublishedReading === undefined
                            ? undefined
                            : `${unpublishedReading.reading}:${JSON.stringify(unpublishedReading.sfn)}`,
                      },
                    }
                  : {}),
              };
              inertBase.set(key, built);
              if (inertAs !== undefined) {
                // Only under `auditInertSkips`: the skip would have left this setting unstructured.
                const differs = inertSkipDifference(inertAs, built);
                if (differs !== undefined) {
                  throw new InertSkipAuditMisuse(
                    `${name}: /${key} would be skipped as its sibling, and its ${differs} differs`,
                  );
                }
                opts.onInertSkip?.(s.variations);
              }
            } else if (inertAs !== undefined) {
              throw new InertSkipAuditMisuse(
                `${name}: /${key} would be skipped as its sibling, and its copies were barred or dropped`,
              );
            }
            if (seenTrees.has(treeKey)) {
              opts.onTreeDeduped?.();
              continue;
            }
            seenTrees.add(treeKey);
            // The row's OWN tree, so this is the one call whose backend refusal is the row's cause.
            const own = respellTree(sfn);
            const sources = own.sources;
            if (own.emit) {
              lastEmitError = own.emit.error;
            }
            // The PRE-RESPELL variations (PRE_RESPELL_VARIATIONS, the last composition the POLICY note
            // names): rewrite the TREE, then run the whole respell set over the result, so every
            // respell variation derives from the rewrite instead of composing onto it. The gate is the pass's
            // own decline; the contracts are `respell`'s, for `respell`'s reasons, plus the effect count
            // `respell` cannot run (its note above): a pre-respell rewrite moves control, not just
            // spelling — `/unmerge` copies a join into its arms, `/case-end-goto` jumps over the code
            // between a loop and its arm's end — and the per-path count is what refuses a rewrite that
            // runs a call twice on one path or drops one. It is also the only production reader of
            // that count's case-end-goto paths (contracts.ts `PathCounts.end`): structuring never
            // writes the goto, so without it those paths are read by unit tests alone.
            for (const pf of PRE_RESPELL_VARIATIONS) {
              try {
                const made = pf.apply(sfn);
                if (made === null) {
                  continue;
                }
                // The SAME tree dedup the row's own tree above gets, and for the same reason: `respellTree`
                // is a pure function of the tree, so running it again on a tree it has already run on buys nothing
                // and makes the row's quoted fan cost a number that is partly duplicates. A SEPARATE
                // set, not `seenTrees`: adding a rewritten tree there would let it skip a later
                // STRUCTURED tree that happens to equal it, and that tree's own pre-respell output —
                // which nothing has computed — would go with it.
                const madeKey = JSON.stringify(made);
                if (seenPreRespell.has(madeKey)) {
                  continue;
                }
                seenPreRespell.add(madeKey);
                assertResolved(made);
                assertDerefsTyped(made);
                assertLocalsWritten(made);
                assertPostIncrUnshared(made);
                assertNoOrphanedLocals(sfn, made);
                assertLocalStorageStaysInteger(sfn, made);
                assertFrameUnionsViewed(made);
                // The effect count, with a write the rewrite leaves to be moved out of a loop that
                // drives a device pinned as structuring's own tree has its pinned (l3/pollpin.ts).
                const checked = pinMovedWrites(fn, made, structOpts, irSide);
                // A backend refusal on this REWRITTEN tree is not a refusal of the row's own
                // tree, so it never becomes the row's stated cause: `TreeSources.emit` is dropped
                // here and only the call over the row's own tree above records one.
                //
                // It is reported instead through `onEnumerationError` under `pf.name`, which is what
                // `respellTree`'s second argument is for: a default emit refusal does not THROW —
                // `respellTree` returns it — so the `catch` below never sees it, and reported with no
                // variations it would read as a refusal of the row's default source while the
                // variation's whole half of the fan was deleted.
                const respelled = respellTree(checked, [pf.name]).sources;
                for (const sp of respelled) {
                  sources.push({ ...sp, variations: [pf.name, ...sp.variations] });
                }
              } catch (e) {
                reportThrow([pf.name], e);
              }
            }
            for (const sp of sources) {
              const source = sp.source;
              // Duplicates by the DRAFT, not the published text: the polish prints two different
              // trees as one text where they differ only in what it re-spells (a local's number, a
              // literal's base), and collapsing those would keep the first route's variations where
              // the tie-break below picks the other's.
              const draft = draftKeys.key(sp.draft);
              // Collapse a candidate whose source is identical (a function with no divergent `if`
              // structures the same either way): no point scoring a duplicate. Deduping the
              // WHOLE emitted set (not just scored survivors) is equivalent — an identical source
              // scores identically, so it can never change the winner — and it keeps the candidate set to
              // the genuinely distinct sources.
              //
              // A CANDIDATE'S PUBLISHED VARIATIONS ARE THEREFORE NOT AN ATTRIBUTION, and every argument
              // in this tree that counts winners' variations is unsound to exactly that extent. The
              // variations kept are the FIRST route's; the later routes are discarded, silently and by
              // design. Adding one hoist renamed candidates on 21 agbcc rows whose emitted source sets
              // were byte-identical — a CANDIDATE-SET census (whole fan unchanged, some candidate
              // renamed), which counts something different from a census of WINNERS: over published
              // winners the same hoist moved 5 names, 2 of them renames.
              //
              // AND A CENSUS OF VARIATIONS CANNOT EVEN SEPARATE A RENAME FROM A CHANGED SOURCE. Of those 5
              // winners, THREE changed the source they publish — `synthetic:unfoldpark`
              // (402 → 397 bytes, score 9 → 0), `kleod:ConfigureEntityBehavior` (3677 → 3993,
              // 233 → 230) and `synthetic:livepark` (337 → 346, both MATCH) — while
              // `synthetic:foldpark` and `kleod:DecompressDma` (kl-eod-decomp's source, before 2026-09-13) were byte-identical renames. The two
              // look the same from here; only the emitted SOURCE tells them apart (`bench diff`
              // publishes that field, `bench regression` does not).
              //
              // So "N rows win under this family" bounds nothing: a family can win zero winners and
              // still be the only route to a source, and a family can win five and have introduced
              // three. Price a family by ABLATING it and re-running the rows
              // (LIVEBASE_BLOCK_GATES carries the recipe); a zero census is not a death certificate,
              // and a nonzero one is not a mechanism.
              // THE SEAM FIX IS BOOKED AND NOT BUILT: keep the losing routes on the surviving
              // candidate (`variations` plus an `alsoReachedBy`) and a census by mechanism
              // becomes one. It is not free — every consumer that reads `variations` as the derivation
              // would have to say which it means, and the published `winnerVariations` must not
              // change — so build it when a round needs the census, not before. Until then the only
              // sound census is an ablation.
              const dup = seen.get(draft);
              if (dup !== undefined) {
                // The same TEXT, reached twice. `matchOnly` is a property of the DERIVATION and the
                // published artifact is the text, so a spelling some sound route also produces is a
                // proven one however the first route reached it — clear the flag rather than keeping
                // whichever route the enumeration happened to walk first.
                if (sp.matchOnly === undefined) {
                  delete dup.matchOnly;
                  delete dup.signedUnsignedCompare;
                }
                if (!discardsPassedResult) {
                  delete dup.discardsPassedResult;
                }
                if (!guessesParamWidth) {
                  delete dup.guessesParamWidth;
                }
                if (!liftSetting.keepStores) {
                  delete dup.farStoreCast;
                }
                continue;
              }
              const variations: readonly Variation[] = [
                cand.variation,
                ...settingLiftVariations,
                ...s.variations,
                ...sp.variations,
                ...symbolSetting.variations,
              ];
              // `respell`, `respellEach` and the hoist roster ask `offeredOn` before a pass runs; this
              // asks it of the whole name, so a mint site that skips the question is an enumeration
              // error and the drawer's target line stays what enumeration does.
              if (!offeredOn(target, variations)) {
                throw new Error(`'${variations.join('/')}' is withheld on ${target.compiler} but was enumerated`);
              }
              const made: Candidate = {
                variations,
                source,
                preference: symbolIndex,
                ...(sp.symbolRefs ? { symbolRefs: sp.symbolRefs } : {}),
                ...(sp.deviceVolatile ? { deviceVolatile: sp.deviceVolatile } : {}),
                ...(sp.matchOnly ? { matchOnly: true as const } : {}),
                ...(sp.signedUnsignedCompare ? { signedUnsignedCompare: true as const } : {}),
                ...(discardsPassedResult ? { discardsPassedResult: true as const } : {}),
                ...(guessesParamWidth ? { guessesParamWidth: true as const } : {}),
                ...(liftSetting.keepStores ? { farStoreCast: true as const } : {}),
              };
              seen.set(draft, made);
              out.push(made);
            }
          }
        }
        opts.onStructureFactsShared?.(factsMemo.hits);
      }
    }
  }
  // Every tree the fan produced was refused by the backend. Each refusal on its own is a dropped
  // candidate; all of them together is the row, and it stays LOUD — the alternative is a caller
  // ranking an empty list and reporting no match for a function nothing ever tried to spell.
  if (out.length === 0 && heldPinDecline !== undefined) {
    throw heldPinDecline;
  }
  if (out.length === 0) {
    throw new NoSpellableCandidateError(
      `no spellable candidate for '${name}': ${firstLine(lastEmitError ?? 'no candidate produced')}`,
      { cause: lastEmitError },
    );
  }
  return out;
}

/** Score each candidate with the injected `scoreFn` and rank by score (lowest first). A candidate
 *  whose `scoreFn` throws — e.g. its C failed to compile — is SKIPPED so it cannot sink a sibling
 *  that compiles and matches; only if EVERY candidate fails is the failure surfaced. Synchronous:
 *  the scorer must be sync (the cli/Node objdiff path). An async driver scores on its own schedule
 *  and then ranks through here against its memoized outcomes (the pooled CLI driver, the webapp).
 *
 *  A STILLBORN fan (stillborn.ts) is not compiled to the end: `scoreFn` is called for the default
 *  candidate and the probes, and the rest ride on the thrown error as `notCompiled`. A `scoreFn`
 *  that wants the rule to read its refusals throws `CompilerRejection`; any other throw ranks the
 *  whole fan. */
export function rankBy<S extends { score: number; rows?: number }>(
  candidates: Candidate[],
  symbol: string,
  scoreFn: (source: string, symbol: string, candidate: Candidate) => S,
): RankedResult<S> {
  const outcomes = new Map<number, { score: S } | { thrown: unknown }>();
  const outcomeAt = (i: number): { score: S } | { thrown: unknown } => {
    let outcome = outcomes.get(i);
    if (outcome === undefined) {
      try {
        outcome = { score: scoreFn(candidates[i].source, symbol, candidates[i]) };
      } catch (e) {
        outcome = { thrown: e };
      }
      outcomes.set(i, outcome);
    }
    return outcome;
  };
  const stillborn = stillbornVerdict(candidates, (i) => {
    const outcome = outcomeAt(i);
    return 'score' in outcome ? 'compiled' : outcome;
  });
  if (stillborn !== null) {
    const thrownAt = (i: number): unknown => {
      const outcome = outcomeAt(i);
      if ('score' in outcome) {
        throw new Error(`internal: a stillborn fan holds a candidate that scored (${i})`);
      }
      return outcome.thrown;
    };
    throw new NoScorableCandidateError(
      `no scorable candidate for '${symbol}': ${stillbornNote(stillborn, candidates.length)}\n` +
        `The default candidate's compile: ${fullMessage(thrownAt(0))}`,
      stillborn.compiled.map((i) => ({ variations: candidates[i].variations, error: firstLine(thrownAt(i)) })),
      [],
      stillborn.notCompiled.map((i) => ({ variations: candidates[i].variations, source: candidates[i].source })),
      { cause: thrownAt(0) },
    );
  }
  const results: (Scored<S> & { order: number })[] = [];
  const dropped: DroppedCandidate[] = []; // candidates that failed to build; only fatal if ALL do
  const withheld: WithheldCandidate[] = []; // candidates that built but did not earn publication
  let lastScoreErr: unknown = null;
  candidates.forEach((c, order) => {
    const outcome = outcomeAt(order);
    if ('thrown' in outcome) {
      lastScoreErr = outcome.thrown;
      dropped.push({ variations: c.variations, error: firstLine(outcome.thrown) });
      return;
    }
    const { score } = outcome;
    const why = withheldReason(c, score);
    if (why !== null) {
      withheld.push({
        variations: c.variations,
        score: score.score,
        ...(score.rows === undefined ? {} : { rows: score.rows }),
        why,
      });
      return;
    }
    results.push({ ...c, order, score });
  });
  if (results.length === 0) {
    // Naming the withheld count matters here: "no scorable candidate" with a null cause reads as a
    // scorer failure, and a list that was entirely proof-gated is a different thing entirely.
    // NOT `firstLine`: a compile failure puts the COMMAND on line one and the compiler's own
    // complaint after it, so summarising to one line published the thing the reader already knows
    // and dropped the only sentence that says what went wrong. The per-candidate `dropped` list
    // above stays one line each — it is a roster, not a diagnosis.
    const why =
      lastScoreErr !== null ? fullMessage(lastScoreErr) : `${withheld.length} candidate(s) withheld, none scored`;
    throw new NoScorableCandidateError(`no scorable candidate for '${symbol}': ${why}`, dropped, withheld, [], {
      cause: lastScoreErr,
    });
  }
  results.sort(compareScored);
  return { winner: results[0], candidates: results.map(({ order: _order, ...c }) => c), dropped, withheld };
}

/** The sentence a stillborn fan's error OPENS on: how much of the fan was never compiled, on what
 *  evidence, and the errors each half's compiled candidates kept. The DEFAULT candidate's own
 *  diagnostic — the spelling the rule is anchored on, rather than whichever was refused last —
 *  follows it, so that a printer bounding a long diagnostic keeps the verdict. */
function stillbornNote(stillborn: Stillborn, fan: number): string {
  const tally = new Map<string, number>();
  for (const m of stillborn.messages) {
    tally.set(m, (tally.get(m) ?? 0) + 1);
  }
  const shared = [...tally].map(([m, n]) => `  ${m}${n > 1 ? ` (x${n})` : ''}`).join('\n');
  return (
    `${stillborn.notCompiled.length} of ${fan} candidates were NOT COMPILED: in each signedness half, the default ` +
    `candidate and one probe per variation (${stillborn.compiled.length} compiled) were all rejected, every probe ` +
    `keeping one of its default's errors:\n${shared}`
  );
}

/** THE candidate ordering — score, then semantics, then preference, then readability, then enumeration
 *  order. Exported because it is asked outside `rankBy` too — the benchmark's sweep driver and
 *  fan runner order what they read back — and a second copy would let the same input produce two
 *  different winners.
 *
 *  SCORE dominates absolutely: the differ is the fitness function, and a tie means the variation
 *  that separates these two candidates did not change the bytes — so everything below only chooses what
 *  the READER sees, and can never cost a match.
 *
 *  A DISCARDED PASSED RESULT next (`Candidate.discardsPassedResult`): equal bytes refute neither
 *  reading, so the one that drops a value the callee may read wins only where it scores strictly
 *  better. A GUESSED PARAMETER WIDTH (`Candidate.guessesParamWidth`) likewise: a narrow declaration
 *  no prototype supplied changes its callers' bytes, which no score here reads.
 *
 *  PREFERENCE next: a named symbol-map spelling beats its `/raw-globals` sibling at equal bytes.
 *
 *  DEVICE VOLATILITY next: at equal bytes, the spelling that qualifies a DEVICE REGISTER
 *  (`capabilities.deviceRegisters`) is the one to publish. A dropped `volatile` on an MMIO cell is
 *  a real bug in the C that only this compiler at these flags hides — the differ cannot referee
 *  it, because the compiler was not exploiting the non-volatility on this input. Gated on the
 *  window rather than counting the word, because outside it the qualifier is a claim about
 *  ordinary memory that the asm does not support — over the bench, counting the word
 *  alone decides twelve rows and only two of them touch a device address. A declared term rather
 *  than an enumeration order, which an unrelated variation's candidates can slide between.
 *
 *  IT IS A PREFERENCE, AND EVERY NEW MINTER INHERITS IT. `deviceVolatileClaims` only ever ADDS a
 *  claim, so any variation that qualifies a device access wins its own tie by construction: when
 *  `/vol-store` joined the roster, six rows changed their published `winnerVariations` and `source`
 *  with no score and no outcome moving. That is a judgement about the source rather than a
 *  measurement of it — the differ never refereed those six — and it is the same judgement this
 *  term was declared to make, taken on the same evidence. What it must never do is change WHICH
 *  candidates exist; that stays an admission question, one variation at a time. The CAST COUNT
 *  below does the same for `/narrow-decl`, which drops one cast per local it narrows and so wins
 *  every tie against the candidate it is derived onto.
 *
 *  A FAR STORE SPELLED THROUGH A CAST (`Candidate.farStoreCast`) next: where `/far-cast` ties the
 *  member spelling, the compiler built the member's object too, and the member names the field. Its
 *  `(u8 *)` base is no scalar cast and its line count is no higher, so neither term below would
 *  prefer the member on its own.
 *
 *  CAST COUNT next, and only WITHIN a preference. A wrong signedness pin is what manufactures casts —
 *  the C backend has to cast a shift operand back to the signedness the machine op needs, so
 *  pinning `u32` on a genuinely-signed parameter buys `s32 f(u32 a0) { return (s32)a0 >> a1; }`
 *  for the same bytes as `s32 f(s32 a0) { return a0 >> a1; }`. Before the backend synthesized that
 *  cast the wrong pin simply lost on score; now it ties, and enumeration order alone would
 *  silently install the noisier spelling.
 *
 *  LINE COUNT next, the other half of the same job: two spellings can tie on score AND on casts
 *  and still differ by a whole control-flow shape — a `/defsite`-anchored `v0 = 0; if (c) v0 = 1;`
 *  against the braced `if/else` its sibling emits. Counted the way the report counts it
 *  (apps/benchmark/src/eval/quality.ts `lines`), for the same reason `castCount` is: ranking must
 *  not optimize for something the published metric measures differently.
 *
 *  THE SHAPE HABITS next (shape-habits.ts `shapeHabitCount`): an `else` after a return, a merged
 *  local that is only returned and a `do`/`while` a reader writes as `for`, which the shape
 *  readings remove, and a shift idiom, which no reading removes (it prefers a candidate another
 *  variation spelled without the shifts). The readability report counts each the same way. Last
 *  of the text terms, so it decides only between two spellings that tie on everything above, the
 *  line count included.
 *
 *  ALL FOUR COUNT THE PUBLISHED TEXT, after the readability polish (l3/polish/), for the same
 *  reason again: the report counts that text. A tie-break runs only among equal scores, so it moves
 *  no score; what it picks is the text the reader gets.
 *
 *  ENUMERATION ORDER last, which makes this a strict total order (indices are unique) and the
 *  result deterministic. Spelled explicitly rather than leaning on Array#sort's stability, which
 *  would make each preference an accident of two unrelated decisions.
 *
 *  WHAT NO TERM HERE WEIGHS: a comparison's rendered SIGNEDNESS. It needs none: every tree a
 *  source is emitted from is judged for an unsigned compare that renders signed
 *  (`Candidate.signedUnsignedCompare`), whichever variation spelled it so, and such a source is
 *  `matchOnly` — on a nonmatch it is withheld before this comparator sees it, whatever it scores,
 *  and on a match both spellings are the program. */
export function compareScored<S extends { score: number }>(
  a: Candidate & { score: S; order: number },
  b: Candidate & { score: S; order: number },
): number {
  return (
    a.score.score - b.score.score ||
    (a.discardsPassedResult ? 1 : 0) - (b.discardsPassedResult ? 1 : 0) ||
    (a.guessesParamWidth ? 1 : 0) - (b.guessesParamWidth ? 1 : 0) ||
    a.preference - b.preference ||
    (b.deviceVolatile ?? 0) - (a.deviceVolatile ?? 0) ||
    (a.farStoreCast ? 1 : 0) - (b.farStoreCast ? 1 : 0) ||
    gotoCount(a.source) - gotoCount(b.source) ||
    castCount(a.source) - castCount(b.source) ||
    lineCount(a.source) - lineCount(b.source) ||
    shapeHabitCount(a.source) - shapeHabitCount(b.source) ||
    a.order - b.order
  );
}

/** `goto` statements in a candidate's rendered source — the readability tie-break above, asked
 *  before the casts. Each goto asmlift writes (l3/ast.ts: a jump to a case label of the switch it
 *  sits in, or to the `break;` that ends its arm) is a ranked spelling against a goto-free one —
 *  copies (`/case-goto`) or a flag (`/case-end-goto`) — and where the two score alike the goto-free
 *  one is published: a goto is the narrow exception the differ has to earn, never a tie's winner.
 *  Deterministic, and total on any string. */
export function gotoCount(source: string): number {
  return source.match(/\bgoto [A-Za-z_]\w*;/g)?.length ?? 0;
}

/** Non-blank lines in a candidate's rendered source — the compactness tie-break above, counted
 *  exactly as `quality.ts` counts `lines`, and the one count the default's return-tail reading is
 *  bounded by (pipeline.ts `sourceLineCount`). Deterministic, and total on any string. */
const lineCount = sourceLineCount;

/** Scalar casts in a candidate's rendered source — the readability tie-break above.
 *
 *  A WITHIN-PREFERENCE tie-break over two spellings of ONE function, and deliberately NARROWER than
 *  the published readability metric (apps/benchmark/src/eval/quality.ts `casts`): it counts the
 *  decomp SCALAR typedef vocabulary only — `(u8)` … `(s32)` — so a pointer, struct or C-keyword
 *  cast is not read as noise, those being structural spellings a candidate does not choose.
 *
 *  ONE exemption, the `&` form: `(u32)&gSym` / `(s32)&gSym` is the CORRECT source spelling of
 *  integer arithmetic on a link-time address, which decomp projects write themselves, and
 *  counting it would penalize precisely the named spelling this ranking is supposed to prefer.
 *
 *  NOT a second copy of the published metric, and it must not be read as one: that one counts a
 *  wider vocabulary and exempts more, so a number here is not comparable to a number there. What
 *  the two share is only the direction — fewer casts reads better.
 *
 *  Deterministic, and total on any string. */
function castCount(source: string): number {
  const all = source.match(/\((?:u|s)(?:8|16|32)\)/g)?.length ?? 0;
  const addr = source.match(/\((?:u|s)32\)\s*&/g)?.length ?? 0;
  return all - addr;
}

/** First line of whatever a variation, a backend or the scorer threw — the compiler's own diagnostic,
 *  not a stack. TOTAL on any value, including a non-Error throw, so no caller has to re-spell the
 *  `instanceof` test; a caller wanting a word for "nothing was thrown" supplies it at the call. */
function firstLine(e: unknown): string {
  return e instanceof Error ? e.message.split('\n')[0] : String(e);
}

function fullMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
