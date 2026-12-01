// Capture the environment a coding agent was launched with, so a restored
// pane can resume it with the same endpoint and model settings. Split from
// terminal-manager, which runs it on the autosave tick.

import { paneAgentEnv } from "./agent";
import { locatePane, sessions } from "./terminal-session";

/**
 * Walk every live session, detect whether a coding agent (claude/codex/
 * opencode) is currently running in its shell, and persist enough to resume it
 * on next launch: the agent kind, the literal launch token the user typed
 * (preserving an alias), and the agent's current on-disk session id. Presence
 * and its process generation remain authoritative on the owner daemon.
 */
let agentSnapshotPromise: Promise<void> | null = null;

/**
 * Env-var name prefixes captured from the running agent process and replayed
 * on resume. Covers the keys an alias-style launcher typically sets to route
 * a coding agent at a custom endpoint / model — ANTHROPIC_* / CLAUDE_* for
 * Claude Code, CODEX_* / OPENAI_* for Codex (OpenAI compat), OPENCODE_* for
 * OpenCode. Captured values may include AUTH_TOKEN-style secrets; persisted at
 * the same security level as the user's shell-rc config.
 */
const AGENT_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "OPENAI_",
  "OPENCODE_",
];

function filterAgentEnv(
  env: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (AGENT_ENV_PREFIXES.some((p) => k.startsWith(p))) out[k] = v;
  }
  return out;
}
/** Keep local resume environment tied to the daemon's process generation. */
export async function snapshotAllAgents() {
  if (agentSnapshotPromise) return agentSnapshotPromise;
  agentSnapshotPromise = (async () => {
    const entries = Array.from(sessions.entries());
    await Promise.all(
      entries.map(async ([paneId, session]) => {
        if (session.disposed || session.exited || session.pty.readOnly) return;
        const located = locatePane(paneId);
        const instanceId = located?.leaf.agent?.instanceId;
        const sessionId = session.pty.sessionId;
        if (!located || !sessionId || !instanceId) return;
        // A process's environment is fixed at exec; one capture per agent
        // process generation is enough.
        if (located.leaf.agent?.env) return;

        const rawEnv = await paneAgentEnv(located.workspaceId, sessionId, instanceId);
        if (!rawEnv || session.disposed || session.exited || session.pty.sessionId !== sessionId) return;
        located.store.setPaneAgentEnv(
          located.workspaceId,
          located.tabId,
          paneId,
          instanceId,
          filterAgentEnv(rawEnv)
        );
      })
    );
  })().finally(() => {
    agentSnapshotPromise = null;
  });
  return agentSnapshotPromise;
}
