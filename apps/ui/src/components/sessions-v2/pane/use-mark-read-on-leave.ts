import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { onTriageWrite, useSessionTriage } from "@/api/hooks/use-session-triage";
import type { SessionDetailResponse } from "@/api/types";
import { useCurrentUser } from "@/contexts/current-user-context";

/** One look at a session by one user: from opening it to leaving it. */
interface Visit {
  userId: string;
  rootId: string;
  /** The newest activity this visit showed unread with the window in front: the read cursor to write. */
  seen: string | null;
  /** "Mark unread" during this visit: leaving writes nothing. */
  held: boolean;
}

function subscribeForeground(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  return () => {
    document.removeEventListener("visibilitychange", onChange);
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
  };
}

/** The operator can see the page: the tab shows and the window has the focus. */
const isForeground = () => document.visibilityState === "visible" && document.hasFocus();
const notForeground = () => false;

/**
 * Leaving a session marks it read, from wherever it opened (a sidebar row,
 * `?view=`, a link, a notification, `?tabs=`). Opening it writes nothing:
 * the session stays unread while it is open, so it keeps its dot, its
 * counts, and its row in an Unread list the operator is working through.
 *
 * Leaving is another session, another page, the phone's back, or anything
 * else that unmounts the pane or turns it inactive (`active`: a pane kept
 * mounted in the background tab pool). It writes the newest activity the pane
 * showed while the tab was visible and the window had the focus. Activity
 * that came in behind another tab or window stays unread. A session that
 * was never unread while in front gets no write, so Done and Later stay
 * (the write sets `status: "open"`).
 *
 * Explicit triage wins. "Mark read" writes at once, and "Mark unread" holds
 * for the rest of the visit: only a later visit reads it again. A failed
 * write rolls back to unread, so the next departure writes again. Closing
 * the tab writes nothing. A switch to another dashboard user drops the
 * visit: the write would land on the new user.
 */
export function useMarkReadOnLeave(detail: SessionDetailResponse | undefined, active = true) {
  const { canTriage, markRead } = useSessionTriage();
  const { userId } = useCurrentUser();
  const queryClient = useQueryClient();
  const foreground = useSyncExternalStore(subscribeForeground, isForeground, notForeground);
  const rootId = detail?.root.id;
  const readState = detail?.readState;
  const lastActivityAt = detail?.lastActivityAt;

  const visit = useRef<Visit | null>(null);
  // A departure waits one tick: React's dev-only remount of the same visit cancels it.
  const leaving = useRef<{ visit: Visit; timer: ReturnType<typeof setTimeout> } | null>(null);
  const latest = useRef({ userId, markRead });
  useEffect(() => {
    latest.current = { userId, markRead };
  });

  useEffect(() => {
    if (!active || !canTriage || !userId || !rootId) return;
    const pending = leaving.current;
    let current: Visit;
    if (pending && pending.visit.userId === userId && pending.visit.rootId === rootId) {
      clearTimeout(pending.timer);
      leaving.current = null;
      current = pending.visit;
    } else {
      current = { userId, rootId, seen: null, held: false };
    }
    visit.current = current;
    const stopListening = onTriageWrite(queryClient, (rootIds, action) => {
      if (!rootIds.includes(current.rootId)) return;
      // An explicit write settles the visit: "Mark read" wrote the read, "Mark unread" holds.
      current.seen = null;
      current.held = action.kind === "unread";
    });
    return () => {
      stopListening();
      if (visit.current === current) visit.current = null;
      const timer = setTimeout(() => {
        if (leaving.current?.timer === timer) leaving.current = null;
        const { seen, held } = current;
        current.seen = null;
        if (!seen || held || latest.current.userId !== current.userId) return;
        latest.current.markRead({ rootId: current.rootId, lastActivityAt: seen });
      }, 0);
      leaving.current = { visit: current, timer };
    };
  }, [active, canTriage, userId, rootId, queryClient]);

  useEffect(() => {
    const current = visit.current;
    if (!active || !current || current.userId !== userId || current.rootId !== rootId) return;
    if (readState !== "unread" || !lastActivityAt) {
      current.seen = null;
      return;
    }
    if (foreground && !current.held) current.seen = lastActivityAt;
  }, [active, userId, rootId, readState, lastActivityAt, foreground]);
}
