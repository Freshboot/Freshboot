import * as fc from "fast-check";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { detect } from "../../../apps/read/detect.ts";
import { BadFile, bufferSource } from "../../../apps/read/source.ts";

// A broken or made up file ends in a result or in BadFile, never in another
// error and never in a loop. FRESHBOOT_FUZZ_RUNS makes it look longer.
const RUNS = Number(process.env.FRESHBOOT_FUZZ_RUNS ?? 150);
const TIMEOUT_MS = 60_000 + RUNS * 100;

const folder = path.join(import.meta.dirname, "../fixtures/files");
const fixtures = fs
  .readdirSync(folder)
  .sort()
  .map((name) => ({ name, data: fs.readFileSync(path.join(folder, name)) }));

async function reads(data: Buffer, name: string): Promise<void> {
  try {
    const found = await detect(bufferSource(data), name);
    expect(found.name?.length ?? 0).toBeLessThanOrEqual(200);
    expect(found.version?.length ?? 0).toBeLessThanOrEqual(200);
    expect(found.icon?.data.length ?? 0).toBeLessThanOrEqual(1024 * 1024);
  } catch (error) {
    if (!(error instanceof BadFile)) throw error;
  }
}

/** Values that break counts, lengths and offsets. */
const edges = [0, 1, 0x7f, 0xff, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff];

const change = fc.record({
  at: fc.double({ min: 0, max: 1, noNaN: true }),
  bytes: fc.oneof(
    fc.uint8Array({ minLength: 1, maxLength: 8 }),
    fc.constantFrom(...edges).map((value) => {
      const four = Buffer.alloc(4);
      four.writeUInt32LE(value);
      return Uint8Array.from(four);
    }),
  ),
});

const mutated = (data: Buffer) =>
  fc
    .record({
      changes: fc.array(change, { minLength: 1, maxLength: 6 }),
      keep: fc.oneof(
        { weight: 4, arbitrary: fc.constant(1) },
        { weight: 1, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
      ),
    })
    .map(({ changes, keep }) => {
      const copy = Buffer.from(data.subarray(0, Math.ceil(data.length * keep)));
      for (const { at, bytes } of changes) {
        copy.set(
          bytes.subarray(0, copy.length),
          Math.floor(at * Math.max(0, copy.length - bytes.length)),
        );
      }
      return copy;
    });

/** The start of every kind that is read. */
const magics = [
  "MZ",
  "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1",
  "PK\x03\x04",
  "!<arch>\n",
  "\xed\xab\xee\xdb",
  "\x7fELF\x02\x01\x01\x00AI\x02",
  "hsqs",
  "flatpak",
  "\x1f\x8b\x08",
  "\xfd7zXZ\x00",
  "(\xb5/\xfd",
  "",
];

describe("readers of files from strangers", () => {
  test(
    "survive made up files of every kind",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...magics),
          fc.uint8Array({ maxLength: 4096 }),
          async (magic, rest) => {
            const data = Buffer.concat([Buffer.from(magic, "latin1"), rest]);
            await reads(data, "app.bin");
          },
        ),
        { numRuns: RUNS * magics.length },
      );
    },
    TIMEOUT_MS,
  );

  test.each(fixtures)(
    "survive a damaged $name",
    async ({ name, data }) => {
      await fc.assert(
        fc.asyncProperty(mutated(data), (copy) => reads(copy, name)),
        { numRuns: RUNS },
      );
    },
    TIMEOUT_MS,
  );
});
