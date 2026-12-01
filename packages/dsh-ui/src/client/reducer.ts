import type { NativeRobotSessionBinding, RobotViewDirectory, RobotViewSnapshot } from "../types.js";

export type RobotViewPhase = "idle" | "loading" | "live" | "unavailable" | "error";

export interface RobotViewState {
  readonly phase: RobotViewPhase;
  readonly cursor: number;
  readonly telemetryAvailable: boolean;
  readonly robots: readonly RobotViewSnapshot[];
  readonly nativeSessions?: readonly NativeRobotSessionBinding[];
  readonly selectedRobotId?: string;
  readonly generatedAtMs?: number;
  readonly error?: string;
}

export type RobotViewAction =
  | { readonly type: "loading" }
  | { readonly type: "snapshot"; readonly directory: RobotViewDirectory }
  | { readonly type: "select"; readonly robotId: string }
  | { readonly type: "failed"; readonly message: string };

export const INITIAL_ROBOT_VIEW_STATE: RobotViewState = Object.freeze({
  phase: "idle",
  cursor: 0,
  telemetryAvailable: false,
  robots: Object.freeze([]),
});

export function robotViewReducer(
  state: RobotViewState,
  action: RobotViewAction,
): RobotViewState {
  switch (action.type) {
    case "loading":
      return state.phase === "idle" ? { ...state, phase: "loading" } : state;
    case "failed":
      return { ...state, phase: "error", telemetryAvailable: false, error: action.message };
    case "select":
      return state.robots.some((robot) => robot.robotId === action.robotId)
        ? { ...state, selectedRobotId: action.robotId }
        : state;
    case "snapshot": {
      const { directory } = action;
      if (directory.cursor < state.cursor && state.phase !== "error") return state;
      const stillPresent = state.selectedRobotId !== undefined
        && directory.robots.some((robot) => robot.robotId === state.selectedRobotId);
      const selectedRobotId = stillPresent
        ? state.selectedRobotId
        : directory.robots[0]?.robotId;
      return {
        phase: directory.telemetryAvailable ? "live" : "unavailable",
        cursor: directory.cursor,
        telemetryAvailable: directory.telemetryAvailable,
        robots: directory.robots,
        ...(directory.nativeSessions === undefined ? {} : { nativeSessions: directory.nativeSessions }),
        ...(selectedRobotId === undefined ? {} : { selectedRobotId }),
        generatedAtMs: directory.generatedAtMs,
      };
    }
  }
}

export function selectedRobot(state: RobotViewState): RobotViewSnapshot | undefined {
  return state.robots.find((robot) => robot.robotId === state.selectedRobotId);
}
