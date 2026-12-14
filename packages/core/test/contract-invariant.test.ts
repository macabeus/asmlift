// CONTRACT-AS-INVARIANT — the structural property test for the project's most-recurring defect.
//
// The contract every ISA frontend must honor: an instruction it does not model must degrade to a
// LOUD failure — an `opaque` value that trips the boundary contract (`assertResolved`), or a thrown
// unsupported-error — NEVER a silent drop that leaves a stale/absent register value surfacing as
// confidently-wrong source. Every fresh frontend has violated this at least once (Thumb decode,
// PPC decode, PPC frame), because the guard was a per-frontend convention re-typed and
// re-forgotten. This test makes the convention an INVARIANT: a bare silent drop in ANY present or
// future frontend becomes a build failure.
//
// It is oracle-free (no reference compiler): it never asserts the output is *correct*, only that an
// unmodelled construct fails loud — whether or not its destination is read — and that the same
// function WITHOUT that instruction lifts clean, so the guard is precise rather than a blunt
// "throw on anything unfamiliar". Fully offline.
//
// SCOPE — read this before trusting the name. This test makes the DEFAULT/unmodelled-mnemonic path
// structural: a bare silent drop in ANY frontend's decode default becomes a build failure (Layers
// 1–4 + the lint). It does NOT prove the *absence* of every possible silent miscompile — a silent
// drop hidden inside a *modelled* `case` (one that handles the mnemonic but mishandles an operand
// shape, or drops an IMPLICIT destination like a call's return register) is not reachable from the
// default path. Those classes are covered by the curated `mustFailLoud` list per ISA (Layer 5),
// which regression-locks specific known silent miscompiles
// (MIPS `jal`/`jalr` call-drop, `jr <non-ra>` misclassification, Thumb `rsb #N`) — but that list is
// enumerated, not exhaustive. The honest claim: the recurring *default-path* defect is retired
// structurally; specific known modelled-case defects are pinned; new modelled-case defects still
// need their own probe.
//
// Layers:
//   1. Registry completeness — every registered frontend MUST have a probe whose target routes to
//      THAT frontend, so adding an ISA without proving it fails loud breaks the build.
//   2. Per-frontend live/dead behavioral probes — the canonical shape of the contract, with a raw-IR
//      check that the DEAD case genuinely emitted an opaque (emitted-then-declined, not
//      never-emitted), plus a control proving the decline is caused by that instruction alone.
//   3. Negative-space corpus — real, plausible, UNMODELLED opcodes per ISA (the near-miss class the
//      audits actually found), each with a live destination, all must fail loud.
//   4. Seeded garbage fuzz — `zz`-prefixed random mnemonics (guaranteed unmodelled in every ISA).
//   5. mustFailLoud — ISA-specific constructs OUTSIDE the default path (calls, indirect jumps, bad
//      operand shapes) that must fail loud; regression-locks known modelled-case defects.
//   + Structural lint — every frontend routes its decode default to the shared opaque emitter and
//     contains no silent-drop default form; the file list is derived from the registry, not hardcoded.
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

import { ContractError } from '../src/contracts';
import { FrontendUnsupportedError } from '../src/frontend/errors';
import { frontendFor, registeredFrontendIds } from '../src/frontend/registry';
import { print } from '../src/ir/print';
import { decompile } from '../src/pipeline';
import { StructureError } from '../src/structure/structure';
import { ARMV4T_AGBCC, MIPS_IDO, PPC_MWCC, type TargetDescription } from '../src/target';
import { mulberry32 } from './helpers';

// The DESIGNED loud-failure classes. A degradation must be ONE of these — not an incidental crash
// (TypeError/RangeError/…), which would mean the frontend blew up by accident rather than failing
// the contract on purpose. `expectLoud` fails the test on any other error, so a parse/indexing bug
// can never masquerade as "it threw, so the contract holds." Checked by `instanceof` (not name
// strings), so a frontend that subclasses FrontendUnsupportedError — as PpcUnsupportedError does —
// is loud by construction rather than by remembering to extend a whitelist. StructureError is the
// strict-mode gap decline (structure() now names the unmodelled instruction instead of letting the
// anonymous `?` reach assertResolved — same designed decline, better message).
const isDesignedLoud = (e: unknown) =>
  e instanceof FrontendUnsupportedError || e instanceof ContractError || e instanceof StructureError;
