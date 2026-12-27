/**
 * Makes a build from files or a link. Files go up in pieces, so an upload
 * that was cut goes on where it was, also after the page was loaded again.
 */
import { createStore } from "@/data/store";
import { ask, get, RequestFailed } from "@/lib/api";
import { readLocal, saveLocal } from "@/lib/local-storage";
import { AppUpload, Build } from "@/types/apps";
import { Upload } from "@/types/tests";

export interface UploadJob {
  id: string;
  name: string;
  percent: number;
}

/** What is going up right now, for the jobs bar. */
export const uploadJobs = createStore<{ jobs: UploadJob[] }>({ jobs: [] });

/** Waits between tries of one piece, then it gives up. */
const RETRY_MS = [1000, 2000, 5000, 10_000, 15_000, 30_000];

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Where an upload is started. */
type Kind = "/app-uploads" | "/iso-uploads";

const keyOf = (kind: Kind, { name, size, lastModified }: File) =>
  `freshboot${kind.replace("/", "-")}:${size}:${lastModified}:${name}`;

/** The upload of this file that was cut before, or a new one. */
async function begin(kind: Kind, file: File): Promise<AppUpload> {
  const before = readLocal(keyOf(kind, file));
  if (before) {
    try {
      const found = await get(`/app-uploads/${before}`, AppUpload);
      if (found.size === file.size) return found;
    } catch {
      // Gone, so it starts over.
    }
  }
  const made = await ask(
    "POST",
    kind,
    { name: file.name, size: file.size },
    AppUpload,
  );
  saveLocal(keyOf(kind, file), made.id);
  return made;
}

/** True when trying again can help. */
const passing = (problem: unknown) =>
  !(problem instanceof RequestFailed) ||
  problem.status >= 500 ||
  problem.status === 409 ||
  problem.status === 429;

async function upload(
  file: File,
  sent: (bytes: number) => void,
  kind: Kind = "/app-uploads",
): Promise<string> {
  const started = await begin(kind, file);
  const { id, chunkSize } = started;
  let { offset } = started;
  let failures = 0;
  sent(offset);
  while (offset < file.size) {
    try {
      const piece = file.slice(offset, offset + chunkSize);
      const after = await ask(
        "PUT",
        `/app-uploads/${id}?offset=${offset}`,
        piece,
        AppUpload,
      );
      offset = after.offset;
      failures = 0;
      sent(offset);
    } catch (problem) {
      const delay = RETRY_MS[failures++];
      if (delay === undefined || !passing(problem)) throw problem;
      await wait(delay);
      // The server knows how much of the piece arrived.
      offset = await get(`/app-uploads/${id}`, AppUpload).then(
        (now) => now.offset,
        () => offset,
      );
    }
  }
  return id;
}

let jobNumber = 0;

const warn = (event: BeforeUnloadEvent) => event.preventDefault();

function job(id: string, change: UploadJob | null) {
  uploadJobs.set(({ jobs }) => {
    const rest = jobs.filter((one) => one.id !== id);
    return { jobs: change ? [...rest, change] : rest };
  });
  // Leaving the page would end an upload.
  if (uploadJobs.get().jobs.length) {
    window.addEventListener("beforeunload", warn);
  } else window.removeEventListener("beforeunload", warn);
}

/** Sends a Windows ISO in pieces, and gives what to build from. */
export async function uploadIso(
  file: File,
  onProgress: (fraction: number) => void,
): Promise<Upload> {
  const id = `upload-${++jobNumber}`;
  const report = (bytes: number) => {
    const fraction = file.size ? bytes / file.size : 1;
    job(id, { id, name: file.name, percent: Math.floor(fraction * 100) });
    onProgress(fraction);
  };
  try {
    report(0);
    const sent = await upload(file, report, "/iso-uploads");
    return await ask("POST", `/iso-uploads/${sent}`, undefined, Upload);
  } finally {
    job(id, null);
  }
}

export interface AddOptions {
  /** Adds to this app. Missing finds the app or makes one. */
  app?: string;
  /** For a new app. */
  private?: boolean;
  /** Opens a link as a web page, whatever it is. */
  as?: "web";
}

/**
 * `what` is the files somebody picked, or a link they typed. `onProgress`
 * hears how much of the files is up, from 0 to 1.
 */
export async function addBuild(
  what: File[] | string,
  onProgress?: (fraction: number) => void,
  options: AddOptions = {},
): Promise<Build> {
  if (typeof what === "string") {
    return ask("POST", "/builds", { link: what.trim(), ...options }, Build);
  }
  const id = `upload-${++jobNumber}`;
  const total = what.reduce((sum, file) => sum + file.size, 0);
  const name = what.length === 1 ? what[0]!.name : `${what.length} files`;
  let before = 0;
  const report = (bytes: number) => {
    const fraction = total ? (before + bytes) / total : 1;
    job(id, { id, name, percent: Math.floor(fraction * 100) });
    onProgress?.(fraction);
  };
  try {
    report(0);
    const uploads = [];
    for (const file of what) {
      uploads.push(await upload(file, report));
      before += file.size;
    }
    const { app, private: isPrivate } = options;
    return await ask(
      "POST",
      "/builds",
      { uploads, app, private: isPrivate },
      Build,
    );
  } finally {
    job(id, null);
  }
}
