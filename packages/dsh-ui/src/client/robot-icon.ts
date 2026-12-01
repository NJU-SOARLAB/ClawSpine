import type { ReactNode } from "react";
import { createElement as h } from "react";

/** Small dependency-free robot glyph for native DSH chrome. */
export function robotIcon(size = 16, color = "currentColor"): ReactNode {
  return h("svg", {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    "aria-hidden": "true",
    focusable: "false",
    style: { display: "block", flex: "none" },
  },
  h("path", { d: "M12 4V2.5M9.5 2.5h5", stroke: color, strokeWidth: 1.7, strokeLinecap: "round" }),
  h("rect", { x: 4, y: 5, width: 16, height: 13, rx: 5, stroke: color, strokeWidth: 1.7 }),
  h("circle", { cx: 9, cy: 11, r: 1.35, fill: color }),
  h("circle", { cx: 15, cy: 11, r: 1.35, fill: color }),
  h("path", { d: "M8.5 15h7M4 10H2.5v4H4M20 10h1.5v4H20M8 18v3M16 18v3", stroke: color, strokeWidth: 1.7, strokeLinecap: "round" }));
}

export function robotDisplayName(robotId: string): string {
  return /^g1(?:\b|[-_])/i.test(robotId) || robotId.toLowerCase() === "g1"
    ? "G1 Robot"
    : robotId;
}
