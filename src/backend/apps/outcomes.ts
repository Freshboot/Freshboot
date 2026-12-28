/**
 * Says how the machines of a test did with what they were opened for, and lets
 * a script wait for that instead of asking over and over.
 */
import type { Outcome, TestWait } from "../../types/tests.ts";
import type { Operations } from "../machines/operations.ts";
import type { Records } from "../machines/records.ts";
import type { MachineRow } from "../machines/tables.ts";
import type { Opening } from "./opening.ts";

interface Parts {
  records: Records;
  operations: Operations;
  opening: Opening;
}

type Result = Omit<TestWait["machines"][number], "id">;

/** The worst comes last. */
const ranking: Outcome[] = [
  "opened",
  "ready",
  "working",
  "closed",
  "timed_out",
  "problem",
  "not_opened",
  "install_failed",
  "crashed",
];

const good = (outcome: Outcome) => outcome === "opened" || outcome === "ready";

const result = (outcome: Outcome, message: string | null = null): Result => ({
  outcome,
  message,
});

export class Outcomes {
  private readonly parts: Parts;
  private readonly waiting = new Map<string, Set<() => void>>();
  private closed = false;

  constructor(parts: Parts) {
    this.parts = parts;
    const { records, operations } = parts;
    records.news.on("changed", ({ testId }) => this.tell(testId));
    operations.news.on("ended", ({ machineId }) => {
      const row = records.find(machineId);
      if (row) this.tell(row.testId);
    });
  }

  private tell(testId: string) {
    const waiting = this.waiting.get(testId);
    // Once whatever told about it is over.
    if (waiting) setImmediate(() => waiting.forEach((look) => look()));
  }

  /** How one machine did. */
  of(row: MachineRow): Result {
    const { state } = row.state;
    if (row.endedAt !== null || state === "closing" || state === "closed") {
      return this.ofClosed(row);
    }
    if (row.state.state === "failed") return this.ofFailure(row);
    if (state === "opened") return result("opened");
    if (row.state.state === "no_window" || row.state.state === "unverified") {
      return result("not_opened", row.state.message);
    }
    return state === "ready" ? this.ofReady(row) : result("working");
  }

  private ofReady(row: MachineRow): Result {
    const { records, opening } = this.parts;
    const subject = opening.subject(row);
    if (!subject) {
      return records.findTest(row.testId)?.setup.build === undefined
        ? result("ready")
        : result("problem", "The build of this test is gone");
    }
    const next = opening.next(row, subject);
    return next.do === "nothing"
      ? result(next.outcome, next.message)
      : result("working");
  }

  private ofFailure(row: MachineRow): Result {
    const { failure } = row;
    if (!failure) return result("problem");
    const { step, code, message } = failure;
    if (code === "timed_out") return result("timed_out", message);
    if (code === "missing") return result("problem", message);
    if (step === "installing") return result("install_failed", message);
    if (step === "opening") return result("crashed", message);
    const last = this.parts.records
      .statesOf(row.id, row.run)
      .findLast((state) => state.state === "failed");
    // With the machine itself gone, the app is not the one to blame.
    const app = step === "running" && last?.usable !== false;
    return result(app ? "crashed" : "problem", message);
  }

  /** What it reached before it was closed counts. */
  private ofClosed(row: MachineRow): Result {
    if (row.failure) return this.ofFailure(row);
    const states = this.parts.records.statesOf(row.id, row.run);
    if (states.some(({ state }) => state === "opened")) return result("opened");
    const unseen = states.findLast(
      (state) => state.state === "no_window" || state.state === "unverified",
    );
    if (unseen) return result("not_opened", unseen.message);
    if (states.some(({ state }) => state === "ready")) {
      const reached = this.ofReady(row);
      if (reached.outcome !== "working" && reached.outcome !== "closed") {
        return reached;
      }
    }
    const closing = states.findLast((state) => state.state === "closing");
    const reason = row.closeAsked ? "asked" : closing?.reason;
    if (reason === "idle" || reason === "lifetime") {
      return result("timed_out", "Its time was up before it was done");
    }
    return reason === "asked"
      ? result("closed", "It was closed before it was done")
      : result("problem", "It closed before it was done");
  }

  private look(testId: string, until: "opened" | "settled") {
    const machines = this.parts.records
      .ofTest(testId)
      .map((row) => ({ id: row.id, ...this.of(row) }));
    const outcomes = machines.map(({ outcome }) => outcome);
    const worst = outcomes.reduce<Outcome>(
      (found, next) =>
        ranking.indexOf(next) > ranking.indexOf(found) ? next : found,
      "opened",
    );
    const settled = !outcomes.includes("working");
    const done =
      until === "settled"
        ? settled
        : // One that went wrong will not open any more.
          outcomes.every(good) || (!good(worst) && worst !== "working");
    return { done, outcome: worst, machines };
  }

  /** Answers once it is as asked for, or as it is after some time. */
  async wait(testId: string, until: "opened" | "settled", seconds: number) {
    let now = this.look(testId, until);
    if (now.done || seconds === 0 || this.closed) return now;
    const { promise, resolve } = Promise.withResolvers<void>();
    const look = () => {
      now = this.look(testId, until);
      if (now.done || this.closed) resolve();
    };
    const waiting = this.waiting.get(testId) ?? new Set();
    this.waiting.set(testId, waiting.add(look));
    const timer = setTimeout(resolve, seconds * 1000);
    await promise;
    clearTimeout(timer);
    waiting.delete(look);
    if (waiting.size === 0) this.waiting.delete(testId);
    return this.look(testId, until);
  }

  close(): void {
    this.closed = true;
    for (const waiting of this.waiting.values()) {
      waiting.forEach((look) => look());
    }
  }
}
