# asmlift benchmark — m2c vs asmlift decompilation quality

A reproducible, **extensible** benchmark comparing the decompilation quality of
[`m2c`](https://github.com/matt-kempster/m2c) and asmlift over the seven toolchains asmlift supports, scored with the same
`objdiff` engine asmlift uses. Built to become a **live QA pipeline**: re-run it as asmlift evolves
and watch match/compile/error rates move.

## What it measures

For every `(function × toolchain)` case it runs BOTH decompilers and records, per decompiler —
**one classifier, applied identically to both columns** (`src/eval/outcome.ts`):

> **Vocabulary.** A **case** is the measurement unit: one function on one toolchain (one function
> can appear as several cases); after a run, each case is one **row** of the artifact (`results/projects/<project>.json`) — the two
> words name the same thing before and after measurement. A **tier** is a dataset half: synthetic
> (authored probes) vs real (verbatim decomp-project functions). A **candidate** is one compilable
> source a decompiler emits for a case (asmlift may emit several and rank them); the **target
> object** (or reference object) is the compiled reference C the candidate is byte-compared
> against — distinct from the `--target` toolchain ID. **Match** = compiles AND objdiff score 0 =
> **byte-exact**: three spellings of one predicate. **Gap size** is the measured objdiff distance
> of the best compiling candidate on a non-matching case. **Provenance** (`meta.asmlift`) records
> which asmlift commit produced the numbers, and whether the tree was dirty.

| outcome      | meaning                                                                                                                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `match`      | output compiles **and** objdiff score is 0 (byte-exact)                                                                                                                                                                                                                       |
| `nonmatch`   | output compiles but score > 0 (with the objdiff difference count)                                                                                                                                                                                                             |
| `declined`   | output bears explicit incompleteness markers — asmlift's `ASMLIFT_ERROR`; m2c's `M2C_ERROR`/`M2C_UNK`/`M2C_CARRY`/`?` type placeholders. Deliberately uncompilable, never scored (a marker compiled out could byte-match wrong code)                                          |
| `noncompile` | marker-free output that claims completeness but fails to compile — the case's record keeps the source AND the compiler's diagnostics. On a ranked row whose fan was declared stillborn (core `stillborn.ts`), `fanNotCompiled` says how many of `fanSize` were never compiled |
| `failed`     | no usable output at all (crash, `Function not found`, empty)                                                                                                                                                                                                                  |

plus a transparent **readability heuristic** (`quality`), a measured **gap size** for
non-matching rows.

The `declined` label is symmetric: capability gaps on both sides. Every real row **receives its
context**: 378 of the 421 rows are flagged `m2cCtx` in their manifest, which feeds m2c that row's
vendored project context verbatim (the row publishes the file as `ctxRef`). A row may instead carry
a hand-written `ctx`, held symmetric with the `proto` hints asmlift gets by
`test/authored-facts.test.ts`; one row does — a C++ unit, whose vendored context is not C and so
cannot be handed to m2c's C parser at all (residual 5). The 42 C++ rows of pikmin carry NO m2c
context, and the reason is m2c's rather than the dataset's: its `--context` parser is pycparser — C,
and only C — so a C++ unit's own vendored context does not degrade it, it makes it FAIL
(`manifests.ts`). The unit's callee DECLARATIONS reach both tools anyway: asmlift reads them out of
the vendored context the candidates compile in, and on a row m2c gets no project context for, m2c
gets the same entries as a C declaration block appended to its `ctx` (`cases/context-proto.ts`
`m2cDeclarations`; the row publishes it). Synthetic rows carry the prototype in
the dataset (`ctx` — mirroring `proto`) and nothing else. The boundary is firm: a real context is
what that translation unit preprocesses to, **never an invented type** (where a project types a
global as a raw byte arena, a made-up struct would copy the answer out of the reference source),
and the row's own signature is not pasted into it out of `funcC` — the one channel by which it
still arrives on 1 row is residual 4 below, disclosed and measured. Remaining m2c declines
are genuine modeling gaps — carry flags, unknown instructions, and callees the project itself
never declares — that context cannot fix; same class as asmlift's declines (the decline-reason
Pareto in Gap Analysis is the roadmap).

## Toolchains (the seven `--target` IDs)

All seven are live via asmlift's own scoring seam (`packages/cli/src/score.ts`), reused here so the benchmark
measures the exact compilers asmlift is tested against. Candidate compilation runs THROUGH the
same `decomp.yaml` path a real project uses (`src/decomp-config.ts`): the configs are COMMITTED
as live documentation — `dataset/toolchains/<id>/decomp.yaml`, one per toolchain, with machine
locations as `$ASMLIFT_*` placeholders (the same names `@asmlift/toolchains` honors as env
overrides) and the codegen flags as `{{flags}}`, which each row's flags fill. The harness
materializes them into the gitignored `.cache/decomp-configs/` and loads
them with the real loader — the native pair (agbcc, IDO) keeps its `tools.asmlift.compiler`
command mirroring the built-in invocation (parity enforced by `test/decomp-config.test.ts`),
while for the POOLED pair (KMC GCC and `mwcc_242_81`) the harness strips the compiler so the registry
built-ins (with container pooling) serve it, the same either/or a user gets. The three remaining
dockerized configs (GCC 2.7.2, `mwcc_233_163n`, `mwcc_247_107`) keep their command. The reproduction
scripts (`bench target`) get the command intact on every toolchain:

| id              | ISA / compiler                           | asm both decompilers read                   |
| --------------- | ---------------------------------------- | ------------------------------------------- |
| `agbcc`         | agbcc / ARM (GBA)                        | agbcc `.s` (shared by both — ARM is free)   |
| `ido7.1`        | IDO / MIPS (N64)                         | `objdump -d` → normalized to GNU-as for m2c |
| `gcc2.7.2kmc`   | KMC GCC / MIPS (N64, Docker)             | `objdump -d` → normalized for m2c           |
| `gcc2.7.2`      | GCC 2.7.2 / MIPS (N64, Docker)           | `objdump -d` → normalized for m2c           |
| `mwcc_242_81`   | CodeWarrior 2.4.2 / PowerPC (GC, Docker) | `objdump -d` → normalized for m2c           |
| `mwcc_233_163n` | CodeWarrior 2.3.3 / PowerPC (GC, Docker) | `objdump -d` → normalized for m2c           |
| `mwcc_247_107`  | CodeWarrior 2.4.7 / PowerPC (GC, Docker) | `objdump -d` → normalized for m2c           |

