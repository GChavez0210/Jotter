/**
 * Tag name rules shared by the tag rename dialog and its tests.
 *
 * A tag is letters, numbers, `_`, `-`, and `/` for nesting, and it cannot be a bare number,
 * which is the same rule the vault's tag extractor applies to every tag it indexes. The `#`
 * a note writes is not part of the name.
 */

export function isValidTagName(value: string): boolean {
  const name = value.trim().replace(/^#+/, '');
  return (
    name.length > 0 &&
    [...name].every((c) => /[\p{L}\p{N}_\-/]/u.test(c)) &&
    [...name].some((c) => !/\p{N}/u.test(c))
  );
}

/** Compares two tag names the way the vault does: case-insensitively, without the `#`. */
export function sameTagName(a: string, b: string): boolean {
  return normalizeTagName(a) === normalizeTagName(b);
}

function normalizeTagName(value: string): string {
  return value.trim().replace(/^#+/, '').toLowerCase();
}
