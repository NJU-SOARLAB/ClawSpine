import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebServer } from "@clawspine/dsh-runtime/compat/ui-host";
import { POINT_CLOUD_MEDIA_TYPE } from "@clawspine/dsh-runtime";
import { guardRobotWebRoute, type RobotBrowserAuth } from "./web-route-auth.js";
import type {
  ClawSpineMediaHost,
  PublishedRobotMedia,
  PublishRobotMediaInput,
  RobotMediaProvider,
} from "@clawspine/dsh-runtime";

export type {
  ClawSpineMediaHost,
  PublishedRobotMedia,
  PublishRobotMediaInput,
  RobotMediaProvider,
} from "@clawspine/dsh-runtime";

const DEFAULT_ROUTE_PREFIX = "/clawspine/media";
const DEFAULT_TTL_MS = 15_000;
const DEFAULT_MAX_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/**
 * Provider identity accepted by both host routes.
 *
 * A platform registers one id with the media host and the model host — G1 uses
 * `g1:<robotId>` — so the two alphabets must not drift. The colon is a legal
 * `pchar` in a URL path segment (RFC 3986), which is why it is allowed here at
 * all; `model-host.ts` imports this rather than restating it, because when the
 * two disagreed the model host silently refused every real registration.
 */
export const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MEDIA_KIND = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SAFE_IMAGE_MEDIA_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const SAFE_BINARY_MEDIA_TYPES = new Set([POINT_CLOUD_MEDIA_TYPE]);

export interface RobotMediaHostConfig {
  readonly routePrefix?: string;
  readonly ttlMs?: number;
  readonly maxTtlMs?: number;
  readonly maxEntries?: number;
  readonly maxMediaBytes?: number;
  readonly maxTotalBytes?: number;
  /** Legacy external-proxy option; native DSH deployments use requestRejection. */
  readonly externalAuthAcknowledged?: boolean;
  /** Legacy external TLS option, not a claim that native LAN HTTP uses TLS. */
  readonly tlsTerminationAcknowledged?: boolean;
}

interface MediaEntry {
  readonly token: string;
  readonly providerId: string;
  readonly mediaType: string;
  readonly bytes: number;
  expiresAtMs: number;
  readonly data?: Uint8Array;
  readonly read?: (signal: AbortSignal) => Uint8Array | Promise<Uint8Array>;
}

export interface RobotMediaRegistryOptions extends RobotMediaHostConfig {
  readonly now?: () => number;
  readonly randomToken?: () => string;
  readonly cleanupIntervalMs?: number;
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return resolved;
}

function routePrefix(value: string | undefined): string {
  const resolved = value ?? DEFAULT_ROUTE_PREFIX;
  if (!/^\/[a-z0-9][a-z0-9/_-]*$/.test(resolved) || resolved.endsWith("/")) {
    throw new Error("routePrefix must be a lowercase absolute path without a trailing slash");
  }
  return resolved;
}

function opaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export class RobotMediaRegistry implements ClawSpineMediaHost {
  readonly #entries = new Map<string, MediaEntry>();
  readonly #providerTokens = new Map<string, Set<string>>();
  readonly #now: () => number;
  readonly #randomToken: () => string;
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #defaultTtlMs: number;
  readonly #maxTtlMs: number;
  readonly #maxEntries: number;
  readonly #maxMediaBytes: number;
  readonly #maxTotalBytes: number;
  readonly routePrefix: string;
  #reservedBytes = 0;
  #disposed = false;

  constructor(options: RobotMediaRegistryOptions = {}) {
    this.routePrefix = routePrefix(options.routePrefix);
    this.#defaultTtlMs = positiveInteger(options.ttlMs, DEFAULT_TTL_MS, "ttlMs");
    this.#maxTtlMs = positiveInteger(options.maxTtlMs, DEFAULT_MAX_TTL_MS, "maxTtlMs");
    if (this.#defaultTtlMs > this.#maxTtlMs) throw new Error("ttlMs must not exceed maxTtlMs");
    this.#maxEntries = positiveInteger(options.maxEntries, DEFAULT_MAX_ENTRIES, "maxEntries");
    this.#maxMediaBytes = positiveInteger(
      options.maxMediaBytes,
      DEFAULT_MAX_MEDIA_BYTES,
      "maxMediaBytes",
    );
    this.#maxTotalBytes = positiveInteger(
      options.maxTotalBytes,
      DEFAULT_MAX_TOTAL_BYTES,
      "maxTotalBytes",
    );
    if (this.#maxMediaBytes > this.#maxTotalBytes) {
      throw new Error("maxMediaBytes must not exceed maxTotalBytes");
    }
    this.#now = options.now ?? Date.now;
    this.#randomToken = options.randomToken ?? opaqueToken;
    const cleanupIntervalMs = positiveInteger(
      options.cleanupIntervalMs,
      Math.min(1_000, this.#defaultTtlMs),
      "cleanupIntervalMs",
    );
    this.#timer = setInterval(() => this.sweepExpired(), cleanupIntervalMs);
    this.#timer.unref?.();
  }

  registerProvider(providerId: string): RobotMediaProvider {
    this.#assertLive();
    if (!PROVIDER_ID.test(providerId)) throw new Error("providerId is invalid");
    if (this.#providerTokens.has(providerId)) {
      throw new Error(`Robot media provider ${JSON.stringify(providerId)} is already registered`);
    }
    this.#providerTokens.set(providerId, new Set());
    let active = true;
    const assertActive = (): void => {
      this.#assertLive();
      if (!active) throw new Error(`Robot media provider ${JSON.stringify(providerId)} is disposed`);
    };
    return Object.freeze({
      publish: (input: PublishRobotMediaInput): PublishedRobotMedia => {
        assertActive();
        return this.#publish(providerId, input);
      },
      renew: (url: string, ttlMs?: number): PublishedRobotMedia | undefined => {
        assertActive();
        return this.#renew(providerId, url, ttlMs);
      },
      revoke: (url: string): boolean => {
        assertActive();
        const token = this.#tokenFromUrl(url);
        const entry = token === undefined ? undefined : this.#entries.get(token);
        if (entry?.providerId !== providerId) return false;
        this.#delete(entry.token);
        return true;
      },
      dispose: (): void => {
        if (!active) return;
        active = false;
        const tokens = this.#providerTokens.get(providerId);
        if (tokens !== undefined) {
          for (const token of [...tokens]) this.#delete(token);
        }
        this.#providerTokens.delete(providerId);
      },
    });
  }

  lookup(token: string): MediaEntry | undefined {
    this.sweepExpired();
    return this.#entries.get(token);
  }

  isCurrent(entry: MediaEntry): boolean {
    return this.#entries.get(entry.token) === entry && entry.expiresAtMs > this.#now();
  }

  sweepExpired(): number {
    const now = this.#now();
    let removed = 0;
    for (const entry of [...this.#entries.values()]) {
      if (entry.expiresAtMs <= now) {
        this.#delete(entry.token);
        removed++;
      }
    }
    return removed;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    clearInterval(this.#timer);
    this.#entries.clear();
    this.#providerTokens.clear();
    this.#reservedBytes = 0;
  }

  #publish(providerId: string, input: PublishRobotMediaInput): PublishedRobotMedia {
    if (!PROVIDER_ID.test(input.robotId)) throw new Error("robotId is invalid");
    if (!MEDIA_KIND.test(input.kind)) throw new Error("media kind is invalid");
    if (!SAFE_IMAGE_MEDIA_TYPES.has(input.mediaType)
      && !SAFE_BINARY_MEDIA_TYPES.has(input.mediaType)) {
      throw new Error(`Unsupported Robot View media type ${JSON.stringify(input.mediaType)}`);
    }
    const ttlMs = positiveInteger(input.ttlMs, this.#defaultTtlMs, "media ttlMs");
    if (ttlMs > this.#maxTtlMs) throw new Error("media ttlMs exceeds maxTtlMs");
    const bytes = input.data === undefined ? input.bytes : input.data.byteLength;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > this.#maxMediaBytes) {
      throw new Error("media byte length is outside the configured limit");
    }
    this.sweepExpired();
    while (
      this.#entries.size >= this.#maxEntries
      || this.#reservedBytes + bytes > this.#maxTotalBytes
    ) {
      const oldest = this.#entries.values().next().value as MediaEntry | undefined;
      if (oldest === undefined) throw new Error("Robot media capacity is unavailable");
      this.#delete(oldest.token);
    }
    let token = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = this.#randomToken();
      if (!TOKEN.test(candidate)) throw new Error("Robot media token source returned an invalid token");
      if (!this.#entries.has(candidate)) {
        token = candidate;
        break;
      }
    }
    if (token === "") throw new Error("Unable to allocate a unique Robot media token");
    const expiresAtMs = this.#now() + ttlMs;
    const entry: MediaEntry = {
      token,
      providerId,
      mediaType: input.mediaType,
      bytes,
      expiresAtMs,
      ...(input.data === undefined
        ? { read: input.read }
        : { data: Uint8Array.from(input.data) }),
    };
    this.#entries.set(token, entry);
    this.#providerTokens.get(providerId)?.add(token);
    this.#reservedBytes += bytes;
    return Object.freeze({
      url: `${this.routePrefix}/${token}`,
      mediaType: entry.mediaType,
      bytes: entry.bytes,
      expiresAtMs,
    });
  }

  #renew(
    providerId: string,
    url: string,
    ttlMsInput: number | undefined,
  ): PublishedRobotMedia | undefined {
    const ttlMs = positiveInteger(ttlMsInput, this.#defaultTtlMs, "media ttlMs");
    if (ttlMs > this.#maxTtlMs) throw new Error("media ttlMs exceeds maxTtlMs");
    // Sweep before lookup so a provider cannot revive a URL after its expiry.
    this.sweepExpired();
    const token = this.#tokenFromUrl(url);
    const entry = token === undefined ? undefined : this.#entries.get(token);
    if (entry?.providerId !== providerId) return undefined;
    entry.expiresAtMs = this.#now() + ttlMs;
    return Object.freeze({
      url: `${this.routePrefix}/${entry.token}`,
      mediaType: entry.mediaType,
      bytes: entry.bytes,
      expiresAtMs: entry.expiresAtMs,
    });
  }

  #tokenFromUrl(url: string): string | undefined {
    const prefix = `${this.routePrefix}/`;
    if (!url.startsWith(prefix)) return undefined;
    const token = url.slice(prefix.length);
    return TOKEN.test(token) ? token : undefined;
  }

  #delete(token: string): void {
    const entry = this.#entries.get(token);
    if (entry === undefined) return;
    this.#entries.delete(token);
    this.#providerTokens.get(entry.providerId)?.delete(token);
    this.#reservedBytes -= entry.bytes;
  }

  #assertLive(): void {
    if (this.#disposed) throw new Error("Robot media registry is disposed");
  }
}

function responseHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function empty(res: ServerResponse, status: number): void {
  responseHeaders(res);
  res.statusCode = status;
  res.setHeader("Content-Length", "0");
  res.end();
}

/** Public pure handler factory used by the rc.6 WebServer route registration. */
export function createRobotMediaHttpHandler(registry: RobotMediaRegistry) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      empty(res, 405);
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "", "http://clawspine.invalid");
    } catch {
      empty(res, 404);
      return;
    }
    if (parsed.search !== "" || parsed.hash !== "") {
      empty(res, 404);
      return;
    }
    const prefix = `${registry.routePrefix}/`;
    const token = parsed.pathname.startsWith(prefix)
      ? parsed.pathname.slice(prefix.length)
      : "";
    if (!TOKEN.test(token)) {
      empty(res, 404);
      return;
    }
    const entry = registry.lookup(token);
    if (entry === undefined) {
      empty(res, 404);
      return;
    }
    responseHeaders(res);
    res.setHeader("Content-Type", entry.mediaType);
    res.setHeader("Content-Length", String(entry.bytes));
    if (req.method === "HEAD") {
      res.statusCode = 200;
      res.end();
      return;
    }

    const abort = new AbortController();
    const onAbort = () => abort.abort(new Error("Robot media request closed"));
    req.once("aborted", onAbort);
    res.once("close", onAbort);
    try {
      const data = entry.data ?? await entry.read?.(abort.signal);
      if (!(data instanceof Uint8Array) || data.byteLength !== entry.bytes) {
        throw new Error("Robot media reader returned an invalid byte length");
      }
      if (!registry.isCurrent(entry)) {
        empty(res, 404);
        return;
      }
      res.statusCode = 200;
      res.end(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    } catch {
      if (!res.headersSent) empty(res, abort.signal.aborted ? 404 : 500);
      else if (!res.writableEnded) res.destroy();
    } finally {
      req.off("aborted", onAbort);
      res.off("close", onAbort);
    }
  };
}

export function bindRobotMediaRoute(
  webServer: WebServer,
  registry: RobotMediaRegistry,
  config: RobotMediaHostConfig = {},
  connection?: RobotBrowserAuth,
): () => void {
  return webServer.register({
    kind: "prefix",
    path: registry.routePrefix,
    handler: guardRobotWebRoute(webServer, createRobotMediaHttpHandler(registry), connection, config),
  });
}
