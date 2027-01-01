import { lstatSync, readFileSync } from "node:fs";
import * as https from "node:https";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import {
  buildLaunchBaseEnv,
  decodeJwtPayload,
  resolveAuthBillingHost,
  resolveProxyMode,
  type WorkBuddyBackendKind,
  type WorkBuddyCliEdition,
} from "./runtime.ts";

export interface BillingTarget {
  id: string;
  label: string;
  backend: WorkBuddyBackendKind;
  edition?: WorkBuddyCliEdition;
  authFile: string;
  modelNames?: readonly string[];
}

export interface QuotaGroup {
  name: string;
  description: string | null;
  buckets: {
    id: string;
    window: string;
    name: string;
    remainingFraction: number;
    resetTime: string | null;
  }[];
}

export interface QuotaSummary {
  remaining: number;
  total: number;
  used: number;
  groups: QuotaGroup[];
}

export interface CheckinStatus {
  active: boolean;
  todayCheckedIn: boolean;
  streakDays: number;
  totalCredits: number;
  todayCredit: number | null;
  outcome?: "checked-in" | "already" | "no-activity";
}

const errors = {
  "signed-out": ["Sign in again to access Credits.", "登录已失效，请重新登录后查询积分。"],
  "invalid-host": ["Unsupported billing domain.", "不支持此账号的积分服务域名。"],
  "invalid-response": ["Invalid billing response.", "积分服务返回的数据异常。"],
  network: ["Cannot reach the billing service.", "无法连接积分服务。"],
  timeout: ["Billing request timed out.", "积分请求超时。"],
  cancelled: ["Request cancelled.", "请求已取消。"],
  rejected: ["Billing request rejected.", "积分服务未接受请求。"],
} as const;

export class BillingError extends Error {
  constructor(ctx: KernelHostContext, readonly code: keyof typeof errors) {
    super(errors[code][ctx.locale?.startsWith("zh") ? 1 : 0]);
  }
}

type Fields = Record<string, unknown>;
const fields = (v: unknown): Fields => v && typeof v === "object" && !Array.isArray(v) ? v as Fields : {};
const text = (v: unknown) => typeof v === "string" ? v.trim() : "";
function numeric(v: unknown): number | null {
  const n = typeof v === "number" ? v : /^-?\d+(?:\.\d+)?$/.test(text(v)) ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

// Some billing dates are Beijing local time; numeric timestamps can be seconds or ms.
function timestamp(v: unknown): number | null {
  const n = numeric(v);
  if (n !== null) return n < 1e12 ? n * 1000 : n;
  let iso = text(v).replace(" ", "T");
  if (!iso) return null;
  if (/^\d{4}-\d\d-\d\d$/.test(iso)) iso += "T00:00:00";
  return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : `${iso}+08:00`);
}

function credentials(ctx: KernelHostContext, target: BillingTarget) {
  const { authFile, backend } = target;
  const signedOut = new BillingError(ctx, "signed-out");
  let session: Fields;
  try {
    const stat = lstatSync(authFile);
    if (!stat.isFile() || stat.nlink !== 1 || lstatSync(`${authFile}.logged-out`, { throwIfNoEntry: false })) throw signedOut;
    session = fields(JSON.parse(readFileSync(authFile, "utf8")));
  } catch {
    throw signedOut;
  }
  const auth = fields(session.auth);
  const account = fields(session.account);
  const token = text(auth.accessToken);
  const claims = decodeJwtPayload(token);
  const uid = text(account.uid) || text(account.uniqueUserId) || text(claims.sub);
  const tenant = text(account.enterpriseId);
  if (session.loggedOut || auth.loggedOut || text(auth.tokenType).toLowerCase() === "apikey" ||
      !token || !uid || /[^\x21-\x7e]/.test(token + uid + tenant)) throw signedOut;
  for (const value of [auth.expiresAt, claims.exp]) {
    const expiry = timestamp(value);
    if (expiry !== null && (!Number.isFinite(expiry) || expiry <= Date.now())) throw signedOut;
  }

  // Auth file and JWT metadata are untrusted hints, never arbitrary request URLs.
  const resolved = resolveAuthBillingHost(auth, backend, target.edition, claims);
  if (!resolved.ok) {
    throw new BillingError(ctx, "invalid-host");
  }
  return { host: resolved.host, uid, tenant, token };
}

