import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isWeb } from "../../lib/platform";
import { useHostStore, type SshHostProfile, type SshLocalForward } from "../../stores/host-store";
import {
  reconnectRemoteHost,
  removeRemoteHost,
} from "../../lib/remote-host-manager";
import { localHost } from "../../lib/host-transport";
import { clipboardWrite } from "../../lib/clipboard";
import { openUrl } from "../../lib/opener";
import { uid } from "../../lib/uid";
import {
  agentReleasePage,
  sshAgentInstallScript,
  sshCheckCommand,
} from "../../lib/ssh-agent-install-guide";

interface AgentServiceStatus {
  installed: boolean;
  running: boolean;
  managed: boolean;
  version: string | null;
  binaryPath: string;
  servicePath: string;
}

interface AgentRuntimeStatus {
  version: string;
  draining: boolean;
  runningSessions: number;
  databaseBytes: number;
  journalBytes: number;
  checkpointBytes: number;
  droppedJournalChunks: number;
}

export function RemoteHostsTab() {
  const profiles = useHostStore((state) => state.profiles);
  const runtime = useHostStore((state) => state.runtime);
  const addHost = useHostStore((state) => state.addHost);
  const updateHost = useHostStore((state) => state.updateHost);
  const [service, setService] = useState<AgentServiceStatus | null>(null);
  const [agent, setAgent] = useState<AgentRuntimeStatus | null>(null);
  const [maintenance, setMaintenance] = useState("");
  const [maintenanceError, setMaintenanceError] = useState("");
  const [manualInstallHost, setManualInstallHost] = useState<string>();

  async function refreshAgentStatus() {
    try {
      const host = await localHost();
      const [nextService, response] = await Promise.all([
        isWeb ? Promise.resolve(null) : invoke<AgentServiceStatus>("agent_service_status"),
        host.request({ method: "agent_status" }),
      ]);
      setService(nextService);
      if (response.kind === "agent_status") {
        setAgent({
          version: host.hello.agentVersion,
          draining: response.data.draining,
          runningSessions: response.data.running_sessions,
          databaseBytes: response.data.database_bytes,
          journalBytes: response.data.journal_bytes,
          checkpointBytes: response.data.checkpoint_bytes,
          droppedJournalChunks: response.data.dropped_journal_chunks,
        });
      }
    } catch (error) {
      setMaintenanceError(String(error));
    }
  }

  useEffect(() => {
    void refreshAgentStatus();
  }, []);

  async function installService() {
    setMaintenance("Installing…");
    setMaintenanceError("");
    try {
      setService(await invoke<AgentServiceStatus>("install_agent_service"));
      setMaintenance("Installed. This device can now accept SSH attaches.");
      await refreshAgentStatus();
    } catch (error) {
      setMaintenanceError(String(error));
      setMaintenance("");
    }
  }

  async function setDraining(draining: boolean) {
    setMaintenanceError("");
    try {
      const host = await localHost();
      await host.request({ method: "set_draining", params: { draining } });
      setMaintenance(
        draining
          ? "Drain enabled: existing sessions continue; new sessions are blocked."
          : "Drain cancelled."
      );
      await refreshAgentStatus();
    } catch (error) {
      setMaintenanceError(String(error));
    }
  }

  async function restartAgent() {
    setMaintenanceError("");
    try {
      // hot-restart tolerates live sessions: shells restart but each pane
      // inherits its checkpointed scrollback, and the frontend reconnects on
      // its own (no page reload, no drain, no zero-session gate). This is the
      // upgrade path — it lets `running` catch up to an already-installed
      // binary without closing workspaces.
      const live = agent?.runningSessions ?? 0;
      setMaintenance(
        live > 0
          ? `Restarting agent… ${live} session(s) will reconnect with their scrollback.`
          : "Restarting agent…"
      );
      await invoke("hot_restart_agent_service");
      setMaintenance("Agent restarted. Sessions reconnect automatically.");
      await refreshAgentStatus();
    } catch (error) {
      setMaintenanceError(String(error));
      setMaintenance("");
    }
  }

  return (
    <>
      <div className="field">
        <label className="field-label">{isWeb ? "Docker" : "This device"}</label>
        <p className="field-hint">
          {isWeb
            ? "Local workspaces run inside this container."
            : "Install the per-user agent so other yterminal machines can attach over SSH even while this GUI is closed. No TCP port or cloud relay is used."}
        </p>
        <div className="remote-agent-summary">
          <span className={`remote-status ${(isWeb ? agent : service?.running) ? "online" : "offline"}`} />
          <span>
            {isWeb
              ? agent ? "Container agent" : "Container agent unavailable"
              : service?.installed ? service.version || "Agent installed" : "Not installed"}
            {service?.managed ? " · service enabled" : ""}
            {agent ? ` · running ${agent.version}` : ""}
            {agent ? ` · ${agent.runningSessions} live session(s)` : ""}
            {agent?.draining ? " · draining" : ""}
          </span>
        </div>
        {agent && (
          <p className="field-hint">
            DB {formatBytes(agent.databaseBytes)} · journal {formatBytes(agent.journalBytes)} ·
            checkpoints {formatBytes(agent.checkpointBytes)}
            {agent.droppedJournalChunks > 0
              ? ` · ${agent.droppedJournalChunks} dropped journal chunk(s)`
              : ""}
          </p>
        )}
        <div className="remote-agent-actions">
          {!isWeb && (
            <>
              <button className="settings-action-btn" onClick={() => void installService()}>
                {service?.installed ? "Install update" : "Enable Remote Workspaces"}
              </button>
              <button
                className="settings-action-btn"
                onClick={() => void setDraining(!agent?.draining)}
              >
                {agent?.draining ? "Cancel drain" : "Drain"}
              </button>
              <button
                className="settings-action-btn"
                disabled={!service?.managed}
                onClick={() => void restartAgent()}
                title="Restart the agent in place. Live sessions restart but reconnect automatically with their scrollback preserved — use this to finish an update."
              >
                Restart agent
              </button>
            </>
          )}
          <button className="link-btn" onClick={() => void refreshAgentStatus()}>
            Refresh
          </button>
        </div>
        {maintenance && <p className="field-hint">{maintenance}</p>}
        {maintenanceError && (
          <p className="field-hint remote-error">{maintenanceError}</p>
        )}
      </div>

      <div className="field">
        <label className="field-label">SSH workspace hosts</label>
        <p className="field-hint">
          {isWeb ? (
            <>Targets use the container’s <code>~/.ssh/config</code> and <code>known_hosts</code>.
              Connect to a server with a running yterminal-agent.</>
          ) : (
            <>Targets use your existing <code>~/.ssh/config</code>, ssh-agent,
              ProxyJump and known_hosts. yterminal never stores a password or private
              key. Connect / Test downloads a missing Agent on this computer and installs it over SSH.</>
          )}
        </p>
      </div>

      <div className="ai-provider-list">
        {profiles.map((profile) => {
          const state = runtime[profile.id] ?? { status: "offline" as const };
          const helpOpen = manualInstallHost === profile.id;
          const helpId = `ssh-install-help-${profile.id}`;
          const sshCheck = sshCheckCommand(profile.sshTarget);
          const checkCommand = isWeb && sshCheck
            ? `docker compose exec yterminal ${sshCheck}`
            : sshCheck;
          return (
            <div className="ai-provider-card" key={profile.id}>
              <div className="ai-provider-card-head">
                <span className={`remote-status ${state.status}`} />
                <strong>{profile.name || "Remote"}</strong>
                <span className="field-hint" style={{ marginLeft: 6 }}>
                  {state.status}
                  {state.hostname ? ` · ${state.hostname}` : ""}
                  {state.agentVersion ? ` · agent ${state.agentVersion}` : ""}
                </span>
                <button
                  type="button"
                  className="link-btn remote-remove"
                  onClick={() => void removeRemoteHost(profile.id)}
                >
                  Remove
                </button>
              </div>
              <label className="field-label">Name</label>
              <input
                className="select"
                value={profile.name}
                onChange={(event) =>
                  updateHost(profile.id, { name: event.target.value })
                }
              />
              <label className="field-label" style={{ marginTop: 8 }}>
                SSH target
              </label>
              <input
                className="select"
                value={profile.sshTarget}
                disabled={state.status === "connecting"}
                placeholder="office-linux"
                spellCheck={false}
                onChange={(event) =>
                  updateHost(profile.id, { sshTarget: event.target.value })
                }
              />
              {!isWeb && (
                <LocalPortForwards
                  forwards={profile.localForwards ?? []}
                  disabled={state.status === "connecting"}
                  onChange={(localForwards) => updateHost(profile.id, { localForwards })}
                />
              )}
              <div className="remote-agent-actions">
                <button
                  type="button"
                  className="settings-action-btn"
                  disabled={state.status === "connecting"}
                  onClick={() => void reconnectRemoteHost(profile.id, !isWeb)}
                >
                  {state.status === "connecting" ? "Connecting…" : "Connect / Test"}
                </button>
                {!isWeb && (
                  <button
                    type="button"
                    className="settings-action-btn remote-install-help-toggle"
                    aria-label={`Manual Agent installation for ${profile.name || "SSH host"}`}
                    title="Manual Agent installation"
                    aria-expanded={helpOpen}
                    aria-controls={helpId}
                    onClick={() => setManualInstallHost(helpOpen ? undefined : profile.id)}
                  >
                    ?
                  </button>
                )}
              </div>
              {state.message && state.status === "connecting" && (
                <p className="field-hint" role="status">{state.message}</p>
              )}
              {state.message && state.status !== "connecting" && (
                <>
                  <p className="field-hint remote-error">{state.message}</p>
                  {checkCommand && (
                    <div className="remote-ssh-check">
                      <code>{checkCommand}</code>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => void clipboardWrite(checkCommand)}
                      >
                        Copy check command
                      </button>
                    </div>
                  )}
                </>
              )}
              {!isWeb && helpOpen && (
                <RemoteInstallHelp id={helpId} target={profile.sshTarget} />
              )}
            </div>
          );
        })}
      </div>

      <button
        type="button"
        className="settings-action-btn"
        onClick={() => addHost(`Remote ${profiles.length + 1}`, "")}
      >
        + Add SSH host
      </button>
    </>
  );
}

