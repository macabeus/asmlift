// Callee prototypes read out of a declaration context (src/proto-context.ts): what is read, what is
// skipped, and that every typedef resolves to the SAME type — a spelling here is printed beside the
// project's own headers, where a different type is a conflicting declaration.
import { describe, expect, test } from 'vitest';

import { decompile } from '../src/pipeline';
import { declaredCallArgs, declaredWidth, validatePrototypes } from '../src/proto';
import {
  cppOwnPrototypes,
  globalsFromContext,
  ownContextEntry,
  ownParamNames,
  ownParamTypes,
  ownReturnType,
  prototypesFromContext,
  splitOwnContext,
  withContextPrototypes,
  withCppOwnPrototypes,
  withOwnContextMark,
  withOwnDeclaredVoid,
  withOwnParamNames,
} from '../src/proto-context';
import { ARMV4T_AGBCC, MIPS_IDO, PPC_MWCC } from '../src/target';

// the shape of the CARD block in Pikmin's context: its typedefs and an `extern "C"` block
const PIKMIN_CARD = `
# 1 "include/types.h"
typedef signed long s32;
typedef unsigned long u32;
typedef int BOOL;
typedef void (*CARDCallback)(s32 channel, s32 result);
typedef struct CARDMemoryCard { u8 buf[0x8000]; } CARDMemoryCard;
#ifdef __cplusplus
extern "C"{
#endif
s32 CARDCheckAsync(s32 channel, CARDCallback);
s32 CARDGetSectorSize(s32 channel, u32* size);
BOOL CARDProbe(s32 channel);
s32 CARDMountAsync(s32 channel, CARDMemoryCard* workArea, CARDCallback detachCallback, CARDCallback attachCallback);
void CARDInit();
#ifdef __cplusplus
}
#endif
`;

