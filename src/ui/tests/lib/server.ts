/** A made up server for UI tests: answers by address and an event stream. */
import { act } from "@testing-library/react";
import { vi } from "vitest";
import type { Me, Role } from "@/types/accounts";

export class FakeEventSource extends EventTarget {
  static readonly CLOSED = 2;
  static last: FakeEventSource;
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    super();
    FakeEventSource.last = this;
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  send(name: string, data: unknown) {
    act(() => {
      this.dispatchEvent(
        new MessageEvent(name, { data: JSON.stringify(data) }),
      );
    });
  }
}

export const me = (role: Role): Me => ({
  role,
  via: "session",
  limits: {
    perPerson: 10,
    maxMinutes: 120,
    maxMemoryMb: null,
    windows: true,
    links: true,
    shareOutside: true,
  },
  user: {
    id: "u_1",
    username: "alex",
    email: null,
    role,
    disabled: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSignInAt: null,
    lastSeenAt: null,
    password: true,
    secondStep: false,
  },
});

/** Every list is empty unless given here, by path without the query. */
export function fakeServer(answers: Record<string, unknown>) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.replace("/api/v1", "").split("?")[0]!;
      return Response.json(answers[path] ?? { items: [], next: null });
    }),
  );
}
