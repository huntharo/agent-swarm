import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import type { SessionDetailResponse } from "../../../api/types";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");

/**
 * The rule: opening a session writes nothing, and leaving it writes the
 * newest activity it showed while the tab was visible and focused. Explicit
 * Mark read writes at once; Mark unread holds through the departure.
 */

const UNREAD_CURSOR = "1970-01-01T00:00:00.000Z";
const ts = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

/** The server: each session's newest activity and the read cursor, for one user. */
const server = new Map<string, { activity: number; lastReadAt: string }>();
let clock = 0;
/** Every inbox-state write that reached the server, in order. */
let writes: Array<{ userId: string; itemId: string; lastReadAt?: string }> = [];
let failNext = 0;

const readStateOf = (rootId: string) => {
  const session = server.get(rootId);
  if (!session) throw new Error(`no session ${rootId}`);
  return ts(session.activity) > session.lastReadAt ? "unread" : "read";
};

const api = {
  patchInboxState: async (body: { userId: string; itemId: string; lastReadAt?: string }) => {
    if (failNext > 0) {
      failNext--;
      throw new Error("offline");
    }
    writes.push({ userId: body.userId, itemId: body.itemId, lastReadAt: body.lastReadAt });
    const session = server.get(body.itemId);
    if (session && body.lastReadAt) session.lastReadAt = body.lastReadAt;
    return {};
  },
  patchInboxStateBulk: async () => {
    throw new Error("not used");
  },
};

let userId = "u1";
mock.module("../../../api/client", () => ({ api }));
mock.module("sonner", () => ({ toast: Object.assign(() => {}, { error: () => {} }) }));
mock.module("@/contexts/current-user-context", () => ({ useCurrentUser: () => ({ userId }) }));
mock.module("@/lib/sessions-show", () => require("../../../lib/sessions-show"));
mock.module("@/lib/sessions-v2", () => require("../../../lib/sessions-v2"));
mock.module("@/api/hooks/use-session-triage", () =>
  require("../../../api/hooks/use-session-triage"),
);
const { useSessionTriage } = await import("../../../api/hooks/use-session-triage");
const { sessionDetailKey } = await import("../../../api/hooks/session-query-keys");
const { useMarkReadOnLeave } = await import("./use-mark-read-on-leave");

afterAll(() => GlobalRegistrator.unregister());

// The window: whether the tab shows and whether it has the focus.
let visible = true;
let focused = true;
Object.defineProperty(document, "visibilityState", {
  configurable: true,
  get: () => (visible ? "visible" : "hidden"),
});
document.hasFocus = () => focused;

/** The pane, as `SessionPane` reads it: the cached detail, patched by triage writes. */
function Pane({ rootId, active }: { rootId: string; active: boolean }) {
  const { data } = useQuery({
    queryKey: sessionDetailKey(rootId, userId),
    queryFn: async () => {
      const session = server.get(rootId);
      return {
        root: { id: rootId },
        readState: readStateOf(rootId),
        lastActivityAt: ts(session?.activity ?? 0),
      } as unknown as SessionDetailResponse;
    },
  });
  useMarkReadOnLeave(data, active);
  return null;
}

let triage: ReturnType<typeof useSessionTriage> | null = null;
function Triage() {
  triage = useSessionTriage();
  return null;
}

function seed(rootId: string, state: "read" | "unread") {
  clock++;
  server.set(rootId, { activity: clock, lastReadAt: state === "read" ? ts(clock) : UNREAD_CURSOR });
}

