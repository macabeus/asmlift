// The Case abstraction: ONE shape both tiers produce and the ONE runner consumes — the row's
// provenance, how to build the scoring target, and (real tier) the context-aware scorer that
// replaces the adapter default.
import type { Identifiable, RowTier } from '@asmlift/bench-schema';
import type { CandidateCompiler } from '@asmlift/cli/compile-command';
import type { Prototypes } from '@asmlift/core/proto';
import type { ContextGlobals } from '@asmlift/core/proto-context';
import type { SymbolMap } from '@asmlift/core/symbols';
import type { ResolvedTarget } from '@asmlift/core/target';

import type { Scorer } from '../eval/asmlift';
import type { BuiltTarget, Toolchain } from '../toolchains';
import type { VendoredCalleeBodies } from './callee-bodies';

/** One row as both tiers produce it: its tier, with a real row's unit, and every other field. */
export type Case = CaseFields & RowTier;

interface CaseFields {
  id: string; // `${project}:${sym}:${toolchain}` — the readable row id (identity: bench-schema `rowIdentity`)
  sym: string;
  addr?: string; // real tier: the function's ELF address or REL module location — the row's identity
  aliases?: string[]; // real tier: earlier upstream names
  project: string; // "synthetic" | manifest project name
  language: 'c' | 'c++';
  features: string[];
  loc: number; // reference source line count
  refSource: string; // ground-truth C/C++ (for the report)
  sourceUrl?: string; // real tier: GitHub permalink to the reference source
  ctx?: string; // m2c --context (full text — inline authored, or sanitized vendored)
  ctxRef?: string; // repo-relative vendored-context path, published on the row instead of ctx
  /** real tier: the one line appended to the vendored context after the blob (the function's own
   *  prototype, when `proto` carries one). Published so the repro script reconstructs ctx.h
   *  byte-identically instead of re-deriving it. */
  ctxProto?: string;
  /** the project's vendored symbol map — threaded into asmlift only (m2c has its ctx) */
  symbols?: SymbolMap;
  proto?: Prototypes; // asmlift prototypes
  /** real tier: the bodies of its project's callees frozen out of the linked ELF
   *  (cases/callee-bodies.ts), of which a lift is handed the ones the CLI would read — asmlift-only.
   *  Undefined for a row in a REL module and for a project with no linked ELF. Read on demand: the
   *  file is what `bench vendor` writes after reading this row's callees. */
  calleeBodies?: () => VendoredCalleeBodies | undefined;
  /** what the row's context states about its globals — its aggregates, its volatile objects and
   *  its pointers to volatile (core `globalsFromContext`) — asmlift-only, as `proto` is */
  contextGlobals?: ContextGlobals;
  note?: string;
  toolchain: Toolchain;
  /** the flags the target and every candidate compile at, and the description asmlift decompiles
   *  against, resolved from those flags */
  codegen: ResolvedTarget;
  /** Compile the reference → scoring target + the disassembly both decompilers consume.
   *  Throws on build failure (the runner logs BUILD-FAIL and moves on). */
  build: () => BuiltTarget;
  /** Context-aware candidate scorer (real tier); undefined = the toolchain adapter default. */
  scorer?: Scorer;
  /** real tier: a digest of every argument `scorer` was built from (cases/real.ts). The scorer is a
   *  closure, and the m2c cache key cannot see into it: the scoring ladder reads the unit model, the
   *  manifest's prependC and the VENDORED context. m2c's own `ctx` is that context on most rows and
   *  a different file (or nothing) on the rest, and it never carries the other two. */
  scoringContext?: string;
  /** Context-aware candidate COMPILE (real tier): asmlift's ranked pass ranks + scores its
   *  candidates through THIS, so asmlift compiles in the same project context (headers, extern
   *  globals) as m2c — symmetric. undefined = the decomp.yaml/registry compiler (synthetic). */
  compile?: CandidateCompiler;
  /** real tier: drop the row's heavy inputs — its context, prototypes, symbol map, scorer and
   *  compile, which a real row builds on first read (cases/real.ts). The runner calls it when the
   *  row is done; a later read rebuilds the same values. Not enumerable: a copy of the row does
   *  not carry it. */
  release?: () => void;
}

/** The fields a row's identity is computed from (bench-schema `Identifiable`), read one by one. A
 *  spread of the case would do, and would read every other field with them: a real row builds its
 *  context, prototypes and symbol map on first read (cases/real.ts), megabytes a row. */
export function caseIdentity(c: Case): Identifiable {
  return {
    id: c.id,
    project: c.project,
    sym: c.sym,
    toolchain: c.toolchain.id,
    tier: c.tier,
    addr: c.addr,
    aliases: c.aliases,
    sourceUrl: c.sourceUrl,
  };
}
