import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import { BillingError, fetchCheckinStatus, fetchCredits, performCheckin, type BillingTarget } from "../src/billing.ts";
import { resolveAuthBillingHost } from "../src/runtime.ts";

const ctx = { locale: "zh-CN", config: {}, env: {} } as KernelHostContext;
const ready = { active: true, today_checked_in: false, streak_days: 4, total_credits: 17 };
const ok = (data: unknown) => Response.json({ code: 0, data });
const credits = (...Accounts: unknown[]) => ok({ Response: { Data: { Accounts } } });
const url = (host: string, action: string) => `https://${host}/v2/billing/meter/${action}`;
const calls: { url: string; transport: "direct" | "proxy"; options: RequestInit & { proxy?: string | null; agent?: unknown; rejectUnauthorized?: boolean } }[] = [];
const replies: (Response | (() => Response))[] = [];
const realHttpsRequest = https.request;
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

function stubDirectRequest(options: https.RequestOptions, onResponse?: (res: EventEmitter & { statusCode: number; headers: Record<string, string>; complete: boolean; resume(): void; destroy(): void }) => void) {
  const req = Object.assign(new EventEmitter(), {
    destroyed: false,
    body: "",
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) this.body += chunk.toString();
      calls.push({
        url: `https://${options.hostname}${options.path}`,
        transport: "direct",
        options: {
          method: options.method,
          body: this.body,
          headers: options.headers as Record<string, string>,
          agent: options.agent,
          rejectUnauthorized: options.rejectUnauthorized,
        },
      });
      queueMicrotask(() => {
        if (this.destroyed) return;
        let reply: Response;
        try {
          reply = nextReply();
        } catch (err) {
          req.emit("error", err);
          return;
        }
        const headers: Record<string, string> = {};
        reply.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
        const res = Object.assign(new EventEmitter(), {
          statusCode: reply.status,
          headers,
          complete: false,
          resumed: false,
          destroyed: false,
          resume() {
            if (this.resumed || this.destroyed) return;
            this.resumed = true;
            void reply.arrayBuffer().then((buf) => {
              if (this.destroyed) return;
              if (buf.byteLength > 0) this.emit("data", Buffer.from(buf));
              this.complete = true;
              this.emit("end");
              this.emit("close");
            }, (err) => {
              if (!this.destroyed) this.emit("error", err);
            });
          },
          destroy() {
            if (this.destroyed) return;
            this.destroyed = true;
            this.emit("close");
          },
        });
        onResponse?.(res);
      });
    },
    destroy(err?: Error) {
      if (this.destroyed) return this;
      this.destroyed = true;
      if (err) queueMicrotask(() => this.emit("error", err));
      return this;
    },
  });
  return req as unknown as ReturnType<typeof https.request>;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "workbuddy-billing-"));
  target = { id: "test", label: "Account", backend: "desktop", authFile: join(dir, "slot.info") };
  const fetchStub = spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    calls.push({ url: String(input), transport: "proxy", options: options ?? {} });
    return nextReply();
  });
  const httpsStub = spyOn(https, "request").mockImplementation((...args: unknown[]) => {
    const [options, callback] = args as [https.RequestOptions, ((res: never) => void) | undefined];
    return stubDirectRequest(options, callback as never);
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

async function failure(promise: Promise<unknown>, code: BillingError["code"]) {
  const err = await promise.then(() => null, e => e);
  expect(err).toBeInstanceOf(BillingError);
  expect(err.code).toBe(code);
  expect(`${err.stack} ${JSON.stringify(err)}`).not.toMatch(/mock-only|private-value|slot\.info|test-tenant/);
}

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
});

