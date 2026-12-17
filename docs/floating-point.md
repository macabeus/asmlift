# Hardware floating point

asmlift lifts the ARITHMETIC of the FPU's register file on MIPS o32 and the PowerPC EABI, in either
precision — `add.s`/`sub.s`/`mul.s`/`div.s`/`neg.s`/`mov.s` and their `.d` twins, and
`fadds`/`fsubs`/`fmuls`/`fdivs`, `fadd`/`fsub`/`fmul`/`fdiv`, `fneg`/`fmr`, the absolute values
`abs.s`/`abs.d` and `fabs`/`fnabs` — through each ABI's float argument and return homes, the signed
conversions and the compares between that file and the integer one, and the conversions between the
precisions, `cvt.s.d`/`cvt.d.s` and `frsp` (§6). A function computing in both precisions is typed value
by value. `fneg` and `fmr` state no precision, nor do PowerPC's compares and `fctiwz`, so a function made only of them lifts a float of none
(`T.fUnstated`): C spells it `float`, a C++ declaration binds it at either width, and an own declaration that may prove and spells every float `double` makes it a double (`declaredPrecision`). So does an
argument slot the body never reads (`float f1(double a, float b){ return b + b; }` is `fadds f1,f2,f2`):
no instruction states its width, whatever the function's precision typed it. On MIPS o32 that holds
only while no integer argument follows the slot, because there the slot's width is what placed the
integers after it (a double takes two integer slots), so a C++ declaration of the other width refuses;
for the same reason a declared `double` over a lifted 32-bit integer slot refuses when the body reads
that slot, and when a lifted parameter follows it, unless it is the last declared parameter and the
body reads none of the slots from it on.
§6 says what is built and what still declines; `docs/level-tower.md` ("A float, across the
tower") carries the refusal table. Every other FPU instruction declines, naming the register file.
On the GBA none of this shows up at all, because agbcc routes every `float` and `double` through
soft-float helper calls; asmlift folds the double arithmetic ones to float ops (§6) and passes the
rest through as ordinary calls.

This document exists because hardware floating point is the largest single gap between asmlift and
m2c, and because the obvious first move — decode the FPU instructions — is the wrong one. It
measures the gap, prices the layers, and says which layer a round should build first. It does not
propose a design.

Every figure below names the command that recomputes it. Run them; do not quote them.

## 1. How big it is

### In the benchmark corpus

```sh
node -e "const R=require('fs').readdirSync('apps/benchmark/results/projects').flatMap(f=>require('./apps/benchmark/results/projects/'+f).results);
const MN=/^\s*[0-9a-f]+:\t([a-z][\w.]*)/;
const FP=/^(l|s)(wc1|dc1)$|^(mf|mt|ct|cf)c1$|^bc1[tf]l?$|^(add|sub|mul|div|mov|neg|abs|c|cvt|trunc|round|ceil|floor|sqrt)\.[sdw]|^f[a-z]|^(lfs|lfd|stfs|stfd|psq_|ps_)/;
const t=r=>(r.targetAsm||'').split('\n').some(l=>{const m=MN.exec(l);return m&&FP.test(m[1])});
const fp=R.filter(t), gap=R.filter(r=>r.m2c.outcome==='match'&&r.asmlift.outcome!=='match');
console.log('rows:',R.length,'| asmlift match:',R.filter(r=>r.asmlift.outcome==='match').length,
            '| m2c match:',R.filter(r=>r.m2c.outcome==='match').length);
console.log('rows whose target contains an FPU instruction:',fp.length,
            '| asmlift declines:',fp.filter(r=>r.asmlift.outcome==='declined').length,
            '| m2c matches:',fp.filter(r=>r.m2c.outcome==='match').length);
console.log('m2c matches and asmlift does not:',gap.length,'| of those, FPU-touching:',gap.filter(t).length)"
```

Against this branch's artifact, and identically against `origin/main`'s at `43534788`, that prints
1,262 rows, asmlift 678 / m2c 446; **113 rows contain an FPU instruction and asmlift declines every
one of them, while m2c matches 37**; and of the **90** rows m2c matches and asmlift does not, **37
are FPU-touching — 41%**.

BOTH REFS ON PURPOSE. Every figure here names m2c, which this branch does not touch, so it is a
claim that can expire on `main` while a branch's own gates stay green — `bench regression` compares
a head against the base it was rebased onto, and an outcome that moved on BOTH sides is not a flip.
Re-derive it against the ref you actually rebased onto:

```sh
mkdir -p /tmp/base && git archive origin/main apps/benchmark/results | tar -x -C /tmp/base
# then run the recipes from /tmp/base (the artifact is index.json + one projects/<project>.json each)
```

The 113 are not one refusal, and the split is three ways:

```sh
node -e "const R=require('fs').readdirSync('apps/benchmark/results/projects').flatMap(f=>require('./apps/benchmark/results/projects/'+f).results);
const MN=/^\s*[0-9a-f]+:\t([a-z][\w.]*)/;
const FP=/^(l|s)(wc1|dc1)\$|^(mf|mt|ct|cf)c1\$|^bc1[tf]l?\$|^(add|sub|mul|div|mov|neg|abs|c|cvt|trunc|round|ceil|floor|sqrt)\.[sdw]|^f[a-z]|^(lfs|lfd|stfs|stfd|psq_|ps_)/;
const t=r=>(r.targetAsm||'').split('\n').some(l=>{const m=MN.exec(l);return m&&FP.test(m[1])});
const has=(r,re)=>(r.asmlift.errorMarkers||[]).some(m=>re.test(m));
const fp=R.filter(t);
const named=fp.filter(r=>has(r,/unmodelled floating-point instruction/));
const cc=fp.filter(r=>has(r,/floating-point condition-code branch/));
console.log('FPU-touching:',fp.length,'| names an FPU instruction:',named.length,
            '| fp-cond-branch:',cc.length,'| neither:',fp.length-named.length-cc.length)"
```

**69 / 14 / 30.** The 69 decline with a message naming an FPU instruction — the population
`frontend/opaque.ts`'s `fpReg` and `fpControl` reach. The **14** are `bc1t`/`bc1f` condition-code
branches, refused by their own guard in `frontend/mips.ts` and reported as their own class
(`fp-cond-branch`): the same missing file, but a branch has no destination to degrade, so it is a
different mechanism and `opaqueDest` could not answer it, which is why the `float` class in
`apps/web/src/pages/benchmark/lib/declines.ts` does not claim them. The remaining 30 refuse at some earlier guard entirely (a PowerPC constant-pool name, a
`bctr`, an unpaired relocation).

**A capability that closed only the FPU register file would move at most those 69, and a round
pricing it should say which.** The condition code is a fifth thing to build, not part of layer 1.

### In the projects, which is the number that decides it

A corpus row count bounds demand from below: the benchmark samples _chosen_ functions. The three
MIPS projects with a remaining-work `asm/` tree are the honest denominator. (The three PowerPC
projects have no such tree — `ls apps/benchmark/checkouts/*/asm` — so **PowerPC FP demand against
remaining work is unmeasurable here, and this table says nothing about it**, even though PowerPC is
41 of the 69 corpus declines.)

`docs/probes/fp-demand.awk` counts one record per `glabel` whose body contains at least one
instruction:

```sh
C=apps/benchmark/checkouts          # `pnpm bench setup` populates it; a git worktree has none
for p in marioparty3 snowboardkids2-decomp af; do
  find $C/$p/asm -name '*.s' -print0 | xargs -0 cat | awk -v PROJ=$p -f docs/probes/fp-demand.awk
done
```

| project        | functions  | touch the FPU | …and contain no call | FPU as a word carrier only | …and no call |
| -------------- | ---------- | ------------- | -------------------- | -------------------------- | ------------ |
| marioparty3    | 10,133     | 4,351         | 519                  | 140                        | 55           |
| snowboardkids2 | 2,760      | 50            | 17                   | 1                          | 1            |
| af             | 11,434     | 2,970         | 414                  | 234                        | 41           |
| **total**      | **24,327** | **7,371**     | **950**              | **375**                    | **97**       |

**303 per 1,000 remaining functions touch the FPU** — larger than every entry in board 004's demand
table, whose biggest is 171. (The denominators are not the same and must not be stacked: 004 counts
19,613 remaining functions across ten checkouts by each project's own convention; this counts 24,327
`glabel`-delimited functions in the three MIPS `asm/` trees. The comparison is of magnitudes.)

But **87% of the 7,371 also contain a `jal` or `jalr`**, and the MIPS frontend refuses a call in a
function that names an FPU register (a refusal since replaced by the declared call contract below)
— so an FP model _alone_ reaches **950 = 39 per 1,000**. For
scale, the 64-bit gap a round built in September is 1.8 per 1,000 of the same remaining work.

**So: a float across a MIPS call gates floating point.** Board 004 put calls first from the other
end, counting what the 64-bit ceiling costs. A float model shipped before it buys 39/1,000, not
303/1,000.

## 2. The four layers, and which one the refusal names

A `float fadd(float a, float b){ return a+b; }` compiles on MIPS to two instructions
(`jr ra` / `add.s $f0,$f12,$f14`). Matching it needs all four of:

1. **A register file.** Neither frontend's integer register predicate takes one. PowerPC's `isReg`
   is `/^r\d+$/`, so an `f1` is not a register to it at all. MIPS is the worse half and in the other
   direction: `isMipsReg` is `/^(\$\d+|[a-z][a-z0-9]*)$/i`, which REJECTS the objdump spelling `$f12` and ACCEPTS a bare
   `f12` — so on the Splat dialect, which strips the `$` sigil, an FPU register passes for a GPR
   and an `add.s` becomes an opaque on a register in a file nothing models. This is the layer the
   decline names (`unmodelled floating-point instruction … the floating-point register file`) for
   every FPU instruction outside the decoded arithmetic (§6). `frontend/splat.ts` keeps the sigil on
   an FPU register for exactly this reason — objdump writes a GPR bare and an FPU register with the sigil,
   so preserving it is what the reader's own header promises, and the bare form is indistinguishable
   from an objdump branch target, which is also bare lower-case hex (`f4`, `fa0`).

   WHICH TOKENS ARE FPU REGISTERS IS ITS OWN QUESTION, and it has three answers, not one: objdump
   numbers the file (`$f12`), the Splat trees use o32 ABI names (`$ft2`, `$fv0`, `$fa0`, `$fs0`),
   and those names take a trailing `f` for the ODD HALF of a double-precision pair. `mtc1 $at,
$ft0f` is a line in this corpus' own denominator — six sites, all in `af`:

   ```sh
   grep -rnE '\$f[a-z]+[0-9]+f\b' apps/benchmark/checkouts/*/asm
   ```

   A predicate anchored on a final digit covers the first two and not the third, and the miss is
   silent: the reader strips the sigil off what it did not recognise and `isMipsReg` takes the
   result. The reader's decision and the frontend's are therefore ONE predicate — `MIPS_FP_REG`,
   exported from `frontend/splat.ts` — because two copies can disagree in either direction and each
   direction is green on its own. Across every `$`-token in the three MIPS `asm/` trees it matches
   52 and all 52 are FPU registers; `$fp` is the frame pointer and the required digit is what
   excludes it.

   PowerPC cannot require a sigil, because objdump prints an FPU register bare (`f1`) — so `f8` is
   both an address and a match there. What keeps that safe is not the predicate: no `b*` mnemonic
   reaches `opaqueDest` at all, because a modelled branch is decoded as a transfer or a call and
   every other one is refused by `ppc.ts`'s whole-function control-transfer pre-pass.

   THE FILE HAS A SECOND HALF THAT NAMES NO REGISTER. The FPU control moves — MIPS `cfc1`/`ctc1`,
   PowerPC `mtfsfi`/`mtfsb0`/`mtfsb1`/`mcrfs` — spell the control register in the ISA's other
   namespace (`$31`, a field number, a condition register), so no register-name predicate can see
   them. `opaqueDest` carries an `fpControl` mnemonic pattern beside `fpReg` for them, producing
   the same phrase. They are the MIPS I/II float→int rounding-mode dance and they are not rare:
   **593 sites in 61 functions** across the `marioparty3` and `af` trees, against **0** corpus rows,
   which is why the corpus could not referee this at all. Both numbers come out of one command —
   a site count is a `grep`, but a FUNCTION count needs the `glabel` delimiter, so it needs `awk`:

   ```sh
   C=apps/benchmark/checkouts
   for p in marioparty3 af snowboardkids2-decomp; do find $C/$p/asm -name '*.s'; done \
     | tr '\n' '\0' | xargs -0 cat \
     | awk '/^[[:space:]]*glabel[[:space:]]/{g=$2}
            /\*\/[[:space:]]+(cfc1|ctc1)[[:space:]]/{s++; f[g]=1}
            END{printf "%d sites in %d functions\n", s, length(f)}'
   ```

2. **Decode and an IR opcode.** 41 distinct FPU mnemonics over 2,286 sites in the corpus' targets
   (the `FP` regex above, counted per line rather than per row), and arithmetic needs
   `fadd`/`fsub`/`fmul`/`fdiv` plus the conversions as ops the verifier and the pattern engine
   understand.
3. **ABI homes.** MIPS o32 passes floats in `$f12`/`$f14` and returns in `$f0`; the PowerPC EABI
   uses `f1`–`f8` and returns in `f1`. These are per-target tables, and the second one interacts
   with the GPR argument tables a `double` already perturbs.
4. **A type and a spelling.** An `IrType` kind for a float, and a C backend that prints `f32`.

**Layer 1 alone is worth nothing and layer 2 alone is worth less than nothing**, which an ablation
shows in two lines. Widen `isMipsReg` to accept `$fN` and `add.s` stops throwing — it becomes an
opaque on `$f0`, which still declines. Add a decode arm as well and `synthetic:fadd` lifts to

```c
void fadd(s32 a0, s32 a1) { return; }
```

because `$f0` is not the integer return home, so the add is dead and DCE reaps it. That is the
silent-wrong the refusal exists to prevent, produced by exactly the change that looks like progress.

## 3. The subset that looked like it needed no float model, and did

`lwc1`/`swc1` are 32-bit moves with no conversion: a compiler emits them to copy a float-typed
struct member, and 375 remaining project functions — plus 3 corpus rows, of which only
`marioparty3:CameraScissorSet:gcc2.7.2` is one m2c matches — use the FPU for nothing else.
It is tempting to decode that pair onto the existing word load/store, add no type, and take the
rows.

**Compiling refutes it.** `marioparty3:CameraScissorSet:gcc2.7.2` is the shape: m2c matches it,
asmlift declines at 0x28 on `lwc1`, and everything before that point already lifts. Ablated onto
`emitLoad`/`emitStore`, asmlift lifts it and scores **19/27 — a nonmatch** — because the candidate
it prints is

```c
((s32 *)(((s16)a0 * 36 - (s16)a0 << 4) + v0))[36] = *a1;
```

and an `s32` element compiles to `lw`/`sw`. Change **only the element type** to `f32`, at the row's
own flags, and the same statement compiles to `lwc1`/`swc1`:

```sh
pnpm bench repro marioparty3:CameraScissorSet:gcc2.7.2 --tool asmlift --run
cd .local/repro/marioparty3_CameraScissorSet_gcc2.7.2   # decomp.yaml holds the row's own compile command
cp out.c a.c && sed 's/s32 \*)(((/f32 *)(((/g; s/s32 \*a1/f32 *a1/' a.c > b.c
# concatenate ctx.i ahead of each, run the `compiler:` line from decomp.yaml, objdump both
```

Against the target, the `f32` object differs in **two instructions of twenty**, and neither is
floating point: the `lui`/`lw` pair that loads `gCameraList` sits at the top instead of at 0x1c,
which is the global-access placement question asmlift already enumerates variations over.

So the carrier subset is not a way to get FP rows without a float type. **The type IS the FP part of
the gap here** — `sw` against `swc1` is decided by nothing else — and a carrier decode with no type
would print a candidate that compiles to the wrong instruction on every one of its 375 inhabitants.
It would also be a `float` the tool cannot say out loud in a project whose header declares one,
which is the failure mode `docs/level-tower.md` means by adding a representation with no inhabitant,
run backwards: an inhabitant with no representation.

The typed decode is built (§6, "MIPS decodes the FPU loads and stores"), and it prints that row's
element as `((float *)(…))[36]`: 4/21, against the 19/27 of the carrier decode. What is left is the
`gCameraList[camIndex].screenLeft` spelling, and the integer analog of the row (`s32` members, `lw`/`sw`)
lifts the same `((s32 *)(…))[36]`, so it is no floating-point gap.

The carrier decode is right the other way round, for a word. KMC and gcc 2.7.2 convert an `int` in
memory by loading it straight into the FPU, and store a truncation from there (compiled, `-O1`/`-O2`):
`*p = (float)*q` over `int *q` is `lwc1 $f0,0(a1); cvt.s.w $f0,$f0`, and `*p = (int)*q` over
`float *q` is `trunc.w.s $f2,$f0; swc1 $f2,0(a0)`. IDO compiles both through the integer file
(`lw` + `mtc1`, `mfc1` + `sw`). The word those move is the integer access an `lw`/`sw` would have been,
so the MIPS frontend reads it as one (`frontend/mips.ts` `wordMoves`): an `lwc1` whose next reader is a
`cvt.s.w`/`cvt.d.w` loads a 4-byte integer (in the delay slot of a transfer too), and an `swc1` of a
register a `trunc.w` wrote last stores one, each lowered by the integer path itself, so a word in a
frame slot or an incoming stack argument is what it is for an `lw` (KMC `return (float)e;` over a
fifth `int e` is `lwc1 $f0,16(sp); cvt.s.w`). Neither states a precision. Anything else an `lwc1` loads
is a float, and a float's bits moved out (`mfc1`), a word read as a float, and any other word an
`swc1` stores (`mtc1 a1,$f4; swc1 $f4,0(a0)`) still refuse.

## 4. What layer 4 costs, measured

```sh
grep -rn "\.kind === 'int'\|\.kind === 'ptr'\|\.kind === 'unknown'\|\.kind === 'struct'\|\.kind === 'array'\|\.kind === 'void'" packages/core/src | wc -l
grep -rln "kind === 'int'\|kind: 'int'\|case 'int':" packages/core/src | wc -l
```

**107 discrimination sites across 17 files**, counted at `e8db01a0`. Two of them are named in
`ir/types.ts` as the reason `intWidth` has exactly one copy: `ir/verify.ts` reads a null width as "not subject to the rule, so
pass" and `runtime-helpers.ts` reads it as "refuse to fold". A float kind is null-width under
both readings and lands on opposite policies, so **a new kind reaches the verifier and the
recogniser together or neither** — the file says so, and this is the first kind that would test it.

## 5. The recommendation

**Do not build hardware floating point before a float across a MIPS call — for MIPS remaining
work.** The ordering is not a preference there; it is the 87% above. A float model landed first
reaches 39 functions per 1,000 of remaining MIPS work and turns 69 corpus declines into candidates,
most of which would then decline one guard later on the call they also contain. Board 004 put calls
first from the 64-bit side; two independent gaps point at calls.

It does not bind the corpus or PowerPC, which is why §6 exists: every MIPS row that declines on the
FPU is a leaf. And when it is built, build it **downwards, not upwards**: the type and its spelling
(layer 4) are what decide whether any of it matches, the ABI homes (layer 3) are what make a value reach a return, and
the decode (layer 2) is the cheapest and the only one that produces a wrong answer on its own.

Layer 1's honesty came first: the refusal now names the register file rather
than describing the shape of the instruction that ran into it, so the 69 rows read as one capability
in the report instead of three, and `apps/web`'s decline table stops re-deriving "is this floating
point?" from a list of mnemonics that core never told it. It says so on **both MIPS dialects**, in
**every spelling either of them uses** — the numbers, the o32 ABI names and their odd-half `f`
suffix — and for the **control register** as well as the data file. None of those three halves moves
a benchmark figure: the corpus is objdump-only, has no control-register row and no odd-half token,
so **no gate in this repository could have found any of them** and the only evidence is the project
trees and `packages/core/test/fp-refusal.test.ts`, which runs each spelling through `decompile` on
both dialects. The FPU layer of `packages/core/test/contract-invariant.test.ts` is what an ISA with
an FPU is measured against; `OpaquePolicy.fpReg` and `OpaquePolicy.fpControl` are required fields,
so the next frontend with an FPU has to answer for them rather than inherit the generic messages by
omission. The predicate itself has exactly one copy, and a test counts them: the reader decides
which tokens still carry a sigil when the frontend's policy sees them, so a second copy is not a
duplicate but a second half of one decision.

## 6. What is built, and what still declines

Built downwards, in §5's order, and every step of it is in `docs/level-tower.md` ("A float, across the
tower"): an `IrType` kind and its C spelling, the float opcodes and their own L3 operators, the ABI
homes as target data (`TargetDescription.fpu`), and last the decode, which lands only beside the homes.

**What it reached.** Of the 69 rows that decline naming an FPU instruction, the ones whose every FPU
instruction is in the decoded set — rerun it against the artifact you rebased onto:

```sh
node -e "const R=require('fs').readdirSync('apps/benchmark/results/projects').flatMap(f=>require('./apps/benchmark/results/projects/'+f).results);
const MN=/^\s*[0-9a-f]+:\t([a-z][\w.]*)/;
const FP=/^(l|s)(wc1|dc1)\$|^(mf|mt|ct|cf)c1\$|^bc1[tf]l?\$|^(add|sub|mul|div|mov|neg|abs|c|cvt|trunc|round|ceil|floor|sqrt)\.[sdw]|^f[a-z]|^(lfs|lfd|stfs|stfd|psq_|ps_)/;
const fpm=r=>(r.targetAsm||'').split('\n').map(l=>MN.exec(l)).filter(m=>m&&FP.test(m[1])).map(m=>m[1]);
const named=R.filter(r=>fpm(r).length&&(r.asmlift.errorMarkers||[]).some(m=>/unmodelled floating-point instruction/.test(m)));
const A=new Set(['add.s','sub.s','mul.s','div.s','neg.s','mov.s','fadds','fsubs','fmuls','fdivs','fneg','fmr']);
const B=new Set([...A,'lwc1','swc1','lfs','stfs']);
const inA=named.filter(r=>fpm(r).every(m=>A.has(m))), inB=named.filter(r=>fpm(r).every(m=>B.has(m))&&!inA.includes(r));
console.log('arithmetic only:',inA.length,'| m2c matches:',inA.filter(r=>r.m2c.outcome==='match').length);
console.log('+ 32-bit load/store:',inB.length,'| m2c matches:',inB.filter(r=>r.m2c.outcome==='match').length)"
```

Against `origin/main` at `e8db01a0` (before this layer) that prints **13 / 13** and **15 / 6**. The 13
are all synthetic — `fadd`, `fsub`, `fmul` and `fdiv` on ido7.1, gcc2.7.2kmc and mwcc_242_81, and
`fma1` on mwcc_242_81 — and each lifts to the program that compiled it. Against `22f372db` it prints
**0 / 0** and **24 / 6**: every arithmetic-only row lifts, and 24 rows (6 m2c matches) still name a
32-bit FP load or store.

**§5's ordering held for MIPS remaining work and not for this.** Every MIPS row that declines on the
FPU in the corpus is a leaf, and PowerPC calls are modelled, so 58 of the 69 are reachable with no call
work. What bounded the PowerPC half was a refusal of this layer's own: a function that computed on a
float and made a call refused, because which FPRs a callee reads, returns in and destroys was not
modelled. It is now, for a declared callee (**The floating-point registers across a call**, below).

**The layer after it was 32-bit FP load and store** (`lwc1`/`swc1`, `lfs`/`stfs`), decoded on both
ISAs (below): the second count above, 15 rows, 6 of which m2c matches, real rows among them. §3 is the warning that comes with it — the type
IS the FP part of that gap, and a carrier decode onto the word load is the wrong one. The layer owns a
typed memory access (a float element, a float struct member), and it owns an `lfs` of a small-data
constant, which is how a float LITERAL arrives on PowerPC. **Its precondition is built: the two rules
below hold once a float can reach memory.**

- **The return is read from the value at each `ret`** (`frontend/fpu.ts` `readFloatHome`,
  `settleReturnHome`), for every function its own declaration does not decide, never from a scan for
  a write to `$f0`/`f1`. Where no float LEAVES THE FILE (`floatLeavesFile`: nothing but float
  arithmetic, a conversion between precisions and `ret` reads one, and nothing but float arithmetic
  or a conversion into a float or between precisions writes one), the float home is the result
  wherever some return finds a float the function wrote there. Every float such a function computes is dead otherwise, and the
  compiler leaves no dead write in the float return register (IDO -O1 keeps a dead `register float`
  unread, but in `$f12`–`$f18`, never `$f0`). Any other writer is no such proof, so the list names the
  writers that are, and a new one falls on the weighed side: GCC 2.7.2 and KMC compile the discarded
  volatile read of `int vr9(volatile float *p){ *p; return 3; }` to `lwc1 $f0,0(a0)`, and the read
  stays though nothing reads it, as a float callee's result stays after a call made for its effect.
  Where the float home alone is the result, the integer home's read is dropped before any refusal
  about what it holds (`carryFloatHome`): GCC 2.7.2 returns from each case of a float `switch` with
  the jump table's target in `v0`, and IDO from a float function with a dead word in `v1`. Where one
  leaves, through a compare, a conversion or a store, or another op writes one, the result is the
  home whose value at every return was computed only to be returned, and a load or a call never is:
  `vr9` returns the 3. Where neither or both are, a write into the float home that only a return
  reads still proves the float result on a compiler that leaves no write into that register unread
  (`homeWritesOnlyReturned` under `compilerBehaviors.leavesNoUnreadFloatReturnWrite`, below); failing
  that the own declaration decides, and without one the lift refuses. A scan would lift
  `int st3(float a, float b, float *p, float *q){ *p = a * b; *q = a + b; return 2; }` as a float
  return that drops the `2` once a store is decoded (GCC 2.7.2 and KMC multiply into `$f0`).
  `fpu-lift.test.ts` pins `st3` with its store decoded in a test-only build: it returns the 2.
- **`ir/verify.ts` rule 4 admits a float in memory**: the result of a `load` or the value of a
  `store`, never its address, of a stated precision at its own byte width. Its address is either
  not yet recovered or a pointer whose pointee is that float, or a struct member of it at the
  offset; any other address refuses. The C backend spells an access its address does not type from
  the width alone, so a float through an integer address prints as `*(s32 *)p`. Recovery types a
  4-byte access's base `s32 *` (`raise/recover.ts` `scalarTypeForAccess`), and a pointer compare
  (`p < end`) types it an integer, and a float through either prints as an integer: a float compare
  compiled as an integer one, or a store that converts. So a decoded float access declines at
  verify until a pass types its pointee a float. That typing is part of this layer, not a spelling
  to add afterwards.

The FPU frontends build the access through one helper, `fpMemoryOp`; PowerPC and MIPS both decode
through it (below). Its `fpType` is the function's `fpPrecision` with its loads and stores counted, so an access
never meets a float of no stated precision. It refuses an access of the other precision (a double's
word half), and a store of an FPU register that holds an integer word. Both are §3's carrier decode.
A frame access is built by it too, as a `store` or `load` through the frame base (`sp`, or `s8` in
GCC -O0 code), never folded into a frame slot's SSA as a word access to `sp` is: IDO stores floats
the source never reads to the frame (`int dm(float a, float b){ float c = a * b; return 2; }` spills
`$f12` and `$f14` at -O2 and the dead `c` at -O1), and a store `floatLeavesFile` cannot see would
let the no-dead-work reading above take a float in the return home as the result. The cost is a
float returned through the frame, which declines: IDO -O1 compiles `float cx2(float a, float b){
float c = a * b; return c; }` to `mul.s $f4,$f12,$f14; swc1 $f4,4(sp); lwc1 $f0,4(sp)`, and a loaded
float is never a value computed only to be returned. Forwarding the reload does not help, since the
store still reads the product. Folding the access into slot SSA while telling `readFloatHome` that a
float reached the frame would lift it. The decode lane measures that where a compiler keeps a float
local in the frame (IDO -O1; the bench's -O1 units are GCC 2.7.2, which keeps `cx2` in registers,
and its -O0 units are mwcc).

**A single literal on MIPS, and the return it proves.** IDO 7.1 builds `1.0f` as `lui at,0x3f80; mtc1
at,$fN` (any single whose low half is zero) and `0.0f` as `mtc1 zero,$fN`, and loads every other
single from `.rodata` with `lwc1`; KMC and gcc 2.7.2 build nearly every single in the integer file,
`lui` (+ `ori`) and `mtc1` (the few they load are below). The MIPS frontend lifts an `mtc1` of a CONSTANT word (`li`, `lui` with the
`ori` or `addiu` that completes it, `$zero`) into a function that computes in single precision as
the `fconst` of an `f32` those bits name (`frontend/fpu.ts` `singleLiteral`), which C prints as the
fewest digits that read back as the same single, with an `f` suffix (`ir/float-bits.ts`
`floatLiteral`): compiled, 1000 single patterns spelled so read back bit for bit on all three
compilers (`compilerBehaviors.roundTripsFloatLiterals`). It is §3's carrier decode only where the
word is not a constant, and those still refuse: a word computed at run time (`mtc1 a1,$f12`, a float
argument arriving in a GPR), a word in a double function (half of a double), NaN and the
infinities. A function whose only FPU instructions move words states no precision by them, and is
single where it moves one in (`frontend/mips.ts` `movedInPrecision`), so
`float sg(int x){ return x > 0 ? 1.0f : 0.0f; }` lifts; a double literal still refuses, because
its high word goes into the odd register of the pair (`mtc1 zero,$f1`), which the frontend does
not model. A word read of the register (`mfc1`, `cvt.s.w`) still finds the word. Rows: `flit1`,
`flitz`, `flitk`, `flitsel` on the three MIPS toolchains (IDO loads `flitk`'s `0.1f` from `.rodata`,
read as the literal it is: **A float or double literal on MIPS is a read-only entry**, below).

With the literal, the floats of `af:get_percent` reach compares (`1.0f` is compared AND returned), so
no value at a return is computed only to be returned, and the row has no declaration of its own. The
bytes still say it returns a float: every return reads a `mov.s $f0,$f2` that nothing else reads.
A write into the float home that only a return reads is the result (`homeWritesOnlyReturned`),
asked of the WRITES because the SSA names one value for the copy and its source, on a compiler that
leaves no write into that register unread (`compilerBehaviors.leavesNoUnreadFloatReturnWrite`, which
`readFloatHome` reads itself: IDO -O2 deletes the dead work; IDO -O1 and -g store a plain local's
value to the frame, which reads it, and keep a dead `register float` unread but never in `$f0`
(`register float y = a * b;` is `mul.s $f16,$f12,$f14`); gcc 2.7.2 at -O1 and KMC at -O2 delete
the whole body; cleared at -O0, absent on mwcc). Each write reaching a return must be float work
(arithmetic, a copy, a conversion into a float, a literal), read by no instruction on any path out
of it; a call writes the home with no such work, so a return it reaches answers no. KMC and gcc 2.7.2 compute in `$f0`: their
`float mxf(float a, float b, int *p){ if (a < b) *p = 1; return a; }` is `mov.s $f0,$f12; c.lt.s
$f0,$f14`, the write read by the compare, so it proves nothing and the twin returning `p` stays one
object with it. IDO's is `jr ra; mov.s $f0,$f12` and lifts. Row: `fretcmp` (IDO lifts, KMC and
gcc 2.7.2 decline). Still declined: `af:limiter` and `af:never_zero`, whose `$f0` write is read by a
compare on the way to a return; and the double literal's word pair
(`mtc1 zero,$f1; mtc1 zero,$f0`). `af:get_percent`
lifts and does not match: the source's clamp `d = q; if (d > 1.0f) d = 1.0f;` prints as
`if (!(1.0f < q)) d = q;`, and IDO's integer clamp `d = b * a; if (d > b) d = b;` misses the
same way, so that is a structuring capability, not a float one.

