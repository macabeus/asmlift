// A caller-saved register read back after a call (frontend/ssa.ts `refuseStaleCallerSavedReads`).
//
// The SSA builder is right that the register has a reaching definition — the ABI is what makes that
// definition worthless. Nothing about the register file says so, so without the refusal the read
// resolves to the pre-call value and the function lifts, silently, at exit 0.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

import { clobberedByCall } from '../src/frontend/ssa';
import { decompile } from '../src/pipeline';
import { ARMV4T_AGBCC, MIPS_GCC, MIPS_IDO, PPC_MWCC, TOOLCHAIN_TARGETS, type TargetDescription } from '../src/target';

const asm = readFileSync(join(import.meta.dirname, 'corpus', 'agbcc-clobbered-read.s'), 'utf8');
const lift = (name: string, prototypes = {}) => decompile(name, asm, ARMV4T_AGBCC, { prototypes });
// The callee is declared where the value it destroys sits in r3 past an r0 nothing set: undeclared,
// that is a gap the guessed arity refuses (frontend/call-arity.ts `fallbackArgc`) before the read is asked.
const CALLEE = { callee: { params: 0 } };
const PRESERVING = { preserves_r3: { params: 0 } };

describe('a value the callee destroyed', () => {
  test('a read of it refuses, naming the register', () => {
    expect(() => lift('clobbered_read', CALLEE)).toThrow(/r3 is read on a path where a call has destroyed it/);
  });

  test('it does NOT lift to the pre-call value', () => {
    // The shape this guard exists for: `mov r3,#0x2a; bl callee; add r0,r3,#0` reading as
    // `return 42`. A refusal is the whole assertion — any source at all here would be one.
    expect(() => lift('clobbered_read')).toThrow();
  });

  test('the same read lifts once the caller puts the value back', () => {
    expect(lift('rematerialized_read').source).toContain('42');
  });

  test('destroyed on ONE path is destroyed — the join carries one value and it is gone', () => {
    // Both edges into the join pass the same `mov`, so nothing merges and the phi collapses to it.
    // The register file says the value reaches; the path through the call says it does not.
    expect(() => lift('clobbered_on_one_path')).toThrow(/r1 is read on a path where a call has destroyed it/);
  });

  test('a callee that really does preserve the register still declines — the STRICT side', () => {
    expect(() => lift('preserving_callee_read', PRESERVING)).toThrow(
      /r3 is read on a path where a call has destroyed it/,
    );
  });
});

describe('what a call clobbers', () => {
  test('the return register is not in it — the frontend has already named that one', () => {
    expect(clobberedByCall(ARMV4T_AGBCC)).not.toContain('r0');
    expect(clobberedByCall(ARMV4T_AGBCC)).toContain('r1');
    expect(clobberedByCall(PPC_MWCC)).not.toContain('r3');
    expect(clobberedByCall(PPC_MWCC)).toContain('r4');
  });

  // No call names what it leaves in the FPU's argument or return registers: a callee declared to
  // take or return a float refuses, so the float return register is destroyed too.
  test("the FPU's argument and return registers are in it", () => {
    expect(clobberedByCall(PPC_MWCC)).toEqual(expect.arrayContaining(['f1', 'f2', 'f8']));
    expect(clobberedByCall(ARMV4T_AGBCC).some((r) => r.startsWith('f'))).toBe(false);
  });

  // EVERY CALLER-SAVED FPR, not only the argument and return ones: mwcc keeps a float in f0 and
  // f9..f13 as freely as in f1, and IDO, gcc 2.7.2 and KMC in $f2..$f10, $f16 and $f18. A read of one
  // past a call would otherwise resolve to its value before the call. The callee-saved ones are not.
  test("the FPU's whole caller-saved file is in it, and its callee-saved file is not", () => {
    const ppc = clobberedByCall(PPC_MWCC);
    for (let i = 0; i < 14; i++) {
      expect(ppc).toContain(`f${i}`);
    }
    for (let i = 14; i < 32; i++) {
      expect(ppc).not.toContain(`f${i}`);
    }
    for (const t of [MIPS_IDO, MIPS_GCC]) {
      const o32 = clobberedByCall(t);
      expect(o32).toEqual(expect.arrayContaining(['$f0', '$f2', '$f4', '$f10', '$f12', '$f14', '$f16', '$f18']));
      for (const r of ['$f20', '$f22', '$f24', '$f26', '$f28', '$f30']) {
        expect(o32).not.toContain(r);
      }
    }
  });

  test('a target whose FPU passes a float in a register it does not call caller-saved is refused', () => {
    const fpu = { ...PPC_MWCC.fpu!, callerSaved: PPC_MWCC.fpu!.callerSaved.filter((r) => r !== 'f2') };
    expect(() => clobberedByCall({ ...PPC_MWCC, fpu })).toThrow(/passes arguments in f2/);
  });

  // OFF THE REGISTRY, not off a hand-picked list. The guard exists so a target that spells a
  // register differently in its two lists cannot silently stop refusing, and a list someone has to
  // remember to extend is the weaker half of that: `MIPS_GCC` was the fourth description and was
  // not being checked. Enumerating `TOOLCHAIN_TARGETS` means a target added there is covered by
  // the fact of being added.
  test('every target passes arguments only in registers it calls caller-saved', () => {
    const seen = new Set<TargetDescription>();
    for (const [id, t] of Object.entries(TOOLCHAIN_TARGETS)) {
      expect(() => clobberedByCall(t.description), id).not.toThrow();
      seen.add(t.description);
    }
    // …and every description the registry names is reached, so the loop cannot pass by running
    // over an empty registry.
    expect(seen).toContain(MIPS_GCC);
    expect(seen.size).toBe(6);
  });

  // THE ALIASING `readGuessedArg` RESTS ON IS PER-TARGET, and two of the four do not have it.
  // ARM and PowerPC pass argument 0 in the return register, so `clobberedByCall` cannot list it;
  // MIPS o32 returns in `v0` and passes in `a0`, so it does and there is no exemption to reason
  // about.
  test('argument 0 is exempt from the clobber set exactly where the ABI aliases it', () => {
    for (const t of [ARMV4T_AGBCC, PPC_MWCC]) {
      expect(t.returnReg).toBe(t.argRegs[0]);
      expect(clobberedByCall(t)).not.toContain(t.argRegs[0]);
    }
    for (const t of [MIPS_IDO, MIPS_GCC]) {
      expect(t.returnReg).not.toBe(t.argRegs[0]);
      expect(clobberedByCall(t)).toContain(t.argRegs[0]);
    }
  });

  test('a target that does not refuses, rather than quietly refusing nothing', () => {
    expect(() => clobberedByCall({ callerSaved: ['r0'], argRegs: ['r0', 'r1'], returnReg: 'r0' })).toThrow(
      /passes arguments in r1 but does not list it as caller-saved/,
    );
  });
});
