import { expect, it } from "vitest";
import { safeName } from "../../apps/download.ts";

it("makes a file name safe to keep and to show", () => {
  expect(safeName("report.pdf")).toBe("report.pdf");
  // Path parts and control characters can't stay in a name.
  expect(safeName("../../etc/passwd")).toBe(".._.._etc_passwd");
  expect(safeName("a\u0000b\nc")).toBe("a_b_c");
  expect(safeName(".")).toBeNull();
  expect(safeName("..")).toBeNull();
  expect(safeName("")).toBeNull();
  expect(safeName(null)).toBeNull();

  // A right to left override must not fake the extension. Without stripping it,
  // "photo<RLO>gpj.exe" shows as "photoexe.jpg".
  expect(safeName("photo\u202egpj.exe")).toBe("photogpj.exe");
  expect(safeName("quiet\u200bname\ufeff.txt")).toBe("quietname.txt");
  for (const bidi of [
    "\u202a",
    "\u202b",
    "\u202c",
    "\u202d",
    "\u2066",
    "\u2069",
    "\u200f",
  ]) {
    expect(safeName(`x${bidi}y`)).toBe("xy");
  }
});
