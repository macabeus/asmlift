// asmlift — the scoring seam. asmlift is a pure generator; it does NOT own the scorer.
// Scoring is @match-kit/scoring, the community objdiff engine in-process (a pinned `objdiff-wasm`),
// shared with Transmuter. Never a hand-rolled diff.
//
// This module holds ONLY the seam: the candidate-compile registry and the target-dispatched
// scoreSource. It ships EMPTY — a compiler gets in exactly two ways: the `compile` override
// (built from a project's decomp.yaml `compiler` command), or an explicit
// registerCandidateCompiler call. asmlift's own pinned toolchains live in the private
// @asmlift/toolchains workspace package (benchmark + matching-suite infrastructure) and
// register themselves when imported; they are deliberately NOT part of this npm package.
import { TargetDescription } from '@asmlift/core/target';
import type { MatchScore } from '@match-kit/scoring';

import type { CandidateCompiler } from './compile-command';
import { releaseScratch } from './scratch';

// A DYNAMIC import, and it must stay one: the CLI bundle keeps @match-kit/scoring external, and
// esbuild hoists an external's static import to the top of the bundle, loading the engine on every
// command. bundle-lazy-scorer.test.ts guards it.
const { releaseTarget, scoreFiles } = await import('@match-kit/scoring/files');
const { EngineFailedError } = await import('@match-kit/scoring');

export { EngineFailedError, releaseTarget, scoreFiles as scoreObjects };
export type { DiffBreakdown, MatchScore } from '@match-kit/scoring';
export type { CandidateCompiler } from './compile-command';

/** Scoring was requested but no compiler is available for the target. A SETUP error, not a
 *  scoring failure — report.ts propagates it even in annotate mode. */
export class NoCandidateCompilerError extends Error {}

const CANDIDATE_COMPILERS = new Map<string, CandidateCompiler>();

/** Register the candidate compiler for a `target.compiler` id (library extension point;
 *  @asmlift/toolchains registers asmlift's four pinned ones this way). */
export function registerCandidateCompiler(compiler: string, fn: CandidateCompiler): void {
  CANDIDATE_COMPILERS.set(compiler, fn);
}

/** The compiler registered for `target`. Throws rather than compiling with the wrong one. */
export function registeredCompiler(target: TargetDescription): CandidateCompiler {
  const fn = CANDIDATE_COMPILERS.get(target.compiler);
  if (!fn) {
    throw new NoCandidateCompilerError(
      `no candidate compiler for '${target.compiler}' — register one or pass a compile override`,
    );
  }
  return fn;
}

/** Score `source` for `target`+`backendId` — the target-aware entry every scoring path must
 *  use. `compile` overrides the registry (a project's own toolchain); with neither, throws
 *  rather than compiling with the wrong one. `declarations` is the candidate's synthesized
 *  declaration block (declare.ts), forwarded to the compiler seam — compilers that inject
 *  their own headers ignore it (see CandidateCompiler). */
export async function scoreSource(
  source: string,
  symbol: string,
  targetObj: string,
  target: TargetDescription,
  backendId: string,
  compile?: CandidateCompiler,
  declarations?: string,
): Promise<MatchScore> {
  const fn = compile ?? registeredCompiler(target);
  const obj = await fn(source, symbol, backendId, declarations);
  try {
    return scoreFiles(targetObj, obj, symbol);
  } finally {
    // the compiler's own scratch directory, once read (scratch.ts); a store's entry is not one
    releaseScratch(obj);
  }
}
