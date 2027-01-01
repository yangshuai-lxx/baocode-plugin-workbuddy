import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { findExecutable, type KernelHostContext, type KernelSessionContext, type ModelListResult, type PluginStatusPanel } from "@baocode/kernel-sdk";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import * as https from "node:https";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildWorkBuddyContextUsage,
  extractTurnUsageFromResult,
  normalizeWorkBuddyUsageForClaude,
  parseUsageByCategory,
} from "../src/context.ts";
import workbuddyKernel, { WORKBUDDY_CAPABILITIES } from "../src/index.ts";
import {
  authenticateWorkBuddyCli,
  buildNetworkConfigSignature,
  buildRuntimeConfigSignature,
  buildWorkBuddyEnv,
  clearWorkBuddyCliFlagsCache,
  describeHostProxyUrl,
  describeProxyUrl,
  detectWorkBuddyCliFlags,
  expandHome,
  findBundledNode,
  getCachedWorkBuddyCliFlags,
  getEffectiveContextTiers,
  hasResolvedCli,
  logoutWorkBuddyCli,
  mergeAndSortModels,
  parseCliSupportedFlags,
  parseWindowsRegistryInstallDirs,
  probeWorkBuddyCli,
  readAuthSummary,
  readCustomModels,
  readModelOffers,
  readSnapshotCatalog,
  resolveCliEdition,
  resolveCliFromAppCandidate,
  resolveCliSpawn,
  resolveNodeSpawn,
  resolvePreferredDefaultModel,
  resolveProxyMode,
  resolveSupportedContextTier,
  resolveWorkBuddyPaths,
  stripProxyEnv,
  toModelListResult,
  WORKBUDDY_BYPASS_DOMAINS,
  WORKBUDDY_DOCS_URL,
  type WorkBuddyModelInfo,
  type WorkBuddyPaths,
  type WorkBuddyProxyMode,
} from "../src/runtime.ts";
import { buildHealthResult, buildStatusPanel } from "../src/status.ts";
import {
  cleanupStaleMcpTempFiles,
  normalizeWorkBuddyCommands,
  parseWorkBuddyAuxiliaryOutput,
  redactSensitiveText,
  runWorkBuddyAuxiliaryPrompt,
  shouldForwardWorkBuddyUserFrame,
  stripSensitiveFields,
  translateControlResponseForWorkBuddy,
  WorkBuddySession,
} from "../src/transport.ts";

const tempDirs: string[] = [];
const testSessions = new Set<WorkBuddySession>();
const testLaunches = new Set<() => Launch[]>();

const desktopPaths: WorkBuddyPaths = {
  backend: "desktop",
  cliCommand: null,
  appPath: "D:\\App_Install\\WorkBuddy",
  appExecutable: "D:\\App_Install\\WorkBuddy\\WorkBuddy.exe",
  resourcesDir: "D:\\App_Install\\WorkBuddy\\resources",
  cliEntry: "D:\\App_Install\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy",
  cliDir: "D:\\App_Install\\WorkBuddy\\resources\\app.asar.unpacked\\cli",
  nodePath: "C:\\Users\\alice\\.workbuddy\\binaries\\node\\versions\\22.22.2-3\\node.exe",
  configDir: "C:\\Users\\alice\\.workbuddy",
  appVersion: "5.5.6",
  cliVersion: "2.137.1",
  deviceId: "dev-12345",
};

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const promoStart = Date.parse("2026-12-31T08:00:00+08:00");
const promoEnd = Date.parse("2027-01-15T00:00:00+08:00");

function offerEntry(ts: number, userId = "owner", id = "standard", start = promoStart, end = promoEnd) {
  const local = (ms: number) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19) + "+08:00";
  const promo = {
    enabled: true, kind: "discount", modelIds: [id],
    discount: { factor: 0, discountedCredits: "0x", displayMode: "replace" },
    badge: { display: "activeOnly", label: "限时免费" },
    schedule: { timezone: "Asia/Shanghai", validFrom: local(start), validUntil: local(end) },
    matchers: [{ date_range: { start: local(start).slice(0, 10), end: local(end - 1).slice(0, 10) } }, { limit_authorized: false }],
    hover: { textZh: "private-hover-text" },
  };
  return {
    userId, ts, scopeHash: "scope", data: {
      productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: id, paidId: "metered", allowPaidSwitch: true }] } },
      modelPromotions: [promo],
    },
  };
}

afterEach(async () => {
  try {
    await workbuddyKernel.shutdown!();
    await Promise.all([...testSessions].map((session) => session.dispose()));
    await Promise.all([...testLaunches].flatMap((launches) => launches().map(({ pid }) => waitForExit(pid))));
  } finally {
    testSessions.clear();
    testLaunches.clear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await waitFor(`temporary directory removal: ${dir}`, () => {
        try {
          rmSync(dir, { recursive: true, force: true });
          return true;
        } catch (err) {
          if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EBUSY") return false;
          throw err;
        }
      });
    }
  }
});

