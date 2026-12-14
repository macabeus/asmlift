// Real-tier compilation dispatch: ONE table from toolchain id to its compile module. The table is
// EXHAUSTIVE over `ToolchainId`, so a new toolchain is a compile error here rather than a row that
// fails at run time.
//
// Design: the dataset VENDORS each function's preprocessed translation unit (cases/vendor.ts) —
// the compiler's actual input, frozen — so the runner needs no project checkouts. The target and every
// candidate compile at the row's codegen flags (`Case.codegen`).
import type { CandidateCompileOptions } from '@asmlift/cli/compile-command';
import { type MatchScore, scoreObjects } from '@asmlift/cli/score';
import { releaseScratch } from '@asmlift/cli/scratch';
import { type Attempt, CompilerRejection, joinAttempts } from '@asmlift/core/compiler-diagnostics';
import { declarationsKeptWithHeaders } from '@asmlift/core/declare';
import { TOOLCHAIN_TARGETS } from '@asmlift/core/target';

import { type BuiltTarget, type ToolchainId, checkedTarget } from '../toolchains';
import { agbccReal, stripPrototype } from './agbcc';
import { declarationsOnly } from './declarations';
import { gcc272Real } from './gcc272';
import { idoReal } from './ido';
import { kmcReal } from './kmc';
import { mwccReal } from './mwcc';
import type { RealCompile, RealProjectCfg, TuModel } from './types';
import { bareTypedefs, ctxTypedefPrelude } from './util';

export type { RealProjectCfg } from './types';

const REAL_COMPILERS: Record<ToolchainId, RealCompile> = {
  agbcc: agbccReal,
  'ido7.1': idoReal,
  'gcc2.7.2kmc': kmcReal,
  'gcc2.7.2': gcc272Real,
  mwcc_242_81: mwccReal('mwcc_242_81'),
  mwcc_233_163n: mwccReal('mwcc_233_163n'),
  mwcc_247_107: mwccReal('mwcc_247_107'),
};

/** Build the full translation unit: project #includes + any per-function prelude + the function.
 *  Vendor/verify time only — the runner consumes the preprocessed result. */
export function makeTU(cfg: RealProjectCfg, prependC: string, funcC: string): string {
  const inc = cfg.headers.map((h) => `#include "${h}"`).join('\n');
  return `${inc}\n${prependC ?? ''}\n${funcC}\n`;
}

export function realCompilerFor(toolchain: ToolchainId): RealCompile {
  return REAL_COMPILERS[toolchain];
}

/** The context m2c's `--context` reads, out of the context a row's candidates compile in.
 *
 *  A host `cpp` writes GNU C, which m2c's C parser reads as it is. CodeWarrior's own `-EP` keeps CodeWarrior's
 *  dialect, and the Dolphin SDK every GameCube unit includes defines inline functions around `asm { … }`
 *  blocks, which m2c refuses at the first one — so for CodeWarrior m2c gets the DECLARATIONS
 *  (`declarationsOnly`). That is everything m2c takes from a context: its reader never descends into a
 *  function body, and on the two existing real rows whose contexts carry bodies
 *  (`pokeemerald:Cmd_tryconversiontypechange`, `pokeemerald:AnimTask_FlashHealthboxOnLevelUp_Step`) m2c's
 *  output is byte-identical with the bodies removed. The candidate context keeps them: a candidate calling
 *  an inline function has to inline it. */
export function m2cContext(toolchain: ToolchainId, ctxI: string): string {
  return TOOLCHAIN_TARGETS[toolchain].family === 'mwcc' ? declarationsOnly(ctxI) : ctxI;
}

/** The compile module for a row of this toolchain in this language, refusing the pairing no
 *  toolchain implements.
 *
 *  CodeWarrior is the one compiler here that is a C AND a C++ front end; agbcc, IDO and the two
 *  GCCs have no C++ mode at all. A `c++` row on one of them would otherwise reach a `buildTarget`
 *  that simply ignores the parameter and build a C object with an UNMANGLED symbol — which scores,
 *  and publishes a number about a language the toolchain never read. */
function compilerFor(toolchain: ToolchainId, language: 'c' | 'c++'): RealCompile {
  if (language === 'c++' && TOOLCHAIN_TARGETS[toolchain].family !== 'mwcc') {
    throw new Error(`${toolchain} has no C++ front end — a c++ row needs a CodeWarrior toolchain`);
  }
  return realCompilerFor(toolchain);
}