asmlift's MIPS/PPC frontends consume `objdump`; m2c wants GNU-as text, so `src/eval/m2c-normalizer.ts`
normalizes objdump -> GNU-as (faithful: same instructions/order, resyntaxed). ARM needs no
normalization (both read agbcc's `.s`).

## Important framing: context

The two tiers ask different questions, and they give the decompilers different things.

**Synthetic tier — cold recovery, symmetric by construction.** Both decompilers get the function's
declared signature and nothing else: no struct layouts, no global types. m2c gets it as a `ctx`
header, asmlift gets the same facts as `proto` hints, and `test/authored-facts.test.ts` holds the
two lists equal. This is the half that isolates _raw recovery from assembly_.

**Real tier — recovery with the project in hand, on both sides.** Here withholding project types
would not be neutral, because asmlift is handed the project's vendored **symbol map** on every
real row, and that map is not name-and-address: sizes, declaration shapes, signedness, array
extents, volatility, const-ness, address-cast macro bodies, and, where the vendoring found them,
callee signatures and struct tags with full field tables. So m2c is given the matching thing —
that row's own vendored preprocessed context, verbatim, via `--context` — on every real row.
How much of that map a project actually carries is a property of ITS vendoring, and on three of the
nine it is name, kind and size alone: residual 6 measures it. Out of the same ELF, asmlift is also
handed the bodies of the callees whose arity it guesses, frozen in `tu/<project>/callee-bodies.json.gz`
(`cases/callee-bodies.ts`). These are the bodies the CLI reads off `tools.asmlift.elf`, so a row
reads the callee bodies its repro script reads, while `bench fidelity` re-reads them the same. m2c reads a callee's arity from the declarations in its context.

**The row's own signature is no longer pasted into m2c's context out of the reference source.**
That is the harness's own leakage rule (core's `asIfUndecompiled`: "only CALLEE signatures
transfer"), and it now applies to both halves — with residuals 4 and 5 as the measured exceptions.
How m2c learns the row's own declaration, over the 421 real rows. Every count here is re-derived
from the manifests by `test/authored-facts.test.ts`, so none of them can go stale:

| how m2c learns the row's own declaration                                                                                                                                   | rows |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---: |
| the vendored context already declares it — the project's own header, which a user mid-decomp genuinely has: a header declares a function whose body is still `INCLUDE_ASM` |  124 |
| the forward declaration a manifest's `prependC` needs to compile the reference standalone — residual 4                                                                     |    1 |
| the one line `proto` also gives asmlift (`m2cOwnPrototype`, at most `void f(…);`)                                                                                          |  118 |
| the row's own hand-written `ctx` — residual 5                                                                                                                              |    1 |
| no context at all — its C++ unit's own is not C, so m2c infers the signature from the asm, as asmlift does                                                                 |   42 |
| nothing is appended, and m2c infers the signature as asmlift does                                                                                                          |  135 |

What those 125 declarations SAY — a bare name, or the full signature — is residual 12.

It is **not exact parity**, and pretending otherwise would be the same defect with the sign
flipped. The residuals run in both directions; none is closed here, because closing any of them
changes what asmlift is given or re-vendors the blobs both tools compile against, and this change
moves no asmlift row.

_Favouring m2c._

1. **Struct field tables.** `layout` is a vendoring product and only pokeemerald carries it in
   bulk (2180 of 54883 entries; af 26 of 85030, sa3 13, kleod 25 of 1844, marioparty3 7, snowboardkids2 5).
   The three dtk projects carry none, having no DWARF to vendor it from (residuals 6 and 10).
   Where m2c's context declares a record the map only sizes, m2c has field names asmlift must
   invent — `sa3:gSio32MultiLoadArea` is `{kind: data, size: 24}` in the map and
   `.state/.frameCounter/.type/.datap` in the context.
2. **Callee prototypes.** m2c reads them out of the headers; asmlift reads the same headers — the
   vendored context its candidates compile in (`cases/context-proto.ts`) — under the map's
   `signature` field, which the vendoring extracts for kleod and pokeemerald only, and under the
   manifest's `proto`. What is not symmetric is what each can READ: a declaration asmlift's scanner
   skips, or cannot size, falls back to the register guess, and m2c's C declaration block for the
   43 rows without a project context carries only what can be spelled for its C parser.
3. **`prependC` types.** A manifest's per-function `prependC` already feeds BOTH tools' compile,
   and m2c can READ it, so where it declares a struct type for a project static table
   (`pokeemerald:sBigMonSizeTable`) m2c learns field names the map gives only an element size for.
4. **`prependC` forward declarations.** On 1 row (`pokeemerald:AcroBikeHandleInputTurning`; 8 before
   the 2026-09-13 kleod swap, 7 of them kleod) the declaration the reference needs to compile
   standalone IS the row's own signature, and it is the only declaration of it in that context — the
   one place a signature fact still reaches m2c and not asmlift. Measured before the swap by deleting
   the line and re-running m2c: 3 of the 8 changed output (`ConfigureEntityBehavior`,
   `IsSelectButtonPressed`, `AcroBikeHandleInputTurning`), none a match either way. Not closed because closing it means re-vendoring the blob asmlift's candidate
   scorer also compiles against. Named by `test/authored-facts.test.ts`.

5. **A hand-written `ctx` has no cap.** `m2cOwnPrototype` exists to hold the vendored path at
   "what `proto` gives asmlift". A hand-written `ctx` does not go through it, and it cannot: no
   honest C declaration omits a return type, and `FnProto` has no field for one (residual 9 is the
   same hole from the other side). The one row on that path today,
   `ac-decomp:JW_JUTGamePad_read`, declares `OSTime OSGetTime(void)` — so m2c is told the callee
   returns 64 bits, and m2c's output uses it (`s64 temp_ret = OSGetTime();`). Here the cap would
   withhold nothing asmlift lacks: the manifest's `proto` says only `{"params": []}`, but a stated
   entry that says nothing of the return keeps the one the vendored context declares
   (`withContextPrototypes`), so asmlift's lift reads `s64` too and declines on it — a 64-bit return
   the frontend does not build from its register pair. It is on that path because its unit is C++:
   the vendored context is not C, so m2c's parser cannot be given it. A C++ row's other option is to
   be given no project context — only the callee declarations asmlift's lift read, as C
   (`m2cDeclarations`) — and infer its own signature from the asm as asmlift does, which is what
   pikmin's 42 take; `authored-facts.test.ts` pins each path by itself, and which of the two a C++
   row should take is open. Both tools decline the row today. The callee NAMES either side is told
   are already held equal by `test/authored-facts.test.ts`, and the same test pins the rows on this
   path by name.

6. **A symbol map with no type facts.** The justification above — sizes, shapes, signedness,
   extents — is a property of the vendoring, not of every project. ac-decomp's maps carry
   `{name, kind, size}` and nothing else (its linked ELF has no DWARF; 6,173 base entries and
   66,630 in the `foresta` module, `declared` 0, `shape` 0, `signature` 0, `layout` 0), while m2c
   gets that row's ~650 KB preprocessed context with every struct and every prototype. pikmin's map
   is the same shape (29,158 entries, names and sizes; its matching build carries no DWARF either),
   and so is Mario Party 4's (residual 10), so 126 of the 421 real rows are on that footing — and
   pikmin's rows are given no m2c context at all, so there the asymmetry runs the other way. The
   other six projects carry the shape family (`declared`: pokeemerald 24,538, marioparty3 902,
   kleod 332, sa3 153, af 89, snowboardkids2 27).

_Favouring asmlift._

7. **Scope.** The symbol map is whole-project and every row gets all of it; a context is one
   translation unit, so a fact another TU's headers declare reaches asmlift and not m2c.
8. **Named callees.** Four callees are named to asmlift through `proto` and are absent from the
   row's context, all on `sa3:sub_8001FD4` (`ValidateSave`, `PackSaveSector`, `WriteSaveSector`,
   `sub_8001A90`).
