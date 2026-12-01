import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import {
  RobotModelRegistry,
  createRobotModelHttpHandler,
  safeModelRelativePath,
} from "../src/model-host.js";

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "clawspine-model-"));
  await writeFile(join(root, "g1.urdf"), "<robot name=\"g1\"></robot>");
  await mkdir(join(root, "meshes"));
  await writeFile(join(root, "meshes", "pelvis.STL"), "solid pelvis\nendsolid pelvis\n");
  return root;
}

interface Fetched {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

/**
 * A real loopback server, because the handler streams file bodies and a hand
 * rolled response double would not exercise the pipe path it uses in DSH.
 */
async function serve(
  registry: RobotModelRegistry,
  run: (request: (path: string, headers?: Record<string, string>) => Promise<Fetched>) => Promise<void>,
): Promise<void> {
  const handler = createRobotModelHttpHandler(registry);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind a port");
  try {
    await run(async (path, headers = {}) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { headers });
      return { status: response.status, headers: response.headers, body: await response.text() };
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("robot model asset route", () => {
  it("serves the registered entry document and a referenced mesh", async () => {
    const root = await fixture();
    const registry = new RobotModelRegistry();
    const model = await registry.registerProvider({
      providerId: "g1",
      rootDir: root,
      entryFile: "g1.urdf",
    });

    expect(model.entryUrl).toBe("/clawspine/model/g1/g1.urdf");
    await serve(registry, async (request) => {
      const urdf = await request(model.entryUrl);
      const mesh = await request("/clawspine/model/g1/meshes/pelvis.STL");

      expect(urdf.status).toBe(200);
      expect(urdf.headers.get("content-type")).toBe("application/xml");
      expect(urdf.headers.get("x-content-type-options")).toBe("nosniff");
      expect(urdf.body).toContain("<robot");
      expect(mesh.status).toBe(200);
      expect(mesh.headers.get("content-type")).toBe("model/stl");
      expect(mesh.body).toContain("solid pelvis");
    });
    registry.dispose();
  });

  it("revalidates with an ETag instead of resending unchanged geometry", async () => {
    const root = await fixture();
    const registry = new RobotModelRegistry();
    await registry.registerProvider({ providerId: "g1", rootDir: root, entryFile: "g1.urdf" });

    await serve(registry, async (request) => {
      const first = await request("/clawspine/model/g1/meshes/pelvis.STL");
      const etag = first.headers.get("etag")!;
      const second = await request("/clawspine/model/g1/meshes/pelvis.STL", {
        "if-none-match": etag,
      });

      expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
      expect(second.status).toBe(304);
      expect(second.body).toBe("");
    });
    registry.dispose();
  });

  it("refuses traversal, unknown extensions, unknown providers and symlink escapes", async () => {
    const root = await fixture();
    const outside = await mkdtemp(join(tmpdir(), "clawspine-outside-"));
    await writeFile(join(outside, "secret.stl"), "solid secret\nendsolid secret\n");
    await symlink(join(outside, "secret.stl"), join(root, "escape.stl"));
    const registry = new RobotModelRegistry();
    await registry.registerProvider({ providerId: "g1", rootDir: root, entryFile: "g1.urdf" });

    await serve(registry, async (request) => {
      for (const url of [
        "/clawspine/model/g1/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        "/clawspine/model/g1/%2e%2e%2fg1.urdf",
        "/clawspine/model/g1/g1.sh",
        "/clawspine/model/other/g1.urdf",
        "/clawspine/model/g1/escape.stl",
      ]) {
        expect((await request(url)).status, url).toBe(404);
      }
    });
    registry.dispose();
  });

  it("rejects a second provider under the same id and a non-servable entry file", async () => {
    const root = await fixture();
    const registry = new RobotModelRegistry();
    await registry.registerProvider({ providerId: "g1", rootDir: root, entryFile: "g1.urdf" });

    await expect(registry.registerProvider({
      providerId: "g1",
      rootDir: root,
      entryFile: "g1.urdf",
    })).rejects.toThrow(/already registered/);
    await expect(registry.registerProvider({
      providerId: "g1-alt",
      rootDir: root,
      entryFile: "../g1.urdf",
    })).rejects.toThrow(/servable relative path/);
    registry.dispose();
  });

  it("frees the route as soon as a provider is disposed", async () => {
    const root = await fixture();
    const registry = new RobotModelRegistry();
    const model = await registry.registerProvider({
      providerId: "g1",
      rootDir: root,
      entryFile: "g1.urdf",
    });
    model.dispose();

    await serve(registry, async (request) => {
      expect((await request(model.entryUrl)).status).toBe(404);
    });
    registry.dispose();
  });

  it("accepts only bounded relative paths with known model extensions", () => {
    expect(safeModelRelativePath("meshes/pelvis.STL")).toBe("meshes/pelvis.STL");
    expect(safeModelRelativePath("g1.urdf")).toBe("g1.urdf");
    expect(safeModelRelativePath("../g1.urdf")).toBeUndefined();
    expect(safeModelRelativePath("/g1.urdf")).toBeUndefined();
    expect(safeModelRelativePath("meshes/pelvis.exe")).toBeUndefined();
    expect(safeModelRelativePath("meshes//pelvis.stl")).toBeUndefined();
    expect(safeModelRelativePath("a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q.stl")).toBeUndefined();
  });
});

describe("provider identity agrees with the media host", () => {
  // Regression: this registry kept a private, stricter PROVIDER_ID than
  // media-host.ts. The G1 platform registers `g1:<robotId>` with both hosts, so
  // every real model registration was rejected while media kept working — and
  // because the platform deliberately swallows that rejection so startup
  // survives, the Robot View simply reported "no model" forever.
  const platformProviderId = "g1:g1-unit-01";

  it("accepts the exact provider id the G1 platform constructs", async () => {
    const registry = new RobotModelRegistry();
    const model = await registry.registerProvider({
      providerId: platformProviderId,
      rootDir: await fixture(),
      entryFile: "g1.urdf",
    });
    expect(model.entryUrl).toBe(`/clawspine/model/${platformProviderId}/g1.urdf`);
    // And the same id must resolve back on the request path.
    const file = await registry.resolveFile(platformProviderId, "g1.urdf");
    expect(file?.bytes).toBeGreaterThan(0);
    registry.dispose();
  });

  it("uses one shared pattern rather than a private copy", async () => {
    const mediaModule = await import("../src/media-host.js");
    const modelSource = await readFile(new URL("../src/model-host.ts", import.meta.url), "utf8");
    expect(mediaModule.PROVIDER_ID.test(platformProviderId)).toBe(true);
    expect(modelSource).toContain('import { PROVIDER_ID } from "./media-host.js"');
    expect(modelSource).not.toMatch(/const PROVIDER_ID\s*=/);
  });
});
