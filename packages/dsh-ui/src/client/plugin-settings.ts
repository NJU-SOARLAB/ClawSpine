import { createElement as h, useEffect, useId, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import type { ClawSpineClientContext, ClientConnectionRpc } from "@clawspine/dsh-runtime/compat/ui-client";

/** Browser projection of the Host-owned settings namespace; no local authority. */
export interface RobotPluginSettings {
  privilegedInfo: boolean;
  observations: { rgb: boolean; depth: boolean; thirdPerson: boolean; joints: boolean; odometry: boolean; contacts: boolean };
  allowSimulationRestart: boolean;
  asyncSimulation: boolean;
  renderQuality: "performance" | "balanced" | "quality";
  logging: { full: boolean; rgb: boolean; depth: boolean; lowFrequencyImages: boolean; lowFrequencyIntervalS: number };
  dashboard: { showDepth: boolean };
}
interface SettingsSnapshot {
  settings?: RobotPluginSettings | undefined;
  environment?: string | undefined;
  capabilities?: { simulationRestart: boolean } | undefined;
  error?: string | undefined;
  saving?: boolean | undefined;
}

export class RobotSettingsStore {
  #snapshot: SettingsSnapshot = {};
  readonly #listeners = new Set<() => void>();
  #revision = 0;
  constructor(readonly rpc: ClientConnectionRpc) {}
  getSnapshot = (): SettingsSnapshot => this.#snapshot;
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  #publish(value: SettingsSnapshot): void {
    if (value.settings && JSON.stringify(value.settings) === JSON.stringify(this.#snapshot.settings)) value = { ...value, settings: this.#snapshot.settings };
    this.#snapshot = value;
    for (const listener of this.#listeners) listener();
  }
  async refresh(signal?: AbortSignal): Promise<void> {
    const revision = this.#revision;
    try {
      const next = await this.#call("settings", {}, signal);
      if (!signal?.aborted && revision === this.#revision) this.#publish(next);
    } catch (error) {
      if (!signal?.aborted && revision === this.#revision) this.#publish({ ...this.#snapshot, error: String(error) });
    }
  }
  async update(settings: RobotPluginSettings): Promise<void> {
    this.#revision++;
    this.#publish({ ...this.#snapshot, saving: true, error: undefined });
    try { this.#publish(await this.#call("settings/update", { settings })); }
    catch (error) { this.#publish({ ...this.#snapshot, saving: false, error: error instanceof Error ? error.message : String(error) }); throw error; }
  }
  start(): () => void {
    const controller = new AbortController();
    const refresh = (): void => { void this.refresh(controller.signal); };
    refresh();
    const timer = setInterval(refresh, 30_000);
    globalThis.addEventListener?.("focus", refresh);
    return () => { controller.abort(); clearInterval(timer); globalThis.removeEventListener?.("focus", refresh); };
  }
  async #call(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<SettingsSnapshot> {
    const response = await this.rpc.call("/clawspine-native", endpoint, payload, signal);
    if (!response.ok) throw new Error(response.error.message);
    const value = response.value as { settings?: RobotPluginSettings; environment?: string; capabilities?: { simulationRestart?: boolean } };
    if (!value.settings || typeof value.settings.dashboard?.showDepth !== "boolean") throw new Error("ClawSpine settings are unavailable in this profile.");
    return { settings: value.settings, environment: value.environment,
      capabilities: { simulationRestart: value.capabilities?.simulationRestart === true } };
  }
}
const stores = new WeakMap<object, RobotSettingsStore>();
export function robotSettingsStore(rpc: ClientConnectionRpc): RobotSettingsStore {
  let store = stores.get(rpc);
  if (!store) { store = new RobotSettingsStore(rpc); stores.set(rpc, store); }
  return store;
}
export function useRobotSettings(rpc: ClientConnectionRpc): SettingsSnapshot {
  const store = robotSettingsStore(rpc);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

const cardStyles = `
[data-clawspine-settings] { border: .5px solid var(--dsw-alias-border-l4, #dce0e6); border-radius: 16px; list-style: none; color: var(--dsw-alias-label-primary, #171a21); background: var(--dsw-alias-bg-layer-3, #f6f8fb); }
[data-clawspine-settings][data-open=true] { background: var(--dsw-alias-bg-layer-2, #fff); border-color: var(--dsw-alias-label-dimmed, #b2bac6); }
[data-clawspine-settings] button { font: inherit; cursor: pointer; }
[data-clawspine-settings] button:disabled { cursor: default; opacity: .4; }
[data-clawspine-settings] button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #246bfd); outline-offset: 1px; }
[data-clawspine-settings-disclosure] { appearance: none; display: flex; align-items: center; gap: 12px; width: 100%; padding: 14px 16px; border: 0; border-radius: 12px; background: transparent; color: inherit; text-align: left; }
[data-clawspine-settings-chevron] { flex: none; transition: transform .16s; color: var(--dsw-alias-label-tertiary, #707887); }
[data-clawspine-settings][data-open=true] [data-clawspine-settings-chevron] { transform: rotate(180deg); }
[data-clawspine-settings-footer] { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 12px; padding: 12px 0 4px; border-top: .5px solid var(--dsw-alias-border-l2, #dce0e6); }
[data-clawspine-settings-action] { appearance: none; border: 1px solid var(--dsw-alias-border-l2, #dce0e6); border-radius: 8px; padding: 5px 14px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #4b5362); background: transparent; }
[data-clawspine-settings-action=save] { border-color: transparent; background: var(--dsw-alias-label-primary, #171a21); color: var(--dsw-alias-bg-layer-3, #fff); }
`;
const rowStyle: CSSProperties = { display: "flex", alignItems: "flex-start", gap: 9, padding: "6px 0", fontSize: 13, cursor: "pointer" };
const helpStyle: CSSProperties = { fontSize: 12, opacity: .7, lineHeight: 1.55, margin: "4px 0 10px" };
function checkbox(label: string, value: boolean, change: (checked: boolean) => void, disabled = false): ReactNode {
  return h("label", { key: label, style: { ...rowStyle, opacity: disabled ? .5 : 1 } },
    h("input", { type: "checkbox", checked: value, disabled, onChange: (event: { currentTarget: HTMLInputElement }) => change(event.currentTarget.checked) }), label);
}

/** Public keyed namespace slot. DSH 0.1.5 exports the PluginCard type, not its
 * component: external cards own their markup. Match its disclosure semantics
 * without importing private components or styling upstream hashed classes. */
export function createClawSpineSettingsCard(ctx: ClawSpineClientContext) {
  const store = robotSettingsStore(ctx.connection.rpc);
  return function ClawSpineSettingsCard(): ReactNode {
    const snapshot = useRobotSettings(ctx.connection.rpc);
    const [draft, setDraft] = useState<RobotPluginSettings>();
    const [saved, setSaved] = useState(false);
    const [open, setOpen] = useState(false);
    const bodyId = useId();
    useEffect(() => { void store.refresh(); }, []);
    useEffect(() => { if (snapshot.settings) setDraft(structuredClone(snapshot.settings)); }, [snapshot.settings]);
    const edit = (change: (settings: RobotPluginSettings) => void): void => {
      setSaved(false); setDraft((current) => { if (!current) return current; const next = structuredClone(current); change(next); return next; });
    };
    const simulation = snapshot.environment === "simulation";
    const busy = snapshot.saving === true;
    const changed = draft !== undefined && JSON.stringify(draft) !== JSON.stringify(snapshot.settings);
    return h("li", { "data-clawspine-settings": "true", "data-open": open },
      h("style", null, cardStyles),
      h("button", { type: "button", "data-clawspine-settings-disclosure": "true", "aria-expanded": open, "aria-controls": bodyId,
        "aria-label": `${open ? "收起设置" : "展开设置"}: ClawSpine`, onClick: () => setOpen(!open) },
        h("span", { style: { display: "flex", flexDirection: "column", gap: 4, flex: 1, minWidth: 0 } },
          h("span", { style: { fontSize: 15, fontWeight: 600, lineHeight: 1.4 } }, "ClawSpine"),
          h("span", { style: { color: "var(--dsw-alias-label-tertiary, #707887)", fontSize: 13, lineHeight: 1.5 } }, `机器人观测、仿真与日志 · ${snapshot.environment ?? "connecting"}`)),
        changed ? h("span", { style: { border: "1px solid var(--dsw-alias-border-l2, #dce0e6)", borderRadius: 5, padding: "2px 5px", fontSize: 11 } }, "未保存") : null,
        h("svg", { "data-clawspine-settings-chevron": "true", "aria-hidden": true, viewBox: "0 0 14 14", width: 14, height: 14, fill: "none" },
          h("path", { d: "M3 5l4 4 4-4", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }))),
      open ? h("div", { id: bodyId, style: { borderTop: "0.5px solid var(--dsw-alias-border-l2, #dce0e6)", margin: "0 16px", padding: "12px 0 8px" } },
      h("p", { style: helpStyle }, "设置由 Host 保存，适用于当前机器人。"),
      !draft ? h("p", { role: "status" }, snapshot.error ?? "Loading ClawSpine settings…") : h("fieldset", { disabled: busy, style: { border: 0, padding: 0, margin: 0, minWidth: 0 } },
        checkbox("允许特权场景信息", draft.privilegedInfo, (checked) => edit((value) => { value.privilegedInfo = checked; })),
        h("p", { style: helpStyle }, "默认仅向模型提供勾选的机器人观测。开启后可读取 Isaac 场景 / 对象信息；这不是对自行编写代码的沙盒隔离。"),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: "0 18px", marginBottom: 10 } },
          ([ ["rgb", "RGB"], ["depth", "深度"], ["thirdPerson", "第三人称"], ["joints", "关节"], ["odometry", "位置 / 里程计"], ["contacts", "接触"] ] as const).map(([key, label]) =>
            checkbox(label, draft.observations[key], (checked) => edit((value) => { value.observations[key] = checked; }), draft.privilegedInfo))),
        checkbox("允许 DSH 重启仿真", draft.allowSimulationRestart, (checked) => edit((value) => { value.allowSimulationRestart = checked; }), !simulation),
        h("p", { style: helpStyle }, "用户可以在原生对话中要求重启。重置场景是新尝试，不代表任务成功。人工停止保留独立恢复入口。"),
        checkbox("异步仿真（模型思考时继续运行）", draft.asyncSimulation, (checked) => edit((value) => { value.asyncSimulation = checked; }), !simulation),
        h("p", { style: helpStyle }, "默认关闭：在动作之间暂停仿真时间。异步开启后，模型思考不会暂停物理世界。"),
        h("label", { style: rowStyle }, "渲染质量", h("select", {
          value: draft.renderQuality, disabled: !simulation,
          onChange: (event: { currentTarget: HTMLSelectElement }) => { const selected = event.currentTarget.value as RobotPluginSettings["renderQuality"]; edit((value) => { value.renderQuality = selected; }); },
        }, h("option", { value: "performance" }, "性能优先"), h("option", { value: "balanced" }, "均衡"), h("option", { value: "quality" }, "画质优先"))),
        h("p", { style: helpStyle }, "采样频率即时应用；相机分辨率在下次重启仿真时应用。"),
        h("hr", { style: { border: 0, borderTop: "1px solid #8884", margin: "12px 0" } }),
        checkbox("完整传感器日志（高磁盘占用）", draft.logging.full, (checked) => edit((value) => { value.logging.full = checked; })),
        h("div", { style: { display: "flex", gap: 18 } },
          checkbox("RGB / 第三人称图像", draft.logging.rgb, (checked) => edit((value) => { value.logging.rgb = checked; }), !draft.logging.full),
          checkbox("原始深度图", draft.logging.depth, (checked) => edit((value) => { value.logging.depth = checked; }), !draft.logging.full)),
        checkbox("保留低频图像", draft.logging.lowFrequencyImages, (checked) => edit((value) => { value.logging.lowFrequencyImages = checked; })),
        h("label", { style: rowStyle }, "低频间隔（秒）", h("input", { type: "number", min: 1, max: 3600, step: 1, style: { width: 75 }, value: draft.logging.lowFrequencyIntervalS, disabled: !draft.logging.lowFrequencyImages,
          onChange: (event: { currentTarget: HTMLInputElement }) => { const interval = Number(event.currentTarget.value); edit((value) => { value.logging.lowFrequencyIntervalS = interval; }); } })),
        h("p", { style: helpStyle }, "默认不连续落盘传感器流；文字、工具调用及其图片仍保留。修改不会删除已有运行记录。"),
        checkbox("Dashboard 显示深度图", draft.dashboard.showDepth, (checked) => edit((value) => { value.dashboard.showDepth = checked; })),
        h("div", { "data-clawspine-settings-footer": "true" },
          h("span", { role: "status", style: { ...helpStyle, flex: 1 } }, snapshot.error ?? (saved ? "已保存" : "")),
          h("button", { type: "button", "data-clawspine-settings-action": "discard", disabled: !changed || busy, onClick: () => { if (snapshot.settings) setDraft(structuredClone(snapshot.settings)); } }, "撤销更改"),
          h("button", { type: "button", "data-clawspine-settings-action": "save", disabled: !changed || busy, onClick: () => { void store.update(draft).then(() => { setSaved(true); setOpen(false); }, () => setSaved(false)); } }, busy ? "保存中…" : "保存设置")))) : null,
      !open && saved ? h("span", { role: "status", style: { ...helpStyle, display: "block", padding: "0 16px 8px" } }, "已保存") : null);
  };
}
