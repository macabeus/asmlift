// asmlift — the ISA-frontend seam. A Frontend turns one function's assembly text into an L1
// Fn (block-argument SSA); everything downstream (recover, structure, backends) is ISA-
// neutral and consumes the Fn without knowing which frontend produced it. See registry.ts
// for target→frontend dispatch.
import type { Fn } from '../ir/core';
import { type FnProto, type Prototypes, ownFpuArgumentRegisters } from '../proto';
import type { ContextGlobals } from '../proto-context';
import type { SymbolMap } from '../symbols';
import type { TargetDescription } from '../target';
import type { AsmData } from './asmdata';
import type { CalleeBodyReaders, EntryStackWords } from './callee-body';
import type { AsmTextFormat } from './format';

export interface Frontend {
  /** stable id, e.g. "thumb", "mips" — for diagnostics/reporting, not dispatch */
  id: string;
  /** the one input-text format this frontend reads; a positive mismatch declines at the
   *  lift boundary (format.ts) instead of failing confusingly deep in decode */
  inputFormat: AsmTextFormat;
  /** decode one function's assembly into an L1 Fn. `prototypes` supplies callee arities
   *  (and any other header facts the frontend needs); an empty map is valid. `asmData` is the
   *  OPTIONAL Regime-B side-table (data-section jump tables + relocations); absent ⇒ a
   *  dense-switch dispatch declines/loud-fails. `symbols` is the OPTIONAL address→symbol map
   *  (symbols.ts): the Thumb frontend promotes a numeric pool word through it — the
   *  MIPS/PPC objdump dialect already carries symbol names in the asm text — and every frontend
   *  hands it, with the OPTIONAL declaration `context`, to the dead-read pin, which reads a global's
   *  declaration there (frontend/dead-reads.ts `declared-plain`). */
  lift(
    name: string,
    asm: string,
    target: TargetDescription,
    prototypes: Prototypes,
    asmData?: AsmData,
    symbols?: SymbolMap,
    context?: ContextGlobals,
    options?: LiftOptions,
  ): Fn;
  /** how many incoming stack words the straight-line entry of a callee, in a text of this
   *  frontend's input format, loads (frontend/callee-body.ts `CalleeStackWords`), asked of a callee
   *  whose body does not lift; absent where this frontend reads no entry */
  entryStackWords?: EntryStackWords;
  /** whether a body this frontend LIFTED, as `fn`, read its incoming stack area only through the
   *  stack parameters the lift minted, every other access there being refused or absent (a narrow or
   *  indexed read, an address taken of it, a branch out of the function; a store too on Thumb, where
   *  O32's is the parameter's own assignment and reads nothing), so that the highest one is every
   *  word it reads (frontend/callee-body.ts `CalleeStackWordsExact`); absent where that is not shown */
  liftsIncomingStackAsParams?: (fn: Fn) => boolean;
  /** whether some return of a callee, in a text of this frontend's input format, that its entry
   *  reaches branches through the return register, which then holds the return address and no value
   *  (frontend/callee-body.ts `CalleeReturnsNoHiddenPointer`), asked of a callee whose body does not
   *  lift; absent where no return of this ISA can */
  returnsThroughReturnReg?: (callee: string, text: string, target: TargetDescription) => boolean;
}

/** THE FUNCTION'S OWN DECLARATION, as a call lowering reads it (frontend/call-plan.ts
 *  `callDeclarations`): a stated entry, which `proves`, or the declaration context's
 *  (`LiftOptions.contextOwnProto`). */
export interface OwnDeclaration {
  readonly proto: FnProto;
  /** whether it may rule a reading OUT (a hole, a shadow, a float) as well as refuse one */
  readonly proves: boolean;
}

/** The own declaration of `name`: the stated entry in `prototypes`, else the context's. */
export function ownDeclarationOf(
  name: string,
  prototypes: Prototypes,
  context: OwnDeclaration | undefined,
): OwnDeclaration | undefined {
  return Object.hasOwn(prototypes, name) ? { proto: prototypes[name], proves: true } : context;
}

/** How many of the FPU's argument registers the function's own declaration can fill
 *  (`proto.ts` `ownFpuArgumentRegisters`), read only off a declaration that proves
 *  (`OwnDeclaration.proves`); the FPU half of the live-in model's edge (frontend/ssa.ts
 *  `registerLiveIns`). Not off a mangled name alone: a C symbol can read as a mangling
 *  (`g__Fii` over a body that takes a float), and a false demangle would refuse a real float. */
export function ownFpuArgumentBound(
  name: string,
  prototypes: Prototypes,
  context: OwnDeclaration | undefined,
  target: Pick<TargetDescription, 'fpu'>,
): number | undefined {
  const own = ownDeclarationOf(name, prototypes, context);
  return own?.proves === true && own.proto !== undefined ? ownFpuArgumentRegisters(name, own.proto, target) : undefined;
}