describe("workbuddy plugin runtime helpers", () => {
  test("prioritizes custom models ahead of built-in models and resolves custom as default", () => {
    const custom: WorkBuddyModelInfo[] = [
      {
        id: "custom-local:deepseek-v4.1-flash",
        label: "deepseek-v4.1-flash",
        isCustom: true,
        vendor: "Custom",
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "high",
        contextWindow: 400_000,
      },
    ];
    const live: WorkBuddyModelInfo[] = [
      {
        id: "hy4.1-flash",
        label: "Hy4.1 flash",
        isCustom: false,
        supportedEfforts: ["high"],
        contextWindow: 960_000,
      },
      {
        id: "custom-local:deepseek-v4.1-flash",
        label: "deepseek-v4.1-flash",
        isCustom: true,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        contextWindow: 400_000,
      },
    ];

    const merged = mergeAndSortModels(custom, live, new Map());
    expect(merged[0]?.id).toBe("custom-local:deepseek-v4.1-flash");
    expect(merged[1]?.id).toBe("hy4.1-flash");

    const preferred = resolvePreferredDefaultModel(
      { config: {} },
      merged,
      "hy4.1-flash",
    );
    expect(preferred).toBe("custom-local:deepseek-v4.1-flash");

    const overridden = resolvePreferredDefaultModel(
      { config: { defaultModel: "hy4.1-flash" } },
      merged,
      "custom-local:deepseek-v4.1-flash",
    );
    expect(overridden).toBe("hy4.1-flash");

    const list = toModelListResult(merged, "wechat (personal)", "zh");
    expect(list.models[0]?.group?.id).toBe("custom");
    expect(list.effortsByModel?.["custom-local:deepseek-v4.1-flash"]?.length).toBe(5);
  });

  test("keeps same-name IDs selectable and separates paid channels without assuming a promotion", () => {
    const custom: WorkBuddyModelInfo[] = [
      {
        id: "custom-local:deepseek-v4.1-flash",
        label: "deepseek-v4.1-flash",
        isCustom: true,
        supportedEfforts: ["high"],
      },
    ];
    const live: WorkBuddyModelInfo[] = [
      {
        id: "hy4.1-flash",
        label: "Hy4.1 flash",
        isCustom: false,
        credits: "x0.00",
        supportedEfforts: ["high"],
      },
      {
        id: "hy4.1-flash-paid",
        label: "Hy4.1 flash",
        isCustom: false,
        credits: "x0.03",
        supportedEfforts: ["high"],
      },
      {
        id: "hy4std",
        label: "Hy4",
        isCustom: false,
        credits: "x0.29",
        supportedEfforts: ["high"],
      },
      {
        id: "hy4ctrl",
        label: "Hy4",
        isCustom: false,
        credits: "x0.29",
        supportedEfforts: ["high"],
      },
      {
        id: "deepseek-v4.1-flash",
        label: "DeepSeek-V4.1-Flash",
        isCustom: false,
        credits: "x0.11",
        supportedEfforts: ["high"],
      },
    ];

    const merged = mergeAndSortModels(custom, live, new Map(), [
      { freeId: "hy4.1-flash", paidId: "hy4.1-flash-paid" },
    ]);
    expect(merged.map((m) => m.id)).toEqual([
      "custom-local:deepseek-v4.1-flash",
      "hy4.1-flash",
      "hy4.1-flash-paid",
      "hy4std",
      "hy4ctrl",
      "deepseek-v4.1-flash",
    ]);

    const zhList = toModelListResult(merged, null, "zh");
    expect(zhList.models.find((m) => m.id === "custom-local:deepseek-v4.1-flash")?.label).toBe(
      "deepseek-v4.1-flash",
    );
    expect(zhList.models.find((m) => m.id === "hy4.1-flash")?.label).toBe(
      "Hy4.1 flash · 0.00x",
    );
    expect(zhList.models.find((m) => m.id === "hy4.1-flash-paid")?.label).toBe(
      "Hy4.1 flash · 0.03x",
    );
    expect(zhList.models.find((m) => m.id === "hy4std")?.label).toBe(
      "Hy4 · 0.29x",
    );
    expect(zhList.models.find((m) => m.id === "deepseek-v4.1-flash")?.label).toBe(
      "DeepSeek-V4.1-Flash · 0.11x",
    );
    expect(merged.find((m) => m.id === "hy4std")?.label).toBe("Hy4");
    expect(zhList.models.find(m => m.id === "hy4ctrl")).toMatchObject({ label: "Hy4 (hy4ctrl) · 0.29x", group: { id: "workbuddy" } });
    expect(zhList.models.at(-1)).toMatchObject({ id: "hy4.1-flash-paid", group: { label: "直接消耗积分" } });

    const enList = toModelListResult(merged, null, "en");
    expect(enList.models.find((m) => m.id === "hy4.1-flash")?.label).toBe(
      "Hy4.1 flash · 0.00x",
    );
    expect(enList.models.find((m) => m.id === "hy4.1-flash-paid")?.label).toBe(
      "Hy4.1 flash · 0.03x",
    );
    expect(enList.models.find((m) => m.id === "hy4std")?.label).toBe(
      "Hy4 · 0.29x",
    );
  });

  test("keeps same-price pairs selectable without inferring free access from a paid sibling", () => {
    const builtin = (id: string, label: string, credits?: string): WorkBuddyModelInfo =>
      ({ id, label, credits, isCustom: false, supportedEfforts: [] });
    const live = [
      builtin("deepseek", "DeepSeek", "x0.11 credits"),
      builtin("deepseek-paid", "Deepseek", "x0.11"),
      builtin("glm-paid", "GLM", "x0.08"),
      builtin("glm", "GLM", "x0.08 credits"),
      builtin("unknown", "Other"),
      builtin("unknown-paid", "Other"),
      builtin("zero", "Zero", "0.00x credits"),
      builtin("explicit", "Explicit"),
    ];
    const merged = mergeAndSortModels([], live, new Map(), [{ freeId: "explicit", paidId: "premium" }]);
    expect(merged.map(m => m.id)).toEqual(live.map(m => m.id));
    expect(merged.map(m => m.label)).toEqual(live.map(m => m.label));
    const zh = toModelListResult(merged, null, "zh").models;
    expect(zh.map(m => m.label)).toEqual([
      "DeepSeek · 0.11x", "GLM · 0.08x", "Other", "Zero · 0.00x", "Explicit",
      "Deepseek · 0.11x", "GLM · 0.08x", "Other",
    ]);
    expect(zh.filter(m => m.group?.id === "paid").map(m => m.id)).toEqual(["deepseek-paid", "glm-paid", "unknown-paid"]);
    expect(zh.at(-1)?.description).toContain("消耗积分");
    expect(toModelListResult(merged).models.at(-1)).toMatchObject({ group: { label: "Use Credits Directly" }, description: "Uses credits even if you have free quota left" });
  });

  test("limits offers to fresh, matching, active zero discounts, including the exact Beijing boundaries", () => {
    const dir = makeTempDir("wb-offers-");
    const storage = join(dir, "local_storage");
    const file = join(storage, "entry_offers.info");
    const show = (now: number) => readModelOffers(dir, "owner", now)?.freeThrough.get("standard");
    expect(show(promoStart)).toBeUndefined();
    mkdirSync(storage);
    const save = (...items: unknown[]) => writeFileSync(file, JSON.stringify(items));
    const entry = offerEntry(promoStart - 1);
    save(entry, offerEntry(promoStart, "someone-else"));
    expect(show(promoStart - 1)).toBeUndefined();
    expect(show(promoStart)).toBe("2027-01-14");
    expect(show(entry.ts + 86_400_000)).toBeUndefined();
    expect(readModelOffers(dir, "other", promoStart)).toBeUndefined();
    save(offerEntry(promoEnd - 1));
    expect(show(promoEnd - 2)).toBeUndefined();
    expect(show(promoEnd - 1)).toBe("2027-01-14");
    expect(show(promoEnd)).toBeUndefined();
    save({ ...entry, userId: undefined, ownerHash: "owner", schemaVersion: 2 });
    expect(show(promoStart)).toBeUndefined();
    save(entry, { ...entry, scopeHash: "other", data: { modelPromotions: [] } });
    expect(show(promoStart)).toBeUndefined();
    const promo = entry.data.modelPromotions[0]!;
    for (const bad of [
      { enabled: false }, { kind: "badge" }, { modelIds: ["metered"] }, { discount: { ...promo.discount, factor: 0.5 } },
      { discount: { ...promo.discount, discountedCredits: "1x" } }, { schedule: { ...promo.schedule, validUntil: "bad" } },
      { schedule: { ...promo.schedule, timezone: "UTC" } }, { matchers: [{ limit_authorized: true }] },
      { matchers: [{ date_range: { start: "2026-12-30", end: "2027-01-14" } }, { limit_authorized: false }] },
    ]) {
      save(entry, { ...entry, ts: promoStart, data: { ...entry.data, modelPromotions: [{ ...promo, ...bad }] } });
      expect(show(promoStart)).toBeUndefined();
    }
    save({ ...entry, data: { ...entry.data, modelPromotions: [] } });
    expect(show(promoStart)).toBeUndefined();
    writeFileSync(file, "[invalid]");
    expect(show(promoStart)).toBeUndefined();
    save({ ...entry, extra: "a".repeat(150_000) });
    expect(show(promoStart)).toBeUndefined();
    save(entry);
    linkSync(file, join(dir, "other.info"));
    expect(show(promoStart)).toBeUndefined();
    const redirected = makeTempDir("wb-redirected-");
    symlinkSync(storage, join(redirected, "local_storage"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(storage, "entry_new.info"), JSON.stringify([entry]));
    expect(readModelOffers(redirected, "owner", promoStart)).toBeUndefined();
  });

  test("keeps official channels, custom and ordinary lookalikes separate without changing defaults or per-ID settings", () => {
    const dir = makeTempDir("wb-paired-");
    mkdirSync(join(dir, "local_storage"));
    writeFileSync(join(dir, "local_storage", "entry_current.info"), JSON.stringify([offerEntry(promoStart)]));
    const offers = readModelOffers(dir, "owner", promoStart);
    const model = (id: string, label = "Flash"): WorkBuddyModelInfo => ({
      id, label, credits: "x0.11", supportedEfforts: ["high"], isCustom: false, contextWindow: 128_000,
      supportedContextLengths: [64_000, 128_000], description: "Normal 0.11x",
    });
    const live = [model("metered"), model("standard", "Flash · 0.11x"), model("lookalike"),
      model("unrelated-paid", "Other"), model("unrelated", "Another"), model("custom-paid", "Mine")];
    const builtins = mergeAndSortModels([], live, new Map());
    expect(resolvePreferredDefaultModel({ config: {} }, builtins)).toBe("metered");
    const merged = mergeAndSortModels([{ ...model("custom", "Mine"), isCustom: true }], live, new Map());
    const opts = { supportsContextWindow: true, offers };
    const zh = toModelListResult(merged, null, "zh", "cli", opts);
    const en = toModelListResult(merged, null, "en", "cli", opts);
    expect(zh.models.map(m => m.id)).toEqual(["custom", "standard", "lookalike", "unrelated-paid", "unrelated", "custom-paid", "metered"]);
    expect(zh.models[0]).toMatchObject({ label: "Mine", group: { id: "custom" } });
    expect(zh.models[1]).toMatchObject({ label: "Flash · 限时免费", group: { id: "codebuddy" } });
    expect(zh.models[1]?.description).toMatch(/2027-01-14.*每日额度以官方为准.*可能消耗积分/);
    expect(en.models[1]?.label).toBe("Flash · Free for a limited time");
    expect(en.models[1]?.description).toMatch(/2027-01-14.*daily quota.*may cost credits/);
    expect(zh.models.filter(m => m.group?.id === "paid")).toMatchObject([{ id: "metered", label: "Flash · 0.11x" }]);
    expect(zh.models.at(-1)?.description).toContain("消耗积分");
    expect(JSON.stringify(zh.models[1])).not.toMatch(/0\.11|private-hover|owner/);
    expect(resolvePreferredDefaultModel({ config: {} }, builtins, "standard")).toBe("standard");
    expect(resolvePreferredDefaultModel({ config: { defaultModel: "metered" } }, merged)).toBe("metered");
    const normal = toModelListResult(merged, null, "zh", "cli", { supportsContextWindow: true });
    expect(zh.effortsByModel).toEqual(normal.effortsByModel);
    expect(zh.contextsByModel).toEqual(normal.contextsByModel);
    expect(normal.models.find(m => m.id === "standard")?.label).toBe("Flash · 0.11x");
    const panel = buildStatusPanel({
      paths: desktopPaths, account: { id: "fixture", label: "Fixture", kind: "oauth", enabled: true, backend: "desktop" },
      models: merged, offers, defaultModel: "metered",
      credits: { remaining: null, groups: [], expanded: true, hasDetails: false, hasOAuth: true },
    });
    const rows = panel.cards.find(c => c.id === "credits")!.rows!;
    expect(rows[0]).toMatchObject({ label: "Flash", value: { zh: "限时免费（截至 2027-01-14）" } });
    expect(rows.at(-1)).toMatchObject({ label: { zh: "Flash · 直接消耗积分", en: "Flash · Use Credits Directly" }, value: "0.11x" });
    expect(mergeAndSortModels([], [model("metered"), model("standard")], new Map(), offers!.paidLines)[0]?.channel).toBe("paid");
  });

  test("does not duplicate credits in display labels and leaves custom or unrated models unchanged", () => {
    const models: WorkBuddyModelInfo[] = [
      { id: "m-unit", label: "Hy4", isCustom: false, credits: "x0.29 credits", description: "Standard", supportedEfforts: [] },
      { id: "m-unit-free", label: "Hy4.1 flash", isCustom: false, credits: "x0.00 credits", supportedEfforts: [] },
      { id: "m-suffix-unit", label: "Theta", isCustom: false, credits: "0.15x credit", supportedEfforts: [] },
      { id: "m-unit-dup-prefix", label: "Iota (x0.29)", isCustom: false, credits: "x0.29 credits", supportedEfforts: [] },
      { id: "m-unit-dup-suffix", label: "Kappa · 0.29x", isCustom: false, credits: "x0.29 credits", supportedEfforts: [] },
      { id: "m-unit-dup-raw", label: "Lambda x0.29 credits", isCustom: false, credits: "x0.29 credits", supportedEfforts: [] },
      { id: "m-prefixed", label: "Alpha (x0.29)", isCustom: false, credits: "x0.29", supportedEfforts: [] },
      { id: "m-suffixed", label: "Beta · 0.29x", isCustom: false, credits: "x0.29", supportedEfforts: [] },
      { id: "m-boundary", label: "Gamma 10.29x", isCustom: false, credits: "x0.29", supportedEfforts: [] },
      { id: "m-raw", label: "Delta", isCustom: false, credits: "0.5 credits", supportedEfforts: [] },
      { id: "m-none", label: "Epsilon", isCustom: false, supportedEfforts: [] },
      { id: "m-free-none", label: "Zeta", isCustom: false, supportedEfforts: [] },
      { id: "custom-local:x", label: "My Custom", isCustom: true, credits: "x0.99 credits", supportedEfforts: [] },
    ];
    const zh = toModelListResult(models, null, "zh");
    const en = toModelListResult(models, null, "en");
    const optionOf = (res: ModelListResult, id: string) => res.models.find((m) => m.id === id);
    const labelOf = (res: ModelListResult, id: string) => optionOf(res, id)?.label;

    expect(labelOf(zh, "m-unit")).toBe("Hy4 · 0.29x");
    expect(optionOf(zh, "m-unit")).toMatchObject({ id: "m-unit", description: "x0.29 credits · Standard" });
    expect(labelOf(zh, "m-unit-free")).toBe("Hy4.1 flash · 0.00x");
    expect(labelOf(en, "m-unit-free")).toBe("Hy4.1 flash · 0.00x");
    expect(labelOf(zh, "m-suffix-unit")).toBe("Theta · 0.15x");
    expect(labelOf(zh, "m-unit-dup-prefix")).toBe("Iota (x0.29)");
    expect(labelOf(zh, "m-unit-dup-suffix")).toBe("Kappa · 0.29x");
    expect(labelOf(zh, "m-unit-dup-raw")).toBe("Lambda x0.29 credits");
    expect(labelOf(zh, "m-prefixed")).toBe("Alpha (x0.29)");
    expect(labelOf(zh, "m-suffixed")).toBe("Beta · 0.29x");
    expect(labelOf(zh, "m-boundary")).toBe("Gamma 10.29x · 0.29x");
    expect(labelOf(zh, "m-raw")).toBe("Delta · 0.5 credits");
    expect(labelOf(zh, "m-none")).toBe("Epsilon");
    expect(labelOf(zh, "m-free-none")).toBe("Zeta");
    expect(labelOf(en, "m-free-none")).toBe("Zeta");
    expect(labelOf(zh, "custom-local:x")).toBe("My Custom");
    expect(models.find((m) => m.id === "m-unit")?.label).toBe("Hy4");
    expect(models.find((m) => m.id === "m-boundary")?.label).toBe("Gamma 10.29x");
  });

  test("expands home paths on both POSIX and Windows separators", () => {
    expect(expandHome("~", "/home/alice")).toBe("/home/alice");
    expect(expandHome("~/.workbuddy", "/home/alice")).toBe(
      join("/home/alice", ".workbuddy"),
    );
    expect(expandHome("~\\.workbuddy", "C:\\Users\\alice")).toBe(
      join("C:\\Users\\alice", ".workbuddy"),
    );
  });

  test("parses Windows Uninstall registry output in priority order", () => {
    const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{APP}
    DisplayName    REG_SZ    WorkBuddy 5.5.6
    UninstallString    REG_SZ    "D:\\Old\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser
    DisplayIcon    REG_SZ    D:\\App_Install\\WorkBuddy\\WorkBuddy.exe,0
    InstallLocation    REG_SZ    D:\\Preferred\\WorkBuddy\\
`;
    expect(parseWindowsRegistryInstallDirs(sample)).toEqual([
      "D:\\Preferred\\WorkBuddy",
      "D:\\App_Install\\WorkBuddy",
      "D:\\Old\\WorkBuddy",
    ]);
  });

  test("expands registry REG_EXPAND_SZ using case-insensitive Windows environment keys", () => {
    const sample = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{APP}
    DisplayName    REG_SZ    WorkBuddy 5.13.2
    InstallLocation    REG_EXPAND_SZ    "%wbroot%\\WorkBuddy\\"
    UninstallString    REG_EXPAND_SZ    "%LocalAppData%\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser
`;
    expect(parseWindowsRegistryInstallDirs(sample, {
      WBRoot: "D:\\App Install",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    })).toEqual(["D:\\App Install\\WorkBuddy", "C:\\Users\\alice\\AppData\\Local\\WorkBuddy"]);
  });

  test("prefers the activated 5.13.2 CLI and reports the version actually selected on fallback", () => {
    const root = makeTempDir("wb-versioned-");
    const app = join(root, "WorkBuddy");
    const install = (version: string) => {
      const resourcesDir = join(app, "versions", version, "resources");
      const cliDir = join(resourcesDir, "app.asar.unpacked", "cli");
      const cliEntry = join(cliDir, "bin", "codebuddy");
      mkdirSync(join(cliDir, "bin"), { recursive: true });
      writeFileSync(cliEntry, "#!/usr/bin/env node\n");
      return { resourcesDir, cliDir, cliEntry };
    };
    const active = install("5.13.2");
    install("5.13.10-rc.2");
    const newer = install("5.13.10");
    install("5.9.0");
    const launcher = join(app, "WorkBuddy.exe");
    const record = join(app, "activation.record");
    writeFileSync(launcher, "");
    writeFileSync(record, "WB-ACTIVATION-1\r\n1\r\nhealthy\r\n 5.13.2 \r\n-\r\n0\r\n");
    writeFileSync(join(root, "last-launch.json"), JSON.stringify({ version: "5.5.6" }));
    const ctx = { config: { appPath: app, configDir: root }, env: {} };
    for (const candidate of [app, launcher, active.resourcesDir, active.cliDir, active.cliEntry]) {
      expect(resolveCliFromAppCandidate(candidate, "win32")).toEqual({
        ...active, appPath: app, appExecutable: launcher,
      });
    }
    expect(resolveWorkBuddyPaths(ctx, { platform: "win32", homeDir: root })).toMatchObject({
      ...active, appVersion: "5.13.2",
    });
    for (const version of ["5.14.0", "../5.13.2"]) {
      writeFileSync(record, `WB-ACTIVATION-1\n1\nhealthy\n${version}\n`);
      expect(resolveWorkBuddyPaths(ctx, { platform: "win32", homeDir: root })).toMatchObject({
        ...newer, appVersion: "5.13.10",
      });
    }
  });

  test("wraps an opaque Windows Node .cmd shim but prefers a native executable", () => {
    const root = makeTempDir("wb-node-shim-");
    const shim = join(root, "node shim.cmd");
    const exe = join(root, "node shim.exe");
    writeFileSync(shim, "@echo off\r\nnode %*\r\n");
    const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
    expect(resolveNodeSpawn(shim, ["C:\\Some App\\codebuddy", "a & b"], env, "win32")).toEqual({
      command: env.ComSpec,
      args: ["/d", "/v:off", "/s", "/c", `""${shim}" "C:\\Some App\\codebuddy" "a & b""`],
      windowsVerbatimArguments: true,
    });
    expect(() => resolveNodeSpawn(shim, ["%WINDIR%"], env, "win32")).toThrow("node.exe");
    writeFileSync(exe, "");
    expect(resolveNodeSpawn(shim, ["%WINDIR%"], env, "win32")).toEqual({
      command: exe, args: ["%WINDIR%"],
    });
  });

  test("resolves legacy 5.5.x Windows and macOS CLI paths, including executable and direct candidates", () => {
    const root = makeTempDir("wb-app-");

    // Windows layout
    const winApp = join(root, "WinWorkBuddy");
    const winCliBin = join(winApp, "resources", "app.asar.unpacked", "cli", "bin");
    mkdirSync(winCliBin, { recursive: true });
    writeFileSync(join(winApp, "WorkBuddy.exe"), "");
    writeFileSync(join(winCliBin, "codebuddy"), "#!/usr/bin/env node\n");

    const fromWinDir = resolveCliFromAppCandidate(winApp, "win32");
    expect(fromWinDir?.cliEntry).toBe(resolve(join(winCliBin, "codebuddy")));
    expect(fromWinDir?.appExecutable).toBe(resolve(join(winApp, "WorkBuddy.exe")));
    expect(fromWinDir?.resourcesDir).toBe(resolve(join(winApp, "resources")));

    const fromWinExe = resolveCliFromAppCandidate(join(winApp, "WorkBuddy.exe"), "win32");
    expect(fromWinExe?.cliEntry).toBe(resolve(join(winCliBin, "codebuddy")));

    const fromDirectEntry = resolveCliFromAppCandidate(join(winCliBin, "codebuddy"), "win32");
    expect(fromDirectEntry?.cliEntry).toBe(resolve(join(winCliBin, "codebuddy")));

    // macOS .app layout
    const macApp = join(root, "WorkBuddy.app");
    const macCliBin = join(
      macApp,
      "Contents",
      "Resources",
      "app.asar.unpacked",
      "cli",
      "bin",
    );
    mkdirSync(macCliBin, { recursive: true });
    writeFileSync(join(macCliBin, "codebuddy"), "#!/usr/bin/env node\n");

    const fromMacApp = resolveCliFromAppCandidate(macApp, "darwin");
    expect(fromMacApp?.cliEntry).toBe(resolve(join(macCliBin, "codebuddy")));
    expect(fromMacApp?.resourcesDir).toBe(resolve(join(macApp, "Contents", "Resources")));
  });

  test("selects only the requested runtime and prefers desktop in auto mode", () => {
    const homeDir = makeTempDir("wb-backends-");
    const appPath = join(homeDir, "WorkBuddy");
    const desktopBin = join(appPath, "resources", "app.asar.unpacked", "cli", "bin");
    const cliEntry = join(desktopBin, "codebuddy");
    const npmPrefix = join(homeDir, "npm");
    const cliCommand = join(npmPrefix, "cbc.exe");
    const nodePath = join(homeDir, "node.exe");
    mkdirSync(desktopBin, { recursive: true });
    mkdirSync(npmPrefix);
    for (const file of [cliEntry, cliCommand, nodePath]) writeFileSync(file, "");
    const env = { npm_config_prefix: npmPrefix };
    const opts = { platform: "win32" as const, homeDir };
    const base = { appPath, nodePath };

    for (const runtimeMode of [undefined, "auto", "desktop"]) {
      const paths = resolveWorkBuddyPaths({ config: { ...base, runtimeMode }, env }, opts);
      expect(paths).toMatchObject({ backend: "desktop", cliEntry, cliCommand: null, configDir: join(homeDir, ".workbuddy") });
      expect(hasResolvedCli(paths)).toBe(true);
      expect(hasResolvedCli({ ...paths, nodePath: null })).toBe(false);
      expect(resolveCliSpawn(paths, ["--version"])).toEqual({ command: nodePath, args: [cliEntry, "--version"] });
    }

    for (const config of [{ ...base, runtimeMode: "cli" }, { appPath: join(homeDir, "missing"), runtimeMode: "auto" }]) {
      const paths = resolveWorkBuddyPaths({ config, env }, opts);
      expect(paths).toMatchObject({ backend: "cli", cliCommand, cliEntry: null, nodePath: null, configDir: join(homeDir, ".codebuddy") });
      expect(hasResolvedCli(paths)).toBe(true);
      expect(resolveCliSpawn(paths, ["--version"])).toEqual({ command: cliCommand, args: ["--version"] });
    }

    const desktopOnly = resolveWorkBuddyPaths({ config: { appPath: join(homeDir, "missing"), runtimeMode: "desktop" }, env }, opts);
    const cliOnly = resolveWorkBuddyPaths({ config: { ...base, runtimeMode: "cli", cliPath: "~/missing.exe" }, env }, opts);
    for (const paths of [desktopOnly, cliOnly]) {
      expect(paths.backend).toBeNull();
      expect(hasResolvedCli(paths)).toBe(false);
    }
  });

  test("unwraps the Windows npm CLI shim to the official package's Node entry", () => {
    const homeDir = makeTempDir("wb-cli-shim-");
    const dir = join(homeDir, "node_modules", "@tencent-ai", "codebuddy-code");
    const shim = join(homeDir, "codebuddy.cmd");
    const entry = join(dir, "bin", "cli.js");
    const nodePath = join(homeDir, "node.exe");
    mkdirSync(join(dir, "bin"), { recursive: true });
    for (const file of [shim, entry, nodePath]) writeFileSync(file, "");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@tencent-ai/codebuddy-code", version: "1.2.3", bin: { codebuddy: "bin/cli.js" } }));
    const paths = resolveWorkBuddyPaths({
      config: { runtimeMode: "cli", appPath: join(homeDir, "absent"), cliPath: "~/codebuddy.cmd", nodePath }, env: {},
    }, { platform: "win32", homeDir });
    expect(paths).toMatchObject({ backend: "cli", cliCommand: entry, cliDir: dir, cliVersion: "1.2.3" });
    expect(hasResolvedCli(paths)).toBe(true);
    expect(hasResolvedCli({ ...paths, nodePath: null })).toBe(false);
    expect(resolveCliSpawn(paths, ["%literal%"])).toEqual({ command: nodePath, args: [entry, "%literal%"] });
  });

  test("discovers bundled Node across Windows pointer file and macOS platform layouts", () => {
    const winConfig = makeTempDir("wb-node-win-");
    const winVerDir = join(winConfig, "binaries", "node", "versions", "22.22.2-3");
    mkdirSync(winVerDir, { recursive: true });
    writeFileSync(join(winVerDir, "node.exe"), "");
    writeFileSync(join(winConfig, "binaries", "node", "versions", "current"), "22.22.2-3\n");

    expect(findBundledNode(winConfig, "win32", "x64")).toBe(
      join(winVerDir, "node.exe"),
    );

    const macConfig = makeTempDir("wb-node-mac-");
    const macBinDir = join(
      macConfig,
      "binaries",
      "node",
      "platforms",
      "darwin-arm64",
      "versions",
      "22.12.0",
      "bin",
    );
    mkdirSync(macBinDir, { recursive: true });
    writeFileSync(join(macBinDir, "node"), "");

    expect(findBundledNode(macConfig, "darwin", "arm64")).toBe(
      join(macBinDir, "node"),
    );
  });

  test("reads auth summary from both legacy workbuddy-desktop.info and 5.5+ account-snapshot.json without leaking secrets", () => {
    const cfg1 = makeTempDir("wb-auth-legacy-");
    mkdirSync(join(cfg1, "auth"), { recursive: true });
    writeFileSync(
      join(cfg1, "auth", "workbuddy-desktop.info"),
      JSON.stringify({
        auth: { token: "super-secret-jwt" },
        account: { uid: "u-1", type: "personal", loginMethod: "wechat" },
      }),
    );
    const a1 = readAuthSummary(cfg1);
    expect(a1.signedIn).toBe(true);
    expect(a1.displayLabel).toBe("wechat (personal)");
    expect(JSON.stringify(a1)).not.toContain("super-secret-jwt");

    const cfg2 = makeTempDir("wb-auth-snap-");
    mkdirSync(join(cfg2, "storage", "skeleton"), { recursive: true });
    writeFileSync(
      join(cfg2, "storage", "skeleton", "account-snapshot.json"),
      JSON.stringify({
        primary: {
          version: 1,
          uid: "eecbea78-0ef4",
          nickname: "纯粹、",
          type: "personal",
          editionType: "free",
        },
      }),
    );
    const a2 = readAuthSummary(cfg2);
    expect(a2.signedIn).toBe(true);
    expect(a2.uid).toBe("eecbea78-0ef4");
    expect(a2.displayLabel).toContain("纯粹、");
  });

  test.each([["desktop", "workbuddy-desktop.info"], ["cli", "codebuddy-code.info"]] as const)(
    "reads the shared %s account and honors only its .logged-out marker",
    (backend, fileName) => {
      const root = makeTempDir("wb-shared-auth-");
      const configDir = join(root, "config");
      const shared = join(root, "CodeBuddyExtension", "Data", "Public", "auth");
      const file = join(shared, fileName);
      mkdirSync(shared, { recursive: true });
      writeFileSync(file, JSON.stringify({ auth: { token: "fixture-shared-auth" }, account: { uid: "shared-account", nickname: "Shared account" } }));
      writeFileSync(join(shared, `${fileName}.logout-origin.json`), "{}");
      const read = () => readAuthSummary(configDir, backend, { platform: "win32", homeDir: root, env: { LocalAppData: root } });
      expect(read()).toMatchObject({ signedIn: true, uid: "shared-account", displayLabel: "Shared account" });
      expect(JSON.stringify(read())).not.toContain("fixture-shared-auth");
      writeFileSync(`${file}.logged-out`, "");
      expect(read()).toMatchObject({ signedIn: false, loggedOut: true, uid: null, displayLabel: null });
      rmSync(`${file}.logged-out`);
      expect(read().signedIn).toBe(true);
    },
  );

  test("does not infer a desktop login from empty auth despite a saved account UID", () => {
    const cfg = makeTempDir("wb-auth-empty-");
    mkdirSync(join(cfg, "auth"));
    const file = join(cfg, "auth", "workbuddy-desktop.info");
    for (const auth of [{}, [], "   ", null]) {
      writeFileSync(file, JSON.stringify({ auth, account: { uid: "saved-account" } }));
      expect(readAuthSummary(cfg).signedIn).toBe(false);
    }
  });

  test("reads BYOK custom models and localized offline snapshot catalog from cache/acc-product-config-v3.json", () => {
    const cfg = makeTempDir("wb-catalog-");
    mkdirSync(join(cfg, "cache"), { recursive: true });
    writeFileSync(
      join(cfg, "models.json"),
      JSON.stringify([
        {
          id: "my-deepseek",
          name: "My DeepSeek",
          apiKey: "sk-never-read-me",
          maxInputTokens: 128_000,
          reasoning: { supportedEfforts: ["low", "high"], defaultEffort: "high" },
        },
      ]),
    );
    writeFileSync(
      join(cfg, "cache", "acc-product-config-v3.json"),
      JSON.stringify({
        genieVersion: "5.5.6",
        models: [
          { id: "hy3", name: "Hy3", credits: "x0.00", maxInputTokens: 192_000, descriptionZh: "低延迟", descriptionEn: "Low latency" },
          { id: "hy3-x", name: "Hy3", credits: "x0.05", maxInputTokens: 192_000, description: "General" },
        ],
      }),
    );

    const custom = readCustomModels(cfg);
    expect(custom.length).toBe(1);
    expect(custom[0]?.id).toBe("custom-local:my-deepseek");
    expect(JSON.stringify(custom)).not.toContain("sk-never-read-me");

    const zh = readSnapshotCatalog(cfg, null, "zh-CN");
    const en = readSnapshotCatalog(cfg, null, "en-US");
    expect(zh.modelsById.get("hy3")?.description).toBe("低延迟");
    expect(en.modelsById.get("hy3")?.description).toBe("Low latency");
    expect(en.modelsById.get("hy3-x")?.description).toBe("General");
  });

  test("builds protocol-compliant WorkBuddy environment variables", () => {
    const paths = desktopPaths;
    const env = buildWorkBuddyEnv({ env: {} }, paths);
    expect(env.CODEBUDDY_HOST).toBe("workbuddy-desktop");
    expect(env.CODEBUDDY_FORCE_HEADLESS_BUNDLE).toBe("1");
    expect(env.CODEBUDDY_FORCE_LITE_WB_BUNDLE).toBe("1");
    expect(env.CLIENT_INFO_PLATFORM).toBe("WorkBuddy");
    expect(env.CLIENT_INFO_APPLICATION_NAME).toBe("WorkBuddy");
    expect(env.CLIENT_INFO_PRODUCT_VERSION).toBe("5.5.6");
    expect(env.CODEBUDDY_DISABLE_PRODUCT_CACHE).toBeUndefined();
    expect(env.CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT).toBe("0");
    expect(buildWorkBuddyEnv({ env: { codebuddy_plugin_background_management: "1" } }, paths).codebuddy_plugin_background_management).toBe("1");
    expect(buildWorkBuddyEnv({ env: { codebuddy_plugin_background_management: "1" } }, paths).CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT).toBeUndefined();
    expect(env.CLIENT_INFO_MACHINE_ID).toBe("dev-12345");
    expect(env.WORKBUDDY_DATA_DIR).toBe("C:\\Users\\alice\\.workbuddy");
    expect(env.WORKBUDDY_RESOURCES_PATH).toBe("D:\\App_Install\\WorkBuddy\\resources");
    expect(env.DISABLE_AUTOUPDATER).toBe("1");
  });

  test("applies each proxy mode without discarding existing host exclusions", () => {
    const paths = desktopPaths;
    const inputEnv: Record<string, string | undefined> = {
      PATH: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\alice",
      HTTP_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      ALL_PROXY: "http://127.0.0.1:7890",
      all_proxy: "http://127.0.0.1:7890",
      NO_PROXY: "corp.test,localhost,127.0.0.1,::1",
      no_proxy: "CORP.TEST,git.test",
      Http_Proxy: "http://127.0.0.1:7890",
      NODE_USE_ENV_PROXY: "1",
      OTEL_EXPORTER_OTLP_PROXY_URL: "http://127.0.0.1:7890",
      GLOBAL_AGENT_HTTPS_PROXY: "http://127.0.0.1:7890",
      WORKBUDDY_PROXY_SOURCE: "env",
      WORKBUDDY_PAC_RPC_SOCKET: "\\\\.\\pipe\\pac",
      CUSTOM_HOST_PROXY: "http://127.0.0.1:7890",
    };
    const proxyEnv = {
      CUSTOM_HOST_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:9876",
      NO_PROXY: "git.test,bao.test",
    };
    const context = { env: inputEnv, proxyEnv };

    expect(resolveProxyMode()).toBe("bypass-workbuddy");
    expect(resolveProxyMode({ proxyMode: "invalid" })).toBe("bypass-workbuddy");
    expect(resolveProxyMode({ bypassProxy: true })).toBe("system");
    expect(resolveProxyMode({ bypassProxy: false })).toBe("follow");
    expect(resolveProxyMode({ proxyMode: "bypass-workbuddy", bypassProxy: false })).toBe("bypass-workbuddy");
    expect(resolveProxyMode({ proxyMode: "invalid", bypassProxy: false })).toBe("follow");

    const plain = { PATH: "C:\\Windows\\System32", USERPROFILE: "C:\\Users\\alice" };
    expect(stripProxyEnv(inputEnv, proxyEnv)).toEqual(plain);
    for (const config of [{ proxyMode: "system" }, { bypassProxy: true }]) {
      const system = buildWorkBuddyEnv({ ...context, config }, paths);
      expect(system).toMatchObject(plain);
      expect(Object.keys(system).some((key) => /proxy|pac_rpc/i.test(key))).toBe(false);
    }
    expect(inputEnv.HTTPS_PROXY).toBe("http://127.0.0.1:7890");

    const follow = buildWorkBuddyEnv({ ...context, config: { proxyMode: "follow" } }, paths);
    expect(follow).toEqual(buildWorkBuddyEnv({ ...context, config: { bypassProxy: false } }, paths));
    expect(follow.HTTPS_PROXY).toBe("http://127.0.0.1:9876");
    expect(follow.CUSTOM_HOST_PROXY).toBe("http://127.0.0.1:7890");
    expect(follow.no_proxy?.split(",")).toEqual(["corp.test", "localhost", "127.0.0.1", "::1", "git.test", "bao.test"]);
    expect(follow.NO_PROXY).toBe(follow.no_proxy);
    expect(follow.NO_PROXY).not.toContain("workbuddy.cn");

    const bypass = buildWorkBuddyEnv(context, paths);
    expect(bypass.HTTPS_PROXY).toBe(follow.HTTPS_PROXY);
    expect(bypass.OTEL_EXPORTER_OTLP_PROXY_URL).toBe("");
    expect(follow.OTEL_EXPORTER_OTLP_PROXY_URL).toBe("http://127.0.0.1:7890");
    expect(bypass.NO_PROXY).toBe(bypass.no_proxy);
    const entries = bypass.NO_PROXY!.split(",");
    expect(entries).toEqual([...new Set([...follow.NO_PROXY!.split(","), ...WORKBUDDY_BYPASS_DOMAINS])]);
    expect(WORKBUDDY_BYPASS_DOMAINS).toContain("workbuddy.cn");
    for (const domain of WORKBUDDY_BYPASS_DOMAINS.filter((d) => !["localhost", "127.0.0.1", "::1"].includes(d))) {
      expect(domain).toMatch(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
    }
  });

  test("isolates standalone CLI identity without changing proxy behavior", () => {
    const paths: WorkBuddyPaths = { ...desktopPaths, backend: "cli", cliCommand: "codebuddy.exe", configDir: "C:\\Users\\alice\\.codebuddy" };
    const env = {
      NODE_OPTIONS: "--trace-warnings",
      WorkBuddy_Inherited: "desktop",
      CODEBUDDY_HOST: "workbuddy-desktop",
      CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
      CODEBUDDY_CONFIG_DIR: "stale",
      CLIENT_INFO_PLATFORM: "WorkBuddy",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "corp.test",
      FIXTURE_KEEP: "keep",
    };
    const proxyEnv = { HTTPS_PROXY: "http://127.0.0.1:9876", NO_PROXY: "bao.test", client_info_plugin_name: "workbuddy-desktop" };
    for (const proxyMode of ["system", "follow", "bypass-workbuddy"] as const) {
      const launch = buildWorkBuddyEnv({ env, proxyEnv, config: { proxyMode } }, paths);
      expect(Object.keys(launch).filter((key) => /^(WORKBUDDY_|CLIENT_INFO_|NODE_OPTIONS$|CODEBUDDY_HOST$|CODEBUDDY_FORCE_LITE_WB_BUNDLE$)/i.test(key))).toEqual([]);
      expect(launch).toMatchObject({ CODEBUDDY_CONFIG_DIR: paths.configDir, CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1", CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT: "0", FIXTURE_KEEP: "keep" });
      expect(launch.CODEBUDDY_DISABLE_PRODUCT_CACHE).toBeUndefined();
      if (proxyMode === "system") {
        expect(launch.HTTPS_PROXY).toBeUndefined();
        expect(launch.NO_PROXY).toBeUndefined();
      } else {
        expect(launch.HTTPS_PROXY).toBe(proxyEnv.HTTPS_PROXY);
        const noProxy = launch.NO_PROXY!.split(",");
        expect(noProxy).toContain("corp.test");
        expect(noProxy).toContain("bao.test");
        expect(noProxy.includes("workbuddy.cn")).toBe(proxyMode === "bypass-workbuddy");
      }
    }
  });

  test("invalidates the runtime signature when runtime mode or CLI path changes", () => {
    const signature = (runtimeMode: string, cliPath: string) => buildRuntimeConfigSignature({ env: {}, config: { runtimeMode, cliPath } });
    expect(new Set([signature("auto", "a"), signature("desktop", "a"), signature("cli", "a"), signature("cli", "b")]).size).toBe(4);
    expect(signature("invalid", "a")).toBe(signature("auto", "a"));
  });

  test("resolves standalone CLI edition and scopes CODEBUDDY_INTERNET_ENVIRONMENT to CLI mode", () => {
    expect(resolveCliEdition()).toBe("domestic");
    expect(resolveCliEdition({})).toBe("domestic");
    expect(resolveCliEdition({ cliEdition: "domestic" })).toBe("domestic");
    expect(resolveCliEdition({ cliEdition: "international" })).toBe("international");
    expect(resolveCliEdition({ cliEdition: "invalid" })).toBe("domestic");
    expect(resolveCliEdition({ cliEdition: "  " })).toBe("domestic");

    const cliPaths: WorkBuddyPaths = { ...desktopPaths, backend: "cli", cliCommand: "codebuddy.exe", configDir: "C:\\Users\\alice\\.codebuddy" };
    const pollutedEnv = {
      CodeBuddy_Internet_Environment: "custom",
      FIXTURE_KEEP: "1",
    };
    const pollutedProxy = {
      codebuddy_internet_environment: "internal",
    };

    const cliDefault = buildWorkBuddyEnv({ env: pollutedEnv, proxyEnv: pollutedProxy }, cliPaths);
    expect(cliDefault.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");
    expect(Object.keys(cliDefault).filter((key) => key.toLowerCase() === "codebuddy_internet_environment")).toEqual(["CODEBUDDY_INTERNET_ENVIRONMENT"]);

    const cliDomestic = buildWorkBuddyEnv({ env: pollutedEnv, proxyEnv: pollutedProxy, config: { cliEdition: "domestic" } }, cliPaths);
    expect(cliDomestic.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");

    const cliIntl = buildWorkBuddyEnv({ env: pollutedEnv, proxyEnv: pollutedProxy, config: { cliEdition: "international" } }, cliPaths);
    expect(Object.keys(cliIntl).filter((key) => key.toLowerCase() === "codebuddy_internet_environment")).toEqual([]);

    const cliInvalid = buildWorkBuddyEnv({ env: pollutedEnv, proxyEnv: pollutedProxy, config: { cliEdition: "unknown" } }, cliPaths);
    expect(cliInvalid.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");

    const desktopEnv = buildWorkBuddyEnv({ env: {}, config: { cliEdition: "domestic" } }, desktopPaths);
    expect(desktopEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();

    const sig = (cliEdition?: string, backend?: "desktop" | "cli" | null) =>
      buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "cli", cliEdition } }, backend);
    expect(sig("domestic")).not.toBe(sig("international"));
    expect(sig(undefined)).toBe(sig("domestic"));
    expect(sig("invalid")).toBe(sig("domestic"));

    // Desktop signatures ignore cliEdition (both explicit desktop runtimeMode and resolved desktop backend).
    expect(buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "desktop", cliEdition: "domestic" } }))
      .toBe(buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "desktop", cliEdition: "international" } }));
    expect(buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "auto", cliEdition: "domestic" } }, "desktop"))
      .toBe(buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "auto", cliEdition: "international" } }, "desktop"));
    expect(buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "auto", cliEdition: "domestic" } }, "cli"))
      .not.toBe(buildRuntimeConfigSignature({ env: {}, config: { runtimeMode: "auto", cliEdition: "international" } }, "cli"));
  });

  test("keeps proxy credentials out of descriptions and config signatures but tracks their changes", () => {
    const env = { HTTP_PROXY: "http://127.0.0.1:7890", NO_PROXY: "old.test" };
    const proxyEnv = { HTTPS_PROXY: "socks5://demo:fake-password@127.0.0.1:1080" };
    expect(describeProxyUrl(env)).toBe("http://127.0.0.1:7890");
    expect(describeProxyUrl(env, proxyEnv)).toBe("socks5://127.0.0.1:1080");
    expect(describeHostProxyUrl(undefined)).toBeNull();
    expect(describeProxyUrl({ PATH: "C:\\Windows" })).toBeNull();

    const sig = buildNetworkConfigSignature({ env, proxyEnv });
    expect(sig).not.toContain("fake-password");
    expect(sig).not.toContain("old.test");
    expect(sig).not.toBe(buildNetworkConfigSignature({ env, proxyEnv: {
      HTTPS_PROXY: proxyEnv.HTTPS_PROXY.replace("fake-password", "new-password"),
    } }));
    expect(sig).not.toBe(buildNetworkConfigSignature({ env: { ...env, NO_PROXY: "new.test" }, proxyEnv }));
    expect(sig).not.toBe(buildNetworkConfigSignature({ env, proxyEnv: { ...proxyEnv, no_proxy: "host.test" } }));
    expect(sig).not.toBe(buildNetworkConfigSignature({ env, proxyEnv, config: { proxyMode: "follow" } }));
    expect(sig).toBe(buildNetworkConfigSignature({ env: { NO_PROXY: env.NO_PROXY, ...env, PATH: "ignored" }, proxyEnv }));
  });
});

