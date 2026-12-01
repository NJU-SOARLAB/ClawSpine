import { useEffect, useRef, useState } from "react";
import type { RobotViewSnapshot } from "../types.js";
import { CameraFrameBuffer, loadBrowserCameraFrame, type CameraFramePresentation } from "./camera-frame-buffer.js";

const EMPTY: CameraFramePresentation = { media: [], errors: {} };

/** The Arena dashboard's pixels and labels advance only after image decode. */
export function useCameraPresentation(robot: RobotViewSnapshot | undefined, visible: boolean): CameraFramePresentation | undefined {
  const arena = robot?.media.some((source) => source.kind === "third-person") === true;
  const robotId = robot?.robotId;
  const buffer = useRef<CameraFrameBuffer>();
  const [state, setState] = useState<{ robotId?: string; owner?: CameraFrameBuffer; presentation: CameraFramePresentation }>({ presentation: EMPTY });
  useEffect(() => {
    if (!arena || !visible || robotId === undefined) return;
    const current = new CameraFrameBuffer(loadBrowserCameraFrame, (presentation) => setState({ robotId, owner: current, presentation }));
    buffer.current = current;
    return () => { if (buffer.current === current) buffer.current = undefined; current.dispose(); };
  }, [arena, visible, robotId]);
  useEffect(() => {
    buffer.current?.offer(robot?.availability.media ? robot.media : []);
  }, [robot?.media, robot?.availability.media, arena, visible, robotId]);
  return arena ? state.robotId === robotId && state.owner === buffer.current ? state.presentation : EMPTY : undefined;
}
