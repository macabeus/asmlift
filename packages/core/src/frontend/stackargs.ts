/** THE OUTGOING STACK-ARGUMENT ANALYSIS, over digested slot events rather than instructions.
 *
 *  NOTHING HERE DECODES. The frontend hands over, per basic block, the sequence of whole-word
 *  frame-slot accesses and calls it found, each call already carrying the block its callee's
 *  DECLARATION asks for; every mnemonic, addressing mode and prototype question is answered before
 *  the input is built. That split is what makes the fixpoint below testable on its own — it is the
 *  part most likely to be wrong, and a table of events is a fixture, where a table of Thumb is a
 *  second decoder.
 *
 *  The call token `C` is opaque: the analysis only ever uses it as a map key, so the frontend can
 *  key by its own instruction object and a test by a string.
 */

/** One event the analysis reads, in block order. A load and a store are the only frame accesses
 *  that matter — a sub-word or register-offset access is not a slot, and one anywhere turns the
 *  whole word-slot model off at the same gate this analysis's `blocker` feeds, so no access that
 *  could alias a licensed word is ever silently missing from the events. */
export type StackArgsEvent<C> = StackArgsSlot | StackArgsCall<C> | StackArgsEscape | StackArgsIndexedRead;

/** A whole-word access to a reserved frame slot at `off`, which must lie inside `[0, localArea)`. */
export interface StackArgsSlot {
  readonly kind: 'store' | 'load';
  readonly off: number;
}

/** A frame address `sp + off` LEAVING this function — in an argument register at a call, or stored
 *  to memory a device or another function reads. Its receiver may read the frame from `off` up, so
 *  a word there that this function stored and never reloads has been read, by the receiver.
 *
 *  Emitted only under `compilerBehaviors.escapedFrameAddressNamesALocal`: that premise is what
 *  makes the words from `off` up a local's rather than an argument area's. It ends only what is
 *  pending WHERE it fires, never a word staged after it, and the field says why that is the safe
 *  reading of a whole-function layout fact (a block copy's base escapes too). */
export interface StackArgsEscape {
  readonly kind: 'escape';
  readonly off: number;
}

/** A LOAD THROUGH A RUNTIME INDEX into the frame based at `sp + off` — `lsl r0, r4, #2 / add r0,
 *  r0, sp / ldr r0, [r0]`, agbcc's `a[i]` — which reads some word from `off` up, and this function
 *  cannot say which. Like an escape it ends the stores pending from `off` up, but only beneath its
 *  ceiling (`below`).
 *
 *  `off` is the base before the index is added, the object's start or inside it where the source
 *  indexes the object it names (`corpus/agbcc-indexed.s`). A pointer formed below its array (`u32 *p
 *  = a - 1`, the 1-based table idiom) bases the read beneath the object, at a word an outgoing
 *  argument may own, and nothing in the read says so. So it is emitted only under both
 *  `escapedFrameAddressNamesALocal` and `stagedStackWordReachesOnlyItsCall` (`target.ts` states the
 *  second and its residue), and a word a later call stages at or above the ceiling stays pending at
 *  that call. Whether the read also BOUNDS THE AREA, as a load does, is `loadedWordBound`'s question.
 *
 *  Unlike an escape it needs no re-proof of the lifted IR (`escapesReliedOn`): it rests on the order
 *  of the asm's own stores, reads and calls, which the lift does not decide again. */
export interface StackArgsIndexedRead {
  readonly kind: 'indexed-read';
  readonly off: number;
  /** The read ends and clears only the words beneath this offset: a call whose stack words
   *  nothing states exactly may follow it, and states no word at or above this one (`target.ts` `stagedStackWordReachesOnlyItsCall`).
   *  Absent, no such call follows it. */
  readonly below?: number;
}

/** A call, and what its callee's DECLARATION says it takes on the stack. `declared` is the block
 *  `[0, 4*(n - argRegs))` as an ascending offset list, or null when nothing declares this call —
 *  an indirect call, a callee with no prototype, or one whose arity fits in registers. The code
 *  alone cannot say where a null declaration's block ENDS, so such a call is handed a stack word
 *  only where its callee's body says where it starts (`bodyReads`); otherwise it lifts only when
 *  `loadedWordBound` clears every word that could open one. */
export interface StackArgsCall<C> {
  readonly kind: 'call';
  /** The frontend's own handle for this call — the key of `OutgoingArgs.blocks`. */
  readonly call: C;
  /** The callee's name, for the refusal messages. `?` where the frontend has none. */
  readonly callee: string;
  readonly declared: readonly number[] | null;
  /** The parameters the declaration lists, for the refusal messages — fewer than its words when a
   *  64-bit parameter takes two or a hidden struct-return pointer takes one. Absent, one per word. */
  readonly params?: number;
  /** Where nothing declares the call: one past the highest word of its incoming stack area the
   *  callee's own body is proven to load (frontend/callee-body.ts `CalleeStackWords`), a LOWER bound
   *  on its stack words — asked, since it may lift the callee, only where [sp,#0] is stored and never
   *  loaded (`analyzeOutgoingArgs`). Absent, or answering 0 or nothing, the body proves nothing. */
  readonly bodyReads?: () => number | undefined;
  /** Where nothing declares the call: the incoming stack words its callee's body reads with NONE
   *  past them (frontend/callee-body.ts `CalleeStackWordsExact`), asked where `bodyReads` is. Handed
   *  only where a word staged for a call reaches no other call (`target.ts`
   *  `stagedStackWordReachesOnlyItsCall`): "AN EXACT BODY" below. */
  readonly bodyReadsExact?: () => number | undefined;
}

/** One basic block's events. Where control goes afterwards is read out of `preds`, so a block is
 *  nothing but its slot-level events. */
export interface StackArgsBlock<C> {
  readonly events: readonly StackArgsEvent<C>[];
}