/** Compile a vendored (preprocessed) target TU → scoring target + disassembly. The real tier's
 *  `Case.build`, and the only place its `BuiltTarget`s are born — `checkedTarget` is stated here
 *  rather than per compiler for the same reason the synthetic tier states it in `cachedBuildTarget`
 *  and not in each `TOOLCHAINS[*].buildTarget`. */
export function buildRealTarget(
  toolchain: ToolchainId,
  sym: string,
  cflags: readonly string[],
  tuI: string,
  language: 'c' | 'c++',
): BuiltTarget {
  return checkedTarget(
    compilerFor(toolchain, language).buildTarget(tuI, sym, cflags, language),
    `${toolchain} real-tier target`,
  );
}

// ── context-aware candidate scoring ────────────────────────────────────────────────────────
// A decompiler's output for a REAL function may reference the project's globals/structs; with
// only bare typedefs available, every such function would be noncompile — a harness artifact,
// not a decompiler weakness. The scorer therefore compiles a candidate in the function's VENDORED
// preprocessed context first (the same text the target compiled against), and falls back to the
// context-free rungs only for a candidate that context refuses (scoringLadder).

/** One context a candidate may be compiled in: a complete prelude, ready to be concatenated ahead of it. */
export interface ScoringRung {
  name: string;
  prelude: string;
}

/** THE CANDIDATE'S OWN DECLARATION of `sym`: the declarator its definition opens with, as a prototype.
 *  Null when the text defines no such function — a marker stub, or a C++ member definition, whose
 *  declarator is not a declaration on its own. */
export function candidateDeclarator(candC: string, sym: string): string | null {
  const definition = new RegExp(`(?:^|[;}])\\s*([^;{}]*?\\b${sym}\\s*\\([^;{}]*\\))\\s*\\{`).exec(candC);
  return definition === null ? null : definition[1].replace(/\s+/g, ' ').trim();
}

/** Whether `line` DECLARES `sym` rather than calling it: a statement ending in `;` whose text before the
 *  name is a type and nothing else. `foo();`, `x = foo(a);` and `return foo(a);` are calls, and a context
 *  is mostly function BODIES — a line-shaped rule that cannot tell them apart deletes code. */
function declaresFunction(line: string, sym: string): boolean {
  const statement = line.trim();
  const at = statement.search(new RegExp(`\\b${sym}\\s*\\(`));
  if (at < 0 || !statement.endsWith(';') || statement.includes('{')) {
    return false;
  }
  const head = statement.slice(0, at);
  return /^(?:[A-Za-z_]\w*|\*)(?:[\s*]+(?:[A-Za-z_]\w*|\*))*[\s*]+$/.test(head) && !/\b(?:return|sizeof)\b/.test(head);
}

/** The context with its own declaration of `sym` replaced by `declarator`, or null when it declares none.
 *  Any further declaration of the same function is dropped: two spellings of one signature is
 *  `redeclared` whichever of them the candidate wrote. */
export function redeclare(ctxI: string, sym: string, declarator: string): string | null {
  let replaced = false;
  const lines = ctxI.split('\n').flatMap((line) => {
    if (!declaresFunction(line, sym)) {
      return [line];
    }
    if (replaced) {
      return [];
    }
    replaced = true;
    return [`${declarator};`];
  });
  return replaced ? lines.join('\n') : null;
}

