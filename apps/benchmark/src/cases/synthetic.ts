// Synthetic (Tier A) case provider: flatten (authored spec × assigned toolchains) → Case[].
// Reference builds are content-cached (cache.ts); scoring uses the toolchain adapter default.
import { onlySelects } from '@asmlift/bench-schema';
import type { CandidateCompiler } from '@asmlift/cli/compile-command';
import { declarationsKeptWithHeaders, renderDeclarations, selfDeclaredContext } from '@asmlift/core/declare';
import { type FnProto } from '@asmlift/core/proto';
import {
  ownContextEntry,
  prototypesFromContext,
  withCppOwnPrototypes,
  withOwnContextMark,
  withOwnDeclaredVoid,
  withOwnParamNames,
} from '@asmlift/core/proto-context';
import { TOOLCHAIN_TARGETS, canonicalFlagsOf } from '@asmlift/core/target';

import { SYNTHETIC, SYNTHETIC_CPP } from '../../dataset/synthetic';
import { cachedBuildTarget } from '../cache';
import { benchCompilerFor } from '../decomp-config';
import { TOOLCHAINS, type ToolchainId, codegenFor } from '../toolchains';
import { contextGlobalsNamed } from './context-proto';
import type { Case } from './types';

/** THE MAP, RENDERED FOR THE OTHER DECOMPILER — the synthetic tier's symmetry, made structural.
 *
 *  `Case.symbols` reaches asmlift only; m2c's analogue is `ctx`. On the real tier that is
 *  symmetric because the project's own headers ARE the ctx (PR #119 corrected the opposite), but
 *  a synthetic row's ctx is authored, so a row that sets `symbols` and stops hands asmlift a
 *  global's struct layout, its bitfield bit offsets and an array's rank while m2c is told the
 *  function prototype and nothing else. Measured, that asymmetry decides outcomes rather than
 *  decorating them: told only the prototype, m2c emits `extern ? gBgTilemapBufs;` on `sbscope`
 *  and the row publishes a DECLINE; told what the map says, it emits ordinary compiling C.
 *
 *  So the ctx is DERIVED rather than hand-written beside the map, through the same renderer
 *  asmlift's own candidates are declared with (`core/declare.ts`). One source of truth: whatever
 *  the map says, m2c is told, and an author cannot add a fact to one channel and forget the other.
 *
 *  WHAT HOLDS THAT, precisely — THE DERIVATION IS NOT SELF-ENFORCING. Deriving the ctx here rules
 *  out an author writing the two by hand and letting them drift; it does NOT rule out this
 *  function handing the renderer worse input than the map holds, which is a one-line edit and was
 *  measured to leave every gate green while the ctx degraded to `extern u32 gPacked;`.
 *  `authored-facts.test.ts` is what rules that out, and it does
 *  it in two layers because one is not enough: it re-derives the block from `Case.symbols` ITSELF
 *  and requires the ctx to contain it verbatim, and — because a renderer that lost a fact would
 *  lose it on both sides of that comparison — it separately looks for every symbol, every declared
 *  member and every inner array extent in the ctx TEXT. The one map fact that deliberately does not
 *  cross is an array's outermost extent, which `declare.ts` leaves unsized by design; measured on
 *  `sbscope`, spelling it changes m2c's output not at all.
 *
 *  This is not the answer leaking to either side. The map is PROJECT data of the kind a real row
 *  carries off a manifest; the row's own source spelling — the hand-rolled shift, the byte
 *  arithmetic, the scoped declaration — is what the row measures, and it is in neither channel. */
const withMapDeclarations = (ctx: string | undefined, symbols: NonNullable<Case['symbols']>): string => {
  const refs = [...symbols.values()].flat().map((info) => ({ name: info.name, info }));
  return `${selfDeclaredContext(renderDeclarations(refs))}\n${ctx ?? ''}`;
};

/** WHAT THE ROW'S CONTEXT STATES ABOUT ITS GLOBALS, read by the real tier's reader
 *  (`context-proto.ts` `contextGlobalsNamed`): which are structs, unions or arrays, which are
 *  volatile and which point at a volatile. A project's candidates compile against its context, so
 *  the lift is told it too (a synthetic row's against its `candidateContext` only where it states
 *  one). Read from the ctx as m2c is handed it, map declarations included; a name the map
 *  describes answers from the map first (structure.ts, the stamp). */
