/** A request that cannot be applied as given: answered as a client input error. */
export class UiInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UiInputError';
  }
}

// Control characters, line/paragraph separators, bidi overrides, and invisible/zero-width marks:
// a name is one plain visible line.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const INVISIBLE_TEXT = /[\u00ad\u061c\u200b-\u200f\u2060\ufeff]/;

function exceedsCodePoints(s: string, max: number): boolean {
  if (s.length <= max) return false;
  if (s.length > max * 2) return true;
  let count = 0;
  for (let i = 0; i < s.length; ) {
    if (++count > max) return true;
    const cp = s.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
  }
  return false;
}

/** `value` as a one-line name of at most `max` characters, or a `UiInputError` saying why not. */
export function cleanName(
  value: unknown,
  what: string,
  max: number,
  opts?: { allowInvisible?: boolean },
): string {
  if (typeof value !== 'string') throw new UiInputError(`${what} must be text.`);
  const s = value.trim();
  if (!s) throw new UiInputError(`${what} is empty.`);
  if (UNSAFE_TEXT.test(s) || (!opts?.allowInvisible && INVISIBLE_TEXT.test(s))) {
    throw new UiInputError(`${what} holds a control character.`);
  }
  if (exceedsCodePoints(s, max)) {
    throw new UiInputError(`${what} is longer than ${max} characters.`);
  }
  return s;
}
