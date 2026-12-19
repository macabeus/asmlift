// THE STRUCT-NAME ALLOCATOR, in one place because there are three minters of synthesized struct
// names (raise/structs.ts `Struct<N>`, raise/struct-arrays.ts `Elem<N>`, l3/offmember.ts `Off<N>`)
// and each had rolled its own scan, at two different strengths.
//
// `l3/hoist.ts`'s header states the rule for LOCALS — "every pass that mints a local takes
// `nameAllocator` (or `takenNames`, to number its own)". This is that rule for structs.
//
// THE CONTRACT IS MONOTONE, never first-free: the next index is past EVERY taken one. Skipping a
// CONTIGUOUS PREFIX is a weaker guarantee than being free — a set holding `Off0` and `Off2` stops
// a first-free walk at 1, and the name minted after it is `Off2` again, one layout declared twice
// under one name, which is invisible in the tree (`structs` is a list, not a map) and surfaces
// either as a compile error or, through a name-deduping consumer, as one access reading another
// layout's member. That is the class of silent loss PR #127 named for `localNames`.
//
// AND AT THE Elem AND Off CALL SITES THE SEED IS 0. Measured, not assumed: instrumenting both and
// lifting every corpus function gives 1498 `Elem` seeds and 1417 `Off` seeds map-less, 417 and 398
// map-ful, all zero. Each of those two prefixes has exactly one minter and each minter runs once
// per function (raise/pre-recovery.ts is a linear pass list, `/offmember` a single respell), so no
// tree either one is handed can already carry its own prefix. `/narrow-member` is the exception
// that the monotone contract below exists for: it mints `Off<N>` too, before the respell set
// (rank-variations.ts PRE_RESPELL_VARIATIONS), so `/offmember` can be handed a tree carrying it.
//
// THE `Struct` PREFIX IS THE COUNTER-EXAMPLE, and it is why the contract is not simply "return 0":
// TWO passes mint it, raise/memberarrays.ts ahead of raise/structs.ts in the pre-recovery list, so
// the second is routinely handed a graph already carrying the first's `Struct<N>` types and seeds
// past them (its own note at the seeding site says so).
//
// THAT IS NOT THE SAME AS A GUARD WITH NO INHABITANT, and the difference is why this is kept
// where such a guard is not. A refusal with no inhabitant still asserts a hazard, and starts
// deleting candidates the day its predicate widens; an allocator with no taken name is the
// IDENTITY — it returns the same 0 a hand-rolled counter returns. What it buys is that the 0 is a
// computed fact rather than a caller invariant nothing checks. The price is one scan of the taken
// names per call, which at the `Elem` site is a type-graph walk.
export function nextStructIndex(taken: Iterable<string>, prefix: string): number {
  const re = new RegExp(`^${prefix}(\\d+)$`);
  let next = 0;
  for (const name of taken) {
    const m = re.exec(name);
    if (m) {
      next = Math.max(next, Number(m[1]) + 1);
    }
  }
  return next;
}
