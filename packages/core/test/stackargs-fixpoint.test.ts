// THE OUTGOING-ARGUMENT FIXPOINT, tested on its own rather than through a lift.
//
// `frontend/stackargs.ts` reads digested events, so a fixture here is a table of stores, loads and
// calls over a CFG — no Thumb, no prototypes, no decoder. That is the point of the split: the
// fixpoint is the part of the licence most likely to be wrong, and asserting it through
// `decompile()` means regexing a rendered message and reaching only the shapes agbcc happens to
// emit. Every case below states which of the three SETS — may, must, stored — decides it.
import { describe, expect, test } from 'vitest';

import {
  type StackArgsBlock,
  type StackArgsEvent,
  type StackArgsInput,
  analyzeOutgoingArgs,
  loadedWordBound,
} from '../src/frontend/stackargs';

type Ev = StackArgsEvent<string>;
const st = (off: number): Ev => ({ kind: 'store', off });
const ld = (off: number): Ev => ({ kind: 'load', off });
/** The frame address `sp + off` handed to a callee or stored to memory. */
const esc = (off: number): Ev => ({ kind: 'escape', off });
/** A load through a runtime index into the frame object based at `sp + off`. */
const idx = (off: number): Ev => ({ kind: 'indexed-read', off });
/** A call taking `n` stack words; `n` 0 means nothing declares it (indirect, or no prototype). */
const call = (name: string, n: number): Ev => ({
  kind: 'call',
  call: name,
  callee: name,
  declared: n === 0 ? null : Array.from({ length: n }, (_, i) => 4 * i),
});
const blk = (events: Ev[]): StackArgsBlock<string> => ({ events });
/** The analysis as a frontend calls it: the loaded-word bound measured once over the same blocks,
 *  from the offset the compiler claims (`outgoingAreaNeverLoadedFrom`), and handed in. */
const analyze = ({
  outgoingAreaNeverLoadedFrom: from,
  ...input
}: Omit<StackArgsInput<string>, 'loadedWordBound'> & { outgoingAreaNeverLoadedFrom: number | undefined }) =>
  analyzeOutgoingArgs<string>({
    ...input,
    loadedWordBound: loadedWordBound(input.blocks, input.preds, input.live, from),
  });

const run = (
  blocks: StackArgsBlock<string>[],
  preds: number[][],
  localArea: number,
  capturedWholeFrame = false,
  neverLoadedFromZero = true,
) =>
  analyze({
    blocks,
    preds,
    live: new Set(blocks.map((_, i) => i)),
    localArea,
    argRegs: 4,
    capturedWholeFrame,
    outgoingAreaNeverLoadedFrom: neverLoadedFromZero ? 0 : undefined,
  });
/** A straight line of blocks, each falling through to the next; the last one ends the function. */
const line = (...events: Ev[][]) => events.map(blk);
const chain = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? [] : [i - 1]));

