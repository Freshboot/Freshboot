/** What to do so the machine has the same text as the box of the phone. */
export interface TextChange {
  /** How many characters to take back first. */
  erase: number;
  text: string;
}

/** What a person sees as one letter, also accents and most emoji. */
const letters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const split = (text: string) =>
  Array.from(letters.segment(text), ({ segment }) => segment);

/**
 * Phones change words after they were typed: autocorrect, swiping and accents.
 * So the text before and after is compared, and only the end that differs is
 * typed again.
 */
export function changeOf(before: string, after: string): TextChange {
  const [from, to] = [split(before), split(after)];
  let same = 0;
  while (same < from.length && from[same] === to[same]) same++;
  return { erase: from.length - same, text: to.slice(same).join("") };
}
