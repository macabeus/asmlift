// asmlift structurer — the facts every structuring of one fn derives from the fn alone, and the memo
// that shares them: the def map, the in-edges, the dominators, the loop forest, the immediate
// post-dominators and the analysis phase (`structureFacts`, `StructureFactsMemo`). A ranked
// enumeration structures one fn under thousands of settings, and each structuring derived all six
// again.
import { Block, Fn, Op, Value, defOpMap, dominators } from '../ir/core';
import { DECLARED_VOLATILE } from '../ir/discipline';
import { type LoopForest, analyzeLoops } from '../ir/loops';
import { type AnalyzeOptions, type StructureAnalysis, analyze } from './analysis';
import { functionPostDominators, predecessorBlocks } from './cfg';
import { StructureMemoMisuse, graphShape } from './default-accepts-memo';

/** Every option of `analyze` but the two facts it is handed (`defs`, `dom`), each one stated: an
 *  option `AnalyzeOptions` gains is a compile error at the one call that builds this, so it cannot
 *  be left out of the memo's key. */
export type AnalysisSettings = Required<Omit<AnalyzeOptions, 'defs' | 'dom'>>;

/** What one structuring reads off the fn before it builds anything. `defs` and `dom` are the ones
 *  `analysis` was derived from and its closures hold. */
export interface StructureFacts {
  defs: Map<Value, Op>;
  preds: Map<Block, Block[]>;
  dom: Map<Block, Set<Block>>;
  forest: LoopForest;
  ipdom: Map<Block, Block | null>;
  analysis: StructureAnalysis;
}

type CfgFacts = Omit<StructureFacts, 'analysis'>;

function cfgFacts(fn: Fn): CfgFacts {
  const defs = defOpMap(fn);
  const preds = predecessorBlocks(fn);
  const dom = dominators(fn);
  // loop discovery (ir/loops.ts): natural loops via dominator back-edges + the nesting forest
  const forest = analyzeLoops(fn, dom);
  const ipdom = functionPostDominators(fn, forest);
  return { defs, preds, dom, forest, ipdom };
}

/** The facts of `fn` under one analysis setting, derived afresh. */
export function structureFacts(fn: Fn, returnsVoid: boolean, settings: AnalysisSettings): StructureFacts {
  const cfg = cfgFacts(fn);
  return { ...cfg, analysis: analyze(fn, returnsVoid, { defs: cfg.defs, dom: cfg.dom, ...settings }) };
}

/** A {@link StructureFactsMemo} asked about a fn it cannot answer for, or, auditing, caught holding
 *  a fact a fresh derivation disagrees with. */
export class StructureFactsMemoMisuse extends StructureMemoMisuse {
  constructor(message: string) {
    super(`StructureFactsMemo: ${message}`);
    this.name = 'StructureFactsMemoMisuse';
  }
}

/** Where two derivations of one fact differ, as a path into it; `undefined` where they agree.
 *  Blocks, ops and values (`atoms`) are compared by identity, every container around them by its
 *  contents IN ORDER (the structurer iterates these maps and sets, so an order is a spelling), and
 *  two functions are taken as equal: the caller asks them instead. */
function difference(atoms: ReadonlySet<unknown>, cached: unknown, fresh: unknown): string | undefined {
  const paired = new Map<object, object>();
  const walk = (a: unknown, b: unknown, path: string): string | undefined => {
    if (Object.is(a, b) || (typeof a === 'function' && typeof b === 'function')) {
      return undefined;
    }
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || atoms.has(a) || atoms.has(b)) {
      return path;
    }
    if (paired.get(a) === b) {
      return undefined;
    }
    paired.set(a, b);
    const entries = (x: object): [unknown, unknown][] | undefined =>
      x instanceof Map
        ? [...x.entries()]
        : x instanceof Set
          ? [...x].map((m) => [m, m])
          : Array.isArray(x)
            ? x.map((m, i) => [i, m])
            : undefined;
    const members = (x: object): [unknown, unknown][] =>
      entries(x) ?? Object.entries(x).sort(([k], [l]) => (k < l ? -1 : k > l ? 1 : 0));
    const [ea, eb] = [members(a), members(b)];
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b) || ea.length !== eb.length) {
      return path;
    }
    for (const [i, [ka, va]] of ea.entries()) {
      const at = `${path}[${typeof ka === 'object' ? i : String(ka)}]`;
      const found = walk(ka, eb[i][0], `${at}(key)`) ?? walk(va, eb[i][1], at);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return walk(cached, fresh, 'facts');
}

/** {@link difference} over two whole {@link StructureFacts}, the analysis's functions asked at
 *  every op (`emitPos`) and block (`reachFrom`, and `reachAvoiding` of itself). `memWriteBetween`
 *  is not asked: it reads the fn, `opIndex`, `opBlock` and `reachAvoiding`, and holds nothing. */