describe("workbuddy status panel and health checks", () => {
  const basePaths = desktopPaths;
  const account = {
    id: "0f573982-6f56-4a57-8353-e90b220b8842", kind: "oauth", label: "纯粹、", enabled: true, backend: "desktop",
  } as const;

  test("renders install and account actions for desktop and standalone runtimes", () => {
    const missing = { ...basePaths, backend: null, appPath: null, appExecutable: null, cliEntry: null, cliDir: null, nodePath: null };
    const setup = { paths: missing, account: null, models: [], defaultModel: null, platform: "win32" as const, arch: "x64" };
    const missingApp = buildStatusPanel(setup);
    expect(missingApp.setupStage).toBe("needsInstall");
    expect(JSON.stringify(missingApp.setupMessage)).toContain("Windows");
    expect(missingApp.cards[0]?.actions?.map((a) => a.id)).toEqual(["install-cli", "open-cli-docs"]);
    expect(missingApp.cards[0]?.actions?.[0]?.confirm).toBeDefined();
    expect(buildStatusPanel({ ...setup, mode: "desktop" }).cards[0]?.actions?.map(a => a.id)).toEqual(["open-docs"]);
    expect(buildStatusPanel({ ...setup, updatesExpanded: true })).toEqual(missingApp);
    expect(buildStatusPanel({ ...setup, arch: "arm64" }).cards[0]?.actions?.map(a => a.id)).toEqual(["open-cli-docs"]);
    expect(buildHealthResult(missing, null, [], "win32", "desktop").installCommand).toBeUndefined();
    expect(buildHealthResult(missing, null, [], "linux", "cli").installCommand).toContain("install.sh");

    const cli = { ...missing, backend: "cli" as const, cliCommand: "C:\\Tools\\codebuddy.exe" };
    const needsSignIn = buildStatusPanel({ ...setup, paths: cli, mode: "cli" });
    expect(needsSignIn.setupStage).toBe("needsSignIn");
    expect(needsSignIn.cards[0]?.actions?.map((a) => a.id)).toEqual(["sign-in", "add-api-key", "refresh-models"]);
    expect(needsSignIn.cards[0]?.actions?.[0]?.style).toBe("primary");
    expect(needsSignIn.cards.find((card) => card.id === "runtime")?.rows[0]?.value).toMatchObject({ en: "Standalone CodeBuddy CLI" });

    const ready = buildStatusPanel({
      paths: basePaths, account,
      models: [{ id: "hy3", label: "Hy3", isCustom: false, supportedEfforts: [] }],
      defaultModel: "hy3",
      platform: "win32",
    });
    expect(ready.setupStage).toBe("ready");
    expect(ready.account).toBe("纯粹、");
    expect(ready.cards[0]?.actions?.map((a) => a.id)).toEqual(["sign-in", "add-api-key", "refresh-models", "sign-out"]);
    expect(ready.cards.at(-1)?.actions?.map((a) => a.id)).toEqual(["open-app", "open-docs", "toggle-updates"]);

    const health = buildHealthResult(basePaths, account, [], "win32");
    expect(health.status).toBe("ready");
    expect(health.version).toBe("5.5.6");
  });

  test("toggles localized updates on the runtime card without starting the CLI or changing other cards", async () => {
    const cli = stubCli("auto", "cli");
    const status = () => workbuddyKernel.getStatus!(cli.hostContext);
    const initial = await status();
    const runtime = initial.cards.at(-1)!;
    expect(runtime.id).toBe("runtime");
    expect(runtime.actions?.slice(-2).map(a => a.id)).toEqual(["open-docs", "toggle-updates"]);
    expect(runtime.actions?.at(-1)?.label).toEqual({ en: "What's new", zh: "本次更新" });
    expect(JSON.stringify(runtime.rows)).not.toMatch(/新增功能|问题修复|New features|Bug fixes/);
    expect(await cli.action("toggle-updates")).toEqual({ ok: true });
    expect(cli.statuses).toHaveLength(1);
    const open = cli.statuses[0]!;
    expect(open.cards.slice(0, -1)).toEqual(initial.cards.slice(0, -1));
    expect(open.cards.at(-1)?.actions?.at(-1)?.label).toEqual({ en: "Hide updates", zh: "收起更新" });
    const rows = open.cards.at(-1)!.rows;
    expect(rows.slice(0, -2)).toEqual(runtime.rows);
    const [features, fixes] = rows.slice(-2);
    expect(features?.label).toEqual({ en: "New features", zh: "新增功能" });
    expect(features?.value).toMatchObject({
      zh: expect.stringMatching(/智能代理分流.*\n.*倍率.*限时免费.*\n.*直接消耗积分.*\n.*自动压缩.*上下文档位/),
      en: expect.stringMatching(/proxy routing.*\n.*rates.*limited-time free.*\n.*Use Credits Directly.*\n.*Auto-compaction.*context size/),
    });
    expect(fixes?.label).toEqual({ en: "Bug fixes", zh: "问题修复" });
    expect(fixes?.value).toMatchObject({
      zh: expect.stringMatching(/积分刷新.*签到超时\n.*上下文用量.*\n.*误标为免费/),
      en: expect.stringMatching(/Balance refresh.*check-in timeouts\n.*context usage\n.*incorrectly marked as free/),
    });
    expect(await status()).toEqual(open);
    expect(await cli.action("toggle-updates")).toEqual({ ok: true });
    expect(cli.statuses).toHaveLength(2);
    expect(cli.statuses[1]).toEqual(initial);
    await cli.action("toggle-updates");
    await workbuddyKernel.shutdown!();
    expect(await status()).toEqual(initial);
    expect([cli.launches(), cli.models, cli.accounts, cli.quotas, cli.opened]).toEqual([[], [], [], [], []]);
  });

  test("shows CLI edition row in status panel only for standalone CLI mode", () => {
    const getEditionRow = (panel: PluginStatusPanel) =>
      panel.cards.find((c) => c.id === "runtime")?.rows.find((r) => {
        const lbl = r.label as { en?: string; zh?: string };
        return lbl.en === "CLI edition" && lbl.zh === "CLI 站点";
      });

    const cliPaths: WorkBuddyPaths = { ...basePaths, backend: "cli", cliCommand: "C:\\Tools\\codebuddy.exe", cliEntry: null, cliDir: null, nodePath: null };
    const cliDefault = buildStatusPanel({ paths: cliPaths, account: null, models: [], defaultModel: null, platform: "win32", mode: "cli" });
    expect(getEditionRow(cliDefault)?.value).toMatchObject({ en: "China (Domestic · codebuddy.cn)", zh: "国内版（codebuddy.cn）" });

    const cliIntl = buildStatusPanel({ paths: cliPaths, account: null, models: [], defaultModel: null, platform: "win32", mode: "cli", cliEdition: "international" });
    expect(getEditionRow(cliIntl)?.value).toMatchObject({ en: "International (codebuddy.ai)", zh: "国际版（codebuddy.ai）" });

    const desktopPanel = buildStatusPanel({
      paths: basePaths, account,
      models: [{ id: "hy3", label: "Hy3", isCustom: false, supportedEfforts: [] }],
      defaultModel: "hy3",
      platform: "win32",
      mode: "desktop",
      cliEdition: "international",
    });
    expect(getEditionRow(desktopPanel)).toBeUndefined();
  });

  test("reports configured proxy rules distinctly for official domestic and other services without misleading claims", () => {
    const getRuntimeRow = (
      network: { proxyMode: WorkBuddyProxyMode; hostProxyUrl: string | null; envProxyUrl?: string | null },
      en: string,
      zh: string,
    ) => {
      const panel = buildStatusPanel({
        paths: basePaths,
        account,
        models: [{ id: "hy3", label: "Hy3", isCustom: false, supportedEfforts: [] }],
        defaultModel: "hy3",
        platform: "win32",
        network,
      });
      const runtimeCard = panel.cards.find((c) => c.id === "runtime");
      return runtimeCard?.rows.find((r) => {
        const lbl = r.label as { en?: string; zh?: string };
        return lbl.en === en && lbl.zh === zh;
      })?.value as { en: string; zh: string } | undefined;
    };

    const hostProxy = "http://127.0.0.1:7890";
    const envProxy = "http://127.0.0.1:8899";

    // system: plain labels, notes credits/check-in direct, never promises system proxy or leaks URLs.
    for (const [hostProxyUrl, envProxyUrl] of [[null, null], [hostProxy, envProxy]] as const) {
      const mode = getRuntimeRow({ proxyMode: "system", hostProxyUrl, envProxyUrl }, "Network mode", "网络模式")!;
      const domestic = getRuntimeRow({ proxyMode: "system", hostProxyUrl, envProxyUrl }, "Official domestic", "官方国内服务")!;
      const other = getRuntimeRow({ proxyMode: "system", hostProxyUrl, envProxyUrl }, "Other services", "其他服务")!;
      expect(mode).toEqual({ en: "Do not use BaoCode proxy", zh: "不使用 BaoCode 代理" });
      expect(domestic).toEqual({ en: "Credits & check-in direct", zh: "积分与签到直连" });
      expect(other).toEqual({ en: "Handled by WorkBuddy", zh: "由 WorkBuddy 自行处理" });
      expect(JSON.stringify([mode, domestic, other])).not.toMatch(/127\.0\.0\.1|7890|8899|NO_PROXY|system proxy|系统代理/i);
    }

    // follow: distinguishes BaoCode proxy vs env proxy vs none; states local/bypass exceptions once.
    expect(getRuntimeRow({ proxyMode: "follow", hostProxyUrl: null, envProxyUrl: null }, "Network mode", "网络模式")).toEqual({
      en: "Follow BaoCode",
      zh: "跟随 BaoCode",
    });
    const followHostDomestic = getRuntimeRow({ proxyMode: "follow", hostProxyUrl: hostProxy, envProxyUrl: envProxy }, "Official domestic", "官方国内服务")!;
    const followHostOther = getRuntimeRow({ proxyMode: "follow", hostProxyUrl: hostProxy, envProxyUrl: envProxy }, "Other services", "其他服务")!;
    expect(followHostDomestic).toEqual({ en: `Follow BaoCode (${hostProxy})`, zh: `跟随 BaoCode（${hostProxy}）` });
    expect(followHostOther).toEqual({
      en: `Follow BaoCode (${hostProxy}, keeping local/bypass rules)`,
      zh: `跟随 BaoCode（${hostProxy}，保留本机与已有直连例外）`,
    });
    expect(JSON.stringify([followHostDomestic, followHostOther])).not.toContain(envProxy);

    const followEnv = getRuntimeRow({ proxyMode: "follow", hostProxyUrl: null, envProxyUrl: envProxy }, "Official domestic", "官方国内服务")!;
    expect(followEnv).toEqual({ en: `Use environment proxy (${envProxy})`, zh: `使用环境代理（${envProxy}）` });
    const followNoneDomestic = getRuntimeRow({ proxyMode: "follow", hostProxyUrl: null, envProxyUrl: null }, "Official domestic", "官方国内服务")!;
    const followNoneOther = getRuntimeRow({ proxyMode: "follow", hostProxyUrl: null, envProxyUrl: null }, "Other services", "其他服务")!;
    expect(followNoneDomestic).toEqual({ en: "No proxy configured", zh: "未配置代理" });
    expect(followNoneOther).toEqual({
      en: "No proxy configured (keeping local/bypass rules)",
      zh: "未配置代理（保留本机与已有直连例外）",
    });
    expect(JSON.stringify(followNoneDomestic)).not.toMatch(/\bdirect\b|直连/i);

    // bypass-workbuddy: domestic direct (incl. credits & check-in), others reflect actual proxy source.
    expect(getRuntimeRow({ proxyMode: "bypass-workbuddy", hostProxyUrl: hostProxy }, "Network mode", "网络模式")).toEqual({
      en: "Smart routing (Recommended)",
      zh: "智能分流（推荐）",
    });
    expect(getRuntimeRow({ proxyMode: "bypass-workbuddy", hostProxyUrl: null }, "Official domestic", "官方国内服务")).toEqual({
      en: "Direct (incl. credits & check-in)",
      zh: "直连（含积分和签到）",
    });
    expect(getRuntimeRow({ proxyMode: "bypass-workbuddy", hostProxyUrl: hostProxy }, "Other services", "其他服务")).toEqual({
      en: `Follow BaoCode (${hostProxy}, keeping local/bypass rules)`,
      zh: `跟随 BaoCode（${hostProxy}，保留本机与已有直连例外）`,
    });
    expect(getRuntimeRow({ proxyMode: "bypass-workbuddy", hostProxyUrl: null, envProxyUrl: envProxy }, "Other services", "其他服务")).toEqual({
      en: `Use environment proxy (${envProxy}, keeping local/bypass rules)`,
      zh: `使用环境代理（${envProxy}，保留本机与已有直连例外）`,
    });
    const smartOtherNone = getRuntimeRow({ proxyMode: "bypass-workbuddy", hostProxyUrl: null, envProxyUrl: null }, "Other services", "其他服务")!;
    expect(smartOtherNone).toEqual({
      en: "No proxy configured (keeping local/bypass rules)",
      zh: "未配置代理（保留本机与已有直连例外）",
    });
    expect(smartOtherNone.en).not.toMatch(/\bdirect\b/i);
    expect(smartOtherNone.zh).not.toContain("NO_PROXY");
  });
});

describe("workbuddy control protocol translation and auxiliary parsing", () => {
  test("translates Claude behavior=allow to WorkBuddy allowed=true and extracts setMode", () => {
    const { translated, requestedMode } = translateControlResponseForWorkBuddy({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm_123_1",
        response: {
          behavior: "allow",
          updatedInput: { command: "echo hi" },
          updatedPermissions: [
            { type: "setMode", mode: "acceptEdits", destination: "session" },
          ],
        },
      },
    });

    expect(requestedMode).toBe("acceptEdits");
    expect(translated).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm_123_1",
        response: {
          allowed: true,
          updatedInput: { command: "echo hi" },
        },
      },
    });
  });

  test("translates Claude behavior=deny to WorkBuddy allowed=false with reason", () => {
    const { translated, requestedMode } = translateControlResponseForWorkBuddy({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm_123_2",
        response: {
          behavior: "deny",
          message: "User rejected command",
          interrupt: true,
        },
      },
    });

    expect(requestedMode).toBeNull();
    expect(translated).toEqual({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: "perm_123_2",
        response: {
          allowed: false,
          reason: "User rejected command",
          interrupt: true,
        },
      },
    });
  });

  test("redacts bearer tokens, URL user info, and inline key values without losing error context", () => {
    const raw = "401 Bearer fixture-token https://demo:fixture-password@proxy.test api_key=fixture-key input_tokens=20";
    expect(redactSensitiveText(raw)).toBe(
      "401 Bearer [REDACTED] https://[REDACTED]:[REDACTED]@proxy.test api_key=[REDACTED] input_tokens=20",
    );
  });

  test("strips sensitive fields recursively including arrays while preserving token counts", () => {
    const cleaned = stripSensitiveFields({
      account: { uid: "u1", token: "secret-jwt", accessToken: "secret-2", apiKey: "sk-123" },
      items: [{ authorization: "Bearer xxx", input_tokens: 100, output_tokens: 20 }],
      ok: true,
    });
    expect(cleaned).toEqual({
      account: { uid: "u1" },
      items: [{ input_tokens: 100, output_tokens: 20 }],
      ok: true,
    });
  });

  test("parses WorkBuddy auxiliary JSON array output, normalizes usage, and throws on is_error", () => {
    const okArray = JSON.stringify([
      { type: "system", subtype: "init" },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "Title: Demo" }] },
      },
      {
        type: "result",
        is_error: false,
        result: "Title: Demo",
        usage: {
          input_tokens: 120,
          output_tokens: 10,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: null,
        },
      },
    ]);
    const parsed = parseWorkBuddyAuxiliaryOutput(okArray);
    expect(parsed?.text).toBe("Title: Demo");
    expect(parsed?.usage?.input_tokens).toBe(20);
    expect(parsed?.usage?.cache_read_input_tokens).toBe(100);
    expect(parsed?.usage?.cache_creation_input_tokens).toBe(0);

    const errArray = JSON.stringify([
      {
        type: "result",
        is_error: true,
        errors: ["401 Unauthorized"],
      },
    ]);
    expect(() => parseWorkBuddyAuxiliaryOutput(errArray)).toThrow("401 Unauthorized");
  });

  test("filters terminal-only WorkBuddy commands while preserving useful ones", () => {
    const commands = normalizeWorkBuddyCommands([
      { name: "/vim", description: "vim mode" },
      { name: "/login", description: "login" },
      { name: "/compact", description: "compact context" },
      { name: "/review", description: "review code" },
    ]);
    expect(commands.map((c) => c.name)).toEqual(["compact", "review"]);
  });

  test("filters replayed and plain top-level user frames while keeping tool results", () => {
    expect(
      shouldForwardWorkBuddyUserFrame({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "hello" }] },
      }),
    ).toBe(false);

    expect(
      shouldForwardWorkBuddyUserFrame({
        type: "user",
        isReplay: true,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      }),
    ).toBe(false);

    expect(
      shouldForwardWorkBuddyUserFrame({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
        },
      }),
    ).toBe(true);

    expect(
      shouldForwardWorkBuddyUserFrame({
        type: "user",
        isCompactSummary: true,
        message: { role: "user", content: "summary" },
      }),
    ).toBe(true);

    expect(
      shouldForwardWorkBuddyUserFrame({
        type: "user",
        parent_tool_use_id: "call_sub_1",
        message: { role: "user", content: "subagent prompt" },
      }),
    ).toBe(true);
  });
});