describe('prototypes from a declaration context', () => {
  test('reads a C-linkage block of a C++ context, resolving each typedef to the same type', () => {
    const p = prototypesFromContext(PIKMIN_CARD, 'c++');
    expect(p.CARDProbe).toEqual({ returns: 'int', params: ['s32'] });
    expect(p.CARDGetSectorSize).toEqual({ returns: 's32', params: ['s32', 'u32 *'] });
    expect(p.CARDCheckAsync).toEqual({ returns: 's32', params: ['s32', 'void (*)(s32 channel, s32 result)'] });
    // a struct keeps its name: it sizes only as the pointee of a pointer
    expect((p.CARDMountAsync?.params as string[])[1]).toBe('CARDMemoryCard *');
    expect(declaredCallArgs(p.CARDMountAsync, PPC_MWCC)?.widths).toEqual([32, 32, 32, 32]);
    // `()` is an empty list in C++
    expect(p.CARDInit).toEqual({ returnsVoid: true, params: [] });
  });

  test('an empty list is UNSTATED in C, and `(void)` is empty in both', () => {
    const src = 'int f(); int g(void);';
    expect(prototypesFromContext(src, 'c').f).toEqual({ returns: 'int' });
    expect(prototypesFromContext(src, 'c').g).toEqual({ returns: 'int', params: [] });
    expect(prototypesFromContext(src, 'c++').f).toEqual({ returns: 'int', params: [] });
  });

  // `extern Fn g1;` declares g1 as surely as `void g1(float);`: left out, a call to it reads as one
  // to a callee nothing declares, and a declaration fitted to it conflicts with the header's
  test('a function declared through a function typedef, followed along a chain of them', () => {
    const p = prototypesFromContext(
      `typedef void Fn(float); typedef Fn Fn2; typedef const char *Fs(void); typedef int Fp(int);
       extern Fn g1; Fn2 g2; extern Fs s1; Fp *gp; typedef void Fa(int) __attribute__((noreturn)); extern Fa ga;
       void g4(int); extern Fn g4;`,
      'c',
    );
    expect(p.g1).toEqual({ returnsVoid: true, params: ['float'] });
    expect(p.g2).toEqual({ returnsVoid: true, params: ['float'] });
    expect(p.s1).toEqual({ returns: 'const char *', params: [] });
    // a pointer to one is an object, an attributed typedef names no type here, and two declarations
    // of different types are a conflict
    expect(p.gp).toBeUndefined();
    expect(p.ga).toBeUndefined();
    expect(p.g4).toBeUndefined();
  });

  // `int k(V)` read as a list of one parameter spelled `void` would pass the first argument
  // register, and `k()` would lift as `k(a0)` on every toolchain
  test('a list of one `void` through a typedef is empty, and a pointer to it is a parameter', () => {
    const p = prototypesFromContext('typedef void V; typedef V *VP; int k(V); int kp(VP);', 'c');
    expect(p.k).toEqual({ returns: 'int', params: [] });
    expect(p.kp?.params).toHaveLength(1);
  });

  test('keeps qualifiers, reads arrays and function-pointer parameters as pointers', () => {
    const p = prototypesFromContext(
      'typedef unsigned long size_t; void *memcpy(void *dst, const void *src, size_t n); int sum(int v[4], int (*cmp)(int, int));',
      'c',
    );
    expect(p.memcpy).toEqual({ returns: 'void *', params: ['void *', 'const void *', 'size_t'] });
    expect(p.sum?.params).toEqual(['int *', 'int (*)(int, int)']);
    expect(declaredCallArgs(p.sum, PPC_MWCC)?.widths).toEqual([32, 32]);
  });

  test('a multi-dimensional array parameter is a pointer to its inner array', () => {
    const p = prototypesFromContext(
      `typedef float f32; typedef signed char s8; typedef unsigned char u8; typedef unsigned int u32;
       void GXSetIndTexMtx(u32 id, f32 offset[2][3], s8 scale_exp);
       void GXSetCopyFilter(u8 aa, const u8 sample_pattern[12][2], u8 vf, const u8 *vfilter);`,
      'c',
    );
    expect(p.GXSetIndTexMtx?.params).toEqual(['u32', 'f32 (*)[3]', 's8']);
    expect(p.GXSetCopyFilter?.params).toEqual(['u8', 'const u8 (*)[2]', 'u8', 'const u8 *']);
    expect(declaredCallArgs(p.GXSetIndTexMtx, PPC_MWCC)?.widths).toEqual([32, 32, 8]);
  });

  test('an array parameter of unstated outer extent is a pointer to its inner array', () => {
    const p = prototypesFromContext(
      'typedef float f32; typedef unsigned int u32; void GXLoadTexMtxImm(f32 mtx[][4], u32 id, u32 type);',
      'c',
    );
    expect(p.GXLoadTexMtxImm?.params).toEqual(['f32 (*)[4]', 'u32', 'u32']);
  });

  test('a pointer to an array, a pointer to a function pointer and a function-typed parameter are read', () => {
    const p = prototypesFromContext(
      `typedef float f32; typedef unsigned char u8; typedef unsigned short u16; typedef unsigned int u32;
       typedef u8 bool8;
       u32 LinkMain1(u8 *shouldAdvanceLinkState, u16 *sendCmd, u16 (*recvCmds)[8]);
       void func_8008A430_8B030(f32(*)[], f32);
       u16 SetFlashTimerIntr(u8 timerNum, void (**intrFunc)(void));
       bool8 CopyablePlayerMovement_None(struct ObjectEvent *objectEvent, u8 playerDirection, bool8 tileCallback(u8));`,
      'c',
    );
    expect(p.LinkMain1?.params).toEqual(['u8 *', 'u16 *', 'u16 (*)[8]']);
    expect(p.func_8008A430_8B030?.params).toEqual(['f32 (*)[]', 'float']);
    expect(p.SetFlashTimerIntr?.params).toEqual(['u8', 'void (* *)(void)']);
    expect(p.CopyablePlayerMovement_None?.params).toEqual(['struct ObjectEvent *', 'u8', 'bool8 (*)(u8)']);
    expect(declaredCallArgs(p.SetFlashTimerIntr, ARMV4T_AGBCC)?.widths).toEqual([8, 32]);
  });

  test('a parameter with no name is its whole type, a typedef name included', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef float f32; typedef f32 Mtx33[3][3]; typedef struct Vec Vec;
       extern void GXLoadNrmMtxImm3x3(const Mtx33, u32 id);
       void fn_1_91A4(Vec *, Vec *, float[5]);`,
      'c',
    );
    expect(p.GXLoadNrmMtxImm3x3?.params).toEqual(['const Mtx33', 'u32']);
    expect(p.fn_1_91A4?.params).toEqual(['struct Vec *', 'struct Vec *', 'float *']);
  });

  test("a typedef name resolves to its own type, which the name's qualifiers qualify nearest the name", () => {
    const p = prototypesFromContext(
      `typedef void (*Cb)(int); typedef unsigned char u8; typedef const u8 CU8;
       void f(const Cb c, Cb const d, const Cb *e, const CU8 k); Cb *g(int y);`,
      'c',
    );
    expect(p.f?.params).toEqual(['void (* const)(int)', 'void (* const)(int)', 'void (* const *)(int)', 'const u8']);
    expect(p.g?.returns).toBe('void (* *)(int)');
    // a qualifier inside a template argument is that argument's
    expect(prototypesFromContext('void h(TVec3<const u8 *> a);', 'c++').h?.params).toEqual(['TVec3<const u8 *>']);
  });

  // a reference is returned as an address, never through a hidden pointer
  test('a function returning a reference to a struct states no struct return', () => {
    const p = prototypesFromContext('struct S { int a; }; struct S &f(int a); typedef struct S T; T &g(int a);', 'c++');
    expect(p.f).toEqual({ params: ['int'] });
    expect(p.g).toEqual({ params: ['int'] });
  });

  test('a function-pointer parameter keeps the qualifiers of its own parameters where they are', () => {
    const p = prototypesFromContext(
      `typedef unsigned char u8; typedef unsigned int u32;
       void sndVirtualSampleSetCallback(u32 (*callback)(u8 reason, const SND_VIRTUALSAMPLE_INFO* info));`,
      'c',
    );
    expect(p.sndVirtualSampleSetCallback?.params).toEqual(['u32 (*)(u8 reason, const SND_VIRTUALSAMPLE_INFO* info)']);
  });

  // compiled, agbcc passes `void f(long long (x), int y)`'s x in r0:r1 and y in r2, and reads
  // `int (x)[3]`'s x as an `int *`
  test('a name in parentheses in a parameter is a type where the context declares one', () => {
    const c = prototypesFromContext(
      `typedef int T; typedef int I;
       void wide(long long (x), int y); int narrow(char (c)); void named(I (x));
       void arr(int (x)[3], int y); void fun(int (x)(int), int y);
       void fn(char (T)); void fns(char (T), int (int));`,
      'c',
    );
    expect(c.wide).toEqual({ returnsVoid: true });
    expect(c.narrow).toEqual({ returns: 'int' });
    expect(c.named).toEqual({ returnsVoid: true });
    // a type followed by a list or an extent would be a function returning a function or an array
    expect(c.arr?.params).toEqual(['int *', 'int']);
    expect(c.fun?.params).toEqual(['int (*)(int)', 'int']);
    expect(c.fn?.params).toEqual(['char (*)(T)']);
    expect(c.fns?.params).toEqual(['char (*)(T)', 'int (*)(int)']);
    // a C++ tag is a type name
    const cpp = prototypesFromContext('struct V { int a; }; void tagged(int (V)); void plain(int (v));', 'c++');
    expect(cpp.tagged?.params).toEqual(['int (*)(V)']);
    expect(cpp.plain).toEqual({ returnsVoid: true });
  });

  test('a declarator in parentheses, and an attribute before a second declarator, are read as C reads them', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef int (T); void f(T x); int (g)(int x);
       u32 h(u32 x) __attribute__((long_call)), k(u32 y);`,
      'c',
    );
    expect(p.f).toEqual({ returnsVoid: true, params: ['int'] });
    expect(declaredCallArgs(p.f, ARMV4T_AGBCC)?.widths).toEqual([32]);
    expect(p.g).toEqual({ returns: 'int', params: ['int'] });
    expect(p.h).toEqual({ returns: 'u32', params: ['u32'] });
    expect(p.k).toEqual({ returns: 'u32', params: ['u32'] });
  });

  test('a parameter of a qualified C++ type name is read', () => {
    const p = prototypesFromContext(
      `typedef unsigned long u32; struct JKRAramBlock; class JKRAramHeap { public: enum EAllocMode { HEAD, TAIL }; };
       inline JKRAramBlock* JKRAllocFromAram(u32 size, JKRAramHeap::EAllocMode allocMode = JKRAramHeap::HEAD) {
         return 0;
       }`,
      'c++',
    );
    expect(p.JKRAllocFromAram).toEqual({ returns: 'JKRAramBlock *', params: ['u32', 'JKRAramHeap::EAllocMode'] });
  });

  test("a type name is spelled as written, in a parameter and in a function pointer's own list alike", () => {
    const p = prototypesFromContext('void f(A :: B a, void (*cb)(A :: B), TVec3< u8 > v);', 'c++');
    expect(p.f?.params).toEqual(['A :: B', 'void (*)(A :: B)', 'TVec3< u8 >']);
  });

  test('a list holding a spelling that cannot be sized is kept, and the frontend abstains on it', () => {
    const p = prototypesFromContext(
      'typedef struct Vec { float x, y; } Vec; float len(Vec v); float sq(float x);',
      'c',
    );
    expect(p.len?.params).toEqual(['Vec']);
    expect(declaredCallArgs(p.len, PPC_MWCC)?.widths).toBeUndefined();
    expect(declaredCallArgs(p.sq, PPC_MWCC)?.widths).toBeUndefined();
  });

  test('a floating return is kept as its keyword, through a typedef too', () => {
    const p = prototypesFromContext('typedef float f32; float g(int); f32 k(void); double d(void);', 'c');
    expect(p.g).toEqual({ returns: 'float', params: ['int'] });
    expect(p.k).toEqual({ returns: 'float', params: [] });
    expect(p.d).toEqual({ returns: 'double', params: [] });
  });

  test('skips members, namespaces, templates and operators, keeps only the fixed parameters of a variadic; drops an overloaded name', () => {
    const p = prototypesFromContext(
      `class Card { public: int probe(int chan); };
       namespace zen { int helper(int); }
       template <typename T> T id(T x);
       int operator+(int a, int b);
       int printf(const char *fmt, ...);
       int ov(int); int ov(float);
       int same(int); int same(int);
       int after(int x) { return x; }
       int last(int);`,
      'c++',
    );
    expect(Object.keys(p).sort()).toEqual(['after', 'last', 'printf', 'same']);
    expect(p.printf).toEqual({ returns: 'int', variadicParams: ['const char *'] });
    expect(p.after).toEqual({ returns: 'int', params: ['int'] });
  });

  // Compatible redeclarations are one function: read as a conflict, the name would be dropped, and
  // with it the by-value and variadic refusals its entry carries — the call would take the arity
  // guess (`takeW(*(s32 *)&gW)`, `takeL(*p0, p0[1])`), and a void callee's v0 would read as its return.
  test('two declarations of one function that differ only in top-level parameter qualifiers keep the entry', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; struct W { u32 x; }; typedef const int CI;
       void takeW(const struct W w); void takeW(struct W w);
       void takeL(const long long x, ...); void takeL(long long x, ...);
       int logv(const int k, ...); int logv(int k, ...);
       int g(int *const p); int g(int *p);
       int f(CI x); int f(int x);
       int h(const char *s); int h(char *s);
       int n(int x); int n(long long x);`,
      'c',
    );
    expect(p.takeW).toMatchObject({ returnsVoid: true, params: ['struct W'], byValueParams: [0] });
    expect(p.takeL).toEqual({ returnsVoid: true, variadicParams: ['long long'] });
    expect(p.logv).toEqual({ returns: 'int', variadicParams: ['int'] });
    expect(p.g).toEqual({ returns: 'int', params: ['int *'] });
    expect(p.f).toEqual({ returns: 'int', params: ['int'] });
    // a qualifier on what a pointer points at is the parameter's type, and a different type conflicts
    expect(p.h).toBeUndefined();
    expect(p.n).toBeUndefined();
  });

  test('in C, a declaration whose parameters are not read is one with the declaration that states them', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; struct W { u32 x; };
       void takeW(); void takeW(struct W w);
       int logv(const char *fmt, ...); int logv(const char *restrict fmt, ...);
       int r(); long long r(int);`,
      'c',
    );
    expect(p.takeW).toMatchObject({ returnsVoid: true, params: ['struct W'], byValueParams: [0] });
    expect(p.logv).toEqual({ returns: 'int', variadicParams: ['const char *'] });
    // the returns disagree: a conflict
    expect(p.r).toBeUndefined();
    // in C++, `()` states no parameters, and two lists that differ are overloads
    const cpp = prototypesFromContext('struct W { int x; }; void takeW(); void takeW(struct W w);', 'c++');
    expect(cpp.takeW).toBeUndefined();
  });

  // `()` before a list is compatible with it only where the list is not variadic and its parameters
  // keep their types under the default argument promotions (C99 6.7.5.3p15); after one, it is a
  // conflict whatever the types (byvalue-args.test.ts, mwcc). agbcc, gcc2.7.2kmc and gcc2.7.2 compile
  // `void f(char); void f();` without a word and the call unprototyped, so reading it as `f(char)`
  // would trim `f(1, 2)` to `f(1)`. An enum may be narrow (`-fshort-enums`), and a name never
  // resolved may be `u8`: neither composes.
  test('in C, a `()` declaration is one with a list only where no parameter is promoted', () => {
    const p = prototypesFromContext(
      `typedef unsigned char u8; typedef int s32; typedef float F; enum E { A, B };
       typedef struct { int x; } S; struct W { int x; };
       void c(char); void c();
       void cr(); void cr(char);
       void sh(); void sh(short, char);
       void u(); void u(u8);
       void b(); void b(_Bool);
       void fl(); void fl(F);
       void e(); void e(enum E);
       void un(); void un(Unknown);
       void v(); void v(int, ...);
       void ok(); void ok(s32, double, char *, struct W, S, int[4]);
       void ov(); void ov(void);
       int rs(const char *restrict s, ...); int rs(const char *s, int n);
       int ra(const char *restrict s, int n); int ra(const char *s);
       int rk(const char *restrict s, int n); int rk(const char *s, int n);`,
      'c',
    );
    for (const name of ['c', 'cr', 'sh', 'u', 'b', 'fl', 'e', 'un', 'v', 'rs', 'ra']) {
      expect(p[name], name).toBeUndefined();
    }
    expect(p.ok).toMatchObject({ returnsVoid: true, byValueParams: [3, 4] });
    expect(p.ok?.params).toHaveLength(6);
    expect(p.ov).toEqual({ returnsVoid: true, params: [] });
    expect(p.rk).toEqual({ returns: 'int', params: ['const char *', 'int'] });
  });

  test('a parameter nothing sizes is listed where it still travels in one register', () => {
    // an enum, and an array or a function behind a typedef name, which the parameter adjusts to a
    // pointer; a struct or union is passed by value, and a name never seen states nothing
    const p = prototypesFromContext(
      `typedef float f32; typedef enum { GX_TF_I4 } GXTexFmt; typedef f32 Mtx[3][4];
       typedef struct __va_list_struct { char a; } __va_list[1]; typedef void Fn(int);
       typedef struct { unsigned char r, g, b, a; } GXColor; typedef struct B { int x; } B_t;
       void f(GXTexFmt, Mtx, __va_list, Fn, enum E, GXColor, B_t, struct B, Unknown_t, int);`,
      'c',
    );
    expect(p.f?.params).toEqual([
      'GXTexFmt',
      'Mtx',
      '__va_list',
      'Fn',
      'enum E',
      'GXColor',
      'B_t',
      'struct B',
      'Unknown_t',
      'int',
    ]);
    expect(p.f?.wordParams).toEqual([0, 1, 2, 3, 4]);
    // …and a struct or union passed by value is stated as the positive fact it is, so a name never
    // seen (`Unknown_t`) is in neither list: unsized, not a struct by inference
    expect(p.f?.byValueParams).toEqual([5, 6, 7]);
    // every reader takes the same answer: the call lowering sizes the listed words too
    const g = prototypesFromContext('typedef enum { A, B } Fmt; typedef float Mtx[3][4]; int g(Fmt, Mtx, int);', 'c');
    expect(declaredCallArgs(g.g, PPC_MWCC)?.widths).toEqual([32, 32, 32]);
  });

  test('an enum holding a value an int cannot is no word: it may take two', () => {
    const p = prototypesFromContext('enum Big { B0 = 0x100000000LL }; void f(enum Big, int);', 'c');
    expect(p.f?.wordParams).toBeUndefined();
    expect(p.f?.byValueParams).toBeUndefined();
    expect(declaredCallArgs(p.f, PPC_MWCC)).toBeUndefined();
  });

  test('in C++ an enum tag names its type bare, and that name is one word as the struct name is a copy', () => {
    const src = 'enum Fmt { FA, FB }; struct V { int x, y; }; extern "C" void hk(Fmt e, V v, int x);';
    const p = prototypesFromContext(src, 'c++');
    expect(p.hk?.params).toEqual(['Fmt', 'V', 'int']);
    expect(p.hk?.wordParams).toEqual([0]);
    expect(p.hk?.byValueParams).toEqual([1]);
    // an enum C++ cannot fit in an int stays unsized under its bare name too
    const big = prototypesFromContext('enum Big { B0 = 0x100000000LL }; extern "C" void f(Big, int);', 'c++');
    expect(big.f?.wordParams).toBeUndefined();
    expect(declaredCallArgs(big.f, PPC_MWCC)).toBeUndefined();
    // in C the bare tag names nothing: only `enum Fmt` or a typedef does
    expect(
      prototypesFromContext('enum Fmt { FA }; typedef int Fmt2; void g(enum Fmt, Fmt2);', 'c').g?.wordParams,
    ).toEqual([0]);
  });

  test('a word C++ alone reserves names a parameter or a member in C', () => {
    const src = `typedef unsigned char u8; typedef unsigned short u16;
       void named(int class, int operator, int friend, int y);
       struct S { u8 class; u8 typename; u8 mutable; u16 x; }; struct S getS(void);`;
    const c = prototypesFromContext(src, 'c');
    expect(c.named?.params).toEqual(['int', 'int', 'int', 'int']);
    expect(c.getS?.returnLayout).toEqual({
      kind: 'struct',
      members: [
        { name: 'class', type: 'u8' },
        { name: 'typename', type: 'u8' },
        { name: 'mutable', type: 'u8' },
        { name: 'x', type: 'u16' },
      ],
    });
    const cpp = prototypesFromContext(src, 'c++');
    expect(cpp.named?.params).toBeUndefined();
    expect(cpp.getS?.returnLayout).toEqual({ kind: 'struct' });
  });

  test('a literal or a comment holds no brace, and a namespace ends at its own brace', () => {
    const p = prototypesFromContext(
      `struct Prop { Prop() : name("}{") {} virtual void read(int s); };
       const char *msg = "// not a comment; int fake(int);";
       #define LONG_MACRO(x) \\
         int macroFake(int x);
       namespace std { inline float fmod(float x, float m) { return x; } }
       double fmod(double x, double y);
       int after(int v);`,
      'c++',
    );
    expect(Object.keys(p).sort()).toEqual(['after', 'fmod']);
    expect(p.fmod?.params).toEqual(['double', 'double']);
  });

  test('a struct or union returned by value is kept, with its members as the header lists them', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef unsigned short u16; typedef unsigned char u8; typedef int s32;
       struct Blob64 { u32 w[16]; };
       struct Blob64 makeblob(const void *);
       typedef struct { u32 a, b; } Pair; Pair mkpair(s32);
       typedef struct Tagged Alias; Alias mkalias(void);
       union U4 { u32 a; u16 b; }; union U4 mku(s32);
       struct BF { u32 a : 8; u32 : 4; u32 b : 0x4; }; struct BF mkbf(void);
       typedef enum { A, B } E; E mke(void);`,
      'c',
    );
    expect(p.makeblob).toEqual({
      returns: 'struct Blob64',
      returnLayout: { kind: 'struct', members: [{ name: 'w', type: 'u32', dims: [16] }] },
      params: ['const void *'],
    });
    // a typedef of a struct body spells no keyword, so the layout key is what says it
    expect(p.mkpair).toEqual({
      returns: 'Pair',
      returnLayout: {
        kind: 'struct',
        members: [
          { name: 'a', type: 'u32' },
          { name: 'b', type: 'u32' },
        ],
      },
      params: ['s32'],
    });
    // a tag with no body in the context is known to be a struct and nothing more
    expect(p.mkalias).toEqual({ returns: 'struct Tagged', returnLayout: { kind: 'struct' }, params: [] });
    expect(p.mku?.returnLayout?.kind).toBe('union');
    expect(p.mkbf?.returnLayout?.members).toEqual([
      { name: 'a', type: 'u32', bits: 8 },
      { name: '', type: 'u32', bits: 4 },
      { name: 'b', type: 'u32', bits: 4 },
    ]);
    // an enum is not an aggregate: its return stays unstated
    expect(p.mke).toEqual({ params: [] });
  });

  test('a member reads through typedefs, pointers, nested bodies and extents, or the layout abstains', () => {
    const p = prototypesFromContext(
      `typedef unsigned char u8; typedef unsigned short u16; typedef int s32;
       struct S4 { u8 a, b, c, d; };
       typedef struct { u16 x; struct S4 in; u8 *p; void (*cb)(int); s32 m[2][3]; struct Opaque *o; } Big;
       Big mkbig(void);
       struct Nest { struct { u8 a; } inner; union { s32 w; u8 b[4]; } u; }; struct Nest mknest(void);
       struct Fl { float f; }; struct Fl mkfl(void);
       typedef float f32; typedef enum { K0, K1 } Kind; enum Col { RED };
       struct En { f32 x; Kind k; enum Col c; Kind *kp; }; struct En mken(void);
       struct Flex { s32 n; u8 tail[]; }; struct Flex mkflex(void);
       struct Pad { u16 unk0; u8 unk2; u8 pad3[0x4 - 0x3]; u8 m[(2 + 1) * 2]; }; struct Pad mkpad(void);
       struct Sym { u8 x[N]; }; struct Sym mksym(void);
       struct Oct { u8 a[010]; u8 b[0]; }; struct Oct mkoct(void); struct Nine { u8 a[09]; }; struct Nine mknine(void);`,
      'c',
    );
    expect(p.mkbig?.returnLayout?.members).toEqual([
      { name: 'x', type: 'u16' },
      {
        name: 'in',
        type: {
          kind: 'struct',
          members: ['a', 'b', 'c', 'd'].map((name) => ({ name, type: 'u8' })),
        },
      },
      { name: 'p', type: 'u8 *' },
      { name: 'cb', type: 'void *' },
      { name: 'm', type: 's32', dims: [2, 3] },
      { name: 'o', type: 'struct Opaque *' },
    ]);
    expect(p.mknest?.returnLayout?.members).toEqual([
      { name: 'inner', type: { kind: 'struct', members: [{ name: 'a', type: 'u8' }] } },
      {
        name: 'u',
        type: {
          kind: 'union',
          members: [
            { name: 'w', type: 's32' },
            { name: 'b', type: 'u8', dims: [4] },
          ],
        },
      },
    ]);
    // a float member is its keyword; an extent the header does not state leaves the kind and nothing
    // else
    expect(p.mkfl?.returnLayout?.members).toEqual([{ name: 'f', type: 'float' }]);
    // an enum is spelled `enum` and its name, whether the header tags it or names it by typedef
    expect(p.mken?.returnLayout?.members).toEqual([
      { name: 'x', type: 'float' },
      { name: 'k', type: 'enum Kind' },
      { name: 'c', type: 'enum Col' },
      { name: 'kp', type: 'enum Kind *' },
    ]);
    expect(p.mkflex?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.mksym?.returnLayout).toEqual({ kind: 'struct' });
    // …where an extent written as a constant expression is its value (kleod's `struct Unk_08014184`)
    expect(p.mkpad?.returnLayout?.members).toEqual([
      { name: 'unk0', type: 'u16' },
      { name: 'unk2', type: 'u8' },
      { name: 'pad3', type: 'u8', dims: [1] },
      { name: 'm', type: 'u8', dims: [6] },
    ]);
    // a leading zero is octal, and `09` is no literal at all
    expect(p.mkoct?.returnLayout).toEqual({ kind: 'struct' });
    expect(
      prototypesFromContext('struct O { u8 a[010]; }; struct O mko(void);', 'c').mko?.returnLayout?.members,
    ).toEqual([{ name: 'a', type: 'u8', dims: [8] }]);
    expect(p.mknine?.returnLayout).toEqual({ kind: 'struct' });
  });

  test('a typedef declares every name in its list, and a pointer name is a pointer, not the struct', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef int s32;
       typedef struct R { u32 a; u32 b; } R, *RP; RP getr(s32); R byval(s32); void taker(RP, s32);
       typedef struct { u32 w[16]; } Blob, *BlobPtr; Blob mkblob(s32); BlobPtr blobp(s32);
       typedef struct { u32 v; u32 w; } *NodeP; NodeP node(s32);
       struct W { NodeP p; RP q; }; struct W getw(s32);
       typedef u32 Word, *WordP; WordP wordp(Word);`,
      'c',
    );
    expect(p.getr).toEqual({ returns: 'struct R *', params: ['s32'] });
    expect(p.byval?.returnLayout?.members).toHaveLength(2);
    expect(p.taker?.params).toEqual(['struct R *', 's32']);
    expect(p.mkblob?.returnLayout?.members).toEqual([{ name: 'w', type: 'u32', dims: [16] }]);
    expect(p.blobp).toEqual({ returns: 'Blob *', params: ['s32'] });
    // a pointer to a body with no name to spell it by is the typedef name, which sizes to nothing
    expect(p.node).toEqual({ params: ['s32'] });
    // …and a member of it is a word all the same
    expect(p.getw?.returnLayout?.members).toEqual([
      { name: 'p', type: 'void *' },
      { name: 'q', type: 'struct R *' },
    ]);
    expect(p.wordp).toEqual({ returns: 'u32 *', params: ['u32'] });
  });

  test('a qualified typedef of a body names the body, the qualifier before or after it', () => {
    const w4 = [{ name: 'w', type: 'u32', dims: [4] }];
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef int s32;
       typedef struct R { u32 w[4]; } const CR; CR mk(s32);
       typedef struct { u32 w[4]; } volatile VR, *VRP; VR mkv(s32); VRP mkvp(s32);
       typedef const struct Q { u32 w[4]; } QR; QR mkq(s32); struct Q mkq2(s32);
       typedef struct R2 { u32 w; } const R2C, *CR2P; CR2P mkp(s32);`,
      'c',
    );
    expect(p.mk).toEqual({ returns: 'CR', returnLayout: { kind: 'struct', members: w4 }, params: ['s32'] });
    expect(p.mkv?.returnLayout?.members).toEqual(w4);
    expect(p.mkvp).toEqual({ returns: 'VR *', params: ['s32'] });
    expect(p.mkq?.returnLayout?.members).toEqual(w4);
    expect(p.mkq2?.returnLayout?.members).toEqual(w4);
    // compiled, `p->w = 1` through a `CR2P p` is an assignment of a read-only member
    expect(p.mkp).toEqual({ returns: 'const struct R2 *', params: ['s32'] });
  });

  // agbcc honours `packed` and `aligned` (c-common.c:446; compiled, a packed two-member enum array is
  // 4 bytes, not 8, and `struct {u16 x;} __attribute__((aligned(8)))` is 8 and comes back in memory)
  test('an attribute on a body, a member or an enum leaves the layout unread', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef unsigned short u16; typedef int s32;
       enum __attribute__((packed)) K { KA, KB }; struct P { enum K k[2]; }; struct P mkp(s32 *);
       enum K2 { K2A } __attribute__((packed)); typedef enum K2 K2T; struct P2 { K2T k; }; struct P2 mkp2(s32);
       struct A { u16 x; } __attribute__((aligned(8))); struct A mka(s32);
       struct M { u32 a; u32 b __attribute__((aligned(8))); }; struct M mkm(s32);
       enum E { E0 }; struct PE { enum E e; }; struct PE mkpe(s32);`,
      'c',
    );
    for (const name of ['mkp', 'mkp2', 'mka', 'mkm']) {
      expect(p[name]?.returnLayout, name).toEqual({ kind: 'struct' });
    }
    expect(p.mkpe?.returnLayout?.members).toEqual([{ name: 'e', type: 'enum E' }]);
  });

  // A packed body is laid out (`packs`), so its `packed: true` must pass the prototype validator:
  // otherwise the whole entry is dropped and a call to it takes a guessed arity where it declined.
  test('a packed by-value parameter or return, at any depth, keeps its prototype', () => {
    const p = prototypesFromContext(
      `typedef unsigned char u8; typedef unsigned short u16;
       struct P2 { u8 a; u8 b; } __attribute__((packed)); void takeP2(struct P2 v); struct P2 m2(int);
       union __attribute__((packed)) U { u16 all; struct __attribute__((packed)) { u8 lo; u8 hi; } split; };
       struct H { u16 x; union U u; }; struct H mh(int); int other(int);`,
      'c',
    );
    expect(Object.keys(p).sort()).toEqual(['m2', 'mh', 'other', 'takeP2']);
    expect(p.takeP2?.byValueParams).toEqual([0]);
    expect(p.takeP2?.byValueLayouts?.[0]?.packed).toBe(true);
    expect(p.m2?.returnLayout?.packed).toBe(true);
    expect(p.m2?.params).toEqual(['int']);
    expect(validatePrototypes(p)).toEqual([]);
  });

  // agbcc reads `__attribute` as `__attribute__` (c-parse.gperf:22-23); compiled, `mkw` below
  // returns in r0, since an attribute on a variable reaches only it
  // compiled, mwcc 4.3 lays `struct { char c; AI a; }` out in 16 bytes after
  // `typedef __declspec(align(8)) int AI;`
  test('a __declspec is an attribute: a typedef that carries one leaves every layout unread', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32; typedef __declspec(align(8)) int AI; struct S { u32 a; }; struct S g(void);
       __declspec(section ".init") void init(int a); __declspec(weak) int w(int a);`,
      'c',
    );
    expect(p.g?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.init).toEqual({ returnsVoid: true, params: ['int'] });
    expect(p.w).toEqual({ returns: 'int', params: ['int'] });
  });

  test('an attribute reaches a body from its specifier, in either spelling', () => {
    const p = prototypesFromContext(
      `typedef unsigned short u16; typedef int s32;
       struct D { u16 x; } __attribute ((aligned(8))); struct D mkd(s32);
       enum __attribute ((packed)) K { KA, KB }; struct PK { enum K k[2]; }; struct PK mkpk(s32);
       struct W { s32 v; } gW __attribute__((section(".ewram"))); struct W mkw(s32);
       void nr(s32 a, s32 b) __attribute ((noreturn));`,
      'c',
    );
    expect(p.mkd?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.mkpk?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.mkw?.returnLayout?.members).toEqual([{ name: 'v', type: 's32' }]);
    expect(p.nr?.params).toEqual(['s32', 's32']);
  });

  // a typedef's attribute is applied to the type it names after layout (c-common.c:392-399,
  // 444-446, 623-624); compiled, each `struct O` below goes from 4 bytes to 8 and back through memory,
  // save the packed enum's, which goes from 8 to 4 and into r0
  test.each([
    'typedef struct R A __attribute__((aligned(8))); struct O { struct R r; };',
    'typedef struct R *RP __attribute__((aligned(8))); struct O { struct R *p; };',
    'typedef unsigned int AU __attribute__((aligned(8))); struct O { unsigned int v; };',
    'typedef __attribute__((aligned(8))) struct R A; struct O { struct R r; };',
    '__attribute__((aligned(8))) typedef struct R A; struct O { struct R r; };',
    'typedef struct Q { u16 y; } *QP __attribute__((aligned(8))); struct O { struct Q *q; };',
    'typedef struct R A __attribute__((__aligned__(8))); struct O { struct R r; };',
    'typedef enum E EA __attribute__((packed)); enum E { E0, E1 }; struct O { enum E k[2]; };',
  ])('a typedef attribute on a type it has no body for leaves every layout unread: %s', (decl) => {
    const p = prototypesFromContext(
      `typedef unsigned short u16; typedef int s32; struct R { u16 x; }; ${decl} struct O mko(s32);`,
      'c',
    );
    expect(p.mko?.returnLayout).toEqual({ kind: 'struct' });
  });

  // an attribute's own arguments may nest parentheses, spaced or not (c-parse.in:1205-1207)
  test('a declaration keeps its signature whatever parentheses its attribute nests', () => {
    const p = prototypesFromContext(
      `struct Big { int a, b, c; };
       void h(void *p) __attribute__((nonnull(1)));
       void h2(void *p) __attribute__((nonnull(1) ));
       __attribute__((section(".text"))) struct Big mkbig(int);
       __attribute__ ( (section (".text") ) ) struct Big mkbig2(int);`,
      'c',
    );
    expect(p.h?.params).toEqual(['void *']);
    expect(p.h2?.params).toEqual(['void *']);
    expect(p.mkbig?.params).toEqual(['int']);
    expect(p.mkbig2?.params).toEqual(['int']);
  });

  // compiled, `f`'s `x` takes r0:r1 and `y` r2, as `long long x` would
  test('a declaration whose attribute retypes a parameter with mode keeps its return and no params', () => {
    const p = prototypesFromContext(
      `struct Big { int a, b, c; };
       void f(int x __attribute__((mode(DI))), int y); void g(int x __attribute__ ((__mode__ (__QI__))));
       struct Big mk(int x); struct Big mk(int x __attribute__((mode(SI)))); struct Big mk(int x);
       int mode(int);`,
      'c',
    );
    expect(p.f).toEqual({ returnsVoid: true });
    expect(p.g).toEqual({ returnsVoid: true });
    expect(p.mk?.returns).toBe('struct Big');
    expect(p.mk?.params).toBeUndefined();
    expect(p.mode).toEqual({ returns: 'int', params: ['int'] });
  });

  test("a mode on a function pointer parameter's own parameter retypes nothing the function takes", () => {
    const p = prototypesFromContext(
      `typedef void (*Wide)(int x __attribute__((mode(DI))));
       void viaTypedef(Wide w, int y); void written(void (*w)(int x __attribute__((mode(DI)))), int y);`,
      'c',
    );
    expect(declaredCallArgs(p.viaTypedef, ARMV4T_AGBCC)?.widths).toEqual([32, 32]);
    expect(declaredCallArgs(p.written, ARMV4T_AGBCC)?.widths).toEqual([32, 32]);
  });

  // `mode` hands the attributes after it a shared scalar type (c-common.c:563, 996-1000); compiled,
  // `struct O { int a; }` is 8 bytes and comes back through memory
  test.each(['__attribute__((mode(SI), aligned(8)))', '__attribute__ ( ( __mode__ ( __SI__ ) , aligned ( 8 ) ) )'])(
    'an own-body typedef whose attributes start with mode leaves every layout unread: %s',
    (attr) => {
      const p = prototypesFromContext(
        `typedef struct R { int x; } A ${attr}; struct O { int a; }; struct O mko(int);`,
        'c',
      );
      expect(p.mko?.returnLayout).toEqual({ kind: 'struct' });
    },
  );

  // compiled, `struct G2 { G g; }` is 8 bytes and `struct S { s32 v; }` still 4 and in r0
  // compiled, agbcc refuses `aligned` on a parameter and ignores `packed` there, and lays
  // `struct { char c; Cb cb; }` out in 8 bytes
  test("an attribute on a function pointer's own parameter leaves its typedef, its member and layouts read", () => {
    const p = prototypesFromContext(
      `typedef unsigned short u16;
       typedef void (*Cb)(int x __attribute__((unused))); typedef void (*Wide)(int x __attribute__((mode(DI))));
       void g(Cb c, Wide w); struct S { Cb c; void (*d)(int y __attribute__((packed))); u16 x; }; struct S h(void);`,
      'c',
    );
    expect(p.g?.params).toEqual([
      'void (*)(int x __attribute__((unused)))',
      'void (*)(int x __attribute__((mode(DI))))',
    ]);
    expect(declaredCallArgs(p.g, ARMV4T_AGBCC)?.widths).toEqual([32, 32]);
    expect(p.h?.returnLayout?.members?.map((m) => m.name)).toEqual(['c', 'd', 'x']);
  });

  test('a function pointer member whose own parameter list cannot be read is still a member', () => {
    const layout = (src: string, language: 'c' | 'c++') =>
      prototypesFromContext(`typedef unsigned short u16; ${src} struct S h(void);`, language).h?.returnLayout;
    const members = {
      kind: 'struct',
      members: [
        { name: 'cb', type: 'void *' },
        { name: 'y', type: 'u16' },
      ],
    };
    expect(layout('struct S { void (*cb)(char (x)); u16 y; };', 'c')).toEqual(members);
    expect(layout('struct S { void (*cb)(int x, ); u16 y; };', 'c')).toEqual(members);
    expect(layout('struct S { void (*cb)(int class); u16 y; };', 'c++')).toEqual(members);
    // a member statement that cannot be read still leaves the layout unread
    expect(layout('struct S { void (*cb)(int); u16 y[; };', 'c')).toEqual({ kind: 'struct' });
  });

  test('an aligned typedef of its own body leaves that body unread, and no other', () => {
    const p = prototypesFromContext(
      `typedef int s32; typedef struct { s32 v; } G __attribute__((aligned(8)));
       struct G2 { G g; }; struct G2 mkg(s32); struct S { s32 v; }; struct S mks(s32);`,
      'c',
    );
    expect(p.mkg?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.mks?.returnLayout?.members).toEqual([{ name: 'v', type: 's32' }]);
  });

  // compiled, `struct SB { enum Big k; }` and `struct SC { enum C k; }` are 8 bytes, where
  // `struct SN { Neg k; }` and `struct SI { enum Int k; }` are 4
  test('an enum with a value an int cannot hold is not sized', () => {
    const p = prototypesFromContext(
      `typedef int s32;
       enum Big { B0 = 0, B1 = 0x100000000LL }; struct SB { enum Big k; }; struct SB mkb(s32);
       enum C { C0, C1 = B1 }; struct SC { enum C k; }; struct SC mkc(s32);
       typedef enum { N0 = -1, N1 = 0x80000000 } Neg; struct SN { Neg k; }; struct SN mkn(s32);
       enum Int { I0 = 0, I1 = 0x80000000 }; struct SI { enum Int k; }; struct SI mki(s32);`,
      'c',
    );
    expect(p.mkb?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.mkc?.returnLayout).toEqual({ kind: 'struct' });
    expect(p.mkn?.returnLayout?.members).toEqual([{ name: 'k', type: 'enum Neg' }]);
    expect(p.mki?.returnLayout?.members).toEqual([{ name: 'k', type: 'enum Int' }]);
  });

  // each member points at the struct itself: laying out every pointee on every path is 9^8 walks
  test('a struct whose members point back at it is laid out once per depth', () => {
    const ptrs = Array.from({ length: 8 }, (_, i) => `struct Node *p${i};`).join(' ');
    const p = prototypesFromContext(`struct Node { u32 v; ${ptrs} }; struct Node getnode(s32);`, 'c');
    expect(p.getnode?.returnLayout?.members).toHaveLength(9);
  });

  test('a struct return spelled in a way this cannot read still returns a struct', () => {
    const c = prototypesFromContext(
      'struct Blob64 { u32 w[16]; }; struct Blob64 EWRAM_FN makeblob(const void *); union U __attr mku(s32);',
      'c',
    );
    expect(c.makeblob).toEqual({ returnLayout: { kind: 'struct' }, params: ['const void *'] });
    expect(c.mku).toEqual({ returnLayout: { kind: 'union' }, params: ['s32'] });
    // …and so does one with an unknown word ahead of the type
    expect(prototypesFromContext('struct Blob64 { u32 w[16]; }; EWRAM_FN struct Blob64 mk(void);', 'c').mk).toEqual({
      returnLayout: { kind: 'struct' },
      params: [],
    });
    // C++ names a struct by its tag, and a linkage specification declares nothing about the type
    const vec = { kind: 'struct', members: ['x', 'y', 'z'].map((name) => ({ name, type: 'u32' })) };
    for (const decl of ['extern "C" Vec getv(s32 i);', 'extern "C" { Vec getv(s32 i); }']) {
      const cpp = prototypesFromContext(`struct Vec { u32 x, y, z; }; ${decl}`, 'c++');
      expect(cpp.getv).toEqual({ returns: 'Vec', returnLayout: vec, params: ['s32'] });
    }
    expect(prototypesFromContext('struct Fwd; Fwd getf(s32 i);', 'c++').getf).toEqual({
      returns: 'Fwd',
      returnLayout: { kind: 'struct' },
      params: ['s32'],
    });
    // …a definition after a forward declaration is the one laid out
    const gxc = prototypesFromContext('struct GXC; struct GXC { u8 r, g, b, a; }; GXC getc2(s32 i);', 'c++');
    expect(gxc.getc2?.returnLayout?.members).toEqual(['r', 'g', 'b', 'a'].map((name) => ({ name, type: 'u8' })));
    // …and a class, or a struct with a base, is a struct whose members this does not lay out
    for (const def of [
      'class Vec { public: u32 x, y, z; };',
      'struct Base { u32 x; }; struct Vec : Base { u32 y, z; };',
    ]) {
      expect(prototypesFromContext(`${def} extern "C" Vec getv(s32 i);`, 'c++').getv).toEqual({
        returns: 'Vec',
        returnLayout: { kind: 'struct' },
        params: ['s32'],
      });
    }
  });

  test('an unknown word ahead of the type leaves the parameters read, and states no return', () => {
    const p = prototypesFromContext(
      `typedef unsigned int u32;
       NAKED void naked(int x); UNUSED static void unused(int x); EWRAM_FN NAKED void two(int x);
       ARM_FUNC unsigned int words(u32 a, u32 b); void inparam(MACRO int x, int y);`,
      'c',
    );
    expect(p.naked).toEqual({ params: ['int'] });
    expect(p.unused).toEqual({ params: ['int'] });
    expect(p.two).toEqual({ params: ['int'] });
    expect(p.words).toEqual({ params: ['u32', 'u32'] });
    expect(p.inparam).toEqual({ returnsVoid: true, params: ['MACRO int', 'int'] });
  });

  test('C++ default arguments and comments do not reach a spelling', () => {
    const p = prototypesFromContext('/* a */ int f(int a = 3, /* b */ int b = 4); // c', 'c++');
    expect(p.f).toEqual({ returns: 'int', params: ['int', 'int'] });
  });
});

// The struct return is what says argument 0 may be a hidden pointer; a source that states the
// parameters better must not take it away with the rest of the entry.
describe('a context struct return under a stated or mapped signature', () => {
  const ctx = prototypesFromContext(
    'enum E { E0, E1 }; struct Blob64 { u32 w[16]; }; struct Blob64 makeblob(const void *); struct Blob64 mke(enum E e);',
    'c',
  );
  const blob = { returns: 'struct Blob64', returnLayout: ctx.makeblob!.returnLayout };

  test('a stated entry that states only the arity keeps it', () => {
    const p = withContextPrototypes({ makeblob: { params: ['const void *'] } }, ctx, 'f', undefined, ARMV4T_AGBCC);
    expect(p.makeblob).toEqual({ params: ['const void *'], ...blob });
    // …and one that states a return of its own is taken whole
    const own = withContextPrototypes({ makeblob: { params: 1, returns: 's32' } }, ctx, 'f', undefined, ARMV4T_AGBCC);
    expect(own.makeblob).toEqual({ params: 1, returns: 's32' });
    const none = withContextPrototypes(
      { makeblob: { params: 1, returnsVoid: true } },
      ctx,
      'f',
      undefined,
      ARMV4T_AGBCC,
    );
    expect(none.makeblob).toEqual({ params: 1, returnsVoid: true });
  });

  // `returnsVoid: false` states nothing a reader acts on, and it is how a manifest spells a callee
  // it knows only the parameters of
  test('a stated entry that says only that the return is not void keeps it', () => {
    const p = withContextPrototypes(
      { makeblob: { params: ['const void *'], returnsVoid: false } },
      ctx,
      'f',
      undefined,
      ARMV4T_AGBCC,
    );
    expect(p.makeblob).toEqual({ params: ['const void *'], returnsVoid: false, ...blob });
  });

  test('an entry the symbol map sizes better keeps it', () => {
    const symbols = new Map([
      [
        0x1000,
        [
          {
            name: 'mke',
            kind: 'code' as const,
            signature: { returns: { size: 64, signed: null }, params: [{ size: 4, signed: null }] },
          },
        ],
      ],
    ]);
    expect(withContextPrototypes(undefined, ctx, 'f', symbols, ARMV4T_AGBCC).mke).toEqual({ params: ['s32'], ...blob });
  });
});

// An entry whose parameters the map sizes better yields them, and keeps the return it states: the
// map derives no `returns`, so dropping the entry whole leaves a pointer-returning call undeclared,
// and a frame address handed to it reads as a possible hidden struct-return pointer.
// pokeemerald's ConvertIntToDecimalStringN is the shape: an enum parameter nothing here can size.
describe('a context register return under a mapped signature', () => {
  const ctx = prototypesFromContext(
    'typedef unsigned char u8; typedef signed int s32; enum Mode { M0, M1 };' +
      ' u8 *conv(u8 *dest, s32 value, enum Mode mode, u8 n); int count(enum Mode m);' +
      ' int nar(enum Mode m); void put(enum Mode m); u8 *gone(enum Mode m);',
    'c',
  );
  const word = (pointer?: boolean) => ({ size: 4, signed: pointer ? null : true, ...(pointer ? { pointer } : {}) });
  const symbols = new Map([
    [
      0x1000,
      [
        {
          name: 'conv',
          kind: 'code' as const,
          signature: {
            returns: word(true),
            params: [word(true), word(), { size: 4, signed: null }, { size: 1, signed: false }],
          },
        },
      ],
    ],
    [0x1100, [{ name: 'count', kind: 'code' as const, signature: { returns: word(), params: [word()] } }]],
    // the definition's DWARF says one byte where the header says a word
    [
      0x1200,
      [{ name: 'nar', kind: 'code' as const, signature: { returns: { size: 1, signed: false }, params: [word()] } }],
    ],
    [0x1300, [{ name: 'put', kind: 'code' as const, signature: { returns: null, params: [word()] } }]],
    // the definition's DWARF says void where the header says a pointer
    [0x1400, [{ name: 'gone', kind: 'code' as const, signature: { returns: null, params: [word()] } }]],
  ]);
  const merged = withContextPrototypes(undefined, ctx, 'f', symbols, ARMV4T_AGBCC);

  test('a pointer return is kept over the parameters the map sizes', () => {
    // the source question is asked of the spellings, which leave the enum unsized; the context's
    // own reading of it (`wordParams`) sizes it for a lowering, and does not outrank the map
    expect(declaredCallArgs({ params: ctx.conv!.params }, ARMV4T_AGBCC)).toBeUndefined();
    expect(declaredCallArgs(ctx.conv!, ARMV4T_AGBCC)?.widths).toEqual([32, 32, 32, 8]);
    expect(merged.conv).toEqual({ params: ['void *', 's32', 's32', 'u8'], returns: 'u8 *' });
    expect(merged.count).toEqual({ params: ['s32'], returns: 'int' });
  });

  test('a return the map contradicts is not kept', () => {
    // a width the definition disagrees with, and a value the definition calls void
    expect(ctx.nar).toEqual({ params: ['enum Mode'], returns: 'int', wordParams: [0] });
    expect(merged.nar).toBeUndefined();
    expect(merged.gone).toBeUndefined();
  });

  test("a void return is the map's to state", () => {
    expect(merged.put).toBeUndefined();
  });

  // the map's DWARF parameters leave a `...` out (gba-kit reads DW_TAG_formal_parameter only), so a
  // variadic entry's return under them would lower `pr(buf, s, a, b)` as `pr(buf, s)`; a K&R entry
  // states its parameters no better
  test('a return is kept only under as many parameters as the context states', () => {
    const odd = prototypesFromContext(
      'enum Mode { M0, M1 }; int pr(char *buf, const char *fmt, ...); int kr(); int two(enum Mode m, int n);',
      'c',
    );
    expect(odd.pr).toEqual({ returns: 'int', variadicParams: ['char *', 'const char *'] });
    expect(odd.kr).toEqual({ returns: 'int' });
    const ptr = { size: 4, signed: null, pointer: true };
    const sigs = new Map([
      [0x2000, [{ name: 'pr', kind: 'code' as const, signature: { returns: word(), params: [ptr, ptr] } }]],
      [0x2100, [{ name: 'kr', kind: 'code' as const, signature: { returns: word(), params: [word()] } }]],
      [0x2200, [{ name: 'two', kind: 'code' as const, signature: { returns: word(), params: [word()] } }]],
    ]);
    const m = withContextPrototypes(undefined, odd, 'f', sigs, ARMV4T_AGBCC);
    expect(m.pr).toBeUndefined();
    expect(m.kr).toBeUndefined();
    expect(m.two).toBeUndefined();
  });

  // a floating return says nothing of a hidden pointer the map's word does not, and on a target
  // with an FPU call-plan refuses every call to a name declared to return one
  test('a floating return is not kept', () => {
    const fl = prototypesFromContext('enum Mode { M0, M1 }; float g(enum Mode m); double d(enum Mode m);', 'c');
    const sigs = new Map([
      [0x3000, [{ name: 'g', kind: 'code' as const, signature: { returns: word(), params: [word()] } }]],
      [
        0x3100,
        [{ name: 'd', kind: 'code' as const, signature: { returns: { size: 8, signed: true }, params: [word()] } }],
      ],
    ]);
    const m = withContextPrototypes(undefined, fl, 'f', sigs, MIPS_IDO);
    expect(m.g).toBeUndefined();
    expect(m.d).toBeUndefined();
    // …nor under a stated entry, where no map width is there to disagree with it
    expect(withContextPrototypes({ g: { params: 1 } }, fl, 'f', undefined, MIPS_IDO).g).toEqual({ params: 1 });
  });

  // a --proto or manifest entry that states only the parameters meets the same rule
  test('a stated entry that says nothing of the return keeps it under as many parameters', () => {
    const arity = withContextPrototypes({ conv: { params: 4 } }, ctx, 'f', symbols, ARMV4T_AGBCC);
    expect(arity.conv).toEqual({ params: 4, returns: 'u8 *' });
    const notVoid = withContextPrototypes(
      { conv: { params: ['u8 *', 's32', 's32', 'u8'], returnsVoid: false } },
      ctx,
      'f',
      undefined,
      ARMV4T_AGBCC,
    );
    expect(notVoid.conv).toEqual({ params: ['u8 *', 's32', 's32', 'u8'], returnsVoid: false, returns: 'u8 *' });
    expect(withContextPrototypes({ conv: { params: 3 } }, ctx, 'f', symbols, ARMV4T_AGBCC).conv).toEqual({
      params: 3,
    });
    // an entry with no `params` states no arity, so it keeps no register return
    expect(withContextPrototypes({ conv: { returnsVoid: false } }, ctx, 'f', symbols, ARMV4T_AGBCC).conv).toEqual({
      returnsVoid: false,
    });
    // a COUNT states registers, but is compared with the header's parameters: under a 64-bit
    // parameter the right register count (4) keeps no return, and a parameter count (3) keeps it
    const wide = prototypesFromContext(
      'typedef unsigned char u8; typedef long long s64; enum E { A }; u8 *wconv(u8 *, s64, enum E);',
      'c',
    );
    expect(withContextPrototypes({ wconv: { params: 4 } }, wide, 'f', undefined, ARMV4T_AGBCC).wconv).toEqual({
      params: 4,
    });
    expect(withContextPrototypes({ wconv: { params: 3 } }, wide, 'f', undefined, ARMV4T_AGBCC).wconv).toEqual({
      params: 3,
      returns: 'u8 *',
    });
    const va = prototypesFromContext('int pr(char *buf, const char *fmt, ...);', 'c');
    expect(withContextPrototypes({ pr: { params: 2 } }, va, 'f', undefined, ARMV4T_AGBCC).pr).toEqual({ params: 2 });
  });

  // agbcc -O2 of `void f(s32 w, s32 i, s32 m) { u8 buf[16]; u8 *p = conv(buf, i, 1, 3); *p++ = 0xBA;
  // conv(p, m, 1, 3); print(w, 1, buf, center(1, buf, 56)); }`, the shape of pokeemerald's
  // DrawListIndexNumber: the frame buffer is argument 0 of a call whose result is used
  const HANDED = [
    'f:',
    'push\t{r4, r5, lr}',
    'add\tsp, sp, #-0x10',
    'add\tr4, r0, #0',
    'add\tr5, r2, #0',
    'mov\tr0, sp',
    'mov\tr2, #0x1',
    'mov\tr3, #0x3',
    'bl\tconv',
    'mov\tr1, #0xba',
    'strb\tr1, [r0]',
    'add\tr0, r0, #0x1',
    'add\tr1, r5, #0',
    'mov\tr2, #0x1',
    'mov\tr3, #0x3',
    'bl\tconv',
    'lsl\tr4, r4, #0x18',
    'lsr\tr4, r4, #0x18',
    'mov\tr0, #0x1',
    'mov\tr1, sp',
    'mov\tr2, #0x38',
    'bl\tcenter',
    'add\tr3, r0, #0',
    'lsl\tr3, r3, #0x18',
    'lsr\tr3, r3, #0x18',
    'add\tr0, r4, #0',
    'mov\tr1, #0x1',
    'mov\tr2, sp',
    'bl\tprint',
    'add\tsp, sp, #0x10',
    'pop\t{r4, r5}',
    'pop\t{r0}',
    'bx\tr0',
  ].join('\n\t');
  const others = prototypesFromContext(
    'typedef unsigned char u8; int center(int f, const u8 *s, int w); void print(u8 a, u8 b, const u8 *s, u8 x);',
    'c',
  );

  test("a frame buffer handed to the kept return's callee lifts with every store and argument", () => {
    const lifted = decompile('f', `${HANDED}\n`, ARMV4T_AGBCC, { prototypes: { ...merged, ...others } }).source;
    expect(lifted).toContain('u8 sp0[16];');
    expect(lifted).toContain('v0 = conv(sp0, a1, 1, 3);');
    expect(lifted).toContain('*v0 = 186;');
    expect(lifted).toContain('conv(v0 + 1, a2, 1, 3);');
    expect(lifted).toContain('print((u8)a0, 1, sp0, (u8)center(1, sp0, 56));');
    // …and without the return, nothing says `conv` is not handed a hidden struct-return pointer
    expect(() =>
      decompile('f', `${HANDED}\n`, ARMV4T_AGBCC, {
        prototypes: { ...merged, ...others, conv: { params: merged.conv!.params! } },
      }),
    ).toThrow(/`conv` takes it at argument 0 and nothing says what that callee returns/);
    // …and a stated entry that gives only the arity lifts it the same
    const stated = withContextPrototypes({ conv: { params: 4 } }, ctx, 'f', undefined, ARMV4T_AGBCC);
    expect(decompile('f', `${HANDED}\n`, ARMV4T_AGBCC, { prototypes: { ...stated, ...others } }).source).toContain(
      'v0 = conv(sp0, a1, 1, 3);',
    );
  });
});

