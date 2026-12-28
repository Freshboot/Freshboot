/** The report in the download of a test. It needs no server and no scripts. */
import type { ChangeCounts, ChangeSummary } from "../../types/changes.ts";
import type { Site, Sites } from "../../types/network.ts";
import type {
  KeptFile,
  Machine,
  Mark,
  Test,
  TimelineEntry,
} from "../../types/tests.ts";
import { visible } from "../../types/text.ts";

interface ReportFile {
  kept: KeptFile;
  /** Where it is in the zip, from the report. */
  name: string;
  /** A log as readable text. */
  text?: string;
  /** A list of changes as a table, and what its first line says. */
  table?: string;
  changes?: ChangeSummary;
}

export interface ReportMachine {
  machine: Machine;
  timeline: TimelineEntry[];
  files: ReportFile[];
  sites: Sites;
  /** The file with every connection, when there is one. */
  connections?: string;
}

const STYLE = `
:root { color-scheme: light dark; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 70rem; padding: 1.5rem; }
h1, h2, h3 { line-height: 1.25; }
section { border-top: 1px solid #8886; margin-top: 2rem; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid #8884; padding: 0.3rem 0.6rem 0.3rem 0; text-align: left; vertical-align: top; }
th { font-weight: 600; white-space: nowrap; }
figure { display: inline-block; margin: 0 1rem 1rem 0; max-width: 100%; vertical-align: top; }
img, video { display: block; height: auto; max-height: 30rem; max-width: 100%; border: 1px solid #8886; }
figcaption { font-size: 0.85rem; }
code, .wrap { overflow-wrap: anywhere; }
.wrap { white-space: pre-wrap; }
`;