/** The scoring ladder for ONE real function, tried in order: the first rung a candidate compiles in is the
 *  world it is scored in. What the ladder is depends on the row's translation unit (`tu`):
 *
 *  ASSEMBLED — the vendored context first, where the row has one, then the context-free rungs for a
 *  candidate it refuses:
 *    1. vendored ctx: the function's preprocessed context — its real types, extern globals and the
 *       callees' prototypes, with the prototype of `sym` itself stripped (the candidate's definition
 *       must be the only one) and the typedefs that context does not itself define added back
 *       (ctxTypedefPrelude — the SAME helper decomp-config.ts materializes into the reproduction's
 *       ctx.i);
 *    2. bare typedefs: asmlift's typedef family, each name spelled as the vendored context spells it
 *       (bareTypedefs), enough for a candidate that names nothing else of the project;
 *    3. + manifest prependC (skipping those typedefs when that prelude owns `u8` already).
 *  The context leads for the unit's reason below: the target was built with that context in front of
 *  it, and a poorer world compiles the same source to other code. Measured on every assembled row's
 *  published winners, on four compilers: in the bare rung each callee is declared implicitly `int`, so
 *  `ac-decomp:mPr_SetPossessionItem` loses the `clrlwi` its unit puts after a `u16` callee's result
 *  (bare 5/57, its context 13/59); and mwcc addresses a function's float literals by what read-only
 *  data precedes them, which an inline `sqrtf`'s static constants do in `check_percent_abs`'s unit and
 *  nothing does in the bare rung (bare 10/39, its context instruction-identical). So the bare score of
 *  a source is no statement about the real unit, either way. A row with no vendored context (none of the
 *  421 today) keeps the two context-free rungs alone, in the same order.
 *
 *  UNIT — the unit first, because the unit is where the game's function was compiled and a poorer world
 *  compiles the same source to other code. Measured on Mario Party 4: `BoardRandMod`'s own source
 *  compiles under bare typedefs, with `BoardRand` implicitly declared and CALLED where the game inlines
 *  it (score 16), and matches only in its unit; `fn_1_77A4`'s scores 1 and 0 the same way. So:
 *    1. unit context: the vendored context VERBATIM, with the typedefs it lacks added. The function's own
 *       prototype stays: the unit's earlier code calls the function through it (`HuDvdErrorWatch` twice,
 *       `fn_1_C2BC` four times), and without it each call declares the function implicitly and its
 *       definition is `redeclared`;
 *    2. the same unit, with that one declaration REPLACED by the candidate's own. A decompiler recovers a
 *       signature, and two ABI-identical spellings of it are not the same text: `u32 BoardRandMod(u32)`
 *       against `s32 BoardRandMod(u32 arg0)` is `redeclared` in rung 1, so rung 1 alone scores the
 *       SIGNATURE and not the code. The benchmark judges codegen — which is why the assembled ladder
 *       strips the prototype outright — and the unit cannot simply drop it, because the unit's earlier
 *       callers would then declare the function implicitly. Replacing it keeps the unit a world the
 *       project could compile, with the candidate's own signature in it. The rung costs a compile only
 *       for a candidate rung 1 refused, and it is one rule for both decompilers: m2c reads its signature
 *       from the project's header on 32 of these 42 rows, asmlift is told only whether the row returns
 *       void, and without this rung that difference alone decides noncompile;
 *    3. bare typedefs, spelled as the unit spells them, for a candidate the unit refuses.
 *
 *  Every rung re-provides `NULL`: the vendored context is PREPROCESSED, so the standard macro is
 *  expanded away, and a candidate spelling a null check the idiomatic way (`p != NULL`, as m2c
 *  does) would fail to compile purely for that while a `p != 0` candidate (as asmlift emits)
 *  would not. Both decompilers are judged on the code, not on this artifact.
 *
 *  EXPORTED because the reproduction scripts must materialize the very rung the harness used —
 *  see resolveScoringPrelude. */
export function scoringLadder(
  tu: TuModel,
  prependC: string,
  ctxI: string,
  sym: string,
  /** the candidate about to be compiled — the unit's second rung is written from its signature, and a
   *  caller with no candidate in hand (a declined row's reproduction) gets the ladder without it */
  candC?: string,
): ScoringRung[] {
  // The typedefs as the project spells them (bareTypedefs): a rung without the context is still the
  // project's world in its integer types, or it scores a spelling of the game's own source as a miss.
  const typedefs = bareTypedefs(ctxI);
  const bare = { name: 'bare typedefs', prelude: `${typedefs}\n` };
  if (tu === 'unit') {
    const own = candC === undefined ? null : candidateDeclarator(candC, sym);
    const redeclared = own === null ? null : redeclare(ctxI, sym, own);
    return [
      { name: 'unit context', prelude: `${ctxTypedefPrelude(ctxI)}${ctxI}\n` },
      ...(redeclared === null
        ? []
        : [{ name: "unit context, the candidate's signature", prelude: `${ctxTypedefPrelude(ctxI)}${redeclared}\n` }]),
      bare,
    ].map(withNull);
  }
  // All or nothing: a prependC that declares SOME of the family but not `u8` gets the whole family
  // again. mwcc accepts an identical redeclaration, but ido7.1's cfe rejects even that. So on the 18
  // af rows whose prependC declares `s32`, `s16` or `s8` without `u8`, this rung never compiles, and
  // a candidate the vendored ctx and the bare rung both refuse is refused here too. That costs a
  // compile, not a score. Skipping the
  // family per name (as ctxTypedefPrelude does) would revive the rung and move those rows' scores.
  const proDefsU8 = /typedef\s+unsigned\s+char\s+u8\b/.test(prependC);
  return [
    ...(ctxI ? [{ name: 'vendored ctx', prelude: `${ctxTypedefPrelude(ctxI)}${stripPrototype(ctxI, sym)}\n` }] : []),
    bare,
    { name: '+ manifest prependC', prelude: `${proDefsU8 ? '' : typedefs}\n${prependC}\n` },
  ].map(withNull);
}

