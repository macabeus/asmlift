// The fanned-out run's ROW QUEUE: which rows a tier measures, in what order, which shard took each,
// and — after an interruption — which are already done. One directory per tier, beside the tier
// file it will be stitched into:
//
//   results/.<tier>.run/plan.json          the rows, in claim order, and the tree they were planned on
//   results/.<tier>.run/claims/<k>         row k taken — created exclusively (O_EXCL), never rewritten
//   results/.<tier>.run/heavy-token        held by the one shard ranking a big fan (see `claimer`)
//   results/.<tier>.run/part-<g>-<s>.jsonl what shard s of generation g finished or skipped, one line per row
//
// WHY A QUEUE. A tier ends when its dearest row ends, whatever the scheduling; what the scheduling
// decides is whether the other shards finish the rest of the tier meanwhile. With a fixed slice per
// shard they cannot: the rows are handed out at spawn time. With a queue each shard takes the next
// unclaimed row, so a shard is idle only once the queue is empty.
//
// WHY EXCLUSIVE FILES. The shard children are separate `tsx` processes that block their event loop
// in `spawnSync` for every compile they run on their own thread, so a message from the parent could not be read while a row
// runs; `open(…, 'wx')` is atomic on a local filesystem and needs no reader. The same files are the
// journal: a claim no part file finished is a row that was in flight when the run died, and
// `--resume` re-queues exactly those.
import type { BenchOutput, FunctionResult } from '@asmlift/bench-schema';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { realRowIdentities } from '../cases/manifests';
import { RESULTS_DIR } from '../config';
import { readWorktreeArtifact, rekeyToCurrent } from '../report/committed';
import type { Tier } from './orchestrate';

export const runDir = (tier: Tier, root = RESULTS_DIR): string => join(root, `.${tier}.run`);

/** The environment variable a shard child reads its orchestrator's pid from (see `claimer`). */
export const ORCHESTRATOR_PID_ENV = 'ASMLIFT_BENCH_ORCHESTRATOR_PID';

/** What a plan was made FROM. A resume against a different tree or a different selection would
 *  stitch rows two trees measured into one tier file, and nothing downstream could tell. */
export interface PlanKey {
  commit: string;
  only?: string;
  project?: string;
  toolchain?: string;
}

export interface Plan extends PlanKey {
  /** row ids in claim order */
  ids: string[];
  /** indices into `ids` of the rows with a BIG fan (`BIG_FAN` candidates or more in the committed
   *  artifact): `claimer` hands out one of them at a time across every shard. Absent in a plan
   *  written before the field existed, which is then claimed with no such limit. */
  heavy?: number[];
}

/** A fan of this many candidates or more is a BIG fan. One shard ranking the corpus's largest
 *  (64,320) measured 2.93 GB over its process tree, above the `SHARD_BYTES` a shard is admitted at,
 *  and the claim order hands out the dearest rows first — so at `--jobs N` the N largest fans ran
 *  together, and a `--jobs 2` run was killed for low memory (docs/bench-cost.md §5). The four rows
 *  at or above this size are 64,320 / 51,040 / 44,640 / 11,616; the next is under 10,000. */
export const BIG_FAN = 10_000;

/** A part file as a shard wrote it WHOLE, before parts were appended to (`PartRecord`): the tier
 *  file's shape, plus the rows it SKIPPED (toolchain unavailable). Still read, so a run started on
 *  the older shape can be resumed. */
export interface PartFile extends BenchOutput {
  skipped?: string[];
}

type Stamp = BenchOutput['meta']['asmlift'];

/** One line of a shard's part file: a row it measured, a row it SKIPPED (toolchain unavailable, so
 *  the stitch can tell a skipped row from a lost one), or neither — the line a shard ends on. Each
 *  carries the provenance sampled when it was written; the part's stamp is its LAST line's. */
export interface PartRecord {
  row?: FunctionResult;
  skipped?: string;
  asmlift?: Stamp;
}