/** Lets fetches, the write chain, and the departure tick land. */
async function settle() {
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      for (let tick = 0; tick < 6; tick++) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function app() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const root = createRoot(document.createElement("div"));
  let open: string | null = null;
  let active = true;
  const render = async () => {
    await act(async () =>
      root.render(
        // StrictMode remounts effects in dev: that must not count as leaving.
        <StrictMode>
          <QueryClientProvider client={client}>
            <Triage />
            {open ? <Pane key={open} rootId={open} active={active} /> : null}
          </QueryClientProvider>
        </StrictMode>,
      ),
    );
    await settle();
  };
  const target = (rootId: string) => ({
    rootId,
    lastActivityAt: ts(server.get(rootId)?.activity ?? 0),
  });
  return {
    /** Select a session (null: leave the pane). */
    async open(rootId: string | null) {
      open = rootId;
      await render();
    },
    /** Keep the pane mounted but move it to the background tab pool, or back. */
    async setActive(next: boolean) {
      active = next;
      await render();
    },
    /** New activity on a session; the poll brings it in. */
    async activity(rootId: string) {
      const session = server.get(rootId);
      if (!session) throw new Error(`no session ${rootId}`);
      session.activity = ++clock;
      await act(async () => client.invalidateQueries({ queryKey: ["session", rootId] }));
      await settle();
    },
    async window(next: { visible?: boolean; focused?: boolean }) {
      await act(async () => {
        if (next.visible !== undefined) {
          visible = next.visible;
          document.dispatchEvent(new Event("visibilitychange"));
        }
        if (next.focused !== undefined) {
          focused = next.focused;
          window.dispatchEvent(new Event(focused ? "focus" : "blur"));
        }
      });
      await settle();
    },
    async markRead(rootId: string) {
      await act(async () => triage?.markRead(target(rootId)));
      await settle();
    },
    async markUnread(rootId: string) {
      await act(async () => triage?.markUnread(target(rootId)));
      await settle();
    },
    async switchUser(next: string) {
      userId = next;
      await render();
    },
    async unmount() {
      await act(async () => root.unmount());
      await settle();
    },
  };
}

const reads = () => writes.filter((write) => write.lastReadAt !== UNREAD_CURSOR);

beforeEach(() => {
  server.clear();
  clock = 0;
  writes = [];
  failNext = 0;
  visible = true;
  focused = true;
  userId = "u1";
});

