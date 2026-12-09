// asmlift — the traced tower: decompile() plus a per-stage PROCESS record (the reasoning
// trail), browser-pure. Runs the SAME stage sequence as pipeline.ts and captures a TraceReport:
// per-stage IR dumps (each post-verify) and per-pattern before/after events. Scoring lives on
// the other side of the seam: @asmlift/cli/report enriches this into the full DecompileReport
// (objdiff score, per-pattern score deltas over the `probeSource` hook's sources, ranked candidates) when a
// target object is available; the web playground renders the TraceReport as-is.
import { cBackend } from './backend/c';
import type { CodegenProfile } from './codegen-flags';
import type { AsmData } from './frontend/asmdata';
import type { CalleeBodies } from './frontend/callee-body';
import type { Fn } from './ir/core';
import { print } from './ir/print';
import { verify } from './ir/verify';
import { type LanguageBackend, emitDraft } from './l3/ast';
import { type SymbolRef, fittedCalleeRefs } from './l3/symbol-refs';
import { DEFAULT_IDIOM_PATTERNS, RewritePattern, applyPattern, dce, patternApplies } from './pattern/engine';
import {
  type OnGap,
  liftStamped,
  offsetNameBehaviorsFor,
  raiseRecovered,
  structureReturnTailReading,
  stubResult,
} from './pipeline';
import { type FnProto, type Prototypes, declaresVoidReturn, prototypesFromSymbols } from './proto';
import { type ContextGlobals, splitOwnContext } from './proto-context';
import { assumedShapes, inferGlobalArrays, orderLicensedGlobals } from './raise/globalshape';
import { OFFSET_NAME_PASS } from './raise/offsetnames';
import { structuringOptions } from './structuring-options';
import { type SymbolInfo, type SymbolMap, symbolsByName } from './symbols';
import type { ResolvedTarget, TargetDescription, ToolchainId } from './target';

/** EVERY stage dump carries the write-order record (ir/print.ts `PrintOptions`) — not just
 *  `stage:lift`, even though only the frontend measures it. Two reasons: the raising folds MUTATE
 *  it (`foldWriteOrder`), so a stage that changes it and nothing else has something to show; and
 *  the Pipeline tab dims a stage whose dump equals the previous one, which is a claim about the
 *  whole program state and would be false if one dump carried the record and the next did not. */
const irDump = (fn: Fn): string => print(fn, { writeOrder: true });

export interface StageTrace {
  id: string; // stable localization anchor: "stage:lift", "stage:recover", …
  title: string; // human label = the transform this stage performs
  irDump?: string; // textual IR (or emitted source for the backend stage)
  verified: boolean; // verifier passed after this stage
  note?: string;
}
export interface PatternEvent {
  id: string; // "pattern:sdiv-pow2/2"
  patternId: string;
  hits: number;
  beforeIr: string;
  afterIr: string;
  /** The source a `probeSource` hook emitted at this pattern's boundaries (the cli report scores them). */
  sourceBefore?: string;
  sourceAfter?: string;
}

export interface TraceReport {
  version: 1;
  type: 'decompile';
  symbol: string;
  target: {
    isa: string;
    compiler: string;
    toolchain: ToolchainId;
    /** the flags the function was compiled with, in the build's order */
    cflags: readonly string[];
    /** what those flags make the compiler do */
    profile: Pick<CodegenProfile, 'slots'>;
    capabilities: TargetDescription['capabilities'];
    compilerBehaviors: TargetDescription['compilerBehaviors'];
  };
  asm: string; // the original input assembly the run decompiled
  trace: StageTrace[];
  patternEvents: PatternEvent[];
  source: string;
  /** Set ONLY on the annotate-mode stub path (empty trace): the failure reason, machine-readable —
   *  so a consumer of the reasoning trail is not reduced to parsing the stub's source comments. */
  declineReason?: string;
  /** The shapes the emitted source's spelling ASSUMES, derived from the assembly rather than read
   *  from a map — pipeline.ts `DecompileResult.assumedSymbols`, and the same obligation: a
   *  consumer showing the source must show these, because a bare `gSym[i]` means what the
   *  declaration of `gSym` says it means.
   *
   *  NARROWER THAN THE `stage:globalshape` ENTRY ABOVE, on purpose. That entry reports what the
   *  stage DERIVED, so a spelling decision downstream is attributable to a stage; this reports
   *  what the SOURCE rests on, and a shape the structurer refused or a name the caller's own map
   *  described is not an obligation the reader has (raise/globalshape.ts `assumedShapes`). */
  assumedSymbols: SymbolInfo[];
  /** The callee declarations the emitted source was FITTED — pipeline.ts
   *  `DecompileResult.fittedCallees`, and the same obligation: `g1(v0)` hands `v0` as the float it
   *  is only beside `int g1(float);`, so a consumer showing the source must show these. */
  fittedCallees: SymbolRef[];
}