**MIPS decodes the FPU loads and stores.** `lwc1`, `swc1`, `ldc1` and `sdc1` go through `fpMemoryOp`
at the integer access's address (`frontend/mips.ts` `emitFpMemory`): a `%lo` global, an access in the
local area or through a frame sum, or a register. IDO 7.1, KMC and gcc 2.7.2 move only a `float` or a
`double` lvalue through them (compiled: an aggregate or a `long long` copy is `lw`/`sw`), so each states
its precision to `fpPrecision`, save two that state none: one through `sp`, which is a frame slot or a
callee-saved FPR's save (IDO and gcc save `$f20` with `sdc1 $f20,8(sp)` in a function computing in
single: af `Skin_Matrix_MulMatrix`, which makes no call), and an integer word moved (§3). What
refuses, each under its own reason: a float in a frame slot outside the local area (IDO's `swc1
$f12,0(sp)` of an unused argument, a float local IDO or gcc keeps in a slot, a float argument IDO
passes through its home word, the union pun); the prologue save of a callee-saved FPR before the
body names it (both in `frontend/fpu.ts` `refuseFloatFrameSlot`, which PowerPC calls too, over the
target's `fpu.calleeSaved`); an odd half; a store of an FPU register holding a word no `trunc.w` left (`mtc1
a1,$f4; swc1 $f4,0(a0)`, a float argument o32 passes in a GPR), since only `wordMoves` says a word
store is one, the same list the precision reads; a float argument the function's own declaration
passes outside the FPU's argument registers, in a function naming the FPU (`frontend/fpu.ts`
`refuseFloatArgumentOutsideFpu`: gcc 2.7.2 and KMC store such an argument with a plain `sw`, which
no FPU check sees, beside the `lwc1`/`swc1` of a float copy); and a float LOAD that may read a
compiler's literal. Which those are is read off the ops that built the ADDRESS (`frontend/fpu.ts`
`refuseFloatLiteralReads`, one pass over the IR once every block is filled: a `gaddr` through `add`s
and through the block parameters a join or a loop carries it in), not off its spelling: a `%lo` on the load, an `addiu %lo`
completing the address first, a constant added after, a loop that carries it unstepped. A compiler reads a literal at a CONSTANT
address and never indexes one. So at a constant address a load lifts only from a symbol the object
places undefined (`*UND*`, an `extern`), common, or in a writable data section: IDO loads `0.1f` from
the `.rodata` section symbol, and a Splat tree names the same word `RO_FLT_…` or `D_…`, a plain name
only a section tells from a global, so a load from `.rodata`, `.rdata`, `.lit4`/`.lit8` or from a
symbol no table places refuses rather than print a read of a global the source never declared. At a
runtime index the address is a table, `static const float t[8]` read `t[i]`, and lifts
(`((float *)&t)[i]`) however the index reaches it, between the halves, after, or as a loop stepping
the address; only a read-only
table that nothing but its section symbol names refuses (KMC's `addiu v0,v0,%lo(.rodata); addu
v1,a1,v0`), since no C name spells `.rodata`. A store is never a literal's. A load the literal
reader takes first (below: an anonymous `.rodata` entry, or a Splat file's own entry) is no load and
never reaches this gate. Which section is
read-only is `frontend/asmdata.ts` `dataSectionKind`'s answer, and PowerPC asks the same gate of every
`lfs`/`lfd` but a constant pool entry, so its `lfs` of an `.sdata2` literal a dtk tree names `lbl_N`
refuses too. A function-scope static (`static const float t[4]`, mwcc's `t$4` in `.rodata`) passes
the gate: PowerPC writes its definition from the object's own bytes, so its read is the source's
object. Two losses are decided, both measured against origin/main before the gate: a read-only
GLOBAL the source declared (`const float gT[4]; … return gT[1];`, compiled by mwcc_242_81), since
its table entry (`g O .rodata`) is the entry a dtk `lbl_N` literal has, and a FILE-scope `static
const float fsk[4]` read `fsk[3]` for the same reason (`l O .rodata` under a plain name: a dtk tree
marks its `.sdata2` `lbl_N` literals local too); and every named PowerPC
float load of a listing given with no symbol table (the playground's text input, the CLI fed
objdump text), which refuses as a Splat name does on MIPS. No bench row has either shape (the
ac-decomp, pikmin and marioparty4 sweeps moved 0 records). A call beside one lifts where the callee's
declaration states its FPRs, and refuses where a float may be an argument nothing declares (below). Rows: `fldcp`, `flddbl`, `fldmem`, `fldglob`, `fldxyz`, `fldtw` and `fldcv` on the
three MIPS toolchains, all matching but `fldxyz` on IDO (the operand order below); `flitk` still
declines on IDO. A float global the context declares prints bare (`gFld = gFld + a0;`), and the
declaration the candidate is scored under (`declare.ts`) is `extern float gFld;` where every bare
access moves a float (`rank-declare.ts` `bareGlobalAccessFacts`): it was `extern u32`, which made
the same source an integer add, and PowerPC `fgle` matches by the same fix. Real rows that lift: marioparty3
`func_80052E14_53A14`, af `xyz_t_sub` and `xyz_t_sub_ss` match; `CameraScissorSet` (§3),
`func_800570A8_57CA8`, `xyz_t_add` and `chase_angle` lift and do not. `xyz_t_add` is an operand
order: IDO swaps the operands of `a[0] + b[0]` over two `float *` and keeps `t->x = a->x + b->x`
over the struct, and the lift prints the first. `_MtxF_to_Mtx` still declines: it has no declaration
of its own, and its `$f0` holds the `65536.0f` the multiplies read, so the bytes do not decide its
return.

**PowerPC decodes the displacement loads and stores, and a float in memory is spelled as itself.**
`lfs`, `lfd`, `stfs` and `stfd` go through `fpMemoryOp` at the integer access's address
(`frontend/ppc.ts` `fpMemory`), save a load of a constant pool entry, which is a literal and no
load (`constantLiteral`, below), and save a load the literal gate above refuses: a small-data global, an `@l`-completed register, a global whose `@l`
half is the displacement itself (`lis r3,g@ha; lfs f1,g@l(r3)`, `loHalfAccess`, which completes the
`lis` for an integer access too), an addressed local's `laddr`. The update and indexed forms (`lfsu`, `lfsx`, `stfdu` …) still refuse. `lfs`, `lfd` and
`stfs` state their precision to `fpPrecision`; `stfd` states none, because mwcc stores `fctiwz`'s
integer word with it (`lfs f0,16(r3); fctiwz f0,f0; stfd f0,24(r1); lwz r3,28(r1)`, pikmin
`getStartHour`), so an `stfd` is a float store only where its FPR holds a float, and a function whose
only stated precision would be an `stfd`'s is `f?` and refuses. A float in a frame SLOT outside the
local area declines (`stfs f1,8(r1)`): the word there is slot SSA, and through the stack pointer a
float has no spelling. That covers the union pun of §3 (`t.f = x; return t.u;`), which must never read
the float's bits as an integer.

Typing the address alone does not make the C right. Recovery now types a base every access of which
moves one stated float `T.ptr(<float>)` (`raise/recover.ts` `floatPointees`). A base that moves an
integer at one offset and a float at another is two members, not an `s32` array: struct recovery
(`raise/structs.ts`) types each member the value it moves, so `{ s32 field_0; float field_4; }` and
rule 4 admits the float through its member. An array a runtime index reaches is typed the same way:
when every element it moves is one float (`aload`/`astore`), its base is that float's pointer and
rule 4 admits the element. One cell moved both as a float and as an integer is two views that
recovery declares only by width; rule 4 refuses the float access through it. But the
L3 access node carried only width and sign, and the C backend re-derived an integer pointee from them,
so a decode with that typing alone printed `*(s32 *)&g <= *(s32 *)&h` for two declared float globals
(marioparty4 `fn_1_3990`, compiled and scored 5/13). The `index` node now states `float`
(`l3/ast.ts`), stamped at the structure seam from the op's float result or value, and every reader
that rebuilds the element type from width and sign (`scalarTypeForAccess`, `derefStrideOk`,
`exprCType`, `legalizedIndexBase`, the contracts, Pascal, `l3/volstore.ts`) takes it, so such a cell is
read through `float *` or `double *` where its base does not already point at that float. A float
pointee's element size is its width (`l3/typing.ts` `ptrElemBytes`), so a `float *` advanced by
twelve bytes prints `p + 3` rather than a byte sum through `u8 *`; `derefStrideOk` lets an integer
access stride only an integer or pointer element, so an integer word through `float *` still takes
the cast. A bare global is spelled only where a declaration states the float of the access width
(`structure/declared-storage.ts` `floatScalarDeclared`); the lift's own declaration of a name nothing
declares is an integer, so there the cell is `*(float *)&g`. Every other spelling — a local, a
member, a global — must be typed that very float, or the structurer declines
(`structure/structure.ts` `floatCell`): a map's struct member is typed from its width, an integer, and
declines rather than print `gS.b` for a float. The L3 passes that rebuild a node from width and sign
keep the flag (`l3/reindex.ts`) or leave a float access alone (`advance`, `offmember`, `constinit`,
`pollpin`). Rule 4 admits the array forms as an element of a float array: an `aload`/`astore` at its
float's width, through that float's pointer, with no member offset (`test/verify.test.ts`).

A function's own `()` declaration that returns a float now decides the float return home
(`frontend/fpu.ts` `returnHomeRule`, `proto-context.ts` `ownContextEntry`): `extern f32 f();` binds no
argument register, so it cannot prove a parameter list, but its return type is written as `(void)`'s
is, and `lis; addi; lfs f1,52(r3); blr` is otherwise also a discarded volatile read (ac-decomp
`mKK_windowlight_alpha_get`). An integer or `void` return from a `()` declaration still decides
nothing. `test/float-pointee.test.ts` and the PowerPC block of `test/fpu-lift.test.ts` pin all of it;
the synthetic rows are `fgle`, `fcopy`, `fmember` and `fdcopy` on mwcc_242_81. Still declined on
PowerPC: a float in a frame slot, a float through a member a map types or a member of a struct-array
element (`raise/struct-arrays.ts` builds those from widths), and a float load or store beside a call
whose callee nothing declares with a typed parameter list (below). MIPS decodes its own the same way
(above). A context's declared float member of a global is read through `float *` (`((float *)&gs)[1]`),
not by its name.

**A single literal on PowerPC is a constant pool entry.** mwcc loads every float constant out of an
anonymous pool entry `@N` that no C source names: `lfs fN,@N@sda21(0)` from `.sdata2` with small data
on, `lis rX,@N@ha; lfs fN,@N@l(rX)` from `.rodata` with it off, and at `-O0,p -pool off` the address an
`addi` completes. An `lfs` of a whole 4-byte entry lifts as the `fconst` of the entry's bytes
(`frontend/ppc.ts` `poolLiteral`), read out of the object by `frontend/asmdata.ts`
`readConstantSymbol` and spelled by `frontend/fpu.ts` `constantLiteral` (both ISA-neutral; a MIPS
`.rodata` literal can read it by section offset and spell it the same way): the
entry is in read-only data, whole, with no relocation in it, the function computes in single
precision, the compiler reads the literal's spelling back as the same single (measured on all three
mwcc builds: the same 1000 patterns, 1000/1000) and the single is finite. A NaN or an infinity, a
byte into an entry, an entry in writable data or with no object data, a double function and a
literal in an FPU argument register ahead of an undeclared call refuse, each naming why. The pool NAME stays unspellable
(`frontend/reloc-symbol.ts`): the `lis` of an entry and the address an `addi` or `li @sda21` completes
are placeholders only that `lfs` consumes, so a store into an entry, an integer load of one, its
address passed, returned or joined, and one nothing reads still refuse with the naming policy's
sentence. An `lfd` of a whole 8-byte entry is the double literal its bytes spell, under the same
rules at double precision (the function computes in double, or the load is typed value by value):
mwcc pools ordinary double literals (`x + 1.5` loads its `1.5` with `lfd f0,@5@sda21`), and reads
a double literal's shortest spelling back as the same double for every normal double and the zeros
(`roundTripsDoubleLiterals: 'normal'`, measured on all three builds: 598 patterns, 598/598) but no
denormal, which 2.4.2 and 2.4.7 read back as +0.0 and 2.3.3 rejects, so a denormal entry refuses.
Rows: `flitret`, `flitk`, `flitz`, `flitst` on the three mwcc builds, `flitlis` (small data off) on
mwcc_242_81, and `flitstr`, a pooled string's address, which declines; `dlit`, `flitd` (`x * 0.5`)
and `drnd` (`f + 0.5`) on the three builds.

**A float or double literal on MIPS is a read-only entry.** IDO 7.1 (`-mips2 -O2 -G0`) builds a single
whose low half is zero with `lui`+`mtc1` and loads every other single (`0.1f`), and every double
literal, from an anonymous `.rodata` entry by the section symbol, one entry per use (two functions
of one unit that both use `0.1f` load `.rodata+0` and `+4`); gcc 2.7.2 and KMC load every double
literal the same way with `ldc1`, and build nearly every single with `lui` (+ `ori`)+`mtc1`: a literal
used once and twice, in a loop, a compare, a store, a call argument, a `static const float` (13
shapes), and 292 of 300 single patterns; the other 8 they load from an anonymous `.rodata` entry as
IDO does (-0.0f, the least denormals `1e-45f` and `5.877472e-39f`, `FLT_MAX` and `-FLT_MAX`,
`1.1083217e+38f`), with no rule in the value that tells them apart, so a single is read the same
way on every MIPS compiler here. An `lwc1`/`ldc1` whose `%lo` completes a constant address at the section symbol, where no
named symbol covers the entry, is the `fconst` of its bytes (`frontend/mips.ts` `rodataLiteral`,
reading through `frontend/asmdata.ts` `readAnonymousConstant` and spelling through
`frontend/fpu.ts` `constantLiteral`, PowerPC's path): no relocation in the entry, a precision the
function computes in (or, typed value by value, the load's own), a value the compiler reads back
(`roundTripsDoubleLiterals: true` on all three, compiled: 600 doubles read back bit for bit,
denormals and -0 included, so no hex-float spelling is needed). What keeps the refusal: a named
symbol covering the entry (gcc reads a global `const float gk` through a `.rodata` relocation the
symbol `gk` covers, and it is the source's object), a store through the same symbol, a single
whose register pair has its odd register named anywhere in the function (`mtc1 zero,$f5`), and a
runtime index. IDO puts a
`static const float k` and a global `const float gk` in `.data`, so neither is read here (IDO lists
no symbol for a file-scope static, so that load is by the `.data` or `.bss` section symbol, and it
stays memory); a `static const float t[3]` it puts in `.rodata` with no symbol, read by the section
symbol as a literal is, so only its other uses tell it from one (`frontend/mips.ts`
`readOnlyEntryEscapes`): any relocation of the section in the object but a load refuses, naming
which: a store (`*(float *)&t[1] = a` in another function), a formed address (`w(t)`) or a word a
data section holds. Neither is placed by its offset: an indexed store carries the index in the
`%hi` half (`addu at,at,t6; swc1 $f12,%lo(.rodata)(at)` for `((float *)t)[i] = v`), and an address
past the entry reaches back below it (`p = (float *)&t[2]; p[-1] = a`). That also refuses a literal
in a unit that passes a string by address (`w("hi")` puts the string in `.rodata`), since nothing
tells a string from a table without a symbol; and a `t[1]` read with no other use is the value `0.2f`, correct C that
recompiles to another entry offset. A double moved as two words, `lwc1 $f5,%lo(D)` then `lwc1
$f4,%lo(D+4)` (IDO, gcc 2.7.2 and KMC at `-mips1`, and Mario Party 3's gcc at its own flags), is one
double load where the two are adjacent in one block over one base and one entry
(`doubleWordPairs`): read once, as the double, by the same reader; a pair it does not read refuses. A Splat tree names the entry: spimdisasm
moves a read-only entry into a function's own `.s` file only when that function is its one reader
(af's IDO pool in `.late_rodata`, `dlabel RO_FLT_808F5B14_jp` / `.float 0.200000003`; mp3's and
sbk2's gcc and KMC doubles in `.rodata`), so the Splat reader hands the file's own entries to the
same reader (`frontend/splat.ts` `splatReadOnlyFloats`: each `dlabel`…`enddlabel` under a read-only
section whose every line is a `.float` or `.double` gas assembles to the ROM bytes of its prefix), and
a load of one whole entry by name is its literal (`readSplatFloat`). spimdisasm folds alignment
padding into the label before it (af's `RO_FLT_80916E58_jp` is `.float 0.009999999776` then `.float
0`; Mario Party 3's doubles are padded to 16 bytes), so an entry is also read where the access
covers its first lines, every line after them is zero, and every use of the name in the function is
a float load inside the access. `.late_rodata` is read-only data
(`READ_ONLY_DATA_SECTIONS`). An entry read at an offset, ending inside a line, or with a nonzero line
past the access refuses naming why; a name the file does not define (mp3's singles read by several
functions, a source object or an entry a unit's functions share, which the file does not tell
apart) keeps the "no symbol table places" refusal. Rows: `flitk`, `fsumk`,
`dlitk`, `fmixk`, `fcmplitk`, `floopk` on the three MIPS toolchains.

**An integer converted to a float goes through the frame on PowerPC.** The ISA has no instruction
for it, and every mwcc build spells `(double)i` for an `int i` as `xoris rT,ri,0x8000; lis
rH,0x4330; stw rH,8(r1); stw rT,12(r1); lfd fA,8(r1); lfd fB,@N; fsub fD,fA,fB`, with `@N` the
pooled double 0x4330000080000000: the two words are the double 2^52 + 2^31 + i exactly, and the
subtraction leaves i exactly. An `unsigned` is stored as it is, against 0x4330000000000000; a
narrower integer is extended first (`extsh`, `clrlwi`), and `(float)i` is the same with `fsubs`,
which rounds the exact difference once, as C's conversion does. The `lfd` of two frame words that
some path stored is read as a non-value (`frontend/ppc.ts` `biasedLoad`, `int-biased`), and the
`fsub`/`fsubs` of it against the bias is a conversion of the integer word (`convertBiased`). mwcc
hoists the `lis`, its store and the pool load above a loop and shares them between conversions, so
the conversion is decided once every block is filled (`proveBiases`): the high word is 0x43300000
on every path, and the bias, one of the two on every path, alone says how the word is read — 2^52
takes `uitofp` of the word, and 2^52 + 2^31 `sitofp` of the integer an `xor` with the sign bit
(`xoris`) flipped. So `(float)a0`, `(double)(u32)a0`, and `(float)(u32)(a0 ^ -2147483648)` for
`(float)(unsigned)(a ^ 0x80000000)`, which is the `xoris` listing against the unsigned bias. Anything
else refuses: another high word, another double, the signed bias under a word no `xoris` made (a
double built in a union), the biased double used any other way, or a slot only one word of which was
stored. A dtk tree names the pooled bias `lbl_N` in `.rodata`/`.sdata2` and not `@N`; the bias is
read by its bytes wherever they lie (`namedBias`: a whole 8-byte object in read-only data), since
the conversion takes it out of the C, and the named double read any other way refuses as the named
read-only float it is. No bias is a value of the source, but a literal with a bias's bits may be one
(`return 4503599627370496.0;`), and the bytes do not tell them apart: the bias words and every literal
with a bias's bits prove no return home, and an undecided function with one in f1 at a return refuses
(`settleReturnHome`'s `readWithoutOp`), saying it may be a bias — mwcc keeps a bias it hoisted above a
loop loaded where the conversion compiled to nothing (pikmin's `GeneratorCache::dump`, `void`, whose
`PRINT`s are empty), and `double k(void){ return 4503599627370496.0; }` is the same `lfd f1; blr`; its
declaration decides it. mwcc puts the two words wherever its temporaries go, inside the local area
too, which a byte read or an address-taken local draws over the frame: a pair there that only its
two word stores and its `lfd` touch is carved out of the area and kept as slots (`conversionPairs`),
and the frame-object audit refuses an object over it. Where the area is kept as one object, the pair
lies inside it and is read only where no frame address escapes and no runtime index or other access
may reach its bytes (`keepAsOneObject`): a callee handed `&k` may reach any byte of the frame, so
`int k; usei(&k); return (float)i;` declines. A frame word below r1, or the word 4 bytes above it,
holds no value past a call, whose callee pushes its frame and saves the link register there. The
implicit conversion of an assignment, a return or an argument compiles to the same instructions.
Rows: `i2f`, `u2f`, `u2d`, `s2f`, `uc2f`, `i2ftwo` and `i2fmix` on the three builds, `i2d` on the
three. `(unsigned)f` calls the undeclared runtime helper `__cvt_fp2unsigned`. Real: marioparty4
`BoardCharWheelSpeedSet` matches. ac-decomp `check_percent_abs` lifts, and its lift compiles to the
target's instructions in the unit's context with the function's own prototype removed, but the bench
records it nonmatch 10/39 for a context reason, not a lift one. Its row is assembled, and it is scored in the bare-typedef context.
There mwcc reads the three literals through one pooled base (`lis`/`addi` of `...rodata.0`, then
`lfs f1,0(r4)`, `4(r4)`, `8(r4)`). The target has one `lis r3,@N@ha; lfs f1,@N@l(r3)` per literal,
because in the unit the two `static const double` locals of an inline `sqrtf` sit in `.rodata`
ahead of them. The parameter order changes no instruction in either context. Without a
declaration the lift orders its parameters by register file, every integer register before every
float register (`(s32 a0, float a1..a4)`). The unit declares the function `(f32, f32, f32, f32, int)`,
and with that prototype in place mwcc refuses that definition as a redeclaration, for two reasons
that each refuse alone: the order, and the integer parameter's type, because the unit's `s32` is
`long` and mwcc does not accept `long` for a declared `int`. So both come from the function's own
declaration. `fpuArgSlots` ranks the entry parameters in its order where every register the entry
takes is the declaration's parameter of that file and index, and the printer spells an integer
parameter by its declared type where that is a C keyword type of the same width and signedness
(`l3/names.ts` `declaredParamSpelling`), and an integer return under the same rule
(`declaredReturnSpelling`). The lift is `(float x, float min, float max, float
scale, int shift_by_min)`, which compiles in the unit with its prototype kept. Rows: `fpdorder`,
`fpdmix` and `fpdlong` on the three mwcc builds, each compiled in its own declaration.
Still declined behind a pool
literal: a float member of a struct-array element (marioparty4 `fn_1_5D3C`, `fn_1_67A4`) and
`lfsx`.

**A C++ member's own declaration decides its return home too.** A C++ function is named by its
mangled symbol, which no plain context table keys, so the context's own entry is found by that
symbol: `proto-context.ts` `cppOwnPrototypes` spells the symbol mwcc gives every C++ function the
context declares (`mangle.ts` `mangleCw`, measured identical on the three CodeWarrior builds), and the lifted symbol finds its declaration by exact equality, so an overload
or a same-named member of another class is never the one read. The entry says whether `this`
comes first (`FnProto.memberThis`), behind a struct return's hidden pointer: `getSuckPos` stores its
`Vector3f` through r3 and reads `this` in r4. `RotAxisX` matches (0/15), `multiply` lifts (101/106),
and `getSuckPos` lifts as the machine's pointer function with an `[own-return]` note, since nothing
here lays a C++ class return out. Rows: `scaleInto__Q23zen3GenFRfRf`, `half__3MthFRfRf` (static),
`put__3CvtFRfRf` and `put__3CvtFRiRf` (an overload pair) on the three mwcc builds.

**A double on agbcc is the same type without the file.** agbcc has no FPU and emits every `double`
operation as a libgcc call over the register pairs a long long uses (`optabs.c:4022`, `thumb.h:632`,
`:655`), so the arithmetic ones — `__adddf3`, `__subdf3`, `__muldf3`, `__divdf3`, `__negdf2` — fold to
the float ops over an `f64` in `raise/floathelpers.ts`, and `synthetic:dadd:agbcc` is its row. The same
pass hands a double to a parameter an ordinary callee is declared to take as one, placed in the next
two argument words wherever they fall (`synthetic:stkwide:agbcc`, `dreg`, `dsplit`). A double
reaches either only whole: `FLOAT_WORDS_BIG_ENDIAN` (`thumb.h:335`) puts its high word in the lower
register, so a load, a store or a read of one word refuses (`test/soft-double.test.ts`,
`test/double-args.test.ts`), and two constant words are a literal read high word first, an `fconst`.
A `float` is the same story in one register: `__addsf3`, `__subsf3`, `__mulsf3`, `__divsf3` and
`__negsf2` fold the same way over an `f32` (`synthetic:fadd:agbcc`, `fma1`, `fneg`). Left unnamed they
were wrong C that matched: a call nothing declares is lifted at a GUESSED arity, and the guess drops
an argument passed on unchanged, so `a * b + c` published as `__addsf3(__mulsf3(), a2)`. Optimising
(-O1, -O2), agbcc deletes a helper call whose result is dead (`compilerBehaviors.deletesDeadLibcalls`),
so a helper's result still in r0 at a guessed call after it, read by nothing but guessed calls, is
that call's argument: `g(a / b)` lifts as `g(a0 / a1)` (`synthetic:divcall:agbcc`), where it once
lifted as `g();` with the division deleted. Every such call is passed it: `if (c) g(s); else h();`
and `if (c) g(s); else h(s);` are the same bytes, and lift as the second whichever call the trim
takes first. A float result handed so to an UNDECLARED callee is fitted a declaration
(`synthetic:fcall:agbcc`): C would hand such a callee a `float` promoted to a `double`, so where the
bytes show no promotion the word crossed as the float itself, and the candidate prints the callee's
declaration marked `/* fitted */` (`raise/floathelpers.ts` `fitUndeclaredCalls`). Declared, a `float` parameter is the next one
general word wherever it falls on a target with no FPU, as a `double` is the next two (`proto.ts`
`declaredCallArgs` `floats`; `synthetic:fcallarg:agbcc`), spelled `float` or a typedef of it (`f32`),
and a single argument the function hands back is the float it was handed where every return is a
float (`fcmpkeep`) — unless the function's own declaration types that argument or its return an
integer, which the candidate is compiled against. The conversions of both precisions (`__fixsfsi`, `__floatsidf`, `__extendsfdf2` …)
fold to the IR's conversions, their integer side any integer (`synthetic:f2i:agbcc`, `i2f`, `fconv`,
`ll2f`, `f2u`), and the compares (`__gtsf2` …) fold through the test their result is put to, read
off libgcc's contract — its sign orders the operands and its value on a NaN is stated per helper — so
the negated test is the unordered compare (`fcmp`, `fcmple`, `fcmpngt`, `fcmpbrn`). Unnamed, each was
a guess, `(int)x` published as `__fixsfsi()`. agbcc has no unsigned-to-float helper: `(float)u` is
open-coded around `__floatsisf` (`gcc/optabs.c:3591-3622`, the negative half halved with its low bit
kept and doubled through `__addsf3`), and `raise/unsigned-float.ts` rewrites that exact diamond to one
call of the table's `uitofp` entry (`UNSIGNED_TO_SINGLE`, a name no symbol spells), which the fold keeps
as `(float)(u32)x` (`u2f`) or refuses, and gaps, as it does any helper. Still declined on agbcc: `(double)u` (`optabs.c:3633-3655`, a
conditional `__adddf3` of 2^32 that joins a 64-bit pair across the diamond, which the Thumb frontend
refuses), a single-precision literal word, a float loaded from or stored to memory, and a float carried to the return across an edge — the
join of `return a < b ? b : a`, or an argument returned with no float use of its own beside one
that has (`if (a < b) return c; return a;`).

**The floating-point registers across a call.** Each target lists the FPRs a call destroys
(`TargetDescription.fpu.callerSaved`: `f0`–`f13` on the PowerPC EABI, the even keys `$f0`–`$f18` on
o32), and `frontend/ssa.ts` `clobberedByCall` destroys every one of them at every call, so a float
read past a call is either the callee's return or refuses (`f0 is read on a path where a call has
destroyed it`). What a call READS and RETURNS IN comes from the callee's declaration
(`frontend/call-plan.ts` `plan`, `proto.ts` `fpuCallArgs`): on PowerPC the k-th floating parameter is
`f(1+k)`, counted apart from the general words; on o32 a float is `$f12`/`$f14` only while every
parameter before it is floating, and it shadows the general words it takes. A float return defines
`f1`/`$f0` and leaves the integer return register destroyed. The call op names its float operands and
result (`FLOATS_ATTR`, `floatReturn`), which `ir/verify.ts` rule 4 admits only where declared. A
float kept across a call lives in a callee-saved FPR, which the prologue saves and the epilogue
restores: mwcc `stfd f31,K(r1)` + `psq_st f31,K+8(r1),0,0` (restored by `psq_l` + `lfd`) or a
`_savefpr_NN`/`_restfpr_NN` routine call, IDO and gcc `sdc1 $f20,K(sp)` (restored by `ldc1`). Each is
read as a save by the one save model the general registers use (`frontend/ppc.ts` and
`frontend/mips.ts` `saveInto`/`restoreFrom`), its slot 8 bytes wide and keyed by the form that filled
it, where it stores a callee-saved FPR still holding the caller's value through the stack pointer;
it emits nothing. A save over a word another save already holds (a `stw` over the second half of an
`stfd` save) refuses at that save. A restore must reload the slot its register was saved into, in that
form; a restored value is never read, and a write to a saved register, general or FPU, that reaches a
return with no restore after it refuses (`refuseSavedRegisterLeaks`). The paired single holds only ps0,
as a single: its save counts only beside a double save of the same register, and its `psq_l` is a
write, so the double's reload must come after it.
The restore's `lfd`/`ldc1` states no precision. Rows: `fcdarg`, `fcdret`, `fckeep` and `fcund` on
mwcc_242_81, mwcc_233_163n, mwcc_247_107, ido7.1, gcc2.7.2 and gcc2.7.2kmc; `test/fpu-call.test.ts`
pins each shape and its NaN-aware host differential.

What still refuses, each under its own reason: a float that may be the argument of a call nothing
declares with a typed parameter list (an undeclared callee, a count, a variadic one, an indirect
call), wherever an FPU argument register holds a value the function or an earlier call wrote, asked
on every target with an FPU (PowerPC `g(h())` with `float h(void)` declared is `bl h; bl g`, f1
holding h's float and named nowhere), or may still hold the entry's, asked in every function that
names an FPU register or whose own declaration declares a floating parameter (`void f(float x){
g(x); }` is `bl g` alone, and names none) — all refusing as `f1 may hold a float argument of 'g',
which nothing declares …`; pikmin's
`act__17TaiRotatingActionFR4Teki` loads its float into `f1` ahead of the `bl`, and lifted undeclared
it would drop it; a float the declaration places in general words (o32's float after an integer,
after the hidden struct-return pointer, or beside a by-value struct), a `long double`, and a float
returned through memory or in a struct; a single passed to a `double` parameter with no instruction
converting it on MIPS, and a double passed to a `float` parameter anywhere (below); a call to the function itself whose declared
argument order is not the order its definition prints (PowerPC's `float rec(float x, int n)` prints
in its declared order where the declaration decides it, `frontend/fpu.ts` `spellingRank`; printed
`rec(s32 a0, float a1)`, its call `rec(x, n)` would hand each argument to the other's parameter:
`call-arity.ts` `refuseCallsToItselfOutOfOrder`); a write to a callee-saved FPR the prologue did not
save, which the caller sees (`fmr f31,f1; bl g` with no `stfd f31`, hand asm: the FPU's callee-saved
half is in the live-in model's unsaved side, `frontend/ssa.ts` `registerLiveIns`, and refuses as an
unsaved GPR's write does); a read of an FPU argument register past the ones the function's own
declaration can fill (`void h(void){ float x; gv(x); }` is `bl gv` with f1 untouched, which would
lift `void h(float a0)`: `proto.ts` `ownFpuArgumentRegisters`, `LiveInModel.fpuArgsPastOwn`); and
agbcc, whose floats travel in general registers and are §6's helper calls. A PowerPC return reads r3
only where a value this function named may reach it (`holdsValue`, as MIPS asks of `v0`): a
float-returning call destroys r3, and past it on every path the function returns nothing.

**The crossings on an FPU.** The MIPS frontend decodes `trunc.w.{s,d}`, `cvt.{s,d}.w`, `mfc1`/`mtc1` of
an integer word and `c.{eq,lt,le}.{s,d}` with `bc1t`/`bc1f`; PowerPC decodes `fcmpo`/`fcmpu` with the
branches, `cror` and `mfcr` extracts that read their field, `fctiwz` through its frame round trip,
and the int->float conversion through its frame words and pooled bias (above).
Every relation, its negation and both conversion directions are rows on all seven toolchains
(`fcmplt` … `i2d`). Still declined: the unsigned conversions (IDO's `cfc1`/`ctc1` rounding-mode
sequence, GCC's compare against 2^31, mwcc's `__cvt_fp2unsigned` call), a MIPS float literal that is
neither a constant word nor a read-only entry (above) and a float in a general register moved into the file. IDO's value form of a compare lifts as correct
C that recompiles to another schedule than the bare `return a > b;`, which no candidate spells.

**A float's absolute value is an op of its own, spelled as each compiler's intrinsic.** C has no
operator for it, and `x < 0 ? -x : x` is no spelling of it: it is wrong on a negative zero and a NaN,
and every compiler here compiles it to a compare and a negation. `abs.s`/`abs.d` and `fabs` lift to
the IR's `fabs`, which carries the C function the target spells it with
(`TargetDescription.absoluteValue`, `frontend/fpu.ts` `absoluteValueOp`): mwcc's `__fabsf` and
`__fabs`, gcc 2.7.2's and KMC's `__builtin_fabs` (a double, cast back for a single, which gcc narrows
to `abs.s`), and IDO's `fabsf` and `fabs`. IDO compiles those to `abs.s`/`abs.d` only under math.h's
`#pragma intrinsic`, and undeclared each is C's implicit `int` function, so the IDO lift names one only
where the context declares it to return that float, and refuses otherwise. It refuses too in the
function the spelling names: IDO's `float fabsf(float x){ return fabsf(x); }` is `abs.s` under the
pragma, and is a call to itself without it. `fnabs` is mwcc's `__fnabs` (the IR's `fnabs`), since
`-__fabs(x)` compiles to `fabs; fneg`, and refuses on a target that names no such intrinsic. Rows `fabss`, `fabsd`, `fabsm` on the six FPU toolchains.

