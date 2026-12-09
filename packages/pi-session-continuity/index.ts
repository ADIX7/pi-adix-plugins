/**
 * Session Continuity Extension
 *
 * Records whether a session was finished or left open, so external launchers
 * can list what needs resuming tomorrow.
 *
 * Features:
 * - State lives in the session transcript as a custom entry ("adix-session-continuity"),
 *   appended on every change; the newest entry wins.
 * - A session starts as "in_progress" (not done) and flips to "done" only when pi
 *   is exited cleanly. A crash, hard kill, or power loss leaves it "in_progress".
 * - /tbc (toggle), /tbc-on, /tbc-off mark a session as "to be continued".
 * - /done and /wip set the finish state by hand.
 * - Powerbar segment "session-continuity" shows the live state.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

/** custom entry type holding the continuity state, appended to the session file */
const CONTINUITY_ENTRY = "adix-session-continuity";

/** powerbar segment id */
const SEGMENT_ID = "session-continuity";

type Status = "in_progress" | "done";

interface Continuity {
  /** Whether the session was exited cleanly. */
  status: Status;
  /** Manual "continue this later" marker. */
  tbc: boolean;
}

interface ContinuityRecord extends Continuity {
  /** ISO timestamp of this write. */
  at: string;
  /** Writing process, for liveness checks. */
  pid: number;
  /** What caused the write: start | resume | new | fork | quit | exit | command. */
  reason: string;
}

function continuityOf(entry: unknown): Continuity | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const record = entry as { type?: unknown; customType?: unknown; data?: unknown };
  if (record.type !== "custom" || record.customType !== CONTINUITY_ENTRY) return undefined;
  const data = record.data as { status?: unknown; tbc?: unknown } | undefined;
  if (!data || typeof data !== "object") return undefined;
  if (data.status !== "in_progress" && data.status !== "done") return undefined;
  return { status: data.status, tbc: data.tbc === true };
}

/**
 * Latest state from every entry of the session, not just the active branch:
 * getBranch() would miss the closing write that happened on another branch,
 * while getEntries() sees them all. Ties go to the later entry in file order.
 */
export function latestContinuity(entries: readonly unknown[]): Continuity {
  let best: { at: number; index: number; value: Continuity } | undefined;
  (entries ?? []).forEach((entry, index) => {
    const value = continuityOf(entry);
    if (!value) return;
    const data = (entry as { data?: { at?: unknown } }).data;
    const stamp = (entry as { timestamp?: unknown }).timestamp;
    const at = Date.parse(typeof data?.at === "string" ? data.at : "")
      || Date.parse(typeof stamp === "string" ? stamp : "")
      || 0;
    if (!best || at >= best.at) best = { at, index, value };
  });
  // Unknown state means the session was never closed: treat it as open.
  return best?.value ?? { status: "in_progress", tbc: false };
}

/** Whether this transcript was ever tracked, so a late-loaded extension can adopt it. */
export function isTracked(entries: readonly unknown[]): boolean {
  return (entries ?? []).some((entry) => continuityOf(entry) !== undefined);
}

export function segmentFor(state: Continuity): {
  id: string;
  text: string | undefined;
  color: string;
} {
  if (state.tbc) return { id: SEGMENT_ID, text: "⏳ TBC", color: "error" };
  if (state.status === "done") return { id: SEGMENT_ID, text: "✓ done", color: "muted" };
  return { id: SEGMENT_ID, text: "⚠ open", color: "warning" };
}