function expectLoud(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    if (!isDesignedLoud(e)) {
      throw new Error(
        `expected a designed loud failure (FrontendUnsupportedError/ContractError/StructureError), got ${(e as Error)?.name}: ${(e as Error)?.message}`,
      );
    }
    return;
  }
  throw new Error('expected a loud failure, but decompile succeeded (silent miscompile risk)');
}

// A probe knows how to build, in one ISA's assembly, a function whose body is a single instruction
// with mnemonic `m` writing the RETURN register (a LIVE destination) — and a companion DEAD case
// where an unmodelled op writes a throwaway register and the real return is a plain modelled value.
interface Probe {
  target: TargetDescription;
  /** wrap an assembly body into the full text `decompile` expects for this ISA. */
  wrap: (sym: string, body: string) => string;
  /** an unmodelled instruction `m` writing the return register → its result is returned (LIVE). */
  live: (m: string) => string;
  /** a DEAD case: `m` writes a throwaway reg; the return is an ordinary modelled value. */
  dead: string;
  /** `dead` with the unmodelled instruction DELETED, and the exact source it must produce. Together
   *  they keep the "guard is precise" claim testable now that the dead case declines too: the same
   *  function minus that one instruction lifts perfectly, so the decline is attributable to the
   *  unmodelled instruction and to nothing else about the shape. */
  deadWithoutOp: string;
  deadWithoutOpSource: string;
  /** real, plausible, UNMODELLED opcodes in this ISA, each with a register destination. */
  negativeSpace: string[];
  /** ISA-specific constructs OUTSIDE the shared default path (calls, indirect jumps, bad operand
   *  shapes) that must fail loud. Each is `[label, asm-body]`. Regression-locks silent miscompiles
   *  the operand-destination guard alone cannot see. May be empty. */
  mustFailLoud: [string, string][];
  /** FPU instructions in this ISA — `[label, asm-body]` — each of which must decline naming the
   *  floating-point unit rather than the shape it happened to have. `opaqueDest`'s `fpReg` and
   *  `fpControl` are the policy fields that produce that message, and they are what this holds a
   *  frontend to: an ISA with an FPU whose frontend passes `null` for both gets the generic
   *  messages back — "no register destination to degrade" for the arithmetic, "unmodelled
   *  store-class" for the stores, an unresolvable value for the moves — which is one missing file
   *  reported as three gaps, the defect `packages/core/test/fp-refusal.test.ts` exists to prevent
   *  and that suite covers for exactly the two ISAs it names.
   *
   *  EMPTY IS A CLAIM, not a default: it says this ISA has no floating-point unit, and it is
   *  written down beside the frontend's own `fpReg: null`. `docs/floating-point.md` prices what a
   *  float model would cost. */
  fpu: [string, string][];
}

