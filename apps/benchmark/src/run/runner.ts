// The ONE case loop: skip-if-unavailable, build, evaluate both decompilers, log, and write
// incrementally so a mid-run failure keeps prior progress. Used by the serial path, which rewrites
// its tier file after every row, and by every shard child, which appends each row to its part.
import { type BenchMeta, type DecompilerResult, type FunctionResult, rowTier } from '@asmlift/bench-schema';
import type { RankOptions } from '@asmlift/cli/rank';
import { renameSync, writeFileSync } from 'node:fs';

import { scrubObjectHeader } from '../asm-scrub';
import type { Case } from '../cases/types';
import { type EvalSpec, evaluate } from '../eval/evaluate';
import { asmliftProvenance } from '../provenance';
import { type Claimer, type PartRecord, appendPart } from './queue';

export interface Shard {
  idx: number; // 0-based shard index
  n: number; // shard count (1 = the whole set)
}

/** Parse "i/N" (the shard child's --shard). Throws on malformed input. */
export function parseShard(s: string): Shard {
  const [i, n] = s.split('/').map(Number);
  if (!Number.isInteger(i) || !Number.isInteger(n) || n < 1 || i < 0 || i >= n) {
    throw new Error(`bad --shard ${s}; want i/N with 0<=i<N`);
  }
  return { idx: i, n };
}

/** The base meta block for a result set, carrying the provenance sampled WHERE THE NUMBERS WERE
 *  PRODUCED. `merge` re-stamps `asmlift` with its own sample and cross-checks the two (see
 *  ../provenance.ts for why one sample at merge time was not enough). */
export function benchMeta(results: FunctionResult[]): BenchMeta {
  return {
    generatedAt: new Date().toISOString(),
    toolchains: [...new Set(results.map((r) => r.toolchain))],
    counts: {
      total: results.length,
      synthetic: results.filter((r) => r.tier === 'synthetic').length,
      real: results.filter((r) => r.tier === 'real').length,
    },
    asmlift: asmliftProvenance(),
  };
}

/** The per-row log line's rendering of one decompiler's outcome.
 *
 *  A gap prints `diff:<score>/<maxScore>`, NOT `diff:<score>`, because `maxScore` is not a
 *  constant of the row: it is the objdiff row count of the winning candidate's alignment, so it
 *  moves whenever the candidate does (`kleod:CountCollectedGems:agbcc` went 290/404 → 171/387
 *  between two committed artifacts). A bare numerator invites reading two runs' scores as a
 *  subtraction on a fixed scale, which is how a 17-point denominator move got attributed to
 *  capability gaps. */
export function fmt(d: DecompilerResult): string {
  if (d.outcome === 'match') {
    return 'MATCH';
  }
  if (d.outcome === 'nonmatch') {
    // `typeof`, deliberately not `=== null`: the artifact types it `number | null`, but this
    // renderer also runs over hand-built and older objects where the key is simply ABSENT, and
    // `diff:12/undefined` is a worse answer than `diff:12`.
    return typeof d.maxScore === 'number' ? `diff:${d.score}/${d.maxScore}` : `diff:${d.score}`;
  }
  if (d.outcome === 'noncompile') {
    return `noncompile(${d.compileErrors})`;
  }
  if (d.outcome === 'declined') {
    return `declined(${d.errorMarkers?.length ?? '?'} gap(s))`;
  }
  return d.outcome; // 'failed'
}

/** The per-row log line's COST note: the row's wall seconds, and the size of the fan that is most
 *  of them.
 *
 *  The seconds alone say a row took 400 s and not that it compiled 5,952 spellings to get there.
 *  The pair is the only thing on this line that is not an outcome, and it is what a round watching
 *  a run scroll past steers by when it asks whether a variation it just shipped is affordable. On
 *  a stillborn fan (core stillborn.ts) the enumerated count was NOT what the row compiled, and the
 *  note says how many were: `fan 30240 (35 compiled)`.
 *
 *  Absent on a row that never ranked (declined, failed): a bare `(1.2s)` rather than `fan 0`, which
 *  would read as a claim about the row's enumeration instead of about the run. */