9. **Non-void rows.** On the 6 rows whose `proto` says the function is non-void and whose context
   does not declare it, asmlift is told that — and on 3 of them a parameter list as well
   (`af:mPl_SceneNo2SoundRoomType` `["s32"]`, `pokeemerald:GetAnchorCoord` `["s32","s32","s32"]`,
   `sa3:sub_8001FD4` `[]`, i.e. arity 0) — while m2c is told nothing: `proto` carries no return
   type to state, and inventing one would not be parity.

_Favouring m2c, on Mario Party 4 (`"tu": "unit"`)._

10. **No types at all in asmlift's map.** Mario Party 4's ELFs carry no DWARF (`main.elf`'s `.debug` is
    empty and no `.plf` has a debug section), so its vendored maps are names, addresses and sizes: no
    declaration shapes, no signatures, no layouts. m2c's context is the unit's full declarations.
11. **Every earlier function's signature.** A unit row's context is its unit before the function, so m2c
    reads the declarator of every function the unit defines above it — not only its callees — where an
    assembled row's context holds the headers and a `prependC`.

_Favouring m2c, across the tier._

12. **The row's own signature, where its project declares it.** On 84 of the 125 rows whose context
    already declares the function, that declaration carries a PARAMETER LIST — the full signature,
    return type and parameter types (`u32 BoardRandMod(u32 value);`,
    `static s32 GetDigit(s32 value, s32 place);`) — while asmlift's `proto` states void-ness and,
    on 3 rows, a parameter list (residual 9). Per project: marioparty4 23, kleod 15, ac-decomp 12,
    pokeemerald 12, sa3 11, marioparty3 6, snowboardkids2 5, af 0. Measured on `BoardRandMod` by deleting
    `u32 BoardRandMod(u32 value);` from the context and re-running m2c: it then emits
    `s32 BoardRandMod(u32 arg0)`, same body. Not closed for the reason residual 4 is not: the
    declaration is the project's own header text, and removing it re-vendors the blob asmlift's
    candidate scorer compiles against. What it no longer decides is an OUTCOME: a candidate whose
    signature contradicts the unit's is scored in the unit ladder's second rung
    (`compile/real.ts`), not published as a noncompile.

**A context is not one uniform thing**, and the repro scripts say so per row rather than
generalising. It is whatever that TU preprocesses to: af's manifest has `headers: []` — its
headers do not survive a host `cpp` — so an af row's entire context is that row's own `prependC`,
17 to 603 bytes of typedefs, while marioparty3's is ~168 KB of real header tree and one
pokeemerald row's is 410 KB. GCC attributes are **not** stripped: m2c's parser reads them, and
deleting `__attribute__((packed))` silently repadded the project's own structs.

## Dataset

- **Synthetic tier** (`--tier synthetic`) — `dataset/synthetic.ts`: authored C functions spanning common features
  (arithmetic, bitwise, compare/logic, width casts, memory, structs, arrays, loops, calls, nested
  control), each run on its assigned toolchains: 1,084 distinct functions, authored as 1,171 specs — a few carry a
  different source per toolchain — → 3,376 cases.
- **Real tier** (`--tier real`) — `dataset/real/*.json`: real matched functions extracted **verbatim** from nine decomp projects (ac-decomp, af, kleod, marioparty3, marioparty4, pikmin, pokeemerald, sa3, snowboardkids2), compiled standalone
  with asmlift's canonical toolchain flags using each project's headers as context: 421 cases
  (one toolchain each). Real game-code shapes, for anti-overfitting.

Reference objects — the byte-exact goal each case is scored against — are built by compiling the reference C with asmlift's toolchain (not the shipped ROM object)
— so "match" means "reproduces our deterministic re-compile of real code", the right question for a
decompiler, and asmlift's frontend (calibrated to those exact flags) is applicable.

## Running

ONE entry point — `src/cli.ts` (`pnpm bench <subcommand>`). Before results publish to
apps/web, the **script-fidelity gate** (`pnpm bench fidelity`) re-executes both reproduction
scripts for every function and fails the pipeline on any undocumented divergence from its
measured row (asmlift divergences in the classes the scripts themselves document as approximate
— real-tier scoring context, prototype hints — print as warns, never silently) — what users
copy is what the gate ran. The default `run` is the parallel
orchestrator (parallel child processes — 'shards' — taking rows off one shared queue per tier, + Docker container pool + content-keyed caches, see Caching below; what a run
costs is measured in `docs/bench-cost.md`):