export interface StackArgsInput<C> {
  /** Every block, live or not, indexed as `preds` and `live` index them. */
  readonly blocks: readonly StackArgsBlock<C>[];
  readonly preds: readonly (readonly number[])[];
  /** The entry-reachable blocks. Dead blocks are still passed so a call in one is still SEEN —
   *  it stages nothing, so it refuses, which is the verdict that does not depend on deciding
   *  whether the block runs. */
  readonly live: ReadonlySet<number>;
  /** The frame this function reserved for itself, in bytes. 0 disables every slot. */
  readonly localArea: number;
  /** How many arguments the ABI passes in registers — where the stack block starts counting. */
  readonly argRegs: number;
  /** The frontend's verdict that the whole frame is one addressable object handed to a callee. */
  readonly capturedWholeFrame: boolean;
  /** The lowest frame word this function loads where its compiler loads no word of the outgoing
   *  area, before a call or after (`target.ts` `outgoingAreaNeverLoadedFrom`, the strong form of
   *  `localsAboveOutgoingArea`, 0 on agbcc): `loadedWordBound` over these blocks, which the frontend
   *  computes once and hands the frame-object audit too. Every word at or above it is a local's.
   *  `Infinity` where the compiler claims no such offset. */
  readonly loadedWordBound: number;
  /** Whether this function forms a frame address anywhere (`mov rD, sp`, `add rD, sp, #k`, an index
   *  added to sp): a pointer that may reach beneath the word it was formed at, whatever the events
   *  say ("AN EXACT BODY"). Absent, it forms none. */
  readonly addressesFrame?: boolean;
}

/** What this function's calls do with the BOTTOM of its frame — the outgoing stack-argument area
 *  agbcc's ACCUMULATE_OUTGOING_ARGS reserves there for arguments 5+ of the calls it makes. */
export interface OutgoingArgs<C> {
  /** Why no call here may be consumed, or null. The frontend returns it as its slot-model blocker,
   *  so a function whose area cannot be licensed declines at its first `[sp,#k]` access instead of
   *  lifting. */
  blocker: string | null;
  /** Per call, the frame offsets that call's stack arguments occupy — ascending and contiguous
   *  from zero. A call absent from the map passes everything in registers. */
  blocks: ReadonlyMap<C, readonly number[]>;
  /** The largest licensed block's extent. `[0, area)` is storage this function owns and does NOT
   *  declare, so it is where `LiveInModel.declaredLocals` starts. */
  area: number;
  /** Per call licensed a block past the incoming stack words its callee's body reads ("AN EXACT
   *  BODY"), how many of them the body reads: the words past those are passed and read by no one.
   *  Absent where no call was. */
  passedUnread?: ReadonlyMap<C, number>;
}

const isCallEvent = <C>(ev: StackArgsEvent<C>): ev is StackArgsCall<C> => ev.kind === 'call';
const isSlotEvent = <C>(ev: StackArgsEvent<C>): ev is StackArgsSlot => ev.kind === 'store' || ev.kind === 'load';
/** An event that hands the words from its offset up to a reader this analysis cannot see by
 *  offset: an escaped address's receiver, or this function's own load through a runtime index. */
const readsFromUp = <C>(ev: StackArgsEvent<C>): ev is StackArgsEscape | StackArgsIndexedRead =>
  ev.kind === 'escape' || ev.kind === 'indexed-read';

/** THE LOWEST FRAME WORD THIS FUNCTION LOADS AT OR ABOVE `from`, or `Infinity` when it loads none
 *  or nothing states `from`. The Thumb frontend calls it once per lift and hands the number to both
 *  readers: `analyzeOutgoingArgs` and the frame-object audit (`FrameObjectAudit.loadedWords`).
 *  Under `outgoingAreaNeverLoadedFrom` the caller never reads a word of its outgoing area from that
 *  offset up — not after a call, where the callee may have assigned to it, and not before one
 *  either: the area holds only what the caller staged for a callee, every argument that contains a
 *  call is computed before any word is staged, and nothing is saved there around a nested call
 *  (agbcc-restage.s pins all three). So a word it loads is a local; and since the area is one
 *  region at the frame bottom that every call shares, every word at or above the bound is proven
 *  not to be an argument.
 *
 *  Only a load in a live block counts: a load that cannot run proves nothing. An ESCAPE does not
 *  count: its receiver MAY read the words, and a bound is a proof, which a read that may not happen
 *  cannot supply.
 *
 *  A LOAD THROUGH A RUNTIME INDEX (`indexed-read`) LOWERS IT TO ITS BASE ONLY WHERE NO WORD IT
 *  WOULD CLEAR IS A STAGED ONE, since its base proves no local: `u32 *p = a - 1` bases `p[i]` at
 *  [sp,#0] for an `a` at [sp,#4], where a K&R call's fifth argument is staged (`below*`). The proof
 *  is the store order (`target.ts` `stagedStackWordReachesOnlyItsCall`): a store that reaches, with
 *  no call on the way, a read based at or beneath its word and ceiled above it is no call's highest
 *  staged word, and staged words are contiguous from the area's start. So the bound steps down to a
 *  read's base where EVERY store between that base and the bound so far reaches such a read — an
 *  array filled, read through an index on some loop trips, then a call — and stops at the first
 *  base where one does not. */