const contextGlobalsOf = (ctx: string | undefined, language: 'c' | 'c++'): Case['contextGlobals'] =>
  ctx === undefined ? undefined : contextGlobalsNamed(`text ${ctx}`, ctx, language);

/** The row's context globals with `arrayElements` kept only for the arrays its candidates COMPILE
 *  against. Every other fact the structurer reads off a context it spells through a cast that
 *  compiles under any declaration; an element's member, `gBgOfs[i].hOfs`, compiles only where the
 *  translation unit declares the array as that struct. A real row's candidates compile inside its
 *  context, and so does a synthetic row's against its `candidateContext`; any other synthetic row
 *  compiles against the declarations each candidate synthesizes, which declare no struct. */
function compiledContextGlobals(
  found: Case['contextGlobals'],
  candidateContext: string | undefined,
  language: 'c' | 'c++',
): Case['contextGlobals'] {
  if (found?.arrayElements === undefined || found.arrayElements.size === 0) {
    return found;
  }
  const compiled =
    candidateContext === undefined
      ? new Set<string>()
      : (contextGlobalsNamed(`text ${candidateContext}`, candidateContext, language)?.declared ?? new Set<string>());
  return {
    ...found,
    arrayElements: new Map([...found.arrayElements].filter(([name]) => compiled.has(name))),
  };
}

/** An agbcc listing without its `@` comments (`SynthSpec.disassembled`). A line holding a string
 *  literal refuses: an `@` inside one is not a comment, and no row needs one read. */
export function withoutComments(asm: string, what: string): string {
  return asm
    .split('\n')
    .map((line) => {
      if (line.includes('"')) {
        throw new Error(`${what}: the listing holds a string literal, which \`disassembled\` does not strip around`);
      }
      const at = line.indexOf('@');
      return at === -1 ? line : line.slice(0, at).trimEnd();
    })
    .join('\n');
}

export interface SyntheticFilter {
  only?: string; // substring match on the symbol
  toolchain?: ToolchainId;
}

/** `compile` with the row's `candidateContext` in place of the candidate's own declaration block.
 *  The block's address-cast macros, global register variables and fitted callee declarations stay,
 *  as on the real tier (`declarationsKeptWithHeaders`): no context declares a name the lift made
 *  up, nor a callee it was not handed a declaration of. */
const compiledInContext =
  (compile: CandidateCompiler, ctx: string): CandidateCompiler =>
  (source, symbol, backendId, declarations, options) =>
    compile(source, symbol, backendId, `${declarationsKeptWithHeaders(declarations)}${ctx}\n`, options);

/** A C++ row's own declaration (`SynthSpec.cppContext`) as the C declaration m2c's context parser
 *  reads: named by the symbol, `this` a `void *` first where the function takes one, a reference
 *  a pointer. Every spelling must be a C one with no typedef behind it; a row that needs another
 *  is refused rather than handing m2c less than asmlift. */
export function cppOwnForM2c(sym: string, own: FnProto): string {
  const ret = own.returnsVoid === true ? 'void' : own.returns;
  const params = Array.isArray(own.params) ? own.params.map((t) => t.replace(/\s*&$/, ' *')) : undefined;
  const c = /^(?:(?:const|volatile|unsigned|signed|void|char|short|int|long|float|double)\b\s*)+\**$/;
  if (ret === undefined || params === undefined || ![ret, ...params].every((t) => c.test(t.replace(/\s*\*/g, '*')))) {
    throw new Error(`${sym}: its own declaration has a spelling m2c's context cannot be handed as C`);
  }
  const list = [...(own.memberThis === true ? ['void *'] : []), ...params];
  return `${ret} ${sym}(${list.length === 0 ? 'void' : list.join(', ')});`;
}

