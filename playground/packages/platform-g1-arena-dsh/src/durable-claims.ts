import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ArenaEpisodeIdentity } from "./backend-port.js";
import type { ArenaRunClaimPort } from "./receipt-finalizer.js";

/** Fail-closed append-only claims survive restart. Partial claims are consumed. */
export class DurableArenaClaims implements ArenaRunClaimPort {
  constructor(readonly directory: string) {
    if (!isAbsolute(directory)) throw new Error("ARENA_CLAIMS_ABSOLUTE_PATH_REQUIRED");
  }
  async claim(identity: ArenaEpisodeIdentity): Promise<boolean> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const field of ["runId", "episodeId", "physicalInvocationId"] as const) {
      const digest = createHash("sha256").update(`${field}\0${identity[field]}`).digest("hex");
      try {
        const file = await open(join(this.directory, `${field}-${digest}.json`), "wx", 0o600);
        try { await file.writeFile(JSON.stringify(identity)); await file.sync(); } finally { await file.close(); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw error;
      }
    }
    const directory = await open(this.directory, "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return true;
  }
}
