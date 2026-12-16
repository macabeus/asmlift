// asmlift IR — a double or single literal: the bit pattern the IR carries it as, and the C that
// spells it.
//
// THE IR CARRIES THE BITS, NOT A NUMBER, because a number has one value that is two doubles:
// `-0` prints and serializes as `0`, so a literal keyed or dumped by its number would be the
// other zero. Sixteen hex digits name exactly one double, NaN payloads included, and eight one
// single.

const view = new DataView(new ArrayBuffer(8));

/** The bit pattern, as sixteen hex digits, of the double whose high word (sign and exponent) is
 *  `hi` and low word is `lo`. */
export function doubleBits(hi: number, lo: number): string {
  return (hi >>> 0).toString(16).padStart(8, '0') + (lo >>> 0).toString(16).padStart(8, '0');
}

/** Whether `bits` is a double's bit pattern: sixteen hex digits, as `doubleBits` spells one. A
 *  single's eight would name another number read as a double, so nothing here takes one. */
export const isDoubleBits = (bits: unknown): bits is string => typeof bits === 'string' && /^[0-9a-f]{16}$/.test(bits);

/** The double a bit pattern names. */
export function doubleOf(bits: string): number {
  if (!isDoubleBits(bits)) {
    throw new Error(`'${bits}' is not a double's bit pattern`);
  }
  view.setUint32(0, parseInt(bits.slice(0, 8), 16));
  view.setUint32(4, parseInt(bits.slice(8, 16), 16));
  return view.getFloat64(0);
}

/** The C spelling of a finite double: the shortest decimal that reads back as the same double
 *  (ECMAScript's Number::toString, whose digits are the fewest that do), with a `.0` where it has
 *  neither a point nor an exponent, so C reads a `double` and not an `int`, and `-0.0` for the
 *  negative zero.
 *
 *  THAT IT READS BACK IS A PREMISE ABOUT THE COMPILER, and the one producer of a literal
 *  (`raise/floathelpers.ts`) runs only where the target states it
 *  (`compilerBehaviors.roundTripsDoubleLiterals`, `roundTripsDouble`). */
export function doubleLiteral(bits: string): string {
  const x = doubleOf(bits);
  if (!Number.isFinite(x)) {
    throw new Error(`the double ${bits} is not finite and has no C literal`);
  }
  if (Object.is(x, -0)) {
    return '-0.0';
  }
  const s = String(x);
  return /[.e]/.test(s) ? s : `${s}.0`;
}

/** Whether a compiler whose `compilerBehaviors.roundTripsDoubleLiterals` is `roundTrips` reads the
 *  double `bits` back from the literal `doubleLiteral` spells: a finite double where it is `true`, and
 *  only a normal one or a zero where it is `'normal'` (mwcc reads a denormal back as +0.0, or rejects
 *  it). Undefined is unmeasured, and reads back nothing. */
export function roundTripsDouble(roundTrips: true | 'normal' | undefined, bits: string): boolean {
  const x = doubleOf(bits);
  if (roundTrips === undefined || !Number.isFinite(x)) {
    return false;
  }
  return roundTrips === true || x === 0 || Math.abs(x) >= 2 ** -1022;
}

// A SINGLE LITERAL. An `fconst` into an `f32` carries the single's own eight hex digits: the f32
// that holds 1.0 is `3f800000`, not the double `3ff0000000000000` narrowed, because the narrowing
// is a conversion the source never wrote (`docs/floating-point.md` §6).

/** The bit pattern, as eight hex digits, of the single whose word is `word`. */
export const singleBits = (word: number): string => (word >>> 0).toString(16).padStart(8, '0');

/** Whether `bits` is a single's bit pattern: eight hex digits, as `singleBits` spells one. */
export const isSingleBits = (bits: unknown): bits is string => typeof bits === 'string' && /^[0-9a-f]{8}$/.test(bits);

/** The single a bit pattern names, as the double that holds it exactly. */
export function singleOf(bits: string): number {
  if (!isSingleBits(bits)) {
    throw new Error(`'${bits}' is not a single's bit pattern`);
  }
  view.setUint32(0, parseInt(bits, 16));
  return view.getFloat32(0);
}

/** Whether the double `y` lies exactly halfway between two singles. A decimal that reads as such a
 *  double rounds once more on its way to a single, and the tie may break the other way than the
 *  decimal's own nearest single: that is the one place reading a decimal through a double can
 *  disagree with reading it as a single directly. */
function singleMidpoint(y: number): boolean {
  const f = Math.fround(y);
  if (f === y || !Number.isFinite(f)) {
    return false;
  }
  // the single on y's other side: one unit in the last place away from f, toward y
  view.setFloat32(0, f);
  const w = view.getUint32(0);
  const positive = w >>> 31 === 0;
  view.setUint32(0, f < y === positive ? w + 1 : w - 1);
  const g = view.getFloat32(0);
  return (f + g) / 2 === y;
}

/** The C spelling of a finite single: the fewest significant decimal digits that read back as the
 *  same single, with an `f` suffix so C reads a `float` and never a `double` that a conversion
 *  narrows. `1.0f` keeps a point where the digits have neither one nor an exponent, and the negative
 *  zero is `-0.0f`. A decimal whose double lies exactly halfway between two singles is skipped for a
 *  longer one, so the decimal reads back the same whether the compiler goes through a double first
 *  or not (`singleMidpoint`).
 *
 *  THAT IT READS BACK IS A PREMISE ABOUT THE COMPILER, and the producer of a single literal (the
 *  MIPS frontend's `mtc1` of a constant word) runs only where the target states it
 *  (`compilerBehaviors.roundTripsFloatLiterals`, measured by compiling). NaN and the infinities
 *  have no C89 literal, and refuse here. */
export function floatLiteral(bits: string): string {
  const x = singleOf(bits);
  if (!Number.isFinite(x)) {
    throw new Error(`the single ${bits} is not finite and has no C literal`);
  }
  if (Object.is(x, -0)) {
    return '-0.0f';
  }
  for (let p = 1; p <= 9; p++) {
    const y = Number(x.toPrecision(p));
    if (Math.fround(y) === x && !singleMidpoint(y)) {
      const s = String(y);
      return `${/[.e]/.test(s) ? s : `${s}.0`}f`;
    }
  }
  // nine significant digits name every single (IEEE 754 §5.12.2), and a nine-digit decimal that
  // lies on a midpoint is closer to some single than half an ulp: not reached
  throw new Error(`the single ${bits} has no decimal of nine digits that reads back as itself`);
}

/** Whether `bits` names a single a C literal spells: a single's pattern of a finite value. */
export const spellsAsFloatLiteral = (bits: string): boolean => isSingleBits(bits) && Number.isFinite(singleOf(bits));