```bash
pnpm bench run                        # both tiers -> results/{synthetic,real}.json (intermediates)
pnpm bench run --tier synthetic --only divc      # targeted subset
pnpm bench run --serial               # in-process, for debugging
pnpm bench in-flight                  # is a run measuring this worktree RIGHT NOW? exit 1 if so,
                                      #   naming the record `bench run` writes while it works
                                      #   (`/tmp/asmlift-bench-running-<uid>/<pid>.json`). Run it
                                      #   before ANY phase that edits the tree: the provenance
                                      #   sampler below is sticky, so one mid-run edit costs the
                                      #   whole run. `bench run` reads the same register and
                                      #   refuses a second run writing a tier file the live one is
                                      #   writing, or a second FULL bench anywhere on this machine;
                                      #   `--no-lock` is the sanctioned way past that
pnpm bench:merge                      # = bench merge: tiers -> results/{index.json,projects/}, then publish
pnpm bench publish                    # re-stage the merged artifact into the web app alone
pnpm bench:smoke                      # one trivial fn through every available toolchain
pnpm bench repro <sym|id> --run       # reproduce ONE published row outside the harness: writes
                                      #   that row's own generated script into .local/repro/<row>/
                                      #   with this machine's paths filled in, runs it, reports the
                                      #   `[ranked]` line. `bench target` is its step 1, not this.
                                      #   docs/ranked-repro.md is the argument
pnpm bench fan <sym|id>               # every CANDIDATE the harness ranked for ONE row, not just
                                      #   the winner it published: the `[score]` table, the
                                      #   [dropped]/[withheld] lists, the `[ranked]` line — and on
                                      #   a stillborn fan, how many were NOT COMPILED.
                                      #   `--enumerate` lists the fan without compiling anything,
                                      #   `--show <variations>` prints one candidate's C, `--force`
                                      #   scores a fan over 2,000, `--base <ref>` prints the fan
                                      #   MULTIPLIER against what that artifact recorded for the
                                      #   same row -- and on a declined row, the count that LEFT.
                                      #   Neighbour of `bench repro`: that one re-runs the row's
                                      #   PUBLISHED script, this one opens the ranking the
                                      #   script's one line summarises
pnpm bench fan <sym> --asm <f.s> --toolchain <id>
                                      # ...or price a function that is NOT a row at all: one `.s`,
                                      #   one toolchain, ENUMERATION ONLY (scoring needs a target
                                      #   object, which a bare `.s` does not carry). Runnable on
                                      #   any corpus file:
                                      #     pnpm bench fan gcd \
                                      #       --asm packages/core/test/corpus/ido-gcd.asm \
                                      #       --toolchain ido7.1        # -> 4 candidates
                                      #   `--toolchain` means nothing WITHOUT `--asm` and is
                                      #   refused there: a row names its toolchain in its own id
pnpm bench sweep [--base <ref>] [--fan]    # corpus-wide compile-free differential re-lift: what
                                           #   would move, without compiling anything
pnpm bench gates --pass <id>               # the refusal census of one tabled pass — corpus-wide,
                                           #   enumeration only, ~10 s over the agbcc synthetic tier
pnpm bench baseline <row>                  # phase 0 of a round: what the PUBLISHED benchmark says
                                           #   about this row, and whether that is still the answer
                                           #   (`--base origin/main`, not HEAD; docs/baseline-freshness.md)
pnpm bench stale-check                     # is the committed artifact still measuring this code?
                                           #   emits `stale=true|false` for Actions; a thrown safety
                                           #   refusal (shrunk coverage, dirty provenance) exits 1
pnpm bench verify apps/benchmark/dataset/real/<p>.json   # compile-check loop for manifests
pnpm bench flags [--project <p>] [--only <s>] [--write]
                                           # every real unit's flags, derived from the project's
                                           #   build at the checkout's HEAD, with each row checked
                                           #   against the ROM; --write stores them in the manifest
                                           #   (a Makefile project with no unit yet names its
                                           #   compiler with --toolchain)
pnpm bench regression --base origin/main   # gate: exit 1 on any lost match or vanished row --
                                           #   TWICE: once against `--base`, then again over the
                                           #   rows THIS BRANCH added since it (which the first
                                           #   comparison, walking the base's rows, never reaches).
                                           #   The second half is a comparison only BEFORE the
                                           #   regenerated artifact is committed -- after that it
                                           #   would read the fresh file back out of HEAD, so it
                                           #   says NOT CHECKED rather than a green zero
pnpm bench diff --base origin/main         # gate: exit 1 if ANY compared field moved, row by row --
                                           #   and then NAMES the field moves on rows this branch
                                           #   added since `--base`, which are `ADDED` there forever
                                           #   exit 2 if the artifact was never regenerated: it is
                                           #   committed, so an unrun gate compares the base with
                                           #   ITSELF and prints a green line having measured nothing
cd apps/web && pnpm run build         # the site (the Benchmark view renders the artifact)
```

### Caching (what a number means)

Results are cached in `apps/benchmark/.cache/` keyed by CONTENT (the case + the decompiler build
inputs), so a warm re-run only recomputes what changed. `ASMLIFT_BENCH_CACHE=0` bypasses the
cache entirely — use it for A/B runs where you need every case recomputed from scratch (the cache
key derivation is in `src/cache.ts`; the m2c side fails closed on a dirty m2c checkout).
`ASMLIFT_DOCKER_POOL=0` disables the persistent container pool (the docker-cost A/B switch, see
`packages/toolchains/src/compile.ts`).

A SECOND cache sits a level below that one and is **on by default**: it serves the candidate
objects a previous run of the same toolchain already compiled (`packages/cli/src/candcache.ts`).
It changes no result — the same rows, the same scores — and on a compile-dominated run it is the
difference between minutes and tens of minutes. It is not a historical archive: hit rate decays as
the variations accumulate. `ASMLIFT_CANDCACHE=0` (or `off`, or SET-BUT-EMPTY) bypasses it, so does
`ASMLIFT_BENCH_CACHE=0`; `ASMLIFT_CANDCACHE=verify` compiles everything anyway and audits the store
against it, failing the run on any disagreement. Serving mode audits itself too, on a sampled 2% of
the keys it serves — the `[candcache]` line carries `sample=…%/seed=…`, and a shard that finds a
disagreement FAILS. The modes, what the store keys and refuses, and its limits are below
("Modes, refusals and limits"); the CLI never uses it.

**What that audit is worth here, measured 2026-08-31 on a full run of the then-948-row corpus**
(warm store, 16 shards, nothing planted): the shards served **10,221 objects and 50,583
stored REJECTIONS** — 83% of served answers are the negative half — and re-compiled **1,283 of them
(2.11%) to compare against the store: 210 objects, 1,073 rejections, 0 disagreements**, with
`sampled` reconciling exactly against the audits it accounts for. The rejection direction is the
one that silently drops a spelling from a row's fan, and a `bench run` is the only thing in this
repo that exercises it at all; the LoadBGTilemapData fan the rate was measured on has 0 of them.
Sum the per-shard `[candcache]` lines to check it. A shard that starts cold (`miss` only) audits
nothing, which is the same reason CI's audit is inert: a hosted runner starts with an empty
store.

**Which bench compiles it actually reaches** — measured per toolchain with a private store
(`ASMLIFT_CANDCACHE_DIR=<empty> ASMLIFT_CANDCACHE_TRACE=1 pnpm bench run --tier … --toolchain … --serial`),
because the answer is not what the `decomp.yaml` files suggest:

| tier      | toolchain                                          | reaches the cache?                                                | why                                                                                                                                                                             |
| --------- | -------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| synthetic | `agbcc`                                            | **yes** — `label=command`, 1 namespace / 15 keys                  | the generated `decomp.yaml` command, through `compileFromCommand`                                                                                                               |
| synthetic | `ido7.1`                                           | reaches it and is **REFUSED**, 0 keys stored                      | the stamp probe finds the object is not a pure function of its input (IDO bakes the input path in)                                                                              |
| synthetic | `gcc2.7.2kmc`, `mwcc_242_81`                       | **yes** — `label=bench-pooled-<toolchain>`                        | POOLED: `decomp-config.ts` compiles through `compile/docker-cache.ts`, never `compileFromCommand`                                                                               |
| synthetic | `mwcc_233_163n`, `mwcc_247_107`                    | n/a                                                               | no synthetic rows                                                                                                                                                               |
| synthetic | `gcc2.7.2`                                         | n/a                                                               | no synthetic rows                                                                                                                                                               |
| any       | native `gcc2.7.2`, `mwcc_233_163n`, `mwcc_247_107` | **yes** — `label=command`                                         | a host that runs them natively compiles a row without a compile of its own (`bench smoke`) through `dataset/toolchains/native-commands.yaml`, keyed like the committed commands |
| real      | `agbcc`                                            | **yes** — `label=bench-agbcc`, 9 keys on one row pair             | `compile/agbcc.ts`, the harness's own pipeline — NOT the `decomp.yaml` command                                                                                                  |
| real      | `gcc2.7.2`, `gcc2.7.2kmc`, `mwcc_*`                | **yes** — `label=bench-gcc272`, `bench-kmc`, `bench-<mwcc build>` | `compile/docker-cache.ts`, keyed by the image's content ID and the mounted compiler by content                                                                                  |
| real      | `ido7.1`                                           | **no** — no `[candcache]` line at all                             | IDO writes its input's path into the object, so nothing wires the cache for it                                                                                                  |