export function costNote(d: DecompilerResult, secs: string): string {
  if (d.fanSize === undefined) {
    return `(${secs}s)`;
  }
  const compiled = d.fanNotCompiled === undefined ? '' : ` (${d.fanSize - d.fanNotCompiled} compiled)`;
  return `(${secs}s, fan ${d.fanSize}${compiled})`;
}

/** THE PER-ROW LINE, assembled — a round's whole live view of a run. Pinning `costNote` alone
 *  leaves the line it goes into unpinned, which is how a counted line drifts from the test that
 *  asserts its shape. Pure, so the assembled line is testable without a run. */
export function rowLine(n: number, total: number, tag: string, r: FunctionResult, secs: string): string {
  return `[${n}/${total}]${tag} ${r.id}  asmlift=${fmt(r.asmlift)} m2c=${fmt(r.m2c)}  ${costNote(r.asmlift, secs)}`;
}

/** How long a row ranks before it says so, and how often after that. A row's own line is printed
 *  when it FINISHES, so without this a row ranking for hours leaves its shard's log silent, and
 *  "stuck or slow?" cannot be read off the log. */
export const ROW_PROGRESS_SECONDS = 60;

/** The in-row line. Pure, for the test. */
export function rankProgressLine(
  id: string,
  done: number,
  total: number,
  best: { score: number; rows: number } | undefined,
  secs: number,
): string {
  return `  … ${id} still ranking: ${done}/${total} candidates${best ? `, best diff:${best.score}/${best.rows}` : ''} (${Math.round(secs)}s)`;
}

/** An `onProgress` that prints `rankProgressLine` at most once per `every` seconds, the first time
 *  `every` seconds into the row. `now` is injectable for the test. */
export function rankProgress(
  id: string,
  t0: number,
  log: (line: string) => void = console.log,
  now: () => number = Date.now,
  every = ROW_PROGRESS_SECONDS,
): NonNullable<RankOptions['onProgress']> {
  let next = t0 + every * 1000;
  return (done, total, best) => {
    const t = now();
    if (t >= next) {
      next = t + every * 1000;
      log(rankProgressLine(id, done, total, best, (t - t0) / 1000));
    }
  };
}

/** Run `cases` — or, with a `claimer`, whichever of them the tier's shared queue hands this shard
 *  (queue.ts) — writing `outPath` after every case. Returns the results.
 *
 *  WHAT IS WRITTEN. Without a claimer `outPath` is a tier file, rewritten whole after every row.
 *  With one it is the shard's part: one line appended per measured or skipped row (`appendPart`)
 *  and one more when the shard ends, each with the provenance sampled as it is written — so the
 *  part exists, and ends on a current stamp, even when the shard measured nothing.
 *
 *  `writeEmpty: false` suppresses the write while there is nothing to write — the same rule
 *  `orchestrate.ts`'s `stitch` already applies to the fanned path (`filtered && results.length
 *  === 0` returns without touching `<tier>.json`). The serial path had no such guard, and a row
 *  that is SELECTED and then SKIPPED walks straight past cli.ts's `cases.length === 0` check:
 *  `--tier synthetic --only <row> --toolchain agbcc --serial` with that toolchain unavailable
 *  wrote a 287-byte `results: []` over the tier file and then threw an error announcing the file
 *  had been "left unchanged". A shard CHILD always writes its part file (the stitcher owns
 *  `<tier>.json`), so this is the serial path's rule only.
 *
 *  With a claimer, `cases` is in plan order, a row's number is its place in the queue — so
 *  `[312/892]` reads the same in every shard's lines — and the part file also names the rows it
 *  SKIPPED, which the stitch needs to tell a skipped row from a lost one. */