export default function createExtension(pi: ExtensionAPI): void {
  let tracked = false;
  let closed = false;
  // Set once this instance's session has been replaced or the process is closing:
  // pi invalidates the runtime it was created with, so `pi` may no longer be used.
  let detached = false;
  let sessionFile: string | undefined;
  let written: string | undefined;
  let state: Continuity = { status: "in_progress", tbc: false };

  function safeEmit(name: string, data: unknown): void {
    try {
      pi.events.emit(name, data);
    } catch {
      // A runtime torn down by a session replacement, or a powerbar that is
      // already gone, must not break the run: the state itself is on disk.
    }
  }

  safeEmit("powerbar:register-segment", { id: SEGMENT_ID, label: "Session Continuity" });

  function emitSegment(): void {
    safeEmit("powerbar:update", segmentFor(state));
  }

  function write(next: Continuity, reason: string): void {
    state = { status: next.status, tbc: next.tbc };
    if (tracked) {
      // Repeated commands that ask for the state the session already has must
      // not bloat the transcript with identical records.
      const key = `${sessionFile}|${state.status}|${state.tbc}`;
      if (key !== written) {
        const record: ContinuityRecord = {
          ...state,
          at: new Date().toISOString(),
          pid: process.pid,
          reason,
        };
        try {
          pi.appendEntry(CONTINUITY_ENTRY, record);
          // Only a record that reached the transcript may suppress the retry.
          written = key;
        } catch {
          // A session that cannot be written to must not break the run.
        }
      }
    }
    emitSegment();
  }

  // The process exit hook is one-shot per instance: pi emits session_shutdown
  // first ("quit" on exit, otherwise a replacement) and only then invalidates the
  // runtime, so an instance whose session has moved on must drop its hook.
  function onExit(): void {
    if (tracked && !detached) close("exit");
  }

  function detach(): void {
    detached = true;
    process.off("exit", onExit);
  }

  function rememberSession(ctx: ExtensionContext): void {
    try {
      const file = ctx.sessionManager.getSessionFile?.();
      sessionFile = typeof file === "string" ? file : undefined;
    } catch {
      sessionFile = undefined;
    }
  }

  // A session opened before the extension was installed (or loaded later with
  // /reload) never saw session_start: adopt it so it is listable at all.
  function adoptUnlessTracked(ctx: ExtensionContext, reason: string): void {
    if (tracked) return;
    if (ctx.mode !== "tui") return;
    rememberSession(ctx);
    tracked = true;
    closed = false;
    write({ status: "in_progress", tbc: false }, reason);
  }

  // Closing the session is one-shot: /done, the quit hook, and the process exit
  // hook all race for the same transition.
  function close(reason: string): void {
    if (closed) return;
    closed = true;
    write({ status: "done", tbc: state.tbc }, reason);
  }

  function setByCommand(ctx: ExtensionContext, patch: Partial<Continuity>, message: string): void {
    if (!tracked) {
      // Marking a session by hand means it wants to be tracked, even when the
      // extension came into this session after it had already started.
      adoptUnlessTracked(ctx, "command");
      if (!tracked) return;
    }
    const next: Continuity = {
      status: patch.status ?? state.status,
      // An explicit marker wins over the state adoption above just did.
      tbc: patch.tbc ?? state.tbc,
    };
    write(next, "command");
    ctx.ui.notify(message, "info");
  }

  pi.on("session_start", async (event, ctx) => {
    const entries = ctx.sessionManager.getEntries?.() ?? [];

    // An extension reload rebinds to the same session file: rebuild the state,
    // but neither rewrite it nor drop the user's TBC marker. A transcript with
    // no record at all was running before the extension existed, so adopt it.
    if (event?.reason === "reload") {
      if (!isTracked(entries)) {
        adoptUnlessTracked(ctx, "reload");
        return;
      }
      rememberSession(ctx);
      state = latestContinuity(entries);
      closed = state.status === "done" && !state.tbc;
      emitSegment();
      return;
    }
    // Headless runs (print/RPC) are one-shot calls, not sessions to resume.
    if (ctx.mode !== "tui") {
      tracked = false;
      return;
    }
    rememberSession(ctx);
    tracked = true;
    closed = false;
    written = undefined;
    // Opening a session again is continuing it: the TBC marker is spent.
    write({ status: "in_progress", tbc: false }, event?.reason ?? "start");
  });

  // /tree keeps the runtime alive, so the state survives; only the segment needs a nudge.
  pi.on("session_tree", async () => {
    emitSegment();
  });

  pi.on("session_shutdown", async (event) => {
    // "reload" | "new" | "resume" | "fork" replace the runtime while the work
    // carries on; only a quit means the person left the session.
    if (event?.reason === "quit") close("quit");
    // Either way this instance is finished with its session: the replacement
    // instance tracks the work from now on and installs its own exit hook.
    detach();
  });

  // Covers Ctrl+C, Ctrl+D, SIGHUP, and SIGTERM when the hook above is skipped.
  process.on("exit", onExit);

  pi.registerCommand("tbc", {
    description: "Toggle 'to be continued' on this session",
    handler: async (_args, ctx) => {
      closed = false;
      setByCommand(ctx, { status: "in_progress", tbc: !state.tbc },
        state.tbc ? "Session no longer marked to be continued." : "Session marked to be continued.");
    },
  });

  pi.registerCommand("tbc-on", {
    description: "Mark this session as to be continued",
    handler: async (_args, ctx) => {
      closed = false;
      setByCommand(ctx, { status: "in_progress", tbc: true }, "Session marked to be continued.");
    },
  });

  pi.registerCommand("tbc-off", {
    description: "Clear the to-be-continued marker",
    handler: async (_args, ctx) => {
      setByCommand(ctx, { tbc: false }, "Session no longer marked to be continued.");
    },
  });

  pi.registerCommand("done", {
    description: "Mark this session as finished",
    handler: async (_args, ctx) => {
      closed = true;
      setByCommand(ctx, { status: "done" }, "Session marked as done.");
    },
  });

  pi.registerCommand("wip", {
    description: "Mark this session as work in progress (not done)",
    handler: async (_args, ctx) => {
      closed = false;
      setByCommand(ctx, { status: "in_progress" }, "Session marked as not done.");
    },
  });
}