One consequence worth stating plainly: the real-tier agbcc path is reached under
`label=bench-agbcc`, the containerized toolchains under their own labels, and `ASMLIFT_CANDCACHE=0`
is the only switch over them. A reproduction script's `decomp.yaml` command (what `bench target`
hands it) is not the benchmark's own as the store reads it, so every key of it is refused
(`REFUSED-KEY reason=the-command-is-not-a-bench-template`).

**`bench fidelity` runs both of every row's scripts — m2c's and asmlift's — with
`ASMLIFT_CANDCACHE=0`**, pinned in `runScript`. That gate exists to prove a READER who copies a published script reproduces the
published row, and a reader starts with an empty store. Spawned with an inherited environment the
scripts ran SERVED off the publishing machine's warm store — the base-versus-head asymmetry the
sampled audit exists to bound, in the one gate whose entire job is to be the reader. Cache-off and
cache-on-cold produce the same objects, so the pin is the conservative spelling of a reader's run;
it also keeps two re-executions per row from filling and pruning a developer's shared store. The
scripts THEMSELVES stay cache-silent, which is what a reader will actually get.

The sampled audit is what stands between that and a silently wrong number, and the cost of not
having it is measurable rather than theoretical. Measured on a private store holding one row pair
(`--tier real --only MathUtil_Mul16 --serial`, 7 object keys), with every stored object replaced
by a fixed 19-byte string:

| run                      | exit  | what it published                                                |
| ------------------------ | ----- | ---------------------------------------------------------------- |
| clean store, warm        | **0** | `pokeemerald:MathUtil_Mul16:agbcc asmlift=MATCH m2c=diff:3`      |
| poisoned, `…_SAMPLE=100` | **3** | four `BYTE MISMATCH label=bench-agbcc` lines, run FAILS          |
| poisoned, `…_SAMPLE=0`   | **0** | the same row as `asmlift=noncompile(1)` — a MATCH lost, silently |

The last line is the point: the shard reports success, and the only thing that says otherwise is
an audit that compiled something anyway. `bench regression` and `bench diff` compare the head's
outcome against the BASE ARTIFACT's, and both sides come off the same developer's store — a
staleness already present when the base artifact was measured is served identically on both, so
neither gate can see it.

#### Modes, refusals and limits

| `ASMLIFT_CANDCACHE`                         | what a run does                                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| unset, `1`, `on`, `true`, `yes`             | serves any candidate this toolchain already compiled, and audits a sampled 2% by compiling them anyway |
| `0`, `off`, `false`, `no`, or SET-AND-EMPTY | compiles every candidate; touches no disk                                                              |
| `verify` (any capitalisation)               | compiles every candidate AND audits the store against it                                               |
| anything else                               | OFF, with `[candcache] REFUSED reason=unrecognised-mode` on stderr                                     |

`ASMLIFT_CANDCACHE_DIR` moves the store (default `$TMPDIR/asmlift-candcache`; deleting it makes the
next run cold), `ASMLIFT_CANDCACHE_MAX_MB` caps it (default 20480), `ASMLIFT_CANDCACHE_SAMPLE` sets the
audit's percentage (`0` turns it off), `ASMLIFT_CANDCACHE_SAMPLE_SEED` replays a run's selection,
`ASMLIFT_CANDCACHE_PRUNE_MS` bounds one prune, and `ASMLIFT_CANDCACHE_TRACE` prints each namespace a
run resolves. A SET-AND-EMPTY value of any of them is said on stderr and falls back to the default:
an empty directory would be the working directory, and an empty seed would audit one fixed subset
of every store forever.

