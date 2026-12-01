// First-party bridge to agent introspection: the owner daemon's process_tree
// and the GUI's process_env command (src-tauri/src/process.rs). Thin wrappers over `invoke`, mirroring the shape of
// pty.ts / opener.ts so the IPC surface stays centralized and mockable in
// vitest. No logic here — classification and resume-command building live in
// the pure agent-detect.ts.

import { invoke } from "@tauri-apps/api/core";
import {
  isRemoteWorkspace,
  transportForWorkspace,
} from "./workspace-sync";

/** Capture environment from the exact process chosen by the local owner. */
export async function paneAgentEnv(
  workspaceId: string,
  sessionId: string,
  instanceId: string
): Promise<Record<string, string> | undefined> {
  if (isRemoteWorkspace(workspaceId)) return;
  try {
    const response = await transportForWorkspace(workspaceId)?.request({
      method: "process_tree",
      params: { session_id: sessionId },
    });
    if (response?.kind !== "processes") return;
    const process = response.data.agent_process;
    if (process?.instanceId !== instanceId) return;
    return await processEnv(process.pid, workspaceId);
  } catch {
    return;
  }
}

/**
 * Read environment variables for a process by pid. Used to capture the env
 * config (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, etc.) the user's launcher
 * alias set on a coding-agent process, so we can replay it on resume without
 * knowing the alias name.
 */
export async function processEnv(
  pid: number,
  workspaceId?: string
): Promise<Record<string, string>> {
  // Environment values may contain API tokens. They are intentionally never
  // exposed by the SSH agent protocol; a remote client receives only the
  // public agent kind/command/session summary stored in the workspace.
  if (workspaceId && isRemoteWorkspace(workspaceId)) return {};
  try {
    const pairs = await invoke<Array<[string, string]>>("process_env", { pid });
    const env: Record<string, string> = {};
    for (const [k, v] of pairs) env[k] = v;
    return env;
  } catch {
    return {};
  }
}
