// L3 respell variation: sink each leading pointer-base INIT to the statement that first uses it.
//
// `l3/basecse.ts`'s COMMITTED call emits every base hoist at the head of `sfn.body`, so a base
// first touched halfway down the function is live across everything above it — a live range the
// original never had, and agbcc pays for it with a callee-saved register. (Its roster's hoists
// ask for this placement directly, through the same `l3/hoist.ts` mechanism this variation uses; what
// the variation adds is reaching the run on a tree the roster did not build — one NOTHING re-hoisted,
// or one `l3/nearbase.ts` prepended into, which is the `/nearbase/sinkinit` pairing.)
// Compiled pair on `synthetic:basehome`:
// assigning at the top adds `push {r4, lr}` / `pop {r4}` / `pop {r0}` / `bx r0` where assigning at
// the first use keeps a plain `bx lr`. The ladder that row records is the argument for the variation
// being a PLACEMENT rather than a wider hoist — top-placed 11, not hoisted at all 9, placed at
// first use 0. A hoist at the wrong place is worse than no hoist.
//
// A VARIATION, NOT THE DEFAULT. Which placement the source used is per-function knowledge the asm does
// not carry: moving basecse's own head placement to first use moves 8 benchmark rows, 4 better and
// 4 worse, two of the losses being matches. The UNSUNK spelling always rides beside this one —
// head-placed wherever basecse built the run, prepend-placed under `/nearbase` — and the differ
// referees, so ADDING this candidate can never cost a match. Withholding one is a different
// question and not a free one (l3/basecse.ts's fold-evidence note).
//
// SCOPE (decline over approximate). Only the LEADING run of base inits moves — the run basecse.ts
// and nearbase.ts mint into, placed by the same `l3/hoist.ts` mechanism, so no two of the three can
// disagree about where the run ends or how a body carrying it is rebuilt. Each init sinks to
// immediately before the first TOP-LEVEL statement mentioning its name and never INTO a nested
// scope, so it still dominates every use — planning a hoist inside a scope is `l3/scopebase.ts`'s
// job and it does the domination work. `placeBaseLocals` carries the refusals; a run where none of
// them moves is this variation declining.
//
// SEMANTICS BY CONSTRUCTION: the moved value is a pure address leaf — it reads nothing, writes its
// own plain cell and cannot fault — and every statement it crosses mentions the name nowhere, an
// `&p` escape included (mentions.ts counts `addr` as a mention). All later evaluation can change
// is where the allocator puts it.
import type { SFn, Stmt } from './ast';
import { stmtLists } from './ast';
import { placeBaseLocals } from './hoist';

export function sinkInitsToFirstUse(sfn: SFn): SFn | null {
  const { body, moved } = placeBaseLocals(sfn, [], 'first-use');
  return moved.length === 0 ? null : { ...sfn, body };
}

/**
 * `/sinkinit-scoped` — the same run placed at `l3/hoist.ts`'s `scope`: an init whose every mention
 * sits inside ONE nested list goes into that list, immediately before the first statement there
 * that mentions it.
 *
 * WHY A SECOND CANDIDATE. agbcc keeps statement order, so a base used only inside an `if` arm has
 * its pool word loaded where the source assigned it. Compiled on sa3:sa2__sub_80078D4's own
 * context: `p0 = (s32 *)0x40000d4` above the `if` (what `/sinkinit` spells) and at the TOP of the
 * arm both load it in the wrong place, and only assigning it right before its first use INSIDE the
 * arm — after the arm's unrelated frame store — is byte-identical to the target. Which of the three
 * the source wrote is per-function knowledge, so this rides beside `/sinkinit` and the head-placed
 * default, and the differ referees.
 *
 * DECLINES (each a null, never an approximation):
 *  - nothing landed in a nested list (`nested` empty): the placement degenerated to `first-use`,
 *    and `/sinkinit` already carries that tree;
 *  - any init landed inside a LOOP body, at any depth. The tree would still be right — the init
 *    re-assigns one link-time constant per iteration — but no row has measured that spelling, and
 *    `l3/scopebase.ts` owns loop-body bases with its own plan. This is the caller-side
 *    half of `scopeSite`'s "a loop body is a list no shipped candidate can reach": the base-CSE
 *    tables refuse such a base before placement, and this variation, which moves inits it did not
 *    admit, refuses the site instead.
 */
export function sinkInitsIntoScope(sfn: SFn): SFn | null {
  const { body, nested } = placeBaseLocals(sfn, [], 'scope');
  if (nested.length === 0) {
    return null;
  }
  const names = new Set(nested);
  const inLoop = (list: readonly Stmt[], loop: boolean): boolean =>
    list.some(
      (s) =>
        (loop && s.k === 'assign' && names.has(s.name)) ||
        stmtLists(s).some((l) => inLoop(l, loop || s.k === 'while' || s.k === 'dowhile' || s.k === 'for')),
    );
  return inLoop(body, false) ? null : { ...sfn, body };
}
