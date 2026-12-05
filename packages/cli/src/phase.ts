// asmlift — the ranked run's phase clock. A ranked run is four phases with wildly different costs
// — enumerate the candidates, compile each one, score each object, order the results — and the
// `asmlift: [phase]` line is what a run says about each. A per-phase claim then comes from the log
// everyone already pastes, instead of from a rig outside the tree the next round has to rebuild.
//
// The clock is a VALUE the ranked path owns, not a module global: `main.ts` mints one per run and
// threads it through `rank.ts`. A caller that mints none takes no timing and keeps no state.
//
// A phase nobody framed is simply ABSENT from the line, and one of them is absent by default: the
// serial driver (`--jobs 1`) does not frame its ordering pass, so `rank` appears only on a pooled
// run, and on a serial one that pass's cost sits inside `main-thread idle+other` with everything
// else this clock does not name. An absent phase is not a phase that cost nothing.
//
// `compile` is summed ACROSS workers and legitimately exceeds the wall clock; that ratio is the
// pool's average parallelism, and it is the number that says whether more `--jobs` would help.
// `score` is summed the same way where the workers score their own objects (rank.ts
// `CandidateScorer`): each worker reports what its score took, and none of it held the main thread.

/** A ranked run's phases. `rank` is the final ordering pass, separate from `score` because they
 *  are the two halves the pooled driver splits — and one of them is one call per candidate. */
export type Phase = 'enumerate' | 'compile' | 'score' | 'rank';

const PHASES: Phase[] = ['enumerate', 'compile', 'score', 'rank'];

export class PhaseClock {
  readonly #ms = new Map<Phase, number>();
  readonly #calls = new Map<Phase, number>();
  readonly #started = performance.now();
  // Inclusive time charged by the children of each OPEN synchronous frame, so a phase that
  // contains another one reports its own work: the serial driver compiles inside the call it
  // scores in, and a `score` that quietly counted the compile would be the whole profile wrong.
  readonly #children: number[] = [];
  // Of everything charged, the part that HELD the main thread. Which phases those are is a
  // property of the run and not of the phase name: the pooled driver awaits its compiles, so the
  // main thread is free through them, while the serial driver runs each one on it.
  #heldMs = 0;
  /** How many concurrent producers charged `compile` — reported so a summed figure larger than
   *  the wall clock reads as parallelism rather than as a broken measurement. */
  workers = 1;

  #add(phase: Phase, ms: number, held: boolean): void {
    this.#ms.set(phase, (this.#ms.get(phase) ?? 0) + ms);
    this.#calls.set(phase, (this.#calls.get(phase) ?? 0) + 1);
    if (held) {
      this.#heldMs += ms;
    }
  }

  /** Charge one SYNCHRONOUS phase, exclusive of any phase nested inside it. */
  time<T>(phase: Phase, fn: () => T): T {
    const t0 = performance.now();
    this.#children.push(0);
    try {
      return fn();
    } finally {
      const elapsed = performance.now() - t0;
      const nested = this.#children.pop() ?? 0;
      if (this.#children.length > 0) {
        this.#children[this.#children.length - 1] += elapsed;
      }
      this.#add(phase, elapsed - nested, true);
    }
  }

  /** Charge one AWAITED phase. Flat, and outside the nesting stack above: several of these are in
   *  flight at once in the pooled driver, so there is no one frame such a charge belongs to. */
  async timeAsync<T>(phase: Phase, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.#add(phase, performance.now() - t0, false);
    }
  }

  /** Charge one call of a phase that ran OFF this thread and timed itself: a compile worker scoring
   *  the object it built (rank.ts `CandidateScorer`). Summed across workers like `compile`, and never
   *  counted as holding the main thread. */
  charge(phase: Phase, ms: number): void {
    this.#add(phase, ms, false);
  }

  /** What this clock has charged one phase, in milliseconds and calls — the same numbers
   *  `report()` renders, for a caller that wants them rather than the line. */
  charged(phase: Phase): { ms: number; calls: number } {
    return { ms: this.#ms.get(phase) ?? 0, calls: this.#calls.get(phase) ?? 0 };
  }

  /** One `asmlift: [phase]` line. `main-thread idle+other` is the wall minus everything charged
   *  that held the main thread — the pool's waiting, plus all the work this clock does not name —
   *  so it is the honest size of what a reader may NOT conclude from the numbers beside it. */
  report(): string {
    const wall = (performance.now() - this.#started) / 1000;
    const s = (phase: Phase) => (this.#ms.get(phase) ?? 0) / 1000;
    const parts = PHASES.filter((p) => this.#calls.has(p)).map((p) => {
      const n = this.#calls.get(p) ?? 0;
      const pooled = p === 'compile' && this.workers > 1 ? ` over ${this.workers} workers` : '';
      return `${p} ${s(p).toFixed(1)}s${pooled} (${n} call${n === 1 ? '' : 's'})`;
    });
    const other = wall - this.#heldMs / 1000;
    return `asmlift: [phase] wall ${wall.toFixed(1)}s · ${parts.join(' · ')} · main-thread idle+other ${other.toFixed(1)}s\n`;
  }
}

/** `clock.time`, tolerating the absent clock every non-CLI caller has. */
export const timed = <T>(clock: PhaseClock | undefined, phase: Phase, fn: () => T): T =>
  clock ? clock.time(phase, fn) : fn();

/** `clock.timeAsync`, same. */
export const timedAsync = <T>(clock: PhaseClock | undefined, phase: Phase, fn: () => Promise<T>): Promise<T> =>
  clock ? clock.timeAsync(phase, fn) : fn();