const withNull = (r: ScoringRung): ScoringRung => ({ ...r, prelude: `#define NULL ((void *)0)\n${r.prelude}` });

/** THE CANDIDATE, GIVEN THE LINKAGE ITS TARGET SYMBOL HAS — the C++ row's half of the ladder.
 *
 *  A C++ row's target symbol is MANGLED (`Vec::dot(Vec*)` → `dot__3VecFP3Vec`), and objdiff aligns
 *  a candidate to its target by that exact string. A decompiler writing a C-shaped function NAMED
 *  by the mangled symbol — which is what m2c's `ppc-mwcc-c++` target emits, `this` named and all —
 *  mangles a SECOND time under the C++ front end: measured, `dot__3VecFP3Vec` compiles to
 *  `dot__3VecFP3Vec__FP3VecP3Vec`, and the row would publish a noncompile about nothing.
 *
 *  So a C++ row's candidate is compiled with C language linkage, and that is ONE rule for both
 *  decompilers rather than a per-tool shim: a genuine member definition — what asmlift's C++
 *  backend emits — keeps its normal mangling inside the block, which is what the standard says and
 *  what mwcceppc was measured to do (`int Vec::dot(Vec*o){…}` inside `extern "C"` still exports
 *  `dot__3VecFP3Vec`). The block wraps the CANDIDATE alone, never the prelude: the vendored rung is the
 *  project's own preprocessed C++ context, and templates inside a linkage block are ill-formed. */
export function candidateLinkage(language: 'c' | 'c++', candC: string): string {
  return language === 'c++' ? `extern "C" {\n${candC}\n}\n` : `${candC}\n`;
}

/** THE DIALECTS a row's candidate may be compiled in, the row's own first.
 *
 *  A C++ row gets a second: PLAIN C. Its target's symbol is the mangled string, and a C compile
 *  exports whatever name the candidate is written with — so a C-shaped candidate named by the
 *  mangled symbol aligns either way. It catches text the C++ front end refuses for a reason nothing
 *  upstream knew to spell around; it is NOT where a reserved word is answered, because this rung
 *  cannot reach the row's own C++ context and a row that falls to it loses every class the context
 *  declares. m2c's `this` receiver is renamed at the source instead (eval/m2c.ts `renameReceiver`).
 *
 *  SOUND, measured rather than assumed: on `pikmin:getFlag__11ResultFlagsFi` at that unit's real
 *  flags, the same C-shaped candidate compiled `-lang=c++` inside the linkage block and compiled
 *  `-lang=c` produce BYTE-IDENTICAL 712-byte objects and score 7/13 either way. THE RISK IS STATED:
 *  that is one row at one flag set, so the row's own dialect is always tried first and C is reached
 *  only for text the C++ front end REFUSED — text which is therefore not C++ at all. */
const candidateDialects = (language: 'c' | 'c++'): readonly ('c' | 'c++')[] =>
  language === 'c++' ? ['c++', 'c'] : ['c'];

/** Compile a candidate up the row's scoring ladder, returning the object of the FIRST
 *  prelude that compiles. The context is what lets an emission referencing project types/GLOBALS
 *  compile at all — the same context m2c is scored in, so asmlift's real-tier scoring is
 *  symmetric. Throws if none compile. */