function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTlv = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const derSeq = (...parts: Buffer[]) => derTlv(0x30, ...parts);
const derSet = (...parts: Buffer[]) => derTlv(0x31, ...parts);
const derOid = (oid: string) => {
  const [a, b, ...rest] = oid.split(".").map(Number);
  const out = [40 * a! + b!];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return derTlv(0x06, Buffer.from(out));
};
const derInt = (buf: Buffer) => derTlv(0x02, buf[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const derTime = (d: Date) => derTlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z", "ascii"));
const toPem = (label: string, der: Buffer) =>
  `-----BEGIN ${label}-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;

function createTestCert(commonName: string, dnsNames: string[]) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
  const name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derTlv(0x0c, Buffer.from(commonName, "utf8")))));
  const now = Date.now();
  const san = derSeq(...dnsNames.map(d => derTlv(0x82, Buffer.from(d, "ascii"))));
  const exts = derTlv(0xa3, derSeq(
    derSeq(derOid("2.5.29.19"), derTlv(0x01, Buffer.from([0xff])), derTlv(0x04, derSeq(derTlv(0x01, Buffer.from([0xff]))))),
    derSeq(derOid("2.5.29.17"), derTlv(0x04, san)),
  ));
  const tbs = derSeq(
    derTlv(0xa0, derInt(Buffer.from([2]))),
    derInt(Buffer.from([1, 2, 3, 4])),
    sigAlg, name,
    derSeq(derTime(new Date(now - 60_000)), derTime(new Date(now + 86_400_000))),
    name, spki, exts,
  );
  const sig = sign("sha256", tbs, privateKey);
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    cert: toPem("CERTIFICATE", derSeq(tbs, sigAlg, derTlv(0x03, Buffer.from([0]), sig))),
  };
}

describe("loopback proxy routing and TLS regressions", () => {
  test("real direct requests bypass HTTPS_PROXY/HTTP_PROXY/ALL_PROXY while proxied modes tunnel through it", async () => {
    expect(typeof realHttpsRequest).toBe("function");
    const trusted = createTestCert("workbuddy-loopback", ["www.workbuddy.cn", "www.codebuddy.cn", "www.codebuddy.ai"]);
    const untrusted = createTestCert("workbuddy-untrusted", ["www.workbuddy.cn", "www.codebuddy.cn", "www.codebuddy.ai"]);
    const caPath = join(dir, "loopback-ca.pem");
    const scriptPath = join(dir, "loopback-child.ts");
    const billingPath = resolve(import.meta.dir, "../src/billing.ts");
    const preloadPath = resolve(import.meta.dir, "./preload.ts");
    writeFileSync(caPath, trusted.cert);

    // Run in an isolated Bun process with proxy env vars populated before startup.
    // Neither direct nor proxied requests ever leave 127.0.0.1.
    writeFileSync(scriptPath, `
import { spyOn } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BillingError, fetchCheckinStatus, fetchCredits, performCheckin } from ${JSON.stringify(billingPath)};

const trusted = JSON.parse(process.env.TEST_TRUSTED!);
const untrusted = JSON.parse(process.env.TEST_UNTRUSTED!);
let mode = "ok";
let useUntrusted = false;
const serverHits: { method?: string; host?: string; path?: string; auth?: string }[] = [];
const proxyHits: string[] = [];

const server = https.createServer({ key: trusted.key, cert: trusted.cert }, (req, res) => {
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
  if (req.url?.endsWith("/checkin-activity-status")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: { active: true, today_checked_in: false, streak_days: 2, total_credits: 5 } }));
    return;
  }
  if (req.url?.endsWith("/daily-checkin")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 0, data: { credit: 1, streak_days: 3, total_credits: 6 } }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }));
});
await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
const httpsPort = (server.address() as net.AddressInfo).port;

const badServer = https.createServer({ key: untrusted.key, cert: untrusted.cert }, (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }));
});
await new Promise<void>(r => badServer.listen(0, "127.0.0.1", r));
const badPort = (badServer.address() as net.AddressInfo).port;