function escape(text: string): string {
  return visible(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const link = (file: string) =>
  file.split("/").map(encodeURIComponent).join("/");

export const time = (at: string) => `${at.slice(0, 19).replace("T", " ")} UTC`;

const verdicts = {
  works: "Works",
  problem: "Problem",
  unchecked: "Not checked",
};

const moments = {
  opened: "When the app opened",
  no_window: "When no window was seen",
  unverified: "After the app was started",
  failed: "When something failed",
  closing: "Right before closing",
  installed: "After installing",
  uninstalled: "After uninstalling",
};

function caption({ moment, copyOf, at }: KeptFile): string {
  const why = copyOf ? "Edited copy" : moment ? moments[moment] : "By a person";
  return `${why}, ${time(at)}`;
}

function markOf(mark: Mark | null): string {
  if (!mark) return escape(verdicts.unchecked);
  const by = mark.by ? ` (${mark.by.name}, ${time(mark.at)})` : "";
  const comment = mark.comment
    ? `<div class="wrap">${escape(mark.comment)}</div>`
    : "";
  return `${escape(verdicts[mark.verdict] + by)}${comment}`;
}

/** Rows of a table with a name and a value that is already safe. */
function facts(rows: [string, string | null][]): string {
  const inner = rows
    .filter((row): row is [string, string] => row[1] !== null)
    .map(([name, value]) => `<tr><th>${name}</th><td>${value}</td></tr>`)
    .join("");
  return `<table>${inner}</table>`;
}

function happened(entry: TimelineEntry): string {
  const { what, state, operation, message, by } = entry;
  let text: string;
  if (state) {
    const more = "message" in state ? state.message : "";
    text = [state.state.replaceAll("_", " "), more].filter(Boolean).join(": ");
    if (state.state === "opened") text = `opened: ${state.window.title}`;
  } else if (operation) {
    const error = operation.error?.message;
    text = `${operation.kind.replaceAll("_", " ")} ${operation.subject}: ${operation.state.replaceAll("_", " ")}`;
    if (error) text += `, ${error}`;
  } else {
    const words = {
      note: "Note",
      wipe: "Wiped",
      close: "Close asked",
      extend: "Kept open longer",
      network: "Network changed",
      lost: "Host lost",
      missing: "Missing on its host",
      agent: "AI agent",
      state: "",
      operation: "",
    };
    text = [words[what], message ?? ""].filter(Boolean).join(": ");
  }
  return `<tr><td>${time(entry.at)}</td><td class="wrap">${escape(text)}</td><td>${escape([by?.name, entry.agent && `AI agent (${entry.agent})`].filter(Boolean).join(", "))}</td></tr>`;
}

function network({ mode, conditions }: Machine["network"]): string {
  const slow = Object.entries(conditions).map(
    ([name, value]) => `${name} ${value}`,
  );
  return escape(
    [mode === "off" ? "No internet" : "Internet", ...slow].join(", "),
  );
}

/** More rows than this make a page slow, the file has all of them. */
const MOST_SITES = 500;

function siteTable(sites: Site[]): string {
  const rows = sites.slice(0, MOST_SITES).map((site) => {
    const result =
      site.blocked === 0
        ? "Allowed"
        : site.allowed === 0
          ? "Blocked"
          : "Partly blocked";
    return `<tr><td class="wrap">${escape(site.site)}${site.named ? "" : " (name not known)"}</td><td>${site.allowed + site.blocked}</td><td>${result}</td><td>${site.bytesDown}</td><td>${site.bytesUp}</td><td>${time(site.first)}</td><td class="wrap">${escape(site.reason ?? "")}</td></tr>`;
  });
  const more =
    sites.length > MOST_SITES
      ? `<p>${sites.length - MOST_SITES} more are in the file with every connection.</p>`
      : "";
  return `<table><tr><th>Site</th><th>Times</th><th>Result</th><th>Bytes down</th><th>Bytes up</th><th>First</th><th>Why</th></tr>${rows.join("")}</table>${more}`;
}

function contacted({ sites, connections }: ReportMachine): string {
  if (sites.sites.length === 0) return "";
  const app = sites.sites.filter(({ system }) => !system);
  const own = sites.sites.filter(({ system }) => system);
  const file = connections
    ? `<p><a href="${link(connections)}">Every connection</a></p>`
    : "";
  return `<h3>Sites contacted</h3>
<p>What is sent is never read. Encrypted DNS and hidden server names can leave only an address.${sites.separated ? "" : " What the system does by itself is mixed in."}</p>
${siteTable(app)}
${own.length ? `<details><summary>${own.length} the system contacts by itself</summary>${siteTable(own)}</details>` : ""}
${sites.dropped ? `<p>${sites.dropped} more connections were not kept.</p>` : ""}
${file}`;
}

const looksAt: Record<keyof ChangeSummary["marks"], string> = {
  starts_by_itself: "starts by itself",
  runs_as_system: "runs with all rights",
  certificate: "adds a trusted certificate",
  path: "changes PATH",
  firewall_port: "changes the firewall",
  setuid: "runs as another user for everybody",
  software_source: "adds a source of software",
  driver: "adds a driver",
};

function changed({ kept, name, table, changes }: ReportFile): string {
  const files = `<a href="${link(table ?? name)}">All of it as a table</a>, <a href="${link(name)}">as JSON</a>`;
  const title = `<h4>${escape(caption(kept))}</h4>`;
  if (!changes) return `${title}<p>${files}</p>`;
  const row = (what: string, { added, changed, removed }: ChangeCounts) =>
    `<tr><td>${what}</td><td>${added}</td><td>${changed}</td><td>${removed}</td></tr>`;
  const sections = Object.entries(changes.sections).map(([what, counts]) =>
    row(escape(what), counts),
  );
  const marks = Object.entries(changes.marks).map(
    ([mark, count]) =>
      `<li>${looksAt[mark as keyof typeof looksAt]}: ${count}</li>`,
  );
  const hidden = Object.values(changes.hidden).reduce((a, b) => a + b, 0);
  return `${title}
${
  sections.length
    ? `<table><tr><th>What</th><th>Added</th><th>Changed</th><th>Removed</th></tr>${sections.join("")}</table>
<p>Files added: ${changes.addedBytes} bytes.</p>`
    : "<p>Nothing changed.</p>"
}
${marks.length ? `<p>Things to look at:</p><ul>${marks.join("")}</ul>` : ""}
<p>${hidden ? `${hidden} changes that the system makes by itself are only in the files. ` : ""}${files}</p>`;
}

function section(one: ReportMachine): string {
  const { machine, timeline, files } = one;
  const { system, app, state, failure } = machine;
  // Most names say the version already, like Debian 13.
  const title = system.name.includes(system.version)
    ? system.name
    : `${system.name} ${system.version}`;
  const of = (kind: KeptFile["kind"]) =>
    files.filter(({ kept }) => kept.kind === kind);
  const notes = timeline.filter(({ what }) => what === "note");
  const videos = of("recording").map(({ kept, name }) => {
    const cut = kept.state === "complete" ? "" : ", recording incomplete";
    return `<figure><video controls preload="metadata" src="${link(name)}"></video><figcaption>Recording from ${time(kept.at)}${cut}</figcaption></figure>`;
  });
  const pictures = of("screenshot").map(
    ({ kept, name }) =>
      `<figure><a href="${link(name)}"><img src="${link(name)}" alt="${escape(caption(kept))}" width="480"></a><figcaption>${escape(caption(kept))}</figcaption></figure>`,
  );
  const logs = of("log").map(
    ({ kept, name, text }) =>
      `<li><a href="${link(text ?? name)}">Log of ${time(kept.at)}</a> (<a href="${link(name)}">raw</a>)</li>`,
  );
  return `<section>
<h2>${escape(title)}</h2>
${facts([
  ["Mark", markOf(machine.mark)],
  [
    "System",
    escape(
      `${title}${machine.systemBuiltAt ? `, built ${time(machine.systemBuiltAt)}` : ""}`,
    ),
  ],
  ["Host", machine.hostName === null ? null : escape(machine.hostName)],
  [
    "App",
    app &&
      escape(
        `${app.name}${app.version ? ` ${app.version}` : ""}, build ${app.build}`,
      ),
  ],
  ["File", app?.file ? escape(app.file) : null],
  ["SHA-256", app?.sha256 ? `<code>${escape(app.sha256)}</code>` : null],
  ["Web address", app?.url ? escape(app.url) : null],
  ["Network", network(machine.network)],
  ["Size", `${machine.size.cpus} processors, ${machine.size.memoryMb} MB`],
  ["Opened", time(machine.createdAt)],
  ["Closed", machine.endedAt && time(machine.endedAt)],
  ["Last state", escape(state.state.replaceAll("_", " "))],
  ["Failure", failure && escape(failure.message)],
])}
${failure?.details?.length ? `<pre class="wrap">${failure.details.map(escape).join("\n")}</pre>` : ""}
${notes.length ? `<h3>Notes</h3><table>${notes.map(happened).join("")}</table>` : ""}
${videos.length ? `<h3>Recording</h3>${videos.join("")}` : ""}
${pictures.length ? `<h3>Screenshots</h3>${pictures.join("")}` : ""}
${logs.length ? `<h3>Logs</h3><ul>${logs.join("")}</ul>` : ""}
${of("changes").length ? `<h3>What changed</h3><p>Compared with a clean copy of the system. It is information, not a virus check.</p>${of("changes").map(changed).join("")}` : ""}
${contacted(one)}
<h3>Timeline</h3>
<table><tr><th>Time</th><th>What</th><th>By</th></tr>${timeline.map(happened).join("")}</table>
</section>`;
}

export function report(test: Test, machines: ReportMachine[]): string {
  const person = test.owner?.name ?? test.ownerName;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'unsafe-inline'">
<title>${escape(test.name)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${escape(test.name)}</h1>
${facts([
  ["Mark", markOf(test.mark)],
  ["By", person === null ? null : escape(person)],
  ["Started", time(test.createdAt)],
  ["Ended", test.endedAt && time(test.endedAt)],
  ["Time zone", escape(test.setup.timeZone)],
  ["Language", escape(test.setup.locale)],
])}
${machines.map(section).join("\n")}
</body>
</html>
`;
}
