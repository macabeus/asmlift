// One compile worker process of a row's ranked pass (compile-pool.ts): it rebuilds the row's case and
// compiles each candidate it is sent with the compiler the ranked pass itself uses, in its own small
// process, and scores the object where the request names a target to score it against. The pool
// sends a worker its next candidate only once this one's reply is back.
import { cacheStats, neverPrune } from '@asmlift/cli/candcache';
import { scoreObjects } from '@asmlift/cli/score';
import { releaseScratch } from '@asmlift/cli/scratch';
import { CompilerRejection } from '@asmlift/core/compiler-diagnostics';

import { realCases } from '../cases/real';
import { syntheticCases } from '../cases/synthetic';
import { rowCompiler } from './asmlift';
import type { CompileReply, CompileRequest, RowRef } from './compile-pool';

const row = JSON.parse(process.argv[2]) as RowRef;
// the shard that started this worker prunes the candidate store; a worker walking it too would pay
// a whole-store walk per pooled row
neverPrune();
const c = (row.tier === 'real' ? realCases({ only: row.sym }) : syntheticCases({ only: row.sym })).find(
  (x) => x.id === row.id,
);
if (c === undefined) {
  throw new Error(`compile worker: no case ${row.id}`);
}
const compile = rowCompiler(c.toolchain, c.codegen, c.compile);

/** The object's score against the target as the shard would take it (cli rank.ts), or the scorer's
 *  throw under its class name: the shard tells a dead engine from one candidate's refusal by it. */
function scored(seq: number, targetObj: string, obj: string, symbol: string): CompileReply {
  const t0 = performance.now();
  try {
    const score = scoreObjects(targetObj, obj, symbol);
    return { kind: 'score', seq, score, ms: performance.now() - t0 };
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    return { kind: 'score-error', seq, name: error.name, message: error.message };
  } finally {
    releaseScratch(obj);
  }
}

/** The object last sent back whole: the shard scores it before it sends this worker another
 *  candidate (compile-pool.ts), so the next request releases it, and the worker's exit the last one. */
let sent: string | undefined;

// the pool is this worker's only reason to exist: when it goes, so does the worker
process.on('disconnect', () => process.exit(0));

process.on('message', async (m: CompileRequest) => {
  let reply: CompileReply;
  if (m.kind === 'stats') {
    reply = { kind: 'stats', stats: cacheStats() };
  } else {
    if (sent !== undefined) {
      releaseScratch(sent);
      sent = undefined;
    }
    try {
      const obj = await compile(m.source, m.symbol, m.backendId, m.declarations, { attemptsUnread: m.attemptsUnread });
      if (m.scoreAgainst === undefined) {
        sent = obj;
        reply = { kind: 'object', seq: m.seq, obj };
      } else {
        reply = scored(m.seq, m.scoreAgainst, obj, m.symbol);
      }
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      reply = {
        kind: 'error',
        seq: m.seq,
        message: error.message,
        ...(e instanceof CompilerRejection ? { diagnostic: e.diagnostic } : {}),
      };
    }
  }
  process.send!(reply);
});