- **What a namespace measures.** Every pipeline's namespace hashes the compiler binaries and what
  they run (a `#!/bin/sh` shim is followed to its program, a GCC driver to its `cc1`), the
  libraries those programs load (`otool -L` on macOS, `ldd` on Linux; the macOS system libraries
  live in the OS and are keyed by its build, `sw_vers`), the words of the command, the harness code
  that shapes the compiler's input (on the command path, `@match-kit/compiler` too: it runs the
  command and words a failure) as the process LOADED it — a load hook every bench process registers
  before tsx (`node --import packages/cli/src/loaded-code-hook.mjs --import tsx`, in that order, so
  the hook sits beneath tsx's loader) hashes the text each module is
  compiled from, and a process without it refuses a file changed since it started — so a `pnpm
install` or `git pull` during a run is the next run's namespace and not this one's, the compile
  environment (`LANG`/`LC_*`, `SOURCE_DATE_EPOCH`, `MACOSX_DEPLOYMENT_TARGET`, the SDK that `SDKROOT`
  or `DEVELOPER_DIR` names by its real path and `SDKSettings.json`, the allocator's settings and the
  rest of `compileEnvironment` in `packages/cli/src/candcache.ts`), the host's OS release, for a
  containerized compile the image's content ID, the pool container's ID (read again before each
  result is stored) and the runtime that executes it (`docker info`: engine version, kernel and
  system), and the object one fixed probe TU
  compiles to — twice, in two directories, so the compiler itself answers whether its object is a
  pure function of its input.
- **What the command path keys.** Only the benchmark's own command — a committed
  `dataset/toolchains/<id>/decomp.yaml` template, or a toolchain's entry in
  `dataset/toolchains/native-commands.yaml`, under the values the benchmark puts in its
  placeholders — run by the `/bin/sh` a spawn finds as `sh` on PATH, every program it runs a native
  executable or a flagless `#!/bin/sh` script whose whole program is `exec <program> "$@"`, and no
  assignment in it but GCC 2.7.2's native `COMPILER_PATH`. Anything else refuses every key
  (`REFUSED-KEY label=command reason=the-command-is-not-a-bench-template` or
  `reason=the-bench-command-runs-what-the-store-cannot-key: …`).
- **What refuses a whole namespace** (`REFUSED label=… reason=…`): an object that is not a pure
  function of its input (`ido7.1`, which writes its input's path into the object); a program
  that is an `xcrun` trampoline (Apple's `/usr/bin/cpp`: `xcode-select`, `DEVELOPER_DIR`, `SDKROOT`
  and `TOOLCHAINS` pick the tool it runs); a program that loads a library through `@rpath`, or whose
  `otool -L` listing names no `libSystem` (it was not read as a macOS program); a relative
  PATH entry (`./node_modules/.bin`, as `pnpm` adds it) that holds a program the pipeline runs, from
  a directory a compile starts in; and any variable that changes what a compile runs or reads without naming
  it — an exported shell function (`BASH_FUNC_*`), `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`,
  `PS4`, `BASH_XTRACEFD`, `BASH_COMPAT`, `POSIXLY_CORRECT`, `EXECIGNORE`, `GLOBIGNORE`, `CDPATH`,
  any `DYLD_*` or `LD_*`, `CCC_OVERRIDE_OPTIONS`, `GCC_EXEC_PREFIX`, `COMPILER_PATH`, `CPATH` and the
  other include-path variables — even set to nothing.
- **What refuses one key** (`REFUSED-KEY`, said once per reason and counted in `refusedKeys`): a
  candidate whose compile may read past its own bytes. The TU's text and the command's are read,
  and each test matches more spellings than any compiler honours: a directive that can name a file,
  `#line` or a linemarker, a UCN, `__has_include`/`__has_embed`, token pasting, the path and clock
  macros, any string text a GNU assembler could be handed (a `"`, any `??`, a `#` that is not the
  first token of its line), and a command word that hands every TU text it never spelled.
- **What is still not measured:** the compiler's own built-in search directories, which the
  benchmark's commands put out of reach with `-nostdinc`. The sampled audit bounds how long a miss
  survives; it does not remove one.
- **COLD or WARM is a property of the store.** The first run after a change to a toolchain, a flag,
  the harness code a namespace hashes or the OS is cold. Never compare a warm wall with a cold one
  and call the difference a code change; say which with any wall you quote, and paste the
  `[candcache]` lines with it.
- **The store changes throughput and never a result.** If an outcome moves between a cold run and
  a warm one, the store is wrong: run with `ASMLIFT_CANDCACHE=0` and report it.
- **`verify`, and the sampled audit, compare OUTCOMES in both directions.** A stored object whose TU
  no longer compiles and a stored rejection whose TU now does are both mismatches, and so is an
  `objects/` entry whose bytes are not the ones it is named after (`OBJECT STORE CORRUPT`, found
  when a fresh object dedups onto it; the repair is written through the inode, so every key linked
  to it is repaired). Any mismatch goes to `MISMATCHES.log` in the store and fails the shard with
  exit **3**; the orchestrator exits 3 only when every failed shard says so.
- **A withholding accounts for itself.** `sampled` counts the keys the audit withheld, and
  `sampled = verified + verifiedFail + mismatch + sampledStale + sampledAbandoned + sampledPending`:
  a withheld key whose compile gave no verdict is handed its stored answer back
  (`sampledAbandoned`), which is what an unaudited run would have been served.
- **The store is bounded between runs.** The cap counts the distinct object bytes plus one
  allocation block per stored key, and is enforced once per process before any candidate compiles:
  the least recently used keys go first, across every namespace no other process holds, until the
  store is under 80% of the cap. A serve refreshes the key it serves (at most once an hour), so a
  key's age is the last time a run asked for it. A namespace left empty is removed. A namespace
  another process holds is never touched: a pruner marks a namespace before deleting in it and a
  reader waits until the mark is gone, so no reader is handed a path a prune then deletes. The
  default cap holds about three trees' full benches (one tree's real-tier agbcc namespace alone
  measured 5.5 GB).
- **Test runs are fenced.** `vitest.config.ts` pins `ASMLIFT_CANDCACHE=0`, `ASMLIFT_CANDCACHE_SAMPLE=0`
  and a throwaway `ASMLIFT_CANDCACHE_DIR` for every suite it runs; the store's own suites set the
  mode themselves. `pnpm test:matching` is the exception: it forces `verify` and audits the shared
  store, the only thing in the repo that does.

### Environment

Harness path defaults live in `src/config.ts`, following the sibling-checkout WORKSPACE
convention: `ASMLIFT_M2C_DIR` overrides the m2c checkout; `ASMLIFT_CPP` names the GNU cpp used
for real-tier preprocessing (Apple's `/usr/bin/cpp` ignores `-o`). Real-tier manifests carry NO
machine paths — each project's checkout resolves in order: `ASMLIFT_PROJ_<PROJECT>` env override

> bench-owned checkout (`apps/benchmark/checkouts/<repoDir>`, materialized by `pnpm bench
setup`) > sibling `WORKSPACE/<repoDir>`; projects missing on this machine are skipped with one
> aggregated warning.

### Bench-owned checkouts (`pnpm bench setup [--build]`)

`bench setup` materializes a HARNESS-OWNED workspace under the gitignored
`apps/benchmark/checkouts/`: every real-tier fork is cloned at its pinned branch (submodules
included; ssh submodule URLs are rewritten to https), baseroms are copied in from the sibling
user checkout when present, and each project's preparation recipe runs
(`src/cases/project-setup.ts`: agbcc builds, venvs, splat splits, generated sources).
`--build` then runs every project's full build through its own byte-compare gate (plus its
`elfMake` symbol-ELF target). These clones are disposable and freely mutated by the harness;
NON-bench-owned checkouts (env override or sibling WORKSPACE) are only ever reported — setup
never mutates them.

Host prerequisites. On Linux (Ubuntu 24.04, verified empirically): `build-essential`, `gmake`
(Ubuntu's `make` package provides it), `wget`, `libpng-dev` (gbagfx in pokeemerald, sa3 and kleod),
`gcc-arm-none-eabi` or the Arm GNU Toolchain on PATH, `binutils-mips-linux-gnu`, `python3-venv`
and `python3-pip` (every venv step dies without `ensurepip`), `ninja`, and Docker with the user in
the `docker` group — the `asmlift-ppc` image must be built with `--platform linux/386` (see
`packages/toolchains/README.md`). No wine and no Rosetta: wibo and the x86_64 recomp binaries run
natively. KMC GCC, GCC 2.7.2 and CodeWarrior also COMPILE natively there, without a container per
compile (`ASMLIFT_NATIVE`, same README); `bench setup` fetches the static wibo that needs, and Docker
stays required for the snowboardkids2 build and the PowerPC objdump. A shard of `bench run` peaks at 1.3–1.7 GB on the largest candidate fans and the queue
runs those rows first. So without `--jobs` the run starts the fewest of 8, the CPU count, one shard
per 2.5 GB of physical memory, and the shards that fit in the RAM available now after a reserve
(`src/run/default-jobs.ts`, `src/run/admission.ts`). That is 1 on a host with 7.5 GiB of RAM;
`--jobs 2` is still there to be asked for. On macOS (verified empirically):

- Xcode CLT (`/usr/bin/cc` — host tools build with `/usr/bin` ahead of homebrew, several
  projects' host tools miscompile under homebrew gcc), plus homebrew `gmake`, `wget`, `libpng`
- an `arm-none-eabi` toolchain on PATH (GBA projects: pokeemerald, sa3, kleod). kleod builds
  its ROM through `arm-none-eabi-cpp` as well: its headers act on `__APPLE__`, which every
  host preprocessor here defines
- any python3
- big-endian `mips-linux-gnu` binutils (af): under `/opt/cross` on macOS, or anywhere on PATH on
  Linux (`apt install binutils-mips-linux-gnu`); and, on Apple silicon only, Rosetta
  (`softwareupdate --install-rosetta` — af's IDO recomp and marioparty3's KMC gcc are x86_64)
- Docker (snowboardkids2 builds inside a linux/amd64 container; the `asmlift-elf` DWARF
  sidecar targets also fall back to Docker when no host `mips-linux-gnu-gcc` exists)
- for the three dtk projects (ac-decomp, marioparty4, pikmin): `ninja`, plus `wine` on macOS —
  the CodeWarrior compilers are Windows binaries and dtk-template downloads its `wibo` wrapper
  only on linux/x86. Their disc image is never copied in (it is the maintainer's); `bench setup`
  refuses with the directory to place it in
- baseroms: setup copies them from the sibling user checkouts when found; otherwise place them
  manually (the status table names the missing file and destination)

### Re-pinning or swapping a project

The manifest is data a person regenerates, so the recipe is written down here rather than left in
the round that first ran it.

- **Identity is the address, within one decompilation.** `addr` is read off the project's linked ELF
  (`readelf -sW`/`nm`, Thumb bit clear on agbcc) and `test/real-manifests.test.ts` holds it equal to
  the committed `tu/<project>/symbols.json.gz`. Two rows at one address that cite different
  repositories are different rows (bench-schema `joinArtifacts`): a source swap is removed + added.
  The repository is read off `sourceUrl`, which the manifest validator requires on every real row
  and requires to cite the manifest's own `repo`. It is the FORK that is cited, so moving a fork to
  another owner reads as every row removed and added, too.
- **GameCube REL code has no such address**, because the game's loader places a module: a row in one
  is keyed by where it sits, `<module>:<section>+0x<offset>` — the module's disc file stem, which is
  also its `objdiff.json` unit prefix. Measured over Mario Party 4's 7,515 and Animal Crossing's
  17,387 REL functions that key collides 0 times, and it survived all 4,308 renames in Mario Party
  4's `symbols.txt` history. Such a row is read with its MODULE's symbol map, vendored at
  `tu/<project>/symbols/<module>.json.gz` (the module's own symbols, placed, over the base ELF's
  globals), and its repro script passes the CLI `--module <module>`. A module the project splits
  into no `objdiff.json` unit — 6 of Mario Party 4's 99 — can hold no row at all: a row needs its
  unit's flags, and `bench flags` refuses it with `objdiff.json has no unit compiled from …`.
- **Flags are the build's, and every target is the ROM's function.** A manifest's `units` hold each
  build unit's toolchain and flags, copied by `pnpm bench flags --project <p> --write` (a Makefile
  project through `gmake -n` in a clone of the checkout, a dtk project from `objdiff.json` checked
  against `build.ninja`) and never typed; each unit's `flagsFrom` names the build file at the commit.
  `pnpm bench vendor --project <p>` refuses a unit whose stored flags are not the build's at the
  checkout's HEAD, and any row whose target is not the function the game holds at its address — its
  bytes with every relocated field masked, AND what each of those relocations points at, one for one:
  same offset and type, same symbol and addend, and the same bytes where the file carries the datum
  (`cases/rom-function.ts`). On PowerPC the second half is the whole of a function's constant data,
  since every float literal, string and table lives outside it. Three things are still outside the
  comparison, all stated in the code: a file that keeps NO relocations (a fully linked image — the ARM
  and MIPS projects) is compared on its code alone; the words of a datum the file itself relocates (a
  `bctr` jump table) state no value either side and are masked, so what such a datum points at is not
  followed; a literal pool's compiler-assigned number (`@1135`) is not a fact about the game, so it is
  compared by what it holds; and a relocation against a SECTION SYMBOL — which IDO writes for every
  reference to a file-local datum, and CodeWarrior for none — states its offset and type and nothing
  else, because which section holds a datum is the linker's choice and where in it is the addend a REL
  table keeps in the masked field. It writes each row's `romDigest`, and `bench run` refuses a row whose
  target has another digest — that digest is the masked CODE, so it is the vendor-time check above, not
  the digest, that covers the referents. A pin bump is therefore `bench flags --write`, then
  `bench vendor`, and `test/real-manifests.test.ts` holds every unit's flags to the commit its TUs were
  vendored from.
- **Stored flags can drift two ways, and each has its own check.** The BUILD may change — an upstream
  commit, a different recipe — and only `bench flags` sees that, because only it re-reads the project;
  it needs the checkouts, so it is a local command and not a CI step, and it costs one compile per row
  (~9 min over all nine projects on this machine, every row re-proved against the ROM). Or the
  CLASSIFIER may change: a word core's flag table re-reads as codegen, or stops reading, silently
  invalidates every unit stored under the old table, with no dataset file edited and no ROM moved —
  that is how `-pragma "cats off"` reached `main` in 77 units. So a unit stores the build's OWN TEXT
  verbatim, the recipe line or the objdiff unit's `c_flags`, and `validateManifest` re-derives `cflags`
  from it with today's table on every load. That is pure, needs no checkout, and runs in CI over the
  committed manifests (`test/manifest-units.test.ts`, `test/real-manifests.test.ts`) and at the head of
  every bench command that loads the real tier — the answer to a re-classification is a red test, not a
  hand-off note. The way back out is `bench setup` (clone the checkouts) then `bench flags --write`
  (re-derive from them) then `bench vendor`; those two are the only commands the stored units are not
  policed for, since neither reads a stored `cflags` and both exist to repair them.
- **A REL row is proved against its module's ELF.** The linked ELF holds no module's bytes, so a row
  keyed by a module location is compared with the `.plf` the build turns into the disc's module,
  its sections placed at addresses of their own (`cases/rom-function.ts` `romLocation`); the
  module's bytes are unrelocated there, and every relocated field is masked by the object's own
  relocations — and compared for what it points at — as for any other row. Before that, `bench vendor`
  proves the row is where it says it is: its module ELF must define that symbol at that section and
  that offset (`cases/vendor.ts` `moduleIdentityRefusal`). CI holds only the OFFSET, out of the vendored
  module map (`test/real-manifests.test.ts`); the module and the section are decidable only against the
  checkout, because a symbol map records a section INDEX and unions the base ELF's globals into
  every module's map.
- **An upstream rename** is `sym` → the new name, the old name appended to `aliases`, `funcC`'s
  identifier and the `proto` key renamed, then `pnpm bench vendor --project <p>` — `index.json` and
  the TU file names are keyed by `sym`, so the alias table alone does not make a rename. A function
  is also named by its CALLERS: grep every row's `funcC`, `prependC` and `proto` in the project for
  the old name (kleod's `sub_0804B254` appears in three other rows' `funcC` and `prependC`), and
  let `bench vendor` rewrite the vendored contexts that declare it. Every selector (`bench fan`,
  `bench run --only`, `bench sweep --only`, `bench target`) still answers to the old name through
  `aliases`.
- **A source swap retires rows.** List EVERY removed row in `dataset/retired-rows.json`, with the
  `addr` and `sourceUrl` it was measured under — including rows whose id the new decompilation
  reuses (kleod's `MultiplyQ8`): the register is keyed by identity and id qualified by the cited
  repository, so such an entry does not collide with the live row. `bench regression` and
  `bench diff` then print those rows `retired`, apart from `missing`/`removed`, so a row another
  project silently lost still fails the gate. Every dated measurement of a removed row keeps citing
  it by the name it was measured under. Never move such a citation to the row now at that address:
  its fan, outcome and cost were measured on another author's source, context and symbol map. Only a
  claim RE-MEASURED on the new row may name it. The citation gates accept a retired name but cannot
  tell a dated note from a stale "this row guards …" (see `test/citations.test.ts` for why that is
  a review rule): re-tense every such claim by hand, and a citation of a REUSED id still reads as the
  live row, so date it in prose.
- **Wiring a row from its own TU** (what kleod's 2026-09-13 rows used): `funcC` is the definition's
  verbatim span at the pinned commit; `prependC` is that TU's file-scope declarations minus the row's
  own prototype, plus a prototype for each same-TU callee no header declares; `headers` is the union
  of the TUs' `#include`s, in the order committed — kleod's was assembled by hand from an include
  census and is not a derived order, so the fidelity check below is what vouches for it; `proto`
  gives `returnsVoid` exactly where the return type is `void`; tags are the judgement tags that pass
  `JUDGEMENT_FLOOR` on the new body. Then check fidelity the harness's way: every row, compiled
  standalone, equals the ROM function bytes (relocations masked). That is a manifest with
  `"tu": "assembled"`.
- **Or compile each row in its own unit** (`"tu": "unit"`, Mario Party 4): the translation unit is the
  unit's own text from its first line through the last line `sourceUrl` cites, read from the checkout by
  `bench vendor`, which refuses a row whose `funcC` is not that span verbatim; `headers` is empty and no
  row has a `prependC`. A declarations-only preamble is not enough: rebuilt after their unit's
  DECLARATIONS alone (`declarationsOnly` over each row's vendored context), 23 of the 42 Mario Party 4
  rows are still the game's function, 12 no longer compile at all — the unit's earlier definitions are
  what a row inlines — and 7 compile to other bytes, among them `HuMemHeapDump` and `HuDvdErrorWatch`,
  which CodeWarrior GC/2.6 at `-O0,p` gives other branch-prediction bits.
- **Pins.** A fork branch is the upstream commit plus the fork's own integration commits. kleod's is
  `macabeus/kleod@3569ccc` on upstream `testyourmine/kleod@b8f8b8d`; the upstream sha is otherwise
  only in the fork's README.
- **Vendoring preprocesses with the host `cpp-14`** (Homebrew GCC on the machine that vendored kleod),
  not the project's toolchain. Checked on kleod's 50 TUs and 18 contexts: 0 `__APPLE__`/`__DATA,`
  hits. A future row whose TU defines `EWRAM_DATA`/`INCBIN` data can pick those up; grep the blobs
  after vendoring.

## Harness layout (`src/`)

| module             | role                                                                                                                                                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.ts`           | THE entry point: one argv parser, subcommand dispatch                                                                                                                                                                                                                 |
| `config.ts`        | ALL env/path resolution (m2c, cpp, WORKSPACE)                                                                                                                                                                                                                         |
| `cases/`           | the `Case` abstraction + both tier providers (`synthetic.ts`, `real.ts`) + manifest loader/validation                                                                                                                                                                 |
| `compile/`         | one module per toolchain — real-tier build + candidate steps shared (candidate-compile commands live in `dataset/toolchains/`)                                                                                                                                        |
| `eval/`            | `evaluate.ts` (both decompilers on one case), `asmlift.ts`, `m2c.ts`, `m2c-normalizer.ts` (objdump-to-GNU-as normalizer), `outcome.ts` (the symmetric classifier), `quality.ts`                                                                                       |
| `run/`             | `runner.ts` (the ONE case loop), `orchestrate.ts` (spawns the shards, stitches their part files), `queue.ts` (the row queue and its journal, `--resume`), `fidelity.ts` (the script-fidelity gate), `fan.ts` (one row's whole candidate fan), `smoke.ts`, `verify.ts` |
| `report/`          | `merge.ts` (pure: tiers -> the split artifact), `gap-size.ts`, `repro-scripts.ts`, the three gates (`stale-check`/`regression`/`diff`) over `committed.ts`, `publish.ts`                                                                                              |
| `toolchains.ts`    | one toolchain adapter per `--target` ID over `@asmlift/toolchains` (`buildTarget` + `available`)                                                                                                                                                                      |
| `decomp-config.ts` | candidate compilation through the real `decomp.yaml` user path                                                                                                                                                                                                        |
| `cache.ts`         | content-keyed result cache (tmp-then-rename; m2c dirty-checkout fail-closed; versioned key)                                                                                                                                                                           |
| `asm-scrub.ts`     | the objdump header scrub (`/abs/path/x.o:` -> `target.o:`), one spelling for the runner, the evaluator and `bench fan`                                                                                                                                                |

The result schema is [`@asmlift/bench-schema`](../../packages/bench-schema/README.md) — the ONE
definition this harness produces and the web Benchmark view consumes, including the closed feature
vocabulary every row's `features` is drawn from. The harness's own toolchain-free tests live in
`test/` and run in CI.

## Extending

- **Add a synthetic function**: one entry in `dataset/synthetic.ts` (each entry is one function, run on its assigned toolchains).
- **Add real functions**: write `dataset/real/<project>.json` (schema + validation in
  `src/cases/manifests.ts`; `repoDir` is a workspace-relative checkout name — no machine paths,
  enforced by `test/real-manifests.test.ts`), store each unit's flags with
  `pnpm bench flags --project <p> --write`, iterate with `pnpm bench verify <manifest>` until they
  compile, prove them with `pnpm bench vendor --project <p>`; then `pnpm bench run` + `pnpm bench:merge`.
- **Add a toolchain**: an adapter in `toolchains.ts` + a `compile/<name>.ts` module for the real
  tier, registered in `compile/real.ts`'s `REAL_COMPILERS`.
- **Tag a function**: list only judgement tags (`memory`, `struct`, …) — the source- and
  codegen-evidenced ones are derived per row. See
  [`@asmlift/bench-schema`](../../packages/bench-schema/README.md).
- Re-run and re-merge; the Benchmark view re-renders from the committed artifact.

## Committed artifacts

The artifact, split by project so no file reaches GitHub's 100 MiB file limit:
`results/index.json` (`meta`, the project list, and the row order as per-project runs) plus one
`results/projects/<project>.json` per project (pretty-printed so refresh diffs review
case-by-case); its compact copy in `apps/web/src/pages/benchmark/data/` (same layout); and
`apps/web/src/data/summary.json` are committed; the per-tier `synthetic.json`/`real.json` are
gitignored intermediates. Provenance in `meta.asmlift` records the commit + a dirty flag that
ignores these artifact paths themselves; the summary-results consistency test (apps/web) fails
CI if the copies desynchronize or a dirty run is committed. Error markers scrub scratch paths to
`<tmp>/`, so warm-cache re-runs of unchanged cases are byte-identical (a cleared cache re-mints
scratch names inside `targetAsm`).
