// asmlift structurer — the structure options whose READS are tracked (`TrackedSettings`): the
// values `structure()` can only get by asking, so a ranked enumeration knows which of them one
// structuring consulted and never re-structures a setting that differs only in one it did not
// (rank.ts THE READ-SET SKIP).

/** The tracked options and what each means to `structure()`. A VARIATION's rationale lives at its
 *  `STRUCTURE_VARIATIONS` entry (rank-variations.ts) or, for the two sense booleans, beside the
 *  settings rank.ts builds from them. */
export interface TrackedValues {
  /** Divergent `if` (both arms terminate, no join): spell it with the forward branch on the negated
   *  condition, the taken arm as `else`. The target's `preserveDivergentBranchSense` behaviour
   *  (target.ts) is the default, `true` where it states none; rank.ts's `/flip-branch` is the other. */
  preserveDivergentBranchSense?: boolean;
  /** Spell a JOINED two-armed `if` with the negated condition and swapped arms: the asm branched
   *  forward to the taken block and fell through to the other, so a compiler that preserves
   *  source branch direction saw the FALL-THROUGH arm as `then` — the same layout evidence the
   *  divergent case reads, which post-dominance hides here because both arms reconverge. Defaults
   *  to `preserveDivergentBranchSense` rather than to a constant, so a target that opts out of the
   *  divergent claim opts out of this one; target.ts says how.
   *
   *  This is the ZERO POINT of rank.ts's `/flip-join` variation, not a per-compiler fact that
   *  closes the question — docs/level-tower.md wants a default only where the mapping is a
   *  FUNCTION, and benchmark rows still reach their winning spelling through the variation rather
   *  than through this default. Read it forward only: it says which sense to emit ABSENT evidence
   *  of an inversion, never that the asm's layout WAS the source's sense. What agbcc contributes is
   *  the refusals — its gcc Makefile SRCS compiles neither sched.c nor reorg.c and toplev.c never
   *  sets flag_schedule_insns, and gcse.c runs one_code_hoisting_pass only `if (optimize_size)`,
   *  which toplev.c sets for -Os alone — so no scheduler and no hoister moves an arm's body across
   *  the branch after stmt.c laid the arms out in source order.
   *
   *  Three mechanisms DO invert the sense, and each is per-SITE where this option is per-function,
   *  so no value here is right in every `if` of a function that holds several: a short-circuit
   *  fold picks which successor is `taken` from the asm's branch polarity, which on Thumb the
   *  branch RANGE decides (raise/shortcircuit.ts); a relay past a branch's reach inverts to jump
   *  around the long form; and a rotated loop's zero-trip guard is an `if` no source wrote at all
   *  (`synthetic:fib`, `for(i=0;i<n;i++)`, emits `if (0 >= a0) … else do{…}while`), so there no
   *  spelling is the faithful one and only the differ can choose. `senseFromFoldEvidence` below
   *  answers the FIRST of the three per site, off the fold's own record. */
  negateJoinedBranchSense?: boolean;
  /** Spell a branch-sense site from the SHORT-CIRCUIT FOLD'S own orientation evidence, where the
   *  fold left some, instead of from the two booleans above. `raise/shortcircuit.ts` stamps the
   *  fused branch with three facts: `scSharedOnFall` — whether the arm both tests reach was FALLEN
   *  INTO rather than branched to, and so, since gcc lays a condition's arms out in source order,
   *  whether it is the source's `then` — `scSharedIsTaken`, which successor slot that arm landed in
   *  here, and `scEdgeRelayed`, whether a long-branch trampoline sat on either edge, which is the
   *  layout where the source-order premise is inverted and therefore must not be consulted. The
   *  site NEGATES in one cell only: the shared arm in the TAKEN slot, branched to, no relay — the
   *  taken slot holding the source's `else`. Per SITE, which is the point: the booleans are per
   *  function, and a function whose `if`s were written in opposite senses has no right value for
   *  either.
   *
   *  A site the fold did not touch carries no stamp and keeps its boolean, so this changes nothing
   *  on a function with no short-circuit chain. rank.ts's `/site-sense` variation; it is a VARIATION and not
   *  a default because the source-order premise under `scSharedOnFall` is a claim about gcc's
   *  layout that the differ referees per row — and because one cell of the table is genuinely
   *  undecided by these three facts (see the census at the read). */
  senseFromFoldEvidence?: boolean;
  /** Order a measured edge's ACYCLIC copy set by the def-position proxy instead — the
   *  `/copy-defpos` ranked sibling of the write-order spelling (rank.ts). A CYCLIC set keeps the
   *  record either way: there an instruction names the compiler's temp, and no arm of the fan may
   *  contradict it (`copySetIsCyclic`). Not a target field and deliberately not one: which order a
   *  compiler laid out is two-sided inside one compiler, so the differ referees it per row. Inert
   *  on an unmeasured pred, where the proxy is already what runs. */
  preferDefPosCopyOrder?: boolean;
  /** Keep an edge's copy order where another copy reads the first copy's destination, by naming
   *  the reader's integer casts that read it into temps first (structure/edge-copies.ts
   *  `sequentialize`) — the `/copy-name` ranked sibling of the default, which emits the reader
   *  first. Read only where it would change the emission. */
  nameClobberedCopyReads?: boolean;
  /** Merge two variables that a merge copy would join, when the values under them never interfere
   *  (structure/namecoalesce.ts). Off by default; rank.ts enumerates the ON spelling as the
   *  `/merge-names` variation. Which variables the compiler's own coalescer shared is not derivable
   *  from the naming, and removing a copy is worth less than it looks — the compiler coalesces most
   *  of them itself. What moves the score is which values share a register, and that splits per
   *  function. */
  coalesceMergeNames?: boolean;
}