/** Append one record to a shard's part file, as one line.
 *
 *  WHY APPENDED. The part used to be one JSON document rewritten whole after every row, so a shard
 *  serialised every row it had measured once per row it measured: quadratic in the rows, and the
 *  tier's dearest rows — megabytes each — are claimed first and so were rewritten the most often. */
export function appendPart(path: string, record: PartRecord): void {
  appendFileSync(path, `${JSON.stringify(record)}\n`);
}

/** The claim order: rows whose price the committed artifact does NOT record first, then the rest by
 *  its `rankSeconds`, dearest first; ties keep dataset order.
 *
 *  Unpriced first, because an unpriced row is new or declined last time — and a row that declined
 *  last time and ranks now is the one row nobody has priced, possibly the tier's dearest. Starting
 *  it last would put its whole ranked pass after the rest of the tier. */
export function claimOrder(ids: readonly string[], rankSeconds: ReadonlyMap<string, number>): string[] {
  const at = new Map(ids.map((id, i) => [id, i]));
  const cost = (id: string): number => rankSeconds.get(id) ?? Infinity;
  return [...ids].sort((a, b) => cost(b) - cost(a) || at.get(a)! - at.get(b)!);
}

/** Current row id → the ranked pass's seconds, off an artifact's rows, re-keyed to the current
 *  dataset so a renamed row keeps its price. */
export function recordedRankSeconds(results: readonly FunctionResult[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, r] of rekeyToCurrent(results, realRowIdentities())) {
    if (typeof r.asmlift?.rankSeconds === 'number') {
      out.set(id, r.asmlift.rankSeconds);
    }
  }
  return out;
}

/** Current row id → the tier of every row whose recorded fan is a BIG one (`BIG_FAN`), re-keyed as
 *  `recordedRankSeconds` is. A row with no recorded `fanSize` — new, or declined last time — is not
 *  in it: nobody has counted its fan. */
export function recordedBigFans(results: readonly FunctionResult[]): Map<string, FunctionResult['tier']> {
  const out = new Map<string, FunctionResult['tier']>();
  for (const [id, r] of rekeyToCurrent(results, realRowIdentities())) {
    if (typeof r.asmlift?.fanSize === 'number' && r.asmlift.fanSize >= BIG_FAN) {
      out.set(id, r.tier);
    }
  }
  return out;
}

export interface CommittedPrices {
  seconds: Map<string, number>;
  /** the rows with a big fan, and the tier each is in */
  bigFans: Map<string, FunctionResult['tier']>;
  unreadable?: string;
}

let committed: CommittedPrices | undefined;

/** The committed artifact's prices, and why there are none when it will not parse — the caller
 *  says so and plans in dataset order. Read once per process: the admission check and the plan ask
 *  for it in turn, and only the two maps are kept, not the artifact's rows. */
export function committedPrices(): CommittedPrices {
  if (committed === undefined) {
    const a = readWorktreeArtifact();
    committed = a.results
      ? { seconds: recordedRankSeconds(a.results), bigFans: recordedBigFans(a.results) }
      : { seconds: new Map(), bigFans: new Map(), ...(a.unreadable ? { unreadable: a.unreadable } : {}) };
  }
  return committed;
}

/** The plan indices of `ids` that name a big fan, in plan order. */
export const heavyIndices = (ids: readonly string[], bigFans: { has(id: string): boolean }): number[] =>
  ids.flatMap((id, k) => (bigFans.has(id) ? [k] : []));

/** Does a run over `tiers` hold a big fan? `ids` are the selected rows of a scoped run, and
 *  undefined for a run of whole tiers, which holds every big fan of those tiers. */
export function selectionHoldsBigFan(
  tiers: readonly Tier[],
  ids: readonly string[] | undefined,
  bigFans: ReadonlyMap<string, FunctionResult['tier']> = committedPrices().bigFans,
): boolean {
  return ids === undefined ? [...bigFans.values()].some((t) => tiers.includes(t)) : ids.some((id) => bigFans.has(id));
}