const proxy = http.createServer((req, res) => {
  proxyHits.push(String(req.url ?? ""));
  res.writeHead(502);
  res.end();
});
proxy.on("connect", (req, sock) => {
  proxyHits.push(String(req.url ?? ""));
  const up = net.connect(useUntrusted ? badPort : httpsPort, "127.0.0.1", () => {
    sock.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
    up.pipe(sock);
    sock.pipe(up);
  });
  up.on("error", () => sock.destroy());
  sock.on("error", () => up.destroy());
});
await new Promise<void>(r => proxy.listen(0, "127.0.0.1", r));
const proxyPort = (proxy.address() as net.AddressInfo).port;
const proxyUrl = \`http://127.0.0.1:\${proxyPort}\`;

// Wrap the real https.request only to keep TCP on 127.0.0.1 while keeping
// original TLS SNI, Host header, rejectUnauthorized: true, and zero proxy bypass cheats.
const origRequest = https.request;
const wrap = spyOn(https, "request").mockImplementation((...args: unknown[]) => {
  const [opts, cb] = args as [https.RequestOptions, ((res: http.IncomingMessage) => void) | undefined];
  const host = String(opts.hostname ?? "");
  return origRequest({
    ...opts,
    hostname: "127.0.0.1",
    port: useUntrusted ? badPort : httpsPort,
    servername: host,
    headers: { ...(opts.headers ?? {}), Host: host },
  }, cb);
});

const workDir = mkdtempSync(join(tmpdir(), "wb-loopback-"));
const authFile = join(workDir, "slot.info");
const writeAuth = (domain?: string) => writeFileSync(authFile, JSON.stringify({
  account: { uid: "u1" },
  auth: { accessToken: "mock-only", ...(domain ? { domain } : {}) },
}));
const baseEnv = {
  HTTPS_PROXY: proxyUrl,
  HTTP_PROXY: proxyUrl,
  ALL_PROXY: proxyUrl,
  NO_PROXY: "localhost,127.0.0.1,::1",
};
const ctxFor = (config: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}) =>
  ({ locale: "zh-CN", config, env: { ...baseEnv, ...extraEnv } }) as never;
const expectCode = async (p: Promise<unknown>, code: string, label: string) => {
  const err = await p.then(() => null, e => e);
  if (!(err instanceof BillingError) || err.code !== code) {
    throw new Error(\`\${label}: expected \${code}, got \${err?.code ?? err}\`);
  }
};
const envSnapshot = JSON.stringify({
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  HTTP_PROXY: process.env.HTTP_PROXY,
  ALL_PROXY: process.env.ALL_PROXY,
  NO_PROXY: process.env.NO_PROXY,
});
const uncaught: string[] = [];
process.on("uncaughtException", (e) => {
  uncaught.push(String(e));
  console.error(e);
  process.exitCode = 1;
});

try {
  // 1. Direct modes must NOT hit the proxy (negative proxy check + real loopback delivery)
  writeAuth();
  await fetchCredits(ctxFor({}), { id: "d", label: "D", backend: "desktop", authFile });
  await fetchCheckinStatus(ctxFor({}), { id: "d", label: "D", backend: "desktop", authFile });
  await performCheckin(ctxFor({}), { id: "d", label: "D", backend: "desktop", authFile });
  await fetchCredits(ctxFor({ proxyMode: "system" }), { id: "d", label: "D", backend: "desktop", authFile });
  await fetchCredits(ctxFor({ bypassProxy: true }), { id: "d", label: "D", backend: "desktop", authFile });

  writeAuth("https://www.codebuddy.cn");
  await fetchCredits(ctxFor({}), { id: "c", label: "C", backend: "cli", edition: "domestic", authFile });
  await fetchCredits(ctxFor({ proxyMode: "follow" }, { NO_PROXY: "localhost,127.0.0.1,.codebuddy.cn:443" }), { id: "c", label: "C", backend: "cli", edition: "domestic", authFile });
  if (proxyHits.length !== 0) throw new Error("Direct request hit proxy: " + JSON.stringify(proxyHits));
  if (serverHits.length !== 8) throw new Error("Expected 8 direct hits, got " + serverHits.length);

  // 2. Positive controls: proxied modes MUST hit the CONNECT proxy and complete via tunnel
  writeAuth("https://www.codebuddy.ai");
  await fetchCredits(ctxFor({}), { id: "i", label: "I", backend: "cli", edition: "international", authFile });
  writeAuth();
  await fetchCredits(ctxFor({ proxyMode: "follow" }), { id: "d", label: "D", backend: "desktop", authFile });
  await fetchCredits(ctxFor({ bypassProxy: false }), { id: "d", label: "D", backend: "desktop", authFile });
  // Bun fetch may reuse the established CONNECT tunnel for consecutive requests to the same host.
  if (serverHits.length !== 11) throw new Error("Expected 11 total server hits, got " + serverHits.length);
  if (JSON.stringify(serverHits.slice(8).map(h => h.host)) !== JSON.stringify(["www.codebuddy.ai", "www.workbuddy.cn", "www.workbuddy.cn"])) {
    throw new Error("Unexpected proxied server hosts: " + JSON.stringify(serverHits.slice(8)));
  }
  if (JSON.stringify(proxyHits.slice(0, 2)) !== JSON.stringify(["www.codebuddy.ai:443", "www.workbuddy.cn:443"]) ||
      proxyHits.some(hit => hit !== "www.codebuddy.ai:443" && hit !== "www.workbuddy.cn:443")) {
    throw new Error("Unexpected proxy hits: " + JSON.stringify(proxyHits));
  }

  // 3. Direct & proxied edge cases against real loopback server
  const desktop = { id: "d", label: "D", backend: "desktop" as const, authFile };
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
  const c1 = new AbortController();
  setTimeout(() => c1.abort(), 50);
  await expectCode(fetchCredits(directCtx, desktop, c1.signal), "cancelled", "direct-cancel-body");
  const c2 = new AbortController();
  setTimeout(() => c2.abort(), 50);
  await expectCode(fetchCredits(proxiedCtx, desktop, c2.signal), "cancelled", "proxied-cancel-body");

  const t1 = new AbortController();
  const timer1 = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    setTimeout(() => t1.abort(), 50);
    return t1.signal;
  });
  try {
    await expectCode(fetchCredits(directCtx, desktop), "timeout", "direct-timeout-body");
  } finally {
    timer1.mockRestore();
  }
  const t2 = new AbortController();
  const timer2 = spyOn(AbortSignal, "timeout").mockImplementation(() => {
    setTimeout(() => t2.abort(), 50);
    return t2.signal;
  });
  try {
    await expectCode(fetchCredits(proxiedCtx, desktop), "timeout", "proxied-timeout-body");
  } finally {
    timer2.mockRestore();
  }

  // 4. Global process.env must remain untouched and zero uncaught errors
  const envAfter = JSON.stringify({
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
    NO_PROXY: process.env.NO_PROXY,
  });
  if (envAfter !== envSnapshot) throw new Error("process.env mutated");
  if (uncaught.length) throw new Error("uncaughtException: " + uncaught.join("; "));
  console.log(JSON.stringify({ ok: true, directServerHits: serverHits.slice(0, 8), proxyHits }));
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  wrap.mockRestore();
  proxy.close();
  server.close();
  badServer.close();
  rmSync(workDir, { recursive: true, force: true });
}
`);

    const proc = Bun.spawn([process.execPath, "--preload", preloadPath, scriptPath], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: caPath,
        HTTPS_PROXY: "http://127.0.0.1:1",
        HTTP_PROXY: "http://127.0.0.1:1",
        ALL_PROXY: "http://127.0.0.1:1",
        NO_PROXY: "localhost,127.0.0.1,::1",
        TEST_TRUSTED: JSON.stringify(trusted),
        TEST_UNTRUSTED: JSON.stringify(untrusted),
      },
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
