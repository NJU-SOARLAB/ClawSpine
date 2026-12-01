import { createElement as h, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { ClientConnectionRpc } from "@clawspine/dsh-runtime/compat/ui-client";
import { useRobotSettings } from "./plugin-settings.js";

const buttonStyle: CSSProperties = {
  border: "1px solid currentColor", background: "var(--dsw-alias-bg-base, #fff)",
  borderRadius: 7, padding: "6px 10px", cursor: "pointer", font: "inherit",
};
type Phase = "idle" | "pending" | "done" | "error";

/** Human controls use the existing authenticated native service. They do not
 * submit an agent prompt, create another robot API, or replay cancelled motion. */
export function NativeRobotControls({ rpc, latched }: {
  readonly rpc: ClientConnectionRpc;
  readonly latched: boolean;
}): ReactNode {
  const settings = useRobotSettings(rpc);
  const [stop, setStop] = useState<Phase>("idle");
  const [recovery, setRecovery] = useState<{ kind: "resume" | "restart"; phase: Phase }>();
  const [message, setMessage] = useState("");
  const stopRevision = useRef(0);
  const recovering = useRef(false);
  const pending = recovery?.phase === "pending";
  const canReset = settings.environment === "simulation" && settings.capabilities?.simulationRestart === true;

  const recover = async (kind: "resume" | "restart"): Promise<void> => {
    if (recovering.current) return;
    recovering.current = true;
    const revision = stopRevision.current;
    setRecovery({ kind, phase: "pending" });
    setMessage(kind === "restart" ? "重置整个仿真中；原生会话与记录保留，等待机器人重新连接…" : "正在恢复并重新检查机器人状态…");
    try {
      const response = await rpc.call("/clawspine-native", kind, {});
      if (!response.ok) throw new Error(response.error.message);
      setRecovery({ kind, phase: "done" });
      // A newer human Stop must never be visually cleared by an older reply.
      if (stopRevision.current === revision) {
        setStop("idle");
        setMessage(kind === "restart" ? "仿真已重置；这是新的尝试，会话与历史记录未清除，不会重放动作。" : "机器人已恢复；不会重放动作。");
      }
    } catch (error) {
      setRecovery({ kind, phase: "error" });
      if (stopRevision.current === revision) setMessage(`${kind === "restart" ? "重置" : "恢复"}失败：${error instanceof Error ? error.message : String(error)}`);
    } finally { recovering.current = false; }
  };

  return h("div", { "data-clawspine-native-controls": "true", style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 7 } },
    h("button", {
      type: "button", "aria-label": "Stop robot", disabled: stop === "pending",
      style: { ...buttonStyle, color: "var(--dsw-alias-state-error-primary, #d92d20)" },
      onClick: async () => {
        stopRevision.current++;
        setStop("pending"); setMessage("正在停止机器人…");
        try {
          const response = await rpc.call("/clawspine-native", "stop", {});
          if (!response.ok) throw new Error(response.error.message);
          setStop("done"); setMessage("人工停止已锁存；使用 Resume 或 Reset simulation 可显式恢复。");
        } catch (error) { setStop("error"); setMessage(`停止失败：${error instanceof Error ? error.message : String(error)}`); }
      },
    }, stop === "pending" ? "Stopping…" : stop === "error" ? "Stop failed · retry" : "Stop robot"),
    latched || stop === "done" || (recovery?.kind === "resume" && recovery.phase === "error") ? h("button", {
      type: "button", "aria-label": "Resume robot", disabled: pending || stop === "pending",
      title: "Release stop and revalidate health. Does not replay motion or reset the scene.",
      style: { ...buttonStyle, color: "var(--dsw-alias-state-business-primary, #246bfd)" },
      onClick: () => { void recover("resume"); },
    }, pending && recovery.kind === "resume" ? "Resuming…" : "Resume robot") : null,
    canReset ? h("button", {
      type: "button", "aria-label": "Reset simulation", disabled: pending || stop === "pending" || !settings.settings?.allowSimulationRestart,
      title: settings.settings?.allowSimulationRestart
        ? "Reset the entire owned simulation (robot and scene objects). Keep the DSH session, code and evidence. Starts a new attempt; no motion replay."
        : "Simulation restart is disabled in Settings → Plugins → ClawSpine.",
      style: { ...buttonStyle, color: "var(--dsw-alias-label-secondary, #4b5362)", opacity: pending || !settings.settings?.allowSimulationRestart ? .5 : 1 },
      onClick: () => { void recover("restart"); },
    }, pending && recovery.kind === "restart" ? "Resetting simulation…" : "Reset simulation") : null,
    message ? h("span", { role: "status", style: { flexBasis: "100%", fontSize: 11, color: "var(--dsw-alias-label-secondary, #4b5362)", maxWidth: 440 } }, message) : null);
}