export function writePlan(dir: string, plan: Plan): void {
  mkdirSync(join(dir, 'claims'), { recursive: true });
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2));
}

export function readPlan(dir: string): Plan | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')) as Plan;
  } catch {
    return undefined;
  }
}

/** The plan's rows as this tree's cases, in plan order. Throws on a plan row this tree does not
 *  select: that plan was made on another tree or selection. */
export function planCases<C extends { id: string }>(dir: string, cases: readonly C[]): C[] {
  const plan = readPlan(dir);
  if (plan === undefined) {
    throw new Error(`no plan in ${dir} — the orchestrator writes it before spawning a shard`);
  }
  const byId = new Map(cases.map((c) => [c.id, c]));
  return plan.ids.map((id) => {
    const c = byId.get(id);
    if (c === undefined) {
      throw new Error(`the plan in ${dir} names ${id}, which this tree does not select`);
    }
    return c;
  });
}

/** Why `plan` cannot be resumed under `key`, or undefined when it can. */
export function resumeRefusal(plan: Plan | undefined, key: PlanKey): string | undefined {
  if (plan === undefined) {
    return 'this tier has no unfinished run — its last run finished, or none was fanned out. Narrow --tier to the tier that has one';
  }
  if (key.commit === 'unknown' || plan.commit === 'unknown') {
    return 'git cannot say which commit this tree is, so a resume cannot be checked against the one the unfinished run measured';
  }
  if (plan.commit !== key.commit) {
    return `the unfinished run measured ${plan.commit.slice(0, 8)} and HEAD is ${key.commit.slice(0, 8)}: its rows and this tree's would be stitched into one tier file`;
  }
  for (const f of ['only', 'project', 'toolchain'] as const) {
    if (plan[f] !== key[f]) {
      return `the unfinished run selected --${f} ${plan[f] ?? '(none)'} and this one --${f} ${key[f] ?? '(none)'}`;
    }
  }
  return undefined;
}

/** Takes the next unclaimed row, across every process claiming from the same directory. */
export interface Claimer {
  /** the claimed row's index into the plan, or undefined when the queue is spent */
  claim(): number | undefined;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export const heavyTokenPath = (dir: string): string => join(dir, 'heavy-token');

/** Remove a token a killed shard left behind. The ORCHESTRATOR's step, once, before it spawns a
 *  shard, on a fresh run and on a `--resume` alike: a shard never breaks a token, because from
 *  inside the queue a dead holder and a holder still ranking look the same. */
export function clearHeavyToken(dir: string): void {
  rmSync(heavyTokenPath(dir), { force: true });
}

/** Create `path` exclusively holding `who`; false when it already exists. */
function createExclusive(path: string, who: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw e;
    }
    return false;
  }
  writeFileSync(fd, who);
  closeSync(fd);
  return true;
}

/** A claimer over the plan in `dir`. It stops claiming once the orchestrator named by
 *  `ORCHESTRATOR_PID_ENV` is gone: a `kill -9` of the orchestrator orphans its shards, and an
 *  orphan still claiming would race the next `--resume` for the same rows, writing into a
 *  generation that has already been stitched.
 *
 *  ONE BIG FAN AT A TIME. A row the plan lists as `heavy` is claimed only by the process holding
 *  the directory's `heavy-token`, a file created exclusively like a claim. The holder keeps it
 *  while it ranks the row and gives it back at the start of its next `claim()`. A claimer that
 *  meets a heavy row while another holds the token passes it over, takes the next row that is not
 *  heavy, and tries the passed-over rows first on every later call. Once only heavy rows are left
 *  and the token is held elsewhere it returns undefined: the holder's own next calls take them, one
 *  after the other. So the run's memory peak holds one big fan, never `--jobs` of them, at the
 *  price of ranking the big fans in sequence. */
