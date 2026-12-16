// mwcc's double constant pool literal (frontend/ppc.ts `poolLiteral`, frontend/fpu.ts
// `constantLiteral`). Each listing below is mwcc_242_81's at its canonical flags (`-O4,p`, small
// data on), read with `objdump -d -r`.
import { describe, expect, test } from 'vitest';

import { parseAsmData } from '../src/frontend/asmdata';
import { decompile } from '../src/pipeline';
import { PPC_MWCC } from '../src/target';

const objdump = (sym: string, body: string) => `00000000 <${sym}>:\n${body}`;

/** An object's `.sdata2` as `objdump -t -s` prints it: each entry its symbol, of its words' size,
 *  laid out in order. */
const sdata2 = (entries: readonly (readonly [string, readonly string[]])[], section = '.sdata2') => {
  let at = 0;
  const words: string[] = [];
  const syms = entries.map(([sym, w]) => {
    const line = `${at.toString(16).padStart(8, '0')} l     O ${section}\t${(w.length * 4).toString(16).padStart(8, '0')} ${sym}\n`;
    at += w.length * 4;
    words.push(...w);
    return line;
  });
  const rows: string[] = [];
  for (let i = 0; i < words.length; i += 4) {
    rows.push(` ${(i * 4).toString(16).padStart(4, '0')} ${words.slice(i, i + 4).join(' ')}  ................\n`);
  }
  const text = `SYMBOL TABLE:\n${syms.join('')}\nContents of section ${section}:\n${rows.join('')}`;
  return parseAsmData(text, text, text, true);
};

const lift = (sym: string, body: string, entries: readonly (readonly [string, readonly string[]])[]) =>
  decompile(sym, objdump(sym, body), PPC_MWCC, { asmData: sdata2(entries) });

describe('PowerPC: a double literal read out of the constant pool', () => {
  // double dlit(double x){ return x + 1.5; }
  const DLIT = '   0:\tlfd     f0,0(0)\n\t\t\t0: R_PPC_EMB_SDA21\t@5\n   4:\tfadd    f1,f0,f1\n   8:\tblr\n';
  test('an `lfd` of a whole 8-byte entry is the double literal it spells', () => {
    expect(lift('dlit', DLIT, [['@5', ['3ff80000', '00000000']]]).source).toBe(
      'double dlit(double a0) {\n    return 1.5 + a0;\n}\n',
    );
    // 0.1 is no single: its 53 bits are printed so the compiler reads them back
    expect(lift('dlit', DLIT, [['@5', ['3fb99999', '9999999a']]]).source).toContain('0.1 + a0');
  });

  test('…through the `@l` half of a `lis` too', () => {
    const body =
      '   0:\tlis     r3,0\n\t\t\t2: R_PPC_ADDR16_HA\t@5\n   4:\tlfd     f0,0(r3)\n\t\t\t6: R_PPC_ADDR16_LO\t@5\n' +
      '   8:\tfadd    f1,f0,f1\n   c:\tblr\n';
    const asmData = sdata2([['@5', ['3ff80000', '00000000']]], '.rodata');
    expect(decompile('dlit', objdump('dlit', body), PPC_MWCC, { asmData }).source).toBe(
      'double dlit(double a0) {\n    return 1.5 + a0;\n}\n',
    );
  });

  test.each([
    // mwcc reads no denormal literal back: 2.4.2 and 2.4.7 make it +0.0, 2.3.3 rejects it
    [
      'a denormal entry',
      [['@5', ['00000000', '00000001']]],
      /bits 0x0000000000000001 are a double no C literal this compiler reads back spells/,
    ],
    ['a NaN entry', [['@5', ['7ff80000', '00000000']]], /bits 0x7ff8000000000000 are a double no C literal/],
    ['an entry of 4 bytes', [['@5', ['3fc00000']]], /'@5', which is 4 bytes, and the access reads 8/],
  ] as const)('%s refuses', (_what, entries, why) => {
    expect(() => lift('dlit', DLIT, entries)).toThrow(why);
  });

  test('an entry holding a relocation refuses: its bytes are an address the linker writes', () => {
    const text =
      'SYMBOL TABLE:\n00000000 l     O .sdata2\t00000008 @5\n\nContents of section .sdata2:\n' +
      ' 0000 3ff80000 00000000  ................\n\nRELOCATION RECORDS FOR [.sdata2]:\n' +
      'OFFSET   TYPE              VALUE\n00000004 R_PPC_ADDR32      gX\n';
    expect(() =>
      decompile('dlit', objdump('dlit', DLIT), PPC_MWCC, { asmData: parseAsmData(text, text, text, true) }),
    ).toThrow(/holds a relocation against 'gX'/);
  });
});

test("PowerPC: 'xoris' is the exclusive or of the immediate's high half", () => {
  // int fx(int x){ return x ^ 0x12340000; }
  const body = '   0:\txoris   r3,r3,4660\n   4:\tblr\n';
  expect(decompile('fx', objdump('fx', body), PPC_MWCC).source).toBe(
    's32 fx(s32 a0) {\n    return a0 ^ 305397760;\n}\n',
  );
});