describe('declaredWidth', () => {
  test('a function pointer is register-wide', () => {
    expect(declaredWidth('void (*)(s32 channel, s32 result)')).toBe(32);
    expect(declaredWidth('int (*)(void)')).toBe(32);
  });
});

// The storage each declared object that is no aggregate and no function occupies
// (`ContextGlobals.storage`): read through its typedef chain, a type the context cannot read kept
// as `unread`.
describe('the declared storage of a context object', () => {
  const storage = (src: string) => Object.fromEntries(globalsFromContext(src, 'c').storage);
  const int = (bytes: number, signed: boolean | 'char' | undefined) => ({ kind: 'integer', bytes, signed });
  test('integers, through their typedefs', () => {
    expect(
      storage(
        'typedef signed char s8; typedef unsigned short u16; typedef int BOOL; typedef BOOL Flag;\n' +
          'extern s8 gA; extern u16 gB; extern s32 gC; extern Flag gD; extern volatile unsigned char gE;',
      ),
    ).toEqual({ gA: int(1, true), gB: int(2, false), gC: int(4, true), gD: int(4, true), gE: int(1, false) });
  });
  test("a pointer is four bytes whose sign nothing reads, and a plain char's sign is the compiler's", () => {
    expect(storage('extern u8 *gP; extern void (*gF)(void); extern char gK;')).toEqual({
      gP: int(4, undefined),
      gF: int(4, undefined),
      gK: int(1, 'char'),
    });
  });
  test("C89's implicit int: a storage class and no type", () => {
    expect(storage('extern gN; static volatile gV; typedef int T; extern T;')).toEqual({
      gN: int(4, true),
      gV: int(4, true),
    });
    expect(globalsFromContext('extern volatile gV;', 'c').volatiles).toEqual(new Set(['gV']));
  });
  test('an enum is sized by the target unless packed or wider than an int; a float is a float', () => {
    expect(
      storage(
        'enum E { A, B }; typedef enum E Et; typedef enum { C } F; enum __attribute__((packed)) P { D };\n' +
          'typedef float f32;\nextern enum E gE; extern Et gT; extern F gF; extern enum P gP; extern f32 gG; extern double gD;',
      ),
    ).toEqual({
      gE: { kind: 'enum', unsized: false },
      gT: { kind: 'enum', unsized: false },
      gF: { kind: 'enum', unsized: false },
      gP: { kind: 'enum', unsized: true },
      gG: { kind: 'float', bytes: 4 },
      gD: { kind: 'float', bytes: 8 },
    });
  });
  test('a type the context cannot read is unread; an aggregate and a function have no entry', () => {
    expect(
      storage(
        'struct S { int a; }; typedef int W __attribute__((mode(HI)));\n' +
          'extern struct S gS; extern W gW; extern int gArr[4]; extern Unknown gU; extern long double gL; int fn(int);',
      ),
    ).toEqual({ gW: { kind: 'unread' }, gU: { kind: 'unread' }, gL: { kind: 'unread' } });
  });
  test('a pointer behind an attributed typedef is a pointer; a C++ reference is a reference', () => {
    expect(
      storage(
        'typedef unsigned char *P8 __attribute__((aligned(4))); typedef P8 P8b;\n' +
          'typedef int A32 __attribute__((aligned(4)));\nextern P8 gP; extern P8b gQ; extern A32 gA;',
      ),
    ).toEqual({ gP: int(4, undefined), gQ: int(4, undefined), gA: { kind: 'unread' } });
    const cxx = Object.fromEntries(
      globalsFromContext('struct S { int a; }; typedef int &IR;\nextern int &gR; extern S &gS; extern IR gT;', 'c++')
        .storage,
    );
    expect(cxx).toEqual({ gR: { kind: 'reference' }, gS: { kind: 'reference' }, gT: { kind: 'reference' } });
  });
});

