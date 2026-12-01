import type { ReactNode } from "react";
import { createElement as h } from "react";
import type { ChatNodeViewProps } from "@clawspine/dsh-runtime/compat/ui-client";
import type { ClawSpineLifecycleData } from "../types.js";

const palette = {
  raised: "var(--dsw-alias-bg-layer-1, #f6f8fb)",
  border: "var(--dsw-alias-border-l2, #dfe3ea)",
  text: "var(--dsw-alias-label-primary, #171a21)",
  muted: "var(--dsw-alias-label-tertiary, #707887)",
  accent: "var(--dsw-alias-state-business-primary, #246bfd)",
};

/** Replayable ClawSpine terminal/lifecycle row inside DSH's native Chat. */
export function LifecycleNodeView(
  { node }: ChatNodeViewProps<"clawspine-lifecycle">,
): ReactNode {
  const data: ClawSpineLifecycleData = node.data;
  const color = data.phase === "failed"
    ? "var(--dsw-alias-state-error-primary, #d92d20)"
    : data.phase === "succeeded"
      ? "var(--dsw-alias-state-success-primary, #16a05d)"
      : palette.accent;
  return h("article", {
    style: {
      border: `1px solid ${palette.border}`,
      borderLeft: `3px solid ${color}`,
      borderRadius: 8,
      padding: "9px 11px",
      margin: "6px 0",
      color: palette.text,
      background: palette.raised,
    },
  },
  h("div", { style: { display: "flex", justifyContent: "space-between", gap: 8 } },
    h("strong", null, data.label),
    h("span", { style: { color } }, data.phase),
  ),
  h("div", { style: { color: palette.muted, marginTop: 4 } },
    `${data.toolName} · ${data.correlationId ?? data.callId}${data.outcome === undefined ? "" : ` · ${data.outcome}`}`,
  ),
  data.reason === undefined ? null : h("div", { style: { marginTop: 4 } }, data.reason),
  data.completedAtMs === undefined ? null : h("div", { style: { color: palette.muted, marginTop: 4 } },
    `${Math.max(0, data.completedAtMs - data.startedAtMs)} ms`));
}
