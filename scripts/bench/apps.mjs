// Measures how long an app takes: from the request to open a test with it until
// the file is in the machine, the app is installed and its window is open.
//
//   node scripts/bench/apps.mjs --account <file> debian-13=code.deb windows-11=setup.exe
//
// The file has {"username", "password"} of a member. Options: --url, --opens <n>.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { signIn, until } from "../../e2e/lib/container.ts";
import { line } from "./numbers.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string", default: "http://127.0.0.1:8400" },
    account: { type: "string" },
    opens: { type: "string", default: "5" },
  },
});
const account = JSON.parse(fs.readFileSync(values.account, "utf8"));
const api = await signIn(values.url, account);
/** The state that begins when something is done. */
const ends = { copied: "installing", installed: "opening" };
const over = ["opened", "no_window", "unverified", "failed"];

const builds = {};
for (const one of positionals) {
  const [system, file] = one.split("=");
  builds[file] ??= (await api.addBuild(file)).id;
  const times = {};
  for (let left = Number(values.opens); left > 0; left--) {
    const test = await api.open({
      name: "How long an app takes",
      build: builds[file],
      systems: [{ system }],
    });
    const [{ id }] = test.machines;
    const last = await until(
      "the app is open",
      async () => {
        const { state } = await api.machine(id);
        return over.includes(state.state) && state;
      },
      600,
    );
    if (last.state === "failed") throw new Error(last.message);
    const { items } = await api.call("GET", `/tests/${test.id}/timeline`);
    const at = (name) =>
      items.find(({ state }) => state?.state === name)?.state.at;
    for (const [what, state] of Object.entries({ ...ends, open: last.state })) {
      const took = Date.parse(at(state)) - Date.parse(test.createdAt);
      if (took >= 0) (times[what] ??= []).push(took);
    }
    await api.call("POST", `/tests/${test.id}/close`);
    await until("it is closed", async () => (await api.state(id)) === "closed");
  }
  for (const [what, list] of Object.entries(times)) {
    console.log(line(`${system}, ${file.split("/").pop()}, ${what}`, list));
  }
}