const PROBES: Record<string, Probe> = {
  // Thumb / agbcc — no address prefixes; `bx lr` returns r0. `reg,reg` operand shape.
  armv4t: {
    target: ARMV4T_AGBCC,
    wrap: (sym, body) => `${sym}:\n${body}`,
    live: (m) => `\t${m}\tr0, r0\n\tbx\tlr\n`,
    dead: `\tclz\tr1, r0\n\tadd\tr0, r0, #1\n\tbx\tlr\n`,
    deadWithoutOp: `\tadd\tr0, r0, #1\n\tbx\tlr\n`,
    deadWithoutOpSource: 's32 clzdead(s32 a0) {\n    return a0 + 1;\n}\n',
    negativeSpace: ['clz', 'rev', 'rev16', 'revsh', 'sxtb', 'sxth', 'uxtb', 'uxth', 'adc', 'sbc'],
    // ARMv4T HAS NO FPU. agbcc routes every `float` through the soft-float helpers (`__addsf3` and
    // friends), so a GBA float reaches this frontend as an ordinary CALL and never as an
    // instruction — which is why `synthetic:fadd:agbcc` is the one cell of that row asmlift
    // already matches. Nothing to refuse, and `thumb.ts` says so with `fpReg: null`.
    fpu: [],
    // A modelled `rsb` with a non-#0 immediate must not silently leave rD unwritten.
    mustFailLoud: [
      ['rsb #5 (modelled case, unmodelled operand)', '\trsb\tr0, r0, #5\n\tbx\tlr\n'],
      // F7 modelled-case guards: ldmia/stmia/bic gained decodes; the MALFORMED shapes stay loud
      // (the no-writeback `ldmia rN, {…}` is a VALID form now modelled, not malformed — not here).
      ['ldmia with an empty reglist', '\tldmia\tr0!, {}\n\tadd\tr0, r0, #1\n\tbx\tlr\n'],
      ['1-operand bic (malformed)', '\tbic\tr0\n\tbx\tlr\n'],
    ],
  },
  // MIPS / IDO — objdump-style `addr:\tmnem\tops`; `jr ra` returns v0. Delay slot follows.
  mips: {
    target: MIPS_IDO,
    wrap: (_sym, body) => body,
    live: (m) => `0:\t${m}\tv0,a0\n4:\tjr\tra\n8:\tnop\n`,
    dead: `0:\tclz\tt0,a0\n4:\tjr\tra\n8:\taddiu\tv0,a0,1\n`,
    deadWithoutOp: `0:\tjr\tra\n4:\taddiu\tv0,a0,1\n`,
    deadWithoutOpSource: 's32 clzdead(s32 a0) {\n    return a0 + 1;\n}\n',
    negativeSpace: ['clz', 'clo', 'seb', 'seh', 'rotr', 'wsbh'],
    // One per arm of the refusal: arithmetic (the destination `isMipsReg` rejects), a move OUT of
    // the file (a destination it accepts), a store (which `storeClass` would otherwise claim), and
    // a control-register move (which names no FP register at all).
    fpu: [
      // A square root: `add.s`/`add.d` and the rest of the plain arithmetic lift through the float homes.
      ['arithmetic', '0:\tsqrt.d\t$f0,$f12\n4:\tjr\tra\n8:\tnop\n'],
      // `mfc1`/`mtc1` of an even register move an integer word; an odd one is a double's half.
      ['a move out of the file', '0:\tmfc1\tv0,$f13\n4:\tjr\tra\n8:\tnop\n'],
      // An even `swc1` is decoded (frontend/mips.ts `emitFpMemory`); an odd half is not.
      ['an FPU store', '0:\tswc1\t$f1,0(a1)\n4:\tjr\tra\n8:\tnop\n'],
      ['the control register', '0:\tcfc1\tv0,$31\n4:\tjr\tra\n8:\tnop\n'],
    ],
    // A call's return register is an IMPLICIT destination the operand guard cannot see: a `jal` no
    // R_MIPS_26 record names has no callee to lower it to, and a `jalr`'s callee is a register's
    // value. An indirect `jr` is not a plain return. All must fail loud, not vanish.
    mustFailLoud: [
      ['jal with no callee symbol', '0:\tjal\t100 <foo>\n4:\tnop\n8:\taddiu\tv0,v0,1\nc:\tjr\tra\n10:\tnop\n'],
      ['jalr (indirect call)', '0:\tjalr\tt9\n4:\tnop\n8:\taddiu\tv0,v0,1\nc:\tjr\tra\n10:\tnop\n'],
      ['jr <non-ra> (indirect jump / jump table)', '0:\tlw\tt9,0(a0)\n4:\tjr\tt9\n8:\tnop\n'],
    ],
  },
  // PPC / mwcc — objdump-style; `blr` returns r3. `rD,rA,rB` operand shape.
  ppc: {
    target: PPC_MWCC,
    wrap: (sym, body) => `0 <${sym}>:\n${body}`,
    live: (m) => `0:\t${m}\tr3,r3,r4\n4:\tblr\n`,
    // `rlwnm` (unmodelled: rotate-by-register-then-mask) is the DEAD opaque generator — `mulhw` does not qualify: it is
    // MODELLED (→ transient `mulh` for magic-division). `mulhw`/`mulhwu` STAY in negativeSpace: a
    // LIVE one lifts to `mulh`/`mulhu`, which have no C spelling → still loud-fails at the
    // structurer boundary.
    dead: `0:\trlwnm\tr5,r3,r4,0,31\n4:\tadd\tr3,r3,r4\n8:\tblr\n`,
    deadWithoutOp: `0:\tadd\tr3,r3,r4\n4:\tblr\n`,
    deadWithoutOpSource: 's32 clzdead(s32 a0, s32 a1) {\n    return a0 + a1;\n}\n',
    // `divw`/`divwu` are MODELLED (→ sdiv/udiv), so they are not in this corpus.
    negativeSpace: ['mulhw', 'mulhwu', 'rlwnm'],
    // Same four arms. `ps_cmpo0`'s destination is a CONDITION register, which is the PowerPC shape
    // that forces the predicate to read every operand rather than only `ops[0]`.
    fpu: [
      // A fused multiply-add: the plain arithmetic lifts through the float homes in both precisions.
      ['arithmetic', '0:\tfmadd\tf1,f1,f2,f3\n4:\tblr\n'],
      ['a compare into a condition register', '0:\tps_cmpo0\tcr0,f1,f2\n4:\tblr\n'],
      // an INDEXED store: the displacement forms are decoded (frontend/fpu.ts `fpMemoryOp`)
      ['an FPU store', '0:\tstfsx\tf1,r3,r4\n4:\tblr\n'],
      ['the FPSCR', '0:\tmtfsfi\t7,0\n4:\tblr\n'],
    ],
    // Shapes the operand guard cannot see: an indirect/CTR branch (no data dest) and an
    // SDA/global access (fabricated pointer param). Both fail loud — pin them so they stay so.
    mustFailLoud: [
      ['bctr (indirect / CTR branch)', '0:\tbctr\n'],
      ['stw to SDA/global (non-register base)', '0:\tstw\tr3,0(0)\n4:\tblr\n'],
    ],
  },
};