export function loadedWordBound<C>(
  blocks: readonly StackArgsBlock<C>[],
  preds: readonly (readonly number[])[],
  live: ReadonlySet<number>,
  from: number | undefined,
): number {
  if (from === undefined) {
    return Infinity;
  }
  let bound = Infinity;
  const bases = new Set<number>();
  for (const b of live) {
    for (const ev of blocks[b].events) {
      if (ev.kind === 'load' && ev.off >= from) {
        bound = Math.min(bound, ev.off);
      } else if (ev.kind === 'indexed-read' && ev.off >= from) {
        bases.add(ev.off);
      }
    }
  }
  const succs = blocks.map((): number[] => []);
  for (const b of live) {
    for (const q of preds[b] ?? []) {
      if (live.has(q)) {
        succs[q].push(b);
      }
    }
  }
  // does the event after (b, i) reach, with no call on the way, a read through an index based at
  // or beneath `word`?
  const readBackFrom = (b0: number, i0: number, word: number): boolean => {
    const seen = new Set<number>();
    const work: Array<[number, number]> = [[b0, i0 + 1]];
    while (work.length > 0) {
      const [b, i] = work.pop()!;
      const evs = blocks[b].events;
      let ended = false;
      for (let k = i; k < evs.length && !ended; k++) {
        const ev = evs[k];
        if (ev.kind === 'indexed-read' && ev.off <= word && word < (ev.below ?? Infinity)) {
          return true;
        }
        ended = isCallEvent(ev);
      }
      if (!ended) {
        for (const q of succs[b]) {
          if (!seen.has(q)) {
            seen.add(q);
            work.push([q, 0]);
          }
        }
      }
    }
    return false;
  };
  for (const base of [...bases].sort((x, y) => y - x)) {
    if (base >= bound) {
      continue;
    }
    const everyStoreReadBack = [...live].every((b) =>
      blocks[b].events.every(
        (ev, i) => ev.kind !== 'store' || ev.off < base || ev.off >= bound || readBackFrom(b, i, ev.off),
      ),
    );
    if (!everyStoreReadBack) {
      break;
    }
    bound = base;
  }
  return bound;
}

// THE OUTGOING STACK-ARGUMENT AREA, AND WHO MAY CONSUME IT.
//
// agbcc's ACCUMULATE_OUTGOING_ARGS reserves the BOTTOM of the frame for arguments 5+ of the calls
// this function makes: `add sp,sp,#-8` … `str r2,[sp]` / `str r3,[sp,#4]` … `bl callee`. Those
// offsets are inside the frame and nothing this function does ever reloads them. "Inside my
// frame" does not mean "private": the area belongs to the CALLEE, which may even assign to a
// stack parameter. Model those words as locals and they are dead defs that DCE deletes — the
// arguments vanish from the call with no diagnostic. Ground truth: sa3's
// CreateEntity_Platform_0_0 (platform.c:734) forwards SIX arguments and came out as
// `CreateEntity_Platform(0, 0, a0, (u16)a1)`.
//
// TWO INDEPENDENT WITNESSES MUST AGREE for a call to CONSUME words — the licence:
//   * the DECLARATION says how many words a call takes. AAPCS lays arguments 5..n at [sp,#0]
//     upward, one word each, so the block is `[0, 4*(n - |argRegs|))`, contiguous from zero.
//   * the CODE says which words are staged for it — the offsets stored and not yet reloaded when
//     the `bl` executes.
// Equal ⇒ consume. Anything else ⇒ decline, naming what was seen.
//
// WHY NEITHER WITNESS IS ENOUGH ALONE. A declared parameter list is a LOWER bound on the words a
// call pushes:
//
//   * a parameter may occupy more than one word (`double`, `long long`, a struct by value),
//   * a variadic callee's list is a prefix — `sprintf` truthfully declares two and is handed six,
//   * a large struct return adds a hidden pointer argument that appears in no parameter list.
//
// A `SymbolSignature` records none of those, and neither does a COUNT. A typed `FnProto` list
// records only a `long long`, which the Thumb frontend refuses past the argument registers; a
// `double` or a by-value struct has no width there, so the list states no layout at all. An
// ARITY-ONLY acceptance therefore has all three holes: supplying a TRUE fact
// (`{ sprintf: { params: 2 } }`) turns a correct decline into `return sprintf(a0, a1)` with both
// stack arguments deleted. Under the rule here the four words `sprintf` is really handed are four
// offsets reaching the call that its declaration does not account for, the witnesses disagree, and the answer is the decline again. And the CODE
// alone cannot say where a block ENDS — a store never reloaded is an argument's signature, but
// so is a dead local, which is why reading the code alone never licenses a word (conditions (a)
// and (b) below, kept for every call no declaration covers).
//
// A THIRD WITNESS SAYS WHERE THE AREA ENDS, and it only ever clears words. Under a compiler that
// keeps one outgoing area below every local and never loads a word of it
// (`outgoingAreaNeverLoadedFrom`), a word this function LOADS is a local, and so is every word above it
// (`loadedWordBound`). Every refusal that reads the code — NOTHING EXTRA, (a) and (b) — then
// weighs only the words beneath the bound, so an undeclared call lifts once no word there could
// open an argument block, and takes no stack word. Hand-written asm that reads its own outgoing
// argument defeats it, and lifts with that argument dropped — a producer assumption of the same
// kind as CONTIGUITY below, which is why the premise is declared per compiler (`target.ts`
// `outgoingAreaNeverLoadedFrom`) and never inferred.
//
// THE TWO SIDES ARE CHECKED AGAINST DIFFERENT SETS, and the asymmetry is the point.
//   * NOTHING EXTRA is checked against the MAY set (stored and unreloaded on SOME path): the
//     weakest thing that could still be a word this call takes must be inside the block.
//   * NOTHING MISSING is checked against the MUST set (on EVERY path): a slot the callee reads
//     must have been written on every path that reaches the call, or the argument is whatever
//     the frame happened to hold. m2c renders that case as `ErrorExpr("Unable to find stack arg
//     0x0 in block")`; here it is a decline, and for the same reason — it is a GAP, and a gap
//     must never render as a plausible value.
//
// A SPILL LIVE ACROSS A LICENSED CALL sits in the may set and is not in the declared block — agbcc's
// commonest frame with an outgoing area. The declaration cannot excuse it; `loadedWordBound` can: a
// word this function loads is a local, so NOTHING EXTRA counts only the pending words beneath the
// bound. A declared block that reaches the bound contradicts it, and needs no check of its own:
// the block is contiguous words from zero, so it holds the bound's word, which this function loads
// — "this function also LOADS it" below refuses it if nothing earlier does.
// A spill with no load at or beneath it still refuses, and its decline names a STORE ("[sp,#k]
// also reaches the call unread") rather than the capability, so a gap histogram groups it under
// that message.
// The must set is an intersection over predecessors, which is exactly what a TAIL-MERGED call
// site needs: agbcc does tail-merge (`Task_BonusFlower_Spawn`, sa3 bonus_game_enemies, stores
// argument 5 in both predecessors with the `bl` in the join), and a one-armed store — the same
// shape with one predecessor not storing — is missing on a path and refuses.
//
// PATH-SENSITIVE, because the weaker forms have been wrong twice in the other direction:
// scanning per block let a LABEL decide accept versus refuse; scanning the flat listing let
// BLOCK ORDER decide, because a load in one arm of a branch cleared a store that reaches the
// call through the other arm — swap the arms, same CFG and same semantics, and the verdict
// flipped.
//
// A LICENSED CALL CONSUMES ITS BLOCK, which is what lets a function make several calls: the
// callee reads those words, so they stop being pending after it, exactly as a reload would end
// them. The deletion is driven by the DECLARATION (or the body's reads, below) alone, never by the
// licence, so the fixpoint cannot depend on its own outcome.
//
// THE CALLEE'S BODY STANDS IN FOR A MISSING DECLARATION, on one side only. A compiled callee loads
// incoming stack word k only as its argument |argRegs|+k, so a body proven to load word n-1
// (`bodyReads` n) takes at least n stack words — a LOWER bound, as a declaration is, and never an
// upper one: a parameter it does not load, or one it loads past the straight-line entry it was
// scanned over, is a word it takes all the same. The CODE closes the block from above: the call is
// licensed only where what reaches it staged, on every path (must) and on some path (may, beneath
// the loaded-word bound), is exactly `[0, 4n)` — by CONTIGUITY a conforming caller stores every
// argument word of a call, so a word past the body's reads that it does not stage is no argument.
// Anything else is the call it was before the witness existed: unlicensed, and refused by (a) or
// (b) wherever they refused it — so the witness only ever turns a decline into a lift, and only at
// a call [sp,#0] reached staged, which (b) refused.
/** THE BODY'S LICENCE, the one rule both ISAs that stage stack arguments decide by (this file's
 *  dataflow for Thumb, frontend/mips.ts `lowerJal` for O32 over its SSA reaching definitions): a
 *  call nothing declares, whose callee's body loads `n` incoming stack words, takes exactly those
 *  `n` where the words staged for it are exactly `[0, 4n)` from the start of the outgoing area —
 *  `may` the words that reach it pending on SOME path (beneath the loaded-word bound), and `must`
 *  whether a word reaches it pending on EVERY path. Pending means stored and not consumed since: a
 *  load, or an earlier call whose block held the word, ends it. Offsets are relative to the area's
 *  start (0 on agbcc, 16 on O32). */
