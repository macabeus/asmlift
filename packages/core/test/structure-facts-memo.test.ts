// `StructureFactsMemo` hands every structuring of one fn the SAME def map, in-edges, dominators,
// loop forest, post-dominators and analysis. A structuring answered from it reads what an earlier
// one derived, so three things are pinned here: when it derives again (another analysis setting,
// another set of `declared` stamps), when it refuses to answer (another fn, a rewritten graph), and
// that its audit catches a held fact that is no longer what a fresh derivation gives.
//
// The last test is the proof the memo rests on: the whole committed corpus enumerated with the
// audit on, so every answer the memo gave there was compared with a fresh derivation.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';

import { cBackend } from '../src/backend/c';
import type { Fn } from '../src/ir/core';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { recoverTypes } from '../src/raise/recover';
import { sinkStoreTails } from '../src/raise/tailsink';
import { enumerateCandidates } from '../src/rank';
import { type AnalysisSettings, structureFacts } from '../src/structure/facts-memo';
import {
  StructureFactsMemo,
  StructureFactsMemoMisuse,
  StructureMemoMisuse,
  type StructureOptions,
  TrackedSettings,
  structure,
} from '../src/structure/structure';
import type { SymbolInfo } from '../src/symbols';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC, type TargetDescription } from '../src/target';

const fnOf = (ir: string): Fn => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  return fn;
};

// `u16 v = gVolReg; if (a0 > 0) return v; return v + 1;`: a read two arms use, which the analysis
// names, and which a map declaring `gVolReg` volatile stamps.
const TWO_ARMS = `fn arms {
^bb0(%0: s32):
  %1: u16* = gaddr {sym="gVolReg"}
  %2: u16 = load %1 {off=0, signed=false, width=2}
  %3: s32 = const {value=0}
  %4: u32 = icmp_sgt %0, %3
  cond_br %4, ^bb1(), ^bb2()
^bb1():
  ret %2
^bb2():
  %5: s32 = const {value=1}
  %6: s32 = add %2, %5
  ret %6
}
`;
// Both arms branch into the one `store; ret`, which `sinkStoreTails` copies into each of them.
const STORE_TAIL = `fn tail {
^bb0(%0: s32):
  %1: s32* = gaddr {sym="gQ"}
  %2: s32 = const {value=0}
  %3: u32 = icmp_slt %0, %2
  cond_br %3, ^bb1(), ^bb2()
^bb1():
  %4: s32 = const {value=7}
  br ^bb3(%4)
^bb2():
  %5: s32 = const {value=9}
  br ^bb3(%5)
^bb3(%6: s32):
  store %1, %6 {off=4, width=4}
  ret
}
`;
const VOLATILE = new Map<string, SymbolInfo>([['gVolReg', { name: 'gVolReg', kind: 'data', volatile: true }]]);

const OFF: AnalysisSettings = {
  rereadGlobals: false,
  materializeJoinFeeds: false,
  homeSharedAddresses: false,
  homeLoopExprs: false,
  homeDerivedReads: false,
  homeMergeFeeds: false,
  homeMergeFeedsAboveOnly: false,
  homeEscapingExtensions: false,
  readsStayWhereWritten: false,
  contractsFloatProducts: false,
};

