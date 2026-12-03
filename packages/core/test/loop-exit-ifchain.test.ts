// THE RETURN TAIL A LEAVING CASE ARM OF A `while (1)` WRITES, AND THE BRANCHES IN IT (`inLoopJoin`).
//
// `for (i = 0; i <= gN; i++) { if (gV[i] == 0) continue; switch (gT[i]) { case 0: g(0); x = 3;
// goto out; case 1: g(1); x += 2; break; case 2: g(2); goto out; } } out: gX = x; if (gF[0]) k(0);
// … if (gF[3]) k(3);`, a smaller form of `synthetic:loopexit_ifchain` (six arms, six `if`s). The
// loop reads as a `while (1)`, and the arms that leave it by `goto out` carry a value the code after
// the loop reads, so each writes that code — the function's return tail — in place and `return`s.
// Those blocks are outside the loop's body. The `while (1)` join rule (`loopJoin` with `endsCut`)
// has no answer for them; read as "the paths meet only at the bottom of the body", its null would
// send both arms of every `if` in the tail to the region's stop, each arm writing the rest of the
// tail again: 2^k copies of a k-`if` tail, past the copy budget a decline (kl2dct's `sub_080122FC`,
// four DMA `if`s after its main loop). A block outside the body keeps its CFG merge, as code outside
// any loop does, so each copy of the tail writes each branch once — a `switch` in the tail too,
// which reads the same rule.
//
// The IR fixtures are the agbcc lift with each global load a call (the oracle models no memory),
// run against their own IR (`irAgreement`) as `structure()` returns them and as they ship after
// `readabilityRewrites`; the listing is that C's agbcc output, lifted end to end.
import { expect, test } from 'vitest';

import { cBackend } from '../src/backend/c';
import { parse } from '../src/ir/parse';
import { verify } from '../src/ir/verify';
import { decompile, readabilityRewrites } from '../src/pipeline';
import { recoverTypes } from '../src/raise/recover';
import { structure } from '../src/structure/structure';
import { ARMV4T_AGBCC } from '../src/target';
import { count, irAgreement } from './helpers';

const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);

const judged = (ir: string) => {
  const fn = parse(ir);
  verify(fn);
  recoverTypes(fn);
  const sfn = structure(fn);
  return {
    src: cBackend.emit(sfn),
    agreement: irAgreement(ir, sfn, SEEDS),
    shipped: irAgreement(ir, readabilityRewrites(sfn), SEEDS),
  };
};

/** `x = a1; for (i = 0; !(a0 < i); i++) { if (v(i) == 0) continue; switch (t(i)) { case 0: g(0);
 *  x = 3; goto out; case 1: g(1); x += 2; break; case 2: g(2); goto out; } } out: w(x);
 *  if (f(0) != 0) k(0); … if (f(3) != 0) k(3);` — the rotated loop agbcc emits, its header the
 *  bottom test `^bb12`, the tail `^bb13` entered from the test and from cases 0 and 2. */
const IFCHAIN = `fn loopexit_ifchain {
^bb0(%0: s32, %1: s32):
  %2: s32 = const {value=0}
  br ^bb12(%2, %1)
^bb1():
  %5: s32 = call %32 {target="v"}
  %6: s32 = const {value=0}
  %7: u32 = icmp_eq %5, %6
  cond_br %7, ^bb11(%33), ^bb2()
^bb2():
  %10: s32 = call %32 {target="t"}
  %11: s32 = const {value=1}
  %12: u32 = icmp_eq %10, %11
  cond_br %12, ^bb9(), ^bb3()
^bb3():
  %13: s32 = const {value=1}
  %14: u32 = icmp_slt %13, %10
  cond_br %14, ^bb6(), ^bb4()
^bb4():
  %15: s32 = const {value=0}
  %16: u32 = icmp_eq %10, %15
  cond_br %16, ^bb8(), ^bb5()
^bb5():
  br ^bb11(%33)
^bb6():
  %17: s32 = const {value=2}
  %18: u32 = icmp_eq %10, %17
  cond_br %18, ^bb10(), ^bb7()
^bb7():
  br ^bb11(%33)
^bb8():
  %19: s32 = const {value=0}
  %20: s32 = call %19 {target="g"}
  %21: s32 = const {value=3}
  br ^bb13(%21)
^bb9():
  %22: s32 = const {value=1}
  %23: s32 = call %22 {target="g"}
  %24: s32 = const {value=2}
  %25: s32 = add %33, %24
  br ^bb11(%25)
^bb10():
  %27: s32 = const {value=2}
  %28: s32 = call %27 {target="g"}
  br ^bb13(%33)
^bb11(%29: s32):
  %30: s32 = const {value=1}
  %31: s32 = add %32, %30
  br ^bb12(%31, %29)
^bb12(%32: s32, %33: s32):
  %36: u32 = icmp_slt %0, %32
  cond_br %36, ^bb13(%33), ^bb1()
^bb13(%37: s32):
  %38: s32 = call %37 {target="w"}
  %40: s32 = const {value=0}
  %39: s32 = call %40 {target="f"}
  %41: u32 = icmp_eq %39, %40
  cond_br %41, ^bb15(), ^bb14()
^bb14():
  %43: s32 = call %40 {target="k"}
  br ^bb15()
^bb15():
  %45: s32 = const {value=1}
  %44: s32 = call %45 {target="f"}
  %46: u32 = icmp_eq %44, %40
  cond_br %46, ^bb17(), ^bb16()
^bb16():
  %48: s32 = call %45 {target="k"}
  br ^bb17()
^bb17():
  %50: s32 = const {value=2}
  %49: s32 = call %50 {target="f"}
  %51: u32 = icmp_eq %49, %40
  cond_br %51, ^bb19(), ^bb18()
^bb18():
  %53: s32 = call %50 {target="k"}
  br ^bb19()
^bb19():
  %55: s32 = const {value=3}
  %54: s32 = call %55 {target="f"}
  %56: u32 = icmp_eq %54, %40
  cond_br %56, ^bb21(), ^bb20()
^bb20():
  %58: s32 = call %55 {target="k"}
  br ^bb21()
^bb21():
  ret
}`;