/** `; dims [_][2]` for a derived rank, or '' for rank 1 — the trace note's tail. */
function dimsNote(i: SymbolInfo): string {
  const inner = i.shape === 'array' ? (i.dims ?? []).slice(1) : [];
  return inner.length === 0 ? '' : `, dims [_]${inner.map((d) => `[${d ?? '?'}]`).join('')}`;
}

// Every knob decompile() takes must exist here with the SAME default — a surface that disagrees
// with pipeline.ts makes the report's headline source diverge from decompile()'s.
export interface TraceOptions {
  patterns?: RewritePattern[]; // DEFAULTS to DEFAULT_IDIOM_PATTERNS, exactly like decompile()
  backend?: LanguageBackend;
  prototypes?: Prototypes; // header facts (callee arities + void-ness), keyed by symbol
  asmData?: AsmData; // data-section side table (Regime-B jump tables), as in decompile()
  symbols?: SymbolMap; // address→symbol map (symbols.ts), as in decompile(); absent ⇒ inert
  contextGlobals?: ContextGlobals; // the declaration context's globals, as in decompile()
  ownContextProto?: FnProto; // the context's own entry, as in decompile()
  calleeBodies?: CalleeBodies; // bodies of callees outside the input, as in decompile()
  asmIncludes?: ReadonlyMap<string, string>; // the input's included texts, as in decompile()
  onGap?: OnGap; // "strict" (default) | "annotate", as in decompile()
  /** Source probe at pattern boundaries: the source asmlift would emit there, which the cli report
   *  scores. One call per boundary: pattern N's after-source is pattern N+1's before-source. Absent ⇒
   *  the source fields stay unset.
   *
   *  THE DERIVED ARRAY SHAPES TRAVEL WITH THE CLONE: they are read once off the lift
   *  (`stage:globalshape`) and change the default spelling of every indexed global, so a probe
   *  that structures without them attributes its per-pattern delta to a source the main path does
   *  not emit. */
  probeSource?: (fn: Fn, inferredSymbols: Map<string, SymbolInfo>) => string | undefined;
}

// The report's per-pass trace stage id + title, keyed by the shared PreRecoveryPass.id. Kept HERE
// (not in pre-recovery.ts) because these strings are a trace concern — the driver itself is
// trace-agnostic. `title` is a function so `arrays` can fold its scaled-access count in.
const PRE_RECOVERY_TRACE: Record<string, { stage: string; title: (result: number | boolean) => string }> = {
  addrnum: {
    stage: 'stage:addrnum',
    title: (r) => `Address numbering (${r} duplicate address def(s) / trivial phi(s) collapsed)`,
  },
  const: { stage: 'stage:const', title: () => 'Const materialize (lui;ori → one 32-bit const)' },
  magicdiv: { stage: 'stage:magicdiv', title: () => 'Magic-number division recovery (mulh/mulhu → sdiv/udiv)' },
  softdiv: { stage: 'stage:softdiv', title: () => 'Soft-division lower (bl __divsi3 → division op)' },
  floathelpers: {
    stage: 'stage:floathelpers',
    title: () => 'Soft-float lower (bl __adddf3 → float op, a declared double, a literal)',
  },
  widehelpers: { stage: 'stage:widehelpers', title: () => '64-bit helper lower (bl __muldi3 → 64-bit op)' },
  pairparams: { stage: 'stage:pairparams', title: () => 'Parameter pairs (two argument registers → one s64)' },
  arrays: { stage: 'stage:legalize', title: (r) => `Array legalize (${r} scaled access(es) → aload/astore)` },
  structs: { stage: 'stage:structs', title: () => 'Struct-pointer recovery (access-pattern evidence)' },
  shortcircuit: { stage: 'stage:shortcircuit', title: () => 'Short-circuit recovery (boolean && / ||)' },
  'branch-shortcircuit': {
    stage: 'stage:branch-shortcircuit',
    title: () => 'Short-circuit recovery (control-flow && / ||)',
  },
  'struct-arrays': { stage: 'stage:struct-arrays', title: () => 'Struct-array recovery (element stride evidence)' },
};

function reportTarget({ toolchain, cflags, target, profile }: ResolvedTarget): TraceReport['target'] {
  return {
    isa: target.id,
    compiler: target.compiler,
    toolchain,
    cflags,
    profile: { slots: profile.slots },
    capabilities: target.capabilities,
    compilerBehaviors: target.compilerBehaviors,
  };
}