export type TrackedOption = keyof TrackedValues;

/** Every tracked option, in the order a key spells them. */
export const TRACKED_OPTIONS = [
  'preserveDivergentBranchSense',
  'negateJoinedBranchSense',
  'senseFromFoldEvidence',
  'preferDefPosCopyOrder',
  'nameClobberedCopyReads',
  'coalesceMergeNames',
] as const satisfies readonly TrackedOption[];

/** The values of the tracked options for one structuring, readable ONLY through {@link read}, which
 *  records the option as consulted. The fields are private, so a read that is not recorded does not
 *  compile: that is what lets rank.ts conclude from a structuring's read set that the other value
 *  of an unread option would have run the same steps and built the same tree.
 *
 *  A READ IS RECORDED WHERE THE OTHER VALUE COULD CHANGE WHAT THE STRUCTURING DOES NEXT, and a
 *  reader that can tell it could not passes `decides`: the two edge-copy orders that agree on an
 *  edge, the name coalescing that finds nothing to rename. Reads are never rolled back: one made by
 *  a ladder rung that then declined counts, since the other value could have changed the decline.
 *
 *  Two kinds. `fixed` records nothing and never calls `decides`: every structuring outside a ranked
 *  enumeration, which has no use for a read set and should not pay for one. `recording` is the
 *  enumeration's. `pinning` derives the settings of a run that forces some options to constants
 *  (`assertDefaultAccepts`'s reset): a pinned option is not recorded, because that run reads the
 *  constant whatever the setting holds, and every other read is recorded in both. */
export class TrackedSettings {
  readonly #values: Readonly<Record<TrackedOption, boolean>>;
  readonly #pinned: ReadonlySet<TrackedOption>;
  readonly #reads = new Set<TrackedOption>();
  readonly #outer: TrackedSettings | undefined;

  /** For a test double: a subclass that drops a read on purpose overrides {@link record}. */
  protected constructor(values: TrackedValues, pinned: ReadonlySet<TrackedOption>, outer?: TrackedSettings) {
    const preserveDivergentBranchSense = values.preserveDivergentBranchSense ?? true;
    this.#values = {
      preserveDivergentBranchSense,
      negateJoinedBranchSense: values.negateJoinedBranchSense ?? preserveDivergentBranchSense,
      senseFromFoldEvidence: values.senseFromFoldEvidence ?? false,
      preferDefPosCopyOrder: values.preferDefPosCopyOrder ?? false,
      nameClobberedCopyReads: values.nameClobberedCopyReads ?? false,
      coalesceMergeNames: values.coalesceMergeNames ?? false,
    };
    this.#pinned = pinned;
    this.#outer = outer;
  }

  /** Settings whose reads are not recorded. */
  static fixed(values: TrackedValues = {}): TrackedSettings {
    return new TrackedSettings(values, new Set(TRACKED_OPTIONS));
  }

  /** Settings that record every read. */
  static recording(values: TrackedValues = {}): TrackedSettings {
    return new TrackedSettings(values, new Set());
  }

  /** The value of `option`, recorded as read unless `decides` says the other value would do the
   *  same here. `decides` is called at most once, and never for a pinned option. */
  read(option: TrackedOption, decides?: () => boolean): boolean {
    if (!this.#pinned.has(option) && (decides === undefined || decides())) {
      this.record(option);
    }
    return this.#values[option];
  }

  /** Records `option` as read, here and in the settings this one was derived from. */
  protected record(option: TrackedOption): void {
    this.#reads.add(option);
    this.#outer?.record(option);
  }

  /** These settings with `values` forced: reads of the forced options are not recorded, and every
   *  other read is recorded in the result and in these. */
  pinning(values: TrackedValues): TrackedSettings {
    const next = { ...this.#values };
    const pinned = new Set(this.#pinned);
    for (const option of TRACKED_OPTIONS) {
      const value = values[option];
      if (value !== undefined) {
        next[option] = value;
        pinned.add(option);
      }
    }
    return new TrackedSettings(next, pinned, this);
  }

  /** The options read so far. */
  reads(): ReadonlySet<TrackedOption> {
    return new Set(this.#reads);
  }

  /** Records the reads of a run these settings stand for without running it (a memo's answer). */
  replay(reads: Iterable<TrackedOption>): void {
    for (const option of reads) {
      if (!this.#pinned.has(option)) {
        this.record(option);
      }
    }
  }

  /** Every value and which are pinned, as text: two settings with one key run alike and record
   *  alike. For a memo's key, and nothing a structuring may branch on. */
  memoKey(): string {
    return TRACKED_OPTIONS.map(
      (option) => `${this.#values[option] ? 't' : 'f'}${this.#pinned.has(option) ? '!' : ''}`,
    ).join('');
  }
}

/** The settings of a structuring that was handed none: every default, nothing recorded. */
export const DEFAULT_TRACKED_SETTINGS = TrackedSettings.fixed();
