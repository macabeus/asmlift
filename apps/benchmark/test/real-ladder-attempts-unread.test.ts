// A compile whose attempts are unread (compile/real.ts `ladderCompile`, docs/vocabulary.md): once the
// stillborn verdict is in, nothing reads a rejection's attempts, so the ladder may skip a rung that
// cannot accept the candidate. What it must keep is what the row publishes and what the ranking
// reads: the object of the first rung that compiles, the richest rung's message, and whether the
// throw is a `CompilerRejection`. The ranked driver (cli rank.ts) must compile the default and the
// probes with every attempt, or the stillborn rule reads a different rejection.
//
// The one rung that cannot accept a candidate is a C++ row's context in the row's C fallback: C refuses
// that text before the candidate's first token. A rung of the row's own dialect always runs.
//
// On the real compilers, behind an observer that records every translation unit the ladder hands
// them.
import { decompileRankedParallel, enumerateRanked } from '@asmlift/cli/rank';
import { CompilerRejection, attemptsOf } from '@asmlift/core/compiler-diagnostics';
import { NoScorableCandidateError } from '@asmlift/core/rank';
import { probeIndices } from '@asmlift/core/stillborn';
import { ARMV4T_AGBCC, TOOLCHAIN_TARGETS } from '@asmlift/core/target';
import { agbccAvailable, assembleTarget, compileTargetAsm, ppcDockerAvailable } from '@asmlift/toolchains';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

import { ladderCompile, realCompilerFor } from '../src/compile/real';
import type { RealCompile } from '../src/compile/types';
import { canonicalCodegen } from '../src/toolchains';

/** a vendored context C refuses on its own: the shape of a C++ unit's context */
const CPP_CTX = 'class K { int k; };\nstruct S { int x; };\n';
/** refused by every rung */
const REFUSED = 'void f(struct S *s) { s->x = ; }\n';
const MISSING = '#include "global.h"\n';

/** `rc`, recording the translation units it is handed and the dialect of each. */
function observed(rc: RealCompile): { rc: RealCompile; compiled: { tu: string; language: 'c' | 'c++' }[] } {
  const compiled: { tu: string; language: 'c' | 'c++' }[] = [];
  return {
    compiled,
    rc: {
      ...rc,
      compileCandidate(tu, sym, cflags, language) {
        compiled.push({ tu, language });
        return rc.compileCandidate(tu, sym, cflags, language);
      },
    },
  };
}

type Outcome = { bytes: Buffer } | { message: string; rejection: boolean; labels: string[] };

/** What one ladder compile publishes: the object's bytes, read before the next compile reuses its
 *  scratch slot, or the thrown error's message and class, with its attempts' labels. */
async function outcome(compile: ReturnType<typeof ladderCompile>, source: string, unread: boolean): Promise<Outcome> {
  try {
    return { bytes: readFileSync(await compile(source, 'f', 'c', undefined, { attemptsUnread: unread })) };
  } catch (e) {
    return {
      message: (e as Error).message,
      rejection: e instanceof CompilerRejection,
      labels: e instanceof CompilerRejection ? attemptsOf(e.diagnostic).map((a) => a.label) : [],
    };
  }
}

/** `o` without the attempt `label`: what a compile that skipped that rung publishes. */
const withoutAttempt = (o: Outcome, label: string): Outcome =>
  'labels' in o ? { ...o, labels: o.labels.filter((l) => l !== label) } : o;

const COMPILE_BUDGET = 60_000;

/** agbcc standing in for a C AND C++ front end: a `c++` compile drops the C++ context's class and the
 *  candidate's linkage block (`candidateLinkage`) and compiles the rest as C, and a `c` compile is
 *  agbcc's own, which refuses the class. */
function agbccAsCpp(): RealCompile {
  const agbcc = realCompilerFor('agbcc');
  return {
    ...agbcc,
    compileCandidate(tu, sym, cflags, language) {
      const text =
        language === 'c++'
          ? tu
              .replace('class K { int k; };\n', '')
              .replace('extern "C" {\n', '')
              .replace(/\n}\n$/, '\n')
          : tu;
      return agbcc.compileCandidate(text, sym, cflags, 'c');
    },
  };
}

describe.skipIf(!agbccAvailable())('an agbcc ladder whose attempts are unread', () => {
  const cflags = canonicalCodegen('agbcc').cflags;

  test(
    "never skips a rung of the row's own dialect, even one that fails on a missing include",
    async () => {
      const runs: Outcome[] = [];
      const counts: number[] = [];
      for (const unread of [true, false]) {
        const o = observed(realCompilerFor('agbcc'));
        runs.push(await outcome(ladderCompile(o.rc, cflags, 'assembled', MISSING, 'c'), REFUSED, unread));
        counts.push(o.compiled.filter(({ tu }) => tu.includes(MISSING) && tu.includes('void f(')).length);
      }
      expect(counts).toEqual([1, 1]);
      expect(runs[0]).toEqual(runs[1]);
    },
    COMPILE_BUDGET,
  );

  test(
    "skips a C++ row's context in its C fallback, probing it once, and throws what the full ladder throws",
    async () => {
      const runs: Outcome[] = [];
      const inCtxAsC: number[] = [];
      const probes: number[] = [];
      for (const unread of [true, false]) {
        const o = observed(agbccAsCpp());
        const compile = ladderCompile(o.rc, cflags, 'assembled', CPP_CTX, 'c++');
        runs.push(await outcome(compile, REFUSED, unread));
        await outcome(compile, REFUSED.replace('s->x', 's->x '), unread);
        const asC = o.compiled.filter(({ tu, language }) => language === 'c' && tu.includes(CPP_CTX));
        inCtxAsC.push(asC.filter(({ tu }) => tu.includes('void f(')).length);
        probes.push(asC.filter(({ tu }) => !tu.includes('void f(')).length);
      }
      expect(inCtxAsC).toEqual([0, 2]);
      expect(probes).toEqual([1, 0]);
      expect(runs[1]).toMatchObject({ rejection: true });
      expect(runs[0]).toEqual(withoutAttempt(runs[1], 'vendored ctx (c)'));
    },
    COMPILE_BUDGET,
  );
});