describe('StructureFactsMemo', () => {
  test('answers the same setting with the facts it derived first', () => {
    const fn = fnOf(TWO_ARMS);
    const memo = new StructureFactsMemo(fn);
    const first = memo.facts(fn, false, OFF);
    const again = memo.facts(fn, false, { ...OFF });
    expect(memo.hits).toBe(1);
    for (const fact of ['defs', 'preds', 'dom', 'forest', 'ipdom', 'analysis'] as const) {
      expect(again[fact]).toBe(first[fact]);
    }
  });

  test('derives the analysis again per setting, over the one def map', () => {
    const fn = fnOf(TWO_ARMS);
    const memo = new StructureFactsMemo(fn);
    const first = memo.facts(fn, false, OFF);
    const settings: AnalysisSettings[] = Object.keys(OFF).map((name) => ({ ...OFF, [name]: true }));
    const seen = new Set([first.analysis]);
    for (const s of settings) {
      const facts = memo.facts(fn, false, s);
      expect(facts.defs).toBe(first.defs);
      seen.add(facts.analysis);
    }
    seen.add(memo.facts(fn, true, OFF).analysis);
    expect(seen.size).toBe(settings.length + 2);
    expect(memo.hits).toBe(0);
  });

  test('derives the analysis again once a structuring stamps a read `declared` volatile', () => {
    const fn = fnOf(TWO_ARMS);
    const memo = new StructureFactsMemo(fn, { audit: true });
    const plain = memo.facts(fn, false, OFF).analysis;
    structure(fn, { symbols: VOLATILE }, {}, undefined, memo);
    const stamped = memo.facts(fn, false, OFF).analysis;
    expect(stamped).not.toBe(plain);
    // the map gone, the stamp goes with it, and the first analysis answers again
    structure(fn, {}, {}, undefined, memo);
    expect(memo.facts(fn, false, OFF).analysis).toBe(plain);
  });

  test('a structuring answered from the memo is the one a fresh derivation spells', () => {
    const settings: StructureOptions[] = [
      {},
      { materializeJoinFeeds: true },
      { homeSharedAddresses: true },
      { symbols: VOLATILE },
      { tracked: TrackedSettings.fixed({ coalesceMergeNames: true }) },
      {},
    ];
    for (const ir of [TWO_ARMS, STORE_TAIL]) {
      const fn = fnOf(ir);
      const memo = new StructureFactsMemo(fn, { audit: true });
      for (const opts of settings) {
        expect(cBackend.emit(structure(fn, opts, {}, undefined, memo))).toBe(cBackend.emit(structure(fn, opts)));
      }
      expect(memo.hits).toBeGreaterThan(0);
    }
  });

  test('refuses another fn, and its own once the graph is rewritten', () => {
    const fn = fnOf(STORE_TAIL);
    const memo = new StructureFactsMemo(fn);
    memo.facts(fn, false, OFF);
    expect(() => memo.facts(fnOf(STORE_TAIL), false, OFF)).toThrow(StructureFactsMemoMisuse);
    expect(sinkStoreTails(fn)).toBe(true);
    expect(() => memo.facts(fn, false, OFF)).toThrow(/after its graph was rewritten/);
    expect(() => structure(fn, {}, {}, undefined, memo)).toThrow(StructureMemoMisuse);
    // a memo made over the rewritten fn answers it
    expect(() => structure(fn, {}, {}, undefined, new StructureFactsMemo(fn))).not.toThrow();
  });

  test('auditing, throws on a held fact a structuring left edited', () => {
    const edits: [string, (facts: ReturnType<typeof structureFacts>, fn: Fn) => void][] = [
      ['defs', (facts, fn) => facts.defs.set({ type: fn.blocks[0].params[0].type }, fn.blocks[0].ops[0])],
      ['preds', (facts, fn) => facts.preds.get(fn.blocks[1])!.push(fn.blocks[2])],
      ['dom', (facts, fn) => facts.dom.get(fn.blocks[1])!.delete(fn.blocks[0])],
      ['ipdom', (facts, fn) => facts.ipdom.set(fn.blocks[0], fn.blocks[1])],
      ['materialize', (facts, fn) => facts.analysis.materialize.add(fn.blocks[2].ops[1])],
      ['liveIn', (facts, fn) => facts.analysis.liveIn.get(fn.blocks[1])!.clear()],
      ['useSitesOf', (facts, fn) => facts.analysis.useSitesOf.get(fn.blocks[0].ops[1].results[0])!.reverse()],
    ];
    for (const [fact, edit] of edits) {
      const fn = fnOf(TWO_ARMS);
      const audited = new StructureFactsMemo(fn, { audit: true });
      const facts = audited.facts(fn, false, OFF);
      expect(() => audited.facts(fn, false, OFF)).not.toThrow();
      edit(facts, fn);
      expect(() => audited.facts(fn, false, OFF), fact).toThrow(StructureFactsMemoMisuse);
      // not auditing, the memo answers with what it holds: the audit is what finds the edit
      const trusting = new StructureFactsMemo(fn);
      edit(trusting.facts(fn, false, OFF), fn);
      expect(() => trusting.facts(fn, false, OFF), fact).not.toThrow();
    }
  });

  test('with none, each structuring derives its own facts', () => {
    const fn = fnOf(TWO_ARMS);
    const [a, b] = [structureFacts(fn, false, OFF), structureFacts(fn, false, OFF)];
    expect(a.defs).not.toBe(b.defs);
    expect(a.analysis).not.toBe(b.analysis);
  });
});