export function syntheticCases(filter: SyntheticFilter = {}): Case[] {
  const specs = [...SYNTHETIC, ...SYNTHETIC_CPP].filter((s) => onlySelects(filter.only, s.sym));
  const cases: Case[] = [];
  for (const spec of specs) {
    for (const tcId of spec.toolchains) {
      if (filter.toolchain && tcId !== filter.toolchain) {
        continue;
      }
      if (spec.lang === 'c++' && TOOLCHAIN_TARGETS[tcId].family !== 'mwcc') {
        // only the mwcc adapter has a C++ build path; any other pairing would compile C++ as C
        throw new Error(`${spec.sym}: c++ specs must target a CodeWarrior build only, got ${tcId}`);
      }
      if (spec.cppContext !== undefined && spec.lang !== 'c++') {
        throw new Error(`${spec.sym}: \`cppContext\` declares C++, so its row must be c++`);
      }
      // A synthetic row compiles at the toolchain's canonical flags unless it SPELLS its own, so a
      // toolchain with neither has no synthetic tier at all — the two CodeWarrior builds whose only
      // rows are real ones. ONE resolution serves both halves, as the real tier's unit flags do:
      // the same set builds the reference and describes the target asmlift lifts against.
      const cflags = spec.cflags ?? canonicalFlagsOf(tcId);
      if (!cflags) {
        throw new Error(`${spec.sym}: ${tcId} has no canonical flags, so it can carry no synthetic row of its own`);
      }
      if (spec.disassembled && tcId !== 'agbcc') {
        throw new Error(
          `${spec.sym}: \`disassembled\` strips agbcc's \`@\` comments, so it is agbcc only, got ${tcId}`,
        );
      }
      const tc = TOOLCHAINS[tcId];
      const codegen = codegenFor(tcId, cflags);
      // a C++ row's own function, found in its `cppContext` by its symbol, and rendered as the C
      // declaration m2c's context parser reads (`cppOwnForM2c`): the same facts through each tool's
      // own channel, as `symbols` reaches both
      const cppOwn =
        spec.cppContext === undefined
          ? undefined
          : ownContextEntry(withCppOwnPrototypes({}, spec.cppContext, 'c++'), spec.sym);
      if (spec.cppContext !== undefined && cppOwn === undefined) {
        throw new Error(`${spec.sym}: its \`cppContext\` declares no function this symbol names`);
      }
      const ownForM2c = cppOwn === undefined ? undefined : cppOwnForM2c(spec.sym, cppOwn);
      const authored =
        ownForM2c === undefined ? spec.ctx : spec.ctx === undefined ? ownForM2c : `${spec.ctx}\n${ownForM2c}`;
      const ctx = spec.symbols ? withMapDeclarations(authored, spec.symbols) : authored;
      const contextGlobals = compiledContextGlobals(
        contextGlobalsOf(ctx, spec.lang ?? 'c'),
        spec.candidateContext,
        spec.lang ?? 'c',
      );
      // The row's ctx declares its own function as a header does, and a `--context` lift reads that
      // entry as a soft bound on the argument registers where `proto` states none: carried here
      // under its mark (core `withOwnContextMark`), as the real tier carries a vendored context's.
      // Either own entry carries the names the ctx's declaration gives its parameters
      // (`withOwnParamNames`), and a stated one the void it declares (`withOwnDeclaredVoid`), which
      // only the printed names read.
      const ctxProtos =
        spec.ctx === undefined ? undefined : prototypesFromContext(spec.ctx, spec.lang ?? 'c', { names: true });
      const proto =
        cppOwn !== undefined
          ? withOwnContextMark(spec.proto, spec.sym, { [spec.sym]: cppOwn })
          : ctxProtos === undefined
            ? spec.proto
            : withOwnDeclaredVoid(
                withOwnParamNames(
                  withOwnContextMark(spec.proto, spec.sym, ctxProtos),
                  spec.sym,
                  ctxProtos,
                  codegen.target,
                ),
                spec.sym,
                ctxProtos,
              );
      cases.push({
        id: `synthetic:${spec.sym}:${tcId}`,
        tier: 'synthetic',
        sym: spec.sym,
        project: 'synthetic',
        language: spec.lang ?? 'c',
        features: spec.features,
        loc: spec.src.split('\n').length,
        refSource: spec.src,
        ctx,
        proto,
        ...(contextGlobals ? { contextGlobals } : {}),
        ...(spec.symbols ? { symbols: spec.symbols } : {}),
        ...(spec.candidateContext === undefined
          ? {}
          : { compile: compiledInContext(benchCompilerFor(tcId, codegen.cflags), spec.candidateContext) }),
        note: spec.note,
        toolchain: tc,
        codegen,
        build: () => {
          const built = cachedBuildTarget(tc, codegen.cflags, spec.src, spec.sym, spec.lang);
          return spec.disassembled
            ? { ...built, asm: withoutComments(built.asm, `synthetic:${spec.sym}:${tcId}`) }
            : built;
        },
      });
    }
  }
  return cases;
}