export function makeRealCompile(
  toolchain: ToolchainId,
  cflags: readonly string[],
  tu: TuModel,
  prependC: string,
  ctxI: string,
  language: 'c' | 'c++',
) {
  return ladderCompile(compilerFor(toolchain, language), cflags, tu, prependC, ctxI, language);
}

/** `makeRealCompile` over an explicit compile module — the seam its tests hand a fake to. */
export function ladderCompile(
  rc: RealCompile,
  cflags: readonly string[],
  tu: TuModel,
  prependC: string,
  ctxI: string,
  language: 'c' | 'c++',
) {
  // `deadPrelude`'s answer per dialect and prelude, which is all it depends on
  const deadPreludes = new Map<string, DeadRung | null>();
  /** Whether a compile whose attempts are unread may skip `ladder[i]`: a rung that cannot accept any
   *  candidate. Null for a rung that has to run.
   *
   *  In the row's own dialect that is a rung that fails on one of its own includes, and never the
   *  first, whose complaint a candidate compiled nowhere publishes. In the FALLBACK dialect (C, for a
   *  C++ row) it is also any rung the compiler refuses with nothing after it: the prelude there is
   *  text written for the other language — the C++ row's preprocessed context, or a prependC
   *  declaring classes — and its first error comes before the candidate's first token, which cannot
   *  cure it. Measured on the corpus's 43 C++ rows: their vendored context and their prependC are
   *  each refused alone as C on all 43, so a C-shaped candidate paid a compile of the context that
   *  was certain to fail (about 1.6 s each on pikmin) before it reached the bare rung; the probe
   *  pays it once per row instead. */
  const deadRung = (ladder: readonly ScoringRung[], i: number, dialect: 'c' | 'c++'): DeadRung | null => {
    const rung = ladder[i];
    const foreign = dialect !== language;
    if (!foreign && (i === 0 || includesOf(rung.prelude).length === 0)) {
      return null;
    }
    const key = `${dialect}\0${rung.prelude}`;
    if (!deadPreludes.has(key)) {
      deadPreludes.set(key, deadPrelude(rc, rung.prelude, cflags, dialect, foreign));
    }
    return deadPreludes.get(key)!;
  };
  return async (
    candC: string,
    sym: string,
    _backendId?: string,
    declarations?: string,
    options?: CandidateCompileOptions,
  ): Promise<string> => {
    // The candidate's ADDRESS-CAST MACRO defines ride every rung. Every rung here is a headers
    // world — the context-free rungs are asmlift's own prelude, the vendored one the project's
    // PREPROCESSED context —
    // and none of them can contain a macro, so a macro-named candidate is `undeclared identifier`
    // without this. So do its global register variables, whose names the lift made up and no context
    // declares, and its FITTED callee declarations (`float g1(float); /* fitted */`), for a callee
    // the context does not declare. The rest of the synthesized block stays dropped: the context
    // owns it (core declare.ts `declarationsKeptWithHeaders`).
    const kept = declarationsKeptWithHeaders(declarations);
    // Each dialect's complaint in the RICHEST context, because a row that compiles nowhere PUBLISHES
    // this text as its error markers: the project's own context is where the candidate had to compile,
    // and bare typedefs fail on every project type. The fallback dialect is a harness convenience, and a
    // C++ candidate handed to the C parser fails on the word `class` — a diagnostic about the harness's
    // ladder, not about the decompiler's output.
    const failed = new Map<'c' | 'c++', Error>();
    // EVERY rung's diagnostic, one ATTEMPT each (core `joinAttempts`), for the ranking driver's
    // stillborn rule. That rule compares what two candidates were rejected FOR, and the richest rung
    // alone cannot say: when it fails for a reason the candidate has no hand in — the corpus's shape
    // is cpp's `global.h: No such file or directory` — every candidate carries its one sentence, the
    // fan reads as rejected "for the same reason", and the product of two variations that each cure
    // one of the poorer rung's errors is never compiled. The rule reads the attempts apart, so a
    // dead rung stops no fan that another rung still tells apart. A compile whose attempts are unread
    // (`CandidateCompiler`) skips the rungs `deadRung` names.
    const rejections: Attempt[] = [];
    let transient = false;
    const ladder = scoringLadder(tu, prependC, ctxI, sym, candC);
    const richest = richestRung(ladder);
    // The whole context ladder in the row's own dialect BEFORE the fallback dialect is tried at
    // all: a richer context is the ordinary reason a candidate compiles, and paying for the
    // fallback first would double every C++ row's compiles to answer a rarer question.
    climb: for (const dialect of candidateDialects(language)) {
      const body = candidateLinkage(dialect, candC);
      for (const [i, rung] of ladder.entries()) {
        const dead = options?.attemptsUnread === true ? deadRung(ladder, i, dialect) : null;
        if (dead !== null) {
          // skipped or run, a dead rung ends the climb where running it would have
          transient ||= !dead.rejection;
          if (!dead.rejection) {
            break climb;
          }
          continue;
        }
        try {
          return rc.compileCandidate(`${rung.prelude}${kept}${body}`, sym, cflags, dialect);
        } catch (e) {
          // A rung that did not run to completion leaves the candidate UNDECIDED, whatever the
          // other rungs said: the thrown error is then no `CompilerRejection`, and the ranking
          // driver's stillborn rule treats it as the transient it is. The climb STOPS there. A
          // poorer rung that compiled the candidate would publish its score in a world the row's
          // target was not built in, and only because this host had a bad minute: on the ac-decomp
          // row check_percent_abs, a transient in the vendored context turned a match into the bare
          // rung's 10/39. Measured over every real row's published sources, no error of this class
          // comes before the rung that compiles them. The ones that are not transient (a missing
          // include, which the host cpp of the IDO and gcc 2.7.2 lanes reports as a plain Error) are
          // each in a manifest rung, the ladder's last.
          transient ||= !(e instanceof CompilerRejection);
          if (e instanceof CompilerRejection) {
            rejections.push({ label: `${rung.name} (${dialect})`, diagnostic: e.diagnostic });
          }
          if (rung === richest) {
            failed.set(dialect, e instanceof Error ? e : new Error(String(e)));
          }
          if (!(e instanceof CompilerRejection)) {
            break climb;
          }
        }
      }
    }
    const lastErr = failed.get(language);
    if (lastErr === undefined) {
      throw new Error('candidate did not compile in any context');
    }
    if (!(lastErr instanceof CompilerRejection)) {
      throw lastErr;
    }
    if (transient) {
      throw new Error(lastErr.message);
    }
    throw new CompilerRejection(lastErr.message, joinAttempts(rejections));
  };
}