export function claimer(dir: string, who: string, orchestrator = Number(process.env[ORCHESTRATOR_PID_ENV])): Claimer {
  const plan = readPlan(dir);
  const total = plan?.ids.length ?? 0;
  const heavy = new Set(plan?.heavy ?? []);
  const claimPath = (k: number): string => join(dir, 'claims', String(k));
  const token = heavyTokenPath(dir);
  let holding = false;
  const release = (): void => {
    if (holding) {
      rmSync(token, { force: true });
      holding = false;
    }
  };
  /** Take heavy row `k`: 'taken', 'gone' (another claimer has it), or 'busy' (the token is held). */
  const takeHeavy = (k: number): 'taken' | 'gone' | 'busy' => {
    if (existsSync(claimPath(k))) {
      return 'gone';
    }
    if (!createExclusive(token, who)) {
      return 'busy';
    }
    if (createExclusive(claimPath(k), who)) {
      holding = true;
      return 'taken';
    }
    rmSync(token, { force: true });
    return 'gone';
  };
  // Claims are only ever CREATED during a run, so every index below the cursor is taken by
  // someone — or is a heavy row in `passed` — and this process never has to look back further.
  let cursor = 0;
  /** heavy rows met while another claimer held the token, in plan order */
  let passed: number[] = [];
  return {
    claim() {
      release();
      if (Number.isInteger(orchestrator) && orchestrator > 0 && !alive(orchestrator)) {
        return undefined;
      }
      for (const k of passed) {
        const got = takeHeavy(k);
        if (got === 'busy') {
          break;
        }
        passed = passed.filter((p) => p !== k);
        if (got === 'taken') {
          return k;
        }
      }
      for (; cursor < total; cursor++) {
        if (heavy.has(cursor)) {
          const got = takeHeavy(cursor);
          if (got === 'taken') {
            return cursor++;
          }
          if (got === 'busy') {
            passed.push(cursor);
          }
        } else if (createExclusive(claimPath(cursor), who)) {
          return cursor++;
        }
      }
      return undefined;
    },
  };
}

export const partPath = (dir: string, gen: number, shard: number): string => join(dir, `part-${gen}-${shard}.jsonl`);

export interface Journal {
  /** every part file, in generation then shard order */
  parts: { gen: number; shard: number; path: string }[];
  /** the next generation's number */
  nextGen: number;
}

export function readJournal(dir: string): Journal {
  const parts = existsSync(dir)
    ? readdirSync(dir)
        // `.json` is a part written whole (`PartFile`), by a run started before parts were appended to
        .map((f) => /^part-(\d+)-(\d+)\.jsonl?$/.exec(f))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => ({ gen: Number(m[1]), shard: Number(m[2]), path: join(dir, m[0]) }))
        .sort((a, b) => a.gen - b.gen || a.shard - b.shard || a.path.length - b.path.length)
    : [];
  return { parts, nextGen: parts.reduce((g, p) => Math.max(g, p.gen + 1), 0) };
}

/** What one part file holds, in the order it was written; throws on a part that will not parse.
 *
 *  A LAST line that will not parse is an append a killed shard never finished: it is ignored, so
 *  that row reads as unfinished and a resume re-queues it. Any other line that will not parse makes
 *  the whole part unreadable. `stamp` is absent for a part with no line, or whose last line has none. */
function readPart(path: string): { results: FunctionResult[]; skipped: string[]; stamp?: { asmlift: Stamp } } {
  const text = readFileSync(path, 'utf8');
  if (!path.endsWith('.jsonl')) {
    const out = JSON.parse(text) as PartFile;
    return { results: out.results, skipped: out.skipped ?? [], stamp: { asmlift: out.meta.asmlift } };
  }
  const lines = text.split('\n').filter((l) => l !== '');
  const results: FunctionResult[] = [];
  const skipped: string[] = [];
  let last: PartRecord | undefined;
  for (const [i, line] of lines.entries()) {
    let rec: PartRecord;
    try {
      rec = JSON.parse(line) as PartRecord;
      if (rec === null || typeof rec !== 'object') {
        throw new Error('not a record');
      }
    } catch (e) {
      if (i === lines.length - 1) {
        break;
      }
      throw e;
    }
    if (rec.row !== undefined) {
      results.push(rec.row);
    }
    if (rec.skipped !== undefined) {
      skipped.push(rec.skipped);
    }
    last = rec;
  }
  return { results, skipped, ...(last && 'asmlift' in last ? { stamp: { asmlift: last.asmlift } } : {}) };
}