function factsDifference(fn: Fn, cached: StructureFacts, fresh: StructureFacts): string | undefined {
  const atoms = new Set<unknown>(graphShape(fn).filter((x) => typeof x === 'object'));
  const asked = (a: StructureAnalysis) => ({
    emitPos: fn.blocks.map((b) => b.ops.map((op) => a.emitPos(op))),
    reachFrom: fn.blocks.map((b) => a.reachFrom(b)),
    reachAvoiding: fn.blocks.map((b) => a.reachAvoiding(b, b)),
  });
  return difference(atoms, [cached, asked(cached.analysis)], [fresh, asked(fresh.analysis)]);
}

/** The {@link StructureFacts} of ONE fn, each derived once: the five CFG facts, and one analysis
 *  per setting (`returnsVoid`, the {@link AnalysisSettings}) and per set of ops stamped `declared`
 *  volatile, the one thing a structuring changes on the fn that the analysis reads
 *  (`stampDeclaredVolatile`, re-derived from the options' map by every structuring).
 *
 *  THE FACTS ARE SHARED, NOT COPIED: every structuring answered from the memo holds the same maps
 *  and sets, so none may leave one edited. The one edit the structurer makes (the synthetic compare
 *  `differs` puts in `defs` while it asks a test reading) is undone in a `finally`.
 *
 *  VALID WHILE THE FN IS UNCHANGED, as `DefaultAcceptsMemo` is: a fn rewritten in place
 *  (`sinkStoreTails`) needs a new memo. Asked about another fn, or about its own once a block, op or
 *  value of it was added, removed, replaced or reordered (`graphShape`), it throws
 *  {@link StructureFactsMemoMisuse} rather than answer.
 *
 *  AUDITING (`audit`, for tests: it costs more than the memo saves), every answer from the memo is
 *  derived afresh as well and compared with the one held, and a difference throws: a fact some
 *  structuring edited, or one that reads something of the fn or the options the key leaves out. */
export class StructureFactsMemo {
  readonly #shape: readonly unknown[];
  readonly #audit: boolean;
  readonly #analyses = new Map<string, StructureAnalysis>();
  #cfg: CfgFacts | undefined;
  /** How many analyses were answered from the memo. */
  hits = 0;

  constructor(
    readonly fn: Fn,
    opts: { audit?: boolean } = {},
  ) {
    this.#shape = graphShape(fn);
    this.#audit = opts.audit === true;
  }

  facts(fn: Fn, returnsVoid: boolean, settings: AnalysisSettings): StructureFacts {
    if (fn !== this.fn) {
      throw new StructureFactsMemoMisuse('asked about a fn it was not made for');
    }
    const key = `${returnsVoid}|${this.#settingsKey(settings)}|${this.#stampsOfUnchanged(fn)}`;
    const held = this.#cfg !== undefined;
    this.#cfg ??= cfgFacts(fn);
    let analysis = this.#analyses.get(key);
    if (analysis === undefined) {
      analysis = analyze(fn, returnsVoid, { defs: this.#cfg.defs, dom: this.#cfg.dom, ...settings });
      this.#analyses.set(key, analysis);
    } else {
      this.hits++;
    }
    const facts = { ...this.#cfg, analysis };
    if (this.#audit && held) {
      const differs = factsDifference(fn, facts, structureFacts(fn, returnsVoid, settings));
      if (differs !== undefined) {
        throw new StructureFactsMemoMisuse(
          `holds a fact of ${fn.name} a fresh derivation disagrees with, at ${differs}`,
        );
      }
    }
    return facts;
  }

  #settingsKey(settings: AnalysisSettings): string {
    return Object.keys(settings)
      .sort()
      .map((name) => `${name}=${String((settings as Record<string, unknown>)[name])}`)
      .join(',');
  }

  /** Which ops are stamped `declared` volatile, by position; throws where the graph is not the one
   *  the memo was made over. One pass over the fn, comparing in place: this runs per structuring. */
  #stampsOfUnchanged(fn: Fn): string {
    const shape = this.#shape;
    const stamped: number[] = [];
    let at = 0;
    let same = shape[at++] === fn.blocks.length;
    const each = (xs: readonly unknown[]): void => {
      same &&= shape[at++] === xs.length;
      for (const x of xs) {
        same &&= shape[at++] === x;
      }
    };
    let ordinal = 0;
    for (const b of fn.blocks) {
      same &&= shape[at++] === b;
      each(b.params);
      same &&= shape[at++] === b.ops.length;
      for (const op of b.ops) {
        same &&= shape[at++] === op && shape[at++] === op.opcode;
        each(op.operands);
        each(op.results);
        same &&= shape[at++] === op.successors.length;
        for (const s of op.successors) {
          same &&= shape[at++] === s.block;
          each(s.args);
        }
        if (op.attrs[DECLARED_VOLATILE] === true) {
          stamped.push(ordinal);
        }
        ordinal++;
      }
      if (!same) {
        break;
      }
    }
    if (!same || at !== shape.length) {
      throw new StructureFactsMemoMisuse(`asked about ${fn.name} after its graph was rewritten`);
    }
    return stamped.join(',');
  }
}