function billingProxy(ctx: KernelHostContext, host: string): string | null {
  if (resolveProxyMode(ctx.config) === "system") return null;
  const env = buildLaunchBaseEnv(ctx);
  const excluded = env.NO_PROXY?.toLowerCase().split(",").some((entry) => {
    const domain = entry.trim().replace(/^\*?\./, "").replace(/:443$/, "");
    return domain === "*" || host === domain || host.endsWith(`.${domain}`);
  });
  if (excluded) return null;
  const proxyEnv = (ctx as KernelHostContext & { proxyEnv?: typeof env }).proxyEnv;
  for (const source of [proxyEnv, env]) {
    if (!source) continue;
    const entries = Object.entries(source);
    for (const key of ["https_proxy", "http_proxy", "all_proxy", "socks5_proxy", "socks_proxy"]) {
      const value = entries.find(([name]) => name.toLowerCase() === key)?.[1]?.trim();
      if (value) return value.includes("://") ? value : `http://${value}`;
    }
  }
  return null;
}

const REQUEST_BODY = "{}";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

interface BillingResponse {
  status: number;
  redirected: boolean;
  contentLength: string | null;
  body: AsyncIterable<Uint8Array | string> | null;
  discard(): void;
}

// Bun 1.4.x ignores fetch({ proxy: "" / null / false }) when HTTPS_PROXY is
// set in process.env, so direct requests use node:https per request instead.
function sendDirect(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<BillingResponse> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: "https:",
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        signal,
        headers: { ...headers, "Content-Length": String(Buffer.byteLength(REQUEST_BODY)) },
      },
      (res) => {
        // Keep an error listener attached across the headers -> body handoff
        // and forward any early error when iteration begins.
        let earlyError: unknown = null;
        res.on("error", (err) => { earlyError ??= err; });
        const status = res.statusCode ?? 0;
        const body: AsyncIterable<Uint8Array | string> = {
          async *[Symbol.asyncIterator]() {
            if (earlyError) throw earlyError;
            for await (const chunk of res) yield chunk;
            if (res.complete === false) throw new Error("Incomplete response");
          },
        };
        resolve({
          status,
          redirected: status >= 300 && status < 400,
          contentLength: res.headers?.["content-length"] ?? null,
          body,
          discard: () => { res.destroy(); req.destroy(); },
        });
      },
    );
    req.on("error", reject);
    req.end(REQUEST_BODY);
  });
}

async function sendProxied(
  ctx: KernelHostContext,
  url: string,
  proxy: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<BillingResponse> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      body: REQUEST_BODY,
      redirect: "error",
      signal,
      proxy,
      tls: { rejectUnauthorized: true },
      headers,
    } as RequestInit & { proxy: string; tls: { rejectUnauthorized: boolean } });
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "UnexpectedRedirect") {
      throw new BillingError(ctx, "rejected");
    }
    throw error;
  }
  return {
    status: res.status,
    redirected: res.redirected,
    contentLength: res.headers.get("content-length"),
    body: res.body,
    discard: () => { res.body?.cancel().catch(() => {}); },
  };
}

async function readJsonLimited(ctx: KernelHostContext, res: BillingResponse): Promise<unknown> {
  const length = Number(res.contentLength?.trim());
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) {
    throw new BillingError(ctx, "invalid-response");
  }
  if (!res.body) throw new BillingError(ctx, "invalid-response");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    const buf = typeof chunk === "string"
      ? Buffer.from(chunk)
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    total += buf.length;
    if (total > MAX_RESPONSE_BYTES) throw new BillingError(ctx, "invalid-response");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
}

type Endpoint = "get-user-resource" | "checkin-activity-status" | "daily-checkin";

