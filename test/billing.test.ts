import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import { BillingError, fetchCheckinStatus, fetchCredits, performCheckin, type BillingTarget } from "../src/billing.ts";
import { resolveAuthBillingHost } from "../src/runtime.ts";

// Dummy self-signed EC P-256 fixtures for local loopback TLS tests only (2024-2049).
// CN=workbuddy-loopback-test.invalid, SAN=www.workbuddy.cn,www.codebuddy.cn,www.codebuddy.ai
const TEST_TRUSTED_CERT = {
  key: [
    "-----BEGIN PRIVATE KEY-----",
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgcgZ+odKWLCxUNNnk",
    "tergacwTWCO28b6fL+5gvjBjMmmhRANCAAT37CaP6XUWCW0GqLOSEd7gKoiRrKFf",
    "CjeIEoM0YAL2lNWS/ljUlSrkCmy9H0Kkfn106Xr7EeXoD4LG8y8rB594",
    "-----END PRIVATE KEY-----",
  ].join("\n"),
  cert: [
    "-----BEGIN CERTIFICATE-----",
    "MIIByTCCAW+gAwIBAgIUb9DTfRyrhJ1QOL4Qf7UJvBHIT2kwCgYIKoZIzj0EAwIw",
    "KjEoMCYGA1UEAwwfd29ya2J1ZGR5LWxvb3BiYWNrLXRlc3QuaW52YWxpZDAeFw0y",
    "NDAxMDEwMDAwMDBaFw00OTEyMzEyMzU5NTlaMCoxKDAmBgNVBAMMH3dvcmtidWRk",
    "eS1sb29wYmFjay10ZXN0LmludmFsaWQwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC",
    "AAT37CaP6XUWCW0GqLOSEd7gKoiRrKFfCjeIEoM0YAL2lNWS/ljUlSrkCmy9H0Kk",
    "fn106Xr7EeXoD4LG8y8rB594o3MwcTAPBgNVHRMBAf8EBTADAQH/MD8GA1UdEQQ4",
    "MDaCEHd3dy53b3JrYnVkZHkuY26CEHd3dy5jb2RlYnVkZHkuY26CEHd3dy5jb2Rl",
    "YnVkZHkuYWkwHQYDVR0OBBYEFHWK3KwfBVb5kRTVxcms/3z9VF2xMAoGCCqGSM49",
    "BAMCA0gAMEUCIHs3G++1lAwIXQssN3o1TVk1QShPofRwb5J7Mivb0B4eAiEA3HpT",
    "FphgmcWrOwvchGHCizCM7jLSW/W28+ln6Y4Yu04=",
    "-----END CERTIFICATE-----",
  ].join("\n"),
};
const TEST_UNTRUSTED_CERT = {
  key: [
    "-----BEGIN PRIVATE KEY-----",
    "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgw1oZzBSONuwz9Ra6",
    "VqvYTXuYWGD/llERrcGiQEkEp1KhRANCAATaMzCpRGoEvgcmyovUFYXJ9te84uej",
    "8WoWc1ASa3lYBRqfqnhq8ZZgoSre9qZWls4y/6RStQniIoxP9sUITLb6",
    "-----END PRIVATE KEY-----",
  ].join("\n"),
  cert: [
    "-----BEGIN CERTIFICATE-----",
    "MIIByTCCAW+gAwIBAgIUVR7Yy5djFzUlwjZ3acABmDYLBhMwCgYIKoZIzj0EAwIw",
    "KjEoMCYGA1UEAwwfd29ya2J1ZGR5LWxvb3BiYWNrLXRlc3QuaW52YWxpZDAeFw0y",
    "NDAxMDEwMDAwMDBaFw00OTEyMzEyMzU5NTlaMCoxKDAmBgNVBAMMH3dvcmtidWRk",
    "eS1sb29wYmFjay10ZXN0LmludmFsaWQwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC",
    "AATaMzCpRGoEvgcmyovUFYXJ9te84uej8WoWc1ASa3lYBRqfqnhq8ZZgoSre9qZW",
    "ls4y/6RStQniIoxP9sUITLb6o3MwcTAPBgNVHRMBAf8EBTADAQH/MD8GA1UdEQQ4",
    "MDaCEHd3dy53b3JrYnVkZHkuY26CEHd3dy5jb2RlYnVkZHkuY26CEHd3dy5jb2Rl",
    "YnVkZHkuYWkwHQYDVR0OBBYEFJtcRij8M5MAIQxvXAxaSMme9dESMAoGCCqGSM49",
    "BAMCA0gAMEUCIQD8Fo1GUKNnuVQ35Q6uYNPwd7v0cQ59oSxTAOi2klazWQIgQ1tV",
    "lWHFYjgWs9Vhw7s+vIlxVuEZojVUEzzjS4U7pdQ=",
    "-----END CERTIFICATE-----",
  ].join("\n"),
};

