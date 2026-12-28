import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { repoRoot } from "./lib/repo.mjs";
import { thirdPartyProblems, versionProblems } from "./release/check.mjs";
import { releaseNotes } from "./release/notes.mjs";
import { readImage } from "./release/oci.mjs";

const version = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
).version as string;
const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

let folder: string;
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "freshboot-release-"));
});
afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

const write = (name: string, text: string, mode?: number) => {
  const file = path.join(folder, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
  return file;
};

describe("release check", () => {
  it("finds every version number in step", () => {
    expect(versionProblems(version)).toEqual([]);
    expect(thirdPartyProblems()).toEqual([]);
  });

  it("names each place that has another one", () => {
    const problems = versionProblems("9.9.9").join("\n");
    for (const place of ["package.json", "openapi.json", "CHANGELOG.md"]) {
      expect(problems).toContain(place);
    }
  });

  it("refuses what is not a version", () => {
    expect(versionProblems("v0.1.0")).toHaveLength(1);
  });
});

describe("release notes", () => {
  const changelog =
    "# Changelog\n\n## 0.2.0\n\n### Added\n\n- New\n\n## 0.1.0\n\n### Added\n\n- Old\n";

  it("takes one version and says how to check it", () => {
    const notes = releaseNotes(changelog, "0.2.0");
    expect(notes).toContain("- New");
    expect(notes).not.toContain("- Old");
    expect(notes).toContain("ghcr.io/freshboot/freshboot:0.2.0");
    expect(notes).toContain("gh attestation verify");
  });

  it("fails for a version that is not there", () => {
    expect(() => releaseNotes(changelog, "0.3.0")).toThrow("nothing for");
  });
});

/** An image layout like buildx writes it, small enough to write by hand. */
function layout(processors: string[]) {
  const put = (value: unknown) => {
    const text = JSON.stringify(value);
    write(`blobs/sha256/${sha256(text)}`, text);
    return `sha256:${sha256(text)}`;
  };
  const manifests = processors.flatMap((architecture) => {
    const digest = put({ for: architecture });
    const statement = put({ predicate: { name: architecture } });
    const attestation = put({
      layers: [
        {
          digest: statement,
          annotations: {
            "in-toto.io/predicate-type": "https://spdx.dev/Document",
          },
        },
      ],
    });
    return [
      { digest, platform: { os: "linux", architecture } },
      {
        digest: attestation,
        platform: { os: "unknown", architecture: "unknown" },
        annotations: { "vnd.docker.reference.digest": digest },
      },
    ];
  });
  const index = put({ manifests });
  write("index.json", JSON.stringify({ manifests: [{ digest: index }] }));
  return index;
}

describe("release image file", () => {
  it("gives the index of the image and the SBOM of each processor", () => {
    const digest = layout(["amd64", "arm64"]);
    const image = readImage(folder);
    expect(`sha256:${sha256(image.index)}`).toBe(digest);
    expect(image.sboms).toEqual([
      { processor: "amd64", document: { name: "amd64" } },
      { processor: "arm64", document: { name: "arm64" } },
    ]);
  });

  it("notices a damaged file", () => {
    const digest = layout(["amd64"]);
    write(`blobs/sha256/${digest.slice(7)}`, "{}");
    expect(() => readImage(folder)).toThrow("damaged");
  });
});

// publish.sh against a made up GitHub and registry, which keep their state in
// files and write down every call.
describe.skipIf(process.platform !== "linux")("release publish", () => {
  const index = '{"the":"image"}';
  const run = (registry = index) => {
    write("release/image-index.json", index);
    write("release/notes.md", "notes");
    write("release/files/compose.yaml", "services: {}");
    write(
      "release/files/SHA256SUMS",
      `${sha256("services: {}")}  compose.yaml\n`,
    );
    write("registry", registry);
    write(
      "bin/gh",
      `#!/bin/bash
echo "gh $*" >>"$FAKE/calls"
state=$(cat "$FAKE/state" 2>/dev/null)
case "$2 $*" in
view*isDraft*) [ -n "$state" ] && echo "$state" ;;
view*assets*) ls "$FAKE/release/files" ;;
create*) echo true >"$FAKE/state" ;;
delete*) rm "$FAKE/state" ;;
edit*) echo false >"$FAKE/state" ;;
esac
`,
      0o755,
    );
    write(
      "bin/skopeo",
      `#!/bin/bash
echo "skopeo $*" >>"$FAKE/calls"
[ "$1" != inspect ] || cat "$FAKE/registry"
`,
      0o755,
    );
    const result = spawnSync(
      path.join(repoRoot, "scripts/release/publish.sh"),
      ["0.1.0", path.join(folder, "release"), "image.tar", "abc"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${folder}/bin:${process.env.PATH}`,
          FAKE: folder,
          GITHUB_REPOSITORY: "Freshboot/Freshboot",
        },
      },
    );
    const calls = fs.existsSync(path.join(folder, "calls"))
      ? fs.readFileSync(path.join(folder, "calls"), "utf8")
      : "";
    const steps = calls.split("\n").flatMap((call) => {
      if (call.startsWith("gh release create")) return ["draft"];
      if (call.startsWith("gh release delete")) return ["delete"];
      if (call.startsWith("gh release edit")) return ["publish"];
      if (call.startsWith("skopeo copy")) {
        return [call.endsWith(":latest") ? "latest" : "version image"];
      }
      return [];
    });
    return { code: result.status, error: result.stderr, steps };
  };

  it("drafts, pushes the version, publishes and only then moves latest", () => {
    const { code, error, steps } = run();
    expect(error).toBe("");
    expect(code).toBe(0);
    expect(steps).toEqual(["draft", "version image", "publish", "latest"]);
  });

  it("replaces a draft that an earlier run left", () => {
    write("state", "true");
    expect(run().steps).toEqual([
      "delete",
      "draft",
      "version image",
      "publish",
      "latest",
    ]);
  });

  it("only moves latest when the release is published already", () => {
    write("state", "false");
    const { code, steps } = run();
    expect(code).toBe(0);
    expect(steps).toEqual(["latest"]);
  });

  it("never changes a release that is published with another image", () => {
    write("state", "false");
    const { code, error, steps } = run("another image");
    expect(code).toBe(1);
    expect(error).toContain("A fix is a new version");
    expect(steps).toEqual([]);
  });

  it("stops before publishing when the registry has another image", () => {
    const { code, steps } = run("another image");
    expect(code).toBe(1);
    expect(steps).toEqual(["draft", "version image"]);
  });

  it("publishes nothing when a file is damaged", () => {
    run();
    fs.rmSync(path.join(folder, "calls"));
    write("release/files/compose.yaml", "changed");
    expect(() =>
      execFileSync(
        path.join(repoRoot, "scripts/release/publish.sh"),
        ["0.1.0", path.join(folder, "release"), "image.tar", "abc"],
        {
          stdio: "pipe",
          env: { ...process.env, GITHUB_REPOSITORY: "Freshboot/Freshboot" },
        },
      ),
    ).toThrow();
    expect(fs.existsSync(path.join(folder, "calls"))).toBe(false);
  });
});
