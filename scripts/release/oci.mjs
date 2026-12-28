// Reads the image file of scripts/build-image.sh --file, unpacked into a folder:
//   scripts/release/oci.mjs <folder> <version> <out>
// Writes <out>/files/freshboot-<version>-linux-<processor>.spdx.json, the SBOM
// of each processor, and <out>/image-index.json, which the image tag points at.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { isMain } from "../lib/repo.mjs";

const SPDX = "https://spdx.dev/Document";

function blob(folder, digest) {
  const [algorithm, hex] = digest.split(":");
  const data = fs.readFileSync(path.join(folder, "blobs", algorithm, hex));
  if (createHash(algorithm).update(data).digest("hex") !== hex) {
    throw new Error(`${digest} is damaged`);
  }
  return data;
}

/** The index the image tag will point at, and the SBOM of each processor. */
export function readImage(folder) {
  const top = JSON.parse(
    fs.readFileSync(path.join(folder, "index.json"), "utf8"),
  );
  if (top.manifests.length !== 1) throw new Error("expected one image");
  const index = blob(folder, top.manifests[0].digest);
  const { manifests } = JSON.parse(index);
  const json = (digest) => JSON.parse(blob(folder, digest));
  const sboms = manifests
    .filter(({ platform }) => platform.os === "linux")
    .map(({ digest, platform }) => {
      const attestation = manifests.find(
        ({ annotations }) =>
          annotations?.["vnd.docker.reference.digest"] === digest,
      );
      const layer =
        attestation &&
        json(attestation.digest).layers.find(
          ({ annotations }) =>
            annotations?.["in-toto.io/predicate-type"] === SPDX,
        );
      if (!layer) throw new Error(`no SBOM for ${platform.architecture}`);
      return {
        processor: platform.architecture,
        document: json(layer.digest).predicate,
      };
    });
  return { index, sboms };
}

if (isMain(import.meta.url)) {
  const [folder, version, out] = process.argv.slice(2);
  const { index, sboms } = readImage(folder);
  fs.mkdirSync(path.join(out, "files"), { recursive: true });
  fs.writeFileSync(path.join(out, "image-index.json"), index);
  for (const { processor, document } of sboms) {
    fs.writeFileSync(
      path.join(
        out,
        "files",
        `freshboot-${version}-linux-${processor}.spdx.json`,
      ),
      JSON.stringify(document),
    );
  }
}
