import { afterEach, describe, expect, it, vi } from "vitest";
import { Mesh, Scene } from "three";
import URDFLoader from "urdf-loader";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { RobotScene, type RobotSceneStats } from "../src/client/robot-scene.js";

const { render } = vi.hoisted(() => ({ render: vi.fn() }));

// Only the GPU backend is replaced. The URDF parser, STL geometry, scene
// graph, mesh callback invocation and joint transforms are the shipped code.
vi.mock("three", async (importActual) => ({
  ...await importActual<typeof import("three")>(),
  WebGLRenderer: class {
    domElement = { style: {}, addEventListener() {}, removeEventListener() {}, remove() {} };
    setPixelRatio() {}
    setSize() {}
    dispose() {}
    render = render;
  },
}));

/** Minimal Element input using the loader's documented parse(Element) API. */
class XmlElement {
  constructor(readonly nodeName: string, readonly attributes: Record<string, string> = {}, readonly children: XmlElement[] = []) {}
  getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
  hasAttribute(name: string): boolean { return name in this.attributes; }
  querySelector(selector: string): XmlElement | null {
    const link = /^child\[link="([^"]+)"\]$/.exec(selector)?.[1];
    for (const child of this.children) {
      if (child.nodeName === "child" && child.attributes.link === link) return child;
      const found = child.querySelector(selector);
      if (found !== null) return found;
    }
    return null;
  }
}

const element = (name: string, attributes: Record<string, string> = {}, ...children: XmlElement[]) =>
  new XmlElement(name, attributes, children);
const link = (name: string) => element("link", { name },
  element("visual", {}, element("geometry", {}, element("mesh", { filename: `${name}.stl` }))));
const urdf = element("robot", { name: "g1-fixture" }, link("pelvis"), link("knee"),
  element("joint", { name: "right_knee_joint", type: "revolute" },
    element("parent", { link: "pelvis" }), element("child", { link: "knee" }),
    element("axis", { xyz: "0 1 0" }), element("limit", { lower: "-1.5", upper: "1.5" })));
const triangle = new TextEncoder().encode(`solid link
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 1 0 0
vertex 0 1 0
endloop
endfacet
endsolid link
`).buffer;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  render.mockClear();
});

describe("installed urdf-loader mesh callback ABI", () => {
  it("loads actual STL meshes through the four-argument callback and renders joint-driven URDF geometry", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("Document", class {});
    vi.stubGlobal("Element", XmlElement);
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.spyOn(URDFLoader.prototype, "load").mockImplementation(function (this: URDFLoader, _url, done) {
      done(this.parse(urdf as unknown as Element));
    });
    vi.spyOn(STLLoader.prototype, "load").mockImplementation(function (this: STLLoader, _url, loaded) {
      loaded(this.parse(triangle));
    });
    let latest: RobotSceneStats | undefined;
    const scene = new RobotScene({
      appendChild() {}, getBoundingClientRect: () => ({ width: 400, height: 240 }),
    } as unknown as HTMLElement, { onStats: (stats) => { latest = stats; } });
    try {
      scene.setJoints([{ name: "right_knee_joint", position: 0.6 }]);
      expect(() => scene.setModel({ format: "urdf", url: "/model/g1.urdf", upAxis: "z" })).not.toThrow();
      expect(latest).toMatchObject({ modelStatus: "ready", meshesTotal: 2, meshesLoaded: 2, meshesFailed: 0, jointsMatched: 1, modelJoints: 1 });
      frames.shift()!(20);
      const rendered = render.mock.calls.at(-1)?.[0] as Scene;
      const pelvis = rendered.getObjectByName("pelvis");
      expect(pelvis).toBeDefined();
      const meshes: Mesh[] = [];
      pelvis!.traverse((object) => { if (object instanceof Mesh) meshes.push(object); });
      expect(meshes).toHaveLength(2);
      expect(meshes.every((mesh) => mesh.geometry.getAttribute("position").count === 3)).toBe(true);
      expect(pelvis!.getObjectByName("right_knee_joint")?.quaternion.y).toBeCloseTo(Math.sin(0.3));
    } finally {
      scene.dispose();
    }
  });
});
