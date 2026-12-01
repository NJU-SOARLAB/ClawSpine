/**
 * Minimal ambient contract for `urdf-loader`, which ships no TypeScript types.
 *
 * Only the surface the Robot View actually uses is declared, so an upstream
 * addition cannot be consumed by accident without an explicit review of this
 * file. The mesh callback and joint handle shapes match urdf-loader 0.13.x.
 */
declare module "urdf-loader" {
  import type { LoadingManager, Material, Object3D } from "three";

  export interface URDFJoint extends Object3D {
    readonly jointType: string;
    readonly axis: { x: number; y: number; z: number };
    readonly limit: { lower: number; upper: number };
    setJointValue(...values: number[]): boolean;
  }

  export interface URDFLink extends Object3D {}

  export interface URDFRobot extends Object3D {
    readonly robotName: string;
    readonly joints: Record<string, URDFJoint>;
    readonly links: Record<string, URDFLink>;
    setJointValue(name: string, ...values: number[]): boolean;
    setJointValues(values: Readonly<Record<string, number | number[]>>): boolean;
  }

  export type URDFMeshDone = (mesh: Object3D | null, error?: Error) => void;

  export default class URDFLoader {
    constructor(manager?: LoadingManager);
    manager: LoadingManager;
    packages: string | Readonly<Record<string, string>>;
    /** Resolved relative to the URDF document URL when unset. */
    workingPath: string;
    parseVisual: boolean;
    parseCollision: boolean;
    fetchOptions: RequestInit;
    loadMeshCb: (path: string, manager: LoadingManager, material: Material, done: URDFMeshDone) => void;
    load(
      url: string,
      onComplete: (robot: URDFRobot) => void,
      onProgress?: (event: ProgressEvent) => void,
      onError?: (error: unknown) => void,
    ): void;
    parse(content: string | Document | Element): URDFRobot;
  }
}
