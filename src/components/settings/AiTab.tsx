import {
  useSettingsStore,
  PROVIDER_PRESETS,
  type AiProviderKind,
} from "../../stores/settings-store";

export function AiTab() {
  const providers = useSettingsStore((s) => s.aiProviders);
  const activeId = useSettingsStore((s) => s.activeAiProviderId);
  const addProvider = useSettingsStore((s) => s.addAiProvider);
  const updateProvider = useSettingsStore((s) => s.updateAiProvider);
  const removeProvider = useSettingsStore((s) => s.removeAiProvider);
  const setActive = useSettingsStore((s) => s.setActiveAiProvider);

  // Switching a card's protocol: if its base URL / model were left at the old
  // kind's preset (i.e. the user never customized them), swap them to the new
  // kind's preset so the row is immediately usable. Otherwise leave the user's
  // values untouched — only the protocol flips.
  function changeKind(
    p: { id: string; kind: AiProviderKind; baseUrl: string; model: string },
    next: AiProviderKind
  ) {
    if (next === p.kind) return;
    const from = PROVIDER_PRESETS[p.kind];
    const to = PROVIDER_PRESETS[next];
    const patch: Partial<{
      kind: AiProviderKind;
      baseUrl: string;
      model: string;
    }> = { kind: next };
    if (!p.baseUrl.trim() || p.baseUrl.trim() === from.baseUrl)
      patch.baseUrl = to.baseUrl;
    if (!p.model.trim() || p.model.trim() === from.model) patch.model = to.model;
    updateProvider(p.id, patch);
  }

  return (
    <>
      <div className="field">
        <label className="field-label">AI providers</label>
        <p className="field-hint">
          Configure one or more model endpoints for the AI sidebar. Pick a
          protocol per provider — <b>OpenAI-compatible</b> (OpenAI, Azure,
          Groq, OpenRouter, local llama.cpp…) or <b>Anthropic</b> (the Claude
          Messages API). API keys are stored locally and are never written to
          the syncable JSON config.
        </p>
      </div>

      {providers.length === 0 && (
        <div className="field">
          <p className="field-hint">No providers yet. Add one below.</p>
        </div>
      )}

      {providers.map((p) => {
        const isAnthropic = p.kind === "anthropic";
        const endpoint =
          (p.baseUrl.trim().replace(/\/+$/, "") || "…") +
          (isAnthropic ? "/v1/messages" : "/chat/completions");
        return (
          <div
            key={p.id}
            className={
              "field ai-provider-card" +
              (activeId === p.id ? " active" : "")
            }
          >
            <div className="ai-provider-head">
              <label className="checkbox-label ai-provider-active">
                <input
                  type="radio"
                  name="ai-active-provider"
                  checked={activeId === p.id}
                  onChange={() => setActive(p.id)}
                />
                Active
              </label>
              <div className="ai-provider-kind">
                <select
                  className="select"
                  value={p.kind}
                  onChange={(e) =>
                    changeKind(p, e.target.value as AiProviderKind)
                  }
                  title="API protocol this provider speaks"
                >
                  <option value="openai">OpenAI-compatible</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </div>
              <button
                type="button"
                className="link-btn"
                onClick={() => removeProvider(p.id)}
                title="Remove this provider"
              >
                remove
              </button>
            </div>

            <div className="ai-provider-field">
              <label className="ai-field-label">Name</label>
              <input
                type="text"
                className="select"
                placeholder={isAnthropic ? "Anthropic" : "OpenAI"}
                value={p.name}
                onChange={(e) => updateProvider(p.id, { name: e.target.value })}
                spellCheck={false}
              />
            </div>

            <div className="ai-provider-field">
              <label className="ai-field-label">Base URL</label>
              <input
                type="text"
                className="select"
                placeholder={PROVIDER_PRESETS[p.kind].baseUrl}
                value={p.baseUrl}
                onChange={(e) =>
                  updateProvider(p.id, { baseUrl: e.target.value })
                }
                spellCheck={false}
              />
              <p className="ai-field-endpoint">
                Requests go to <code>{endpoint}</code>
              </p>
            </div>

            <div className="ai-provider-field">
              <label className="ai-field-label">Model</label>
              <input
                type="text"
                className="select"
                placeholder={PROVIDER_PRESETS[p.kind].model}
                value={p.model}
                onChange={(e) =>
                  updateProvider(p.id, { model: e.target.value })
                }
                spellCheck={false}
              />
            </div>

            <div className="ai-provider-field">
              <label className="ai-field-label">
                API key {isAnthropic ? "(x-api-key)" : "(Bearer)"}
              </label>
              <input
                type="password"
                className="select"
                placeholder={isAnthropic ? "sk-ant-…" : "sk-…"}
                value={p.apiKey}
                onChange={(e) =>
                  updateProvider(p.id, { apiKey: e.target.value })
                }
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          </div>
        );
      })}

      <div className="field ai-provider-add">
        <button type="button" onClick={() => addProvider("openai")}>
          + OpenAI-compatible
        </button>
        <button type="button" onClick={() => addProvider("anthropic")}>
          + Anthropic
        </button>
      </div>
    </>
  );
}