/** The rows the journal holds, one per id, the rows it skipped, the provenance stamp of every
 *  part, and the parts that will not parse. A row twice is a claim re-queued while its first shard
 *  was still writing: the later generation's measurement wins, and it is counted. An unparsable part
 *  contributes nothing, so its rows read as unfinished and a resume re-queues them. */
export function journalRows(parts: readonly { path: string }[]): {
  results: FunctionResult[];
  skipped: Set<string>;
  stamps: Stamp[];
  repeated: number;
  unreadable: string[];
} {
  const byId = new Map<string, FunctionResult>();
  const skipped = new Set<string>();
  const stamps: Stamp[] = [];
  const unreadable: string[] = [];
  let repeated = 0;
  for (const p of parts) {
    let out: ReturnType<typeof readPart>;
    try {
      out = readPart(p.path);
    } catch {
      unreadable.push(p.path);
      continue;
    }
    if (out.stamp) {
      stamps.push(out.stamp.asmlift);
    }
    for (const r of out.results) {
      if (byId.has(r.id)) {
        repeated++;
      }
      byId.set(r.id, r);
    }
    for (const id of out.skipped) {
      skipped.add(id);
    }
  }
  return { results: [...byId.values()], skipped, stamps, repeated, unreadable };
}

/** Is `pid` a live bench shard child? Its command line carries `--claim`; any other process that
 *  holds a recycled pid of a long-dead shard does not. */
const isShardChild = (pid: number): boolean => {
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return ps.status === 0 && /\bcli\.ts run\b.*--claim\b/.test(ps.stdout);
};

/** Every UNFINISHED claim in `dir` whose claimer is still a live shard child, as `<pid> (<who>)`.
 *  At the start of a run none of this run's own shards exist yet, so a live one is an orphan of a
 *  killed run, still measuring: a run beside it would have it claim from the new queue and write
 *  into the new journal. A claim whose row a part file measured names a shard that finished it. */
export function liveClaimers(dir: string): string[] {
  const claims = join(dir, 'claims');
  const plan = readPlan(dir);
  const done = new Set(journalRows(readJournal(dir).parts).results.map((r) => r.id));
  const out = new Set<string>();
  for (const f of existsSync(claims) ? readdirSync(claims) : []) {
    const id = plan?.ids[Number(f)];
    if (id !== undefined && done.has(id)) {
      continue;
    }
    const who = readFileSync(join(claims, f), 'utf8');
    const pid = Number(/^pid (\d+)/.exec(who)?.[1]);
    if (pid > 0 && isShardChild(pid)) {
      out.add(`${pid} (${who})`);
    }
  }
  return [...out];
}

/** The plan's rows the journal neither measured nor skipped. Non-empty after every shard exited 0
 *  means rows were lost — claimed by a process that never flushed them. */
export function unaccounted(
  plan: Plan,
  journal: { results: readonly { id: string }[]; skipped: ReadonlySet<string> },
): string[] {
  const done = new Set(journal.results.map((r) => r.id));
  return plan.ids.filter((id) => !done.has(id) && !journal.skipped.has(id));
}

/** Before a resume: release every claim whose row no part file MEASURED — the rows in flight when
 *  the run died, and the rows that were skipped or failed to build, which are re-attempted. Returns
 *  how many were released. */
export function releaseUnfinished(dir: string, plan: Plan, done: ReadonlySet<string>): number {
  const claims = join(dir, 'claims');
  let released = 0;
  for (const f of existsSync(claims) ? readdirSync(claims) : []) {
    const id = plan.ids[Number(f)];
    if (id === undefined || !done.has(id)) {
      rmSync(join(claims, f));
      released++;
    }
  }
  return released;
}