**A function in both precisions is typed value by value.** A function whose instructions state one
precision types every float at it. One that states two types each float by the instruction that
computes it, an argument by its own declaration
or else by the precision of what reads it first (`argumentDemands`, through copies), and a join by
what its paths bring (`precisionsAtEntry`, a forward dataflow the SSA builder's `keyType` reads per
block). A join of a single and a double refuses, as does an edge that passes one where the other
arrives: a variable converted on only some of its paths is not modelled. MIPS `cvt.s.d` lifts to
`fptrunc` and `cvt.d.s` to `fpext`, and a MIPS instruction converts nothing else: reading a value in
the other precision, or an argument in both, refuses. PowerPC `frsp` is `fptrunc`, and an FPR holds a
single as the double it is exactly, so the widenings take no instruction: a double op reading a single,
`stfd` of a single and a single returned where the declaration says double all lift with an `fpext`
(`double dext(float x){ return x; }` is a bare `blr`, so only the declaration tells it from `float`).
Two things stay refused on PowerPC because no C spells them: a single op reading a double (`fadds`
rounds the exact result once, C's `(float)d + f` twice) and `stfs` of a double (it cuts the fraction
without rounding). `frsp` of a single rounds the double it is: ac-decomp's inline `fabsf`,
`(float)__fabs((double)x)`, is mwcc's `fabs; frsp`, and so is the lift's `(float)(double)__fabsf(x)` on
every mwcc build. Only `__fnabs`, which returns a double, is widened by taking it over the widened
single, since mwcc 2.3.3 compiles `(float)(double)(float)__fnabs(x)` with a second `frsp`.
A function whose instructions state one precision while its own declaration spells a float of the
other (`frontend/fpu.ts` `declaredPrecision`) is in both too: `double h(double x, float *q){ *q = *q *
*q; return __fabs(x); }` states only single precision, and is typed value by value so `x` and the
return keep the declared double. So is a function calling a callee declared in the other precision:
the call states the precisions its declaration reads its float arguments and returns its float in, as
an instruction does (`frontend/call-plan.ts` `fpuPrecisions`, `frontend/fpu.ts` `callFpAccess`, which
also destroys every caller-saved FPR at the call, and on MIPS after its delay slot). mwcc compiles
`void s(float *p){ g(*p); }` under `void g(double)` to `lfs f1; bl g`, single and double: the
argument lifts as the single widened (`g((double)*a0)`), and a return as the declared precision, so
`*q = gd(*p)` is `(float)gd((double)*a0)` over the `frsp` after the call. Rows `fcwarg`, `fcwret` and `fcwtwo`
on the six FPU toolchains. The argument layout reads each FPU argument's own precision
(`fpuArgSlots`): o32 gives a double two integer slots and a single one, so `double g(double a, float b,
int c)` reads `c` from `a3`, and PowerPC spells the parameters in the declared order where each float
register's precision is the declaration's. Rows `frnd`, `dext`, `fdmul`, `fdsum`, `fdlt`, `fd2f`,
`ff2d` on the six FPU toolchains, and `fabsr` and `fnabsd` on mwcc. Still declined beside them: every shape that
needs mwcc's double pool literal or its `(float)i`.
