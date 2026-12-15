// asmlift — the C language backend. Consumes the language-NEUTRAL L3 AST and owns ALL C spelling.
// Text is produced ONLY by a precedence-aware printer over the typed AST — never by string-
// concatenating over IR ops.
//
// Expression/statement/type spelling lives in backend/cfamily.ts, shared with the C++ backend;
// this backend owns only the C SIGNATURE line. The Pascal backend implements the same
// LanguageBackend interface over the same L3 with its OWN spelling.
import { LanguageBackend, SFn } from '../l3/ast';
import { declaredParamSpelling, declaredReturnSpelling } from '../l3/names';
import type { PrintPolish } from '../l3/polish';
import { cComment, cDeclare, cType, emitCFamily } from './cfamily';

export { cComment }; // re-export: the shared spelling lives in cfamily.ts

export const cBackend: LanguageBackend = {
  id: 'c',
  spellsSwitchFallthrough: true,
  spellsSwitchBreak: true,
  spellsEarlyReturn: true,
  emit: (fn: SFn): string => emitC(fn),
  polishedEmit: (fn: SFn, polish: PrintPolish): string => emitC(fn, polish),
  comment: cComment,
};

/** `polish`: print through the C-family readability polish. */
function emitC(fn: SFn, polish?: PrintPolish): string {
  // The SAME declarator placement the local list and the struct-field printer use, so one
  // function cannot spell the `*` on the type in its signature and on the declarator in its
  // body. Spelled over the function as named (cfamily.ts `emitCFamily`, l3/names.ts), an integer
  // return and parameter as its own declaration types it where that is the same type
  // (`declaredReturnSpelling`, `declaredParamSpelling`).
  return emitCFamily(
    (named) =>
      `${declaredReturnSpelling(named) ?? cType(named.retType)} ${named.name}(${
        named.params
          .map((p, k) => {
            const declared = declaredParamSpelling(named, k);
            return declared === undefined ? cDeclare(p.type, p.name) : `${declared} ${p.name}`;
          })
          .join(', ') || 'void'
      })`,
    fn,
    undefined,
    true,
    polish,
  );
}
