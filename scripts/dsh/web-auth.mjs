#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// DSH 0.1.2 exchanges the printed process token for an HttpOnly cookie. Node
// fetch does not keep cookies across redirects, so probes must do it explicitly.
export function dshWebUrlFromOutput(output) {
  const matches = [...output.matchAll(/(?:^|\n)dsh web: (http:\/\/127\.0\.0\.1:\d+[^\s]*)/g)];
  const value = matches.at(-1)?.[1];
  if (value === undefined) return undefined;
  const url = new URL(value);
  if (url.hostname !== "127.0.0.1" || url.username || url.password || url.pathname !== "/"
    || url.searchParams.getAll("token").length !== 1 || !url.searchParams.get("token")) {
    throw new Error("DSH did not print a valid authenticated loopback URL");
  }
  return url.href;
}

export function redactDshWebTokens(text) {
  return text.replace(/([?&]token=)[^\s&#)]+/g, "$1[redacted]");
}

export async function connectDshWeb(launchUrl, { fetchImpl = globalThis.fetch, allowedOrigins = [] } = {}) {
  const url = new URL(launchUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" && !allowedOrigins.includes(url.origin) || url.username || url.password) {
    throw new Error("DSH Web probes require a loopback HTTP URL or an explicitly selected deployment origin");
  }
  const exchange = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (exchange.status !== 303) throw new Error(`DSH Web authentication returned HTTP ${exchange.status}, expected 303`);
  const destination = new URL(exchange.headers.get("location") ?? "", url);
  if (destination.origin !== url.origin || destination.pathname !== "/" || destination.search || destination.hash) {
    throw new Error("DSH Web authentication redirected outside its clean root");
  }
  const cookie = exchange.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
  if (!cookie) throw new Error("DSH Web authentication did not issue a cookie");
  const authenticatedFetch = async (path, init = {}) => {
    const target = new URL(path, url.origin);
    if (target.origin !== url.origin || target.username || target.password) {
      throw new Error("DSH authenticated fetch must remain on its own origin");
    }
    const headers = new Headers(init.headers);
    headers.set("cookie", cookie);
    return fetchImpl(target, {
      ...init, headers, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(10_000),
    });
  };
  const response = await authenticatedFetch("/");
  if (response.status !== 200) throw new Error(`DSH authenticated Web root returned HTTP ${response.status}`);
  return { origin: url.origin, response, fetch: authenticatedFetch };
}

async function main() {
  const [flag, logPath] = process.argv.slice(2);
  if (flag !== "--check-log" || !logPath || process.argv.length !== 4) {
    throw new Error("Usage: web-auth.mjs --check-log PATH");
  }
  const launchUrl = dshWebUrlFromOutput(readFileSync(logPath, "utf8"));
  if (launchUrl === undefined) throw new Error("DSH has not printed its Web URL yet");
  const connection = await connectDshWeb(launchUrl);
  await connection.response.arrayBuffer();
  // Intentionally only returned to the launcher. Cookies stay in memory; the
  // launch URL is the browser entrypoint and belongs only in private run logs.
  process.stdout.write(launchUrl);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`clawspine: ${redactDshWebTokens(error instanceof Error ? error.message : "DSH Web probe failed")}`);
    process.exitCode = 1;
  });
}
