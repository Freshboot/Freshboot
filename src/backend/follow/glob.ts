/**
 * Whether a tag fits a pattern where * stands for anything and ? for one
 * character. Takes no longer than the two lengths multiplied.
 */
export function matchesTag(pattern: string, tag: string): boolean {
  if (pattern === "") return true;
  let p = 0;
  let t = 0;
  let star = -1;
  let from = 0;
  while (t < tag.length) {
    if (pattern[p] === "*") {
      star = p++;
      from = t;
    } else if (pattern[p] === "?" || pattern[p] === tag[t]) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++from;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}