/** A rung that cannot accept a candidate. `rejection` is whether running it would have thrown a
 *  `CompilerRejection` or a plain `Error`, which the ladder's thrown error keeps. */
interface DeadRung {
  rejection: boolean;
}

/** Each `#include` of a prelude: the header it names, and its line counted from 1. A rung's prelude
 *  opens the candidate's translation unit, so that is the line a compiler reports the include at. */
function includesOf(prelude: string): { header: string; line: number }[] {
  return prelude.split('\n').flatMap((text, k) => {
    const m = /^\s*#\s*include\s*(?:"([^"\n]+)"|<([^>\n]+)>)/.exec(text);
    return m === null ? [] : [{ header: m[1] ?? m[2], line: k + 1 }];
  });
}

/** A missing include, reported where it is included: gcc's cpp at `<file>:<line>:<column>:`, and
 *  mwcc in a record that echoes the line before the message. A message with no line (`cc1: fatal
 *  error: …/c.i: No such file or directory`, a compile whose own input went missing) names no
 *  include. */
const MISSING_INCLUDE: readonly RegExp[] = [
  /:(?<line>\d+):(?:\d+:)? fatal error: (?<header>[^\r\n]+): No such file or directory\r?$/gm,
  /^#\s+(?<line>\d+): [^\r\n]*\r?\n#\s+Error:[^\r\n]*\r?\n#\s+the file '(?<header>[^'\r\n]+)' cannot be opened/gm,
];

/** Whether a compile of `prelude` failed on one of the prelude's own includes: a diagnostic that
 *  names the header an `#include` of the prelude names, at that include's line. */
export function failsOnOwnInclude(prelude: string, diagnostic: string): boolean {
  const includes = includesOf(prelude);
  return MISSING_INCLUDE.some((re) =>
    [...diagnostic.matchAll(re)].some((m) =>
      includes.some((inc) => inc.header === m.groups!.header && inc.line === Number(m.groups!.line)),
    ),
  );
}