const decodes = (p: Probe, sym: string, body: string) => decompile(sym, p.wrap(sym, body), p.target);

// ── Layer 1: registry completeness ──────────────────────────────────────────────────────────────
// Reflect over the registry: any frontend without a probe here is a frontend never held to the
// contract. This is the teeth — a new ISA can't ship without proving it degrades loud.
describe('CONTRACT-AS-INVARIANT: every registered frontend is covered', () => {
  test('each registered frontend has a contract probe', () => {
    const registered = registeredFrontendIds().sort();
    const probed = Object.keys(PROBES).sort();
    expect(probed).toEqual(registered);
  });

  // A probe whose `target.id` differs from its key would exercise a DIFFERENT frontend (decompile
  // routes purely by target.id) — a future ISA could then be "covered" by a probe pointing at an
  // already-passing frontend and never actually be tested. Bind key ↔ target so that can't happen.
  test("each probe's target routes to the frontend it is keyed under", () => {
    for (const [id, p] of Object.entries(PROBES)) {
      expect(p.target.id).toBe(id);
    }
  });
});

// ── Layer 2: the canonical live/dead contract ───────────────────────────────────────────────────
describe('CONTRACT-AS-INVARIANT: live unmodelled op fails loud, dead one is harmless', () => {
  for (const [id, p] of Object.entries(PROBES)) {
    test(`${id}: an unmodelled op reaching the output FAILS LOUD`, () => {
      // `clz` is unmodelled in every one of these ISAs; writing the return register makes it LIVE.
      expectLoud(() => decodes(p, 'liveprobe', p.live('clz')).source);
    });

    test(`${id}: a DEAD unmodelled op ALSO fails loud (liveness is not evidence)`, () => {
      // The raw IR must actually CONTAIN an `opaque` — proving the frontend emitted the honest
      // "unknown" rather than silently dropping the instruction at decode. Both bugs end in a
      // missing instruction, and only this distinguishes them.
      const raw = print(frontendFor(p.target).lift('clzdead', p.wrap('clzdead', p.dead), p.target, {}));
      expect(raw).toContain('opaque');
      // This USED to assert the opposite — that the dead case lifts clean — on the theory that an
      // unmodelled instruction whose destination nobody reads did nothing. It reads only its own
      // register destination out of an instruction asmlift by definition does not understand, and
      // `STR r0, [r1]` (a store, unrecognised because the frontend matches lowercase only) is the
      // counterexample that was live on main: dead destination, memory write, silently discarded.
      expectLoud(() => decodes(p, 'clzdead', p.dead).source);
    });

    test(`${id}: the SAME function without that instruction lifts clean (the decline is precise)`, () => {
      // The other half of the old assertion, and the half worth keeping: the decline must be
      // attributable to the unmodelled instruction, not to anything else about the shape. Without
      // this, "throw on everything" would pass the test above.
      expect(decodes(p, 'clzdead', p.deadWithoutOp).source).toBe(p.deadWithoutOpSource);
    });
  }
});