/** The same tail with `switch (f(1)) { case 0: k(10); break; case 1: k(11); break; case 2: k(12); }`
 *  in place of its second `if`. */
const TAILSW = `fn loopexit_tailsw {
^bb0(%0: s32, %1: s32):
  %2: s32 = const {value=0}
  br ^bb12(%2, %1)
^bb1():
  %5: s32 = call %32 {target="v"}
  %6: s32 = const {value=0}
  %7: u32 = icmp_eq %5, %6
  cond_br %7, ^bb11(%33), ^bb2()
^bb2():
  %10: s32 = call %32 {target="t"}
  %11: s32 = const {value=1}
  %12: u32 = icmp_eq %10, %11
  cond_br %12, ^bb9(), ^bb3()
^bb3():
  %13: s32 = const {value=1}
  %14: u32 = icmp_slt %13, %10
  cond_br %14, ^bb6(), ^bb4()
^bb4():
  %15: s32 = const {value=0}
  %16: u32 = icmp_eq %10, %15
  cond_br %16, ^bb8(), ^bb5()
^bb5():
  br ^bb11(%33)
^bb6():
  %17: s32 = const {value=2}
  %18: u32 = icmp_eq %10, %17
  cond_br %18, ^bb10(), ^bb7()
^bb7():
  br ^bb11(%33)
^bb8():
  %19: s32 = const {value=0}
  %20: s32 = call %19 {target="g"}
  %21: s32 = const {value=3}
  br ^bb13(%21)
^bb9():
  %22: s32 = const {value=1}
  %23: s32 = call %22 {target="g"}
  %24: s32 = const {value=2}
  %25: s32 = add %33, %24
  br ^bb11(%25)
^bb10():
  %27: s32 = const {value=2}
  %28: s32 = call %27 {target="g"}
  br ^bb13(%33)
^bb11(%29: s32):
  %30: s32 = const {value=1}
  %31: s32 = add %32, %30
  br ^bb12(%31, %29)
^bb12(%32: s32, %33: s32):
  %36: u32 = icmp_slt %0, %32
  cond_br %36, ^bb13(%33), ^bb1()
^bb13(%37: s32):
  %38: s32 = call %37 {target="w"}
  %40: s32 = const {value=0}
  %39: s32 = call %40 {target="f"}
  %41: u32 = icmp_eq %39, %40
  cond_br %41, ^bb15(), ^bb14()
^bb14():
  %43: s32 = call %40 {target="k"}
  br ^bb15()
^bb15():
  %45: s32 = const {value=1}
  %44: s32 = call %45 {target="f"}
  switch_br %44, ^bb16(), ^bb22(), ^bb23(), ^bb17() {cases=[0;1;2]}
^bb16():
  %46: s32 = const {value=10}
  %48: s32 = call %46 {target="k"}
  br ^bb17()
^bb22():
  %59: s32 = const {value=11}
  %60: s32 = call %59 {target="k"}
  br ^bb17()
^bb23():
  %61: s32 = const {value=12}
  %62: s32 = call %61 {target="k"}
  br ^bb17()
^bb17():
  %50: s32 = const {value=2}
  %49: s32 = call %50 {target="f"}
  %51: u32 = icmp_eq %49, %40
  cond_br %51, ^bb19(), ^bb18()
^bb18():
  %53: s32 = call %50 {target="k"}
  br ^bb19()
^bb19():
  %55: s32 = const {value=3}
  %54: s32 = call %55 {target="f"}
  %56: u32 = icmp_eq %54, %40
  cond_br %56, ^bb21(), ^bb20()
^bb20():
  %58: s32 = call %55 {target="k"}
  br ^bb21()
^bb21():
  ret
}`;