describe("workbuddy context usage and token normalization", () => {
  test("converts WorkBuddy total-inclusive input_tokens to Anthropic uncached input_tokens and normalizes nulls", () => {
    const normalized = normalizeWorkBuddyUsageForClaude({
      input_tokens: 66_422,
      output_tokens: 1_317,
      cache_read_input_tokens: 65_280,
      cache_creation_input_tokens: null,
    });
    expect(normalized).toEqual({
      input_tokens: 1_142,
      output_tokens: 1_317,
      cache_read_input_tokens: 65_280,
      cache_creation_input_tokens: 0,
    });
  });

  test("computes per-turn delta usage across multiple turns and avoids double-counting zero-delta error turns", () => {
    const turn1 = extractTurnUsageFromResult(
      {
        usage: {
          input_tokens: 27_766,
          output_tokens: 19,
          cache_read_input_tokens: 3_328,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          "custom-local:deepseek-v4.1-flash": {
            inputTokens: 24_438,
            outputTokens: 19,
            cacheReadInputTokens: 3_328,
            cacheCreationInputTokens: 0,
            contextWindow: 400_000,
          },
        },
      },
      null,
    );
    expect(turn1.usage?.input_tokens).toBe(24_438);
    expect(turn1.usage?.cache_read_input_tokens).toBe(3_328);
    expect(turn1.usage?.output_tokens).toBe(19);

    const turn2 = extractTurnUsageFromResult(
      {
        usage: {
          input_tokens: 55_551,
          output_tokens: 22,
          cache_read_input_tokens: 30_976,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          "custom-local:deepseek-v4.1-flash": {
            inputTokens: 24_575,
            outputTokens: 22,
            cacheReadInputTokens: 30_976,
            cacheCreationInputTokens: 0,
            contextWindow: 400_000,
          },
        },
      },
      turn1.nextModelTotals,
    );
    expect(turn2.usage?.input_tokens).toBe(137);
    expect(turn2.usage?.cache_read_input_tokens).toBe(27_648);
    expect(turn2.usage?.output_tokens).toBe(3);

    // Zero-delta error turn must NOT fall back to cumulative result.usage
    const turn3Error = extractTurnUsageFromResult(
      {
        is_error: true,
        usage: {
          input_tokens: 55_551,
          output_tokens: 22,
          cache_read_input_tokens: 30_976,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          "custom-local:deepseek-v4.1-flash": {
            inputTokens: 24_575,
            outputTokens: 22,
            cacheReadInputTokens: 30_976,
            cacheCreationInputTokens: 0,
            contextWindow: 400_000,
          },
        },
      },
      turn2.nextModelTotals,
    );
    expect(turn3Error.usage?.input_tokens).toBe(0);
    expect(turn3Error.usage?.output_tokens).toBe(0);
    expect(turn3Error.usage?.cache_read_input_tokens).toBe(0);
  });

  test("builds full BaoCode context usage payload with categories, free space, and detail", () => {
    const rawCats = parseUsageByCategory({
      systemPrompt: 3_000,
      tools: 20_000,
      mcp: 1_000,
      skills: 2_000,
      conversation: 14_000,
      version: 1,
    });
    expect(rawCats).not.toBeNull();

    const payload = buildWorkBuddyContextUsage({
      used: 40_000,
      maxTokens: 400_000,
      rawCategories: rawCats,
      brief: {
        files: [{ path: "/repo/CLAUDE.md", type: "project", text: "Rule A\nRule B" }],
        skills: [{ name: "baocode-plugins", text: "Plugin instructions" }],
      },
      tools: ["Bash", "Read", "mcp__baocode__plugin_check"],
      chain: [
        {
          type: "user",
          uuid: "u1",
          message: { role: "user", content: [{ type: "text", text: "check status" }] },
        },
        {
          type: "assistant",
          uuid: "a1",
          message: {
            role: "assistant",
            content: [
              { type: "tool_use", id: "call_1", name: "Bash", input: { command: "ls" } },
            ],
          },
        },
        {
          type: "user",
          uuid: "u2",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call_1", content: "file1.ts\nfile2.ts" }],
          },
        },
        {
          type: "assistant",
          uuid: "a2",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Done checking." }],
          },
        },
      ],
    });

    expect(payload).not.toBeNull();
    expect(payload!.totalTokens).toBe(40_000);
    expect(payload!.maxTokens).toBe(400_000);
    expect(payload!.percentage).toBe(10);

    const categories = payload!.categories as Array<{
      name: string;
      tokens: number;
      kind: string;
    }>;
    const usedSum = categories
      .filter((c) => c.kind === "used")
      .reduce((acc, c) => acc + c.tokens, 0);
    expect(usedSum).toBe(40_000);

    const free = categories.find((c) => c.kind === "free");
    expect(free?.tokens).toBe(360_000);
    expect(categories.some((c) => c.name === "Memory files")).toBe(true);
    expect(categories.some((c) => c.name === "System tools")).toBe(true);
    expect(categories.some((c) => c.name === "MCP tools")).toBe(true);
    expect(categories.some((c) => c.name === "Skills")).toBe(true);
    expect(categories.some((c) => c.name === "Messages")).toBe(true);

    const breakdown = payload!.messageBreakdown as {
      userMessageTokens: number;
      assistantMessageTokens: number;
      toolCallTokens: number;
      toolResultTokens: number;
      toolCallsByType: Array<{ name: string; callTokens: number; resultTokens: number }>;
    };
    expect(breakdown.userMessageTokens).toBeGreaterThan(0);
    expect(breakdown.assistantMessageTokens).toBeGreaterThan(0);
    expect(breakdown.toolCallTokens).toBeGreaterThan(0);
    expect(breakdown.toolResultTokens).toBeGreaterThan(0);
    expect(breakdown.toolCallsByType[0]?.name).toBe("Bash");
  });

  test("scales mid-turn live growth onto Messages without waiting for snapshot", () => {
    const rawCats = parseUsageByCategory({
      systemPrompt: 2_000,
      tools: 20_000,
      mcp: 0,
      skills: 3_000,
      conversation: 5_000,
    });
    const payload = buildWorkBuddyContextUsage({
      used: 50_000,
      maxTokens: 400_000,
      rawCategories: rawCats,
    });
    const categories = payload!.categories as Array<{
      name: string;
      tokens: number;
      kind: string;
    }>;
    const messages = categories.find((c) => c.name === "Messages");
    expect(messages?.tokens).toBe(25_000);
    const usedSum = categories
      .filter((c) => c.kind === "used")
      .reduce((acc, c) => acc + c.tokens, 0);
    expect(usedSum).toBe(50_000);
  });
});

describe("workbuddy kernel manifest and lifecycle", () => {
  test("capabilities match package.json and open-docs action opens official URL", async () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
    );
    expect([...WORKBUDDY_CAPABILITIES]).toEqual(pkg.baocode.capabilities);
    expect(pkg.baocode.platforms).toEqual(["macos", "windows", "linux"]);
    expect(pkg.baocode.actions).toBeUndefined();
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.baocode.configSchema.bypassProxy).toBeUndefined();
    expect(pkg.baocode.configSchema.runtimeMode).toMatchObject({ type: "enum", enum: ["auto", "desktop", "cli"], default: "auto" });
    expect(pkg.baocode.configSchema.cliEdition).toMatchObject({ type: "enum", enum: ["domestic", "international"], default: "domestic" });
    expect(pkg.baocode.configSchema.cliPath).toMatchObject({ type: "string", pathKind: "file" });
    expect(pkg.baocode.configSchema.proxyMode).toMatchObject({
      type: "enum",
      enum: ["bypass-workbuddy", "system", "follow"],
      default: "bypass-workbuddy",
      enumLabels: {
        "bypass-workbuddy": { en: "Smart routing (Recommended)", zh: "智能分流（推荐）" },
        follow: { en: "Follow BaoCode", zh: "跟随 BaoCode" },
        system: { en: "Do not use BaoCode proxy", zh: "不使用 BaoCode 代理" },
      },
    });

    let openedUrl: string | null = null;
    const mockCtx = {
      config: {},
      secrets: {},
      env: {},
      locale: "zh",
      openUrl: async (url: string) => {
        openedUrl = url;
        return true;
      },
      log: () => {},
      onConfigUpdated: () => () => {},
      reportActionProgress: () => {},
      reportModelsUpdated: () => {},
      reportStatusUpdated: () => {},
    } as never;

    const res = await workbuddyKernel.runAction!(mockCtx, "open-docs", {}, new AbortController().signal);
    expect(res.ok).toBe(true);
    expect(openedUrl).toBe(WORKBUDDY_DOCS_URL);

    const bad = await workbuddyKernel.runAction!(mockCtx, "non-existent", {}, new AbortController().signal);
    expect(bad.ok).toBe(false);

    await workbuddyKernel.shutdown!();
  });
});

// This real child process only speaks JSON over stdio. The private inbox lets
// tests release replies or crashes after observing the matching request.
const CLI_FIXTURE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const root = process.env.WB_TEST_ROOT;
const scenario = process.env.WB_TEST_SCENARIO;
const pid = process.pid;
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const log = (entry) => fs.appendFileSync(path.join(root, 'events.ndjson'), JSON.stringify({pid, ...entry}) + '\n');
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const authFile = process.env.CODEBUDDY_AUTH_FILE_PATH;
const signedIn = () => !!authFile && fs.existsSync(authFile);
log({kind:'spawn', args, home: process.env.HOME, authFile, configDir: process.env.CODEBUDDY_CONFIG_DIR,
  keySlot: process.env.CODEBUDDY_API_KEY === 'test-key-one' ? 1 : process.env.CODEBUDDY_API_KEY === 'test-key-two' ? 2 : process.env.CODEBUDDY_API_KEY ? -1 : 0,
  proxy: process.env.HTTPS_PROXY ?? null, noProxy: process.env.NO_PROXY ?? null, disableProductCache: process.env.CODEBUDDY_DISABLE_PRODUCT_CACHE ?? null});