describe('the MUST set decides “nothing missing”, and it is an intersection over predecessors', () => {
  test('a store in both arms of a diamond licenses the call in the join', () => {
    const r = run([blk([]), blk([st(0)]), blk([st(0)]), blk([call('five', 1)])], [[], [0], [0], [1, 2]], 4);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('five')).toEqual([0]);
    expect(r.area).toBe(4);
  });

  test('…and one arm not storing is a word the callee reads off a path that never wrote it', () => {
    const r = run([blk([]), blk([st(0)]), blk([]), blk([call('five', 1)])], [[], [0], [0], [1, 2]], 4);
    expect(r.blocker).toMatch(/\[sp,#0\] is not stored on every path to the call/);
    expect(r.area).toBe(0);
  });

  test('a store INSIDE a loop is not on every path to a call in the loop header', () => {
    // Iteration 1 reaches the call with nothing staged. The back edge is the only predecessor that
    // stores, so the intersection over predecessors drops the slot — the answer a per-block or
    // flat-listing scan gets wrong.
    const r = run([blk([]), blk([call('five', 1)]), blk([st(0)]), blk([])], [[], [0, 2], [1], [1]], 4);
    expect(r.blocker).toMatch(/\[sp,#0\] is not stored on every path to the call/);
  });

  test('a store BEFORE the loop, with the call inside it, is killed by the first iteration', () => {
    // The call consumes the block, so the second iteration arrives with it unstaged. This is the
    // one place the model already behaves as if the call ended the word's life.
    const r = run([blk([st(0)]), blk([call('five', 1)]), blk([])], [[], [0, 1], [1]], 4);
    expect(r.blocker).toMatch(/\[sp,#0\] is not stored on every path to the call/);
  });
});

describe('the MAY set decides “nothing extra”, and it is a union over predecessors', () => {
  test('a word staged on ONE path only still refuses the declaration that omits it', () => {
    // The variadic hole, path-sensitively: [sp,#4] reaches the call on one arm. The weakest thing
    // that could still be a word this call takes must be inside the declared block.
    const r = run([blk([st(0)]), blk([st(4)]), blk([]), blk([call('five', 1)])], [[], [0], [0], [1, 2]], 8);
    expect(r.blocker).toMatch(/\[sp,#4\] also reaches the call unread/);
  });

  test('…and a load on every path back out of the may set lets the call through', () => {
    const r = run([blk([st(0)]), blk([st(4), ld(4)]), blk([ld(4)]), blk([call('five', 1)])], [[], [0], [0], [1, 2]], 8);
    // The load is also the thing that refuses: [sp,#4] is not licensed, so it is a real local, and
    // the store to [sp,#0] beneath it is licensed. Both are consistent, and the lift is allowed.
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('five')).toEqual([0]);
  });

  test('a load off a LICENSED offset refuses — the callee owns that word across the call', () => {
    const r = run(line([st(0), call('five', 1), ld(0)]), chain(1), 4);
    expect(r.blocker).toMatch(/\[sp,#0\] is an outgoing stack-argument slot .* but this function also LOADS it/);
  });
});

describe('a licensed call consumes its block, which is what lets one frame serve several calls', () => {
  test('two sequential calls each take their own staging store', () => {
    const r = run(line([st(0), call('a', 1), st(0), call('b', 1)]), chain(1), 4);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('a')).toEqual([0]);
    expect(r.blocks.get('b')).toEqual([0]);
    expect(r.area).toBe(4);
  });

  test('a wider call sets the area for the whole frame', () => {
    const r = run(line([st(0), st(4), st(8), call('wide', 3), st(0), call('five', 1)]), chain(1), 12);
    expect(r.blocker).toBeNull();
    expect(r.area).toBe(12);
  });

  test('a store the second call does not consume is still staged where the function ends', () => {
    const r = run(line([st(0), call('five', 1), st(0)]), chain(1), 4);
    expect(r.blocker).toMatch(/is still staged where this function ends/);
  });

  test('…and the check reads the CFG, not a terminator classification', () => {
    // The exit block ends in no call, no store and no branch; nothing named it a return. What
    // makes it the end is that no live block lists it as a predecessor.
    const r = run([blk([st(0), call('five', 1), st(0)]), blk([])], [[], [0]], 4);
    expect(r.blocker).toMatch(/is still staged where this function ends/);
  });

  test('ESCAPE, pinned: a path that never ends keeps the word pending and nothing here refuses', () => {
    // Every block of an infinite loop has a live successor, so "where the function ends" is
    // nowhere and the leftover store is invisible to this check. The loud answer survives, but it
    // comes from ANOTHER family: lifting `str r1,[sp]` after a licensed `bl` into `.L1: b .L1`
    // declines at L2 with "unrecovered back-edge into block #1". Closing it here needs a backward
    // "can this word still be consumed?" pass, which no row in the corpus asks for.
    const r = run([blk([st(0), call('five', 1), st(0)]), blk([])], [[], [0, 1]], 4);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('five')).toEqual([0]);
  });
});

describe('an undeclared call is never handed a word', () => {
  test('a pending store reaching an indirect call refuses rather than guessing its arity', () => {
    // The earlier load is what keeps the whole-function condition (a) quiet, so this reaches the
    // PATH condition: the word is staged when the indirect call executes, and nothing here can
    // size a block for a callee with no declaration. Without the compiler's layout claim, because
    // with it that load proves the word a local (`loadedWordBound`), and (b) is then reached only
    // past an escape (below).
    const r = run(line([ld(0), st(0), call('r3', 0)]), chain(1), 4, false, false);
    expect(r.blocker).toMatch(/reaches `bl r3` unread with its lower slots supplied/);
  });

  test('…but an indirect call AFTER a licensed one is unaffected', () => {
    const r = run(line([st(0), call('five', 1), call('r3', 0)]), chain(1), 4);
    expect(r.blocker).toBeNull();
    expect(r.blocks.has('r3')).toBe(false);
  });

  test('a function with no call at all licenses nothing and blocks nothing', () => {
    const r = run(line([st(0)]), chain(1), 4);
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });
});

describe('a word this function LOADS is a local, and bounds every call’s area', () => {
  test('spill10’s shape: spills stored before a loop and reloaded after its call are no argument', () => {
    // compiled agbcc: ten live values around `callee(i)`, six of them spilled at [sp,#0] upward
    const r = run(
      [blk([st(0), st(4), st(8)]), blk([call('callee', 0), ld(0), ld(4), ld(8)]), blk([])],
      [[], [0, 1], [1]],
      12,
    );
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });

  test('…and without the compiler’s layout claim the same events refuse', () => {
    const r = run([blk([st(0)]), blk([call('callee', 0), ld(0)]), blk([])], [[], [0, 1], [1]], 4, false, false);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] reaches `bl callee` unread/);
  });

  test('a word loaded only after it is re-stored past the call is a local all the same', () => {
    // no word of the area is ever loaded, so the load says [sp,#0] is no argument of `g`'s
    const r = run(line([st(0), call('g', 0), st(0), ld(0)]), chain(1), 4);
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });

  test('a reload in DEAD code proves nothing', () => {
    const r = analyze({
      blocks: [blk([st(0), call('g', 0)]), blk([ld(0)])],
      preds: [[], [0]],
      live: new Set([0]),
      localArea: 4,
      argRegs: 4,
      capturedWholeFrame: false,
      outgoingAreaNeverLoadedFrom: 0,
    });
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded and its lower slots are supplied/);
  });

  // synthetic:spilldead:agbcc: two spills stored before a loop and loaded only inside it, on a path
  // that the guard can skip straight to an undeclared `bl done` — so on that path both reach the
  // call unread. Loaded anywhere, they are locals, and `done` takes no stack word.
  test('spilldead’s shape: spills loaded only on a path that avoids the call are no argument', () => {
    const r = run(
      [blk([st(0), st(4)]), blk([ld(4), st(4)]), blk([ld(0), ld(4)]), blk([call('done', 0)])],
      [[], [0], [1, 2], [0, 2]],
      8,
    );
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });

  test('…and a store that nothing loads anywhere still refuses', () => {
    const r = run([blk([st(0), st(4)]), blk([ld(4)]), blk([call('done', 0)])], [[], [0], [0, 1]], 8);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded/);
  });

  test('ONE path from the call to the load is enough — the re-store on the other does not hide it', () => {
    const r = run([blk([st(0), call('g', 0)]), blk([st(0)]), blk([]), blk([ld(0)])], [[], [0], [0], [1, 2]], 4);
    expect(r.blocker).toBeNull();
  });

  test('the bound excuses only the words at or above it', () => {
    // [sp,#4] is loaded, so the area ends at or below 4 — and [sp,#0] beneath it is still a
    // plausible argument 5
    const r = run(line([st(0), st(4), call('g', 0), ld(4)]), chain(1), 8);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded/);
  });

  test('…a load BEFORE the call bounds as well as one after it', () => {
    const r = run(line([st(4), ld(4), st(0), st(4), call('g', 0)]), chain(1), 8);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded/);
    expect(run(line([st(4), ld(4), st(4), call('g', 0)]), chain(1), 8)).toEqual({
      blocker: null,
      blocks: new Map(),
      area: 0,
    });
  });

  test('the area is one region every call shares, so a survivor of one call clears another', () => {
    const r = run(line([st(0), call('h', 0), ld(0), st(0), call('g', 0)]), chain(1), 4);
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });
});

