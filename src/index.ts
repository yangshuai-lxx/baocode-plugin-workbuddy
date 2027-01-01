import { execFile, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";
import {
  defineKernel,
  type AuxiliaryPromptParams,
  type HealthCheckResult,
  type KernelCapability,
  type KernelHostContext,
  type KernelSessionContext,
  type ModelListResult,
  type PluginActionResult,
  type PluginStatusPanel,
} from "@baocode/kernel-sdk";
import {
  accountsFor,
  createAccountsHandler,
  resetAccounts,
  runAccountAction,
} from "./accounts.ts";
import type { BillingTarget } from "./billing.ts";
import { byokCard, runByokAction, syncCustomModels } from "./byok.ts";
import { CLI_INSTALL_GUIDE, installCli } from "./install.ts";
import { prepareProfile, profileFor } from "./profiles.ts";
import { Rewards } from "./rewards.ts";
import {
  clearWindowsRegistryCache,
  clearWorkBuddyCliFlagsCache,
  describeEnvProxyUrl,
  describeHostProxyUrl,
  detectWorkBuddyCliFlags,
  getCachedWorkBuddyCliFlags,
  hasResolvedCli,
  mergeAndSortModels,
  probeWorkBuddyCli,
  readCustomModels,
  readModelOffers,
  readSnapshotFallbackModels,
  resolveCliEdition,
  resolvePreferredDefaultModel,
  resolveProxyMode,
  resolveRuntimeMode,
  resolveWorkBuddyPaths,
  stripProxyEnv,
  toModelListResult,
  WORKBUDDY_DOCS_URL,
  type WorkBuddyModelInfo,
  type WorkBuddyPaths,
} from "./runtime.ts";
import { buildHealthResult, buildStatusPanel } from "./status.ts";
import {
  cleanupStaleMcpTempFiles,
  runWorkBuddyAuxiliaryPrompt,
  WorkBuddySession,
} from "./transport.ts";

export const WORKBUDDY_CAPABILITIES: readonly KernelCapability[] = [
  "model", "mode", "permission", "effort", "contextSize", "commands", "context", "usage", "queue",
  "watchEdits", "rewind", "rename", "images", "mcp", "subagents", "auxiliary",
  "auth", "accounts", "quota", "actions", "statusPanel", "claudeStream",
];

const PROBE_CACHE_TTL_MS = 60_000;
const FAST_RPC_BUDGET_MS = 3_500;
const QUOTA_TTL_MS = 5 * 60_000;

interface Catalog {
  models: WorkBuddyModelInfo[];
  commands: Array<{ name: string; description?: string }>;
  currentModelId: string | null;
  lastProbeAt: number;
  probe?: Promise<boolean>;
  controller?: AbortController;
}

// One host process serves many sessions. Never use another account's probe,
// commands, default model or login just because its request finished last.
const catalogs = new Map<string, Catalog>();
const activeSessions = new Map<WorkBuddySession, { accountId: string | null }>();
const auxiliary = new Set<{ accountId: string | null }>();
let rewards: Rewards | undefined;
let unsubConfig: (() => void) | undefined;
let lifetime = new AbortController();
let editingModels = false;
let updatesExpanded = false;

function resetCatalogs(): void {
  for (const catalog of catalogs.values()) catalog.controller?.abort();
  catalogs.clear();
  clearWindowsRegistryCache();
}

function current(ctx: KernelHostContext) {
  const base = resolveWorkBuddyPaths(ctx);
  const store = accountsFor(ctx, base.backend ?? undefined);
  return { base, store, slot: store.current() };
}

type Source = ReturnType<typeof current>;

function requireAvailableAccount(ctx: KernelHostContext, source: Source, model?: string): void {
  if (source.slot || !source.store.slots.length) return;
  // No eligible account: only an explicitly configured local provider can run.
  const custom = readCustomModels(source.base.configDir);
  const desired = model && model !== "default" ? model : resolvePreferredDefaultModel(ctx, custom);
  if (custom.some(m => m.id === desired)) return;
  throw new Error(ctx.locale.startsWith("zh")
    ? "当前没有可用账号。请检查账号是否已启用、登录有效且积分充足。"
    : "No available WorkBuddy account. Check sign-in, enabled accounts and Credits.");
}

function catalogFor(ctx: KernelHostContext, { base, slot }: Source): Catalog {
  const key = `${base.backend}:${base.backend === "cli" ? resolveCliEdition(ctx.config) : "desktop"}:${slot?.id ?? "anonymous"}`;
  const existing = catalogs.get(key);
  if (existing) return existing;

  const custom = readCustomModels(base.configDir);
  const local = slot && readSnapshotFallbackModels(profileFor(ctx, slot, base).paths.configDir, null, ctx.locale);
  const snap = local?.models.length ? local : readSnapshotFallbackModels(base.configDir, base.cliDir, ctx.locale);
  const catalog: Catalog = {
    models: mergeAndSortModels(custom, [], snap.meta, snap.paidLines, snap.models),
    commands: [], currentModelId: null, lastProbeAt: 0,
  };
  catalogs.set(key, catalog);
  return catalog;
}

function currentOffers(ctx: KernelHostContext, { base, slot, store }: Source) {
  // current() already verifies the active slot's identity and CLI site.
  if (slot?.kind !== "oauth" || slot.backend !== base.backend ||
      (base.backend === "cli" && store.edition !== resolveCliEdition(ctx.config))) return;
  const uid = store.oauthInfo(slot)?.uid;
  if (!uid) return;
  try {
    return readModelOffers(profileFor(ctx, slot, base).paths.configDir, uid);
  } catch {
    return;
  }
}

function modelList(ctx: KernelHostContext, source: Source): ModelListResult {
  const catalog = catalogFor(ctx, source);
  const cliFlags = getCachedWorkBuddyCliFlags(source.base);
  return toModelListResult(
    catalog.models,
    source.slot?.label ?? null,
    ctx.locale,
    source.base.backend,
    { supportsContextWindow: cliFlags?.contextWindow === true, offers: currentOffers(ctx, source) },
  );
}

function refreshFromCli(ctx: KernelHostContext, source: Source, force: boolean): Promise<boolean> {
  const { base, slot } = source;
  const catalog = catalogFor(ctx, source);
  if (!hasResolvedCli(base)) return Promise.resolve(false);
  if (catalog.probe) return catalog.probe;
  if (!force && Date.now() - catalog.lastProbeAt < PROBE_CACHE_TTL_MS) return Promise.resolve(true);
  const controller = new AbortController();
  catalog.controller = controller;
  catalog.probe = (async () => {
    const { host, paths } = await prepareProfile(ctx, slot, base);
    if (controller.signal.aborted) return false;
    const prevFlags = getCachedWorkBuddyCliFlags(paths);
    const [probe, cliFlags] = await Promise.all([
      probeWorkBuddyCli(host, paths, 15_000, controller.signal),
      detectWorkBuddyCliFlags(host, paths, 5_000, controller.signal),
    ]);
    if (controller.signal.aborted) return false;
    const flagsChanged =
      prevFlags?.contextWindow !== cliFlags.contextWindow ||
      prevFlags?.autocompact !== cliFlags.autocompact ||
      prevFlags?.autocompactAuto !== cliFlags.autocompactAuto;
    if (!probe.succeeded) {
      if (flagsChanged && source.store.current()?.id === slot?.id) {
        const latest = current(ctx);
        ctx.reportModelsUpdated(modelList(ctx, latest));
      }
      return false;
    }
    if (!slot && !probe.signedIn && catalog.models.length && !probe.models.some(m => m.isCustom)) {
      // An anonymous desktop probe can only see its bundled static catalog.
      // Keep the locally seeded offline catalog when it has more recent models.
      if (base.backend !== "desktop" || catalog.models.length <= probe.models.length) catalog.models = probe.models;
    } else {
      catalog.models = probe.models;
    }
    catalog.commands = probe.commands;
    catalog.currentModelId = probe.currentModelId;
    catalog.lastProbeAt = Date.now();
    if (source.store.current()?.id === slot?.id) {
      ctx.reportModelsUpdated(modelList(ctx, source));
      ctx.reportStatusUpdated(buildCurrentStatus(ctx, source));
    }
    return true;
  })().catch(() => {
    if (!controller.signal.aborted) ctx.log("warn", "Could not refresh this WorkBuddy profile's models; keeping the cached list.");
    return false;
  }).finally(() => {
    catalog.probe = undefined;
    catalog.controller = undefined;
  });
  return catalog.probe;
}

// A cold CLI or an offline billing service must not hold up the host's short
// status and model RPCs. Late results are pushed through the same host hooks.
async function withinBudget(task: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([task, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FAST_RPC_BUDGET_MS);
      timer.unref?.();
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function quotaFor({ slot, store }: Source) {
  const quota = slot?.kind === "oauth" ? store.quotaFor(slot.id) : null;
  return {
    account: slot?.label ?? null,
    updatedAt: quota?.updatedAt ?? Date.now(),
    groups: quota?.groups ?? [],
  };
}

function buildCurrentStatus(ctx: KernelHostContext, source = current(ctx)): PluginStatusPanel {
  const { base, store, slot } = source;
  const { models, currentModelId } = catalogFor(ctx, source);
  const quota = slot?.kind === "oauth" ? store.quotaFor(slot.id) : null;
  return buildStatusPanel({
    paths: base,
    account: slot,
    models,
    offers: currentOffers(ctx, source),
    updatesExpanded,
    defaultModel: resolvePreferredDefaultModel(ctx, models, currentModelId),
    mode: resolveRuntimeMode(ctx.config),
    cliEdition: resolveCliEdition(ctx.config),
    network: {
      proxyMode: resolveProxyMode(ctx.config),
      hostProxyUrl: describeHostProxyUrl(ctx.proxyEnv),
      envProxyUrl: describeEnvProxyUrl(ctx.env),
    },
    credits: {
      remaining: quota?.remaining ?? null,
      groups: quota?.groups ?? [],
      updatedAt: quota?.updatedAt,
      hasDetails: store.hasDetails,
      expanded: store.detailsExpanded,
      hasOAuth: store.slots.some(s => s.kind === "oauth" && s.enabled && store.isSignedIn(s)),
    },
    checkin: rewards?.card(),
    byok: byokCard(base.configDir, "promptForm" in ctx && typeof ctx.promptForm === "function"),
  });
}

function reportAccountStatus(ctx: KernelHostContext, source = current(ctx)): void {
  ctx.reportAccountsUpdated?.(source.store.snapshot());
  ctx.reportQuotaUpdated?.(quotaFor(source));
  ctx.reportStatusUpdated(buildCurrentStatus(ctx, source));
}

function billingTargets(ctx: KernelHostContext): BillingTarget[] {
  const { base, store } = current(ctx);
  if (!base.backend) return [];
  const edition = base.backend === "cli" ? resolveCliEdition(ctx.config) : undefined;
  return store.slots.filter(s => s.enabled && s.kind === "oauth" && store.isSignedIn(s)).map(slot => ({
    id: slot.id, label: slot.label, backend: slot.backend,
    edition: slot.edition ?? (slot.backend === "cli" ? edition : undefined),
    authFile: profileFor(ctx, slot, base).authFile,
    modelNames: catalogFor(ctx, { base, slot, store }).models.filter(m => !m.isCustom).flatMap(m => [m.id, m.label]),
  }));
}

function rewardsFor(ctx: KernelHostContext): Rewards {
  return rewards ??= new Rewards(ctx, {
    targets: () => billingTargets(ctx),
    onQuota(target, summary) {
      const store = accountsFor(ctx, target.backend);
      store.setQuota(target.id, { remaining: summary.remaining, groups: summary.groups, updatedAt: Date.now() });
    },
    changed: () => reportAccountStatus(ctx),
  });
}

function accountChanged(ctx: KernelHostContext): void {
  resetCatalogs();
  const source = current(ctx);
  for (const slot of source.store.slots) {
    if (!slot.enabled) rewards?.cancelAccount(slot.id);
  }
  for (const [session, binding] of activeSessions) {
    if (!binding.accountId || !source.store.slots.some(s => s.id === binding.accountId && s.enabled && source.store.isSignedIn(s))) {
      session.refreshAuth();
    }
  }
  if (unsubConfig) rewardsFor(ctx).start();
  ctx.reportModelsUpdated(modelList(ctx, source));
  reportAccountStatus(ctx, source);
  void refreshFromCli(ctx, source, true);
}

const accountHooks = {
  get signal() { return lifetime.signal; },
  changed: accountChanged,
  beforeRemove(id: string) {
    for (const [key, catalog] of catalogs) {
      if (key.endsWith(`:${id}`)) catalog.controller?.abort();
    }
    for (const [session, binding] of activeSessions) {
      if (binding.accountId === id) session.refreshAuth();
    }
    rewards?.cancelAccount(id);
  },
  inUse(id: string) {
    for (const [session, binding] of activeSessions) {
      if (binding.accountId === id && session.isBusy) return true;
    }
    return [...auxiliary].some(request => request.accountId === id);
  },
  refreshQuota(ctx: KernelHostContext, id?: string, signal?: AbortSignal) {
    return rewardsFor(ctx).refresh(id, signal);
  },
};

async function changeCustomModel(ctx: KernelHostContext, id: string, signal: AbortSignal): Promise<PluginActionResult> {
  if (editingModels) return { ok: false, message: { en: "Finish editing the current model first.", zh: "请先完成当前模型的编辑。" } };
  editingModels = true;
  try {
    const { base, store } = current(ctx);
    const result = await runByokAction(ctx, base.configDir, id, signal);
    if (!result.ok || signal.aborted) return result;
    let failed = false;
    for (const slot of [null, ...store.slots]) {
      try {
        const target = profileFor(ctx, slot, base).paths.configDir;
        if (existsSync(target)) syncCustomModels(base.configDir, target);
      } catch {
        failed = true;
      }
    }
    resetCatalogs();
    for (const session of activeSessions.keys()) session.refreshAuth();
    const source = current(ctx);
    ctx.reportModelsUpdated(modelList(ctx, source));
    ctx.reportStatusUpdated(buildCurrentStatus(ctx, source));
    void refreshFromCli(ctx, source, true);
    if (failed) return {
      ok: false, refreshStatus: true, refreshModels: true,
      message: { en: "Saved, but some account copies could not be updated. Check profile permissions.", zh: "已保存，但部分账号的模型副本未能更新，请检查目录权限。" },
    };
    return result;
  } finally {
    editingModels = false;
  }
}

async function openWorkBuddyApp(ctx: KernelHostContext, paths: WorkBuddyPaths): Promise<PluginActionResult> {
  const isMac = process.platform === "darwin";
  const target = isMac ? paths.appPath : paths.appExecutable;
  try {
    const stat = target ? statSync(target, { throwIfNoEntry: false }) : undefined;
    const found = isMac ? target?.toLowerCase().endsWith(".app") && stat?.isDirectory() : stat?.isFile();
    if (!target || !found) {
      return {
        ok: false,
        message: {
          en: "Could not find the WorkBuddy desktop app. Check the configured installation path.",
          zh: "未找到 WorkBuddy 桌面端，请检查配置的安装路径。",
        },
      };
    }
    const env = stripProxyEnv(ctx.env, ctx.proxyEnv);
    if (isMac) {
      await promisify(execFile)("open", ["-a", target], { env });
    } else {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(target, [], { env, detached: true, stdio: "ignore" });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    }
    return { ok: true, message: { en: "Opened WorkBuddy.", zh: "已打开 WorkBuddy。" } };
  } catch {
    return { ok: false, message: { en: "Failed to launch WorkBuddy.", zh: "启动 WorkBuddy 失败。" } };
  }
}

export default defineKernel({
  capabilities: [...WORKBUDDY_CAPABILITIES],
  accounts: createAccountsHandler(accountHooks),

  initialize(ctx) {
    cleanupStaleMcpTempFiles(ctx.pluginDataDir);
    catalogFor(ctx, current(ctx));
    unsubConfig?.();
    unsubConfig = ctx.onConfigUpdated(() => {
      lifetime.abort();
      lifetime = new AbortController();
      rewards?.stop();
      resetCatalogs();
      for (const session of activeSessions.keys()) session.refreshRuntimeConfig();
      rewardsFor(ctx).start();
      const source = current(ctx);
      ctx.reportModelsUpdated(modelList(ctx, source));
      reportAccountStatus(ctx, source);
    });
    rewardsFor(ctx).start();
  },

  warm(ctx) {
    catalogFor(ctx, current(ctx));
    rewardsFor(ctx).start();
  },

  async shutdown() {
    updatesExpanded = false;
    unsubConfig?.();
    unsubConfig = undefined;
    lifetime.abort();
    lifetime = new AbortController();
    rewards?.stop();
    rewards = undefined;
    resetCatalogs();
    clearWorkBuddyCliFlagsCache();
    resetAccounts();
    const sessions = [...activeSessions.keys()];
    activeSessions.clear();
    await Promise.allSettled(sessions.map(session => session.dispose()));
  },

  async checkHealth(ctx): Promise<HealthCheckResult> {
    const { base, slot, store } = current(ctx);
    if (slot?.kind === "apiKey") await store.checkKey(ctx, slot);
    return buildHealthResult(base, store.current(), readCustomModels(base.configDir), process.platform, resolveRuntimeMode(ctx.config));
  },

  async getModels(ctx, opts): Promise<ModelListResult> {
    const source = current(ctx);
    await withinBudget(refreshFromCli(ctx, source, opts?.refresh === true));
    return modelList(ctx, current(ctx));
  },

  async getStatus(ctx, opts): Promise<PluginStatusPanel> {
    const source = current(ctx);
    if (opts?.refresh || !catalogFor(ctx, source).models.length) {
      await withinBudget(refreshFromCli(ctx, source, opts?.refresh === true));
    }
    return buildCurrentStatus(ctx);
  },

  async getQuota(ctx, opts) {
    const { store, slot } = current(ctx);
    if (slot?.kind === "oauth") {
      const last = store.quotaFor(slot.id)?.updatedAt ?? 0;
      if (opts?.refresh || Date.now() - last >= QUOTA_TTL_MS) {
        await withinBudget(rewardsFor(ctx).refresh(slot.id));
      }
    }
    return quotaFor(current(ctx));
  },

  async runAction(ctx, id, params, signal): Promise<PluginActionResult> {
    const actionSignal = AbortSignal.any([signal, lifetime.signal]);
    if (actionSignal.aborted) return { ok: false, message: { en: "Cancelled.", zh: "已取消。" } };
    try {
      if (id === "sign-in" || id === "sign-out" || id === "add-api-key") {
        return await runAccountAction(ctx, id, params ?? {}, actionSignal, accountHooks);
      }
      if (id === "byok-add" || id.startsWith("byok-edit:") || id.startsWith("byok-remove:")) {
        return await changeCustomModel(ctx, id, actionSignal);
      }
      if (id === "refresh-credits") return await rewardsFor(ctx).refresh(undefined, actionSignal);
      if (id === "toggle-updates") {
        updatesExpanded = !updatesExpanded;
        ctx.reportStatusUpdated(buildCurrentStatus(ctx));
        return { ok: true };
      }
      if (id === "toggle-credits") {
        const source = current(ctx);
        source.store.setDetails(!source.store.detailsExpanded);
        reportAccountStatus(ctx, source);
        return { ok: true, accounts: source.store.snapshot() };
      }
      if (id === "checkin" || id.startsWith("checkin:")) {
        return await rewardsFor(ctx).checkin(id === "checkin" ? undefined : id.slice("checkin:".length), actionSignal);
      }
      if (id === "install-cli") {
        const base = resolveWorkBuddyPaths(ctx);
        if (resolveRuntimeMode(ctx.config) === "desktop" || base.backend === "desktop" || hasResolvedCli(base)) {
          return { ok: false, message: { en: "No standalone installation is needed.", zh: "当前运行环境无需安装独立 CLI。" } };
        }
        const result = await installCli(ctx, actionSignal);
        if (result.ok && !actionSignal.aborted) accountChanged(ctx);
        return result;
      }
      if (id === "refresh-models") {
        ctx.reportActionProgress(id, null, { en: "Probing WorkBuddy models…", zh: "正在读取 WorkBuddy 模型列表…" });
        try {
          const source = current(ctx);
          const ok = await refreshFromCli(ctx, source, true);
          const count = catalogFor(ctx, source).models.length;
          return {
            ok,
            message: ok
              ? { en: `Loaded ${count} models.`, zh: `已加载 ${count} 个模型。` }
              : { en: "Could not refresh models. Kept the existing list.", zh: "刷新模型失败，已保留原模型列表。" },
          };
        } finally {
          ctx.reportActionProgress(id, 1);
        }
      }
      if (id === "open-app") return await openWorkBuddyApp(ctx, resolveWorkBuddyPaths(ctx));
      if (id === "open-docs" || id === "open-cli-docs") {
        const url = id === "open-docs" ? WORKBUDDY_DOCS_URL : CLI_INSTALL_GUIDE;
        const opened = await ctx.openUrl(url);
        return opened === false
          ? { ok: false, message: { en: `Visit ${url}`, zh: `请访问 ${url}` } }
          : { ok: true, message: { en: "Opened official documentation.", zh: "已打开官方文档。" } };
      }
      return { ok: false, message: { en: "Unknown action.", zh: "未知操作。" } };
    } catch {
      return { ok: false, message: { en: "Operation failed. Check the plugin settings.", zh: "操作失败，请检查插件设置。" } };
    }
  },

  async auxiliaryPrompt(ctx: KernelHostContext, params: AuxiliaryPromptParams, signal: AbortSignal) {
    const source = current(ctx);
    const catalog = catalogFor(ctx, source);
    const model = resolvePreferredDefaultModel(ctx, catalog.models, catalog.currentModelId);
    requireAvailableAccount(ctx, source, params.model);
    const request = { accountId: source.slot?.id ?? null };
    auxiliary.add(request);
    try {
      const actionSignal = AbortSignal.any([signal, lifetime.signal]);
      const { host, paths } = await prepareProfile(ctx, source.slot, source.base);
      return await runWorkBuddyAuxiliaryPrompt(host, params, actionSignal, model, paths);
    } finally {
      auxiliary.delete(request);
    }
  },

  async createSession(ctx: KernelSessionContext) {
    // The SDK usually selects once before createSession. Only select here on
    // hosts that did not supply an account, never during probes or restarts.
    const { host } = ctx;
    const binding = { accountId: ctx.accountId ?? null };
    const sessionSource = () => {
      const source = current(host);
      if (!binding.accountId && source.store.slots.length) {
        binding.accountId = source.store.select({ sessionId: ctx.sessionId ?? ctx.instanceId }).accountId;
      }
      const slot = source.store.slots.find(s => s.id === binding.accountId) ?? null;
      if (binding.accountId && (!slot || !slot.enabled || !source.store.isSignedIn(slot))) {
        throw new Error(host.locale.startsWith("zh")
          ? "此会话的账号已不可用，请重新登录或切换账号后新开会话。"
          : "This session's account is unavailable. Sign in or select an account and start a new session.");
      }
      const selected = { ...source, slot };
      requireAvailableAccount(host, selected, ctx.model);
      return selected;
    };
    const source = sessionSource();
    let catalog = catalogFor(host, source);
    if (!catalog.lastProbeAt) void refreshFromCli(host, source, false);
    const session = new WorkBuddySession(ctx, {
      prepareLaunch: async () => {
        const selected = sessionSource();
        catalog = catalogFor(host, selected);
        return await prepareProfile(host, selected.slot, selected.base);
      },
      getCachedModels: () => catalog.models,
      getCachedCommands: () => catalog.commands,
      getDefaultModel: () => resolvePreferredDefaultModel(host, catalog.models, catalog.currentModelId),
      onDispose: () => { activeSessions.delete(session); },
    });
    activeSessions.set(session, binding);
    return session;
  },
});