if (args.includes('--help')) {
  if (scenario === 'help-error') process.exit(1);
  if (scenario === 'context-flags' || scenario === 'panel-auth-context') {
    process.stdout.write('  --context-window <auto|default|max|tokens>\n  --autocompact <auto|tokens>\n');
  } else if (scenario === 'autocompact-only') {
    process.stdout.write('  --autocompact <tokens>\n');
  } else if (scenario === 'numeric-autocompact') {
    process.stdout.write('  --context-window <tokens>\n  --autocompact <tokens>\n');
  } else {
    process.stdout.write('  --model <model>\n');
  }
  process.exit(0);
} else if (arg('--output-format') === 'json') {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { prompt += chunk; });
  process.stdin.on('end', () => {
    log({kind:'prompt', prompt});
    if (scenario === 'aux-hang') {
      setTimeout(() => process.exit(91), 8000);
    } else if (scenario === 'aux-empty') {
      send([{ type: 'system', internal: 'opaque-private-stderr-equivalent' }]);
    } else {
      send({ type: 'result', result: 'fixture auxiliary', usage: { input_tokens: 80, output_tokens: 3, cache_read_input_tokens: 64 } });
    }
  });
} else {
  const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
  if (scenario === 'strict-mcp-cmd') rl.once('close', () => process.exit(0));
  rl.on('line', (line) => {
    const frame = JSON.parse(line);
    log({kind:'in', frame});
    if (scenario === 'manual' || scenario === 'probe-hang') return;
    if (scenario === 'panel-auth' && frame.request_id === 'probe-init') {
      send({type:'control_response', response:{request_id: frame.request_id, subtype:'success', response:{
        commands:[], currentModelId:'live-fixture',
        ...(signedIn() ? {account:{uid:'fixture-uid', nickname:'Fixture Account', token:'fixture-probe-secret'}} : {}),
      }}});
    } else if (scenario === 'panel-auth' && frame.request_id === 'probe-models') {
      send({type:'control_response', response:{request_id: frame.request_id, subtype:'success', response:{
        rawModels:signedIn() ? [{id:'live-fixture', name:'Live model', credits:'x0.5'}] : [],
      }}});
    } else if (frame.type === 'control_request' && frame.request.subtype === 'set_model' && args.includes('--context-window')) {
      send({type:'control_response', response:{request_id: frame.request_id, subtype:'success', response:{}}});
    } else if (frame.type === 'control_request' && frame.request.subtype === 'initialize') {
      if (scenario === 'expired-init' && args.includes('--resume')) {
        send({type:'control_response', response:{request_id: frame.request_id, subtype:'error', error:'Expired session'}});
      } else {
        send({type:'control_response', response:{request_id: frame.request_id, subtype:'success', response:{commands:[]}}});
      }
    }
  });
  if (scenario === 'expired-exit' && args.includes('--resume')) {
    process.stderr.write('Expired session\n', () => process.exit(12));
  }
  const inbox = path.join(root, pid + '.inbox');
  let consumed = 0;
  setInterval(() => {
    if (!fs.existsSync(inbox)) return;
    const text = fs.readFileSync(inbox, 'utf8');
    const end = text.lastIndexOf('\n') + 1;
    for (const line of text.slice(consumed, end).split('\n').filter(Boolean)) {
      const { frames, exitCode, stderr } = JSON.parse(line);
      if (stderr) process.stderr.write(stderr + '\n');
      const batch = frames.map((frame) => JSON.stringify(frame) + '\n').join('');
      process.stdout.write(batch, () => { if (exitCode !== undefined) process.exit(exitCode); });
    }
    consumed = end;
  }, 5);
  setTimeout(() => process.exit(91), 8000).unref();
}
`;

type Frame = Record<string, any>;
type Launch = {
  kind: "spawn"; pid: number; args: string[]; home?: string; authFile?: string; configDir: string; keySlot: number;
  proxy: string | null; noProxy: string | null; disableProductCache: string | null;
};
type Incoming = { kind: "in"; pid: number; frame: Frame };
type ChildEntry = Launch | Incoming | { kind: "prompt"; pid: number; prompt: string };

async function waitFor<T>(label: string, read: () => T | undefined | false, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = read();
    if (value !== undefined && value !== false) return value;
    await Bun.sleep(5);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForExit(pid: number): Promise<void> {
  await waitFor(`child ${pid} to exit`, () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      return true;
    }
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function stubCli(scenario = "auto", backend: "desktop" | "cli" = "desktop") {
  const root = makeTempDir("wb child-");
  const cliDir = join(root, "cli");
  const appPath = join(cliDir, "bin", backend === "desktop" ? "codebuddy" : "codebuddy.cjs");
  const configDir = join(root, "data");
  const pluginDataDir = join(root, "plugin-data");
  mkdirSync(join(cliDir, "bin"), { recursive: true });
  mkdirSync(join(configDir, "cache"), { recursive: true });
  writeFileSync(appPath, CLI_FIXTURE);
  writeFileSync(join(cliDir, "product.json"), JSON.stringify({ genieVersion: "5.13.2" }));
  writeFileSync(join(configDir, "cache", "acc-product-config-v3.json"), JSON.stringify({
    models: [{ id: "hy3", name: "Snapshot model", descriptionEn: "Offline", maxInputTokens: 192_000 }],
    agents: [{ name: "cli", models: ["hy3"] }],
  }));
  const nodePath = findExecutable("node", { env: process.env });
  if (!nodePath) throw new Error("Node.js is required to run the off-line WorkBuddy process fixtures");
  const statuses: PluginStatusPanel[] = [];
  const models: ModelListResult[] = [];
  const progress: Array<{ actionId: string; value: number | null }> = [];
  const logs: string[] = [];
  const opened: string[] = [];
  const secrets = new Map<string, string>();
  const inputs: string[] = [];
  const accounts: Frame[] = [];
  const quotas: Frame[] = [];
  let configChanged: (() => void) | undefined;
  const host = {
    config: (backend === "desktop"
      ? { appPath, configDir, nodePath, autoCheckin: false }
      : { runtimeMode: "cli", appPath: join(root, "absent-desktop"), cliPath: appPath, configDir, nodePath, autoCheckin: false }) as Record<string, unknown>,
    onConfigUpdated: (cb: () => void) => { configChanged = cb; return () => { configChanged = undefined; }; },
    getSecret: async (name: string) => secrets.get(name) ?? null,
    setSecret: async (name: string, value: string) => { secrets.set(name, value); },
    deleteSecret: async (name: string) => { secrets.delete(name); },
    promptInput: async () => inputs.shift() ?? null,
    reportAccountsUpdated: (value: Frame) => { accounts.push(value); },
    reportQuotaUpdated: (value: Frame) => { quotas.push(value); },
    env: {
      WB_TEST_ROOT: root,
      WB_TEST_SCENARIO: scenario,
      LOCALAPPDATA: root,
      ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    } as Record<string, string | undefined>,
    proxyEnv: undefined as Record<string, string | undefined> | undefined,
    locale: "en",
    pluginDataDir,
    log: (_level: string, message: string) => { logs.push(message); },
    openUrl: async (url: string) => { opened.push(url); return true; },
    reportActionProgress: (actionId: string, value: number | null) => { progress.push({ actionId, value }); },
    reportModelsUpdated: (result: ModelListResult) => { models.push(result); },
    reportStatusUpdated: (status: PluginStatusPanel) => { statuses.push(status); },
    readStoreChain: async (): Promise<{ chain: Frame[]; extras: Frame[]; leaf?: string }> => ({ chain: [], extras: [] }),
    storeNote: (_instance: string, _note: Frame, _op?: string) => {},
  };
  const hostContext = host as unknown as KernelHostContext;
  const stream: Frame[] = [];
  const notes: Frame[] = [];
  host.storeNote = (_, note) => { notes.push(note); };
  const events = (): ChildEntry[] => {
    const file = join(root, "events.ndjson");
    if (!existsSync(file)) return [];
    const text = readFileSync(file, "utf8");
    return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const launches = () => events().filter((e): e is Launch => e.kind === "spawn");
  testLaunches.add(launches);
  const incoming = (predicate: (frame: Frame) => boolean, pid?: number) =>
    waitFor("matching CLI request", () => events().find((e): e is Incoming =>
      e.kind === "in" && (pid === undefined || e.pid === pid) && predicate(e.frame)));
  const deliver = (pid: number, frames: Frame[], exitCode?: number, stderr?: string) => {
    appendFileSync(join(root, `${pid}.inbox`), JSON.stringify({ frames, exitCode, stderr }) + "\n");
  };
  const reply = (request: Incoming, response: Frame = {}, error?: string) => {
    deliver(request.pid, [{ type: "control_response", response: {
      request_id: request.frame.request_id,
      ...(error ? { subtype: "error", error } : { subtype: "success", response }),
    } }]);
  };
  const sessionContext = (overrides: Partial<KernelSessionContext> = {}) => ({
    // A Windows process can still lock its working directory briefly after exit.
    host: hostContext, cwd: tmpdir(), instanceId: "test-session", sessionId: "bao-session", model: "hy3",
    emitStream: (frame: Frame) => stream.push(frame),
    ...overrides,
  }) as KernelSessionContext;
  const openSession = (overrides: Partial<KernelSessionContext> = {}) => {
    const session = new WorkBuddySession(sessionContext(overrides), {
      getCachedCommands: () => [],
      getCachedModels: () => [{ id: "hy3", label: "Hy3", isCustom: false, supportedEfforts: [], contextWindow: 192_000 }],
      getDefaultModel: () => "hy3",
    });
    testSessions.add(session);
    return session;
  };
  const action = (id: string) => workbuddyKernel.runAction!(hostContext, id, {}, new AbortController().signal);
  return { root, host, hostContext, pluginDataDir, configDir, stream, notes, statuses, models, progress, logs, opened, events, launches,
    incoming, deliver, reply, openSession, sessionContext, action, inputs, accounts, quotas, secrets, update: () => configChanged?.() };
}

function userFrame(uuid: string, extra: Frame = {}): Frame {
  return { type: "user", uuid, message: { role: "user", content: [{ type: "text", text: uuid }] }, ...extra };
}

function control(subtype: string): (frame: Frame) => boolean {
  return (frame) => frame.type === "control_request" && frame.request.subtype === subtype;
}

function promptIs(text: string): (frame: Frame) => boolean {
  return (frame) => frame.type === "user" && frame.message.content.some((c: Frame) => c.text === text);
}

function resultFrame(result: string, extra: Frame = {}): Frame {
  return { type: "result", subtype: "success", is_error: false, result, ...extra };
}

function resultAt(stream: Frame[], index = 0) {
  return waitFor(`result ${index + 1}`, () => stream.filter((frame) => frame.type === "result")[index]);
}

describe("WorkBuddy model probes using a local CLI fixture", () => {
  test.each(["initialize", "get_available_models"])("fails fast on a lone %s error and keeps the snapshot", async (subtype) => {
    const cli = stubCli("probe-hang", "cli");
    const paths = resolveWorkBuddyPaths(cli.hostContext);
    const controller = new AbortController();
    let observed: Awaited<ReturnType<typeof probeWorkBuddyCli>> | undefined;
    const probe = probeWorkBuddyCli(cli.hostContext, paths, 15_000, controller.signal).then((result) => { observed = result; });
    try {
      const request = await cli.incoming(control(subtype));
      cli.reply(request, {}, "Fixture probe denied");
      // The child does not exit on its own or answer the other control request.
      expect(await waitFor("fast probe failure", () => observed)).toMatchObject({
        succeeded: false,
        commands: [],
        models: [{ id: "hy3", label: "Snapshot model", description: "Offline" }],
      });
      await waitForExit(request.pid);
    } finally {
      controller.abort();
      await probe;
    }
  });

  test("keeps snapshot models after timeout, spawn failure, and an active abort", async () => {
    const cli = stubCli("probe-hang");
    const paths = resolveWorkBuddyPaths(cli.hostContext);
    const checkFallback = (result: Awaited<ReturnType<typeof probeWorkBuddyCli>>) => {
      expect(result.succeeded).toBe(false);
      expect(result.models).toMatchObject([{ id: "hy3", label: "Snapshot model", description: "Offline" }]);
      expect(result.commands).toEqual([]);
    };
    checkFallback(await probeWorkBuddyCli(cli.hostContext, paths, 350));
    const timeoutPid = cli.launches()[0]!.pid;
    await waitForExit(timeoutPid);

    checkFallback(await probeWorkBuddyCli(cli.hostContext, { ...paths, nodePath: join(cli.root, "missing-node.exe") }, 1_500));
    const controller = new AbortController();
    const probe = probeWorkBuddyCli(cli.hostContext, paths, 15_000, controller.signal);
    const { pid } = await waitFor("second probe launch", () => cli.launches()[1]);
    await cli.incoming(control("get_available_models"), pid);
    controller.abort();
    checkFallback(await probe);
    await waitForExit(pid);
    checkFallback(await probeWorkBuddyCli(cli.hostContext, paths, 15_000, controller.signal));
    expect(cli.launches()).toHaveLength(2);
  });

  test("disables stale product cache on probe and keeps fresher desktop snapshots when unauthenticated", async () => {
    const cli = stubCli("manual");
    const paths = resolveWorkBuddyPaths(cli.hostContext);
    // Bundled static product.json only lists legacy models.
    writeFileSync(
      join(paths.cliDir!, "product.json"),
      JSON.stringify({
        agents: [{ name: "cli", models: ["auto", "legacy-static"] }],
        models: [
          { id: "auto", name: "Auto" },
          { id: "legacy-static", name: "Legacy Static" },
        ],
      }),
    );
    // Fresher Desktop product snapshot lists the latest models.
    const snapDir = join(paths.configDir, "product-snapshots");
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(
      join(snapDir, "acc-product-config-v3-latest.json"),
      JSON.stringify({
        agents: [{ name: "cli", models: ["fast-model", "hy4flash-exp", "glm-5.4"] }],
        models: [
          { id: "fast-model", name: "Fast" },
          { id: "hy4flash-exp", name: "Hy4.1 flash", credits: "x0.00" },
          { id: "glm-5.4", name: "GLM-5.4" },
        ],
      }),
    );

    // 1. Unauthenticated probe returning only bundled static models preserves desktop snapshot.
    const unauthProbe = probeWorkBuddyCli(cli.hostContext, paths, 10_000);
    const init1 = await cli.incoming(control("initialize"));
    const models1 = await cli.incoming(control("get_available_models"), init1.pid);
    expect(cli.launches()[0]!.disableProductCache).toBe("1");
    cli.reply(init1, { account: {}, commands: [] });
    cli.reply(models1, { rawModels: [{ id: "auto", name: "Auto" }, { id: "legacy-static", name: "Legacy Static" }] });
    const unauthResult = await unauthProbe;
    expect(unauthResult.succeeded).toBe(true);
    expect(unauthResult.signedIn).toBe(false);
    expect(unauthResult.models.map((m) => m.id)).toEqual(["fast-model", "hy4flash-exp", "glm-5.4"]);
    await waitForExit(init1.pid);

    // 2. Authenticated probe trusts the live CLI model list directly.
    const authProbe = probeWorkBuddyCli(cli.hostContext, paths, 10_000);
    const { pid: pid2 } = await waitFor("second probe launch", () => cli.launches()[1]);
    const init2 = await cli.incoming(control("initialize"), pid2);
    const models2 = await cli.incoming(control("get_available_models"), pid2);
    cli.reply(init2, { account: { uid: "u-live", nickname: "LiveUser", type: "personal" }, commands: [] });
    cli.reply(models2, { rawModels: [{ id: "live-model", name: "Live Model" }] });
    const authResult = await authProbe;
    expect(authResult.succeeded).toBe(true);
    expect(authResult.signedIn).toBe(true);
    expect(authResult.models.map((m) => m.id)).toEqual(["live-model"]);
    await waitForExit(pid2);
  });
});

const fixtureAuthUrl = "https://auth.example.test/sign-in?state=fixture";
const fixtureAuthUser = { userId: "fixture-user-123", userNickname: "Fixture Account", token: "fixture-auth-secret" };

async function beginLogin(cli: ReturnType<typeof stubCli>) {
  const methods = await cli.incoming(control("get_auth_methods"));
  cli.reply(methods, { authMethods: [{ id: "wechat" }] });
  const auth = await cli.incoming(control("authenticate"), methods.pid);
  expect(auth.frame.request).toMatchObject({ subtype: "authenticate", methodId: "wechat" });
  return auth;
}

function authUrlCallback(id: string, url: string): Frame {
  return { type: "control_request", request_id: id, request: { subtype: "auth_url_callback", authState: { authUrl: url } } };
}

async function finishLogin(cli: ReturnType<typeof stubCli>, auth: Incoming) {
  expect(cli.opened).toEqual([]);
  cli.deliver(auth.pid, [authUrlCallback("url-callback", fixtureAuthUrl), authUrlCallback("repeat-url", fixtureAuthUrl)]);
  for (const id of ["url-callback", "repeat-url", "result-callback"]) {
    if (id === "result-callback") {
      cli.deliver(auth.pid, [{ type: "control_request", request_id: id, request: { subtype: "auth_result_callback", success: true } }]);
    }
    const ack = await cli.incoming((frame) => frame.type === "control_response" && frame.response.request_id === id, auth.pid);
    expect(ack.frame.response).toMatchObject({ subtype: "success", response: {} });
  }
  expect(cli.opened).toEqual([fixtureAuthUrl]);
  const authFile = cli.launches().find(launch => launch.pid === auth.pid)?.authFile;
  if (authFile) {
    expect(resolve(authFile).startsWith(join(cli.pluginDataDir, "profiles"))).toBe(true);
    writeFileSync(authFile, JSON.stringify({
      account: { uid: fixtureAuthUser.userId, nickname: fixtureAuthUser.userNickname },
      auth: { accessToken: fixtureAuthUser.token, refreshToken: "fixture-refresh-secret" },
    }));
  }
  cli.reply(auth, { success: true, userinfo: fixtureAuthUser });
}

describe("WorkBuddy browser account actions using a local CLI fixture", () => {
  test.each(["desktop", "cli"] as const)("completes %s browser sign-in once and returns only the safe account label", async (backend) => {
    const cli = stubCli("manual", backend);
    const paths = resolveWorkBuddyPaths(cli.hostContext);
    const abort = new AbortController();
    const pending = authenticateWorkBuddyCli(cli.hostContext, paths, abort.signal);
    try {
      const auth = await beginLogin(cli);
      expect(cli.launches()[0]?.args).toContain("--no-session-persistence");
      await finishLogin(cli, auth);
      const result = await pending;
      expect(result).toMatchObject({ ok: true, accountLabel: "Fixture Account" });
      expect(JSON.stringify([result, cli.logs, cli.progress])).not.toContain(fixtureAuthUser.token);
      await waitForExit(auth.pid);
    } finally {
      abort.abort();
      await pending;
    }
  });

  test.each(["file:///private/credentials", "javascript:alert(1)"])("rejects an unsafe browser URL: %s", async (url) => {
    const cli = stubCli("manual", "cli");
    const abort = new AbortController();
    const pending = authenticateWorkBuddyCli(cli.hostContext, resolveWorkBuddyPaths(cli.hostContext), abort.signal);
    try {
      const { pid } = await beginLogin(cli);
      cli.deliver(pid, [authUrlCallback("invalid-url", url)]);
      expect(await pending).toMatchObject({ ok: false, message: { en: expect.stringMatching(/invalid sign-in link/i) } });
      expect(cli.opened).toEqual([]);
      await waitForExit(pid);
    } finally {
      abort.abort();
      await pending;
    }
  });

  test("reports a browser open failure even when the CLI returns success", async () => {
    const cli = stubCli("manual");
    cli.host.openUrl = async (url) => { cli.opened.push(url); return false; };
    const abort = new AbortController();
    const pending = authenticateWorkBuddyCli(cli.hostContext, resolveWorkBuddyPaths(cli.hostContext), abort.signal);
    try {
      const auth = await beginLogin(cli);
      cli.deliver(auth.pid, [authUrlCallback("failed-browser", fixtureAuthUrl), {
        type: "control_response", response: { request_id: auth.frame.request_id, subtype: "success", response: { success: true, userinfo: fixtureAuthUser } },
      }]);
      expect(await pending).toMatchObject({ ok: false, message: { en: expect.stringMatching(/could not open the browser/i) } });
      expect(cli.opened).toEqual([fixtureAuthUrl]);
      await waitForExit(auth.pid);
    } finally {
      abort.abort();
      await pending;
    }
  });

  test("aborts an in-progress browser sign-in and terminates its child", async () => {
    const cli = stubCli("manual", "cli");
    const abort = new AbortController();
    const pending = workbuddyKernel.runAction!(cli.hostContext, "sign-in", {}, abort.signal);
    try {
      const { pid } = await beginLogin(cli);
      cli.deliver(pid, [authUrlCallback("opened-before-abort", fixtureAuthUrl)]);
      await waitFor("browser open before cancellation", () => cli.opened[0]);
      abort.abort();
      expect(await pending).toMatchObject({ ok: false, message: { en: expect.stringMatching(/cancelled/i) } });
      await waitForExit(pid);
      expect(cli.progress.at(-1)).toEqual({ actionId: "sign-in", value: 1 });
      expect(cli.statuses).toEqual([]);
      expect(await authenticateWorkBuddyCli(cli.hostContext, resolveWorkBuddyPaths(cli.hostContext), abort.signal)).toMatchObject({ ok: false });
      expect(cli.launches()).toHaveLength(1);
    } finally {
      abort.abort();
      await pending;
    }
  });

  test("runs logout over stream-json and exits without opening a browser", async () => {
    const cli = stubCli("manual", "cli");
    const abort = new AbortController();
    const pending = logoutWorkBuddyCli(cli.hostContext, resolveWorkBuddyPaths(cli.hostContext), abort.signal);
    try {
      const logout = await cli.incoming(control("logout"));
      cli.reply(logout, { success: true, token: "fixture-logout-secret" });
      const result = await pending;
      expect(result).toMatchObject({ ok: true, message: { en: "Signed out." } });
      expect(JSON.stringify(result)).not.toContain("fixture-logout-secret");
      expect(cli.opened).toEqual([]);
      expect(cli.events().filter((event) => event.kind === "in")).toHaveLength(1);
      await waitForExit(logout.pid);
    } finally {
      abort.abort();
      await pending;
    }
  });

  test("rechecks the signed-in profile's offers on cached model and status reads without another probe", async () => {
    const cli = stubCli("panel-auth", "cli");
    const ctx = cli.hostContext;
    const pending = cli.action("sign-in");
    const auth = await beginLogin(cli);
    await finishLogin(cli, auth);
    expect((await pending).ok).toBe(true);
    await waitFor("profile model", () => cli.models.find(list => list.models.some(m => m.id === "live-fixture")));
    const profile = cli.launches().find(l => l.pid === auth.pid)!;
    const storage = join(profile.configDir, "local_storage");
    mkdirSync(storage, { recursive: true });
    const file = join(storage, "entry_current.info");
    const now = Date.now();
    const end = Math.floor(now / 1000) * 1000 + 30_000;
    const entry = offerEntry(now - 10_000, fixtureAuthUser.userId, "live-fixture", now - 60_000, end);
    const label = async () => (await workbuddyKernel.getModels!(ctx)).models[0]?.label;
    const panel = async () => (await workbuddyKernel.getStatus!(ctx)).cards.find(c => c.id === "credits")?.rows;
    cli.host.locale = "zh";
    expect((await cli.action("toggle-credits")).ok).toBe(true);
    const launches = cli.launches().length;
    writeFileSync(file, JSON.stringify([{ ...entry, userId: "wrong" }]));
    expect(await label()).toBe("Live model · 0.5x");
    writeFileSync(file, JSON.stringify([entry]));
    expect(await label()).toBe("Live model · 限时免费");
    expect(JSON.stringify(await panel())).toContain("限时免费");
    const clock = spyOn(Date, "now").mockReturnValue(end);
    try {
      expect(await label()).toBe("Live model · 0.5x");
      expect(await panel()).toContainEqual({ label: "Live model", value: "0.5x" });
      expect(cli.launches()).toHaveLength(launches);
    } finally {
      clock.mockRestore();
    }
    cli.host.config.cliEdition = "international";
    expect(await panel()).toBeUndefined();
    cli.host.config.cliEdition = "domestic";
    writeFileSync(profile.authFile + ".logged-out", "");
    expect(await panel()).toBeUndefined();
    expect(JSON.stringify([cli.logs, cli.models, cli.statuses])).not.toMatch(/private-hover-text|fixture-user-123/);
  });

  test("panel sign-in and sign-out refresh models, account state, and idle session processes", async () => {
    const cli = stubCli("panel-auth", "cli");
    const session = await workbuddyKernel.createSession!(cli.sessionContext());
    const firstProbe = await cli.incoming(control("get_available_models"));
    await waitForExit(firstProbe.pid);
    session.rawMessage!(userFrame("before-sign-in"));
    const old = await cli.incoming(promptIs("before-sign-in"));
    cli.deliver(old.pid, [resultFrame("idle before sign-in")]);
    await resultAt(cli.stream);

    const abort = new AbortController();
    try {
      const signIn = workbuddyKernel.runAction!(cli.hostContext, "sign-in", {}, abort.signal);
      const auth = await beginLogin(cli);
      await finishLogin(cli, auth);
      const isolated = cli.launches().find(l => l.pid === auth.pid)!;
      expect(isolated.keySlot).toBe(0);
      expect(isolated.home).not.toBe(cli.launches().find(l => l.pid === old.pid)?.home);
      expect(await signIn).toMatchObject({ ok: true, refreshStatus: true, refreshModels: true });
      await waitForExit(old.pid);
      const live = await waitFor("live models after sign-in", () => cli.models.find((list) => list.models.some((m) => m.id === "live-fixture")));
      expect(live.models.map((m) => m.id)).toEqual(["live-fixture"]);
      expect(await workbuddyKernel.getStatus!(cli.hostContext)).toMatchObject({ setupStage: "ready", account: "Fixture Account" });
      expect(cli.statuses.at(-1)?.cards[0]?.actions?.map((a) => a.id)).toEqual(["sign-in", "add-api-key", "refresh-models", "sign-out"]);
      expect(cli.accounts.at(-1)?.accounts).toMatchObject([{ label: "Fixture Account", status: "ready" }]);
      expect(JSON.stringify([cli.models, cli.statuses, cli.logs])).not.toMatch(/fixture-(?:auth|probe)-secret/);

      session.rawMessage!(userFrame("before-sign-out"));
      const next = await cli.incoming(promptIs("before-sign-out"));
      expect(next.pid).not.toBe(old.pid);
      cli.deliver(next.pid, [resultFrame("idle before sign-out")]);
      await resultAt(cli.stream, 1);
      const previousPids = new Set(cli.launches().map(({ pid }) => pid));
      const signOut = workbuddyKernel.runAction!(cli.hostContext, "sign-out", {}, abort.signal);
      const logout = await cli.incoming(control("logout"));
      expect(cli.launches().find(l => l.pid === next.pid)?.authFile).toBe(isolated.authFile);
      expect(cli.launches().find(l => l.pid === logout.pid)?.authFile).toBe(isolated.authFile);
      cli.reply(logout, { success: true });
      expect(await signOut).toMatchObject({ ok: true, refreshStatus: true, refreshModels: true });
      await waitForExit(next.pid);
      await waitForExit(logout.pid);
      const lastProbe = await waitFor("model refresh after sign-out", () => cli.events().find((event) =>
        event.kind === "in" && !previousPids.has(event.pid) && control("get_available_models")(event.frame)));
      await waitForExit(lastProbe.pid);
      expect(await workbuddyKernel.getStatus!(cli.hostContext)).toMatchObject({ setupStage: "needsSignIn", account: null });
      expect(cli.models.at(-1)?.models.map((m) => m.id)).toEqual(["hy3"]);
      expect(cli.statuses.at(-1)?.cards[0]?.actions?.map((a) => a.id)).toEqual(["sign-in", "add-api-key", "refresh-models"]);
      expect(existsSync(isolated.home!)).toBe(false);
      expect(cli.accounts.at(-1)?.accounts).toEqual([]);
      expect(cli.progress.filter(({ value }) => value === 1)).toEqual([{ actionId: "sign-in", value: 1 }, { actionId: "sign-out", value: 1 }]);
      expect(cli.opened).toEqual([fixtureAuthUrl]);
    } finally {
      abort.abort();
    }
  }, 15_000);
});

describe("WorkBuddy managed account integration", () => {
  test.each(["desktop", "cli"] as const)("%s pins simultaneous sessions without advancing rotation on probes or auxiliary work", async (backend) => {
    const cli = stubCli("panel-auth", backend);
    const ctx = cli.hostContext;
    const api = workbuddyKernel.accounts!;
    cli.host.env.CODEBUDDY_API_KEY = "ignored-host-key";
    cli.host.env.CODEBUDDY_AUTH_FILE_PATH = join(cli.root, "external.info");
    writeFileSync(cli.host.env.CODEBUDDY_AUTH_FILE_PATH, JSON.stringify({ account: { uid: "external" }, auth: { accessToken: "external" } }));
    await workbuddyKernel.initialize!(ctx);
    expect((await workbuddyKernel.checkHealth!(ctx)).status).toBe("failed");
    expect((await workbuddyKernel.getStatus!(ctx)).account).toBeNull();
    cli.inputs.push("test-key-one", "test-key-two");
    for (const _ of [1, 2]) expect((await cli.action("add-api-key")).ok).toBe(true);
    const [a, b] = (await api.list(ctx)).accounts;
    expect(a!.id).not.toBe(b!.id);
    expect((await api.setBalance!(ctx, "round-robin")).ok).toBe(true);
    expect((await workbuddyKernel.checkHealth!(ctx)).status).toBe("ready");
    const choose = (sessionId: string) => api.selectAccount!(ctx, { sessionId, strategy: "round-robin" });
    expect(await choose("one")).toMatchObject({ accountId: a!.id });
    const first = await workbuddyKernel.createSession!(cli.sessionContext({ instanceId: "a", sessionId: "one", accountId: a!.id }));
    await workbuddyKernel.getModels!(ctx, { refresh: true });
    expect(await workbuddyKernel.auxiliaryPrompt!(ctx, { prompt: "title" }, new AbortController().signal)).toMatchObject({ text: "fixture auxiliary" });
    expect(cli.launches().find(l => l.args.includes("json"))?.keySlot).toBe(2);
    expect(await choose("two")).toMatchObject({ accountId: b!.id });
    const second = await workbuddyKernel.createSession!(cli.sessionContext({ instanceId: "b", sessionId: "two", accountId: b!.id }));
    first.rawMessage!(userFrame("first-private"));
    second.rawMessage!(userFrame("second-private"));
    const [one, two] = await Promise.all([cli.incoming(promptIs("first-private")), cli.incoming(promptIs("second-private"))]);
    const launch = (pid: number) => cli.launches().find(l => l.pid === pid)!;
    expect(launch(one.pid)).toMatchObject({ home: join(cli.pluginDataDir, "profiles", backend, a!.id), keySlot: 1, disableProductCache: null });
    expect(launch(two.pid)).toMatchObject({ home: join(cli.pluginDataDir, "profiles", backend, b!.id), keySlot: 2, disableProductCache: null });
    expect(launch(one.pid).authFile).not.toBe(launch(two.pid).authFile);
    expect(cli.launches().every(l => l.keySlot !== -1 && l.authFile !== cli.host.env.CODEBUDDY_AUTH_FILE_PATH)).toBe(true);
    expect((await api.remove!(ctx, a!.id, new AbortController().signal)).ok).toBe(false);
    expect((await cli.action("checkin")).ok).toBe(false);
    cli.deliver(one.pid, [resultFrame("one")]);
    cli.deliver(two.pid, [resultFrame("two")]);
    await resultAt(cli.stream, 1);
    expect((await api.remove!(ctx, a!.id, new AbortController().signal)).ok).toBe(true);
    expect(cli.secrets.size).toBe(1);
    first.rawMessage!(userFrame("removed-account"));
    expect(await resultAt(cli.stream, 2)).toMatchObject({ is_error: true });
    expect(cli.events().some(e => e.kind === "in" && promptIs("removed-account")(e.frame))).toBe(false);
    expect((await api.setEnabled!(ctx, b!.id, false)).ok).toBe(true);
    await expect(workbuddyKernel.createSession!(cli.sessionContext())).rejects.toThrow(/No available/);
    await expect(workbuddyKernel.auxiliaryPrompt!(ctx, { prompt: "no account" }, new AbortController().signal)).rejects.toThrow(/No available/);
    expect(JSON.stringify([cli.models, cli.logs, cli.stream, cli.statuses, cli.accounts, cli.quotas, cli.events()])).not.toMatch(/test-key-|ignored-host-key/);
    expect(JSON.parse(readFileSync(cli.host.env.CODEBUDDY_AUTH_FILE_PATH, "utf8")).account.uid).toBe("external");
  }, 20_000);

  test("a runtime change rejects desktop bindings and never imports account state into the CLI", async () => {
    const cli = stubCli("panel-auth");
    const ctx = cli.hostContext;
    await workbuddyKernel.initialize!(ctx);
    cli.inputs.push("test-key-one");
    expect((await cli.action("add-api-key")).ok).toBe(true);
    const accountId = cli.accounts.at(-1)!.activeAccountId;
    const standalone = join(cli.root, "standalone.cjs");
    writeFileSync(standalone, CLI_FIXTURE);
    Object.assign(cli.host.config, { runtimeMode: "cli", cliPath: standalone });
    cli.update();
    expect(cli.accounts.at(-1)!.accounts).toEqual([]);
    expect(cli.quotas.at(-1)!.groups).toEqual([]);
    expect((await workbuddyKernel.getStatus!(ctx)).setupStage).toBe("needsSignIn");
    await expect(workbuddyKernel.createSession!(cli.sessionContext({ accountId }))).rejects.toThrow(/unavailable/);
    await workbuddyKernel.getModels!(ctx);
    expect(cli.launches().at(-1)).toMatchObject({ home: join(cli.pluginDataDir, "profiles", "cli", "anonymous"), keySlot: 0 });
    cli.host.config.runtimeMode = "desktop";
    cli.update();
    expect(cli.accounts.at(-1)!.activeAccountId).toBe(accountId);
  }, 10_000);

  test("read-only Credits, model rates and competing automatic and manual check-ins use only the selected browser profile", async () => {
    const cli = stubCli("panel-auth");
    const ctx = cli.hostContext;
    // Route billing through the explicit loopback dummy proxy so both pre- and post-5576664
    // billing implementations hit the fetch stub while guarding https.request against any direct call.
    cli.host.config.proxyMode = "follow";
    cli.host.proxyEnv = { HTTPS_PROXY: "http://127.0.0.1:9" };
    const endpoints: string[] = [];
    const directCalls: string[] = [];
    const gate = deferred<void>();
    let wait = false;
    let checked = false;
    const httpsSpy = spyOn(https, "request").mockImplementation((..._args: unknown[]) => {
      directCalls.push("https.request");
      throw new Error("unexpected direct https.request");
    });
    const stub = spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      const endpoint = new URL(String(url)).pathname.split("/").at(-1)!;
      endpoints.push(endpoint);
      const headers = new Headers(options?.headers);
      if (headers.get("authorization") !== `Bearer ${fixtureAuthUser.token}` || headers.get("x-user-id") !== fixtureAuthUser.userId) throw new Error("wrong account");
      if (endpoint === "checkin-activity-status") {
        if (wait) await gate.promise;
        return Response.json({ code: 0, data: { active: true, today_checked_in: checked } });
      }
      if (endpoint === "daily-checkin") {
        checked = true;
        return Response.json({ code: 0, data: { credit: 5, streak_days: 3 } });
      }
      if (endpoint !== "get-user-resource") throw new Error("unexpected request");
      const Accounts = [{ PackageName: "Test pack", CapacitySize: 100, CapacityRemain: checked ? 65 : 60 }];
      return Response.json({ code: 0, data: { Response: { Data: { Accounts } } } });
    });
    try {
      await workbuddyKernel.initialize!(ctx);
      const pending = cli.action("sign-in");
      const auth = await beginLogin(cli);
      await finishLogin(cli, auth);
      expect((await pending).ok).toBe(true);
      const accountId = cli.accounts.at(-1)!.activeAccountId;
      const authFile = cli.launches().find(l => l.pid === auth.pid)!.authFile!;
      const before = readFileSync(authFile, "utf8");
      await waitFor("live model rates", () => cli.models.find(list => list.models.some(m => m.id === "live-fixture")));
      expect(endpoints).toEqual([]);
      expect((await cli.action("refresh-credits")).ok).toBe(true);
      expect(endpoints.sort()).toEqual(["checkin-activity-status", "get-user-resource"]);
      expect((await workbuddyKernel.getQuota!(ctx)).groups[0].buckets[0].remainingFraction).toBe(0.6);
      const card = (id: string) => cli.statuses.at(-1)!.cards.find(c => c.id === id)!;
      expect(card("credits").quotaGroups).toHaveLength(1);
      expect(card("checkin").actions?.map(a => a.id)).toEqual([`checkin:${accountId}`]);
      expect((await cli.action("toggle-credits")).ok).toBe(true);
      expect(card("credits").quotaGroups).toHaveLength(2);
      expect(cli.accounts.at(-1)!.accounts[0].quotaGroups).toHaveLength(2);
      expect(JSON.stringify(card("credits"))).toContain("0.5x");
      const expandedCredits = card("credits");
      const accountUpdates = cli.accounts.length;
      for (let i = 0; i < 2; i++) {
        expect((await cli.action("toggle-updates")).ok).toBe(true);
        expect(card("credits")).toEqual(expandedCredits);
        expect(cli.accounts).toHaveLength(accountUpdates);
      }
      expect(endpoints).toHaveLength(2);
      wait = true;
      delete cli.host.config.autoCheckin;
      cli.update();
      await waitFor("automatic check before submit", () => endpoints.length === 3);
      const single = cli.action(`checkin:${accountId}`);
      const all = cli.action("checkin");
      gate.resolve();
      expect((await Promise.all([single, all])).every(result => result.ok)).toBe(true);
      expect(endpoints.slice(2)).toEqual(["checkin-activity-status", "daily-checkin", "get-user-resource"]);
      expect(card("checkin").actions).toHaveLength(0);
      expect(cli.quotas.at(-1)!.groups[0].buckets[0].remainingFraction).toBe(0.65);
      expect((await cli.action("checkin")).ok).toBe(true);
      expect((await workbuddyKernel.accounts!.setEnabled!(ctx, accountId, false)).ok).toBe(true);
      expect((await cli.action(`checkin:${accountId}`)).ok).toBe(false);
      expect(card("checkin")).toBeUndefined();
      expect(endpoints).toHaveLength(5);
      expect(directCalls).toEqual([]);
      expect(readFileSync(authFile, "utf8")).toBe(before);
      expect(JSON.stringify([cli.quotas, cli.accounts, cli.statuses, cli.logs])).not.toMatch(/fixture-.*-secret/);
    } finally {
      gate.resolve();
      await workbuddyKernel.shutdown!();
      stub.mockRestore();
      httpsSpy.mockRestore();
    }
  }, 15_000);

  test("native custom-model actions synchronize existing private copies and preserve official models", async () => {
    const cli = stubCli("panel-auth", "cli");
    const ctx = cli.hostContext;
    await workbuddyKernel.initialize!(ctx);
    await workbuddyKernel.getModels!(ctx);
    cli.inputs.push("test-key-one", "test-key-two");
    for (const _ of [1, 2]) {
      expect((await cli.action("add-api-key")).ok).toBe(true);
      await workbuddyKernel.getModels!(ctx);
    }
    const privateDirs = new Set(cli.launches().map(l => l.configDir));
    expect(privateDirs.size).toBe(3);
    cli.inputs.push("fixture-local", "https://provider.example.test/v1", "fixture-model-secret");
    expect((await cli.action("byok-add")).ok).toBe(true);
    const ids = () => cli.models.at(-1)!.models.map(m => m.id);
    expect(ids()).toEqual(["custom-local:fixture-local", "hy3"]);
    for (const dir of [...privateDirs, cli.configDir]) {
      const raw = readFileSync(join(dir, "models.json"), "utf8");
      expect(raw).not.toMatch(/availableModels|test-key-/);
      expect(readCustomModels(dir).map(m => m.id)).toEqual(["custom-local:fixture-local"]);
    }
    expect(JSON.stringify([cli.models, cli.accounts, cli.logs, cli.statuses])).not.toContain("fixture-model-secret");
    cli.inputs.push("fixture-local");
    expect((await cli.action("byok-remove:fixture-local")).ok).toBe(true);
    for (const dir of privateDirs) expect(existsSync(join(dir, "models.json"))).toBe(false);
    expect(ids()).toEqual(["hy3"]);
  }, 15_000);
});

describe("WorkBuddySession stream-json state machine", () => {
  test("rewinds a queued target and its successors without interrupting the running turn", async () => {
    const cli = stubCli();
    const session = cli.openSession();
    session.rawMessage(userFrame("running"));
    const { pid } = await cli.incoming(promptIs("running"));
    session.rawMessage(userFrame("keep"));
    session.rawMessage(userFrame("cut"));
    session.rawMessage(userFrame("cut-after"));
    expect(await session.rawControl("rewind_conversation", {
      target_message_uuid: "running", interrupt_if_running: false,
    })).toEqual({ rewound: false, error: "Turn is running" });
    expect(await session.rawControl("rewind_conversation", {
      target_message_uuid: "cut", user_message_id: "keep",
    })).toEqual({ rewound: true });
    expect(cli.stream.filter((e) => e.type === "command_lifecycle" && e.state === "cancelled").map((e) => e.command_uuid)).toEqual(["cut", "cut-after"]);
    cli.deliver(pid, [resultFrame("running completed", { session_id: "current-remote" })]);
    expect((await resultAt(cli.stream)).result).toBe("running completed");
    await cli.incoming(promptIs("keep"), pid);
    cli.deliver(pid, [resultFrame("queued completed")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("queued completed");
    expect(cli.notes.filter((n) => n.type === "user").map((n) => n.uuid)).toEqual(["running", "keep"]);
    expect(cli.notes.some((note) => note.op === "rewindTo")).toBe(false);
  });

  test("an unknown rewind target leaves an active turn and its queued successor intact", async () => {
    const cli = stubCli();
    const session = cli.openSession();
    session.rawMessage(userFrame("running"));
    const { pid } = await cli.incoming(promptIs("running"));
    session.rawMessage(userFrame("queued"));
    let decided: Record<string, unknown> | undefined;
    void session.rawControl("rewind_conversation", { target_message_uuid: "missing" }).then((r) => { decided = r; });
    const outcome = await waitFor("unknown rewind rejection without interrupting the child", () => {
      const interrupt = cli.events().find((e): e is Incoming => e.kind === "in" && control("interrupt")(e.frame));
      if (interrupt) {
        cli.reply(interrupt);
        cli.deliver(pid, [resultFrame("cancelled")]);
        return "interrupted";
      }
      return decided;
    });
    expect(outcome).toEqual({ rewound: false, error: "Rewind target not found" });
    cli.deliver(pid, [resultFrame("still running")]);
    expect((await resultAt(cli.stream)).result).toBe("still running");
    await cli.incoming(promptIs("queued"), pid);
    cli.deliver(pid, [resultFrame("still queued")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("still queued");
    expect(cli.notes.some((note) => note.op === "rewindTo")).toBe(false);
  });

  test("gates the queue while interrupting and truncating history, then starts fresh", async () => {
    const cli = stubCli();
    const session = cli.openSession();
    session.rawMessage(userFrame("prior"));
    const { pid } = await cli.incoming(promptIs("prior"));
    cli.deliver(pid, [resultFrame("prior result", { session_id: "pre-rewind-remote" })]);
    await resultAt(cli.stream);
    session.rawMessage(userFrame("running"));
    await cli.incoming(promptIs("running"), pid);
    session.rawMessage(userFrame("new", { _handoff: { remoteSessionId: "pre-rewind-remote" } }));

    const rewind = session.rawControl("rewind_conversation", { target_message_uuid: "prior" });
    const interrupt = await cli.incoming(control("interrupt"), pid);
    expect(cli.notes.some((n) => n.uuid === "new")).toBe(false);
    cli.reply(interrupt);
    cli.deliver(pid, [resultFrame("interrupted", { subtype: "error_during_execution" })]);
    expect(await rewind).toEqual({ rewound: true });
    const next = await cli.incoming(promptIs("new"));
    expect(next.pid).not.toBe(pid);
    expect(cli.launches()[1]?.args).not.toContain("--resume");
    const truncateAt = cli.notes.findIndex((n) => n.op === "rewindTo");
    expect(cli.notes[truncateAt]).toEqual({ op: "rewindTo", entry: { uuid: "prior" } });
    expect(cli.notes[truncateAt + 1]?.uuid).toBe("new");
    cli.deliver(next.pid, [resultFrame("after rewind")]);
    expect((await resultAt(cli.stream, 2)).result).toBe("after rewind");
  });

  test("isolates an old child's delayed exit and error from a replacement's pending control and active turn", async () => {
    const cli = stubCli("manual");
    const session = cli.openSession();
    session.rawMessage(userFrame("old"));
    const initial = await cli.incoming(control("initialize"));
    cli.reply(initial);
    await cli.incoming(promptIs("old"), initial.pid);
    const old = (session as unknown as { child: ChildProcess }).child;
    const oldExit = once(old, "exit");
    // Keep this real child alive until the replacement has a pending control.
    // Windows terminates on SIGTERM immediately, so defer this one kill call.
    const kill = old.kill.bind(old);
    old.kill = () => true;
    try {
      cli.deliver(initial.pid, [resultFrame("old completed", { session_id: "remote-old" })]);
      await resultAt(cli.stream);
      cli.host.config.proxyMode = "system";
      session.refreshRuntimeConfig();
      await session.rawControl("set_model", { model: "next-model" });
      session.rawMessage(userFrame("replacement"));
      const next = await waitFor("replacement child", () => cli.launches()[1]);
      expect(next.args).toContain("next-model");
      cli.reply(await cli.incoming(control("initialize"), next.pid));
      await cli.incoming(promptIs("replacement"), next.pid);
      const controlResult = session.rawControl("rewind_files", { user_message_id: "replacement", dry_run: true });
      const controlRequest = await cli.incoming(control("rewind_files"), next.pid);

      cli.deliver(initial.pid, [], 17);
      expect((await oldExit)[0]).toBe(17);
      old.emit("error", new Error("late error from previous child"));
      expect(cli.stream.filter((e) => e.type === "result")).toHaveLength(1);
      cli.reply(controlRequest, { canRewind: true });
      expect(await controlResult).toEqual({ canRewind: true });
      cli.deliver(next.pid, [resultFrame("replacement completed")]);
      expect(await resultAt(cli.stream, 1)).toMatchObject({ result: "replacement completed", is_error: false });
    } finally {
      if (old.exitCode === null && old.signalCode === null) kill("SIGTERM");
    }
  });

  test.each(["expired-exit", "expired-init"])("recovers once from a stale resume during %s and keeps the brief delta", async (scenario) => {
    const cli = stubCli(scenario);
    const session = cli.openSession({ resume: { id: "expired" } });
    session.rawMessage(userFrame("first", {
      _brief: { instructions: "Updated fixture rule" },
      _handoff: { remoteSessionId: "expired", reminder: "Fixture handoff" },
    }));
    const first = await cli.incoming(promptIs("first"));
    const launches = cli.launches();
    expect(launches).toHaveLength(2);
    expect(launches[0]!.args.slice(launches[0]!.args.indexOf("--resume") + 1)[0]).toBe("expired");
    expect(launches[1]!.args).not.toContain("--resume");
    expect(first.pid).toBe(launches[1]!.pid);
    expect(first.frame.message.content[0]?.text).toContain("Fixture handoff");
    expect(first.frame.message.content[0]?.text).toContain("Updated fixture rule");
    expect(cli.notes.filter((n) => n.type === "user").map((n) => n.uuid)).toEqual(["first"]);
    cli.deliver(first.pid, [resultFrame("recovered", { session_id: "fresh-remote" })]);
    expect(await resultAt(cli.stream)).toMatchObject({ result: "recovered", is_error: false });

    session.rawMessage(userFrame("second"));
    const second = await cli.incoming(promptIs("second"), first.pid);
    expect(second.frame.message.content).toEqual([{ type: "text", text: "second" }]);
    expect(cli.notes).toContainEqual(expect.objectContaining({ type: "kernel-session", remoteSessionId: "fresh-remote" }));
    cli.deliver(second.pid, [resultFrame("second completed")]);
    await resultAt(cli.stream, 1);
    expect(cli.launches()).toHaveLength(2);
  });

  test.each([false, true])("does not retry a mid-turn crash (resumed and already streamed: %s)", async (resumed) => {
    const cli = stubCli();
    const session = cli.openSession(resumed ? { resume: { id: "old-remote" } } : {});
    session.rawMessage(userFrame("crash"));
    const { pid } = await cli.incoming(promptIs("crash"));
    const streamed = { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } };
    if (resumed) {
      expect(cli.launches()[0]?.args).toContain("--resume");
      cli.deliver(pid, [streamed]);
      await waitFor("partial output before crash", () => cli.stream.find((e) => e.type === "stream_event"));
    }
    cli.deliver(pid, [], 13);
    expect(await resultAt(cli.stream)).toMatchObject({ is_error: true, subtype: "error_during_execution" });
    expect(cli.launches()).toHaveLength(1);
    expect(cli.notes.filter((n) => n.uuid === "crash")).toHaveLength(1);
  });

  test("initialize and the first user request share one pending history hydration", async () => {
    const cli = stubCli();
    const history = deferred<{ chain: Frame[]; extras: Frame[]; leaf: string }>();
    let reads = 0;
    cli.host.readStoreChain = () => { reads++; return history.promise; };
    const session = cli.openSession();
    let initialized = false;
    const boot = session.rawControl("initialize", {}).then(() => { initialized = true; });
    session.rawMessage(userFrame("after-hydrate"));
    const context = session.contextUsage();
    await Promise.resolve();
    expect(reads).toBe(1);
    expect(initialized).toBe(false);
    expect(cli.launches()).toHaveLength(0);
    history.resolve({
      chain: [userFrame("history")], leaf: "history",
      extras: [{ type: "kernel-session", kernelId: "workbuddy", remoteSessionId: "hydrated-remote", contextUsed: 950 }],
    });
    await boot;
    expect(await context).toMatchObject({ totalTokens: 950, maxTokens: 192_000 });
    const { pid } = await cli.incoming(promptIs("after-hydrate"));
    expect(cli.launches()[0]?.args).toContain("hydrated-remote");
    cli.deliver(pid, [resultFrame("hydrated")]);
    expect((await resultAt(cli.stream)).result).toBe("hydrated");
    expect(reads).toBe(1);
  });

  test.each([false, true])("ignores a detached history sync marker (earlier linked marker: %s)", async (withLinkedMarker) => {
    const cli = stubCli();
    cli.host.readStoreChain = async () => ({
      chain: [userFrame("current-branch")], leaf: "current-branch",
      extras: [
        ...(withLinkedMarker ? [{ type: "kernel-session", kernelId: "workbuddy", remoteSessionId: "linked-remote", syncedUuid: "current-branch", contextUsed: 90 }] : []),
        { type: "kernel-session", kernelId: "workbuddy", remoteSessionId: "detached-remote", syncedUuid: "abandoned-branch", contextUsed: 9_999 },
      ],
    });
    const session = cli.openSession({ resume: { id: "explicit-remote" } });
    session.rawMessage(userFrame("after-detached-marker"));
    const { pid } = await cli.incoming(promptIs("after-detached-marker"));
    const args = cli.launches()[0]!.args;
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe(withLinkedMarker ? "linked-remote" : "explicit-remote");
    const usage = await session.contextUsage();
    if (withLinkedMarker) expect(usage).toMatchObject({ totalTokens: 90 });
    else expect(usage?.totalTokens).not.toBe(9_999);
    cli.deliver(pid, [resultFrame("current history retained")]);
    expect((await resultAt(cli.stream)).result).toBe("current history retained");
  });

  test("reclaims an idle session on refreshAuth and keeps the remote resume ID", async () => {
    const cli = stubCli();
    const session = cli.openSession();
    session.rawMessage(userFrame("idle-auth-old"));
    const { pid } = await cli.incoming(promptIs("idle-auth-old"));
    cli.deliver(pid, [resultFrame("before account change", { session_id: "auth-remote" })]);
    await resultAt(cli.stream);
    session.refreshAuth();
    await waitForExit(pid);
    expect(cli.launches()).toHaveLength(1);

    session.rawMessage(userFrame("idle-auth-new"));
    const next = await cli.incoming(promptIs("idle-auth-new"));
    expect(next.pid).not.toBe(pid);
    const args = cli.launches()[1]!.args;
    expect(args).toContain("--resume");
    expect(args[args.indexOf("--resume") + 1]).toBe("auth-remote");
    cli.deliver(next.pid, [resultFrame("new credentials loaded")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("new credentials loaded");
  });

  test("refreshAuth defers recycling an active session until its queued successor", async () => {
    const cli = stubCli("auto", "cli");
    const session = cli.openSession();
    session.rawMessage(userFrame("active-auth"));
    const { pid } = await cli.incoming(promptIs("active-auth"));
    session.rawMessage(userFrame("queued-auth"));
    session.refreshAuth();
    expect(cli.launches()).toHaveLength(1);
    cli.deliver(pid, [resultFrame("in-flight request completed")]);
    expect(await resultAt(cli.stream)).toMatchObject({ result: "in-flight request completed", is_error: false });
    await waitForExit(pid);
    const next = await cli.incoming(promptIs("queued-auth"));
    expect(next.pid).not.toBe(pid);
    expect(cli.events().filter((event) => event.kind === "in" && event.frame.type === "user").map((event) => event.pid)).toEqual([pid, next.pid]);
    cli.deliver(next.pid, [resultFrame("queued request completed")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("queued request completed");
  });

  test("rebuilds a child whose initialize handshake started before model, permission, and proxy changes", async () => {
    const cli = stubCli("manual");
    cli.host.env.HTTPS_PROXY = "http://127.0.0.1:7900";
    const session = cli.openSession();
    session.rawMessage(userFrame("starting"));
    const original = await cli.incoming(control("initialize"));
    await session.rawControl("set_model", { model: "updated-model" });
    expect(await session.rawControl("set_permission_mode", { mode: "acceptEdits" })).toEqual({ mode: "acceptEdits" });
    cli.host.config.proxyMode = "system";
    session.refreshRuntimeConfig();
    cli.reply(original);
    const replacement = await waitFor("new startup settings", () => cli.launches()[1]);
    expect(replacement.args).toContain("updated-model");
    expect(replacement.args).toContain("acceptEdits");
    expect(replacement.proxy).toBeNull();
    cli.reply(await cli.incoming(control("initialize"), replacement.pid));
    await cli.incoming(promptIs("starting"), replacement.pid);
    expect(cli.events().some((e) => e.kind === "in" && e.pid === original.pid && e.frame.type === "user")).toBe(false);
    cli.deliver(replacement.pid, [resultFrame("started with new settings")]);
    await resultAt(cli.stream);
  });

  test.each(["set_model", "set_permission_mode", "proxyMode"])("applies an active-turn %s change without killing the current turn", async (change) => {
    const cli = stubCli();
    cli.host.env.HTTPS_PROXY = "http://127.0.0.1:7900";
    const session = cli.openSession();
    session.rawMessage(userFrame("before-change"));
    const { pid } = await cli.incoming(promptIs("before-change"));
    if (change === "proxyMode") {
      cli.host.config.proxyMode = "system";
      session.refreshRuntimeConfig();
    } else {
      const requested = change === "set_model" ? { model: "next-model" } : { mode: "acceptEdits" };
      const action = session.rawControl(change, requested);
      const request = await cli.incoming(control(change), pid);
      expect(request.frame.request).toMatchObject(requested);
      cli.reply(request, {}, "Fixture defers live setting");
      await action;
    }
    expect(cli.launches()).toHaveLength(1);
    cli.deliver(pid, [resultFrame("current turn intact")]);
    expect((await resultAt(cli.stream)).result).toBe("current turn intact");
    await waitForExit(pid);

    session.rawMessage(userFrame("after-change"));
    const next = await cli.incoming(promptIs("after-change"));
    expect(next.pid).not.toBe(pid);
    const replacement = cli.launches()[1]!;
    if (change === "proxyMode") expect(replacement.proxy).toBeNull();
    else expect(replacement.args).toContain(change === "set_model" ? "next-model" : "acceptEdits");
    cli.deliver(next.pid, [resultFrame("new settings applied")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("new settings applied");
  });

  test("keeps an idle auto-mode desktop child alive when cliEdition changes, but restarts CLI without reusing --resume", async () => {
    const desktop = stubCli("auto", "desktop");
    const desktopSession = desktop.openSession();
    desktopSession.rawMessage(userFrame("desk-1"));
    const d1 = await desktop.incoming(promptIs("desk-1"));
    desktop.deliver(d1.pid, [resultFrame("desk done")]);
    await resultAt(desktop.stream, 0);

    desktop.host.config.cliEdition = "international";
    desktopSession.refreshRuntimeConfig();
    desktopSession.rawMessage(userFrame("desk-2"));
    const d2 = await desktop.incoming(promptIs("desk-2"));
    expect(d2.pid).toBe(d1.pid);
    expect(desktop.launches()).toHaveLength(1);
    desktop.deliver(d2.pid, [resultFrame("desk reused")]);
    await resultAt(desktop.stream, 1);

    const cli = stubCli("auto", "cli");
    const cliSession = new WorkBuddySession(cli.sessionContext(), {
      prepareLaunch: async () => ({ host: cli.hostContext, paths: resolveWorkBuddyPaths(cli.hostContext) }),
      getCachedCommands: () => [],
      getCachedModels: () => [{ id: "hy3", label: "Hy3", isCustom: false, supportedEfforts: [], contextWindow: 192_000 }],
      getDefaultModel: () => "hy3",
    });
    testSessions.add(cliSession);
    cliSession.rawMessage(userFrame("cli-dom"));
    const c1 = await cli.incoming(promptIs("cli-dom"));
    cli.deliver(c1.pid, [resultFrame("dom done", { session_id: "remote-dom-123" })]);
    await resultAt(cli.stream, 0);

    cli.host.config.cliEdition = "international";
    cliSession.refreshRuntimeConfig();
    await waitForExit(c1.pid);
    cliSession.rawMessage(userFrame("cli-intl"));
    const c2 = await cli.incoming(promptIs("cli-intl"));
    expect(c2.pid).not.toBe(c1.pid);
    const intlLaunch = cli.launches()[1]!;
    expect(intlLaunch.args).not.toContain("--resume");
    expect(intlLaunch.args).not.toContain("remote-dom-123");
    cli.deliver(c2.pid, [resultFrame("intl done")]);
    await resultAt(cli.stream, 1);
  });

  test.each([undefined, "desktop"] as const)("preserves legacy desktop --resume profile hash when runtimeMode is %s", async (runtimeMode) => {
    const desktop = stubCli("auto", "desktop");
    if (runtimeMode) desktop.host.config.runtimeMode = runtimeMode;
    const paths = resolveWorkBuddyPaths(desktop.hostContext);
    const legacyProfile = createHash("sha256").update(`desktop:${paths.configDir}`).digest("hex");
    desktop.host.readStoreChain = async () => ({
      chain: [userFrame("old-msg")],
      extras: [{
        type: "kernel-session",
        kernelId: "workbuddy",
        remoteSessionId: "legacy-desktop-remote",
        profile: legacyProfile,
        contextUsed: 0,
      }],
    });
    const selected = runtimeMode ? "hy3-paid" : "hy3";
    const models = mergeAndSortModels([], ["hy3-paid", "hy3"].map(id => ({
      id, label: "Hy3", isCustom: false, supportedEfforts: [], contextWindow: 192_000, credits: "x0.03",
    })), new Map());
    expect(toModelListResult(models).models.map(m => m.id)).toEqual(["hy3", "hy3-paid"]);
    const session = new WorkBuddySession(desktop.sessionContext({ model: selected }), {
      prepareLaunch: async () => ({ host: desktop.hostContext, paths }),
      getCachedCommands: () => [],
      getCachedModels: () => models,
      getDefaultModel: () => "hy3",
    });
    testSessions.add(session);
    session.rawMessage(userFrame("follow-up"));
    const req = await desktop.incoming(promptIs("follow-up"));
    const launch = desktop.launches()[0]!;
    const resumeIdx = launch.args.indexOf("--resume");
    expect(resumeIdx).toBeGreaterThan(-1);
    expect(launch.args[resumeIdx + 1]).toBe("legacy-desktop-remote");
    expect(launch.args[launch.args.indexOf("--model") + 1]).toBe(selected);
    desktop.deliver(req.pid, [resultFrame("resumed ok")]);
    await resultAt(desktop.stream, 0);
  });

  test("excludes invalid CLI hosts and legacy editionless OAuth accounts without explicit provenance from getQuota requests", async () => {
    const cli = stubCli("auto", "cli");
    const ctx = cli.hostContext;
    const fetched: string[] = [];
    const httpsSpy = spyOn(https, "request").mockImplementation((..._args: unknown[]) => {
      fetched.push("https.request");
      throw new Error("unexpected direct https.request");
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetched.push(String(input));
      return Response.json({ code: 0, data: { Response: { Data: { Accounts: [] } } } });
    });
    try {
      await workbuddyKernel.initialize!(ctx);
      const pending = cli.action("sign-in");
      const auth = await beginLogin(cli);
      await finishLogin(cli, auth);
      expect((await pending).ok).toBe(true);

      const authFile = cli.launches().find(launch => launch.pid === auth.pid)!.authFile!;
      const original = readFileSync(authFile, "utf8");
      const claims = Buffer.from(JSON.stringify({ iss: "/" })).toString("base64url");
      for (const invalid of [
        { domain: "https://" },
        { domain: "www.codebuddy.cn", accessToken: `mock.${claims}.test` },
      ]) {
        const session = JSON.parse(original);
        Object.assign(session.auth, invalid);
        writeFileSync(authFile, JSON.stringify(session));
        expect((await workbuddyKernel.getQuota!(ctx, { refresh: true })).account).toBeNull();
        expect(fetched).toEqual([]);
      }
      writeFileSync(authFile, original);
      const indexFile = join(cli.pluginDataDir, "accounts-cli.json");
      const saved = JSON.parse(readFileSync(indexFile, "utf8"));
      delete saved.accounts[0].edition;
      writeFileSync(indexFile, JSON.stringify(saved));

      await workbuddyKernel.shutdown!();
      await workbuddyKernel.initialize!(ctx);
      const quota = await workbuddyKernel.getQuota!(ctx, { refresh: true });
      expect(quota.account).toBeNull();
      expect(quota.groups).toEqual([]);
      expect(fetched).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
      httpsSpy.mockRestore();
    }
  });

  test("streams per-model usage deltas and preserves a sanitized error result with zero extra tokens", async () => {
    const cli = stubCli();
    const session = cli.openSession();
    const makeUsage = (inputTokens: number, outputTokens: number, cacheReadInputTokens: number) => ({
      inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens: 0, contextWindow: 192_000,
    });
    const usage1 = makeUsage(40, 5, 60);
    const usage2 = makeUsage(57, 8, 87);
    session.rawMessage(userFrame("usage1"));
    const { pid } = await cli.incoming(promptIs("usage1"));
    cli.deliver(pid, [resultFrame("first", { modelUsage: { hy3: usage1 } })]);
    const first = await resultAt(cli.stream);
    expect(first.modelUsage.hy3).toEqual(usage1);
    expect(first.usage).toMatchObject({ input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 60 });

    session.rawMessage(userFrame("usage2"));
    await cli.incoming(promptIs("usage2"), pid);
    const current = {
      modelUsage: { hy3: usage2, "child-model": { ...makeUsage(3, 2, 1), contextWindow: 100_000 } },
      usage: { input_tokens: 148, output_tokens: 10, cache_read_input_tokens: 88 },
      _meta: { "codebuddy.ai/contextUsed": 120 },
    };
    cli.deliver(pid, [resultFrame("second", current)]);
    const second = await resultAt(cli.stream, 1);
    expect(second.modelUsage).toEqual({ hy3: makeUsage(17, 3, 27), "child-model": current.modelUsage["child-model"] });
    expect(second.usage).toMatchObject({ input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 28 });
    expect(await session.contextUsage()).toMatchObject({ totalTokens: 120, maxTokens: 192_000 });

    session.rawMessage(userFrame("usage-error"));
    await cli.incoming(promptIs("usage-error"), pid);
    cli.deliver(pid, [{
      type: "result", subtype: "error_during_execution", is_error: true, ...current,
      errors: ["401 Unauthorized: Bearer fixture-token-999"],
      account: { token: "fixture-private-field" },
    }]);
    const third = await resultAt(cli.stream, 2);
    expect(third).toMatchObject({
      subtype: "error_during_execution", is_error: true, result: "401 Unauthorized: Bearer [REDACTED]",
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
      modelUsage: { hy3: makeUsage(0, 0, 0) },
    });
    expect(JSON.stringify(third)).not.toMatch(/fixture-token-999|fixture-private-field/);
    expect(cli.launches()).toHaveLength(1);
  });

  test("scrubs credential metadata and stderr while preserving assistant, result, and tool payloads", async () => {
    const cli = stubCli();
    const session = cli.openSession();
    session.rawMessage(userFrame("redaction"));
    const { pid } = await cli.incoming(promptIs("redaction"));
    const text = "Document the literal passwd=keep-body-text";
    const tool = { type: "tool_use", id: "fixture-tool", name: "Bash", input: { command: "printf '%s' 'apiSecret=keep-tool-input'", token: "keep-tool-field" } };
    const metadata = { account: { uid: "fixture-user", token: "hide-envelope-token" }, diagnostic: "apiSecret=hide-envelope-secret" };
    const content = [{ type: "text", text }, tool];
    cli.deliver(pid, [
      { type: "assistant", uuid: "redaction-assistant", ...metadata, message: { role: "assistant", content } },
      { type: "stream_event", ...metadata, event: { type: "content_block_delta", delta: { type: "text_delta", text } } },
      { type: "control_request", request_id: "redaction-permission", ...metadata, request: { subtype: "can_use_tool", tool_name: tool.name, input: tool.input } },
      { type: "system", subtype: "compact_boundary", uuid: "redaction-compact", ...metadata, compact_metadata: { post_tokens: 100, passwd: "hide-compact-password" } },
      resultFrame(text, { ...metadata, modelUsage: { hy3: { inputTokens: 12, outputTokens: 3, apiKey: "hide-model-key" } } }),
    ], undefined, "Cookie: hide-cookie\napiSecret=hide-api-secret passwd=hide-password");

    const result = await resultAt(cli.stream);
    expect(result).toMatchObject({ result: text, modelUsage: { hy3: { inputTokens: 12, outputTokens: 3 } } });
    expect(cli.stream.find((frame) => frame.type === "assistant")).toMatchObject({ message: { content } });
    expect(cli.stream.find((frame) => frame.type === "stream_event")).toMatchObject({ event: { delta: { text } } });
    expect(cli.stream.find((frame) => frame.type === "control_request")?.request.input).toEqual(tool.input);
    expect(cli.stream.find((frame) => frame.subtype === "compact_boundary")).toMatchObject({ compact_metadata: { post_tokens: 100 } });
    expect(cli.stream.filter((frame) => frame.account?.uid === "fixture-user")).toHaveLength(5);
    expect(JSON.stringify(cli.stream)).not.toMatch(/hide-(?:envelope-(?:token|secret)|compact-password|model-key)/);
    await waitFor("stderr diagnostics", () => cli.logs.some((line) => line.includes("passwd=")));
    expect(cli.logs.join("\n")).toContain("Cookie: [REDACTED]");
    expect(cli.logs.join("\n")).toContain("apiSecret=[REDACTED] passwd=[REDACTED]");
    expect(JSON.stringify(cli.logs)).not.toMatch(/hide-(?:cookie|api-secret|password)/);
  });

  test.each(process.platform === "win32" ? ["node", "cmd"] : ["node"])("uses strict MCP mode by default with no servers (%s launch)", async (launchType) => {
    const cli = stubCli(launchType === "cmd" ? "strict-mcp-cmd" : "auto", "cli");
    if (launchType === "cmd") {
      // An explicit .cjs path would be unwrapped by the installed SDK and skip cmd entirely.
      const script = join(cli.root, "fixture-no-extension");
      writeFileSync(script, CLI_FIXTURE);
      const shim = join(cli.root, "strict empty.cmd");
      writeFileSync(shim, `@"${cli.host.config.nodePath}" "${script}" %*\r\n`);
      cli.host.config.cliPath = shim;
    }
    const session = cli.openSession({ mcpServers: [] });
    session.rawMessage(userFrame("zero-mcp"));
    const { pid } = await cli.incoming(promptIs("zero-mcp"));
    const args = cli.launches()[0]!.args;
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--mcp-config");
    const config = args[args.indexOf("--mcp-config") + 1]!;
    const privateDir = join(cli.pluginDataDir, "mcp-tmp");
    const file = existsSync(config) ? config : null;
    expect(JSON.parse(file ? readFileSync(file, "utf8") : config)).toEqual({ mcpServers: {} });
    if (launchType === "cmd") expect(file?.startsWith(join(privateDir, "baocode-workbuddy-mcp-"))).toBe(true);
    cli.deliver(pid, [resultFrame("no unapproved MCP servers")]);
    await resultAt(cli.stream);
    await session.dispose();
    await waitForExit(pid);
    if (file) expect(existsSync(file)).toBe(false);
    expect(existsSync(privateDir) ? readdirSync(privateDir) : []).toEqual([]);
  });

  test("keeps MCP credentials in a private file and cleans only the plugin's stale files", async () => {
    const cli = stubCli();
    const privateDir = join(cli.pluginDataDir, "mcp-tmp");
    mkdirSync(privateDir, { recursive: true });
    const stale = join(privateDir, "baocode-workbuddy-mcp-stale.json");
    const unrelated = join(privateDir, "keep.json");
    const outside = join(cli.pluginDataDir, "baocode-workbuddy-mcp-outside.json");
    for (const file of [stale, unrelated, outside]) writeFileSync(file, "{}");
    cleanupStaleMcpTempFiles(cli.pluginDataDir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(outside)).toBe(true);

    cli.host.config.strictMcpConfig = true;
    const mcp = { name: "bao-fixture", url: "http://127.0.0.1:9/mcp/fixture-route/endpoint", headers: { Authorization: "Bearer fixture-mcp-token" } };
    const session = cli.openSession({ mcpServers: [mcp] });
    session.rawMessage(userFrame("bridge-mcp"));
    const { pid } = await cli.incoming(promptIs("bridge-mcp"));
    const args = cli.launches()[0]!.args;
    expect(args).toContain("--mcp-config");
    expect(args).toContain("--strict-mcp-config");
    expect(args.join(" ")).not.toContain("fixture-mcp-token");
    const configFiles = readdirSync(privateDir).filter((name) => name.startsWith("baocode-workbuddy-mcp-"));
    expect(configFiles).toHaveLength(1);
    const mcpFile = join(privateDir, configFiles[0]!);
    expect(args[args.indexOf("--mcp-config") + 1]).toBe(mcpFile);
    expect(JSON.parse(readFileSync(mcpFile, "utf8"))).toEqual({ mcpServers: {
      "bao-fixture": { type: "http", url: mcp.url, headers: mcp.headers },
    } });
    if (process.platform !== "win32") {
      expect(statSync(privateDir).mode & 0o777).toBe(0o700);
      expect(statSync(mcpFile).mode & 0o777).toBe(0o600);
    }
    cli.deliver(pid, [{ type: "system", subtype: "init", mcp_servers: [mcp] }, resultFrame("MCP fixture")]);
    await resultAt(cli.stream);
    const mcpStatus = await session.rawControl("mcp_status", {});
    expect(JSON.stringify(mcpStatus)).not.toMatch(/fixture-mcp-token|fixture-route/);
    expect(JSON.stringify(cli.stream)).not.toMatch(/fixture-mcp-token|fixture-route/);
    await session.dispose();
    await waitForExit(pid);
    expect(readdirSync(privateDir)).toEqual(["keep.json"]);
  });
});

describe("WorkBuddy auxiliary prompts using a local CLI fixture", () => {
  test("omits the default model sentinel and sends the prompt through stdin", async () => {
    const cli = stubCli();
    const result = await runWorkBuddyAuxiliaryPrompt(cli.hostContext, {
      cwd: cli.root, model: "default", prompt: "--a prompt, not a flag",
    }, new AbortController().signal, "default");
    expect(result).toMatchObject({ text: "fixture auxiliary", usage: { input_tokens: 16, output_tokens: 3, cache_read_input_tokens: 64 } });
    const [launch] = cli.launches();
    expect(launch!.args).not.toContain("--model");
    expect(launch!.args).not.toContain("--a prompt, not a flag");
    expect(cli.events()).toContainEqual({ kind: "prompt", pid: launch!.pid, prompt: "--a prompt, not a flag" });
    await waitForExit(launch!.pid);
  });

  test("rejects JSON with no assistant text without exposing the raw payload", async () => {
    const cli = stubCli("aux-empty");
    await expect(runWorkBuddyAuxiliaryPrompt(cli.hostContext, { cwd: cli.root, prompt: "test" }, new AbortController().signal, null))
      .rejects.toThrow(/^WorkBuddy auxiliary prompt returned JSON without assistant text$/);
  });

  test("aborts a running auxiliary process and removes its private system-prompt file", async () => {
    const cli = stubCli("aux-hang");
    const controller = new AbortController();
    const params = { cwd: cli.root, model: "default", prompt: "hold", systemPrompt: "fixture rule ".repeat(400) };
    const pending = runWorkBuddyAuxiliaryPrompt(cli.hostContext, params, controller.signal, "hy3");
    void pending.catch(() => {});
    const { pid } = await waitFor("auxiliary prompt received", () => cli.events().find((e) => e.kind === "prompt"));
    const args = cli.launches()[0]!.args;
    expect(args[args.indexOf("--model") + 1]).toBe("hy3");
    const promptFile = process.platform === "win32" ? args[args.indexOf("--system-prompt-file") + 1] : undefined;
    if (process.platform === "win32") {
      expect(args).toContain("--system-prompt-file");
      expect(readFileSync(promptFile!, "utf8")).toBe(params.systemPrompt.trim());
    }
    controller.abort();
    await expect(pending).rejects.toThrow(/^Aborted$/);
    await waitForExit(pid);
    if (promptFile) expect(existsSync(promptFile)).toBe(false);
    await expect(runWorkBuddyAuxiliaryPrompt(cli.hostContext, params, controller.signal, "hy3")).rejects.toThrow(/^Aborted$/);
    expect(cli.launches()).toHaveLength(1);
  });
});

describe("WorkBuddy contextSize and autocompact integration", () => {
  test("parses supportedLengths, defaultLength, and real upper limits across BYOK and snapshots without inventing tiers", () => {
    const cfg = makeTempDir("wb-cw-meta-");
    mkdirSync(join(cfg, "cache"), { recursive: true });
    writeFileSync(
      join(cfg, "models.json"),
      JSON.stringify([
        {
          id: "tiered-byok",
          name: "Tiered BYOK",
          maxInputTokens: 400_000,
          contextWindow: { defaultLength: 200_000, supportedLengths: [128_000, 200_000, 400_000, 1_000_000] },
        },
        {
          id: "single-byok",
          name: "Single BYOK",
          maxInputTokens: 200_000,
        },
      ]),
    );
    writeFileSync(
      join(cfg, "cache", "acc-product-config-v3.json"),
      JSON.stringify({
        models: [
          {
            id: "snap-tiered",
            name: "Snap Tiered",
            contextWindow: { defaultLength: 300_000, supportedLengths: [200_000, 300_000, 1_000_000] },
          },
          {
            id: "snap-no-default",
            name: "Snap No Default",
            maxInputTokens: 400_000,
            contextWindow: { supportedLengths: [200_000, 400_000] },
          },
          {
            id: "snap-single",
            name: "Snap Single",
            contextWindow: { supportedLengths: [200_000] },
          },
        ],
      }),
    );

    const custom = readCustomModels(cfg);
    expect(custom.find((m) => m.id === "custom-local:tiered-byok")).toMatchObject({
      contextWindow: 400_000,
      defaultContextLength: 200_000,
      supportedContextLengths: [128_000, 200_000, 400_000],
    });
    expect(custom.find((m) => m.id === "custom-local:single-byok")).toMatchObject({
      contextWindow: 200_000,
    });
    expect(custom.find((m) => m.id === "custom-local:single-byok")?.supportedContextLengths).toBeUndefined();

    const snap = readSnapshotCatalog(cfg, null, "zh");
    const models = mergeAndSortModels(custom, [], snap.modelsById, snap.paidLines, Array.from(snap.modelsById.values()));

    // Hidden when CLI support for --context-window is not verified.
    expect(toModelListResult(models, null, "zh").contextsByModel).toBeUndefined();
    expect(toModelListResult(models, null, "zh", "cli", { supportsContextWindow: false }).contextsByModel).toBeUndefined();

    const zh = toModelListResult(models, null, "zh", "cli", { supportsContextWindow: true });
    expect(zh.contextsByModel?.["custom-local:tiered-byok"]).toEqual([
      { id: "default", label: "默认 (200K)" },
      { id: "128000", label: "128K" },
      { id: "200000", label: "200K" },
      { id: "400000", label: "400K" },
    ]);
    expect(zh.contextsByModel?.["snap-tiered"]).toEqual([
      { id: "default", label: "默认 (300K)" },
      { id: "200000", label: "200K" },
      { id: "300000", label: "300K" },
      { id: "1000000", label: "1M" },
    ]);
    expect(zh.contextsByModel?.["snap-no-default"]).toEqual([
      { id: "default", label: "默认" },
      { id: "200000", label: "200K" },
      { id: "400000", label: "400K" },
    ]);
    expect(zh.contextsByModel?.["custom-local:single-byok"]).toBeUndefined();
    expect(zh.contextsByModel?.["snap-single"]).toBeUndefined();

    // Enforce CLI minimum 32K for selectable --context-window tiers.
    const smallTierModels: WorkBuddyModelInfo[] = [
      { id: "tiny-all", label: "Tiny All", isCustom: true, supportedEfforts: [], contextWindow: 24_000, supportedContextLengths: [16_000, 24_000] },
      { id: "tiny-mixed", label: "Tiny Mixed", isCustom: true, supportedEfforts: [], contextWindow: 128_000, defaultContextLength: 64_000, supportedContextLengths: [16_000, 64_000, 128_000] },
    ];
    const smallList = toModelListResult(smallTierModels, null, "zh", "cli", { supportsContextWindow: true });
    expect(smallList.contextsByModel?.["tiny-all"]).toBeUndefined();
    expect(smallList.contextsByModel?.["tiny-mixed"]).toEqual([
      { id: "default", label: "默认 (64K)" },
      { id: "64000", label: "64K" },
      { id: "128000", label: "128K" },
    ]);

    const en = toModelListResult(models, null, "en", "cli", { supportsContextWindow: true });
    expect(en.contextsByModel?.["snap-tiered"]?.[0]).toEqual({ id: "default", label: "Default (300K)" });
    expect(en.contextsByModel?.["snap-no-default"]?.[0]).toEqual({ id: "default", label: "Default" });
  });

  test("probes --help flags once per CLI binary and caches the result", async () => {
    expect(parseCliSupportedFlags("  --model <m>\n  --context-window <tokens>\n  --autocompact <auto|tokens>")).toEqual({
      contextWindow: true,
      autocompact: true,
      autocompactAuto: true,
    });
    expect(parseCliSupportedFlags("  --model <m>\n  --context-window <tokens>\n  --autocompact <tokens>")).toEqual({
      contextWindow: true,
      autocompact: true,
      autocompactAuto: false,
    });
    expect(parseCliSupportedFlags("  --model <m>\n  --autocompact <tokens>")).toEqual({
      contextWindow: false,
      autocompact: true,
      autocompactAuto: false,
    });
    expect(parseCliSupportedFlags("  --model <m>")).toEqual({
      contextWindow: false,
      autocompact: false,
      autocompactAuto: false,
    });
    expect(parseCliSupportedFlags("  --autocompact-threshold <auto|tokens>\n  --context-window-limit <tokens>")).toEqual({
      contextWindow: false,
      autocompact: false,
      autocompactAuto: false,
    });
    expect(parseCliSupportedFlags("  --autocompact-threshold <tokens>\n  --autocompact <auto|tokens>")).toEqual({
      contextWindow: false,
      autocompact: true,
      autocompactAuto: true,
    });
    expect(parseCliSupportedFlags("--autocompact=<auto|tokens>")).toEqual({
      contextWindow: false,
      autocompact: true,
      autocompactAuto: true,
    });

    clearWorkBuddyCliFlagsCache();
    const modern = stubCli("context-flags", "cli");
    const modernPaths = resolveWorkBuddyPaths(modern.hostContext);
    expect(getCachedWorkBuddyCliFlags(modernPaths)).toBeNull();
    const missingNode = { ...modernPaths, nodePath: join(modern.root, "missing-node.exe") };
    await detectWorkBuddyCliFlags(modern.hostContext, missingNode);
    expect(getCachedWorkBuddyCliFlags(missingNode)).toBeNull();
    const first = await detectWorkBuddyCliFlags(modern.hostContext, modernPaths);
    const second = await detectWorkBuddyCliFlags(modern.hostContext, modernPaths);
    expect(first).toEqual({ contextWindow: true, autocompact: true, autocompactAuto: true });
    expect(second).toEqual(first);
    expect(modern.launches().filter((l) => l.args.includes("--help"))).toHaveLength(1);

    const legacy = stubCli("legacy-help", "cli");
    const legacyPaths = resolveWorkBuddyPaths(legacy.hostContext);
    const legacyFlags = await detectWorkBuddyCliFlags(legacy.hostContext, legacyPaths);
    expect(legacyFlags).toEqual({ contextWindow: false, autocompact: false, autocompactAuto: false });
    expect(legacy.launches().filter((l) => l.args.includes("--help"))).toHaveLength(1);
    clearWorkBuddyCliFlagsCache();
  });

  function tieredSession(scenario: string, context?: string) {
    const cli = stubCli(scenario, "cli");
    const session = new WorkBuddySession(cli.sessionContext(context ? { settings: { context } } : {}), {
      getCachedCommands: () => [],
      getCachedModels: () => ["hy3", "wide"].map((id) => ({
        id, label: id, isCustom: false, supportedEfforts: [],
        contextWindow: 500_000, defaultContextLength: id === "wide" ? 500_000 : 200_000,
        supportedContextLengths: [200_000, 400_000, 500_000],
      })),
      getDefaultModel: () => "hy3",
    });
    testSessions.add(session);
    const start = async (text: string) => {
      session.rawMessage(userFrame(text));
      const { pid } = await cli.incoming(promptIs(text));
      return cli.launches().find((l) => l.pid === pid)!;
    };
    const finish = async (launch: Launch, index: number) => {
      cli.deliver(launch.pid, [resultFrame("ok")]);
      expect((await resultAt(cli.stream, index)).result).toBe("ok");
    };
    return { cli, session, start, finish };
  }

  test.each(["idle", "active"])("probes once after selecting a tier on an %s default session", async (state) => {
    const { cli, session, start, finish } = tieredSession("context-flags");
    const first = await start("default");
    expect(cli.launches()).toHaveLength(1);
    expect(first.args).not.toContain("--context-window");
    if (state === "idle") await finish(first, 0);
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "400000" } });
    if (state === "active") await finish(first, 0);
    const second = await start("selected");
    expect(second.pid).not.toBe(first.pid);
    expect(second.args[second.args.indexOf("--context-window") + 1]).toBe("400000");
    expect(second.args[second.args.indexOf("--autocompact") + 1]).toBe("auto");
    expect(cli.launches().filter((l) => l.args.includes("--help"))).toHaveLength(1);
    await finish(second, 1);
  });

  test("keeps chatting after a failed probe and retries on a new selection", async () => {
    const { cli, session, start, finish } = tieredSession("help-error");
    await finish(await start("default"), 0);
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "400000" } });
    const fallback = await start("fallback");
    expect(fallback.args).not.toContain("--context-window");
    expect(fallback.args).not.toContain("--autocompact");
    await finish(fallback, 1);
    const again = await start("again");
    expect(again.pid).toBe(fallback.pid);
    await finish(again, 2);
    expect(cli.launches().filter((l) => l.args.includes("--help"))).toHaveLength(1);
    expect(getCachedWorkBuddyCliFlags(resolveWorkBuddyPaths(cli.hostContext))).toBeNull();
    cli.host.env.WB_TEST_SCENARIO = "context-flags";
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "200000" } });
    const recovered = await start("recovered");
    expect(recovered.args[recovered.args.indexOf("--context-window") + 1]).toBe("200000");
    expect(cli.launches().filter((l) => l.args.includes("--help"))).toHaveLength(2);
    await finish(recovered, 3);
  });

  test("does not turn an explicit window into a legacy compression threshold", async () => {
    const { session, start, finish } = tieredSession("autocompact-only", "400000");
    const launch = await start("legacy");
    expect(launch.args).not.toContain("--context-window");
    expect(launch.args).not.toContain("--autocompact");
    expect(await session.rawControl("get_settings", {})).toMatchObject({ applied: { contextSize: null } });
    await finish(launch, 0);
  });

  test("rebinds the same window to a different model after the active turn", async () => {
    const { session, start, finish } = tieredSession("context-flags", "400000");
    const first = await start("before");
    expect(first.args[first.args.indexOf("--model") + 1]).toBe("hy3");
    await session.rawControl("set_model", { model: "wide" });
    await finish(first, 0);
    const next = await start("after");
    expect(next.pid).not.toBe(first.pid);
    expect(next.args[next.args.indexOf("--model") + 1]).toBe("wide");
    expect(next.args[next.args.indexOf("--context-window") + 1]).toBe("400000");
    await finish(next, 1);
  });

  test("keeps the active window when result modelUsage reports model capacity", async () => {
    const { cli, session, start } = tieredSession("context-flags", "200000");
    const first = await start("limited");
    const modelUsage = { hy3: { contextWindow: 500_000 } };
    cli.deliver(first.pid, [resultFrame("limited", { modelUsage, _meta: { "codebuddy.ai/contextUsed": 194_000 } })]);
    await resultAt(cli.stream, 0);
    expect(await session.contextUsage()).toMatchObject({ totalTokens: 194_000, maxTokens: 200_000 });
    expect(cli.stream.filter(f => f.subtype === "context_usage").at(-1)?.usage.maxTokens).toBe(200_000);

    const second = await start("actual");
    cli.deliver(second.pid, [
      { type: "system", subtype: "usage_update", _meta: { "codebuddy.ai/contextWindow": 180_000 } },
      resultFrame("actual", { modelUsage: { other: { contextWindow: 500_000 } } }),
    ]);
    await resultAt(cli.stream, 1);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 180_000 });

    await session.rawControl("apply_flag_settings", { settings: { contextSize: "default" } });
    const third = await start("default");
    cli.deliver(third.pid, [resultFrame("default", { modelUsage })]);
    await resultAt(cli.stream, 2);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 500_000 });
  });

  test("reports the new numeric threshold in the first idle context event", async () => {
    const { cli, session, start, finish } = tieredSession("numeric-autocompact", "400000");
    await finish(await start("before"), 0);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 400_000, autoCompactThreshold: 400_000 });
    const before = cli.stream.length;
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "200000" } });
    const event = cli.stream.slice(before).find((frame) => frame.subtype === "context_usage");
    expect(event?.usage).toMatchObject({ maxTokens: 200_000, autoCompactThreshold: 200_000 });
  });

  test("updates the default window after a live model switch and keeps same-model CLI data", async () => {
    const { cli, session, start } = tieredSession("context-flags");
    const first = await start("before");
    const change = session.rawControl("set_model", { model: "wide" });
    const switchRequest = await cli.incoming(control("set_model"), first.pid);
    cli.reply(switchRequest);
    await change;
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 200_000 });
    cli.deliver(first.pid, [resultFrame("old", { _meta: { "codebuddy.ai/contextWindow": 200_000 } })]);
    await resultAt(cli.stream, 0);
    expect(cli.stream.filter((f) => f.subtype === "context_usage").at(-1)?.usage.maxTokens).toBe(500_000);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 500_000 });
    const second = await start("after");
    expect(second.pid).toBe(first.pid);
    cli.deliver(second.pid, [resultFrame("real", { _meta: { "codebuddy.ai/contextWindow": 480_000 } })]);
    await resultAt(cli.stream, 1);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 480_000 });
    const same = session.rawControl("set_model", { model: "wide" });
    cli.reply(await cli.incoming((f) =>
      control("set_model")(f) && f.request_id !== switchRequest.frame.request_id, first.pid));
    await same;
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 480_000 });
  });

  test("passes --context-window and --autocompact auto on verified CLI, omits them on default, and keeps active turns uninterrupted", async () => {
    const cli = stubCli("context-flags", "cli");
    const models: WorkBuddyModelInfo[] = [
      {
        id: "wide",
        label: "Wide",
        isCustom: false,
        supportedEfforts: [],
        contextWindow: 1_000_000,
        defaultContextLength: 300_000,
        supportedContextLengths: [200_000, 300_000, 1_000_000],
      },
      {
        id: "narrow",
        label: "Narrow",
        isCustom: false,
        supportedEfforts: [],
        contextWindow: 200_000,
        defaultContextLength: 200_000,
        supportedContextLengths: [128_000, 200_000],
      },
    ];
    const session = new WorkBuddySession(
      cli.sessionContext({
        model: "wide",
        settings: { context: "1000000" },
        autocompact: 1_000_000,
      }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => models,
        getCachedCliFlags: () => ({ contextWindow: true, autocompact: true, autocompactAuto: true }),
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(session);

    // Initial turn uses selected context window and --autocompact auto without fabricating threshold.
    expect(await session.rawControl("get_settings", {})).toMatchObject({
      applied: { model: "wide", contextSize: "1000000" },
    });
    const initialUsage = await session.contextUsage();
    expect(initialUsage).toMatchObject({ maxTokens: 1_000_000, isAutoCompactEnabled: true });
    expect(initialUsage?.autoCompactThreshold).toBeUndefined();

    session.rawMessage(userFrame("turn-1"));
    const t1 = await cli.incoming(promptIs("turn-1"));
    const args1 = cli.launches()[0]!.args;
    expect(args1.slice(args1.indexOf("--context-window"), args1.indexOf("--context-window") + 2)).toEqual([
      "--context-window",
      "1000000",
    ]);
    expect(args1.slice(args1.indexOf("--autocompact"), args1.indexOf("--autocompact") + 2)).toEqual([
      "--autocompact",
      "auto",
    ]);

    // Switching contextSize during an active turn must NOT kill it or prematurely flip reported usage.
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "200000" } });
    expect(cli.launches()).toHaveLength(1);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 1_000_000, isAutoCompactEnabled: true });
    cli.deliver(t1.pid, [resultFrame("turn-1 done", { _meta: { "codebuddy.ai/contextWindow": 1_000_000 } })]);
    await resultAt(cli.stream, 0);
    await waitForExit(t1.pid);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 200_000, isAutoCompactEnabled: true });

    // Next turn restarts with the new context window.
    session.rawMessage(userFrame("turn-2"));
    const t2 = await cli.incoming(promptIs("turn-2"));
    expect(t2.pid).not.toBe(t1.pid);
    const args2 = cli.launches()[1]!.args;
    expect(args2.slice(args2.indexOf("--context-window"), args2.indexOf("--context-window") + 2)).toEqual([
      "--context-window",
      "200000",
    ]);
    expect(args2.slice(args2.indexOf("--autocompact"), args2.indexOf("--autocompact") + 2)).toEqual([
      "--autocompact",
      "auto",
    ]);
    cli.deliver(t2.pid, [resultFrame("turn-2 done")]);
    await resultAt(cli.stream, 1);

    // Resetting to default removes both flags and does not falsely claim autocompact status.
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "default" } });
    await waitForExit(t2.pid);
    expect(await session.rawControl("get_settings", {})).toMatchObject({
      applied: { model: "wide", contextSize: null },
    });
    const resetUsage = await session.contextUsage();
    expect(resetUsage?.maxTokens).toBe(300_000);
    expect(resetUsage?.isAutoCompactEnabled).toBeUndefined();

    session.rawMessage(userFrame("turn-3"));
    const t3 = await cli.incoming(promptIs("turn-3"));
    const args3 = cli.launches()[2]!.args;
    expect(args3).not.toContain("--context-window");
    expect(args3).not.toContain("--autocompact");
    cli.deliver(t3.pid, [resultFrame("turn-3 done")]);
    await resultAt(cli.stream, 2);

    // Switching from a 1M model to a 200K model drops an unsupported context tier and restarts cleanly.
    await session.rawControl("apply_flag_settings", { settings: { contextSize: "1000000" } });
    await waitForExit(t3.pid);
    session.rawMessage(userFrame("turn-4"));
    const t4 = await cli.incoming(promptIs("turn-4"));
    expect(cli.launches()[3]!.args).toContain("1000000");
    cli.deliver(t4.pid, [resultFrame("turn-4 done")]);
    await resultAt(cli.stream, 3);

    await session.rawControl("set_model", { model: "narrow" });
    await waitForExit(t4.pid);
    session.rawMessage(userFrame("turn-5"));
    const t5 = await cli.incoming(promptIs("turn-5"));
    const args5 = cli.launches()[4]!.args;
    expect(args5).toContain("narrow");
    expect(args5).not.toContain("--context-window");
    expect(args5).not.toContain("--autocompact");
    cli.deliver(t5.pid, [resultFrame("turn-5 done")]);
    await resultAt(cli.stream, 4);
  });

  test("omits --context-window and --autocompact on legacy CLI without help support and chats normally", async () => {
    clearWorkBuddyCliFlagsCache();
    const cli = stubCli("legacy-help", "cli");
    const session = new WorkBuddySession(
      cli.sessionContext({
        model: "hy3",
        settings: { context: "300000" },
        autocompact: 300_000,
      }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "hy3",
            label: "Hy3",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 400_000,
            defaultContextLength: 200_000,
            supportedContextLengths: [200_000, 300_000, 400_000],
          },
        ],
        getDefaultModel: () => "hy3",
      },
    );
    testSessions.add(session);

    session.rawMessage(userFrame("legacy-chat"));
    const req = await cli.incoming(promptIs("legacy-chat"));
    const chatLaunch = cli.launches().find((l) => l.pid === req.pid)!;
    expect(chatLaunch.args).not.toContain("--context-window");
    expect(chatLaunch.args).not.toContain("--autocompact");
    expect(cli.launches().filter((l) => l.args.includes("--help"))).toHaveLength(1);
    cli.deliver(req.pid, [resultFrame("legacy ok")]);
    expect((await resultAt(cli.stream, 0)).result).toBe("legacy ok");

    // A second turn reuses the cached flag probe without spawning --help again.
    session.rawMessage(userFrame("legacy-chat-2"));
    await cli.incoming(promptIs("legacy-chat-2"), req.pid);
    cli.deliver(req.pid, [resultFrame("legacy ok 2")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("legacy ok 2");
    expect(cli.launches().filter((l) => l.args.includes("--help"))).toHaveLength(1);
    clearWorkBuddyCliFlagsCache();
  });

  test("preserves resumed session context setting without letting stale store extras overwrite it", async () => {
    const cli = stubCli("context-flags", "cli");
    cli.host.readStoreChain = async () => ({
      chain: [userFrame("old-turn")],
      extras: [
        {
          type: "kernel-session",
          kernelId: "workbuddy",
          remoteSessionId: "resume-ctx-123",
          contextWindow: 200_000,
          contextUsed: 12_000,
        },
      ],
    });
    const session = new WorkBuddySession(
      cli.sessionContext({
        model: "wide",
        settings: { context: "400000" },
        resume: { id: "resume-ctx-123" },
      }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "wide",
            label: "Wide",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 1_000_000,
            defaultContextLength: 200_000,
            supportedContextLengths: [200_000, 400_000, 1_000_000],
          },
        ],
        getCachedCliFlags: () => ({ contextWindow: true, autocompact: true, autocompactAuto: true }),
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(session);

    await session.rawControl("initialize", {});
    expect(await session.contextUsage()).toMatchObject({
      totalTokens: 12_000,
      maxTokens: 400_000,
      isAutoCompactEnabled: true,
    });
    session.rawMessage(userFrame("resume-next"));
    const req = await cli.incoming(promptIs("resume-next"));
    const args = cli.launches()[0]!.args;
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual([
      "--resume",
      "resume-ctx-123",
    ]);
    expect(args.slice(args.indexOf("--context-window"), args.indexOf("--context-window") + 2)).toEqual([
      "--context-window",
      "400000",
    ]);
    cli.deliver(req.pid, [resultFrame("resumed with 400k")]);
    await resultAt(cli.stream, 0);
  });

  test("does not reuse modern CLI flags after switching cliPath to an unsupported legacy binary in the same session", async () => {
    clearWorkBuddyCliFlagsCache();
    const cli = stubCli("context-flags", "cli");
    const legacyEntry = join(cli.root, "legacy-cli.cjs");
    writeFileSync(legacyEntry, CLI_FIXTURE.replace("scenario === 'context-flags' || scenario === 'panel-auth-context'", "false"));

    const session = new WorkBuddySession(
      cli.sessionContext({
        model: "wide",
        settings: { context: "400000" },
      }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "wide",
            label: "Wide",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 1_000_000,
            defaultContextLength: 200_000,
            supportedContextLengths: [200_000, 400_000, 1_000_000],
          },
        ],
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(session);

    session.rawMessage(userFrame("modern-turn"));
    const t1 = await cli.incoming(promptIs("modern-turn"));
    const modernArgs = cli.launches().find((l) => l.pid === t1.pid)!.args;
    expect(modernArgs.slice(modernArgs.indexOf("--context-window"), modernArgs.indexOf("--context-window") + 2)).toEqual([
      "--context-window",
      "400000",
    ]);
    expect(modernArgs.slice(modernArgs.indexOf("--autocompact"), modernArgs.indexOf("--autocompact") + 2)).toEqual([
      "--autocompact",
      "auto",
    ]);
    cli.deliver(t1.pid, [resultFrame("modern ok")]);
    await resultAt(cli.stream, 0);

    // Switch cliPath to the older binary that lacks --context-window and --autocompact.
    cli.host.config.cliPath = legacyEntry;
    session.refreshRuntimeConfig();
    await waitForExit(t1.pid);

    session.rawMessage(userFrame("legacy-turn"));
    const t2 = await cli.incoming(promptIs("legacy-turn"));
    const legacyArgs = cli.launches().find((l) => l.pid === t2.pid)!.args;
    expect(legacyArgs).not.toContain("--context-window");
    expect(legacyArgs).not.toContain("--autocompact");
    cli.deliver(t2.pid, [resultFrame("legacy ok")]);
    await resultAt(cli.stream, 1);
    clearWorkBuddyCliFlagsCache();
  });

  test("omits sub-32K --context-window values and uses numeric --autocompact when auto is not advertised", async () => {
    clearWorkBuddyCliFlagsCache();
    const numericCli = stubCli("numeric-autocompact", "cli");
    const numericSession = new WorkBuddySession(
      numericCli.sessionContext({
        model: "wide",
        settings: { context: "200000" },
      }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "wide",
            label: "Wide",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 400_000,
            supportedContextLengths: [200_000, 400_000],
          },
        ],
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(numericSession);
    numericSession.rawMessage(userFrame("numeric-turn"));
    const n1 = await numericCli.incoming(promptIs("numeric-turn"));
    const numericArgs = numericCli.launches().find((l) => l.pid === n1.pid)!.args;
    expect(numericArgs.slice(numericArgs.indexOf("--context-window"), numericArgs.indexOf("--context-window") + 2)).toEqual([
      "--context-window",
      "200000",
    ]);
    expect(numericArgs.slice(numericArgs.indexOf("--autocompact"), numericArgs.indexOf("--autocompact") + 2)).toEqual([
      "--autocompact",
      "200000",
    ]);
    expect(numericArgs).not.toContain("auto");
    numericCli.deliver(n1.pid, [resultFrame("numeric ok")]);
    await resultAt(numericCli.stream, 0);

    const tinyCli = stubCli("context-flags", "cli");
    const tinySession = new WorkBuddySession(
      tinyCli.sessionContext({
        model: "tiny",
        settings: { context: "16000" },
      }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "tiny",
            label: "Tiny",
            isCustom: true,
            supportedEfforts: [],
            contextWindow: 24_000,
          },
        ],
        getDefaultModel: () => "tiny",
      },
    );
    testSessions.add(tinySession);
    expect(await tinySession.rawControl("get_settings", {})).toMatchObject({
      applied: { model: "tiny", contextSize: null },
    });
    tinySession.rawMessage(userFrame("tiny-turn"));
    const t1 = await tinyCli.incoming(promptIs("tiny-turn"));
    const tinyArgs = tinyCli.launches().find((l) => l.pid === t1.pid)!.args;
    expect(tinyArgs).not.toContain("--context-window");
    expect(tinyArgs).not.toContain("--autocompact");
    tinyCli.deliver(t1.pid, [resultFrame("tiny ok")]);
    await resultAt(tinyCli.stream, 0);
    clearWorkBuddyCliFlagsCache();
  });

  test("caps merged BYOK tiers to live limits and rejects tierless or empty-metadata models while keeping legacy autocompact", async () => {
    const custom: WorkBuddyModelInfo[] = [
      {
        id: "custom-local:capped",
        label: "Capped",
        isCustom: true,
        supportedEfforts: [],
        contextWindow: 400_000,
        defaultContextLength: 400_000,
        supportedContextLengths: [200_000, 400_000],
      },
    ];
    const live: WorkBuddyModelInfo[] = [
      {
        id: "custom-local:capped",
        label: "Capped",
        isCustom: true,
        supportedEfforts: [],
        contextWindow: 200_000,
      },
      {
        id: "tierless-500k",
        label: "Tierless 500K",
        isCustom: false,
        supportedEfforts: [],
        contextWindow: 500_000,
      },
      {
        id: "tiered-400k",
        label: "Tiered 400K",
        isCustom: false,
        supportedEfforts: [],
        contextWindow: 400_000,
        defaultContextLength: 200_000,
        supportedContextLengths: [200_000, 400_000],
      },
    ];
    const merged = mergeAndSortModels(custom, live, new Map());
    const capped = merged.find((m) => m.id === "custom-local:capped")!;
    expect(capped.contextWindow).toBe(200_000);
    expect(capped.defaultContextLength).toBeUndefined();
    expect(capped.supportedContextLengths).toEqual([200_000]);
    expect(getEffectiveContextTiers(capped)).toEqual([]);
    expect(resolveSupportedContextTier(capped, 400_000)).toBeNull();
    expect(toModelListResult(merged, null, "zh", "cli", { supportsContextWindow: true }).contextsByModel?.["custom-local:capped"]).toBeUndefined();
    expect(getEffectiveContextTiers({ contextWindow: 400_000, supportedContextLengths: [200_000, 200_000.5] })).toEqual([]);

    // Switching from tiered 400K to tierless 500K must NOT carry 400K forward.
    const cli = stubCli("context-flags", "cli");
    const session = new WorkBuddySession(
      cli.sessionContext({ model: "tiered-400k", settings: { context: "400000" } }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => merged,
        getCachedCliFlags: () => ({ contextWindow: true, autocompact: true, autocompactAuto: true }),
        getDefaultModel: () => "tiered-400k",
      },
    );
    testSessions.add(session);
    session.rawMessage(userFrame("t1"));
    const p1 = await cli.incoming(promptIs("t1"));
    expect(cli.launches()[0]!.args).toContain("--context-window");
    cli.deliver(p1.pid, [resultFrame("ok1")]);
    await resultAt(cli.stream, 0);

    await session.rawControl("set_model", { model: "tierless-500k" });
    await waitForExit(p1.pid);
    session.rawMessage(userFrame("t2"));
    const p2 = await cli.incoming(promptIs("t2"));
    const args2 = cli.launches()[1]!.args;
    expect(args2).not.toContain("--context-window");
    expect(args2).not.toContain("--autocompact");
    cli.deliver(p2.pid, [resultFrame("ok2")]);
    await resultAt(cli.stream, 1);

    // Switching to an unknown model with empty metadata also keeps context flags omitted.
    const switchMissing = session.rawControl("set_model", { model: "missing-meta" });
    const setModelReq = await cli.incoming(control("set_model"), p2.pid);
    cli.reply(setModelReq, {});
    await switchMissing;
    session.rawMessage(userFrame("t3"));
    const p3 = await cli.incoming(promptIs("t3"), p2.pid);
    const args3 = cli.launches().find((l) => l.pid === p3.pid)!.args;
    expect(args3).not.toContain("--context-window");
    expect(args3).not.toContain("--autocompact");
    cli.deliver(p3.pid, [resultFrame("ok3")]);
    await resultAt(cli.stream, 2);

    // Standalone legacy ctx.autocompact (without settings.context) stays compatible.
    const legacyCli = stubCli("autocompact-only", "cli");
    const legacySession = new WorkBuddySession(
      legacyCli.sessionContext({ model: "tierless-500k", autocompact: 300_000 }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => merged,
        getCachedCliFlags: () => ({ contextWindow: false, autocompact: true, autocompactAuto: false }),
        getDefaultModel: () => "tierless-500k",
      },
    );
    testSessions.add(legacySession);
    legacySession.rawMessage(userFrame("legacy-ac"));
    const lp = await legacyCli.incoming(promptIs("legacy-ac"));
    const legacyArgs = legacyCli.launches()[0]!.args;
    expect(legacyArgs).not.toContain("--context-window");
    expect(legacyArgs.slice(legacyArgs.indexOf("--autocompact"), legacyArgs.indexOf("--autocompact") + 2)).toEqual([
      "--autocompact",
      "300000",
    ]);
    legacyCli.deliver(lp.pid, [resultFrame("legacy-ac ok")]);
    await resultAt(legacyCli.stream, 0);
  });

  test("syncs cold-start 400K window after --help probe and respects real CLI-reported window", async () => {
    clearWorkBuddyCliFlagsCache();
    const cli = stubCli("context-flags", "cli");
    const session = new WorkBuddySession(
      cli.sessionContext({ model: "wide", settings: { context: "400000" } }),
      {
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "wide",
            label: "Wide",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 1_000_000,
            defaultContextLength: 200_000,
            supportedContextLengths: [200_000, 400_000, 1_000_000],
          },
        ],
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(session);
    // Before probing --help, reported window reflects model default.
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 200_000 });

    session.rawMessage(userFrame("cold-turn"));
    const p1 = await cli.incoming(promptIs("cold-turn"));
    const chatLaunch = cli.launches().find((l) => l.pid === p1.pid)!;
    expect(chatLaunch.args.slice(chatLaunch.args.indexOf("--context-window"), chatLaunch.args.indexOf("--context-window") + 2)).toEqual([
      "--context-window",
      "400000",
    ]);
    // Once initialized, usage immediately reflects the actual launched 400K window.
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 400_000, isAutoCompactEnabled: true });
    // Real window reported by CLI overrides the estimate.
    cli.deliver(p1.pid, [resultFrame("real window", { _meta: { "codebuddy.ai/contextWindow": 360_000 } })]);
    await resultAt(cli.stream, 0);
    expect(await session.contextUsage()).toMatchObject({ maxTokens: 360_000, isAutoCompactEnabled: true });
    clearWorkBuddyCliFlagsCache();
  });

  test("rechecks authGeneration and config signature after --help probe inside spawnChild", async () => {
    clearWorkBuddyCliFlagsCache();
    const cli = stubCli("context-flags", "cli");
    const slowEntry = join(cli.root, "slow-help.cjs");
    const gateFile = join(cli.root, "help-release");
    const startedFile = join(cli.root, "help-started");
    writeFileSync(
      slowEntry,
      `const fs = require('node:fs');