const forwardFields = [
  { key: "bindAddress", label: "Local address", placeholder: "127.0.0.1" },
  { key: "localPort", label: "Local port", placeholder: "8081" },
  { key: "remoteHost", label: "Remote host", placeholder: "localhost" },
  { key: "remotePort", label: "Remote port", placeholder: "Same as local" },
] as const;

function LocalPortForwards({ forwards, disabled, onChange }: {
  forwards: NonNullable<SshHostProfile["localForwards"]>;
  disabled: boolean;
  onChange: (forwards: NonNullable<SshHostProfile["localForwards"]>) => void;
}) {
  function addForward() {
    onChange([...forwards, {
      id: uid("forward"),
      bindAddress: "",
      localPort: "",
      remoteHost: "",
      remotePort: "",
    }]);
  }

  function updateForward(id: string, field: keyof SshLocalForward, value: string) {
    onChange(forwards.map((forward) =>
      forward.id === id ? { ...forward, [field]: value } : forward
    ));
  }

  return (
    <fieldset className="remote-forwards" disabled={disabled}>
      <legend className="field-label">Local port forwarding</legend>
      {forwards.map((forward, index) => (
        <div className="remote-forward-row" key={forward.id}>
          {forwardFields.map(({ key, label, placeholder }) => (
            <label className="remote-forward-field" key={key}>
              <span>{label}</span>
              <input
                className="select"
                value={forward[key]}
                placeholder={placeholder}
                spellCheck={false}
                onChange={(event) => updateForward(forward.id, key, event.target.value)}
              />
            </label>
          ))}
          <button
            type="button"
            className="link-btn"
            aria-label={`Remove forwarding rule ${index + 1}`}
            onClick={() => onChange(forwards.filter((item) => item.id !== forward.id))}
          >
            Remove
          </button>
        </div>
      ))}
      <button type="button" className="link-btn" onClick={addForward}>+ Add forward</button>
      {forwards.length > 0 && (
        <p className="field-hint">Only the local port is required. Apply changes with Connect / Test.</p>
      )}
    </fieldset>
  );
}