export async function runCases(
  cases: Case[],
  outPath: string,
  { writeEmpty = true, claimer, tag = '' }: { writeEmpty?: boolean; claimer?: Claimer; tag?: string } = {},
): Promise<FunctionResult[]> {
  const total = cases.length;
  function* rows(): Generator<{ c: Case; k?: number }> {
    if (!claimer) {
      yield* cases.map((c) => ({ c }));
      return;
    }
    for (let k = claimer.claim(); k !== undefined; k = claimer.claim()) {
      yield { c: cases[k], k };
    }
  }
  const results: FunctionResult[] = [];
  let done = 0;
  /** cases that yielded no row, each with why: the shard finishes, then fails on these */
  const noRow: string[] = [];
  // A skipped row is a MISSING measurement, not a decompiler outcome — and 40 of them scroll past
  // unnoticed among 800 result lines. Counted here and totalled per tier by the orchestrator.
  const skippedToolchains = new Set<string>();
  let skips = 0;

  const flush = (): void => {
    if (!writeEmpty && results.length === 0) {
      return;
    }
    // written whole and renamed into place, so a run killed mid-flush leaves its previous flush
    writeFileSync(`${outPath}.tmp`, JSON.stringify({ meta: benchMeta(results), results }, null, 2));
    renameSync(`${outPath}.tmp`, outPath);
  };
  /** After a row or a skip, and once at the end: the shard's line, or the serial path's flush. */
  const write = (record: Omit<PartRecord, 'asmlift'> = {}): void =>
    claimer ? appendPart(outPath, { ...record, asmlift: asmliftProvenance() }) : flush();

  for (const { c, k } of rows()) {
    if (!c.toolchain.available()) {
      console.log(`SKIP ${c.id}: toolchain unavailable`);
      skips++;
      write({ skipped: c.id });
      skippedToolchains.add(c.toolchain.id);
      c.release?.();
      continue;
    }
    const t0 = Date.now();
    let obj: string, asm: string;
    try {
      ({ obj, asm } = c.build());
      // the objdump header names the reference object's ABSOLUTE scratch path (mkdtemp-random,
      // machine-specific); scrub it so targetAsm — and everything embedding it (scripts, m2c
      // cache keys) — is byte-stable across machines and cache generations. No parser reads
      // the header line.
      asm = scrubObjectHeader(asm);
    } catch (e) {
      // couldn't produce the scoring target — a HARNESS defect, not a decompiler outcome.
      // Finish the shard (keep the other rows), then fail loudly below: a case with no row
      // would otherwise vanish from the results without a trace.
      noRow.push(`${c.id} (target build failed)`);
      console.log(`[--/${total}] ${c.id}  BUILD-FAIL: ${firstLine(e)}`);
      c.release?.();
      continue;
    }
    const spec: EvalSpec = {
      sym: c.sym,
      addr: c.addr,
      aliases: c.aliases,
      project: c.project,
      ...rowTier(c),
      language: c.language,
      features: c.features,
      refSource: c.refSource,
      sourceUrl: c.sourceUrl,
      loc: c.loc,
      ctx: c.ctx,
      ctxRef: c.ctxRef,
      ctxProto: c.ctxProto,
      proto: c.proto,
      contextGlobals: c.contextGlobals,
      symbols: c.symbols,
      calleeBodies: c.calleeBodies?.(),
      codegen: c.codegen,
      note: c.note,
      scoringContext: c.scoringContext,
    };
    let r: FunctionResult;
    try {
      r = await evaluate(c.toolchain, spec, obj, asm, c.scorer, c.compile, rankProgress(c.id, t0));
    } catch (e) {
      // A throw out of evaluation is a HARNESS defect too (a decompiler's own failure is an
      // outcome and never reaches here), so it is handled the way a build failure is.
      noRow.push(`${c.id} (evaluation threw)`);
      console.log(`[--/${total}] ${c.id}  EVAL-FAIL: ${firstLine(e)}`);
      c.release?.();
      continue;
    }
    results.push(r);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    ++done;
    console.log(rowLine(k === undefined ? done : k + 1, total, tag, r, secs));
    write({ row: r });
    // a real row holds megabytes of context once read (cases/real.ts): give them back before the
    // next row, so a shard holds one row's inputs and not every row's it has measured
    c.release?.();
  }
  write();
  if (skips > 0) {
    // the shape the orchestrator greps for; keep the prefix and the `n/total` in step with it
    console.log(
      `SKIPPED ${skips}/${claimer ? done + skips + noRow.length : total} case(s): toolchain unavailable (${[...skippedToolchains].join(', ')})`,
    );
  }
  if (noRow.length > 0) {
    throw new Error(`${noRow.length} case(s) yielded no row — every case must yield a row: ${noRow.join(', ')}`);
  }
  return results;
}

function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split('\n')[0];
}