// The context's own entry for the function being lifted (`ownContextEntry`): handed over where it is
// a typed list every parameter of which a bound can lay out, or where it returns a struct by value,
// and abstaining on every other shape, one case each.
describe("the context's own entry", () => {
  const own = (decl: string, name = 'f', language: 'c' | 'c++' = 'c') =>
    ownContextEntry(prototypesFromContext(`struct S { int a, b, c; };\n${decl}`, language), name);

  test('a typed list is handed over whole', () => {
    expect(own('int f(short, int);')).toEqual({ params: ['short', 'int'], returns: 'int' });
    expect(own('void f(void);')).toEqual({ params: [], returnsVoid: true });
    expect(own('void f(long long, double, float);')?.params).toEqual(['long long', 'double', 'float']);
  });

  test('no entry, and an entry the context dropped as a conflict, abstain', () => {
    expect(own('int g(int);')).toBeUndefined();
    expect(own('int f(int);\nint f(int, int);')).toBeUndefined();
  });

  test('a variadic declaration abstains', () => {
    expect(own('int f(int, ...);')).toBeUndefined();
  });

  test('`()` abstains', () => {
    expect(own('int f();')).toBeUndefined();
  });

  test('a struct passed by value abstains, and so does a spelling nothing sizes', () => {
    expect(own('int f(int, struct S);')).toBeUndefined();
    expect(own('int f(int, Unknown);')).toBeUndefined();
  });

  // the return comes first, ahead of whatever the parameters say, and the bound lays none of these
  // out (`ownArgumentWordsOn`), so it reads the return alone
  test('an entry returning a struct by value is handed over whatever its parameters', () => {
    for (const decl of [
      'struct S f(int, ...);',
      'struct S f();',
      'struct S f(int, struct S);',
      'struct S f(Unknown);',
    ]) {
      expect(own(decl)?.returns).toBe('struct S');
    }
    expect(own('struct S *f(int, ...);')).toBeUndefined();
    const ctx = prototypesFromContext('struct S { int a; int b; int c; };\nstruct S f__Fi(int);', 'c');
    expect(ownContextEntry(ctx, 'f__Fi')).toBeUndefined();
  });

  test('a mangled symbol or a member function abstains', () => {
    const ctx = prototypesFromContext('int f__Fi(int);\nint get__3Fooi(int);', 'c');
    expect(ownContextEntry(ctx, 'f__Fi')).toBeUndefined();
    expect(ownContextEntry(ctx, 'get__3Fooi')).toBeUndefined();
  });

  test('a bare count abstains', () => {
    expect(ownContextEntry({ f: { params: 2 } }, 'f')).toBeUndefined();
  });
});

