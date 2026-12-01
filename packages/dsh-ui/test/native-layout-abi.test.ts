import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import type { ReactElement } from "react";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

/** Capture the published AppFrame at its public root registration boundary. */
function nativeFrame(): (props: unknown) => ReactElement {
  let factory: ((require: (id: string) => unknown) => unknown) | undefined;
  runInNewContext(readFileSync(require.resolve("@deepseek-ai/dsh-client-ui-layout/client"), "utf8"), {
    AbortController, document: { querySelector: () => ({}), documentElement: { dataset: {}, hasAttribute: () => false, dir: "ltr" } },
    window: { innerWidth: 1_600, __ModuleLoader__: { load(entry: { factory: typeof factory }) { factory = entry.factory; } } },
  });
  if (factory === undefined) throw new Error("Missing published Layout browser factory");
  const hooks = {
    ...require("react"),
    useState: (initial: unknown) => [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: (current: unknown) => ({ current }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (callback: unknown) => callback,
    useMemo: (factory: () => unknown) => factory(),
  };
  const module = factory((id) => id === "react" ? hooks
    // Store actions are not exercised by the captured frame's geometry.
    : id === "@deepseek-ai/dsh-client-store" ? { defineStore: () => ({ create: () => ({ actions: {} }) }) }
      : require(id)) as typeof import("@deepseek-ai/dsh-client-ui-layout/client");
  let frame: ((props: unknown) => ReactElement) | undefined;
  const captured = new Error("captured native AppFrame at root registration");
  try {
    module.apply({
      locale: { bind: () => (key: string) => key },
      reflect: { provide: () => () => {} },
      slots: {
        provideRoot: () => () => {},
        register(_options: unknown, component: typeof frame) { frame = component; throw captured; },
      },
      effect(effect: () => unknown, name: string) {
        if (name === "ui-layout: service + root registration") effect();
      },
    } as never);
  } catch (error) {
    if (error !== captured) throw error;
  }
  if (frame === undefined) throw new Error("Native Layout did not register its AppFrame");
  return frame;
}

function columns(options: { current?: string; real?: boolean; blank?: boolean; rightbar: number | null; viewport?: number; track?: boolean }): { columns: string; owner: unknown } {
  const frame = nativeFrame();
  const sessions = {
    current: options.current,
    byId: options.real === true && options.current !== undefined
      ? { [options.current]: { blank: options.blank ?? true, title: "Robot Agent" } }
      : {},
  };
  let owner: unknown;
  const tree = frame({
    useStore: (select: (value: unknown) => unknown) => select({ layoutInfo: {
      sidebar: 280, rightbar: options.rightbar, viewportWidth: options.viewport ?? 1600,
      rightbarShown: options.track ?? true, rightbarTrack: options.track ?? true,
      rightbarFullscreen: false, narrowExpanded: false,
    } }),
    useFoldedLandscape: () => false, usePanelInfo: () => ({ activePanelId: "conversation" }),
    useSessions: (select: (value: unknown) => unknown) => select(sessions),
    actions: {}, renderSlot: (name: string, props: unknown) => { if (name === "rightbar") owner = props; return null; },
    SessionProvider: () => null, t: (value: string) => value,
  });
  return { columns: tree.props.style.gridTemplateColumns, owner };
}

describe("published native Layout split geometry ABI", () => {
  it("gives an explicitly opened blank real Session its actual right grid column", () => {
    expect(columns({ current: "robot", real: true, blank: true, rightbar: null })).toEqual({
      columns: "280px minmax(400px, 1fr) minmax(0px, 720px)", owner: { width: 720, viewportWidth: 1600, canShow: true },
    });
    expect(columns({ current: "robot", real: true, blank: false, rightbar: 480 }).columns).toBe("280px minmax(400px, 1fr) minmax(0px, 480px)");
  });

  it("keeps closed tracks collapsed and exposes native narrow/fullscreen eligibility", () => {
    expect(columns({ current: "robot", real: true, rightbar: 480, track: false }).columns).toBe("280px minmax(0px, 1fr) minmax(0px, 0px)");
    expect(columns({ rightbar: null, track: false }).columns).toBe("280px minmax(0px, 1fr) minmax(0px, 0px)");
    expect(columns({ current: "robot", real: true, rightbar: null, viewport: 680 })).toEqual({
      columns: "0px minmax(0px, 1fr) minmax(0px, 0px)", owner: { width: 0, viewportWidth: 680, canShow: false },
    });
  });
});