// THE PROOF, over the committed corpus so it runs everywhere: `enumerateCandidates` structures each
// lifted fn under every setting of its fan through one memo (two where the store-tail sink rewrites
// the fn), and with the audit on, every answer the memo gives is compared with a fresh derivation
// of all six facts. A fact one structuring left edited, or one that reads something of the fn or
// the options the memo's key leaves out, ends the enumeration with a `StructureMemoMisuse`.
const TARGET_OF: [prefix: string, target: TargetDescription][] = [
  ['agbcc-', ARMV4T_AGBCC],
  ['gcc', MIPS_GCC],
  ['ido', MIPS_IDO],
  ['mips-', MIPS_IDO],
  ['ppc-', PPC_MWCC],
  ['mwcc', PPC_MWCC],
];
const CORPUS_DIR = join(import.meta.dirname, 'corpus');
const COMMITTED = readdirSync(CORPUS_DIR)
  .filter((f) => f.endsWith('.s') || f.endsWith('.asm'))
  .flatMap((f) => {
    const target = TARGET_OF.find(([prefix]) => f.startsWith(prefix))?.[1];
    const asm = readFileSync(join(CORPUS_DIR, f), 'utf8');
    const name = (f.endsWith('.s') ? /\.globl\s+(\w+)/ : /^[0-9a-f]+ <(\w+)>:/m).exec(asm)?.[1];
    return target && name ? [{ file: f, name, asm, target }] : [];
  });
// Fixtures in runs of this many, one test each, so a slow host times out one run rather than the
// whole corpus and a failure names the fixtures it is among.
const RUN = 40;
const RUNS = Array.from({ length: Math.ceil(COMMITTED.length / RUN) }, (_, i) =>
  COMMITTED.slice(i * RUN, (i + 1) * RUN),
);

describe('the audit over the committed corpus', () => {
  // CORPUS-SIZED WORK IN A PARALLEL WORKER POOL, and the audit derives every fact twice. Alone, the
  // slowest run takes 41 s, 35 s of it one fixture (`mwcc242-swmergerank`), and the five together
  // 77 s: the timeout is that run's time under a loaded pool, not a budget.
  vi.setConfig({ testTimeout: 240_000 });
  let hits = 0;
  let enumerated = 0;

  test.each(RUNS.map((run, i) => [`${i * RUN}-${i * RUN + run.length - 1}`, run] as const))(
    'no fact the memo answered with differs from a fresh derivation (fixtures %s)',
    (_, run) => {
      for (const { name, asm, target } of run) {
        try {
          enumerateCandidates(name, asm, target, {
            auditStructureFacts: true,
            onStructureFactsShared: (n) => (hits += n),
          });
          enumerated++;
        } catch (e) {
          if (e instanceof StructureMemoMisuse) {
            throw e;
          }
          // a fixture the enumeration declines has no fan to audit
        }
      }
    },
  );

  test('and the audit was not vacuous', () => {
    // measured: 184 fixtures, 114 of them enumerated, 26,042 analyses answered from a memo
    expect(COMMITTED.length).toBeGreaterThan(150);
    expect(enumerated).toBeGreaterThan(100);
    expect(hits).toBeGreaterThan(10_000);
  });
});