// The mark a table carries the own context entry under (`withOwnContextMark`), and the split every
// entry path reads it back with (`splitOwnContext`): never a stated entry, and nothing else reads it.
describe("the own context entry's mark", () => {
  const ctx = prototypesFromContext('int f(short, int);\nint g(int);', 'c');

  test('is carried where nothing states the function, and read back out of the table', () => {
    const marked = withOwnContextMark({ g: { params: 1 } }, 'f', ctx);
    expect(marked).toEqual({ g: { params: 1 }, f: { params: ['short', 'int'], returns: 'int', fromContext: true } });
    expect(splitOwnContext(marked, 'f')).toEqual({
      prototypes: { g: { params: 1 } },
      ownContextProto: { params: ['short', 'int'], returns: 'int' },
    });
  });

  test('a stated entry wins, and is left in the table as it is', () => {
    const stated = { f: { params: ['int'], returns: 'int' } };
    expect(withOwnContextMark(stated, 'f', ctx)).toBe(stated);
    expect(splitOwnContext(stated, 'f')).toEqual({ prototypes: stated, ownContextProto: undefined });
    // `fromContext: false` is a stated entry
    const unmarked = { f: { params: ['int'], fromContext: false } };
    expect(splitOwnContext(unmarked, 'f').prototypes).toBe(unmarked);
  });

  test('a marked entry the bound cannot lay out is taken out and bounds nothing', () => {
    expect(splitOwnContext({ f: { variadicParams: ['int'], fromContext: true } }, 'f')).toEqual({
      prototypes: {},
      ownContextProto: undefined,
    });
  });

  test("an entry handed over beside the table wins over the table's mark", () => {
    const given = { params: ['int'], returns: 'int' };
    expect(splitOwnContext(withOwnContextMark(undefined, 'f', ctx), 'f', given).ownContextProto).toBe(given);
  });
});