/** The agbcc listing of the C above (`-O2 -mthumb-interwork`). */
const AGBCC_LOOPEXIT_IFCHAIN = `	.code	16
.text
	.align	2, 0
	.globl	loopexit_ifchain
	.type	 loopexit_ifchain,function
	.thumb_func
loopexit_ifchain:
	push	{r4, r5, lr}
	ldr	r0, .L22
	ldrh	r4, [r0]
	mov	r5, #0x0
	b	.L21
.L23:
	.align	2, 0
.L22:
	.word	gX
.L6:
	ldr	r0, .L24
	add	r0, r5, r0
	ldrb	r0, [r0]
	cmp	r0, #0
	beq	.L5	@cond_branch
	ldr	r0, .L24+0x4
	add	r0, r5, r0
	ldrb	r0, [r0]
	cmp	r0, #0x1
	beq	.L11	@cond_branch
	cmp	r0, #0x1
	bgt	.L15	@cond_branch
	cmp	r0, #0
	beq	.L9	@cond_branch
	b	.L5
.L25:
	.align	2, 0
.L24:
	.word	gV
	.word	gT
.L15:
	cmp	r0, #0x2
	beq	.L12	@cond_branch
	b	.L5
.L9:
	mov	r0, #0x0
	bl	g
	mov	r4, #0x3
	b	.L10
.L11:
	mov	r0, #0x1
	bl	g
	add	r0, r4, #0x2
	lsl	r0, r0, #0x10
	lsr	r4, r0, #0x10
	b	.L5
.L12:
	mov	r0, #0x2
	bl	g
	b	.L10
.L5:
	add	r5, r5, #0x1
.L21:
	ldr	r0, .L26
	ldrb	r0, [r0]
	cmp	r5, r0
	bls	.L6	@cond_branch
.L10:
	ldr	r0, .L26+0x4
	strh	r4, [r0]
	ldr	r4, .L26+0x8
	ldrb	r0, [r4]
	cmp	r0, #0
	beq	.L17	@cond_branch
	mov	r0, #0x0
	bl	k
.L17:
	ldrb	r0, [r4, #0x1]
	cmp	r0, #0
	beq	.L18	@cond_branch
	mov	r0, #0x1
	bl	k
.L18:
	ldrb	r0, [r4, #0x2]
	cmp	r0, #0
	beq	.L19	@cond_branch
	mov	r0, #0x2
	bl	k
.L19:
	ldrb	r0, [r4, #0x3]
	cmp	r0, #0
	beq	.L20	@cond_branch
	mov	r0, #0x3
	bl	k
.L20:
	pop	{r4, r5}
	pop	{r0}
	bx	r0
.L27:
	.align	2, 0
.L26:
	.word	gN
	.word	gX
	.word	gF
.Lfe1:
	.size	 loopexit_ifchain,.Lfe1-loopexit_ifchain
`;

test('a `while (1)` arm that writes a return tail of `if`s writes each `if` once', () => {
  const { src, agreement, shipped } = judged(IFCHAIN);
  expect(src).toContain('while (1) {');
  // two copies of the four-`if` tail, the leaving arms' and the loop exit's; one `if` nested in
  // another's arm is the doubling this pins
  expect(count(src, ' k(')).toBe(8);
  expect(src).not.toMatch(/\n {16,}k\(/);
  expect(agreement.judged).toBe(SEEDS.length);
  expect(agreement.disagree).toBe(0);
  expect(shipped.disagree).toBe(0);
});

test('a `switch` in that tail keeps its own merge too', () => {
  const { src, agreement, shipped } = judged(TAILSW);
  expect(count(src, 'switch (f(1))')).toBe(2);
  expect(count(src, ' k(')).toBe(12);
  expect(agreement.judged).toBe(SEEDS.length);
  expect(agreement.disagree).toBe(0);
  expect(shipped.disagree).toBe(0);
});

test('the agbcc listing lifts each copy of its tail once', () => {
  const src = decompile('loopexit_ifchain', AGBCC_LOOPEXIT_IFCHAIN, ARMV4T_AGBCC).source;
  expect(src).toContain('while (1) {');
  expect(count(src, ' k(')).toBe(8);
});