/** Run the tower while recording a TraceReport. Strict mode throws on any gap (like decompile);
 *  annotate mode never throws — a non-localizable failure degrades to the same stub. */
export function decompileTraced(
  name: string,
  asm: string,
  resolved: ResolvedTarget,
  opts: TraceOptions = {},
): { source: string; report: TraceReport } {
  if ((opts.onGap ?? 'strict') === 'strict') {
    return traceTower(name, asm, resolved, opts);
  }
  try {
    return traceTower(name, asm, resolved, opts);
  } catch (e) {
    // Annotate-mode parity with decompile(): a NON-localizable failure degrades to the SAME
    // stub (reason + original asm as comments) instead of a throw.
    const stub = stubResult(name, asm, opts.backend ?? cBackend, e);
    return {
      source: stub.source,
      report: {
        version: 1,
        type: 'decompile',
        symbol: name,
        target: reportTarget(resolved),
        asm,
        trace: [],
        patternEvents: [],
        assumedSymbols: [],
        fittedCallees: [],
        source: stub.source,
        declineReason: e instanceof Error ? e.message : String(e),
      },
    };
  }
}

function traceTower(
  name: string,
  asm: string,
  resolved: ResolvedTarget,
  opts: TraceOptions,
): { source: string; report: TraceReport } {
  const { target } = resolved;
  const backend = opts.backend ?? cBackend;
  // Merged exactly as pipeline.ts does: the project's own DWARF signatures fill in what the caller
  // did not state. A trace that lifted from a different table would explain a run that never
  // happened.
  const ownContext = splitOwnContext(opts.prototypes, name, opts.ownContextProto);
  const prototypes = prototypesFromSymbols(opts.symbols, ownContext.prototypes ?? {});
  const returnsVoid = declaresVoidReturn(prototypes[name]);
  const trace: StageTrace[] = [];
  const patternEvents: PatternEvent[] = [];

  // (1) lift → typed-SSA IR
  const fn = liftStamped(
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
  trace.push({ id: 'stage:lift', title: 'Lift (ISA frontend → typed-SSA IR)', irDump: irDump(fn), verified: true });
  // The array shapes the assembly evidences, off the LIFTED fn — same reading, same reason, as
  // pipeline.ts's runTower: the fold and the tower below destroy the order the licence reads.
  //
  // IT GETS ITS OWN TRACE ENTRY because it is the one stage whose product is not the IR: it
  // changes the DEFAULT spelling of every indexed global and leaves no mark in any `irDump`, so
  // without a line here a reader following the trail from `stage:lift` to `stage:structure` sees
  // `gTbl[i]` appear with nothing that produced it, and a wrong shape is attributable to no stage.
  const inferredSymbols = inferGlobalArrays(fn, target);
  const orderLicensed = orderLicensedGlobals(fn, target);
  trace.push({
    id: 'stage:globalshape',
    title: 'Array shape from stride evidence (globals no symbol map describes)',
    verified: true,
    note:
      inferredSymbols.size === 0
        ? 'nothing evidenced — every indexed global keeps `((T *)&gSym)[i]`, valid under any declaration'
        : [...inferredSymbols.values()]
            .map((i) => `${i.name}: elem ${i.elemSize} ${i.elemSigned ? 'signed' : 'unsigned'}${dimsNote(i)}`)
            .join('; '),
  });

  // The names the map holds for addresses this machine code built by arithmetic off a named one
  // (raise/offsetnames.ts), off the same lifted fn and for the same reason as pipeline.ts's
  // runTower — and its one-spelling-per-cell decline, which throws from here (pipeline.ts's 1.6).
  const named = opts.symbols
    ? OFFSET_NAME_PASS.run(fn, opts.symbols, offsetNameBehaviorsFor(target, opts.contextGlobals))
    : [];
  trace.push({
    id: 'stage:offsetnames',
    title: 'Name a walked-to address the symbol map knows',
    irDump: irDump(fn),
    verified: true,
    note:
      named.length === 0
        ? 'no address built off a named one lands on a symbol the map names'
        : `${named.length} address${named.length === 1 ? '' : 'es'} named: ${named.join(', ')}`,
  });

  // (2) idiom fold (capability-gated), with an optional probed source per pattern boundary —
  // the SAME default set as decompile()/decompileRanked
  const active = (opts.patterns ?? DEFAULT_IDIOM_PATTERNS).filter((p) => patternApplies(p, target));
  // Probe economy: ONE probe per pattern boundary — pattern N's after-source IS pattern N+1's
  // before-source (the state is identical), and each probe costs a full clone + tower. Zero-hit
  // patterns emit NO event (the IR is unchanged).
  let sourceBefore = opts.probeSource?.(fn, inferredSymbols);
  for (const p of active) {
    const beforeIr = irDump(fn);
    const hits = applyPattern(fn, p, target);
    dce(fn);
    verify(fn);
    if (hits === 0) {
      continue;
    }
    const afterIr = irDump(fn);
    const sourceAfter = opts.probeSource?.(fn, inferredSymbols);
    patternEvents.push({
      id: `pattern:${p.id}`,
      patternId: p.id,
      hits,
      beforeIr,
      afterIr,
      sourceBefore,
      sourceAfter,
    });
    sourceBefore = sourceAfter;
  }
  if (active.length) {
    trace.push({
      id: 'stage:idiom',
      title: `Idiom fold (${active.length} pattern(s), capability-gated)`,
      irDump: irDump(fn),
      verified: true,
    });
  }

  // (2.35–3.5) the SHARED tower spine (pipeline.ts raiseRecovered) — pre-recovery recognizers →
  // type recovery → return-sinking, byte-identical to decompile()/decompileRanked by
  // construction. The trace's only additions are the entries, injected via the hooks
  // (each fires post-verify).
  raiseRecovered(
    fn,
    target,
    {
      afterPass: (pass, result) => {
        // A pass with no registered strings still traces under a generic title: the traced tower
        // must never crash (and so diverge from decompile()) just because a NEW pre-recovery pass
        // landed before its trace entry did.
        const t = PRE_RECOVERY_TRACE[pass.id] ?? {
          stage: `stage:${pass.id}`,
          title: () => `${pass.id} (pre-recovery pass)`,
        };
        trace.push({ id: t.stage, title: t.title(result), irDump: irDump(fn), verified: true });
      },
      afterRecover: () =>
        trace.push({
          id: 'stage:recover',
          title: 'Type recovery (in-place on IR)',
          irDump: irDump(fn),
          verified: true,
        }),
      afterRetsink: () =>
        trace.push({
          id: 'stage:retsink',
          title: 'Return-sinking (tail-duplicate return-only merge)',
          irDump: irDump(fn),
          verified: true,
        }),
      afterFold: (fold) =>
        trace.push({
          id: `stage:${fold.id}`,
          title: fold.title,
          irDump: irDump(fn),
          verified: true,
        }),
    },
    prototypes[name],
    { ownContext: ownContext.ownContextProto },
  );

  // (4) structure → neutral AST; boundary contract: no unresolved value leaked (strict) or
  // spelled as a loud ASMLIFT_ERROR marker (annotate) — same onGap option as decompile()
  const mapSymbols = opts.symbols ? symbolsByName(opts.symbols) : undefined;
  const { sfn } = structureReturnTailReading(
    fn,
    // decompile()'s inputs minus the two forced readings (`copyReturnTails`, `joinPastReturns`),
    // which TraceOptions does not offer: a trace explains the default lift.
    structuringOptions({
      target,
      name,
      returnsVoid,
      prototypes,
      backend,
      onGap: opts.onGap ?? 'strict',
      symbols: mapSymbols,
      contextGlobals: opts.contextGlobals,
      inferredSymbols,
      orderLicensedGlobals: orderLicensed,
      ownContextProto: ownContext.ownContextProto,
    }),
    (t) => emitDraft(backend, t),
  );
  trace.push({
    id: 'stage:structure',
    title: 'Structuring (IR → neutral AST)',
    verified: true,
    note: `${sfn.body.length} top-level statement(s)`,
  });

  // (5) lower + print → source text
  const source = backend.emit(sfn);
  trace.push({ id: 'stage:emit', title: `Backend emit (neutral AST → ${backend.id})`, irDump: source, verified: true });

  return {
    source,
    report: {
      version: 1,
      type: 'decompile',
      symbol: name,
      target: reportTarget(resolved),
      asm,
      trace,
      patternEvents,
      source,
      // The same narrowing pipeline.ts's `DecompileResult` makes, and for the same reason: the
      // `stage:globalshape` entry above reports what the STAGE derived, this reports what the
      // SOURCE rests on, and they differ wherever a consumer refused the shape or the caller's
      // own map already declared the name (raise/globalshape.ts `assumedShapes`).
      assumedSymbols: assumedShapes(inferredSymbols, sfn, mapSymbols),
      fittedCallees: fittedCalleeRefs(sfn.body),
    },
  };
}