// The names a declaration gives its parameters (`FnProto.paramNames`): read only where asked for,
// carried on the own entry whichever path states it, never on a callee's, and handed to the printer
// (`ownParamNames`) only where each declared parameter is the one argument word the lift numbers.
describe("the declaration's parameter names", () => {
  const named = (decl: string, language: 'c' | 'c++' = 'c') =>
    prototypesFromContext(`struct S { int a, b, c; };\n${decl}`, language, { names: true });

  test('are read only where asked for, and only where every parameter is named, no two alike', () => {
    expect(prototypesFromContext('s16 F(u8 s, s16 x, s16 y);', 'c').F).toEqual({
      params: ['u8', 's16', 's16'],
      returns: 's16',
    });
    expect(named('s16 F(u8 s, s16 x, s16 y);').F?.paramNames).toEqual(['s', 'x', 'y']);
    expect(named('s16 F(u8, s16 x);').F?.paramNames).toBeUndefined();
    expect(named('void F(void);').F?.paramNames).toBeUndefined();
    expect(named('void F();').F?.paramNames).toBeUndefined();
    expect(named('void F(int a, ...);').F?.paramNames).toBeUndefined();
  });

  test('two declarations that name a parameter differently are one function, and the later names it', () => {
    expect(named('int F(int a);\nint F(int b);').F).toEqual({ params: ['int'], returns: 'int', paramNames: ['b'] });
  });

  test('a callee carries none into the table a lift reads', () => {
    const ctx = named('int f(short s, int n);\nint g(int k);');
    const table = withContextPrototypes(undefined, ctx, 'f', undefined, ARMV4T_AGBCC);
    expect(table).toEqual({ g: { params: ['int'], returns: 'int' } });
  });

  test('ride on the own entry, marked or stated', () => {
    const ctx = named('int f(short s, int n);\nint g(int k);');
    const marked = withOwnParamNames(withOwnContextMark(undefined, 'f', ctx), 'f', ctx, ARMV4T_AGBCC);
    expect(marked?.f).toEqual({ params: ['short', 'int'], returns: 'int', paramNames: ['s', 'n'], fromContext: true });
    expect(splitOwnContext(marked, 'f').ownContextProto?.paramNames).toEqual(['s', 'n']);
    // a manifest or `--proto` that restates the types still prints the header's names
    expect(withOwnParamNames({ f: { params: ['s16', 's32'] } }, 'f', ctx, ARMV4T_AGBCC)).toEqual({
      f: { params: ['s16', 's32'], paramNames: ['s', 'n'] },
    });
    // …but not over a list of another length, a count, or names it already states
    const three = { f: { params: ['s32', 's32', 's32'] } };
    expect(withOwnParamNames(three, 'f', ctx, ARMV4T_AGBCC)).toBe(three);
    const count = { f: { params: 2 } };
    expect(withOwnParamNames(count, 'f', ctx, ARMV4T_AGBCC)).toBe(count);
    const own = { f: { params: ['s32', 's32'], paramNames: ['p', 'q'] } };
    expect(withOwnParamNames(own, 'f', ctx, ARMV4T_AGBCC)).toBe(own);
    expect(withOwnParamNames(undefined, 'f', ctx, ARMV4T_AGBCC)).toBeUndefined();
  });

  test('ride on a stated list only where every position is in the same register file as the declaration', () => {
    const ctx = named('float fi(float x, int n);\nfloat gi(int b, float x, int a);');
    // the stated list interleaves the files otherwise: `x` would label r3 and `n` f1
    const swapped = { fi: { params: ['s32', 'float'], returns: 'float' } };
    expect(withOwnParamNames(swapped, 'fi', ctx, PPC_MWCC)).toBe(swapped);
    const three = { gi: { params: ['s32', 's32', 'float'], returns: 'float' } };
    expect(withOwnParamNames(three, 'gi', ctx, PPC_MWCC)).toBe(three);
    // the declared interleaving, restated in other integer spellings, takes the names
    expect(withOwnParamNames({ fi: { params: ['float', 's32'] } }, 'fi', ctx, PPC_MWCC)).toEqual({
      fi: { params: ['float', 's32'], paramNames: ['x', 'n'] },
    });
  });

  test('a stated list that interleaves the files otherwise prints no header name on the wrong register', () => {
    const ctx = named('float fi(float x, int n);');
    const asm = '00000000 <fi>:\n   0:\tcmpwi   r3,0\n   4:\tbnelr\n   8:\tfneg    f1,f1\n   c:\tblr\n';
    const stated = withOwnParamNames({ fi: { params: ['s32', 'float'], returns: 'float' } }, 'fi', ctx, PPC_MWCC);
    const { source } = decompile('fi', asm, PPC_MWCC, { prototypes: stated });
    expect(source).toContain('float fi(s32 a0, float a1)');
  });

  // kleod's EepromTimerIntr, declared `void EepromTimerIntr(void);` and restated by `--proto '{"EepromTimerIntr":{}}'`
  test("the context's void rides on a stated own entry that does not say so itself", () => {
    const ctx = named('void f(void);\nint g(void);');
    expect(withOwnDeclaredVoid({ f: {} }, 'f', ctx)).toEqual({ f: { declaredVoid: true } });
    expect(withOwnDeclaredVoid({ f: { params: [] } }, 'f', ctx)).toEqual({ f: { params: [], declaredVoid: true } });
    // …never on an entry that says void itself, a marked entry, a non-void declaration, or no entry
    const stated = { f: { returnsVoid: true } };
    expect(withOwnDeclaredVoid(stated, 'f', ctx)).toBe(stated);
    const marked = withOwnContextMark(undefined, 'f', ctx);
    expect(withOwnDeclaredVoid(marked, 'f', ctx)).toBe(marked);
    const value = { g: {} };
    expect(withOwnDeclaredVoid(value, 'g', ctx)).toBe(value);
    expect(withOwnDeclaredVoid(undefined, 'f', ctx)).toBeUndefined();
  });

  test('ride on a stated own entry that states nothing of its parameters, where the declaration pairs', () => {
    // pokeemerald's StopScript: the manifest states `{ "returnsVoid": true }` and the header names `ctx`
    const ctx = named('void f(struct S *ctx, int n);\nvoid g(long long w, int n);\nvoid h(int a, ...);');
    expect(withOwnParamNames({ f: { returnsVoid: true } }, 'f', ctx, ARMV4T_AGBCC)).toEqual({
      f: { returnsVoid: true, paramNames: ['ctx', 'n'] },
    });
    expect(ownParamNames({ f: { returnsVoid: true, paramNames: ['ctx', 'n'] } }, 'f', ARMV4T_AGBCC)).toEqual([
      'ctx',
      'n',
    ]);
    // …never where the declaration's own list does not pair one word per parameter
    const pair = { g: { returnsVoid: true } };
    expect(withOwnParamNames(pair, 'g', ctx, ARMV4T_AGBCC)).toBe(pair);
    const variadic = { h: { returnsVoid: true } };
    expect(withOwnParamNames(variadic, 'h', ctx, ARMV4T_AGBCC)).toBe(variadic);
    // …nor over an entry that states something of its parameters without a list
    const words = { f: { returnsVoid: true, wordParams: [0] } };
    expect(withOwnParamNames(words, 'f', ctx, ARMV4T_AGBCC)).toBe(words);
    expect(validatePrototypes({ f: { returnsVoid: true, paramNames: ['ctx', 'n'] } })).toEqual([]);
  });

  // the return the printer spells as declared (l3/names.ts `declaredReturnSpelling`): the stated
  // entry's, else the context's own, as the frontend picks the entry
  test("the own declaration's return type", () => {
    expect(ownReturnType({}, 'f', { returns: 'int', params: ['float'] })).toBe('int');
    expect(ownReturnType({ f: { returns: 'long' } }, 'f', { returns: 'int' })).toBe('long');
    expect(ownReturnType({ f: { params: 1 } }, 'f', { returns: 'int' })).toBe('int');
    expect(ownReturnType({}, 'f')).toBeUndefined();
  });

  test('are handed to the printer only where each parameter is one argument word', () => {
    const names = (decl: string, own = 'f', target = ARMV4T_AGBCC) => ownParamNames(named(decl), own, target);
    expect(names('void f(u8 s, s16 *p, int n);')).toEqual(['s', 'p', 'n']);
    // a register pair, an FPU register and a by-value struct each move every later parameter
    expect(names('void f(long long w, int n);')).toBeUndefined();
    expect(names('void f(float x, int n);')).toBeUndefined();
    // …save a float where the files count independently, which the lift orders by this declaration
    expect(names('void f(float x, int n);', 'f', PPC_MWCC)).toEqual(['x', 'n']);
    expect(ownParamTypes(named('void f(float x, int n);'), 'f', PPC_MWCC)).toEqual(['float', 'int']);
    expect(ownParamTypes(named('void f(float x, int n);'), 'f', ARMV4T_AGBCC)).toBeUndefined();
    expect(ownParamTypes(named('void f(long long w, float x);'), 'f', PPC_MWCC)).toBeUndefined();
    expect(names('void f(struct S s, int n);')).toBeUndefined();
    expect(names('void f(Unknown u, int n);')).toBeUndefined();
    // a struct returned through memory takes argument 0 for its hidden pointer, and one whose size
    // nothing states may…
    expect(names('struct S f(int n);')).toBeUndefined();
    expect(names('struct U f(int n);')).toBeUndefined();
    expect(names('struct W { int a; };\nstruct W f(int n);', 'f', MIPS_IDO)).toBeUndefined();
    // …where one handed back in registers takes none (agbcc's one-word struct in r0)
    expect(names('struct W { int a; };\nstruct W f(unsigned short x, unsigned char y);')).toEqual(['x', 'y']);
    expect(names('struct P { int a, b; };\nstruct P f(int n);', 'f', PPC_MWCC)).toEqual(['n']);
    // a receiver no declaration lists
    expect(ownParamNames(named('int get__3Fooi(int n);'), 'get__3Fooi', ARMV4T_AGBCC)).toBeUndefined();
    // the entry beside the table, where the table states none
    expect(ownParamNames({}, 'f', ARMV4T_AGBCC, { params: ['s32'], paramNames: ['n'] })).toEqual(['n']);
    // …and where the table's entry names none (one the symbol map supplied)
    expect(
      ownParamNames({ f: { params: ['s32'] } }, 'f', ARMV4T_AGBCC, { params: ['s32'], paramNames: ['n'] }),
    ).toEqual(['n']);
    expect(ownParamNames({ f: { params: ['s32'] } }, 'f', ARMV4T_AGBCC)).toBeUndefined();
  });

  test('are a valid key of a hand-written table only as distinct identifiers, one per stated param', () => {
    expect(validatePrototypes({ f: { params: ['s32'], paramNames: ['n'] } })).toEqual([]);
    for (const bad of [
      { params: ['s32'], paramNames: ['n', 'm'] },
      { params: 1, paramNames: ['n'] },
      { params: ['s32', 's32'], paramNames: ['n', 'n'] },
      { params: ['s32'], paramNames: ['1n'] },
      { params: ['s32'], paramNames: 'n' },
    ]) {
      expect(validatePrototypes({ f: bad }), JSON.stringify(bad)).toHaveLength(1);
    }
  });
});

