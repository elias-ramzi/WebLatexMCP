/** A request that cannot be applied as given: answered as a client input error. */
export class UiInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UiInputError';
  }
}

// Control characters, line/paragraph separators and bidi overrides: a name is one plain line.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** `value` as a one-line name of at most `max` characters, or a `UiInputError` saying why not. */
export function cleanName(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string') throw new UiInputError(`${what} must be text.`);
  const s = value.trim();
  if (!s) throw new UiInputError(`${what} is empty.`);
  if (UNSAFE_TEXT.test(s)) throw new UiInputError(`${what} holds a control character.`);
  if ([...s].length > max) throw new UiInputError(`${what} is longer than ${max} characters.`);
  return s;
}
