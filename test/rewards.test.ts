import { describe, expect, mock, test } from "bun:test";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import type { BillingTarget, CheckinStatus, QuotaSummary } from "../src/billing.ts";
import { Rewards } from "../src/rewards.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const pending: CheckinStatus = {
  active: true, todayCheckedIn: false, todayCredit: null, streakDays: 0, totalCredits: 0,
};
const checked: CheckinStatus = {
  ...pending, todayCheckedIn: true, outcome: "checked-in", todayCredit: 5, streakDays: 2, totalCredits: 10,
};
const quota: QuotaSummary = { remaining: 5, total: 10, used: 5, groups: [] };

function fixture(...ids: string[]) {
  const ctx = { config: {} } as KernelHostContext;
  const targets: BillingTarget[] = ids.map(id => ({ id, label: `slot ${id}`, backend: "cli", authFile: `mock/${id}` }));
  let now = Date.parse("2026-12-30T15:59:59.000Z");
  let alarm: { at: number; run: () => void } | undefined;
  const api = {
    now: () => now,
    later(ms: number, run: () => void) {
      const task = { at: now + ms, run };
      alarm = task;
      return () => { if (alarm === task) alarm = undefined; };
    },
    fetchCredits: mock(async (): Promise<QuotaSummary> => quota),
    fetchCheckinStatus: mock(async (): Promise<CheckinStatus> => pending),
    performCheckin: mock(async (_ctx: KernelHostContext, _slot: BillingTarget, _signal?: AbortSignal): Promise<CheckinStatus> => checked),
  };
  const changed = mock(() => {});
  const onQuota = mock((_slot: BillingTarget, _quota: QuotaSummary) => {});
  const getTargets = mock(() => targets);
  const rewards = new Rewards(ctx, { targets: getTargets, onQuota, changed }, api);
  async function wake(elapsed = 0) {
    now += elapsed;
    if (alarm && alarm.at <= now) {
      const task = alarm;
      alarm = undefined;
      task.run();
    }
    await flush();
  }
  return { ctx, targets, getTargets, api, rewards, wake, changed, onQuota, scheduled: () => Boolean(alarm) };
}