describe('the licence’s NOTHING EXTRA reads the same bound', () => {
  test('a spill reloaded after a licensed call is no word that call takes', () => {
    const r = run(line([st(0), st(4), call('five', 1), ld(4)]), chain(1), 8);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('five')).toEqual([0]);
    expect(r.area).toBe(4);
  });

  test('…and without the compiler’s layout claim it is an extra word again', () => {
    const r = run(line([st(0), st(4), call('five', 1), ld(4)]), chain(1), 8, false, false);
    expect(r.blocker).toMatch(/\[sp,#4\] also reaches the call unread/);
  });

  test('…and a load beneath the offset the compiler claims from proves nothing', () => {
    // O32 compilers load the a0..a3 home words back (`outgoingAreaNeverLoadedFrom` is 16 there), so
    // a load at [sp,#4] under a claim from [sp,#8] up bounds nothing
    const claimedFrom = (from: number) =>
      analyze({
        blocks: line([st(0), st(4), call('five', 1), ld(4)]),
        preds: chain(1),
        live: new Set([0]),
        localArea: 8,
        argRegs: 4,
        capturedWholeFrame: false,
        outgoingAreaNeverLoadedFrom: from,
      });
    expect(claimedFrom(8).blocker).toMatch(/\[sp,#4\] also reaches the call unread/);
    expect(claimedFrom(4).blocker).toBeNull();
  });

  test('a declared block that reaches the bound contradicts it, and refuses', () => {
    // [sp,#4] outlives the call, yet the declaration says the call takes it
    const r = run(line([st(0), st(4), call('six', 2), ld(4)]), chain(1), 8);
    expect(r.blocker).toMatch(/\[sp,#4\] is an outgoing stack-argument slot .* but this function also LOADS it/);
  });

  test('…and so does one whose word is loaded before the call stages it', () => {
    const r = run(line([st(4), ld(4), st(0), st(4), call('six', 2)]), chain(1), 8);
    expect(r.blocker).toMatch(/\[sp,#4\] is an outgoing stack-argument slot .* but this function also LOADS it/);
  });
});

describe('condition (a) reads the same bound', () => {
  test('a never-reloaded word above a survivor is a local, not an argument', () => {
    // compiled agbcc, `volatile int r, w; r = x; w = y; f(x); return r;`: `str r0,[sp]; str
    // r1,[sp,#4]; bl f; ldr r0,[sp]`. [sp,#0] outlives the call, so [sp,#4] above it is no
    // argument, reloaded or not.
    const r = run(line([st(0), st(4), call('f', 0), ld(0)]), chain(1), 8);
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });

  test('…and without the compiler’s layout claim it may be an argument again', () => {
    const r = run(line([st(0), st(4), call('f', 0), ld(0)]), chain(1), 8, false, false);
    expect(r.blocker).toMatch(/the store to \[sp,#4\] is never reloaded and its lower slots are supplied/);
  });

  test('a never-reloaded word beneath the bound still refuses', () => {
    const r = run(line([st(0), st(4), st(8), call('f', 0), ld(8)]), chain(1), 12);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded and its lower slots are supplied/);
  });
});

describe('the contiguity filter, and the frames that refuse outright', () => {
  test('a never-reloaded store whose lower slots are nowhere supplied is a local, not an argument', () => {
    // kleod's ProcessInputAndUpdateEntities shape: a spill at [sp,#4] with offset 0 never stored.
    const r = run(line([st(4), call('one', 0)]), chain(1), 8);
    expect(r.blocker).toBeNull();
  });

  test('…and with the lower slot supplied it is a plausible argument block, so it refuses', () => {
    const r = run([blk([st(0)]), blk([st(4), call('one', 0)])], [[], [0]], 8);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded and its lower slots are supplied/);
  });

  test('a one-word frame that is an addressable object cannot also be a callee’s argument slot', () => {
    const r = run(line([st(0), call('five', 1)]), chain(1), 4, true);
    expect(r.blocker).toMatch(/one-word frame is an object whose address escapes the function/);
  });

  test('a captured one-word frame with no declared 5th argument still lifts', () => {
    const r = run(line([st(0), call('one', 0)]), chain(1), 4, true);
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });
});

describe('an escaped frame address is read by its receiver, from that address up', () => {
  // sa3's `sub_8060940`: a 40-byte local filled word by word, `str r4, [sp]` last, then `mov r0, sp`
  // handed to the call. Every store is the object being filled for the callee that is handed it.
  test('the words an escape hands over are not pending at the call that receives them', () => {
    const r = run(line([st(4), st(0x1c), st(0), esc(0), call('use', 0)]), chain(1), 0x28);
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });

  // kleod's `sub_0804C60C`: the escape is a store of the address to a device register, after the
  // last call, so the word is pending nowhere and is read by the device — (a)'s false alarm.
  test('…and a word published after the last call is read by the device', () => {
    expect(run(line([call('get', 0), st(0), esc(0)]), chain(1), 8).blocker).toBeNull();
  });

  test('a store that reaches a call BEFORE the escape is still that call’s candidate argument', () => {
    const r = run(line([st(0), call('five', 0), esc(0), call('use', 0)]), chain(1), 8);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] reaches `bl five` unread/);
  });

  // agbcc's `th(*p); h5(1, 2, 3, 4, x)` with a 13-word struct: `mov r0, sp` is `memcpy`'s
  // destination, the block-copy base of `th`'s argument, and `h5`'s fifth word is staged after.
  test('a word staged after the escape is pending at the next call, as before', () => {
    const r = run(line([esc(0), call('memcpy', 0), call('th', 0), st(0), call('h5', 0)]), chain(1), 0x34);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] reaches `bl h5` unread/);
  });

  test('a declared block at or above an escaped address names one word twice, and refuses', () => {
    const r = run(line([esc(0), call('memcpy', 0), call('th', 0), st(0), call('h5', 1)]), chain(1), 0x34);
    expect(r.blocker).toMatch(
      /callee `h5` is declared with 5 arguments, so \[sp,#0\] is its outgoing stack argument — but the frame address \[sp,#0\] escapes/,
    );
  });

  // agbcc's `g(&s); return h5(1, 2, 3, 4, x)`: the local moves ABOVE the area, `add r0, sp, #4`,
  // and the word at [sp,#8] (`s.b`) is the object's, not a sixth argument.
  test('an escape above the declared block lets the block and the object coexist', () => {
    const r = run(line([st(4), st(8), esc(4), call('g', 0), st(0), call('h5', 1)]), chain(1), 0x10);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('h5')).toEqual([0]);
  });

  // The receiver MAY read the words; the bound is a proof that this function reads a word, and a
  // may-read cannot supply one. Counted as a load, this escape would put the bound at 0
  // and excuse the word staged for `five`.
  test('an escape proves no word survived a call', () => {
    const r = run(line([st(0), call('five', 0), esc(0), call('use', 0)]), chain(1), 8);
    expect(r.blocker).not.toBeNull();
  });

  test('an escape in a dead block reads nothing', () => {
    const r = analyze({
      blocks: [blk([st(0), call('five', 0)]), blk([esc(0)])],
      preds: [[], [0]],
      live: new Set([0]),
      localArea: 8,
      argRegs: 4,
      capturedWholeFrame: false,
      outgoingAreaNeverLoadedFrom: 0,
    });
    expect(r.blocker).toMatch(/the store to \[sp,#0\]/);
  });
});

describe('the fixpoint terminates and does not depend on block order', () => {
  test('an irreducible two-headed loop converges, and both orderings agree', () => {
    const blocks = [blk([st(0)]), blk([]), blk([]), blk([call('five', 1)])];
    const preds = [[], [0, 2], [1], [1, 2]];
    const forward = run(blocks, preds, 4);
    // The same CFG with the two arms swapped: a flat-listing scan let BLOCK ORDER decide this.
    const swapped = run([blocks[0], blocks[1], blocks[2], blocks[3]], [[], [2, 0], [1], [2, 1]], 4);
    expect(forward.blocker).toBe(swapped.blocker);
    expect(forward.blocker).toBeNull();
  });

  test('a DEAD call refuses, naming the slot it never saw staged', () => {
    const r = analyze({
      blocks: [blk([st(0), call('five', 1)]), blk([call('five2', 1)])],
      preds: [[], []],
      live: new Set([0]),
      localArea: 4,
      argRegs: 4,
      capturedWholeFrame: false,
      outgoingAreaNeverLoadedFrom: 0,
    });
    expect(r.blocker).toMatch(/\[sp,#0\] is not stored on every path to the call/);
  });
});

describe('an undeclared call whose callee’s body loads its incoming stack words (`bodyReads`)', () => {
  /** A call nothing declares, whose callee's body is proven to load `n` incoming stack words. */
  const bodyCall = (name: string, n: number): Ev => ({
    kind: 'call',
    call: name,
    callee: name,
    declared: null,
    bodyReads: () => n,
  });

  test('staged exactly [0, 4n) on every path, it is licensed at the body’s n words', () => {
    const r = run(line([st(0), st(4), st(8), bodyCall('nine', 3)]), chain(1), 12);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('nine')).toEqual([0, 4, 8]);
    expect(r.area).toBe(12);
  });

  test('…and the same call with no body witness declines, as it did', () => {
    const r = run(line([st(0), st(4), st(8), call('nine', 0)]), chain(1), 12);
    expect(r.blocker).toMatch(/never reloaded and its lower slots are supplied/);
  });

  test('a word staged past the body’s reads is one it may take unread, so it stays declined', () => {
    const r = run(line([st(0), st(4), st(8), bodyCall('nine', 2)]), chain(1), 12);
    expect(r.blocker).not.toBeNull();
    expect(r.blocks.size).toBe(0);
  });

  test('fewer words staged than the body loads leaves the rest unsupplied, and declines', () => {
    const r = run(line([st(0), bodyCall('nine', 2)]), chain(1), 8);
    expect(r.blocker).toMatch(
      /its body loads 2 incoming stack words, \[sp,#0\], \[sp,#4\], but the words staged for it are \[sp,#0\]/,
    );
  });

  test('a word staged on one path only is missing on the other, and declines', () => {
    const r = run([blk([st(0)]), blk([st(4)]), blk([]), blk([bodyCall('two', 2)])], [[], [0], [0], [1, 2]], 8);
    expect(r.blocker).toMatch(/on every path \[sp,#0\]\)/);
  });

  test('a licensed call consumes its block, so a second call staging it anew is licensed too', () => {
    const r = run(line([st(0), bodyCall('one', 1), st(0), bodyCall('one2', 1)]), chain(1), 4);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('one')).toEqual([0]);
    expect(r.blocks.get('one2')).toEqual([0]);
  });

  test('a spill above the loaded-word bound is a local, and does not spoil the agreement', () => {
    const r = run(line([st(0), st(8), bodyCall('one', 1), ld(8)]), chain(1), 12);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('one')).toEqual([0]);
  });

  test('a loop staging the block before each call is licensed at every iteration', () => {
    const r = run([blk([]), blk([st(0), st(4), bodyCall('two', 2)]), blk([])], [[], [0, 1], [1]], 8);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('two')).toEqual([0, 4]);
  });

  test('nothing staged leaves the call as it was: it lifts, taking no stack word', () => {
    const r = run(line([bodyCall('nine', 5)]), chain(1), 0);
    expect(r.blocker).toBeNull();
    expect(r.blocks.size).toBe(0);
  });
});

describe('an undeclared call whose callee’s body reads its stack words with none past them (`bodyReadsExact`)', () => {
  /** A call nothing declares, whose callee's body loads `n` incoming stack words and reads none past. */
  const exactCall = (name: string, n: number): Ev => ({
    kind: 'call',
    call: name,
    callee: name,
    declared: null,
    bodyReads: () => n,
    bodyReadsExact: () => n,
  });

  // agbcc -O2 `g(x, gB, gC, 3, 1)` to a `g` that ignores its fifth argument
  test('a word staged for a body that reads none is licensed to the call, and passed', () => {
    const r = run(line([st(0), exactCall('g', 0)]), chain(1), 4);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('g')).toEqual([0]);
    expect(r.area).toBe(4);
    // …and the result names the call passed a word its body never reads, with the words it reads
    expect(r.passedUnread?.get('g')).toBe(0);
  });

  test('…and the lower bound alone leaves it declined', () => {
    const lower: Ev = { kind: 'call', call: 'g', callee: 'g', declared: null, bodyReads: () => 0 };
    expect(run(line([st(0), lower]), chain(1), 4).blocker).toMatch(/never reloaded and its lower slots are supplied/);
  });

  test('words staged past the ones the body reads are licensed with them', () => {
    const r = run(line([st(0), st(4), st(8), exactCall('nine', 2)]), chain(1), 12);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('nine')).toEqual([0, 4, 8]);
  });

  test('fewer words staged than the body reads declines, naming both', () => {
    const r = run(line([st(0), exactCall('nine', 2)]), chain(1), 8);
    expect(r.blocker).toMatch(/its body reads 2 incoming stack words and none past them, but the words staged/);
  });

  test('a staged block with a hole is no block, and declines', () => {
    const r = run(line([st(0), st(8), exactCall('g', 0)]), chain(1), 12);
    expect(r.blocker).not.toBeNull();
    expect(r.blocks.size).toBe(0);
  });

  // …and the decline names no call: passing the word to a body that reads none or withholding it is
  // one behaviour, so a declaration of g would change nothing (kl2dct's plain CommonWaitForNextFrame,
  // where the call that blocks is a later one nothing sizes)
  test('a word staged on one path only declines', () => {
    const r = run([blk([]), blk([st(0)]), blk([exactCall('g', 0)])], [[], [0], [0, 1]], 4);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] is never reloaded/);
    expect(r.blocker).not.toMatch(/`bl g`/);
  });

  // a load of [sp,#0] asks no body (`asksBodies`), and with no bound to clear it the word declines
  test('a word staged for it that this function also loads declines', () => {
    const r = run(line([st(0), exactCall('g', 0), ld(0)]), chain(1), 4, false, false);
    expect(r.blocker).toMatch(/the store to \[sp,#0\] reaches `bl g` unread/);
    expect(r.blocks.size).toBe(0);
  });

  test('a licensed word an escaped address reaches declines', () => {
    const r = run(line([esc(0), st(0), exactCall('g', 0)]), chain(1), 4);
    expect(r.blocker).toMatch(/escapes this function/);
    // naming what licensed the word, not loads the body does not make
    expect(r.blocker).toMatch(/`g` is handed all 1 word staged for it \(its body reads 0 incoming stack words/);
    expect(r.blocker).not.toMatch(/loads 1 incoming stack word/);
  });

  // hand-written: `str r0, [sp]; bl g; bl k`, where g reads no stack word and k reads [sp,#0].
  // agbcc stores a call's stack words after every call its arguments make, so it never stages a
  // later call's word before an earlier call; this input breaks that premise, and must decline
  test('a later call whose body reads a stack word declines where an earlier one was passed a word unread', () => {
    for (const k of [
      exactCall('k', 1),
      { kind: 'call', call: 'k', callee: 'k', declared: null, bodyReads: () => 1 } as Ev,
    ]) {
      const r = run(line([st(0), exactCall('g', 0), k]), chain(1), 4);
      expect(r.blocker).toMatch(/`k`'s body reads 1 incoming stack word, but no block .* `g` was handed a staged word/);
      expect(r.blocks.size).toBe(0);
    }
    // …and with no word passed unread the guard asks nothing: a call whose body reads a word staged
    // for none lifts
    expect(run(line([exactCall('k', 1)]), chain(1), 0).blocker).toBeNull();
    expect(run(line([st(0), st(4), exactCall('six', 2), exactCall('k', 1)]), chain(1), 8).blocker).toBeNull();
  });

  // sub_080292CC's shape: a word staged for a body that reads none, then a six-word neighbour that
  // stages its own block anew
  test('the call ends the words pending at it, so a neighbour staging anew is licensed too', () => {
    const r = run(
      line([st(0), exactCall('dac', 0), st(0), st(4), exactCall('six', 2), st(0), exactCall('dac2', 0)]),
      chain(1),
      8,
    );
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('dac')).toEqual([0]);
    expect(r.blocks.get('six')).toEqual([0, 4]);
    expect(r.blocks.get('dac2')).toEqual([0]);
    // the six-word call took exactly the words its body reads: none passed unread
    expect(r.passedUnread?.has('six')).toBe(false);
  });

  // `h(); k(&v[1]);`, k reading `p[-1]`: the escaped address may reach the word h was passed, which
  // may be v[0]. Where a body's loads put the word in the outgoing area, no local sits there.
  test('a word passed unread beneath an escaped address declines, unless a body that loads it puts it in the area', () => {
    const r = run(line([st(0), exactCall('h', 0), st(4), esc(4), exactCall('k', 0)]), chain(1), 8);
    expect(r.blocker).toMatch(/`h` is handed all 1 word .*so \[sp,#0\] is passed unread — but no call's read words/);
    // sub_080292CC's shape: the six-word neighbour's body loads [sp,#0] and [sp,#4]
    const ok = run(line([st(0), exactCall('dac', 0), st(0), st(4), exactCall('six', 2), esc(8)]), chain(1), 12);
    expect(ok.blocker).toBeNull();
    expect(ok.passedUnread?.get('dac')).toBe(0);
  });

  // `(&v[1])[-i]` after the call, or any read through a frame address no event names
  test('…and so does one beneath any frame address the function forms, an event or not', () => {
    const at = (addressesFrame: boolean) =>
      analyze({
        blocks: line([st(0), exactCall('h', 0)]),
        preds: chain(1),
        live: new Set([0]),
        localArea: 4,
        argRegs: 4,
        capturedWholeFrame: false,
        outgoingAreaNeverLoadedFrom: 0,
        addressesFrame,
      });
    expect(at(true).blocker).toMatch(/\[sp,#0\] is passed unread .* this function forms a frame address/);
    expect(at(false).blocker).toBeNull();
  });

  test('nothing staged leaves the call as it was: it lifts, taking no stack word', () => {
    const r = run(line([exactCall('g', 0)]), chain(1), 0);
    expect(r.blocker).toBeNull();
    expect(r.blocks.size).toBe(0);
  });
});

describe('a load through a runtime index reads the object it is based in, from that base up', () => {
  // kl2dct's `CommonWaitForNextFrame`: `u32 a[2]` at [sp,#0] and [sp,#4], filled, then read as
  // `a[i]` (`lsl r0, r2, #2 / add r0, sp / ldr r5, [r0]`) inside a loop only when a mask bit is set,
  // and a call after the loop. No word of the array is reloaded by its offset.
  test('stores the index reads are no argument of a later call, on the path that skips the read too', () => {
    const r = run(
      [blk([st(0), st(4)]), blk([]), blk([idx(0)]), blk([]), blk([call('rng', 0)])],
      [[], [0, 3], [1], [1, 2], [3]],
      0x10,
    );
    expect(r).toEqual({ blocker: null, blocks: new Map(), area: 0 });
  });

  test('…which is the bound a load gives: the base and every word above it', () => {
    const blocks = line([st(0), st(8), idx(4), call('g', 0)]);
    expect(loadedWordBound(blocks, chain(1), new Set([0]), 0)).toBe(4);
    expect(run(blocks, chain(1), 0x10).blocker).toMatch(/the store to \[sp,#0\]/);
  });

  // agbcc's `six(a[i], 2, 3, 4, gC, a[j])` with `u32 a[3]` at [sp,#8]: the fifth word is staged at
  // [sp,#0] BETWEEN the two reads, each based at 8 (`add r0, r0, sp / add r0, r0, #8`).
  test('a read based above a staged word leaves it pending at the call', () => {
    const r = run(line([st(8), st(0xc), idx(8), st(0), idx(8), st(4), call('six', 0)]), chain(1), 0x14);
    expect(r.blocker).toMatch(/the store to \[sp,#0\]/);
  });

  test('…and licenses the declared block beneath it', () => {
    const r = run(line([st(8), st(0xc), idx(8), st(0), idx(8), st(4), call('six', 2)]), chain(1), 0x14);
    expect(r.blocker).toBeNull();
    expect(r.blocks.get('six')).toEqual([0, 4]);
  });

  test('a declared block reaching the indexed base names one word twice, and refuses', () => {
    const r = run(line([idx(0), st(0), call('five', 1)]), chain(1), 8);
    expect(r.blocker).toMatch(
      /so \[sp,#0\] is its outgoing stack argument — but the frame address \[sp,#0\] is read through a runtime index/,
    );
  });

  // `u32 *p = a - 1` with `u32 a[3]` at [sp,#4]: `p[i]` is based at [sp,#0], beneath the array,
  // where a K&R call's fifth argument is staged (corpus/agbcc-indexed.s `below*`)
  test('a read based beneath its array bounds nothing where a store it never reaches is staged', () => {
    const below1 = line([st(4), st(8), st(0xc), idx(0), st(0), call('kr', 0)]);
    expect(loadedWordBound(below1, chain(1), new Set([0]), 0)).toBe(Infinity);
    expect(run(below1, chain(1), 0x10).blocker).toMatch(/the store to \[sp,#0\] reaches `bl kr` unread/);
  });

  test('…whether the staged word follows the read, a call does, or it is on another path', () => {
    // below5: the fifth word staged before the read of the sixth, which follows it
    const below5 = line([st(8), st(0xc), st(0x10), st(0), idx(0), st(4), call('kr', 0)]);
    expect(run(below5, chain(1), 0x14).blocker).toMatch(/the store to \[sp,#4\] reaches `bl kr` unread/);
    // below6: the call and its staged word before the read
    const below6 = line([st(4), st(8), st(0xc), st(0), call('kr', 0), idx(0)]);
    expect(loadedWordBound(below6, chain(1), new Set([0]), 0)).toBe(Infinity);
    expect(run(below6, chain(1), 0x10).blocker).toMatch(/the store to \[sp,#0\]/);
    // the read on one arm, the staged word on the other
    const arms = [blk([st(4), st(8)]), blk([idx(0)]), blk([st(0), call('kr', 0)])];
    expect(loadedWordBound(arms, [[], [0], [0]], new Set([0, 1, 2]), 0)).toBe(Infinity);
    expect(run(arms, [[], [0], [0]], 0x10).blocker).toMatch(/the store to \[sp,#0\]/);
  });

  test('a read the stores reach only through a call bounds nothing', () => {
    const r = run([blk([st(0), st(4)]), blk([call('g', 0)]), blk([idx(0)])], [[], [0], [1]], 8);
    expect(r.blocker).toMatch(/the store to \[sp,#0\]/);
  });

  test('the bound steps down base by base, and stops at the first a store defeats', () => {
    // [8, ∞) is read back by the read based at 8; [0, 8) holds a store no read reaches
    const blocks = line([st(8), st(0xc), idx(8), st(0), idx(0), st(4), call('g', 0)]);
    expect(loadedWordBound(blocks, chain(1), new Set([0]), 0)).toBe(8);
  });

  test('a read in a dead block bounds nothing', () => {
    const r = analyze({
      blocks: [blk([st(0), call('five', 0)]), blk([idx(0)])],
      preds: [[], [0]],
      live: new Set([0]),
      localArea: 8,
      argRegs: 4,
      capturedWholeFrame: false,
      outgoingAreaNeverLoadedFrom: 0,
    });
    expect(r.blocker).toMatch(/the store to \[sp,#0\]/);
  });
});