export function bodyBlockAgrees(n: number, may: Iterable<number>, must: (off: number) => boolean): boolean {
  const staged = [...may].sort((x, y) => x - y);
  return n > 0 && staged.length === n && staged.every((o, i) => o === 4 * i && must(o));
}

// AN EXACT BODY LICENSES EVERY WORD STAGED FOR ITS CALL, read or not. Where the callee's body proves
// it reads incoming stack words `[0, n)` and NONE PAST THEM (`bodyReadsExact`, frontend/callee-body.ts
// `CalleeStackWordsExact`), a word staged past `n` is read by no one in the callee. The bytes cannot
// say whether the source passed it as an argument the callee ignores (agbcc never loads an unused
// stack parameter, so `g(x, gB, gC, 3, 1)` to a `g` that ignores its fifth stages the 1 and nothing
// reads it) or stored it to a local nothing reads, and they need not: both readings put the same word
// in the same place and nothing observes it, so passing it prints the behaviour of either. What must
// hold is that no OTHER reader takes it: a word this function loads, or that an escaped address or an
// indexed read can reach, refuses below as for any licensed word, and so does one no call's read
// words put in the outgoing area where the function forms a frame address; and no later call's
// argument is among the words the call ends. Thumb has that from its target's staging order
// (`stagedStackWordReachesOnlyItsCall`, the premise this dataflow runs under); O32
// (frontend/mips.ts `lowerJal`) states no such premise, and refuses instead wherever a later call
// that may read stack words meets a word an earlier call ended. So the call takes every word
// pending at it, `[0, 4m)` for some m at least `n` (and at least one: a call staged nothing takes
// nothing), contiguous from the area's start and stored on every path; the words past `n` print as
// trailing arguments.
// The call ends every pending word beneath the loaded-word bound, licensed or not, and that does not
// depend on the licence: by the premise, or O32's refusal, none of them is a later call's. Where the staged words
// are not such a block the call is unlicensed, and (a) and (b) refuse it as any other.
/** THE EXACT BODY'S LICENCE: the staged block `[0, 4m)`, `m >= max(n, 1)`, where the words reaching
 *  the call pending on some path (`may`) are exactly that block and each reaches it on every path
 *  (`must`), else undefined. Offsets are relative to the area's start. */
export function exactBodyBlock(n: number, may: Iterable<number>, must: (off: number) => boolean): number[] | undefined {
  const staged = [...may].sort((x, y) => x - y);
  return staged.length >= Math.max(n, 1) && staged.every((o, i) => o === 4 * i && must(o)) ? staged : undefined;
}