function RemoteInstallHelp({ id, target }: { id: string; target: string }) {
  const panel = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState<{ target: string; message: string }>();
  const script = sshAgentInstallScript(target, __APP_VERSION__);

  useEffect(() => {
    panel.current?.scrollIntoView({ block: "nearest" });
  }, []);

  async function copyScript(text: string) {
    try {
      await clipboardWrite(text);
      setFeedback({ target, message: "Script copied." });
    } catch {
      setFeedback({ target, message: "Clipboard unavailable. Select and copy the script below." });
    }
  }

  async function openRelease() {
    try {
      await openUrl(agentReleasePage(__APP_VERSION__));
    } catch {
      setFeedback({ target, message: "Could not open the release page." });
    }
  }

  return (
    <section ref={panel} className="remote-install-help" id={id} aria-labelledby={`${id}-title`}>
      <strong id={`${id}-title`}>Install Agent manually</strong>
      {script ? (
        <p>
          Paste the script into a local Bash or Zsh terminal. It detects the SSH host’s platform,
          downloads Agent v{__APP_VERSION__} from the release assets, and uploads it over SSH.
          This works when the GitHub API is rate-limited. Then retry <b>Connect / Test</b>.
        </p>
      ) : <p>Enter a valid SSH target to generate the script.</p>}
      <div className="remote-agent-actions">
        {script && (
          <button type="button" className="settings-action-btn" onClick={() => void copyScript(script)}>
            Copy install script
          </button>
        )}
        <button type="button" className="link-btn" onClick={() => void openRelease()}>
          Open release assets
        </button>
      </div>
      {feedback?.target === target && <p role="status">{feedback.message}</p>}
      {script && (
        <>
          <pre tabIndex={0} aria-label="Manual Agent installation script"><code>{script}</code></pre>
          <p>
            Already downloaded the archive? Run <code>export YTERMINAL_AGENT_ARCHIVE="/path/to/agent.tar.gz"</code>
            {" "}before pasting. Export <code>YTERMINAL_AGENT_SHA256</code> to check a known digest.
          </p>
        </>
      )}
    </section>
  );
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}
