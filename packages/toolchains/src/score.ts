// @asmlift/toolchains — per-toolchain scorers: compile a candidate with the PINNED toolchain at the
// given codegen flags, objdiff it against a target object. Thin wrappers over compile.ts + @asmlift/cli's
// scoreObjects; use @asmlift/cli's target-dispatched `scoreSource` unless you know the target.
import { type MatchScore, scoreObjects } from '@asmlift/cli/score';
import { releaseScratch } from '@asmlift/cli/scratch';

import {
  compileCandAgbcc,
  compileCandIdoC,
  compileCandIdoPascal,
  compileCandKmc,
  compileCandPpc,
  compileCandPpcCpp,
} from './compile';
import type { MwccToolchainId } from './toolchain';

/** The candidate object's score, its directory removed once it is read. */
function scoredOnce(targetObj: string, obj: string, symbol: string): MatchScore {
  try {
    return scoreObjects(targetObj, obj, symbol);
  } finally {
    releaseScratch(obj);
  }
}

/** Compile C with agbcc, assemble to an object, and objdiff-score it against a target .o. */
export function scoreC(cSource: string, symbol: string, targetObj: string, flags: readonly string[]): MatchScore {
  return scoredOnce(targetObj, compileCandAgbcc(cSource, flags), symbol);
}

/** Compile candidate C with IDO, and objdiff-score it against a target object. */
export function scoreCMips(cSource: string, symbol: string, targetObj: string, flags: readonly string[]): MatchScore {
  return scoredOnce(targetObj, compileCandIdoC(cSource, flags), symbol);
}

/** Compile candidate IDO Pascal (`cc`→`upas`), and objdiff-score it against a target object. */
export function scorePascalMips(
  pascalSource: string,
  symbol: string,
  targetObj: string,
  flags: readonly string[],
): MatchScore {
  return scoredOnce(targetObj, compileCandIdoPascal(pascalSource, flags), symbol);
}

/** Compile candidate C with KMC GCC, and objdiff-score it against a target object. */
export function scoreCMipsGcc(
  cSource: string,
  symbol: string,
  targetObj: string,
  flags: readonly string[],
): MatchScore {
  return scoredOnce(targetObj, compileCandKmc(cSource, flags), symbol);
}

/** Compile candidate C with one CodeWarrior build, and objdiff-score it against a target object. */
export function scoreCPpc(
  mwcc: MwccToolchainId,
  cSource: string,
  symbol: string,
  targetObj: string,
  flags: readonly string[],
): MatchScore {
  return scoredOnce(targetObj, compileCandPpc(mwcc, cSource, flags), symbol);
}

/** Compile candidate C++ (`.cp`) with CodeWarrior, and objdiff-score it against the target
 *  object by its MANGLED symbol — how the C++ backend's output is judged byte-exact. */
export function scoreCppPpc(
  mwcc: MwccToolchainId,
  cppSource: string,
  symbol: string,
  targetObj: string,
  flags: readonly string[],
): MatchScore {
  return scoredOnce(targetObj, compileCandPpcCpp(mwcc, cppSource, flags), symbol);
}