// ── Layer 3: the negative-space corpus (real, plausible, unmodelled) ─────────────────────────────
describe('CONTRACT-AS-INVARIANT: real unmodelled opcodes with a live dest all fail loud', () => {
  for (const [id, p] of Object.entries(PROBES)) {
    for (const m of p.negativeSpace) {
      test(`${id}: '${m}' (unmodelled, live dest) fails loud`, () => {
        expectLoud(() => decodes(p, 'neg', p.live(m)).source);
      });
    }
  }
});

// ── Layer 3b: the floating-point unit names itself ──────────────────────────────────────────────
// A frontend for an ISA WITH an FPU must refuse its instructions by naming the FPU. This is layer
// 3's shape one level up: layer 3 says an unmodelled opcode fails loud, and every arm of
// `opaqueDest` already does that — so a frontend can pass layer 3 with `fpReg: null` while
// reporting one missing register file as three unrelated gaps. The policy fields are REQUIRED in
// `OpaquePolicy`, which makes forgetting them a type error; this is the other half, which makes
// getting them WRONG a red test on the ISA that has them.
describe('CONTRACT-AS-INVARIANT: an FPU instruction is refused by the FILE it needs', () => {
  for (const [id, p] of Object.entries(PROBES)) {
    for (const [label, body] of p.fpu) {
      test(`${id}: ${label} names the floating-point unit`, () => {
        expect(() => decodes(p, 'fpprobe', body)).toThrow(/unmodelled floating-point instruction/);
      });
    }
  }

  // Without this, emptying every `fpu` list would make the block above vacuously pass — the same
  // null-result guard layer 1's harvest check is there for.
  test('the FPU corpus is not empty, and an ISA without one says so by name', () => {
    const withFpu = Object.entries(PROBES)
      .filter(([, p]) => p.fpu.length > 0)
      .map(([id]) => id)
      .sort();
    expect(withFpu).toEqual(['mips', 'ppc']);
  });
});

// ── Layer 4: seeded garbage fuzz ─────────────────────────────────────────────────────────────────
// Deterministic PRNG (`mulberry32`, test/helpers.ts) so CI is reproducible — the repo treats
// nondeterminism as hostile (Math.random/Date.now are banned in workflow scripts for the same
// reason). Every mnemonic is `zz`-prefixed: no real ISA opcode starts with `zz`, so it is
// guaranteed unmodelled in ALL frontends and can never be a false failure, while still exercising
// the shared default path with varied inputs across the registry.