describe.runIf(ppcDockerAvailable('mwcc_242_81'))('a CodeWarrior ladder whose attempts are unread', () => {
  test("skips a C++ row's context in its C fallback, and only there", async () => {
    const cflags = canonicalCodegen('mwcc_242_81').cflags;
    const runs: Outcome[] = [];
    const counts: { 'c++': number; c: number }[] = [];
    for (const unread of [true, false]) {
      const o = observed(realCompilerFor('mwcc_242_81'));
      runs.push(await outcome(ladderCompile(o.rc, cflags, 'assembled', CPP_CTX, 'c++'), REFUSED, unread));
      const inCtx = o.compiled.filter(({ tu }) => tu.includes(CPP_CTX) && tu.includes('void f('));
      counts.push({
        'c++': inCtx.filter(({ language }) => language === 'c++').length,
        c: inCtx.filter(({ language }) => language === 'c').length,
      });
    }
    expect(counts).toEqual([
      { 'c++': 1, c: 0 },
      { 'c++': 1, c: 1 },
    ]);
    expect(runs[1]).toMatchObject({ rejection: true });
    expect(runs[0]).toEqual(withoutAttempt(runs[1], 'vendored ctx (c)'));
  }, 120_000);
});

// The ranked driver over a ladder with a dead rung, a C++ row's context in its C fallback: the default
// and the probes reach that rung, so the stillborn rule reads the same attempts in each of them, and
// every other candidate skips it.
describe.skipIf(!agbccAvailable())('the ranked driver over a ladder with a dead rung', () => {
  const rank = async (src: string, ctx: string) => {
    const asm = compileTargetAsm(src, TOOLCHAIN_TARGETS.agbcc.canonicalFlags);
    const o = observed(agbccAsCpp());
    const ctxI = `class K { int k; };\n${ctx}`;
    const compile = ladderCompile(o.rc, canonicalCodegen('agbcc').cflags, 'assembled', ctxI, 'c++');
    const ranked = await decompileRankedParallel('f', asm, ARMV4T_AGBCC, assembleTarget(asm), {
      jobs: 1,
      worker: () => compile,
    }).catch((e: unknown) => e);
    const candidates = enumerateRanked('f', asm, ARMV4T_AGBCC, {});
    const reachedDeadRung = candidates.flatMap((c, i) =>
      o.compiled.some(({ tu, language }) => language === 'c' && tu.includes(ctxI) && tu.endsWith(`${c.source}\n`))
        ? [i]
        : [],
    );
    return { ranked, candidates, reachedDeadRung };
  };

  test(
    'stops a stillborn fan, having compiled the default and the probes in every rung',
    async () => {
      const { ranked, candidates, reachedDeadRung } = await rank(
        'extern unsigned short gX, gY; int f(int a, int b) { int r = 7; if (a || b) r = gX + a; if (b) r += gY; return r; }',
        'struct S { s32 x; };\nextern u16 gX;\nextern struct S gY;\n',
      );
      expect(ranked).toBeInstanceOf(NoScorableCandidateError);
      const notCompiled = (ranked as NoScorableCandidateError).notCompiled.length;
      expect(notCompiled).toBeGreaterThan(0);
      expect(reachedDeadRung).toEqual([0, ...probeIndices(candidates)]);
      expect(reachedDeadRung.length + notCompiled).toBe(candidates.length);
    },
    COMPILE_BUDGET,
  );

  test(
    'compiles the rest of a live fan without its dead rung',
    async () => {
      const { ranked, candidates, reachedDeadRung } = await rank(
        'extern unsigned short gX; extern int g(int, int); int f(int a, int b) { int r = 7; if (a || b) r = gX + a; if (b) r += g(a, b); return r; }',
        'extern u16 gX;\nint g(int);\n',
      );
      expect(ranked).not.toBeInstanceOf(Error);
      const { candidates: scored, dropped, withheld } = ranked as Awaited<ReturnType<typeof decompileRankedParallel>>;
      expect(scored.length + dropped.length + withheld.length).toBe(candidates.length);
      // The dead rung comes after the whole C++ ladder, so only a candidate both C++ rungs refused
      // reaches it: of those, the default and the probes compile it, and every other one skips it.
      const refused = new Set(dropped.map((d) => d.variations.join('\0')));
      const refusedAt = (i: number) => refused.has(candidates[i].variations.join('\0'));
      expect(reachedDeadRung).toEqual([0, ...probeIndices(candidates)].filter(refusedAt));
      expect(candidates.some((_, i) => refusedAt(i) && !reachedDeadRung.includes(i))).toBe(true);
    },
    COMPILE_BUDGET,
  );
});