async function request(ctx: KernelHostContext, session: ReturnType<typeof credentials>, endpoint: Endpoint, signal?: AbortSignal) {
  const { host, uid, tenant, token } = session;
  const timeout = AbortSignal.timeout(12_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: BillingResponse | null = null;
  try {
    combined.throwIfAborted();
    const headers: Record<string, string> = {
      Accept: "application/json", "Content-Type": "application/json",
      Authorization: `Bearer ${token}`, "X-User-Id": uid, "X-Domain": host, "X-Product": "SaaS",
      "User-Agent": "BaoCode-WorkBuddy",
      ...(tenant ? { "X-Enterprise-Id": tenant, "X-Tenant-Id": tenant } : {}),
    };
    const url = `https://${host}/v2/billing/meter/${endpoint}`;
    const proxy = billingProxy(ctx, host);
    res = proxy === null
      ? await sendDirect(url, headers, combined)
      : await sendProxied(ctx, url, proxy, headers, combined);
    combined.throwIfAborted();
    if (res.status === 401 || res.status === 403) throw new BillingError(ctx, "signed-out");
    if (res.status === 404 && endpoint !== "get-user-resource") return { active: false } as Fields;
    const submit = endpoint === "daily-checkin";
    if (res.redirected || (res.status !== 200 && !(submit && (res.status === 400 || res.status === 409)))) {
      throw new BillingError(ctx, "rejected");
    }
    const body = fields(await readJsonLimited(ctx, res));
    combined.throwIfAborted();
    const code = numeric(body.code ?? body.error_code);
    const already = /^(?:(?:今日|今天)?已签到(?:过)?|重复签到|already checked[ -]in(?: today)?)[。.!！]?$/i;
    if (submit && (code === 10001 || already.test(text(body.msg ?? body.message)))) return { already: true } as Fields;
    if (code === null) throw new BillingError(ctx, "invalid-response");
    const data = fields(body.data);
    if (res.status !== 200 || code !== 0 || body.success === false || data.success === false) {
      throw new BillingError(ctx, "rejected");
    }
    return data;
  } catch (error) {
    if (signal?.aborted) throw new BillingError(ctx, "cancelled");
    if (timeout.aborted) throw new BillingError(ctx, "timeout");
    if (error instanceof BillingError) throw error;
    throw new BillingError(ctx, error instanceof SyntaxError ? "invalid-response" : "network");
  } finally {
    res?.discard();
  }
}

interface Pack {
  name: string;
  total: number;
  remaining: number;
  expiry: number | null;
  recurring: boolean;
}

const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

function creditPacks(ctx: KernelHostContext, data: Fields, now: number): Pack[] {
  const response = fields(data.Response);
  const accounts = fields(response.Data).Accounts;
  if (response.Error || !Array.isArray(accounts)) throw new BillingError(ctx, "invalid-response");
  const packs: Pack[] = [];
  for (const row of accounts) {
    const item = fields(row);
    const cycle = timestamp(item.CycleEndTime);
    const end = timestamp(item.DeductionEndTime);
    // Short gaps also occur for a final, one-off package. Only a later refill uses Cycle*.
    const recurring = cycle !== null && end !== null && end - cycle > 48 * 3600_000;
    const expiry = recurring ? cycle : end ?? cycle;
    if (expiry !== null && !Number.isFinite(new Date(expiry).getTime())) throw new BillingError(ctx, "invalid-response");
    if (expiry !== null && expiry <= now) continue;
    const amount = (key: string) => {
      const field = `${recurring ? "Cycle" : ""}Capacity${key}`;
      return numeric(item[`${field}Precise`]) ?? numeric(item[field]);
    };
    const total = amount("Size");
    if (total === null || total > Number.MAX_SAFE_INTEGER) throw new BillingError(ctx, "invalid-response");
    if (total <= 0) continue;
    const remaining = amount("Remain");
    const used = amount("Used");
    if (remaining === null && used === null) throw new BillingError(ctx, "invalid-response");
    packs.push({
      name: text(item.PackageName) || text(item.SubProductName) || (ctx.locale?.startsWith("zh") ? "积分包" : "Credit pack"),
      total, remaining: Math.max(0, Math.min(total, remaining ?? total - used!)), expiry, recurring,
    });
  }
  return packs.sort((a, b) => Number(b.remaining > 0) - Number(a.remaining > 0) ||
    (a.expiry ?? Infinity) - (b.expiry ?? Infinity));
}

function group(id: string, name: string, description: string, total: number, remaining: number, expiry: number | null, now: number): QuotaGroup {
  const hours = expiry === null ? null : (expiry - now) / 3600_000;
  return {
    name, description,
    buckets: [{
      id, name: `${round(remaining)}/${round(total)}`, remainingFraction: remaining / total,
      window: hours === null ? "credits" : hours < 48 ? `${Math.ceil(hours)}h` : `${Math.ceil(hours / 24)}d`,
      resetTime: expiry === null ? null : new Date(expiry).toISOString(),
    }],
  };
}

export async function fetchCredits(ctx: KernelHostContext, target: BillingTarget, signal?: AbortSignal): Promise<QuotaSummary> {
  const data = await request(ctx, credentials(ctx, target), "get-user-resource", signal);
  const now = Date.now();
  const packs = creditPacks(ctx, data, now);
  if (!packs.length) return { total: 0, remaining: 0, used: 0, groups: [] };
  const total = packs.reduce((sum, p) => sum + p.total, 0);
  const remaining = packs.reduce((sum, p) => sum + p.remaining, 0);
  const reset = packs.find((p) => p.expiry && p.remaining > 0)?.expiry ?? packs.find((p) => p.expiry)?.expiry ?? null;
  // Only the summary should match models in the host's chat quota bar.
  const models = [...new Set(target.modelNames?.map((s) => s.toLowerCase().replace(/[-\s]+/g, " ").trim()).filter(Boolean))];
  const description = `${round(remaining)} / ${round(total)}` + (models.length ? ` | Models: ${models.join(", ")}` : "");
  const groups = [group("credits:total", "Credits", description, total, remaining, reset, now)];
  const zh = ctx.locale?.startsWith("zh");
  const counts = new Map<string, number>();
  for (const p of packs) counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const [index, p] of packs.entries()) {
    const ordinal = (seen.get(p.name) ?? 0) + 1;
    seen.set(p.name, ordinal);
    const name = counts.get(p.name)! > 1 ? `${p.name} #${ordinal}` : p.name;
    const kind = p.recurring ? (zh ? "周期包" : "Recurring") : (zh ? "一次性" : "One-time");
    const detail = `${kind} · ${zh ? "已用" : "Used"} ${round(p.total - p.remaining)}`;
    groups.push(group(`credits:pack:${index}`, name, detail, p.total, p.remaining, p.expiry, now));
  }
  return { total: round(total), remaining: round(remaining), used: round(total - remaining), groups };
}

