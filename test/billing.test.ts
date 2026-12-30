import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import { BillingError, fetchCheckinStatus, fetchCredits, performCheckin, type BillingTarget } from "../src/billing.ts";
import { resolveAuthBillingHost } from "../src/runtime.ts";

const ctx = { locale: "zh-CN", config: {}, env: {} } as KernelHostContext;
const ready = { active: true, today_checked_in: false, streak_days: 4, total_credits: 17 };
const ok = (data: unknown) => Response.json({ code: 0, data });
const credits = (...Accounts: unknown[]) => ok({ Response: { Data: { Accounts } } });
const url = (host: string, action: string) => `https://${host}/v2/billing/meter/${action}`;
const calls: { url: string; options: RequestInit & { proxy?: string } }[] = [];
const replies: (Response | (() => Response))[] = [];
let dir: string;
let target: BillingTarget;
let restore: () => void;

function signIn(auth: Record<string, unknown> = {}) {
  const account = { uid: "test-user", enterpriseId: "test-tenant" };
  writeFileSync(target.authFile, JSON.stringify({ account, auth: { accessToken: "mock-only", ...auth } }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "workbuddy-billing-"));
  target = { id: "test", label: "Account", backend: "desktop", authFile: join(dir, "slot.info") };
  const stub = spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    calls.push({ url: String(input), options: options ?? {} });
    const next = replies.shift();
    if (!next) throw new Error("Unexpected request");
    return typeof next === "function" ? next() : next;
  });
  restore = () => stub.mockRestore();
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
    expect(opts.method).toBe("POST");
    expect(opts.body).toBe("{}");
    expect(opts.redirect).toBe("error");
    expect(opts.headers).toMatchObject({
      Authorization: "Bearer mock-only", "X-User-Id": "test-user", "X-Enterprise-Id": "test-tenant",
      "X-Tenant-Id": "test-tenant", "X-Domain": "www.workbuddy.cn", "X-Product": "SaaS",
    });
    expect(JSON.stringify(opts)).not.toContain("private-value");
    expect(readFileSync(target.authFile, "utf8")).toBe(before);
  });

  test("routes CLI by production domain or issuer and honors the existing proxy modes", async () => {
    target.backend = "cli";
    const proxy = "http://127.0.0.1:9999";
    const host = { ...ctx, proxyEnv: { HTTPS_PROXY: proxy } };
    replies.push(credits(), credits(), credits(), credits(), credits());
    await fetchCredits(host, target);
    const claims = Buffer.from(JSON.stringify({ iss: "https://copilot.tencent.com" })).toString("base64url");
    signIn({ accessToken: `mock.${claims}.test` });
    await fetchCredits(host, target);
    signIn({ domain: "https://www.codebuddy.cn/" });
    await fetchCredits({ ...host, config: { proxyMode: "follow" } }, target);
    await fetchCredits({ ...host, config: { proxyMode: "system" } }, target);
    await fetchCredits({ ...host, env: { no_proxy: ".codebuddy.cn:443" }, config: { proxyMode: "follow" } }, target);
    expect(calls.map(c => [new URL(c.url).hostname, c.options.proxy])).toEqual([
      ["www.codebuddy.ai", proxy], ["www.codebuddy.cn", ""], ["www.codebuddy.cn", proxy],
      ["www.codebuddy.cn", ""], ["www.codebuddy.cn", ""],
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
    expect(calls[0]!.options.redirect).toBe("error");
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