const ctx = { locale: "zh-CN", config: {}, env: {} } as KernelHostContext;
const ready = { active: true, today_checked_in: false, streak_days: 4, total_credits: 17 };
const ok = (data: unknown) => Response.json({ code: 0, data });
const credits = (...Accounts: unknown[]) => ok({ Response: { Data: { Accounts } } });
const url = (host: string, action: string) => `https://${host}/v2/billing/meter/${action}`;
const calls: { url: string; transport: "direct" | "proxy"; options: RequestInit & { proxy?: string | null; agent?: unknown; rejectUnauthorized?: boolean } }[] = [];
const replies: (Response | (() => Response))[] = [];
let dir: string;
let target: BillingTarget;
let restore: () => void;

function signIn(auth: Record<string, unknown> = {}) {
  const account = { uid: "test-user", enterpriseId: "test-tenant" };
  writeFileSync(target.authFile, JSON.stringify({ account, auth: { accessToken: "mock-only", ...auth } }));
}

function nextReply(): Response {
  const next = replies.shift();
  if (!next) throw new Error("Unexpected request");
  return typeof next === "function" ? next() : next;
}

function stubDirectRequest(
  options: https.RequestOptions,
  onResponse?: (res: http.IncomingMessage) => void,
) {
  const chunks: Buffer[] = [];
  const req = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
    final(cb) {
      calls.push({
        url: `https://${options.hostname}${options.path}`,
        transport: "direct",
        options: {
          method: options.method,
          body: Buffer.concat(chunks).toString("utf8"),
          headers: options.headers as Record<string, string>,
          agent: options.agent,
          rejectUnauthorized: options.rejectUnauthorized,
        },
      });
      queueMicrotask(() => {
        if (options.signal?.aborted) {
          req.destroy(options.signal.reason instanceof Error ? options.signal.reason : new Error("aborted"));
          return;
        }
        let reply: Response;
        try {
          reply = nextReply();
        } catch (err) {
          req.destroy(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        const headers: Record<string, string> = {};
        reply.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
        const stream = reply.body ? Readable.from(reply.body) : Readable.from([]);
        const res = Object.assign(stream, {
          statusCode: reply.status,
          headers,
          complete: true,
        }) as unknown as http.IncomingMessage;
        onResponse?.(res);
      });
      cb();
    },
  });
  return req as unknown as ReturnType<typeof https.request>;
}

async function failure(promise: Promise<unknown>, code: BillingError["code"]) {
  const err = await promise.then(() => null, e => e);
  expect(err).toBeInstanceOf(BillingError);
  expect(err.code).toBe(code);
  expect(`${err.stack} ${JSON.stringify(err)}`).not.toMatch(/mock-only|private-value|slot\.info|test-tenant/);
}