describe('CONTRACT-AS-INVARIANT: garbage fuzz — every unmodelled mnemonic fails loud', () => {
  const rnd = mulberry32(0xa5c1f70d);
  const alpha = 'abcdefghijklmnopqrstuvwxyz';
  const garbage = (): string => {
    const len = 4 + Math.floor(rnd() * 4); // 4..7 trailing chars
    let s = 'zz';
    for (let i = 0; i < len; i++) {
      s += alpha[Math.floor(rnd() * alpha.length)];
    }
    return s;
  };

  for (const [id, p] of Object.entries(PROBES)) {
    test(`${id}: 40 random unmodelled mnemonics all fail loud`, () => {
      for (let i = 0; i < 40; i++) {
        const m = garbage();
        expectLoud(() => decodes(p, 'fuzz', p.live(m)).source);
      }
    });
  }
});

// ── Layer 5: mustFailLoud — constructs OUTSIDE the shared default path ────────────────────────────
// Calls (implicit destination), indirect jumps (no data destination), and modelled cases that
// mishandle an operand shape are invisible to the operand-destination guard. Pin each to fail loud
// so the specific silent miscompiles can't return.
describe('CONTRACT-AS-INVARIANT: known non-default-path constructs fail loud', () => {
  for (const [id, p] of Object.entries(PROBES)) {
    for (const [label, body] of p.mustFailLoud) {
      test(`${id}: ${label} fails loud`, () => {
        expectLoud(() => decodes(p, 'mfl', body).source);
      });
    }
  }
});

// ── Structural lint: the recurring default-path defect is unwriteable ─────────────────────────────
// The recurring bug lives in the decode DEFAULT (a bare `default: break`, or a
// default that drops the destination). Assert at the source level that every frontend (a) routes
// through the single shared opaque policy, (b) its decode default reaches `emitOpaqueDest` (a
// POSITIVE check — stronger than banning one spelling), and (c) contains no silent-drop default
// form (`break`/`return`/`continue` with no opaque). The file list is DERIVED FROM THE REGISTRY
// (frontend.id === filename), so a new frontend is auto-linted — it can't ship un-checked by a
// human forgetting to append it here. THAT SPELLING RULE IS ITSELF UNWRITTEN: nothing declares
// that a frontend's `id` must be its filename, and the only thing enforcing it is the
// `readFileSync` below, which throws ENOENT on a frontend that names itself something else.
describe('CONTRACT-AS-INVARIANT: frontends route their decode default to the shared opaque policy', () => {
  const files = registeredFrontendIds().map((id) => frontendFor({ id } as TargetDescription).id);
  for (const f of files) {
    test(`${f}.ts routes its decode default through the shared opaque emitter`, () => {
      const src = readFileSync(new URL(`../src/frontend/${f}.ts`, import.meta.url), 'utf8');
      expect(src).toContain("from './opaque'");
      // REACH, and it is not a formality: BOTH checks below are satisfied by ABSENCE. A frontend
      // that decodes through a lookup table or an if-chain rather than a `switch` has no
      // `default:` at all, so the loop runs zero times and the negative regex matches nothing —
      // and this test would then pass while asserting nothing about where its unmodelled path
      // goes. Fail here instead, so such a frontend has to be given a check of its own.
      const defaults = [...src.matchAll(/default:/g)];
      expect(defaults.length, `${f}.ts has no \`default:\` — the two checks below assert nothing`).toBeGreaterThan(0);
      // POSITIVE: every `default:` in the file reaches `emitOpaqueDest` within a short window (the
      // decode default may guard terminators first, but must end at the opaque emitter, not a drop).
      for (const m of defaults) {
        const window = src.slice(m.index!, m.index! + 240);
        expect(window).toContain('emitOpaqueDest');
      }
      // NEGATIVE: no silent-drop default spelling (belt-and-braces with the positive check above).
      expect(src).not.toMatch(/default:\s*(break|return|continue)\b/);
    });
  }
});
