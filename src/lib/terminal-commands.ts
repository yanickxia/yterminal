// Read and drive a live pane on behalf of the UI: terminal text for the AI
// sidebar and agent overview, buffer search, and the AI agent's
// run-a-command primitive. Split from terminal-manager.

import { cleanTerminalText, stripAnsi } from "./terminal-text";
import {
  makeSentinel,
  parseResult,
  sentinelCommand,
  scrubCommandEcho,
} from "./agent-run";
import { fitSession, sessions } from "./terminal-session";

/** Raw output kept while an AI agent command runs (the result is trimmed). */
const RUN_COMMAND_MAX_RAW = 1024 * 1024;
/** Characters before a new chunk searched for the command's sentinel line. */
const SENTINEL_WINDOW = 256;

/** Decorations used to highlight search hits in the terminal viewport. */
function searchDecorations() {
  return {
    decorations: {
      matchBackground: "#7aa2f7",
      matchOverviewRuler: "#7aa2f7",
      activeMatchBackground: "#ff9e64",
      activeMatchColorOverviewRuler: "#ff9e64",
    },
  };
}

/**
 * Serialize a tab's terminal buffer to clean plain text for the AI sidebar.
 * Returns "" when the session doesn't exist. Escapes/control chars are stripped
 * and the result is capped to the most recent `maxChars` (tail-biased, since
 * the newest output is the most relevant context).
 */
export function getSessionText(tabId: string, maxChars = 12000): string {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return "";
  try {
    // Only the tail survives the cap, so serialize just enough history
    // instead of the whole (possibly unlimited) scrollback.
    const rows = Math.ceil(maxChars / Math.max(20, s.term.cols)) * 2;
    return cleanTerminalText(s.serialize.serialize({ scrollback: rows }), maxChars);
  } catch {
    return "";
  }
}

/** The last `lines` rendered rows of a pane as plain text (no serialization). */
export function getSessionTail(tabId: string, lines: number): string {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return "";
  const buffer = s.term.buffer.active;
  const end = buffer.length;
  const rows: string[] = [];
  for (let row = Math.max(0, end - lines); row < end; row++) {
    rows.push(buffer.getLine(row)?.translateToString(true) ?? "");
  }
  while (rows.length > 0 && rows[rows.length - 1].trim() === "") rows.pop();
  return rows.join("\n");
}

/** Result of an agent-run command: captured output plus the shell exit code. */
export interface RunCommandResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
}

/**
 * Run a shell command in a pane on the AI agent's behalf and capture its
 * output. This is the P3 execution primitive: the command is injected straight
 * into the PTY, bracketed by a unique sentinel that also carries `$?`.
 * We tap `pty.onData` until the sentinel appears (or the timeout elapses),
 * then strip escapes, drop the echoed command + sentinel lines, and return the
 * middle. Best-effort by design — output may include prompt noise, which is
 * acceptable as an LLM tool result. The pure parsing lives in `agent-run.ts`.
 *
 * Safety is enforced by the caller (the sidebar shows an approval gate before
 * this is ever invoked); this function does not decide whether to run.
 */
export async function runCommandInPane(
  tabId: string,
  command: string,
  timeoutMs = 30000
): Promise<RunCommandResult> {
  const s = sessions.get(tabId);
  if (!s || s.disposed || s.exited) {
    return Promise.resolve({ output: "", exitCode: null, timedOut: false });
  }
  if (s.pty.readOnly) {
    try {
      await s.pty.takeControl();
      fitSession(tabId);
    } catch (error) {
      return {
        output: `Unable to take control of the remote workspace: ${String(error)}`,
        exitCode: null,
        timedOut: false,
      };
    }
    if (s.pty.readOnly) {
      return {
        output: "Remote workspace is still read-only after taking control.",
        exitCode: null,
        timedOut: false,
      };
    }
  }
  const sentinel = makeSentinel();
  const decoder = new TextDecoder();

  return new Promise<RunCommandResult>((resolve) => {
    let raw = "";
    let settled = false;
    let timer: number | undefined;
    const finalize = (timedOut: boolean): RunCommandResult => {
      const cleaned = stripAnsi(raw);
      const parsed = parseResult(cleaned, sentinel, command);
      return {
        output: parsed.done ? parsed.output : scrubCommandEcho(cleaned, command),
        exitCode: parsed.exitCode,
        timedOut: timedOut && !parsed.done,
      };
    };

    const finish = (result: RunCommandResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      try {
        sub.dispose();
      } catch {
        /* already disposed */
      }
      resolve(result);
    };

    const sub = s.pty.onData((data: Uint8Array) => {
      const chunk = decoder.decode(data, { stream: true });
      raw += chunk;
      if (raw.length > RUN_COMMAND_MAX_RAW) raw = raw.slice(-RUN_COMMAND_MAX_RAW);
      // Look for the sentinel only around the newest bytes; parsing the whole
      // accumulated output on every chunk was quadratic for large outputs.
      const recent = stripAnsi(raw.slice(-(chunk.length + SENTINEL_WINDOW)));
      if (sentinel.re.test(recent)) finish(finalize(false));
    });

    timer = window.setTimeout(() => finish(finalize(true)), timeoutMs);

    // Inject: run the command, then print the sentinel with its exit status.
    try {
      s.pty.write(`${command}\n${sentinelCommand(sentinel.marker)}\r`);
    } catch {
      finish({ output: "", exitCode: null, timedOut: false });
    }
  });
}

/** Find the next occurrence of `query` in a tab's terminal. */
export function searchNext(tabId: string, query: string): boolean {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return false;
  try {
    return s.search.findNext(query, searchDecorations());
  } catch {
    return false;
  }
}

/** Find the previous occurrence of `query` in a tab's terminal. */
export function searchPrevious(tabId: string, query: string): boolean {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return false;
  try {
    return s.search.findPrevious(query, searchDecorations());
  } catch {
    return false;
  }
}

/** Clear any active search highlight. */
export function clearSearch(tabId: string) {
  const s = sessions.get(tabId);
  if (!s || s.disposed) return;
  try {
    s.search.clearDecorations();
  } catch {
    /* ignore */
  }
}