export function analyzeOutgoingArgs<C>({
  blocks: asmBlocks,
  preds,
  live,
  localArea,
  argRegs,
  capturedWholeFrame,
  loadedWordBound: bound,
  addressesFrame = false,
}: StackArgsInput<C>): OutgoingArgs<C> {
  const refuse = (blocker: string): OutgoingArgs<C> => ({ blocker, blocks: new Map(), area: 0 });
  // the block the callee's body proves it reads into, for an undeclared call (`bodyReads`), asked
  // only where [sp,#0] is stored and never loaded: every block a licence names starts there, and
  // a load of it puts the loaded-word bound at 0, so no word reaches any call beneath it. A fact of
  // the code, not of the dataflow, so the fixpoint below never decides which calls ask.
  const events = asmBlocks.flatMap((ab) => ab.events);
  const asksBodies =
    events.some((e) => e.kind === 'store' && e.off === 0) && !events.some((e) => e.kind === 'load' && e.off === 0);
  const bodyWords = new Map<StackArgsCall<C>, number[]>();
  const bodyBlock = (ev: StackArgsCall<C>): number[] => {
    if (ev.declared !== null || ev.bodyReads === undefined || !asksBodies) {
      return [];
    }
    if (!bodyWords.has(ev)) {
      bodyWords.set(
        ev,
        Array.from({ length: ev.bodyReads() ?? 0 }, (_, i) => 4 * i),
      );
    }
    return bodyWords.get(ev)!;
  };
  // the words the callee's body reads with none past them, asked where `bodyBlock` asks
  const exactWords = new Map<StackArgsCall<C>, number | undefined>();
  const exactOf = (ev: StackArgsCall<C>): number | undefined => {
    if (ev.declared !== null || ev.bodyReadsExact === undefined || !asksBodies) {
      return undefined;
    }
    if (!exactWords.has(ev)) {
      exactWords.set(ev, ev.bodyReadsExact());
    }
    return exactWords.get(ev);
  };
  // EVERY block, not the entry-reachable ones: a call in dead code stages nothing, so the
  // dataflow below never finds its block and it refuses — which is the verdict it had before
  // consumption existed. An unreachable `bl` is not evidence about the frame either way, and
  // the loud answer is the one that does not depend on deciding which. The message a reader gets
  // is the dataflow fact ("[sp,#0] is not stored on every path to the call"), not "this block is
  // dead", and deliberately so: which blocks run is the question being refused, not an answer.
  const calls = asmBlocks.flatMap((ab) => ab.events.filter(isCallEvent));
  // ONLY FOR A FUNCTION THAT CALLS. With no call there is no outgoing area to mistake a local
  // for, and a never-reloaded store is then an ordinary dead local — which PR #30 modelled and
  // which must keep working.
  if (calls.length === 0) {
    return { blocker: null, blocks: new Map(), area: 0 };
  }
  const say = (offs: readonly number[]) => offs.map((o) => `[sp,#${o}]`).join(', ');
  const sayAll = (offs: readonly number[]) => (offs.length === 0 ? 'none' : say(offs));
  const declaredAs = (ev: StackArgsCall<C>, offs: readonly number[]) => {
    const words = argRegs + offs.length;
    return ev.params === undefined || ev.params === words
      ? `${words} arguments`
      : `${ev.params} arguments in ${words} argument words`;
  };

  // THE ONE-WORD CAPTURED FRAME. `capturedWholeFrame` says the whole frame is an object whose
  // address has ESCAPED this function — handed to a callee, or published to memory; the frontend
  // that computes it owns which escapes qualify. A declared fifth argument says [sp,#0] is a
  // DIFFERENT callee's argument slot. Two contradictory claims about the same word, and nothing
  // here can decide which to believe, so the honest answer is the decline it has always been.
  // This is the flow-INSENSITIVE reading of an escape, sound only at one word; the `escape` event
  // is the per-program-point reading of the same escapes at any frame size, and its contradiction
  // with a declared block is the "ESCAPED ADDRESS AT OR BELOW A LICENSED WORD" refusal below.
  if (capturedWholeFrame) {
    for (const ev of calls) {
      const offs = ev.declared;
      if (offs !== null) {
        return refuse(
          `callee \`${ev.callee}\` is declared with ${declaredAs(ev, offs)}, so [sp,#0] is its outgoing stack argument — ` +
            'but this one-word frame is an object whose address escapes the function, and the two name the same word',
        );
      }
    }
    // Conditions (a) and (b) hunt for an argument block; every block starts at [sp,#0]; and a
    // one-word frame that is entirely an addressable local has no room for one. So here they can
    // only fire as FALSE ALARMS — which is what they did, declining the three address-taken
    // synthetic rows on a store never reloaded for the ordinary reason, that the CALLEE reads it
    // through the pointer.
    return { blocker: null, blocks: new Map(), area: 0 };
  }

  const succs = asmBlocks.map((): number[] => []);
  for (const b of live) {
    for (const q of preds[b]) {
      if (live.has(q)) {
        succs[q].push(b);
      }
    }
  }
  // Every word at or above this is a proven local, so it is no call's argument. The three
  // code-reading refusals below — the licence's NOTHING EXTRA, (a) and (b) — each hunt for a word
  // that could be one, so the words they weigh are cut to those beneath the bound once, where
  // they are collected (`mayAt`, `storedAnywhere`), and none of them repeats the test.
  const belowBound = (s: Iterable<number>): Set<number> => new Set([...s].filter((o) => o < bound));

  const everySlot: number[] = [];
  for (let o = 0; o + 4 <= localArea; o += 4) {
    everySlot.push(o);
  }

  // The forward dataflow, three sets per block. `may`/`must` are the pending stores (stored and
  // not yet reloaded) on SOME / EVERY path; `stored` is every offset written on some path, which
  // a reload does NOT remove — the callee would still read what the store put there, and it is
  // what the contiguity filter asks. `must` is a meet-over-all-paths intersection, so it starts
  // at every slot and shrinks (the entry block starts EMPTY: control arrives there from outside
  // the function, storing nothing, whatever back edge also targets it).
  //
  // AND YES, `must` DUPLICATES THE SSA BUILDER'S REACHING-DEF QUERY, which is the same
  // meet-over-all-paths question and already answers it for the `ldr` arm. The duplication is
  // FORCED, not an oversight: the frontend must know `slotsOk` — whose answer is this analysis's
  // `blocker` — BEFORE it fills a single block, and the SSA builder has no defs until the fill
  // runs. Folding this into an `ssa.hasReachingDef` call makes the frontend ask a question whose
  // answer depends on the question, so the next reader who spots the redundancy should stop here.
  const mayOut = asmBlocks.map(() => new Set<number>());
  const mustOut = asmBlocks.map(() => new Set(everySlot));
  const storedOut = asmBlocks.map(() => new Set<number>());
  const mayAt = new Map<StackArgsCall<C>, Set<number>>();
  const mustAt = new Map<StackArgsCall<C>, Set<number>>();
  const storedAt = new Map<StackArgsCall<C>, Set<number>>();
  for (let changed = true; changed;) {
    changed = false;
    for (let b = 0; b < asmBlocks.length; b++) {
      if (!live.has(b)) {
        continue;
      }
      const livePreds = preds[b].filter((q) => live.has(q));
      const may = new Set<number>();
      const stored = new Set<number>();
      for (const q of livePreds) {
        for (const off of mayOut[q]) {
          may.add(off);
        }
        for (const off of storedOut[q]) {
          stored.add(off);
        }
      }
      const must = new Set(
        b === 0 || livePreds.length === 0 ? [] : everySlot.filter((o) => livePreds.every((q) => mustOut[q].has(o))),
      );
      for (const ev of asmBlocks[b].events) {
        if (isCallEvent(ev)) {
          mayAt.set(ev, belowBound(may));
          mustAt.set(ev, new Set(must));
          storedAt.set(ev, new Set(stored));
          // an exact body's call ends every word pending beneath the bound ("AN EXACT BODY")
          const ends = exactOf(ev) === undefined ? (ev.declared ?? bodyBlock(ev)) : everySlot.filter((o) => o < bound);
          for (const o of ends) {
            may.delete(o);
            must.delete(o);
          }
        } else if (ev.kind === 'store') {
          may.add(ev.off);
          must.add(ev.off);
          stored.add(ev.off);
        } else if (ev.kind === 'load') {
          may.delete(ev.off);
          must.delete(ev.off);
        } else {
          // the receiver of the escaped address reads what it was handed (an indexed load reads
          // what its base addresses), so those words stop being pending exactly as a reload would
          // end them
          const below = ev.kind === 'indexed-read' ? (ev.below ?? Infinity) : Infinity;
          for (const o of everySlot) {
            if (o >= ev.off && o < below) {
              may.delete(o);
              must.delete(o);
            }
          }
        }
      }
      const grow = (out: Array<Set<number>>, cur: Set<number>): void => {
        if (cur.size !== out[b].size || [...cur].some((o) => !out[b].has(o))) {
          out[b] = cur;
          changed = true;
        }
      };
      grow(mayOut, may);
      grow(mustOut, must);
      grow(storedOut, stored);
    }
  }

  // CONTIGUITY. An argument block is contiguous from zero, so a store at [sp,#4] can be argument
  // 6 of a call only if argument 5 at [sp,#0] is supplied on a path to that same call. A pending
  // store whose lower slots are nowhere supplied is provably not an argument block, and refusing
  // it is a false alarm — the exact false alarm that blocked the commonest real shape, a value
  // spilled at [sp,#4] and kept live across calls (kleod's ProcessInputAndUpdateEntities stores
  // its `sp4` local and calls m4aSongNumStart 80 lines later, with offset 0 never stored in the
  // whole function). The calibration: a conforming caller stores EVERY argument slot of a call it
  // makes, so "slot 0 unsupplied" rules out "slot 4 is an argument". Hand-written asm could skip
  // storing an argument the callee never reads; agbcc cannot (no interprocedural dead-argument
  // elimination). That is the producer assumption both code-reading conditions make.
  const prefixStored = (k: number, st: ReadonlySet<number>): boolean => {
    for (let j = 0; j < k; j += 4) {
      if (!st.has(j)) {
        return false;
      }
    }
    return true;
  };
  const asc = (s: Iterable<number>) => [...s].sort((x, y) => x - y);

  // THE LICENCE, call by call. Every declared block must match what the code staged for it,
  // exactly — and every refusal after this one then runs knowing which words are spoken for.
  const blocks = new Map<C, readonly number[]>();
  const passedUnread = new Map<C, number>();
  let area = 0;
  for (const ev of calls) {
    const offs = ev.declared;
    if (offs === null) {
      // the body's witness: licensed on exact agreement, else left to (a) and (b) as before
      const must = mustAt.get(ev) ?? new Set<number>();
      const exact = exactOf(ev);
      const body =
        exact === undefined ? bodyBlock(ev) : (exactBodyBlock(exact, mayAt.get(ev) ?? [], (o) => must.has(o)) ?? []);
      if (
        body.length > 0 &&
        (exact !== undefined || bodyBlockAgrees(body.length, mayAt.get(ev) ?? [], (o) => must.has(o)))
      ) {
        blocks.set(ev.call, body);
        area = Math.max(area, 4 * body.length);
        if (exact !== undefined && body.length > exact) {
          passedUnread.set(ev.call, exact);
        }
      }
      continue;
    }
    const may = mayAt.get(ev) ?? new Set<number>();
    const must = mustAt.get(ev) ?? new Set<number>();
    const missing = offs.filter((o) => !must.has(o));
    const extra = asc(may).filter((o) => !offs.includes(o));
    if (missing.length > 0 || extra.length > 0) {
      return refuse(
        `callee \`${ev.callee}\` is declared with ${declaredAs(ev, offs)}, so its outgoing stack-argument block is ${say(offs)} — but ` +
          (missing.length > 0
            ? `${say(missing)} is not stored on every path to the call`
            : `${say(extra)} also reaches the call unread, so the declaration does not account for every word staged here`),
      );
    }
    blocks.set(ev.call, offs);
    area = Math.max(area, 4 * offs.length);
  }

  const licensed = new Set<number>();
  for (const offs of blocks.values()) {
    for (const o of offs) {
      licensed.add(o);
    }
  }
  // An ESCAPED ADDRESS AT OR BELOW A LICENSED WORD — the one-word captured frame's contradiction,
  // at any frame size. The escape names the words from its offset up as an object's, a licensed
  // block names one of them as a callee's argument, and nothing here can decide which to believe.
  // Under agbcc the two never meet (an address-taken local sits ABOVE the outgoing area, and at
  // [sp,#0] only when no call takes a stack word), so a function that has both is not agbcc's
  // layout and declines.
  const escapes = [...live].flatMap((b) => asmBlocks[b].events.filter(readsFromUp));
  const lowestEscape = Math.min(Infinity, ...escapes.map((ev) => ev.off));
  const lowestHow = escapes.some((ev) => ev.kind === 'escape' && ev.off === lowestEscape)
    ? 'escapes this function'
    : 'is read through a runtime index';
  // what licensed an undeclared call's block, for the refusals below
  const licensedBy = (ev: StackArgsCall<C>, offs: readonly number[]): string => {
    const reads = passedUnread.get(ev.call);
    return reads === undefined
      ? `loads ${offs.length} incoming stack word${offs.length === 1 ? '' : 's'} in its body`
      : `is handed all ${offs.length} word${offs.length === 1 ? '' : 's'} staged for it (its body reads ${reads} incoming stack word${reads === 1 ? '' : 's'} and none past them)`;
  };
  for (const ev of calls) {
    const offs = blocks.get(ev.call) ?? [];
    const clash = offs.find((o) => o >= lowestEscape);
    if (clash !== undefined) {
      return refuse(
        `callee \`${ev.callee}\` ${ev.declared === null ? licensedBy(ev, offs) : `is declared with ${declaredAs(ev, offs)}`}, so [sp,#${clash}] is its outgoing stack argument — ` +
          `but the frame address [sp,#${lowestEscape}] ${lowestHow}, so the words from there up are an object's, and the two name the same word`,
      );
    }
  }
  // The two whole-function facts the next two refusals read: every offset live code stores, and
  // every offset live code loads back. A reload in dead code is not evidence that anything reads
  // the slot back, so it does not count.
  const reloaded = new Set<number>();
  const stores = new Set<number>();
  for (const b of live) {
    for (const ev of asmBlocks[b].events) {
      if (isSlotEvent(ev)) {
        (ev.kind === 'store' ? stores : reloaded).add(ev.off);
      }
    }
  }
  // …and a word an escaped address hands over is read by its receiver, which is a reload for (a):
  // its never being read back HERE is explained by who reads it THERE.
  //
  // WHOLE-FUNCTION, unlike the pending sets above: a store after the last escape, or on a path
  // that never escapes, is excused here too. That is sound because (a) is not what clears a word
  // for a call. A word that is some call's argument reaches that call pending, and the licence's
  // equality (a declared callee) or (b) (an undeclared one) refuses it there, per program point:
  // `qh5`'s fifth `h5` word, staged after its memcpy base escapes, is refused by (b). What this
  // widening lets through is a store that reaches no call pending with its lower slots supplied,
  // which by CONTIGUITY (above) no call takes as an argument.
  for (const o of everySlot) {
    if (o >= lowestEscape) {
      reloaded.add(o);
    }
  }
  const storedAnywhere = belowBound(stores);
  // A LICENSED WORD THIS FUNCTION ALSO LOADS. The area belongs to the CALLEE — which may assign
  // to a stack parameter — so after the `bl` the word holds whatever the callee left, and an
  // `ldr` off that offset reads a GAP. The dataflow above cannot catch it: the call consumes the
  // offset, so the load meets an empty pending set and clears nothing. Left alone, the ordinary
  // `ldr` arm answers it from the staging store's reaching def and renders the value the CALLER
  // passed in — a plausible identifier standing in for an unknown, which is the `unksp0` failure
  // mode this whole analysis exists to avoid. It is the same contradiction
  // `capturedWholeFrame` refuses: one word carrying two incompatible claims, with
  // nothing here able to decide between them. A load BEFORE the staging store is the same verdict
  // for the same reason — under ACCUMULATE_OUTGOING_ARGS the locals sit ABOVE the area, so a
  // caller-side load of an argument offset contradicts the layout the licence rests on.
  for (const off of asc(licensed)) {
    if (reloaded.has(off)) {
      return refuse(
        `[sp,#${off}] is an outgoing stack-argument slot of one of this function's calls, but this function also LOADS it — ` +
          'the callee owns that word across the call, so nothing here can say what the load reads',
      );
    }
  }
  // (b)'s question, asked of one call (see (b) below): the refusal, or null where nothing staged
  // there could open an argument block. A call the body's witness was asked of and did not license
  // is asked it BEFORE (a), so its decline names both witnesses; (a) would refuse it anyway, or (b)
  // would, so only the message moves.
  const pendingAtUndeclared = (ev: StackArgsCall<C>): string | null => {
    if (ev.declared !== null || blocks.has(ev.call)) {
      return null;
    }
    const may = mayAt.get(ev) ?? new Set<number>();
    const stored = storedAt.get(ev) ?? new Set<number>();
    const body = bodyBlock(ev);
    const exact = exactOf(ev);
    const staged = `the words staged for it are ${sayAll(asc(may))}, on every path ${sayAll(asc(mustAt.get(ev) ?? []))}`;
    const why =
      exact !== undefined
        ? ` (its body reads ${exact} incoming stack word${exact === 1 ? '' : 's'} and none past them, but ${staged})`
        : body.length === 0
          ? ''
          : ` (its body loads ${body.length} incoming stack word${body.length === 1 ? '' : 's'}, ${say(body)}, ` +
            `but ${staged})`;
    const k = asc(may).find((o) => prefixStored(o, stored));
    return k === undefined
      ? null
      : `the store to [sp,#${k}] reaches \`bl ${ev.callee}\` unread with its lower slots supplied — it may be that call's outgoing stack argument${why}`;
  };
  for (const ev of calls) {
    // …a body that reads some stack word, that is: one that reads none is handed or denied a word
    // staged for it alike (`exactBodyBlock`), so naming it would name a call whose declaration
    // changes nothing, and the decline keeps (a)'s message
    const refusal = bodyBlock(ev).length > 0 || (exactOf(ev) ?? 0) > 0 ? pendingAtUndeclared(ev) : null;
    if (refusal !== null) {
      return refuse(refusal);
    }
  }
  // A WORD PASSED UNREAD IS NO LATER CALL'S, and that rests on the staging-order premise alone
  // (`stagedStackWordReachesOnlyItsCall`). Where it fails — hand-written code that stages a later
  // call's word before an earlier one, `str r0, [sp]; bl g; bl k` with `k` reading [sp,#0] — the
  // exact licence hands the word to `g`, ends it there, and `k` meets nothing pending: (b) has no
  // store to name, and the lift would print `k` without the word its body reads. So where some
  // call was passed a word unread, every call nothing declares whose body proves it reads a stack
  // word must have been licensed a block.
  if (passedUnread.size > 0) {
    for (const ev of calls) {
      const reads = Math.max(bodyBlock(ev).length, exactOf(ev) ?? 0);
      if (ev.declared === null && reads > 0 && !blocks.has(ev.call)) {
        const passed = calls.find((e) => passedUnread.has(e.call))!.callee;
        return refuse(
          `callee \`${ev.callee}\`'s body reads ${reads} incoming stack word${reads === 1 ? '' : 's'}, but no block staged ` +
            `for its call is stored on every path to it — and \`${passed}\` was handed a staged word its own body never reads, ` +
            'which this call may be the one to read',
        );
      }
    }
  }
  // …AND A WORD PASSED UNREAD MAY BE A LOCAL'S, BENEATH AN ADDRESS. The escape and index clash
  // rests on the layout premise: a word a callee's body READS is its argument, so the area reaches
  // at least that high and every local sits above it, where a pointer formed at a local never
  // legally reaches down. A word passed unread proves no such thing: it may be the lowest element
  // of an array whose higher element's address escapes (`k(&v[1])`, `k` reading `p[-1]`) or is
  // indexed below (`(&v[1])[-i]`), read or written after the call through a base above it. So a
  // word passed unread must lie below the area some call's read words prove (a declared block, a
  // body's loads, the words an exact body reads), or this function must form no frame address.
  const proven = Math.max(
    0,
    ...calls.map((ev) => 4 * Math.min((blocks.get(ev.call) ?? []).length, passedUnread.get(ev.call) ?? Infinity)),
  );
  if (addressesFrame || escapes.length > 0) {
    for (const ev of calls) {
      const reads = passedUnread.get(ev.call);
      const loose = (blocks.get(ev.call) ?? []).find((o) => o >= Math.max(proven, 4 * (reads ?? Infinity)));
      if (reads !== undefined && loose !== undefined) {
        return refuse(
          `callee \`${ev.callee}\` ${licensedBy(ev, blocks.get(ev.call)!)}, so [sp,#${loose}] is passed unread — but no call's ` +
            `read words put it in the outgoing area, and this function forms a frame address, which may reach it as a local's word`,
        );
      }
    }
  }
  // (a) — a store never reloaded ANYWHERE, with its lower slots supplied, is an argument's
  // signature: an outgoing argument is read by the CALLEE, never by the caller. Its real theorem
  // is the layout one (the area sits at the BOTTOM of localArea, disjoint from the locals, so no
  // local load can land on an argument offset), which is why it is a whole-function question, and
  // why a word at or above `bound` never reaches it: the bound proves that theorem for it.
  // A LICENSED offset is excluded: its never being reloaded is explained by the call that takes it.
  for (const off of asc(storedAnywhere)) {
    if (!licensed.has(off) && !reloaded.has(off) && prefixStored(off, storedAnywhere)) {
      return refuse(
        `the store to [sp,#${off}] is never reloaded and its lower slots are supplied — it may be an outgoing stack argument of one of this function's calls`,
      );
    }
  }
  // (b) — no slot store may reach a `bl` unread ALONG A PATH. For a call the licence covered,
  // the equality above already answered this; what is left are the calls no declaration sizes,
  // where a plausible argument block reaching one unread is an argument this analysis cannot
  // size, and the answer is the decline.
  //
  // THE OFFSET THIS NAMES IS THE LOWEST PENDING ONE, because `may` is reported through `asc`. The
  // verdict does not depend on it — any one of them refuses — but the message is what a gap
  // histogram keys on, and scanning a Set in insertion order named whichever offset the code stored
  // FIRST instead (pokeemerald's `PickLotteryCornerTicket` stores [sp,#4] before [sp,#0]).
  for (const ev of calls) {
    const refusal = pendingAtUndeclared(ev);
    if (refusal !== null) {
      return refuse(refusal);
    }
  }
  // NOTHING LEFT OVER. The exclusion above is per OFFSET, so it would also excuse a store to a
  // licensed offset that no call ever reads — a write into the argument area that is still pending
  // where the function ENDS. That is not an argument and not a local anyone reloads, so nothing
  // here can say what it is: decline rather than let it drop as a dead def.
  //
  // "WHERE THE FUNCTION ENDS" IS A LIVE BLOCK WITH NO LIVE SUCCESSOR, read off `succs`, not a
  // terminator the caller classified. Under Thumb the two coincide — a computed PC write has no
  // static successor and the frontend throws on one long before here — but asking the CFG costs
  // nothing and removes a fact the caller could get wrong.
  //
  // WHAT IT STILL DOES NOT REACH, stated because the escape is real: a store into the licensed area
  // on a path that never ends. Every block of an infinite loop has a live successor, so the word
  // stays pending forever and nothing here refuses it. Measured rather than assumed — a `str` into
  // the area after a licensed `bl`, falling into `.L1: b .L1`, passes this analysis and then
  // declines at L2: "unrecovered back-edge into block #1 (loop-recovery declined this shape)". So
  // the loud answer is preserved by a DIFFERENT family's refusal, not by this one. Closing it needs
  // a backward "can this word still be consumed?" pass, which no row in the corpus asks for.
  for (let b = 0; b < asmBlocks.length; b++) {
    if (!live.has(b) || succs[b].length > 0) {
      continue;
    }
    for (const off of asc(mayOut[b])) {
      if (licensed.has(off)) {
        return refuse(
          `the store to [sp,#${off}] is inside the outgoing stack-argument area but is still staged where this function ends — no call it makes accounts for it`,
        );
      }
    }
  }
  return { blocker: null, blocks, area, ...(passedUnread.size === 0 ? {} : { passedUnread }) };
}
