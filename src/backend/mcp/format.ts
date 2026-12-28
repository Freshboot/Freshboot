/** How tools tell an agent about tests, machines and operations. */
import type { Machine, Operation, Test, TestWait } from "../../types/tests.ts";
import type { Outcome } from "../../types/tests.ts";
import { fromMachine, head, quoted, tail } from "./text.ts";

function stateOf(machine: Machine): string {
  const { state, progress, lost } = machine;
  if (lost) return "its host is lost, so this is only what was last known";
  if (state.state === "queued") return `waiting for room: ${state.message}`;
  const step =
    progress && state.state === "starting" ? ` (${progress.step})` : "";
  return `${state.state.replaceAll("_", " ")}${step}`;
}

function machineLine(machine: Machine, outcome?: Outcome): string {
  const { id, system, state, failure, endedAt } = machine;
  const parts = [`${id} ${system.name}: ${stateOf(machine)}`];
  if (outcome) parts.push(`outcome ${outcome.replaceAll("_", " ")}`);
  if (failure) parts.push(failure.message);
  if (state.state === "ready" && state.message) parts.push(state.message);
  if (state.state === "opened") {
    parts.push(fromMachine("window title", quoted(state.window.title)));
  }
  if (machine.app) parts.push(`app ${quoted(machine.app.name)}`);
  if (endedAt) parts.push("closed");
  return `- ${parts.join(", ")}`;
}

export function testText(test: Test, waited?: TestWait): string {
  const outcomes = new Map(waited?.machines.map((one) => [one.id, one]));
  const lines = test.machines.map((machine) => {
    const one = outcomes.get(machine.id);
    const line = machineLine(machine, one?.outcome);
    return one?.message && !line.includes(one.message)
      ? `${line}, ${one.message}`
      : line;
  });
  return [
    `Test ${test.id} ${quoted(test.name)}: ${test.state}`,
    ...lines,
    ...(waited && !waited.done
      ? [
          "Not all of it is there yet. Call test_status to wait some more. Don't open the test again.",
        ]
      : []),
  ].join("\n");
}

export function operationText(operation: Operation): string {
  const { id, kind, state, error } = operation;
  const what = kind.replaceAll("_", " ");
  if (state === "running") {
    return `The ${what} still runs as operation ${id}. Call test_status with operation "${id}" to wait for it.`;
  }
  const lines = [`The ${what} ${state.replaceAll("_", " ")}.`];
  if (error) lines.push(error.message);
  if (error?.details?.length) {
    lines.push(fromMachine("log lines", tail(error.details.join("\n"), 5000)));
  }
  if (operation.kind === "command" && operation.result) {
    const { exitCode, stdout, stderr, truncated } = operation.result;
    lines.push(`Exit code ${exitCode}.`);
    if (truncated) lines.push("It printed more than is kept.");
    if (stdout) lines.push(fromMachine("standard output", tail(stdout)));
    if (stderr) lines.push(fromMachine("standard error", tail(stderr, 10_000)));
  } else if (operation.kind === "install" && operation.result) {
    const { exitCode, apps, message } = operation.result;
    if (exitCode !== undefined) lines.push(`Exit code ${exitCode}.`);
    if (message) lines.push(message);
    if (apps.length > 0) {
      const list = apps.map((app) => `${app.id}: ${app.name}`).join("\n");
      lines.push(
        "Apps it added, open one with open_app:",
        fromMachine("apps", head(list, 5000)),
      );
    }
  } else if (operation.kind === "launch" && operation.result) {
    const said = {
      opened: "A window opened.",
      no_window: "No window was seen. Take a screenshot to check.",
      unverified:
        "It can't be told whether a window opened. Take a screenshot to check.",
    };
    lines.push(said[operation.result.outcome]);
  } else if (operation.kind === "put_file" && operation.result) {
    lines.push(fromMachine("path of the file", operation.result.path));
  }
  return lines.join("\n");
}