function checkinStatus(ctx: KernelHostContext, data: Fields): CheckinStatus {
  const checked = data.today_checked_in ?? data.checked_in;
  if (typeof data.active !== "boolean" || (data.active && typeof checked !== "boolean")) {
    throw new BillingError(ctx, "invalid-response");
  }
  return {
    active: data.active, todayCheckedIn: data.today_checked_in === true || data.checked_in === true,
    streakDays: numeric(data.streak_days) ?? 0,
    totalCredits: numeric(data.total_credits) ?? 0,
    todayCredit: numeric(data.today_credit),
  };
}

export async function fetchCheckinStatus(ctx: KernelHostContext, target: BillingTarget, signal?: AbortSignal): Promise<CheckinStatus> {
  return checkinStatus(ctx, await request(ctx, credentials(ctx, target), "checkin-activity-status", signal));
}

export async function performCheckin(ctx: KernelHostContext, target: BillingTarget, signal?: AbortSignal): Promise<CheckinStatus> {
  const session = credentials(ctx, target);
  const before = checkinStatus(ctx, await request(ctx, session, "checkin-activity-status", signal));
  if (!before.active) return { ...before, outcome: "no-activity" };
  if (before.todayCheckedIn) return { ...before, outcome: "already" };
  // Never submit for a different session if the CLI logged out or changed accounts mid-query.
  const current = credentials(ctx, target);
  if (current.token !== session.token || current.host !== session.host || current.uid !== session.uid || current.tenant !== session.tenant) {
    throw new BillingError(ctx, "signed-out");
  }
  const result = await request(ctx, session, "daily-checkin", signal);
  if (result.active === false) return { ...before, active: false, outcome: "no-activity" };
  if (result.already === true) return { ...before, todayCheckedIn: true, outcome: "already" };
  const credit = numeric(result.credit ?? result.today_credit ?? result.daily_credit);
  const checked = result.today_checked_in ?? result.checked_in;
  if ((checked !== undefined && checked !== true) || (credit !== null && credit < 0)) throw new BillingError(ctx, "rejected");
  if (credit === null && checked !== true) {
    const confirmed = checkinStatus(ctx, await request(ctx, session, "checkin-activity-status", signal));
    if (!confirmed.todayCheckedIn) throw new BillingError(ctx, "invalid-response");
    return { ...confirmed, outcome: "checked-in" };
  }
  return {
    ...before, todayCheckedIn: true, outcome: "checked-in", todayCredit: credit,
    streakDays: numeric(result.streak_days) ?? before.streakDays + 1,
    totalCredits: numeric(result.total_credits) ?? round(before.totalCredits + (credit ?? 0)),
  };
}