async function runLoopbackChild() {
  let mode = "ok";
  let useUntrusted = false;
  const serverHits: { method?: string; host?: string; path?: string; auth?: string }[] = [];
  const proxyHits: string[] = [];

  const handler: http.RequestListener = (req, res) => {
    serverHits.push({
      method: req.method,
      host: req.headers.host,
      path: req.url,
      auth: String(req.headers.authorization ?? ""),
    });
    req.resume();
    if (mode === "redirect") {
      res.writeHead(302, { Location: "https://127.0.0.1:1/never" });
      res.end();
      return;
    }
    if (mode === "stall") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"code":');
      return;
    }
    if (mode === "reset") {
      res.writeHead(200, { "content-type": "application/json", "content-length": "200" });
      res.write('{"code":0,"da');
      setTimeout(() => res.socket?.destroy(), 10);
      return;
    }
    if (mode === "oversized-header") {
      res.writeHead(200, { "content-type": "application/json", "content-length": String(3 * 1024 * 1024) });
      res.end("{}");
      return;
    }
    if (mode === "oversized-chunked") {
      res.writeHead(200, { "content-type": "application/json" });
      const chunk = Buffer.alloc(256 * 1024, 0x61);
      for (let i = 0; i < 10; i++) res.write(chunk);
      res.end();
      return;
    }
    const payload = req.url?.endsWith("/checkin-activity-status")
      ? { active: true, today_checked_in: false, streak_days: 2, total_credits: 5 }
      : req.url?.endsWith("/daily-checkin")
        ? { credit: 1, streak_days: 3, total_credits: 6 }
        : { Response: { Data: { Accounts: [] } } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: payload }));
  };

  const server = https.createServer(TEST_TRUSTED_CERT, handler);
  const badServer = https.createServer(TEST_UNTRUSTED_CERT, handler);
  const proxy = http.createServer((req, res) => {
    proxyHits.push(String(req.url ?? ""));
    res.writeHead(502);
    res.end();
  });
  proxy.on("connect", (req, sock) => {
    proxyHits.push(String(req.url ?? ""));
    const dest = (useUntrusted ? badServer : server).address() as net.AddressInfo;
    const up = net.connect(dest.port, "127.0.0.1", () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  });
  await Promise.all([server, badServer, proxy].map(s => new Promise<void>(r => s.listen(0, "127.0.0.1", r))));
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;

  // Redirect only the TCP destination to 127.0.0.1 while keeping real TLS SNI,
  // Host header, rejectUnauthorized: true, and empty NO_PROXY.
  let onStallFirstChunk: (() => void) | null = null;
  const origRequest = https.request;
  const wrap = spyOn(https, "request").mockImplementation((...args: unknown[]) => {
    const [opts, cb] = args as [https.RequestOptions, ((res: http.IncomingMessage) => void) | undefined];
    const dest = (useUntrusted ? badServer : server).address() as net.AddressInfo;
    const host = String(opts.hostname ?? "");
    return origRequest({
      ...opts,
      hostname: "127.0.0.1",
      port: dest.port,
      servername: host,
      headers: { ...(opts.headers ?? {}), Host: host },
    }, (res) => {
      if (onStallFirstChunk) {
        res.once("readable", () => {
          const notify = onStallFirstChunk;
          onStallFirstChunk = null;
          notify?.();
        });
      }
      cb?.(res);
    });
  });
  const origFetch = globalThis.fetch;
  const fetchWrap = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const res = await origFetch(input, init);
    if (!onStallFirstChunk || !res.body) return res;
    const notify = onStallFirstChunk;
    onStallFirstChunk = null;
    const [main, tap] = res.body.tee();
    const reader = tap.getReader();
    void reader.read().then(({ done }) => {
      if (!done) notify();
      return reader.cancel();
    }).catch(() => {});
    return new Response(main, { status: res.status, statusText: res.statusText, headers: res.headers });
  });

  const workDir = mkdtempSync(join(tmpdir(), "wb-loopback-"));
  const authFile = join(workDir, "slot.info");
  const writeAuth = (domain?: string) => writeFileSync(authFile, JSON.stringify({
    account: { uid: "u1" },
    auth: { accessToken: "mock-only", ...(domain ? { domain } : {}) },
  }));
  const baseEnv = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "" };
  const ctxFor = (config: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) =>
    ({ locale: "zh-CN", config, env: { ...baseEnv, ...extraEnv } }) as never;
  const expectCode = async (p: Promise<unknown>, code: BillingError["code"], label: string) => {
    const err = await p.then(() => null, e => e);
    if (!(err instanceof BillingError) || err.code !== code) {
      throw new Error(`${label}: expected ${code}, got ${err?.code ?? err}`);
    }
  };
  const envSnapshot = () => JSON.stringify([
    process.env.HTTPS_PROXY,
    process.env.HTTP_PROXY,
    process.env.ALL_PROXY,
    process.env.NO_PROXY,
    process.env.no_proxy,
    process.env.NODE_TLS_REJECT_UNAUTHORIZED,
  ]);
  const initialEnv = envSnapshot();
  const uncaught: string[] = [];
  process.on("uncaughtException", (e) => {
    uncaught.push(String(e));
    console.error(e);
    process.exitCode = 1;
  });

  try {
    // 1. Direct modes must NOT hit the proxy even with empty NO_PROXY.
    const desktop: BillingTarget = { id: "d", label: "D", backend: "desktop", authFile };
    const domesticCli: BillingTarget = { id: "c", label: "C", backend: "cli", edition: "domestic", authFile };
    const intlCli: BillingTarget = { id: "i", label: "I", backend: "cli", edition: "international", authFile };

    writeAuth();
    await fetchCredits(ctxFor({}), desktop);
    await fetchCheckinStatus(ctxFor({}), desktop);
    await performCheckin(ctxFor({}), desktop);
    await fetchCredits(ctxFor({ proxyMode: "system" }), desktop);
    await fetchCredits(ctxFor({ bypassProxy: true }), desktop);
    writeAuth("https://www.codebuddy.cn");
    await fetchCredits(ctxFor({}), domesticCli);
    await fetchCredits(ctxFor({ proxyMode: "follow" }, { NO_PROXY: ".codebuddy.cn:443" }), domesticCli);
    if (proxyHits.length !== 0) throw new Error("Direct request hit proxy: " + JSON.stringify(proxyHits));
    if (serverHits.length !== 8) throw new Error("Expected 8 direct hits, got " + serverHits.length);

    // 2. Positive controls: proxied modes MUST hit the CONNECT proxy and tunnel to loopback.
    writeAuth("https://www.codebuddy.ai");
    await fetchCredits(ctxFor({}), intlCli);
    writeAuth();
    await fetchCredits(ctxFor({ proxyMode: "follow" }), desktop);
    await fetchCredits(ctxFor({ bypassProxy: false }), desktop);
    // Bun fetch may reuse the established CONNECT tunnel for consecutive same-host requests.
    if (serverHits.length !== 11) throw new Error("Expected 11 total server hits, got " + serverHits.length);
    if (JSON.stringify(serverHits.slice(8).map(h => h.host)) !== JSON.stringify(["www.codebuddy.ai", "www.workbuddy.cn", "www.workbuddy.cn"])) {
      throw new Error("Unexpected proxied server hosts: " + JSON.stringify(serverHits.slice(8)));
    }
    if (JSON.stringify(proxyHits.slice(0, 2)) !== JSON.stringify(["www.codebuddy.ai:443", "www.workbuddy.cn:443"]) ||
        proxyHits.some(hit => hit !== "www.codebuddy.ai:443" && hit !== "www.workbuddy.cn:443")) {
      throw new Error("Unexpected proxy hits: " + JSON.stringify(proxyHits));
    }

    // 3. Direct & proxied edge cases against real loopback servers.
    const directCtx = ctxFor({});
    const proxiedCtx = ctxFor({ proxyMode: "follow" });

    mode = "redirect";
    await expectCode(fetchCredits(directCtx, desktop), "rejected", "direct-redirect");
    await expectCode(fetchCredits(proxiedCtx, desktop), "rejected", "proxied-redirect");

    mode = "ok";
    useUntrusted = true;
    await expectCode(fetchCredits(directCtx, desktop), "network", "direct-tls");
    await expectCode(fetchCredits(proxiedCtx, desktop), "network", "proxied-tls");
    useUntrusted = false;

    mode = "reset";
    await expectCode(fetchCredits(directCtx, desktop), "network", "direct-reset");

    mode = "oversized-header";
    await expectCode(fetchCredits(directCtx, desktop), "invalid-response", "direct-oversized-header");
    await expectCode(fetchCredits(proxiedCtx, desktop), "invalid-response", "proxied-oversized-header");

    mode = "oversized-chunked";
    await expectCode(fetchCredits(directCtx, desktop), "invalid-response", "direct-oversized-chunked");
    await expectCode(fetchCredits(proxiedCtx, desktop), "invalid-response", "proxied-oversized-chunked");

    mode = "stall";
    for (const [label, c] of [["direct-cancel-body", directCtx], ["proxied-cancel-body", proxiedCtx]] as const) {
      const ac = new AbortController();
      let sawFirstChunk = false;
      onStallFirstChunk = () => { sawFirstChunk = true; ac.abort(); };
      await expectCode(fetchCredits(c, desktop, ac.signal), "cancelled", label);
      onStallFirstChunk = null;
      if (!sawFirstChunk) throw new Error(`${label}: aborted before first body chunk`);
    }
    for (const [label, c] of [["direct-timeout-body", directCtx], ["proxied-timeout-body", proxiedCtx]] as const) {
      const ac = new AbortController();
      let sawFirstChunk = false;
      onStallFirstChunk = () => { sawFirstChunk = true; ac.abort(); };
      const timer = spyOn(AbortSignal, "timeout").mockReturnValue(ac.signal);
      try {
        await expectCode(fetchCredits(c, desktop), "timeout", label);
      } finally {
        onStallFirstChunk = null;
        timer.mockRestore();
      }
      if (!sawFirstChunk) throw new Error(`${label}: timed out before first body chunk`);
    }

    if (envSnapshot() !== initialEnv) throw new Error("process.env mutated");
    if (uncaught.length) throw new Error("uncaughtException: " + uncaught.join("; "));
    console.log(JSON.stringify({ ok: true, directServerHits: serverHits.slice(0, 8), proxyHits }));
  } finally {
    fetchWrap.mockRestore();
    wrap.mockRestore();
    proxy.close();
    server.close();
    badServer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.env.WB_LOOPBACK_CHILD === "1") {
  runLoopbackChild().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
} else {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "workbuddy-billing-"));
  target = { id: "test", label: "Account", backend: "desktop", authFile: join(dir, "slot.info") };
  const fetchStub = spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    calls.push({ url: String(input), transport: "proxy", options: options ?? {} });
    return nextReply();
  });
  const httpsStub = spyOn(https, "request").mockImplementation((...args: unknown[]) => {
    const [options, callback] = args as [https.RequestOptions, ((res: http.IncomingMessage) => void) | undefined];
    return stubDirectRequest(options, callback);
  });
  restore = () => {
    fetchStub.mockRestore();
    httpsStub.mockRestore();
  };
  signIn();
});