describe("daily rewards", () => {
  test("default auto is asynchronous, once per Beijing date, including restart and sleep", async () => {
    const { rewards, api, wake, onQuota, scheduled } = fixture("a");
    rewards.start();
    rewards.start();
    expect(api.performCheckin).not.toHaveBeenCalled();
    await wake();
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    expect(onQuota).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(rewards.card(true))).toContain("已签 · +5 · 连签 2 天");
    expect(rewards.card(true)?.rows?.[0]?.action).toBeUndefined();
    rewards.stop();
    rewards.start();
    await wake(999);
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    await wake(1);
    expect(api.performCheckin).toHaveBeenCalledTimes(2);
    await wake(3 * day + minute);
    expect(api.performCheckin).toHaveBeenCalledTimes(3);
    await wake(minute);
    expect(api.performCheckin).toHaveBeenCalledTimes(3);
    rewards.stop();
    expect(scheduled()).toBe(false);
    await wake(day);
    expect(api.performCheckin).toHaveBeenCalledTimes(3);
  });

  test("disabled auto permits explicit check-in; status, quota and card remain read-only", async () => {
    const { ctx, rewards, api, wake, targets, onQuota } = fixture("a", "b");
    ctx.config.autoCheckin = false;
    rewards.start();
    await wake();
    await wake(day);
    expect(rewards.card(true)?.actions?.[0]?.id).toBe("checkin");
    expect(rewards.card(true)?.rows?.[0]?.action?.id).toBe("checkin:a");
    expect((await rewards.refresh("a")).ok).toBe(true);
    expect(onQuota).toHaveBeenCalledWith(targets[0], quota);
    expect(api.fetchCheckinStatus).toHaveBeenCalledTimes(1);
    expect(api.performCheckin).not.toHaveBeenCalled();
    expect((await rewards.checkin("a")).ok).toBe(true);
    expect(rewards.card(true)?.actions).toHaveLength(0);
    expect(api.fetchCredits).toHaveBeenCalledTimes(2);
    await rewards.refresh("a"); // delayed read still reports pending
    expect(JSON.stringify(await rewards.checkin("a"))).toContain("今日已签");
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    expect((await rewards.checkin("")).ok).toBe(false);
    targets.length = 0;
    expect(rewards.card(true)).toBeNull();
    expect((await rewards.checkin()).ok).toBe(false);
    expect((await rewards.refresh()).ok).toBe(false);
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
  });

  test("old hosts use card-level actions for one or several available accounts", async () => {
    const { rewards, targets } = fixture("a", "b");
    const actions = () => rewards.card()?.actions?.map(action => action.id);
    expect(actions()).toEqual(["checkin", "checkin:a", "checkin:b"]);
    expect(rewards.card()?.rows?.some(row => row.action)).toBe(false);
    await rewards.checkin("a");
    expect(actions()).toEqual(["checkin:b"]);
    targets.shift();
    expect(actions()).toEqual(["checkin:b"]);
    await rewards.checkin("b");
    expect(actions()).toEqual([]);
  });

  test("unavailable account state never enables cached slots or kills the timer", async () => {
    const { rewards, api, getTargets, wake, changed } = fixture("a");
    await wake(1_000);
    const unavailable = () => { throw new Error("account store"); };
    getTargets.mockImplementationOnce(unavailable).mockImplementationOnce(unavailable).mockImplementationOnce(unavailable);
    rewards.start();
    await wake();
    expect(rewards.card()).toBeNull();
    expect((await rewards.checkin()).ok).toBe(false);
    expect(api.performCheckin).not.toHaveBeenCalled();
    changed.mockImplementationOnce(unavailable);
    await wake(minute);
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    const lookups = getTargets.mock.calls.length;
    await wake(minute);
    expect(getTargets).toHaveBeenCalledTimes(lookups);
  });

  test("a request crossing midnight cannot mark the new day done or race its next check", async () => {
    const { rewards, api, wake, onQuota } = fixture("a");
    let finish!: (value: CheckinStatus) => void;
    api.performCheckin.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    rewards.start();
    await wake();
    await wake(1_000);
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    finish(checked);
    await flush();
    expect(api.performCheckin).toHaveBeenCalledTimes(2);
    expect(onQuota).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(rewards.card())).toContain("已签");
  });

  test("same-day server confirmation and no activity suppress automatic and manual writes", async () => {
    const { api, rewards, wake } = fixture("a", "b");
    api.fetchCheckinStatus.mockResolvedValueOnce(checked).mockResolvedValueOnce({ ...pending, active: false });
    await rewards.refresh();
    rewards.start();
    await wake();
    const text = JSON.stringify(await rewards.checkin());
    expect(text).toContain("今日已签 1");
    expect(text).toContain("暂无活动 1");
    expect(api.performCheckin).not.toHaveBeenCalled();
    expect(rewards.card(true)?.actions).toHaveLength(0);
    expect(rewards.card(true)?.rows?.every(row => !row.action)).toBe(true);
  });

  test("startup waits for an ongoing read, then checks in only the remaining account", async () => {
    const { rewards, api, wake } = fixture("a", "b");
    let finish!: (value: CheckinStatus) => void;
    api.fetchCheckinStatus.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(checked);
    const read = rewards.refresh();
    rewards.start();
    await wake();
    expect(api.performCheckin).not.toHaveBeenCalled();
    finish(pending);
    expect((await read).ok).toBe(true);
    await flush();
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    expect(api.performCheckin.mock.calls[0]?.[1].id).toBe("a");
  });

  test("automatic, individual and batch work share a single write; concurrent reads cannot push stale data", async () => {
    const { rewards, api, wake, onQuota } = fixture("a");
    let finish!: (value: CheckinStatus) => void;
    api.performCheckin.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    rewards.start();
    await wake();
    const single = rewards.checkin("a");
    const all = rewards.checkin();
    const read = rewards.refresh();
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    expect(api.fetchCredits).not.toHaveBeenCalled();
    expect(rewards.card(true)?.rows?.[0]?.action).toBeUndefined();
    finish(checked);
    expect((await Promise.all([single, all, read])).every(r => r.ok)).toBe(true);
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
    expect(onQuota).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(rewards.card(true))).toContain("已签");
  });

  test("manual batch differentiates partial completion, inactivity, auth and server errors without exposing exceptions", async () => {
    const { rewards, api, onQuota } = fixture("a", "b", "c", "d", "e");
    api.performCheckin.mockImplementation(async (_, target) => {
      if (target.id === "a") return checked;
      if (target.id === "b") return { ...checked, outcome: "already" };
      if (target.id === "c") return { ...pending, active: false, outcome: "no-activity" };
      if (target.id === "d") throw Object.assign(new Error("private-detail"), { code: "signed-out" });
      return pending;
    });
    const result = await rewards.checkin();
    expect(result.ok).toBe(false);
    for (const text of ["签到成功 1", "今日已签 1", "暂无活动 1", "请重新登录 1", "签到失败 1"]) {
      expect(JSON.stringify(result)).toContain(text);
    }
    expect(onQuota).toHaveBeenCalledTimes(3);
    expect(JSON.stringify([result, rewards.card(true)])).not.toContain("private-detail");
    await rewards.checkin();
    expect(api.performCheckin).toHaveBeenCalledTimes(5);
  });

  test("backoff is per slot, bounded and not reset by refresh or duplicate wakeups", async () => {
    const { rewards, api, wake } = fixture("a", "b");
    await wake(1_000);
    api.performCheckin.mockImplementation(async (_, target) => {
      throw Object.assign(new Error(), { code: target.id === "a" ? "timeout" : "signed-out" });
    });
    rewards.start();
    await wake();
    rewards.start();
    await wake();
    await rewards.refresh("a");
    expect(api.performCheckin).toHaveBeenCalledTimes(2);
    for (const [n, minutes] of [1, 5, 30].entries()) {
      await wake(minutes * minute - 1);
      expect(api.performCheckin).toHaveBeenCalledTimes(2 + n);
      rewards.start();
      await wake(1);
      expect(api.performCheckin).toHaveBeenCalledTimes(3 + n);
    }
    await wake(2 * 60 * minute);
    expect(api.performCheckin).toHaveBeenCalledTimes(5);
    expect(rewards.card(true)?.rows?.[0]?.action?.id).toBe("checkin:a");
    expect(rewards.card(true)?.rows?.[1]?.action).toBeUndefined();
    await wake(day);
    expect(api.performCheckin).toHaveBeenCalledTimes(7);
  });

  test("failed quota after confirmed check-in never retries the write; partial read still delivers credits", async () => {
    const { api, rewards, onQuota } = fixture("a");
    api.fetchCredits.mockRejectedValueOnce(new Error());
    const result = JSON.stringify(await rewards.checkin());
    expect(result).toContain("签到成功");
    expect(result).toContain("积分刷新失败");
    api.fetchCheckinStatus.mockRejectedValueOnce(new Error());
    expect(JSON.stringify(await rewards.refresh())).toContain("签到状态查询失败");
    expect(onQuota).toHaveBeenCalledTimes(1);
    await rewards.checkin();
    expect(api.performCheckin).toHaveBeenCalledTimes(1);
  });

  test("reauthorizing a slot clears an expired login but preserves a confirmed check-in", async () => {
    const { rewards, api, wake } = fixture("a");
    api.performCheckin.mockRejectedValueOnce({ code: "signed-out" });
    rewards.start();
    await wake();
    expect(JSON.stringify(rewards.card())).toContain("请重新登录");
    rewards.cancelAccount("a");
    rewards.start();
    await wake();
    expect(JSON.stringify(rewards.card())).toContain("已签");
    rewards.cancelAccount("a");
    rewards.start();
    await wake();
    expect(api.performCheckin).toHaveBeenCalledTimes(2);
  });

  test("cancelling one disabled account does not repeat or cancel other accounts' check-ins", async () => {
    const { rewards, api, onQuota } = fixture("a", "b");
    let finish!: (value: CheckinStatus) => void;
    api.performCheckin.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const results = rewards.checkin();
    rewards.cancelAccount("a");
    expect(api.performCheckin.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(api.performCheckin.mock.calls[1]?.[2]?.aborted).toBe(false);
    finish(checked);
    expect((await results).ok).toBe(false);
    expect(onQuota.mock.calls.map(call => call[0].id)).toEqual(["b"]);
    expect((await rewards.checkin("b")).ok).toBe(true);
    expect(api.performCheckin).toHaveBeenCalledTimes(2);
  });

  test("abort, stop, disabled slot or changed backend discard stale results", async () => {
    for (const action of ["abort", "stop", "remove", "switch"]) {
      const { rewards, api, targets, onQuota } = fixture("a");
      const abort = new AbortController();
      let finish!: (value: CheckinStatus) => void;
      api.performCheckin.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const result = rewards.checkin("a", abort.signal);
      if (action === "abort") abort.abort();
      if (action === "stop") rewards.stop();
      if (action === "remove") targets.length = 0;
      if (action === "switch") targets[0] = { ...targets[0]!, backend: "desktop" };
      if (action === "abort" || action === "stop") expect(api.performCheckin.mock.calls[0]?.[2]?.aborted).toBe(true);
      finish(checked);
      expect((await result).ok).toBe(false);
      expect(onQuota).not.toHaveBeenCalled();
      expect(api.fetchCredits).not.toHaveBeenCalled();
    }
  });
});
