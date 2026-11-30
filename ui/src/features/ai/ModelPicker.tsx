/** @part-of ui.ai */
import { useEffect, useState } from "react";

import { aiModels, type AiSettings, aiSettings, changeAiConfig, onAiSettings } from "../../bridge/ai";
import { Icon } from "../../shell/Icon";
import { useStore } from "../../shell/store";
import { app, notify } from "../../shell/workspace";

const PROVIDERS = { anthropic: "Claude", openai: "OpenAI-compatible", chatgpt: "ChatGPT plan" } as const;
/** What an empty model setting means for each provider. */
const DEFAULT_MODEL = { anthropic: "Claude Opus 5.5", openai: "", chatgpt: "" } as const;

/** The model the next message goes to, chosen in the chat box. The provider and its key stay in Settings. */
export function ModelPicker() {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  // The provider or key may have changed while the settings dialog was open.
  const settingsOpen = useStore(app, (s) => s.settings !== null);

  useEffect(() => {
    if (settingsOpen) return;
    setModels(null);
    void aiSettings().then(setSettings, () => setSettings(null));
  }, [settingsOpen]);
  // Another window changed the provider, the address or the model: a list made for the old ones goes.
  useEffect(
    () =>
      onAiSettings(() => {
        void aiSettings().then((now) => {
          setSettings((was) => {
            if (was && (was.config.provider !== now.config.provider || was.config.base_url !== now.config.base_url)) {
              setModels(null);
              setOpen(false);
            }
            return now;
          });
        }, () => {});
      }),
    [],
  );
  // A ChatGPT plan with no model takes the first one the plan recommends. Listing them is what
  // chooses and saves it (in Rust); here it is only read back and shown.
  useEffect(() => {
    if (!settings || settings.config.provider !== "chatgpt" || !settings.keys.chatgpt || settings.config.model) return;
    let stale = false;
    void aiModels()
      .then(async (list) => ({ list, now: await aiSettings() }))
      .then(({ list, now }) => {
        if (stale) return;
        setModels(list);
        if (now.config.model) setSettings(now);
      }, () => undefined);
    return () => {
      stale = true;
    };
  }, [settings]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);

  if (!settings) return <span />;
  const { config } = settings;
  const ready = settings.keys[config.provider];
  const fallback = DEFAULT_MODEL[config.provider];
  const toSettings = () => {
    setOpen(false);
    app.set({ settings: "assistant" });
  };
  const toggle = () => {
    setOpen((o) => !o);
    setFilter("");
    if (!open && ready && models === null) {
      setProblem(null);
      void aiModels().then(setModels, (e) => {
        setModels([]);
        setProblem(e instanceof Error ? e.message : String(e));
      });
    }
  };
  // The model was chosen for the provider and address this list was made for. When those are
  // no longer the saved ones Rust keeps what is saved, and the picker shows that again.
  const choose = (model: string) => {
    setSettings({ ...settings, config: { ...config, model } });
    setOpen(false);
    void changeAiConfig({ model }, "", config).catch((e) => {
      notify(e instanceof Error ? e.message : String(e));
      setModels(null);
      void aiSettings().then(setSettings, () => setSettings(null));
    });
  };

  const wanted = filter.trim();
  const shown = (models ?? []).filter((m) => m.toLowerCase().includes(wanted.toLowerCase()));
  const typed = wanted && !(models ?? []).includes(wanted);

  return (
    <div className="ai-model" onMouseDown={(e) => e.stopPropagation()}>
      <button className={`ai-model-chip${open ? " open" : ""}`} title="Choose a model" onClick={toggle}>
        <span className="tree-name">{ready ? config.model || fallback || "Choose a model" : "Set up the assistant"}</span>
        <Icon name="down" size={12} />
      </button>
      {open && (
        <div className="ai-model-menu">
          {ready ? (
            <>
              <input autoFocus placeholder="Find or type a model" value={filter} spellCheck={false} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.key === "Enter" && wanted && choose(shown[0] ?? wanted)} />
              <div className="ai-model-list">
                {fallback && !wanted && (
                  <button onClick={() => choose("")}>
                    <span className="tree-name">{fallback}</span>
                    <small>Default</small>
                    {!config.model && <Icon name="check" size={14} />}
                  </button>
                )}
                {shown.map((m) => (
                  <button key={m} onClick={() => choose(m)}>
                    <span className="tree-name">{m}</span>
                    {m === config.model && <Icon name="check" size={14} />}
                  </button>
                ))}
                {typed && (
                  <button onClick={() => choose(wanted)}>
                    <span className="tree-name">Use “{wanted}”</span>
                  </button>
                )}
                {models === null && <p>Loading models…</p>}
                {models !== null && shown.length === 0 && !typed && !fallback && <p>{problem ?? "No models listed. Type a model's name."}</p>}
              </div>
            </>
          ) : (
            <p className="ai-model-setup">{config.provider === "chatgpt" ? "Sign in with ChatGPT to choose a model." : "Add your key to choose a model."}</p>
          )}
          <footer>
            <span>{PROVIDERS[config.provider]}</span>
            <button onClick={toSettings}>{ready ? "Change provider" : "Open settings"}</button>
          </footer>
        </div>
      )}
    </div>
  );
}