/** A question the asm leaves open that a frontend answers one way by default and, asked, the other
 *  way: the LIFT variations of rank.ts that live in the frontend. A frontend with no such question
 *  ignores the whole bag. Two inputs ride beside them that no variation sets, both from the
 *  declaration context's own entry: its bound (`contextOwnWords`) and the entry itself
 *  (`contextOwnProto`). */
export interface LiftOptions {
  /** The text of each file the input `.include`s, keyed by the operand exactly as spelled
   *  (`.include "macro.inc"` → `macro.inc`), nested includes keyed the same way: what gas reads in
   *  the place of each `.include` line. A driver hands in only files it found as gas finds them
   *  (packages/cli/src/asm-includes.ts). Read by the Splat reader (frontend/splat.ts) and the Thumb
   *  macro scan (frontend/thumb.ts `decode`); an operand it does not hold is read as before. */
  asmIncludes?: ReadonlyMap<string, string>;
  /** The argument words the declaration context's own entry for the function fills, where no
   *  stated entry does (pipeline.ts `liftWithinContextBound`, which raises it past a register the
   *  lift reads, and lifts without it where it refuses), so a frontend given it reads it in place
   *  of the stated entry's words (frontend/ssa.ts `registerLiveIns`). Every frontend reads it; PowerPC,
   *  as with a stated entry, only for a body a compiler wrote. */
  contextOwnWords?: number;
  /** The declaration context's own entry itself, where no stated entry binds the body. Read where
   *  the TYPES of the own parameters decide something the word count cannot (frontend/call-plan.ts
   *  `decideGap`). `proves` says whether it may serve as positive proof as well. It holds only where
   *  the lift is bounded by exactly the entry's words, or the entry fills every argument register,
   *  and never once the bound was raised past a register the body reads or the lift fell back to
   *  no bound, which says the entry is wrong. Without `proves`, it only refuses. */
  contextOwnProto?: OwnDeclaration;
  /** The size in bytes of a struct the function's own declaration returns through a hidden pointer
   *  (pipeline.ts `liftStamped`), and where to hand a refusal that declaration may answer: one about
   *  the RETURN's width that such a struct explains, which the frontend then defers instead of
   *  throwing, as the function that throws it. The pipeline calls that after all unless the lift
   *  proves the pointer is that struct's storage (frontend/own-struct-return.ts), handing it why the
   *  proof failed, which the refusal then says. Thumb only: agbcc's interworking epilogue sizes an
   *  8-byte struct returned through memory as it sizes a `long long` (`eightByteReturnScratch`). */
  ownMemoryReturn?: { bytes: number; defer(refuse: (unproved: string) => never): void };
  /** MIPS: keep the slot of a `b`/`j` whose slot is the last word of a common tail its two arms
   *  both spell (`sll; b T; sra` against `sll; sra; T:`), rather than retarget it to the copy at
   *  T-4 and merge the arms. The default retargets (frontend/mips.ts `normaliseBranchLikely`). An
   *  IDO question: GCC 2.7.2 and KMC cross-jump such a tail into one copy before filling a slot, so
   *  on their output the slot is never a tail written twice. */
  keepTailSlots?: boolean;
  /** Called when the lift met such a slot, whichever way it answered: what rank.ts asks before
   *  enumerating `/kept-slot` at all. */
  onTailSlot?: () => void;
  /** What a callee's own body, in the input or handed in, says of a call no declaration lays out
   *  (frontend/callee-body.ts `CalleeBodyReaders`): the argument words it reads at most (`bound`),
   *  the incoming stack words it is proven to load (`stackWords`), whether it proves it returns no
   *  struct through a hidden pointer (`returnsNoHiddenPointer`), and whether it reads its first
   *  argument register's incoming value (`readsFirstArgument`). pipeline.ts `liftStamped` supplies
   *  every reader on every lift, off one lift of each body, and fills any one a caller leaves out;
   *  a reader absent here answers nothing. */
  calleeBody?: Partial<CalleeBodyReaders>;
  /** Told of each call nothing declares that the lift laid out at every argument register and the
   *  stack words its callee's body loads (`calleeBody.stackWords`), with that word count. */
  stackSized?: (callee: string, words: number) => void;
  /** Told of each callee nothing declares whose body's exact stack words (`calleeBody.stackWordsExact`)
   *  decided the lift, with that word count: a staged word past the ones it loads passed to its call,
   *  or a read through an index before its call let clear. */
  exactBodyRead?: (callee: string, words: number) => void;
  /** The callees whose calls are taken at every argument register that may still hold this
   *  function's own incoming value at the call, where no declaration lays the call out: how
   *  frontend/callee-body.ts lifts a callee's body to bound what it reads. Absent, none is. */
  entryReadCalls?: ReadonlySet<string>;
}