/** The prelude compiled with nothing after it: dead when it fails on one of its own includes. The
 *  preprocessor reaches that include before anything appended to the prelude and fails it the same
 *  way, and a reported error fails the compile, so the prelude refuses every candidate. Null when
 *  it compiles or fails for anything else: an error a candidate might not hit, or a failure of
 *  this one compile. */
function deadPrelude(
  rc: RealCompile,
  prelude: string,
  cflags: readonly string[],
  dialect: 'c' | 'c++',
  /** the prelude is written for another language than `dialect` (deadRung): any rejection kills it */
  foreign = false,
): DeadRung | null {
  try {
    releaseScratch(rc.compileCandidate(prelude, 'asmlift_dead_rung_probe', cflags, dialect));
    return null;
  } catch (e) {
    if (foreign && e instanceof CompilerRejection) {
      return { rejection: true };
    }
    const text = `${e instanceof Error ? e.message : String(e)}\n${e instanceof CompilerRejection ? e.diagnostic : ''}`;
    return failsOnOwnInclude(prelude, text) ? { rejection: e instanceof CompilerRejection } : null;
  }
}

/** Which rung of the ladder a KNOWN source actually compiles in — i.e. the world the harness
 *  scored that source in. `bench target` replays it over a published row's winning source so the
 *  reproduction script grades where the benchmark graded: materializing the richest rung
 *  unconditionally is wrong whenever the source fell past it, because a richer context can
 *  REJECT what a poorer one accepts (a project prototype vs. the candidate's implicitly-declared
 *  call). Costs 1–3 candidate compiles. Falls back to the richest rung when every rung REJECTS
 *  the source — the same context today's unconditional materialization would have used — and
 *  throws when one did not run to completion, as the scoring ladder stops there (ladderCompile):
 *  the rung after it is not where the harness scored the source. */
export function resolveScoringPrelude(
  toolchain: ToolchainId,
  cflags: readonly string[],
  tu: TuModel,
  prependC: string,
  ctxI: string,
  sym: string,
  candC: string,
  language: 'c' | 'c++',
  /** the lines of the candidate's block every rung keeps (core `declarationsKeptWithHeaders`: its
   *  address-cast macro defines, global register variables and fitted callee declarations; see
   *  makeRealCompile), and replaying the ladder WITHOUT them would fail every rung and pick the
   *  wrong one */
  macros = '',
): { rung: ScoringRung; language: 'c' | 'c++' } {
  const rc = compilerFor(toolchain, language);
  const ladder = scoringLadder(tu, prependC, ctxI, sym, candC);
  // The DIALECT is replayed with the rung, for the same reason the rung is replayed at all: a C++
  // row whose source only compiles as C was scored as C, and a reproduction that states the row's
  // dialect would refuse the very source the benchmark published.
  for (const dialect of candidateDialects(language)) {
    const body = candidateLinkage(dialect, candC);
    for (const rung of ladder) {
      try {
        releaseScratch(rc.compileCandidate(`${rung.prelude}${macros}${body}`, sym, cflags, dialect));
        return { rung, language: dialect };
      } catch (e) {
        if (!(e instanceof CompilerRejection)) {
          throw new Error(
            `the ${rung.name} (${dialect}) compile did not run to completion, so the rung this source ` +
              `was scored in is undecided; run it again: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    }
  }
  return { rung: richestRung(ladder), language };
}

/** The richest rung of a ladder, which is its first on both translation-unit models: the project's own
 *  context where the row has one. A candidate is scored there when it compiles there, and a candidate
 *  that compiles nowhere publishes its complaint there. */
export const richestRung = (ladder: readonly ScoringRung[]): ScoringRung => ladder[0];

/** A context-aware Scorer (real tier): compile the candidate in project context, then objdiff it
 *  against the target. Shares makeRealCompile so asmlift and m2c compile in the identical context. */
export function makeRealScorer(
  toolchain: ToolchainId,
  cflags: readonly string[],
  tu: TuModel,
  prependC: string,
  ctxI: string,
  language: 'c' | 'c++',
) {
  const compile = makeRealCompile(toolchain, cflags, tu, prependC, ctxI, language);
  return async (candC: string, sym: string, targetObj: string): Promise<MatchScore> => {
    const obj = await compile(candC, sym);
    try {
      return scoreObjects(targetObj, obj, sym);
    } finally {
      releaseScratch(obj);
    }
  };
}
