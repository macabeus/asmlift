// The objects a context declares as a function pointer or an array of them, with the function type
// read as a prototype and the pointer type as C spells it (proto-context.ts `functionPointers`): what
// a call through a word loaded from one is typed by (frontend/indirect-callee.ts).
import { describe, expect, test } from 'vitest';

import { globalsFromContext } from '../src/proto-context';

const TABLE_CTX = `
typedef struct M420DllPlayerStruct { char pad[72]; int unk_48; } M420DllPlayerStruct;
typedef void (*M420DllUnkFunc)(M420DllPlayerStruct *);
extern M420DllUnkFunc lbl_1_data_EC[0xC];
`;

describe('the context declares function-pointer objects (functionPointers)', () => {
  const g = globalsFromContext(
    `${TABLE_CTX}
    typedef void *(*HuAllocFunc)(int size);
    extern HuAllocFunc gMallocFunc;
    extern float (*gRaw)(int, double);
    typedef int Fn(int);
    extern Fn *gViaFn;
    extern void (*const gConst)(int);
    extern int (*gKnr)();
    extern int *gData;`,
    'c',
  ).functionPointers!;
  test('an array element through a typedef, with its extent', () => {
    expect(g.get('lbl_1_data_EC')).toEqual({
      proto: { returnsVoid: true, params: ['M420DllPlayerStruct *'] },
      spelling: 'M420DllUnkFunc',
      elements: 12,
    });
  });
  test('a single pointer through a typedef, written out, or to a function typedef', () => {
    expect(g.get('gMallocFunc')).toEqual({ proto: { returns: 'void *', params: ['int'] }, spelling: 'HuAllocFunc' });
    expect(g.get('gRaw')).toEqual({
      proto: { returns: 'float', params: ['int', 'double'] },
      spelling: 'float (*)(int, double)',
    });
    expect(g.get('gViaFn')).toEqual({ proto: { returns: 'int', params: ['int'] }, spelling: 'Fn *' });
  });
  test('a pointer stating no list is read so, and a const pointer or an object pointer is none', () => {
    expect(g.get('gKnr')).toEqual({ proto: { returns: 'int' }, spelling: 'int (*)()' });
    expect(g.has('gConst')).toBe(false);
    expect(g.has('gData')).toBe(false);
  });
});

describe('the function pointers a struct object holds, and the ones a parameter is declared as', () => {
  const g = globalsFromContext(
    `typedef void (*F)(int);
    typedef struct In { int k; float (*fl)(float); } In;
    typedef struct P { char pad[8]; F fn; In in; F arr[2]; int n; } P;
    extern P gS;
    extern P gP[4];
    extern struct { int a; } gPlain;
    void f(F cb, int x);
    void h(void (*cb)(int), int x);
    void k(int (*q)(void));
    void m(int (*q)(int));`,
    'c',
  );
  test('each function-pointer member by its path, nested ones too, an array member passed over', () => {
    const held = g.functionPointerMembers!.get('gS')!;
    expect(held.elements).toBeUndefined();
    expect(held.members).toEqual([
      { path: ['fn'], proto: { returnsVoid: true, params: ['int'] }, spelling: 'F' },
      { path: ['in', 'fl'], proto: { returns: 'float', params: ['float'] }, spelling: 'float (*)(float)' },
    ]);
    expect(g.functionPointerMembers!.get('gP')!.elements).toBe(4);
    expect(g.functionPointerMembers!.has('gPlain')).toBe(false);
  });
  test('a parameter type keyed as a declaration spells it', () => {
    expect(g.functionPointerTypes!.get('void (*)(int)')).toEqual({
      proto: { returnsVoid: true, params: ['int'] },
      spelling: 'void (*)(int)',
    });
    expect(g.functionPointerTypes!.get('int (*)(void)')).toEqual({
      proto: { returns: 'int', params: [] },
      spelling: 'int (*)(void)',
    });
  });
});