// A C++ function's own declaration, found by the symbol CodeWarrior gives it (`cppOwnPrototypes`):
// the symbol spells the scopes, the name, a member's own qualifiers and every parameter type, so an
// overload or a same-named member of another class is never the one found.
describe('a C++ function found by its mangled symbol', () => {
  const ZEN = `
    typedef float f32;
    typedef f32 Mtx[3][4];
    typedef unsigned long u32;
    class Graphics;
    struct G { int x; };
    namespace zen {
      struct G { int y; };
      class particleGenerator {
      public:
        void RotAxisX(Mtx &, f32 &, f32 &);
        void forceFinish();
        void forceFinish(int, G *);
        void forceFinish(int, Graphics *);
        static u32 count(const f32 &);
        f32 getScale() const;
        void take(G);
        friend class Graphics;
      };
    }
    class Matrix4f { public: void multiply(Matrix4f &); };
    class Quat { public: void multiply(Quat &); };
    void freeFn(int, Graphics &);
    extern "C" { void cFn(int); }
  `;
  const table = cppOwnPrototypes(ZEN, 'c++');

  test('a non-static member over typedef references takes `this`', () => {
    expect(table['RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf']).toEqual({
      returnsVoid: true,
      params: ['Mtx &', 'f32 &', 'f32 &'],
      wordParams: [0, 1, 2],
      memberThis: true,
    });
  });

  test('an overload pair: each list finds its own declaration, and only it', () => {
    expect(table['forceFinish__Q23zen17particleGeneratorFv']).toEqual({
      returnsVoid: true,
      params: [],
      memberThis: true,
    });
    expect(table['forceFinish__Q23zen17particleGeneratorFiP8Graphics']).toEqual({
      returnsVoid: true,
      params: ['int', 'Graphics *'],
      memberThis: true,
    });
    // `G` inside zen is zen::G, which the top level the entry is read at names ::G: no key, rather
    // than an entry its own key disproves, and never ::G's
    expect(table['forceFinish__Q23zen17particleGeneratorFiPQ23zen1G']).toBeUndefined();
    expect(table['forceFinish__Q23zen17particleGeneratorFiP1G']).toBeUndefined();
    expect(table['forceFinish__Q23zen17particleGeneratorFi']).toBeUndefined();
  });

  test('the same name in two classes: each class keys its own', () => {
    expect(table['multiply__8Matrix4fFR8Matrix4f']?.params).toEqual(['Matrix4f &']);
    expect(table['multiply__4QuatFR4Quat']?.params).toEqual(['Quat &']);
    expect(table['multiply__8Matrix4fFR4Quat']).toBeUndefined();
  });

  test('a static member takes no `this`, a const one keys its qualifier, a free function takes none', () => {
    expect(table['count__Q23zen17particleGeneratorFRCf']).toEqual({
      returns: 'u32',
      params: ['const f32 &'],
      wordParams: [0],
      memberThis: false,
    });
    expect(table['getScale__Q23zen17particleGeneratorCFv']).toEqual({ returns: 'float', params: [], memberThis: true });
    expect(table['getScale__Q23zen17particleGeneratorFv']).toBeUndefined();
    expect(table['freeFn__FiR8Graphics']).toEqual({
      returnsVoid: true,
      params: ['int', 'Graphics &'],
      wordParams: [1],
      memberThis: false,
    });
  });

  test('a C function, a friend and a by-value type the top level reads differently are left out', () => {
    expect(Object.keys(table).some((k) => k.startsWith('cFn'))).toBe(false);
    expect(Object.keys(table).some((k) => k.startsWith('take'))).toBe(false);
  });

  // C++ looks a name up in a class's bases before the scopes around the class, so a base's member
  // type is never read as an outer one of the same name (`f__1BFi` here would be a guessed key).
  test("a name a base class declares is the base's, never the outer scope's", () => {
    const t = cppOwnPrototypes(
      `typedef int T;
       struct A { typedef float T; struct In { int x; }; };
       struct B : public A { int k; void f(T x); T get(); void g(In *p); void h(int *p); };
       template <class X> struct Cb { typedef X T; virtual void call(X); };
       template <class X> struct Cb2 : public Cb<X> { };
       template <class X> struct Plain { virtual void call(X); };
       struct C : public Cb2<int> { void f(T x); void h(int *p); };
       struct D : public Plain<int> { void f(T x); B *self(D *d); };`,
      'c++',
    );
    expect(Object.keys(t).filter((k) => /^(f|get|g)__1B/.test(k))).toEqual(['g__1BFPQ21A2In']);
    expect(t['h__1BFPi']?.params).toEqual(['int *']);
    // a template base that declares the name, through its own template base too, stops the lookup
    expect(Object.keys(t).filter((k) => k.startsWith('f__1C'))).toEqual([]);
    expect(t['h__1CFPi']?.params).toEqual(['int *']);
    // one that does not leaves the outer name and the class's own name found
    expect(t['f__1DFi']?.params).toEqual(['int']);
    expect(t['self__1DFP1D']).toMatchObject({ returns: 'B *', params: ['D *'] });
  });

  // measured on mwcc 2.3.3 -lang=c++: `e__1AF11_GXTexMapID`, `f__1AFP8_GXColor`
  test('a typedef of a tag it defines names the tag, as the Dolphin SDK writes `typedef struct _X { … } X`', () => {
    const t = cppOwnPrototypes(
      `typedef enum _GXTexMapID { GX_TEXMAP0, GX_TEXMAP1 } GXTexMapID;
       typedef struct _GXColor { unsigned char r, g, b, a; } GXColor;
       class A { public: int k; void e(GXTexMapID id); void f(GXColor *c); };`,
      'c++',
    );
    expect(t['e__1AF11_GXTexMapID']?.params).toEqual(['GXTexMapID']);
    expect(t['f__1AFP8_GXColor']?.params).toEqual(['GXColor *']);
  });

  // measured on mwcc 2.3.3 -lang=c++: `ar__1AFPA4_i`, `car__1AFPA4_Ci`
  test("a parameter's outer array is a pointer to its element, an unstated size included", () => {
    const t = cppOwnPrototypes(
      'class A { public: int k; void ar(int a[][4]); void car(const int a[][4]); void sz(int a[2][4]); };',
      'c++',
    );
    expect(t['ar__1AFPA4_i']?.params).toEqual(['int (*)[4]']);
    expect(t['car__1AFPA4_Ci']?.params).toEqual(['const int (*)[4]']);
    expect(t['sz__1AFPA4_i']?.params).toEqual(['int (*)[4]']);
  });

  // the key is read in the declaration's scope, the entry at the top level: where the two read one
  // name differently, behind a pointer too, the entry would state a type its own key disproves
  test('a name the top level reads as another type leaves the function out, behind a pointer too', () => {
    const t = cppOwnPrototypes(
      `typedef float T; typedef int U; typedef int Real; struct S { int a; };
       class K { public: typedef int T; typedef float U;
         void put2(T *p, int v); float get2(U *p); void cp(T *d, U *s);
         typedef int Own; void keep(int *p, Own *v); };
       namespace zen { typedef float Real; struct S { float b; };
         class K { public: void g(Real *a); S *h(); }; void f(Real *a); }`,
      'c++',
    );
    expect(Object.keys(t).filter((k) => /^(put2|get2|cp)__1K|__3zen/.test(k))).toEqual([]);
    // a name the top level does not read at all is one word either way
    expect(Object.keys(t)).toEqual(['keep__1KFPiPi']);
    expect(t['keep__1KFPiPi']?.params).toEqual(['int *', 'Own *']);
  });

  // measured on mwcc 2.3.3 -lang=c++: `f__5otherFPQ23zen3Foo`, where read without the `using` the
  // key would be `f__5otherFP3Foo`, the symbol of `other::f(::Foo *)`. A free function has no class
  // to meet a misread in, so one a skipped name may reach is left out; a member keeps its key.
  test('a free function is keyed only where the walk skips no name around it: a using, an unnamed namespace', () => {
    const t = cppOwnPrototypes(
      `struct Foo { int a; }; namespace zen { struct Foo { float b; }; }
       namespace other { using zen::Foo; float f(Foo *p); }
       class K { public: int k; void m(int *p); };`,
      'c++',
    );
    expect(Object.keys(t)).toEqual(['m__1KFPi']);
    const anon = cppOwnPrototypes(
      'typedef int T; namespace { typedef float T2; } namespace z { void f(T *p); }',
      'c++',
    );
    expect(anon).toEqual({});
    // one skipped elsewhere hides nothing here: ac-decomp's `namespace JGadget { namespace { … } }`
    const elsewhere = cppOwnPrototypes(
      'typedef int T; namespace J { namespace { typedef float T; } } namespace z { void f(T *p); }',
      'c++',
    );
    expect(Object.keys(elsewhere)).toEqual(['f__1zFPi']);
  });

  // measured on mwcc 2.3.3 -lang=c++: `f__Q23zen2inFPi`. A name an inner scope declares after the
  // function does not hide the one C++ binds where the function is declared, and a typedef's own
  // names are looked up where the typedef is.
  test('a name is looked up among the declarations ahead of the function', () => {
    const t = cppOwnPrototypes(
      `namespace zen { typedef int T; namespace in { float f(T *p); typedef float T; void g(T *p); } }
       namespace y { typedef int U; namespace in { typedef U *P; typedef float U; void h(P *p); } }`,
      'c++',
    );
    expect(Object.keys(t).filter((k) => k.startsWith('f__'))).toEqual(['f__Q23zen2inFPi']);
    expect(t['g__Q23zen2inFPf']?.params).toEqual(['T *']);
    expect(Object.keys(t).filter((k) => k.startsWith('h__'))).toEqual(['h__Q21y2inFPPi']);
  });

  // measured on mwcc 2.3.3 -lang=c++: `f__FP1S`, `g__1nFPQ21n1Q`. An elaborated `struct X` no
  // declaration ahead of it names declares X in the nearest namespace around it, and a later `struct
  // Q { … }` at the top level is another class than the `n::Q` it named.
  test('an elaborated class named ahead of its definition is the one it declares there', () => {
    const t = cppOwnPrototypes(
      'typedef struct S S;\nvoid f(S *p);\nstruct S { int a; };\nnamespace n { void g(struct Q *p); }\nstruct Q { int b; };',
      'c++',
    );
    expect(Object.keys(t)).toEqual(['f__FP1S', 'g__1nFPQ21n1Q']);
  });

  // measured on mwcc 2.3.3 -lang=c++: `g__1qFPQ21q2Z2` in each. The class an elaborated `struct X`
  // declares is there for every later lookup, whether a member's parameter, a member, a class's
  // typedef or a parameter's parameter names it; `g` never takes the `g__1qFP2Z2` of `q::g(::Z2 *)`.
  test('an elaborated class declares its name for the declarations after it', () => {
    const later = (s: string) => Object.keys(cppOwnPrototypes(s, 'c++')).filter((k) => k.startsWith('g__'));
    expect(later('namespace q { struct A { void m(struct Z2 *p); }; } namespace q { void g(Z2 *p); }')).toEqual([
      'g__1qFPQ21q2Z2',
    ]);
    expect(later('namespace q { struct A { struct Z2 *p; }; void g(Z2 *p); }')).toEqual(['g__1qFPQ21q2Z2']);
    expect(later('namespace q { struct A { typedef struct Z2 W; }; void g(Z2 *p); }')).toEqual(['g__1qFPQ21q2Z2']);
    expect(later('namespace q { void h(void (*f)(struct Z2 *)); void g(Z2 *p); }')).toEqual(['g__1qFPQ21q2Z2']);
    // `::Z2` beside it: read at the top level the entry would be `::Z2`'s, so `g` is left out
    expect(
      later(
        'namespace q { struct A { void m(struct Z2 *p); }; } struct Z2 { float z; }; namespace q { void g(Z2 *p); }',
      ),
    ).toEqual([]);
    // a class whose base this cannot read may declare Z2, so whether q declares it is unknown
    expect(later('namespace q { struct A : B { void m(struct Z2 *p); }; } namespace q { void g(Z2 *p); }')).toEqual([]);
  });

  // measured on mwcc 2.3.3 -lang=c++: a friend's elaborated class is declared in the namespace too,
  // `g__1qFPQ21q2Z2` in each, never the `g__1qFP2Z2` of `q::g(::Z2 *)`
  test("a friend's elaborated class declares its name for the declarations after it", () => {
    const later = (s: string) => Object.keys(cppOwnPrototypes(s, 'c++')).filter((k) => k.startsWith('g__'));
    for (const friend of ['friend void h(struct Z2 *p);', 'friend struct Z2 *h();', 'friend class Z2;']) {
      expect(later(`namespace q { struct A { int y; ${friend} }; void g(Z2 *p); }`)).toEqual(['g__1qFPQ21q2Z2']);
      // `::Z2` beside it: read at the top level the entry would be `::Z2`'s, so `g` is left out
      expect(
        later(`namespace q { struct A { int y; ${friend} }; } struct Z2 { float z; }; namespace q { void g(Z2 *p); }`),
      ).toEqual([]);
    }
    // a friend binds a `::Z2` already visible, as any elaborated name does (`g__1qFP2Z2` on mwcc 2.3.3)
    expect(later('struct Z2 { float z; }; namespace q { struct A { friend class Z2; }; void g(Z2 *p); }')).toEqual([
      'g__1qFP2Z2',
    ]);
  });

  // an elaborated class in a body the walk does not read may declare it in the namespace (each is
  // `g__1qFPQ21q2Z2` on mwcc 2.3.3), so `g` is left out rather than keyed as `q::g(::Z2 *)`
  test('an elaborated class the walk does not read leaves the later lookups unknown', () => {
    const later = (s: string) => Object.keys(cppOwnPrototypes(s, 'c++')).filter((k) => k.startsWith('g__'));
    for (const shape of [
      'template<class T> struct TA { T t; void m(struct Z2 *p); };',
      'typedef struct { struct Z2 *p; } T;',
      'struct { struct Z2 *p; } gv;',
      'struct A { int y; struct { struct Z2 *in; } anon; };',
      'struct A { int y; union { struct Z2 *in; int k; }; };',
      'struct A { int y; operator struct Z2 *(); };',
    ]) {
      expect(later(`namespace q { ${shape} } struct Z2 { float z; }; namespace q { void g(Z2 *p); }`)).toEqual([]);
    }
    // an unread name at the top level or in an outer namespace declares its class there, and a walked
    // one after it then binds that class (`g__1qFP1Z` and `g__Q21q1rFPQ21q1Z` on mwcc 2.3.3); an
    // attribute after the keyword hides nothing (`g__1qFPQ21q2Z2`)
    const keys = (s: string) => Object.keys(cppOwnPrototypes(s, 'c++'));
    expect(
      keys(
        'typedef struct { struct Z *p; } T; namespace q { struct A { struct Z *z; }; void g(Z *p); } struct Z { float z; };',
      ),
    ).toEqual([]);
    expect(
      keys(
        'namespace q { typedef struct { struct Z *p; } T; } namespace q { namespace r { void m(struct Z *p); void g(Z *p); } }',
      ),
    ).toEqual([]);
    expect(
      later(
        'namespace q { typedef struct { struct Z2 *p; } T; } struct Z2 { float z; }; namespace q { void h(struct __declspec(dllexport) Z2 *p); } namespace q { void g(Z2 *p); }',
      ),
    ).toEqual([]);
    // a qualified declarator looks its names up in the scope it names (`g__Q21q1rFPQ21q1Z` on mwcc
    // 2.3.3), and a template's parameter declares no class (`g__FP4Node`)
    expect(
      keys(
        'namespace q { namespace r { struct A { struct Z { int x; }; void m(Z *p); }; void A::m(struct Z *p) { p->x = 1; } } } namespace q { struct Z { float z; }; namespace r { void g(Z *p); } }',
      ).filter((k) => k.startsWith('g__')),
    ).toEqual([]);
    expect(keys('struct Node { int x; }; template<class Node> struct W { Node n; }; void g(Node *p);')).toEqual([
      'g__FP4Node',
    ]);
    // a template's non-type parameter or default argument declares its class (`g__1qFPQ21q1Z` on mwcc
    // 2.3.3), and a `<` in a default argument hides no later name; a qualified declarator's
    // specifier is looked up where it stands (`g__Q21q1rFPQ31q1r1Z`)
    for (const shape of [
      'namespace q { template<struct Z *P> void t(); } struct Z { int x; }; namespace q { void g(Z *p); }',
      'namespace q { template<class T = struct Z> struct D; } struct Z { int x; }; namespace q { void g(Z *p); }',
      'namespace q { template<class T> struct W { void m(struct Z *p); }; } struct Z { int x; }; namespace q { void g(Z *p); } template<class T, bool B = sizeof(T) < 4> struct V; void f(struct Z *p);',
    ]) {
      expect(keys(shape).filter((k) => k.startsWith('g__'))).toEqual([]);
    }
    expect(
      keys(
        'namespace q { namespace r { struct A { static struct Z *f(); }; struct Z *A::f() { return 0; } } } namespace q { namespace r { struct Z { int x; }; void g(Z *p); } }',
      ).filter((k) => k.startsWith('g__')),
    ).toEqual(['g__Q21q1rFPQ31q1r1Z']);
    // a template's elaborated name may be its own parameter, and `typedef struct Z;` declares Z where
    // it stands (`g__Q21q1rFPQ21q1Z` and `g__1qFPQ21q1Z` on mwcc 2.3.3)
    for (const shape of [
      'namespace q { namespace r { template<class Z> void k(class Z *); } } namespace q { struct Z { int x; }; namespace r { void g(Z *p); } }',
      'namespace q { typedef struct Z; } struct Z { int x; }; namespace q { void g(Z *p); }',
      'namespace q { typedef const struct Z; } struct Z { int x; }; namespace q { void g(Z *p); }',
    ]) {
      expect(keys(shape).filter((k) => k.startsWith('g__'))).toEqual([]);
    }
    // where the unread name stands is not known, so a namespace's own Z2, before or after it, settles
    // nothing (each `g__1qFPQ21q2Z2` on mwcc 2.3.3)
    expect(
      later(
        'namespace q { typedef struct { struct Z2 *p; } T; } struct Z2 { float z; }; namespace q { void g(Z2 *p); struct Z2; }',
      ),
    ).toEqual([]);
    expect(
      later(
        'namespace q { struct Z2 { int i; }; template<class T> struct TA { void m(struct Z2 *p); }; void g(Z2 *p); }',
      ),
    ).toEqual([]);
  });

  test('two declarations of one symbol that read differently drop it', () => {
    const t = cppOwnPrototypes('class A { int f(int); };\nclass A { short f(int); };', 'c++');
    expect(t['f__1AFi']).toBeUndefined();
    expect(cppOwnPrototypes('void f(int);', 'c')).toEqual({});
  });

  test("the entry is the function's own only by its symbol, and only in the own table", () => {
    const own = withCppOwnPrototypes(prototypesFromContext(ZEN, 'c++'), ZEN, 'c++');
    expect(ownContextEntry(own, 'RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf')?.memberThis).toBe(true);
    expect(ownContextEntry(own, 'Undeclared__Q23zen17particleGeneratorFRA3_A4_fRfRf')).toBeUndefined();
    // a plain entry named as the symbol wins, and says nothing of `this`, so the lookup abstains
    const clash = withCppOwnPrototypes({ multiply__4QuatFR4Quat: { params: ['int'] } }, ZEN, 'c++');
    expect(ownContextEntry(clash, 'multiply__4QuatFR4Quat')).toBeUndefined();
    // a constructor's or destructor's entry is never its own, whatever it says of `this`
    expect(ownContextEntry({ __dt__3FooFv: { params: [], memberThis: false } }, '__dt__3FooFv')).toBeUndefined();
    // a callee's table never holds it
    expect(prototypesFromContext(ZEN, 'c++')['RotAxisX__Q23zen17particleGeneratorFRA3_A4_fRfRf']).toBeUndefined();
  });
});