if (process.argv.includes('--help')) {
  fs.writeFileSync(${JSON.stringify(startedFile)}, '1');
  const wait = () => {
    if (fs.existsSync(${JSON.stringify(gateFile)})) {
      process.stdout.write('  --context-window <tokens>\\n  --autocompact <auto|tokens>\\n');
      process.exit(0);
    }
    setTimeout(wait, 10);
  };
  wait();
} else {
  ${CLI_FIXTURE}
}`,
    );
    cli.host.config.cliPath = slowEntry;

    // Case 1: Account disabled while --help probe is in flight must never spawn old account.
    let disabled = false;
    let prepareCalls = 0;
    const authSession = new WorkBuddySession(
      cli.sessionContext({ model: "wide", settings: { context: "400000" } }),
      {
        prepareLaunch: async () => {
          prepareCalls++;
          if (disabled) throw new Error("This session's account is unavailable.");
          return { host: cli.hostContext, paths: resolveWorkBuddyPaths(cli.hostContext) };
        },
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "wide",
            label: "Wide",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 1_000_000,
            supportedContextLengths: [200_000, 400_000],
          },
        ],
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(authSession);
    authSession.rawMessage(userFrame("blocked-turn"));
    await waitFor("help probe started", () => existsSync(startedFile));
    disabled = true;
    authSession.refreshAuth();
    writeFileSync(gateFile, "1");
    const blockedResult = await resultAt(cli.stream, 0);
    expect(blockedResult.is_error).toBe(true);
    expect(blockedResult.result).toContain("unavailable");
    expect(prepareCalls).toBe(2);
    expect(cli.launches().filter((l) => !l.args.includes("--help"))).toHaveLength(0);

    // Case 2: cliPath changed while --help probe is in flight switches to the new binary.
    clearWorkBuddyCliFlagsCache();
    rmSync(startedFile, { force: true });
    rmSync(gateFile, { force: true });
    const legacyEntry = join(cli.root, "switched-legacy.cjs");
    writeFileSync(
      legacyEntry,
      CLI_FIXTURE.replace("scenario === 'context-flags' || scenario === 'panel-auth-context'", "false"),
    );
    const configSession = new WorkBuddySession(
      cli.sessionContext({ model: "wide", settings: { context: "400000" } }),
      {
        prepareLaunch: async () => ({ host: cli.hostContext, paths: resolveWorkBuddyPaths(cli.hostContext) }),
        getCachedCommands: () => [],
        getCachedModels: () => [
          {
            id: "wide",
            label: "Wide",
            isCustom: false,
            supportedEfforts: [],
            contextWindow: 1_000_000,
            supportedContextLengths: [200_000, 400_000],
          },
        ],
        getDefaultModel: () => "wide",
      },
    );
    testSessions.add(configSession);
    configSession.rawMessage(userFrame("switch-turn"));
    await waitFor("second help probe started", () => existsSync(startedFile));
    cli.host.config.cliPath = legacyEntry;
    writeFileSync(gateFile, "1");
    const switched = await cli.incoming(promptIs("switch-turn"));
    const switchedLaunch = cli.launches().find((l) => l.pid === switched.pid)!;
    expect(switchedLaunch.args).not.toContain("--context-window");
    expect(switchedLaunch.args).not.toContain("--autocompact");
    cli.deliver(switched.pid, [resultFrame("switched ok")]);
    expect((await resultAt(cli.stream, 1)).result).toBe("switched ok");
    clearWorkBuddyCliFlagsCache();
  });
});