describe("useMarkReadOnLeave", () => {
  test("an open session stays unread; leaving writes the newest activity once", async () => {
    seed("a", "unread");
    seed("b", "read");
    const ui = app();
    await ui.open("a");
    await ui.activity("a");
    // Closing the tab or the app writes nothing either.
    window.dispatchEvent(new Event("beforeunload"));
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(writes).toEqual([]);
    expect(readStateOf("a")).toBe("unread");

    await ui.open("b");
    expect(writes).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(3) }]);
    expect(readStateOf("a")).toBe("read");
    await ui.open(null);
    expect(writes).toHaveLength(1);
    await ui.unmount();
  });

  test("activity while the tab is hidden or unfocused stays unread", async () => {
    seed("a", "unread");
    const ui = app();
    await ui.open("a");
    await ui.window({ visible: false });
    await ui.activity("a");
    await ui.window({ visible: true, focused: false });
    await ui.activity("a");
    await ui.open(null);
    expect(reads()).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(1) }]);
    expect(readStateOf("a")).toBe("unread");

    // Opened in a background tab and left unseen: no write.
    await ui.window({ visible: false, focused: false });
    await ui.open("a");
    await ui.open(null);
    expect(reads()).toHaveLength(1);
    await ui.unmount();
  });

  test("Mark unread on the open session holds through leaving", async () => {
    seed("a", "read");
    const ui = app();
    await ui.open("a");
    await ui.markUnread("a");
    await ui.activity("a");
    await ui.open(null);
    expect(reads()).toEqual([]);
    expect(readStateOf("a")).toBe("unread");
    // Back, then away again: now it reads.
    await ui.open("a");
    await ui.open(null);
    expect(reads()).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(2) }]);
    await ui.unmount();
  });

  test("Mark read writes at once, and leaving does not write again", async () => {
    seed("a", "unread");
    const ui = app();
    await ui.open("a");
    await ui.markRead("a");
    expect(reads()).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(1) }]);
    await ui.open(null);
    expect(reads()).toHaveLength(1);
    await ui.unmount();
  });

  test("a failed departure write leaves it unread, and the next departure retries", async () => {
    seed("a", "unread");
    const ui = app();
    await ui.open("a");
    failNext = 1;
    await ui.open(null);
    expect(writes).toEqual([]);
    expect(readStateOf("a")).toBe("unread");
    await ui.open("a");
    await ui.open(null);
    expect(reads()).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(1) }]);
    await ui.unmount();
  });

  test("a pane kept mounted in the background counts as left", async () => {
    seed("a", "unread");
    const ui = app();
    await ui.open("a");
    await ui.setActive(false);
    expect(reads()).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(1) }]);

    // Activity while in the pool stays unread; back in front it is seen, and leaving reads it.
    await ui.activity("a");
    await ui.setActive(true);
    expect(reads()).toHaveLength(1);
    await ui.setActive(false);
    expect(reads()).toEqual([
      { userId: "u1", itemId: "a", lastReadAt: ts(1) },
      { userId: "u1", itemId: "a", lastReadAt: ts(2) },
    ]);
    await ui.unmount();
  });

  test("Mark unread holds until the kept pane is left and visited again", async () => {
    seed("a", "read");
    const ui = app();
    await ui.open("a");
    await ui.markUnread("a");
    await ui.setActive(false);
    expect(reads()).toEqual([]);
    await ui.setActive(true);
    await ui.setActive(false);
    expect(reads()).toEqual([{ userId: "u1", itemId: "a", lastReadAt: ts(1) }]);
    await ui.unmount();
  });

  test("a switch of dashboard user drops the visit instead of writing for the new user", async () => {
    seed("a", "unread");
    const ui = app();
    await ui.open("a");
    await ui.switchUser("u2");
    expect(writes).toEqual([]);
    await ui.open(null);
    expect(reads()).toEqual([{ userId: "u2", itemId: "a", lastReadAt: ts(1) }]);
    await ui.unmount();
  });

  test("random sessions of select, activity, window, triage, and leave match the rule", async () => {
    type Step =
      | { kind: "open"; rootId: string | null }
      | { kind: "activity"; rootId: string }
      | { kind: "window"; visible?: boolean; focused?: boolean }
      | { kind: "markRead" }
      | { kind: "markUnread" };
    const ids = ["a", "b", "c"];
    let seedValue = 0x5eed;
    const random = () => {
      // mulberry32: reproducible from the printed seed.
      seedValue = (seedValue + 0x6d2b79f5) | 0;
      let t = Math.imul(seedValue ^ (seedValue >>> 15), 1 | seedValue);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;

    for (let run = 0; run < 25; run++) {
      const startSeed = seedValue;
      server.clear();
      clock = 0;
      writes = [];
      visible = true;
      focused = true;
      for (const id of ids) seed(id, random() < 0.5 ? "unread" : "read");

      // The model: the rule, stated without React.
      const expected: Array<{ itemId: string; lastReadAt: string }> = [];
      let open: string | null = null;
      let visit: { seen: number | null; held: boolean } | null = null;
      const foreground = () => visible && focused;
      const unread = (id: string) => readStateOf(id) === "unread";
      const activityOf = (id: string) => server.get(id)?.activity ?? 0;
      const see = () => {
        if (open && visit && foreground() && !visit.held && unread(open)) {
          visit.seen = activityOf(open);
        }
      };
      const leave = () => {
        if (open && visit && visit.seen !== null && !visit.held) {
          expected.push({ itemId: open, lastReadAt: ts(visit.seen) });
        }
        visit = null;
      };

      const ui = app();
      const steps: Step[] = [];
      for (let i = 0; i < 24; i++) {
        const roll = random();
        const step: Step =
          roll < 0.3
            ? { kind: "open", rootId: random() < 0.15 ? null : pick(ids) }
            : roll < 0.6
              ? { kind: "activity", rootId: pick(ids) }
              : roll < 0.8
                ? random() < 0.5
                  ? { kind: "window", visible: random() < 0.6 }
                  : { kind: "window", focused: random() < 0.6 }
                : roll < 0.9
                  ? { kind: "markRead" }
                  : { kind: "markUnread" };
        steps.push(step);
        switch (step.kind) {
          case "open":
            if (step.rootId === open) break;
            leave();
            open = step.rootId;
            visit = open ? { seen: null, held: false } : null;
            await ui.open(open);
            see();
            break;
          case "activity":
            await ui.activity(step.rootId);
            see();
            break;
          case "window":
            await ui.window(step);
            see();
            break;
          case "markRead":
            if (!open || !visit) break;
            expected.push({ itemId: open, lastReadAt: ts(activityOf(open)) });
            visit.seen = null;
            visit.held = false;
            await ui.markRead(open);
            break;
          case "markUnread":
            if (!open || !visit) break;
            expected.push({ itemId: open, lastReadAt: UNREAD_CURSOR });
            visit.seen = null;
            visit.held = true;
            await ui.markUnread(open);
            break;
        }
        const actual = writes.map(({ itemId, lastReadAt }) => ({ itemId, lastReadAt }));
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          throw new Error(
            `run ${run} (seed ${startSeed}) diverged after ${JSON.stringify(steps)}\n` +
              `expected ${JSON.stringify(expected)}\nactual   ${JSON.stringify(actual)}`,
          );
        }
      }
      leave();
      await ui.open(null);
      expect(writes.map(({ itemId, lastReadAt }) => ({ itemId, lastReadAt }))).toEqual(expected);
      await ui.unmount();
    }
  }, 60_000);
});
