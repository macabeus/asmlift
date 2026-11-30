// The globals a declaration context declares as pointers (src/proto-context.ts
// `globalsFromContext`, `ContextGlobals.pointers`): C scales arithmetic on such an object's value
// by its pointee, so a byte offset added to it must be spelled through a byte cast.
import { describe, expect, test } from 'vitest';

import { globalsFromContext } from '../src/proto-context';

describe('pointer objects a declaration context declares', () => {
  const ctx = `
typedef unsigned char u8;
typedef unsigned int u32;
struct S { u32 a; u8 b; };
typedef struct S *SP;
typedef SP SP2;
typedef u8 *P8 __attribute__((aligned(4)));
typedef u8 Row[4];
extern struct S *g;
extern u8 *h;
extern SP k;
extern SP2 k2;
extern P8 pa;
extern void (*cb)(void);
extern u8 (*gRow)[4];
extern u8 *gPtrs[4];
extern Row gRowT;
extern u32 n;
extern struct S s;
extern u8 arr[8];
extern UNEXPANDED_MACRO gMacro;
void fn(void);
u8 *fnp(void);
`;
  const { pointers } = globalsFromContext(ctx, 'c');

  test('a pointer, through a typedef or an attributed one, and a function pointer are pointers', () => {
    expect([...(pointers ?? [])].sort()).toEqual(['cb', 'g', 'gRow', 'h', 'k', 'k2', 'pa'].sort());
  });

  test('a scalar, a struct, an array of pointers, an array typedef, a function and an unread type are not', () => {
    for (const name of ['n', 's', 'arr', 'gPtrs', 'gRowT', 'gMacro', 'fn', 'fnp']) {
      expect(pointers?.has(name), name).toBe(false);
    }
  });
});