afterEach(() => {
  restore();
  calls.length = replies.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("isolated billing requests", () => {
  test("uses only the desktop slot, tenant headers and a read-only request", async () => {
    signIn({ refreshToken: "private-value" });
    const before = readFileSync(target.authFile, "utf8");
    replies.push(credits());
    const result = await fetchCredits({ ...ctx, env: { CODEBUDDY_AUTH_TOKEN: "private-value" } }, target);
    expect(result).toEqual({ total: 0, used: 0, remaining: 0, groups: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(url("www.workbuddy.cn", "get-user-resource"));
    const opts = calls[0]!.options;
    expect(calls[0]!.transport).toBe("direct");
    expect(opts.method).toBe("POST");
    expect(opts.body).toBe("{}");
    expect(opts.agent).toBe(false);
    expect(opts.rejectUnauthorized).toBe(true);
    expect(opts.headers).toMatchObject({
      Authorization: "Bearer mock-only", "X-User-Id": "test-user", "X-Enterprise-Id": "test-tenant",
      "X-Tenant-Id": "test-tenant", "X-Domain": "www.workbuddy.cn", "X-Product": "SaaS",
    });
    expect(JSON.stringify(opts)).not.toContain("private-value");
    expect(readFileSync(target.authFile, "utf8")).toBe(before);
  });

  test("routes CLI by production domain or issuer and honors the existing proxy modes and priority", async () => {
    target.backend = "cli";
    const proxy = "http://127.0.0.1:9999";
    const host = { ...ctx, proxyEnv: { HTTPS_PROXY: proxy } };
    replies.push(credits(), credits(), credits(), credits(), credits(), credits(), credits(), credits());
    await fetchCredits(host, target);
    const claims = Buffer.from(JSON.stringify({ iss: "https://copilot.tencent.com" })).toString("base64url");
    signIn({ accessToken: `mock.${claims}.test` });
    await fetchCredits(host, target);
    signIn({ domain: "https://www.codebuddy.cn/" });
    await fetchCredits({ ...host, config: { proxyMode: "follow" } }, target);
    await fetchCredits({ ...host, config: { proxyMode: "system" } }, target);
    await fetchCredits({ ...host, env: { no_proxy: ".codebuddy.cn:443" }, config: { proxyMode: "follow" } }, target);
    await fetchCredits({ ...host, config: { bypassProxy: true } }, target);
    await fetchCredits({ ...host, config: { bypassProxy: false }, env: { HTTP_PROXY: "http://127.0.0.1:1111" } }, target);
    await fetchCredits({ ...ctx, config: { proxyMode: "follow" }, env: { all_proxy: "127.0.0.1:2222", socks_proxy: "socks5://127.0.0.1:3333" } }, target);
    expect(calls.map(c => [new URL(c.url).hostname, c.transport, c.options.proxy ?? null])).toEqual([
      ["www.codebuddy.ai", "proxy", proxy],
      ["www.codebuddy.cn", "direct", null],
      ["www.codebuddy.cn", "proxy", proxy],
      ["www.codebuddy.cn", "direct", null],
      ["www.codebuddy.cn", "direct", null],
      ["www.codebuddy.cn", "direct", null],
      ["www.codebuddy.cn", "proxy", proxy],
      ["www.codebuddy.cn", "proxy", "http://127.0.0.1:2222"],
    ]);
  });

  test("enforces CLI edition fallback domain and rejects cross-edition credentials", async () => {
    target.backend = "cli";
    replies.push(credits(), credits(), credits());

    // Domestic with no domain/iss falls back to www.codebuddy.cn.
    signIn();
    await fetchCredits(ctx, { ...target, edition: "domestic" });
    // Domestic with copilot.tencent.com normalizes to www.codebuddy.cn and passes.
    signIn({ domain: "https://copilot.tencent.com" });
    await fetchCredits(ctx, { ...target, edition: "domestic" });
    // International with no domain/iss falls back to www.codebuddy.ai.
    signIn();
    await fetchCredits(ctx, { ...target, edition: "international" });
    expect(calls.map(c => new URL(c.url).hostname)).toEqual([
      "www.codebuddy.cn", "www.codebuddy.cn", "www.codebuddy.ai",
    ]);

    // Cross-edition domain and JWT iss are rejected before fetch.
    signIn({ domain: "https://www.codebuddy.ai" });
    await failure(fetchCredits(ctx, { ...target, edition: "domestic" }), "invalid-host");
    const intlClaims = Buffer.from(JSON.stringify({ iss: "https://www.codebuddy.ai" })).toString("base64url");
    signIn({ accessToken: `mock.${intlClaims}.test` });
    await failure(performCheckin(ctx, { ...target, edition: "domestic" }), "invalid-host");

    signIn({ domain: "https://copilot.tencent.com" });
    await failure(fetchCredits(ctx, { ...target, edition: "international" }), "invalid-host");
    signIn({ domain: "https://www.codebuddy.cn" });
    await failure(fetchCheckinStatus(ctx, { ...target, edition: "international" }), "invalid-host");

    // Conflicting domain and JWT iss are rejected even when each individually belongs to the allowlist.
    signIn({ domain: "https://www.codebuddy.cn", accessToken: `mock.${intlClaims}.test` });
    await failure(fetchCredits(ctx, { ...target, edition: "domestic" }), "invalid-host");
    // Matching normalized domain and issuer pass.
    const domClaims = Buffer.from(JSON.stringify({ iss: "https://www.codebuddy.cn" })).toString("base64url");
    replies.push(credits());
    signIn({ domain: "https://copilot.tencent.com", accessToken: `mock.${domClaims}.test` });
    await fetchCredits(ctx, { ...target, edition: "domestic" });
    expect(calls).toHaveLength(4);
  });

  test("rejects nonempty sources that normalize to empty hosts before billing", async () => {
    const token = (iss: string) => `mock.${Buffer.from(JSON.stringify({ iss })).toString("base64url")}.test`;
    expect(resolveAuthBillingHost({ domain: " ", accessToken: token(" ") }, "cli", "domestic"))
      .toEqual({ ok: true, host: "www.codebuddy.cn", explicit: false });
    for (const auth of [{ domain: "https://" }, { domain: "www.codebuddy.cn", accessToken: token("/") }]) {
      expect(resolveAuthBillingHost(auth, "cli", "domestic")).toEqual({ ok: false });
      signIn(auth);
      await failure(fetchCredits(ctx, { ...target, backend: "cli", edition: "domestic" }), "invalid-host");
    }
    expect(calls).toHaveLength(0);
  });

  test("accepts real OIDC realm issuer URLs while still rejecting arbitrary or mismatched paths", async () => {
    const token = (iss: string) => `mock.${Buffer.from(JSON.stringify({ iss })).toString("base64url")}.test`;
    expect(resolveAuthBillingHost({
      domain: "www.codebuddy.cn",
      accessToken: token("https://www.codebuddy.cn/auth/realms/copilot"),
    }, "cli", "domestic")).toEqual({ ok: true, host: "www.codebuddy.cn", explicit: true });
    expect(resolveAuthBillingHost({
      domain: "copilot.tencent.com",
      accessToken: token("https://www.codebuddy.cn/auth-v2/realms/copilot"),
    }, "cli", "domestic")).toEqual({ ok: true, host: "www.codebuddy.cn", explicit: true });
    expect(resolveAuthBillingHost({
      domain: "www.workbuddy.cn",
      accessToken: token("https://www.codebuddy.cn/auth/realms/copilot"),
    }, "cli", "domestic")).toEqual({ ok: true, host: "www.codebuddy.cn", explicit: true });
    expect(resolveAuthBillingHost({
      domain: "www.codebuddy.ai",
      accessToken: token("https://www.codebuddy.ai/auth/realms/copilot"),
    }, "cli", "international")).toEqual({ ok: true, host: "www.codebuddy.ai", explicit: true });
    expect(resolveAuthBillingHost({
      domain: "www.workbuddy.cn",
      accessToken: token("https://www.workbuddy.cn/auth/realms/copilot"),
    }, "desktop")).toEqual({ ok: true, host: "www.workbuddy.cn", explicit: true });

    for (const invalid of [
      { domain: "www.codebuddy.cn", accessToken: token("https://www.codebuddy.ai/auth/realms/copilot") },
      { domain: "www.codebuddy.cn", accessToken: token("https://www.codebuddy.cn/other/path") },
      { domain: "www.codebuddy.cn", accessToken: token("https://evil.test/auth/realms/copilot") },
      { domain: "www.codebuddy.cn", accessToken: token("https://www.codebuddy.cn:8443/auth/realms/copilot") },
      { domain: "www.codebuddy.cn", accessToken: token("https://www.codebuddy.cn/auth/realms/copilot?x=1") },
      { domain: "https://www.codebuddy.cn/auth/realms/copilot" },
    ]) {
      expect(resolveAuthBillingHost(invalid, "cli", "domestic")).toEqual({ ok: false });
    }
  });

  test("refuses untrusted domains and redirects without following them", async () => {
    for (const domain of ["www.workbuddy.cn.evil.test", "www.codebuddy.cn:8443", "https://evil.test@www.codebuddy.cn",
      "http://www.codebuddy.cn", "www.codebuddy.ai/path", "staging.workbuddy.cn", "www.workbuddy.cn?query"]) {
      signIn({ domain });
      await failure(performCheckin(ctx, target), "invalid-host");
    }
    const claims = Buffer.from(JSON.stringify({ iss: "https://evil.test" })).toString("base64url");
    signIn({ accessToken: `mock.${claims}.test` });
    await failure(fetchCredits(ctx, target), "invalid-host");
    expect(calls).toHaveLength(0);
    signIn();
    replies.push(Response.redirect("https://evil.test", 302));
    await failure(performCheckin(ctx, target), "rejected");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.transport).toBe("direct");
    replies.push(Response.redirect("https://evil.test", 302));
    await failure(performCheckin({ ...ctx, proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:9999" }, config: { proxyMode: "follow" } }, target), "rejected");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.transport).toBe("proxy");
    expect(calls[1]!.options.redirect).toBe("error");
  });

  test("missing, logged out, malformed, expired and API-key slots cannot send requests", async () => {
    rmSync(target.authFile);
    await failure(fetchCredits(ctx, target), "signed-out");
    writeFileSync(target.authFile, "private-value");
    await failure(fetchCredits(ctx, target), "signed-out");
    const expired = Buffer.from(JSON.stringify({ exp: 1000 })).toString("base64url");
    for (const auth of [{ accessToken: "" }, { expiresAt: Date.now() - 10 }, { tokenType: "ApiKey" },
      { accessToken: `mock.${expired}.test` }, { expiresAt: "malformed" }]) {
      signIn(auth);
      await failure(performCheckin(ctx, target), "signed-out");
    }
    signIn();
    writeFileSync(`${target.authFile}.logged-out`, "");
    await failure(fetchCheckinStatus(ctx, target), "signed-out");
    expect(calls).toHaveLength(0);
  });

  test("redacts HTTP errors, failed JSON, transport errors, cancellation and timeout reasons", async () => {
    replies.push(new Response("private-value", { status: 401 }), new Response("private-value", { status: 403 }),
      new Response("private-value"), Response.json({ code: 12, msg: "private-value" }),
      () => { throw new Error("private-value"); });
    for (const code of ["signed-out", "signed-out", "invalid-response", "rejected", "network"] as const) {
      await failure(fetchCredits(ctx, target), code);
    }
    await failure(fetchCredits(ctx, target, AbortSignal.abort("private-value")), "cancelled");
    expect(calls).toHaveLength(5);
    const timeout = new AbortController();
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    try {
      replies.push(() => { timeout.abort("private-value"); return ok(ready); });
      await failure(performCheckin(ctx, target), "timeout");
      expect(timer).toHaveBeenCalledWith(12_000);
      expect(calls).toHaveLength(6);
    } finally {
      timer.mockRestore();
    }
  });
});

describe("Credits", () => {
  test("prefers precise cycle and one-off values, clamps, ignores expired packs and names duplicates", async () => {
    target.modelNames = ["Model-A", "Model A"];
    const cycle = "2099-02-01 00:00:00";
    const end = Date.parse("2099-02-02T00:00:00+08:00");
    replies.push(credits(
      { PackageName: "Team", CycleEndTime: cycle, DeductionEndTime: end / 1000,
        CapacitySize: 25, CapacityRemainPrecise: "8.25", CapacityRemain: 8, CycleCapacityRemain: 1 },
      { PackageName: "Team", CycleEndTime: cycle, DeductionEndTime: end + 9 * 86400000,
        CycleCapacitySizePrecise: "19.75", CycleCapacitySize: 20, CycleCapacityUsedPrecise: "3.50", CapacitySize: 100 },
      { SubProductName: "Out", CapacitySize: 3, CapacityRemain: -1, DeductionEndTime: "2098-01-01T00:00:00-05:00" },
      { CapacitySize: 0, CapacityRemain: 8 },
      { CapacitySize: 5, CapacityRemain: 8 },
      { CapacitySize: 100, CapacityRemain: 100, DeductionEndTime: Date.now() - 1 },
      { CycleCapacitySize: 100, CycleCapacityRemain: 100, CycleEndTime: 1, DeductionEndTime: end },
    ));
    const { groups, ...summary } = await fetchCredits(ctx, target);
    expect(summary).toEqual({ total: 52.75, remaining: 29.5, used: 23.25 });
    expect(groups.map(g => g.name)).toEqual(["Credits", "Team #1", "Team #2", "积分包", "Out"]);
    expect(groups[0]!.description).toContain("Models: model a");
    expect(groups.slice(1).every(g => !g.description?.includes("Models:"))).toBe(true);
    expect(groups[0]!.buckets[0]).toMatchObject({ id: "credits:total", name: "29.5/52.75", resetTime: "2099-01-31T16:00:00.000Z" });
    expect(groups[2]!.buckets[0]!.resetTime).toBe(new Date(end).toISOString());
    expect(groups[3]!.buckets[0]!.remainingFraction).toBe(1);
    expect(groups[4]!.buckets[0]!.remainingFraction).toBe(0);
  });

  test("zero precise balance wins over rounded values; invalid envelopes do not become zero quotas", async () => {
    replies.push(credits({ CapacitySize: 20, CapacityRemain: 5, CapacityRemainPrecise: "0" }),
      credits({ CapacitySize: 20, CapacityRemain: 5, DeductionEndTime: 100 }), ok({}), ok({ Response: { Error: {} } }),
      credits({}), credits({ CapacitySize: 10 }), credits({ CapacitySize: 10, CapacityRemain: 3, DeductionEndTime: "bad" }));
    const result = await fetchCredits(ctx, target);
    expect(result.remaining).toBe(0);
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0]!.buckets[0]!.resetTime).toBeNull();
    expect((await fetchCredits(ctx, target)).groups).toEqual([]);
    for (let i = 0; i < 5; i++) await failure(fetchCredits(ctx, target), "invalid-response");
  });
});

describe("daily check-in", () => {
  test("status refresh never submits; inactive, unavailable and already-checked slots stop at status", async () => {
    replies.push(ok(ready), ok({ active: false }), new Response(null, { status: 404 }),
      ok({ active: true, checked_in: true }), ok({ ...ready, checked_in: true }));
    expect((await fetchCheckinStatus(ctx, target)).todayCheckedIn).toBe(false);
    for (const outcome of ["no-activity", "no-activity", "already", "already"]) {
      expect((await performCheckin(ctx, target)).outcome).toBe(outcome);
    }
    expect(calls.map(c => c.url)).toEqual(Array(5).fill(url("www.workbuddy.cn", "checkin-activity-status")));
  });

  test("only a confirmed award updates the streak; duplicate and inactive races do not claim Credits", async () => {
    replies.push(ok(ready), ok({ credit: "2.5" }), ok(ready), Response.json({ error_code: "10001" }, { status: 400 }),
      ok(ready), Response.json({ code: 10, msg: "今日已签到" }), ok(ready), new Response(null, { status: 404 }));
    expect(await performCheckin(ctx, target)).toMatchObject({
      outcome: "checked-in", todayCheckedIn: true, todayCredit: 2.5, streakDays: 5, totalCredits: 19.5,
    });
    for (let i = 0; i < 2; i++) {
      expect(await performCheckin(ctx, target)).toMatchObject({ outcome: "already", todayCheckedIn: true, totalCredits: 17 });
    }
    expect(await performCheckin(ctx, target)).toMatchObject({ outcome: "no-activity", active: false });
    expect(calls.map(c => c.url.split("/").at(-1))).toEqual(Array(4).fill(["checkin-activity-status", "daily-checkin"]).flat());
  });

  test("malformed status, declined check-ins and ambiguous responses never report success", async () => {
    replies.push(ok({ active: true }), ok(ready), Response.json({ msg: "private-value" }),
      ok(ready), ok({ success: false, credit: 2 }), ok(ready), ok({}), ok(ready));
    await failure(performCheckin(ctx, target), "invalid-response");
    await failure(performCheckin(ctx, target), "invalid-response");
    await failure(performCheckin(ctx, target), "rejected");
    await failure(performCheckin(ctx, target), "invalid-response");
    expect(calls.filter(c => c.url.endsWith("daily-checkin"))).toHaveLength(3);
  });

  test("an empty success envelope requires a read-back without a second submission", async () => {
    replies.push(ok(ready), ok({}), ok({ ...ready, today_checked_in: true, today_credit: 3, total_credits: 20 }));
    expect(await performCheckin(ctx, target)).toMatchObject({ outcome: "checked-in", todayCredit: 3, totalCredits: 20 });
    expect(calls.filter(c => c.url.endsWith("daily-checkin"))).toHaveLength(1);
  });

  test("aborted and replaced sessions cannot submit after the status response", async () => {
    const controller = new AbortController();
    replies.push(() => { controller.abort("private-value"); return ok(ready); },
      () => { signIn({ accessToken: "replacement" }); return ok(ready); });
    await failure(performCheckin(ctx, target, controller.signal), "cancelled");
    await failure(performCheckin(ctx, target), "signed-out");
    expect(calls.filter(c => c.url.endsWith("daily-checkin"))).toHaveLength(0);
  });

  test("early direct response stream error before body read fails safely as network", async () => {
    const httpsStub = spyOn(https, "request").mockImplementation((...args: unknown[]) => {
      const [, callback] = args as [https.RequestOptions, ((res: http.IncomingMessage) => void) | undefined];
      const req = new Writable({
        write(_c, _e, cb) { cb(); },
        final(cb) {
          queueMicrotask(() => {
            const stream = new Readable({ read() {} });
            const res = Object.assign(stream, { statusCode: 200, headers: {}, complete: false }) as unknown as http.IncomingMessage;
            callback?.(res);
            stream.destroy(new Error("private-value"));
          });
          cb();
        },
      });
      return req as unknown as ReturnType<typeof https.request>;
    });
    try {
      await failure(fetchCredits(ctx, target), "network");
    } finally {
      httpsStub.mockRestore();
    }
  });
});

describe("loopback proxy routing and TLS regressions", () => {
  test("real direct requests bypass HTTPS_PROXY/HTTP_PROXY/ALL_PROXY while proxied modes tunnel through it", async () => {
    const caPath = join(dir, "loopback-ca.pem");
    const preloadPath = resolve(import.meta.dir, "./preload.ts");
    writeFileSync(caPath, TEST_TRUSTED_CERT.cert);

    // Run in an isolated Bun process with all inherited proxy/TLS overrides stripped
    // case-insensitively and NO_PROXY left empty so nothing can leak outside 127.0.0.1.
    const blockedEnv = new Set([
      "node_tls_reject_unauthorized",
      "node_extra_ca_certs",
      "node_use_env_proxy",
      "node_options",
      "ssl_cert_file",
      "ssl_cert_dir",
    ]);
    const childEnv: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) {
      const lower = key.toLowerCase();
      if (lower.endsWith("_proxy") || lower.includes("proxy") || blockedEnv.has(lower)) continue;
      childEnv[key] = value;
    }
    Object.assign(childEnv, {
      WB_LOOPBACK_CHILD: "1",
      NODE_EXTRA_CA_CERTS: caPath,
      HTTPS_PROXY: "http://127.0.0.1:1",
      HTTP_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "",
    });
    const proc = Bun.spawn([process.execPath, "--preload", preloadPath, import.meta.path], {
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ exitCode, stderr, stdout }).toMatchObject({ exitCode: 0, stderr: "" });
    const result = JSON.parse(stdout.trim());
    expect(result.ok).toBe(true);
    expect(result.directServerHits[0]).toMatchObject({
      method: "POST",
      host: "www.workbuddy.cn",
      path: "/v2/billing/meter/get-user-resource",
      auth: "Bearer mock-only",
    });
    expect(result.proxyHits.slice(0, 2)).toEqual(["www.codebuddy.ai:443", "www.workbuddy.cn:443"]);
    expect(result.proxyHits.every((hit: string) => hit === "www.codebuddy.ai:443" || hit === "www.workbuddy.cn:443")).toBe(true);
  }, 15_000);
});
}
