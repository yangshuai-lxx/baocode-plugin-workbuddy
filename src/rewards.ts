import type {
  KernelHostContext,
  PluginActionResult,
  PluginActionSpec,
  PluginStatusCard,
  PluginStatusRow,
} from "@baocode/kernel-sdk";
import {
  fetchCheckinStatus,
  fetchCredits,
  performCheckin,
  type BillingTarget,
  type CheckinStatus,
  type QuotaSummary,
} from "./billing.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BEIJING = 8 * 60 * MINUTE;
const RETRY_MINUTES = [1, 5, 30];

const services = {
  fetchCheckinStatus, fetchCredits, performCheckin,
  now: () => Date.now(),
  later(ms: number, fn: () => void) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

type Hooks = {
  // The host supplies only enabled OAuth slots signed in on the current backend.
  targets: () => BillingTarget[];
  onQuota: (target: BillingTarget, summary: QuotaSummary) => void;
  changed: () => void;
};

type Daily = {
  accountId: string;
  status?: CheckinStatus;
  error?: "status" | "checkin" | "auth" | "host";
  failures: number;
  retryAt: number;
};

type Mode = "refresh" | "checkin";
const t = (en: string, zh: string) => ({ en, zh });
const messages = {
  checked: t("Checked in", "签到成功"),
  already: t("Already checked in today", "今日已签"),
  inactive: t("No active event", "暂无活动"),
  refreshed: t("Credits refreshed", "积分已刷新"),
  status: t("Status unavailable", "签到状态查询失败"),
  quota: t("Credits not refreshed", "积分刷新失败"),
  checkin: t("Check-in failed", "签到失败"),
  auth: t("Sign in again", "请重新登录"),
  host: t("Unsupported billing domain", "不支持此积分服务域名"),
  cancelled: t("Cancelled", "已取消"),
};
type Result = (keyof typeof messages)[];
const failures: Result = ["status", "quota", "checkin", "auth", "host", "cancelled"];
type Job = { day: number; mode: Mode; accountId: string; controller: AbortController; promise: Promise<Result> };

function summarize(results: Result[]): PluginActionResult {
  const counts = new Map<keyof typeof messages, number>();
  for (const item of results.flat()) counts.set(item, (counts.get(item) ?? 0) + 1);
  const text = (lang: "en" | "zh") => [...counts].map(([key, n]) =>
    messages[key][lang] + (results.length > 1 ? ` ${n}` : ""),
  ).join(" · ");
  return {
    ok: !failures.some(key => counts.has(key)),
    message: t(text("en"), text("zh")),
    refreshStatus: true,
  };
}

function keyOf(target: BillingTarget): string {
  return JSON.stringify([target.backend, target.edition ?? null, target.id, target.authFile]);
}

function blocked(state: Daily | undefined, now: number) {
  if (state?.status?.todayCheckedIn) return "already";
  if (state?.status?.active === false) return "inactive";
  if (state?.error === "auth" || state?.error === "host") return state.error;
  if (state && state.retryAt > now) return "checkin";
}

export class Rewards {
  private life = new AbortController();
  private cancelTimer?: () => void;
  private readonly jobs = new Map<string, Job>();
  private readonly daily = new Map<string, Daily>();
  private day = -1;

  constructor(
    private readonly ctx: KernelHostContext,
    private readonly hooks: Hooks,
    private readonly api = services,
  ) {}

  private today(): number {
    return Math.floor((this.api.now() + BEIJING) / DAY);
  }

  private get auto(): boolean {
    return this.ctx.config.autoCheckin !== false;
  }

  private targets(): BillingTarget[] | null {
    try {
      return this.hooks.targets();
    } catch {
      // A temporarily unavailable account store must never enable a cached slot.
      return null;
    }
  }

  private changed(): void {
    try {
      this.hooks.changed();
    } catch {
      // The host may already be shutting down.
    }
  }

  start(): void {
    if (this.life.signal.aborted) this.life = new AbortController();
    this.cancelTimer?.();
    this.cancelTimer = this.api.later(0, () => this.tick(true));
  }

  stop(): void {
    this.cancelTimer?.();
    this.life.abort();
    this.jobs.clear();
  }

  cancelAccount(id: string): void {
    // Signing back in can replace expired credentials under the same account ID.
    // Keep only confirmed completions; never carry over an authorization error.
    for (const [key, state] of this.daily) {
      if (state.accountId === id && !state.status?.todayCheckedIn) this.daily.delete(key);
    }
    for (const [key, job] of this.jobs) {
      if (job.accountId !== id) continue;
      job.controller.abort();
      this.jobs.delete(key);
    }
  }

  private tick(scan: boolean): void {
    if (this.life.signal.aborted) return;
    // Wake after suspend without rereading idle accounts every minute.
    const now = this.api.now();
    const day = this.today();
    let delay = Math.min(MINUTE, (day + 1) * DAY - BEIJING - now);
    let changed = false;
    if (this.day !== day) {
      changed = this.daily.size > 0;
      this.daily.clear();
      this.day = day;
    }
    for (const state of this.daily.values()) {
      if (state.retryAt && state.retryAt <= now) {
        state.retryAt = 0;
        changed = true;
      }
      if (state.retryAt) delay = Math.min(delay, state.retryAt - now);
      if (!blocked(state, now) && state.failures <= RETRY_MINUTES.length) scan = true;
    }
    const targets = this.auto && scan ? this.targets() : [];
    this.cancelTimer = this.api.later(delay, () => this.tick(targets === null || day !== this.today()));
    if (changed) this.changed();
    for (const target of targets ?? []) {
      const key = keyOf(target);
      const state = this.daily.get(key);
      const job = this.jobs.get(key);
      if (job?.day === day && job.mode === "checkin") continue;
      if (blocked(state, now) || (state && state.failures > RETRY_MINUTES.length)) continue;
      void this.run(target, "checkin", this.life.signal).catch(() => {});
    }
  }

  refresh(accountId?: string, signal?: AbortSignal): Promise<PluginActionResult> {
    return this.action("refresh", accountId, signal);
  }

  checkin(accountId?: string, signal?: AbortSignal): Promise<PluginActionResult> {
    return this.action("checkin", accountId, signal);
  }

  private async action(mode: Mode, accountId?: string, signal?: AbortSignal): Promise<PluginActionResult> {
    const active = signal ? AbortSignal.any([signal, this.life.signal]) : this.life.signal;
    if (active.aborted) return summarize([["cancelled"]]);
    const targets = this.targets()?.filter(t => accountId === undefined || t.id === accountId);
    if (!targets) return { ok: false, message: t("Cannot read accounts.", "暂时无法读取账号。") };
    if (!targets.length) return { ok: false, message: t("No enabled browser sign-in.", "没有已启用的浏览器登录账号。") };
    const results = await Promise.all(targets.map(target => this.run(target, mode, active)));
    return summarize(results);
  }

  private async run(target: BillingTarget, mode: Mode, signal: AbortSignal): Promise<Result> {
    const key = keyOf(target);
    const day = this.today();
    const live = () => !signal.aborted && this.today() === day && this.targets()?.some(t => keyOf(t) === key) === true;
    // Share identical operations, serialize reads against writes to avoid stale pushes.
    while (this.jobs.has(key)) {
      const job = this.jobs.get(key)!;
      const result = await job.promise;
      if (!live()) return ["cancelled"];
      if (job.mode === mode && job.day === day) return result;
    }
    if (!live()) return ["cancelled"];
    if (this.day !== day) {
      this.daily.clear();
      this.day = day;
    }
    const state = this.daily.get(key) ?? { accountId: target.id, failures: 0, retryAt: 0 };
    const skip = mode === "checkin" && blocked(state, this.api.now());
    if (skip) return [skip];
    this.daily.set(key, state);
    const controller = new AbortController();
    signal = AbortSignal.any([signal, controller.signal]);
    const promise: Promise<Result> = this.request(target, mode, state, signal, live).finally(() => {
      if (this.jobs.get(key)?.promise !== promise) return;
      this.jobs.delete(key);
      if (!this.life.signal.aborted) this.changed();
    });
    this.jobs.set(key, { day, mode, promise, controller, accountId: target.id });
    this.changed();
    return promise;
  }

  private async request(
    target: BillingTarget, mode: Mode, state: Daily, signal: AbortSignal, live: () => boolean,
  ): Promise<Result> {
    const readQuota = () => this.api.fetchCredits(this.ctx, target, signal).catch(() => null);
    const readOnly = mode === "refresh";
    const quota = readOnly ? readQuota() : null;
    const result: Result = [];
    try {
      const status = readOnly
        ? await this.api.fetchCheckinStatus(this.ctx, target, signal)
        : await this.api.performCheckin(this.ctx, target, signal);
      if (!live()) return ["cancelled"];
      if (!readOnly && status.active && !status.todayCheckedIn) throw new Error();
      // Do not undo a confirmed write with a lagging read from the same day.
      if (!state.status?.todayCheckedIn || status.todayCheckedIn) state.status = status;
      state.error = undefined;
      if (!readOnly) result.push(!status.active ? "inactive" : status.outcome === "checked-in" ? "checked" : "already");
    } catch (error) {
      if (!live()) return ["cancelled"];
      const code = (error as { code?: string })?.code;
      const denied = code === "signed-out" ? "auth" : code === "invalid-host" ? "host" : null;
      if (denied) {
        state.error = denied;
        if (!readOnly) return [denied];
      } else if (!readOnly) {
        state.error = "checkin";
        state.retryAt = this.api.now() + (RETRY_MINUTES[state.failures++] ?? 1) * MINUTE;
        return ["checkin"];
      } else if (!state.status?.todayCheckedIn) {
        state.error = "status";
      }
      result.push(denied ?? "status");
    }
    const summary = await (quota ?? readQuota());
    if (!live()) return ["cancelled"];
    if (summary) this.hooks.onQuota(target, summary);
    if (readOnly) result.unshift(summary ? "refreshed" : "quota");
    else if (!summary) result.push("quota");
    return result;
  }

  card(inline = "promptForm" in this.ctx && typeof this.ctx.promptForm === "function"): PluginStatusCard | null {
    const targets = this.targets();
    if (!targets?.length) return null;
    const actions: PluginActionSpec[] = [];
    let available = 0;
    const rows: PluginStatusRow[] = targets.map(target => {
      const key = keyOf(target);
      const state = this.day === this.today() ? this.daily.get(key) : undefined;
      const status = state?.status;
      const job = this.jobs.get(key);
      const label = target.label;
      if (job) return { label, value: job.mode === "checkin" ? t("Checking in…", "签到中…") : t("Refreshing…", "刷新中…") };
      if (status?.todayCheckedIn) {
        const credit = status.todayCredit == null ? "" : ` · +${status.todayCredit}`;
        const streak = status.streakDays;
        return { label, value: t(`Checked in${credit}${streak ? ` · ${streak}d streak` : ""}`, `已签${credit}${streak ? ` · 连签 ${streak} 天` : ""}`) };
      }
      const reason = blocked(state, this.api.now());
      if (reason === "checkin") return { label, value: t("Failed · try later", "签到失败 · 稍后重试") };
      if (reason) return { label, value: messages[reason] };
      available++;
      const action = {
        id: `checkin:${target.id}`,
        label: inline || targets.length === 1 ? t("Check in", "签到") : t(`Check in ${label}`, `签到 ${label}`),
        busyLabel: t("Checking in…", "签到中…"),
      };
      if (!inline) actions.push(action);
      return {
        label,
        value: state?.error ? messages[state.error] : status ? t("Available", "待签") : t("Not queried", "未查询"),
        ...(inline && { action }),
      };
    });
    if (available > 1) actions.unshift({
      id: "checkin", label: t(`Check in all (${available})`, `全部签到 (${available})`),
      busyLabel: t("Checking in…", "签到中…"), style: "primary",
    });
    return {
      id: "checkin",
      title: t("Daily check-in", "每日签到"),
      badge: { label: this.auto ? t("Auto", "自动") : t("Manual", "手动"), tone: "neutral" },
      rows,
      actions,
    };
  }
}
