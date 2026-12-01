import { createRequire } from "node:module";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderRobotDashboard } from "../src/client/dashboard.js";
import { normalizeTelemetrySnapshot } from "../src/normalize.js";

describe("native multi-camera Dashboard", () => {
  it("switches actual sensor URLs, retains sensor selection across frames, and clears revoked cameras", async () => {
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    vi.stubGlobal("window", window); vi.stubGlobal("document", window.document);
    vi.stubGlobal("navigator", { userAgent: "node" }); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { createRoot } = createRequire(import.meta.url)("react-dom/client") as {
      createRoot(node: Element): { render(node: ReactNode): void; unmount(): void };
    };
    const container = window.document.getElementById("root")!, root = createRoot(container);
    const now = Date.now();
    const render = (cameras: string[], frame: number) => renderRobotDashboard(normalizeTelemetrySnapshot({
      robotId: "dual-arm-test", revision: frame, capturedAtMs: now, observedAtMs: now, synchronized: true,
      state: { media: cameras.map(cameraId => ({ kind: "rgb", cameraId, url: `/clawspine/media/${cameraId}-${frame}`,
        mediaType: "image/png", width: 320, height: 240, capturedAtMs: cameraId === "wrist-left" ? now - 10000 : now })),
      joints: { left_arm_joint_0: 0 }, safety: { state: "ACTIVE" }, resourceLocks: [] },
    }), { showDepth: false });
    const choose = async (cameraId: string) => {
      const select = container.querySelector('select[aria-label="RGB camera"]')!;
      await act(async () => {
        (select.querySelector(`option[value="${cameraId}"]`)! as HTMLOptionElement).selected = true;
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
    };
    try {
      await act(async () => { root.render(render(["head", "wrist-left", "wrist-right"], 1)); });
      expect([...container.querySelectorAll('select[aria-label="RGB camera"] option')].map(option => option.textContent))
        .toEqual(["head", "wrist-left", "wrist-right"]);
      expect(container.querySelector("img")?.getAttribute("src")).toBe("/clawspine/media/head-1");
      expect(container.querySelector('[data-unavailable="3D robot model"]')?.textContent).toBe("3D robot model unavailable");
      expect(container.querySelector("canvas")).toBeNull();
      await choose("wrist-left");
      expect(container.querySelector("img")?.getAttribute("src")).toBe("/clawspine/media/wrist-left-1");
      expect(container.querySelector('[data-clawspine-camera-tile="rgb"] figcaption')?.textContent).toContain("STALE");
      await choose("wrist-right");
      expect(container.querySelector("img")?.getAttribute("data-clawspine-camera-id")).toBe("wrist-right");
      await act(async () => { root.render(render(["wrist-right", "head", "wrist-left"], 2)); });
      expect(container.querySelector("img")?.getAttribute("src")).toBe("/clawspine/media/wrist-right-2");
      await act(async () => { root.render(render(["head", "wrist-left"], 3)); });
      expect(container.querySelector("img")?.getAttribute("src")).toBe("/clawspine/media/head-3");
      await act(async () => { root.render(render([], 4)); });
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector('select[aria-label="RGB camera"]')).toBeNull();
    } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
  });
});
