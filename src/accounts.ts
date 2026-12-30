import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { KernelHostContext, PluginActionResult } from "@baocode/kernel-sdk";
import type { QuotaGroup } from "./billing.ts";
import { prepareProfile, profileFiles, removeProfile } from "./profiles.ts";
import {
  authenticateWorkBuddyCli,
  logoutWorkBuddyCli,
  readAuthSummary,
  resolveAuthBillingHost,
  resolveCliEdition,
  resolveWorkBuddyPaths,
  type WorkBuddyBackendKind,
  type WorkBuddyCliEdition,
} from "./runtime.ts";

export interface AccountSlot {
  id: string;
  kind: "oauth" | "apiKey";
  label: string;
  enabled: boolean;
  backend: WorkBuddyBackendKind;
  edition?: WorkBuddyCliEdition;
}

interface AccountHooks {
  changed(ctx: KernelHostContext): void;
  refreshQuota(ctx: KernelHostContext, accountId?: string, signal?: AbortSignal): Promise<PluginActionResult>;
  inUse(id: string): boolean;
  beforeRemove?(id: string): void;
  signal?: AbortSignal;
}

interface Selection {
  sessionId?: string;
  strategy?: string;
  activeAccountId?: string | null;
  exclude?: string[];
  peek?: boolean;
}

type Quota = { remaining: number; groups: QuotaGroup[]; updatedAt: number };
type AccountResult = PluginActionResult & { accounts?: ReturnType<AccountStore["snapshot"]> };
type Host = KernelHostContext & {
  promptForm?: (options: {
    title: Text; message?: Text; confirmLabel: Text; fields: Array<{
      key: string; label: Text; type: "enum" | "string"; secret?: boolean;
      required?: boolean; defaultValue?: string; options?: { value: string; label: Text }[];
    }>;
  }) => Promise<Record<string, unknown> | null>;
};

type Text = { en: string; zh: string };
const text = (en: string, zh: string): Text => ({ en, zh });
const cancelled = text("Account action cancelled.", "已取消账号操作。");
const unreadable = text("Cannot safely update the account list. Check the plugin data directory.", "无法安全更新账号列表，请检查插件数据目录。");
const vaultError = text("Cannot access the system keychain. Unlock it and try again.", "无法访问系统密钥链，请解锁后重试。");
const unknown = text("Account not found.", "未找到该账号。");
const inUse = text("Close the conversations using this account first.", "请先关闭正在使用此账号的会话。");
const balanceOptions = [
  { id: "manual", label: text("Manual", "手动指定"), description: text("Use the selected account.", "使用当前选中的账号。") },
  { id: "fill-first", label: text("Fill first", "顺序使用"), description: text("Use the first available account in order.", "按顺序使用第一个有可用额度的账号。") },
  { id: "round-robin", label: text("Round robin", "轮询分配"), description: text("Rotate accounts for new conversations.", "为每个新会话轮流分配账号。") },
  { id: "most-remaining", label: text("Most remaining", "剩余额度最多"), description: text("Prefer the account with the most credits.", "优先使用剩余积分最多的账号。") },
];
const validStrategy = (id: unknown) => balanceOptions.some((option) => option.id === id);
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

class AccountError extends Error {
  constructor(readonly localized: Text) { super(localized.en); }
}

function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new AccountError(cancelled);
}

// The host's native prompts don't take a signal. Discard late answers on a
// runtime change instead of leaving the account manager locked until timeout.
async function prompt<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  checkCancelled(signal);
  let abort!: () => void;
  const stop = new Promise<never>((_, reject) => {
    abort = () => reject(new AccountError(cancelled));
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([request, stop]); }
  finally { signal.removeEventListener("abort", abort); }
}

function labelFor(value: unknown, fallback = ""): string {
  const label = (typeof value === "string" ? value.trim() : "") || fallback;
  if (!label || label.length > 80 || /[\x00-\x1f\x7f]/.test(label)) {
    throw new AccountError(text("Enter a name of 1–80 characters.", "请填写 1 到 80 个字符的账号名称。"));
  }
  return label;
}

// Match a fresh browser login even if the CLI removed the old auth file.
// Never hash a token or use a provider user ID as a filesystem path.
function identity(id: string, uid: string): string {
  return createHash("sha256").update(`${id}:${uid}`).digest("hex");
}

interface AccountIndex {
  version: 1;
  accounts: (AccountSlot & { identity?: string })[];
  activeAccountId: string | null;
  balanceStrategy: string;
  lastRoundRobin: string | null;
}

function readIndex(file: string): string | null {
  const root = lstatSync(dirname(file), { throwIfNoEntry: false });
  if (root && !root.isDirectory()) throw new AccountError(unreadable);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile() || entry.nlink !== 1) throw new AccountError(unreadable);
  return readFileSync(file, "utf8");
}

function readAuthObject(authFile: string, ignoreLoggedOut = false): Record<string, unknown> | null {
  try {
    const stat = lstatSync(authFile);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    if (!ignoreLoggedOut && lstatSync(`${authFile}.logged-out`, { throwIfNoEntry: false })) return null;
    const session = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, unknown>;
    return session?.auth && typeof session.auth === "object" && !Array.isArray(session.auth)
      ? (session.auth as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseIndex(raw: string, backend: WorkBuddyBackendKind, expectedEdition?: WorkBuddyCliEdition): AccountIndex {
  const state = JSON.parse(raw) as AccountIndex;
  if (state.version !== 1 || !Array.isArray(state.accounts) || !validStrategy(state.balanceStrategy)) {
    throw new AccountError(unreadable);
  }
  const ids = new Set<string>();
  const accounts = state.accounts.map(({ id, kind, label, enabled, backend: source, edition, identity }) => {
    if (typeof id !== "string" || !accountIdPattern.test(id) || ids.has(id) || source !== backend ||
      (kind !== "oauth" && kind !== "apiKey") || typeof enabled !== "boolean" ||
      (edition !== undefined && (backend !== "cli" || (edition !== "domestic" && edition !== "international") || edition !== expectedEdition)) ||
      (kind === "oauth" && (typeof identity !== "string" || !/^[0-9a-f]{64}$/.test(identity)))) throw new AccountError(unreadable);
    ids.add(id);
    return {
      id, kind, label: labelFor(label), enabled, backend,
      ...(edition !== undefined && { edition }),
      ...(kind === "oauth" && { identity }),
    };
  });
  const { activeAccountId, lastRoundRobin, balanceStrategy } = state;
  if (activeAccountId !== null && !ids.has(activeAccountId)) throw new AccountError(unreadable);
  return { version: 1, accounts, activeAccountId, balanceStrategy, lastRoundRobin: lastRoundRobin && ids.has(lastRoundRobin) ? lastRoundRobin : null };
}

class AccountStore {
  private index: AccountIndex = { version: 1, accounts: [], activeAccountId: null, balanceStrategy: "manual", lastRoundRobin: null };
  private raw: string | null = null;
  private file?: string;
  private readonly quotas = new Map<string, Quota>();
  private readonly sessions = new Map<string, string>();
  private readonly missingKeys = new Set<string>();
  pending?: AbortController;
  removing?: string;
  detailsExpanded = false;

  readonly edition?: WorkBuddyCliEdition;

  constructor(private readonly ctx: KernelHostContext, readonly backend: WorkBuddyBackendKind, file?: string, edition?: WorkBuddyCliEdition) {
    this.edition = backend === "cli" ? (edition ?? "domestic") : undefined;
    if (!file) return;
    try {
      this.raw = readIndex(file);
      if (this.raw !== null) this.index = parseIndex(this.raw, backend, this.edition);
      this.file = file;
    } catch {
      // A damaged or redirected index must never be replaced with an empty one.
      ctx.log?.("warn", "Could not safely load the WorkBuddy account list.");
    }
  }

  checkWritable(): void {
    if (!this.file || readIndex(this.file) !== this.raw) throw new AccountError(unreadable);
  }

  private save(update: Partial<AccountIndex>): void {
    this.checkWritable();
    const file = this.file!;
    const next = { ...this.index, ...update };
    const raw = JSON.stringify(next);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, raw, { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } catch {
      rmSync(temp, { force: true });
      throw new AccountError(unreadable);
    }
    this.raw = raw;
    this.index = next;
  }

  get slots(): readonly AccountSlot[] { return this.index.accounts; }
  get hasDetails(): boolean { return [...this.quotas.values()].some((quota) => quota.groups.length > 1); }
  setDetails(expanded: boolean): void { this.detailsExpanded = expanded; }
  quotaFor(id: string): Quota | null { return this.quotas.get(id) ?? null; }

  setQuota(id: string, info: Quota): void {
    if (!this.slots.some((slot) => slot.id === id) || !Number.isFinite(info.remaining) ||
      !Number.isFinite(info.updatedAt) || (this.quotas.get(id)?.updatedAt ?? 0) > info.updatedAt) return;
    this.quotas.set(id, { remaining: Math.max(0, info.remaining), groups: info.groups, updatedAt: info.updatedAt });
  }

  oauthInfo(slot: AccountSlot) {
    try {
      const { configDir, authFile } = profileFiles(this.ctx, slot);
      return readAuthSummary(configDir, slot.backend, { env: { CODEBUDDY_AUTH_FILE_PATH: authFile } });
    } catch {
      return null;
    }
  }

  isSignedIn(slot: AccountSlot): boolean {
    if (slot.backend !== this.backend || slot.id === this.removing) return false;
    const stored = this.index.accounts.find((s) => s.id === slot.id);
    if (slot.kind === "apiKey") {
      if (this.backend === "cli" && !stored?.edition) return false;
      return typeof this.ctx.getSecret === "function" && !this.missingKeys.has(slot.id);
    }
    const uid = this.oauthInfo(slot)?.uid;
    if (!uid || stored?.identity !== identity(slot.id, uid)) return false;
    if (this.backend === "cli") {
      try {
        const auth = readAuthObject(profileFiles(this.ctx, slot).authFile);
        if (!auth) return false;
        const resolved = resolveAuthBillingHost(auth, "cli", this.edition);
        if (!resolved.ok) return false;
        if (!stored?.edition && !resolved.explicit) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async checkKey(ctx: KernelHostContext, slot: AccountSlot): Promise<void> {
    try {
      if ((await ctx.getSecret(secretName(slot)))?.trim()) {
        this.missingKeys.delete(slot.id);
        return;
      }
    } catch { /* Treat a locked keychain as unavailable. */ }
    this.missingKeys.add(slot.id);
  }

  current(): AccountSlot | null {
    const active = this.slots.find((slot) => slot.id === this.index.activeAccountId);
    return active?.enabled && this.isSignedIn(active) ? active : null;
  }

  select(opts: Selection = {}): { accountId: string | null; strategy: string; reason?: string } {
    const strategy = opts.strategy && validStrategy(opts.strategy) ? opts.strategy : this.index.balanceStrategy;
    const exclude = new Set(opts.exclude);
    const session = opts.sessionId?.trim();
    const sticky = session && this.sessions.get(session);
    const available = (s: AccountSlot) => s.enabled && !exclude.has(s.id) &&
      (strategy === "manual" || this.quotas.get(s.id)?.remaining !== 0) && this.isSignedIn(s);
    if (sticky && this.slots.some((s) => s.id === sticky && available(s))) return { accountId: sticky, strategy, reason: "sticky" };

    let selected: AccountSlot | undefined;
    if (strategy === "manual") {
      const activeId = opts.activeAccountId ?? this.index.activeAccountId;
      selected = this.slots.find((s) => s.id === activeId && available(s));
    } else if (strategy === "most-remaining") {
      const remaining = (s: AccountSlot) => this.quotas.get(s.id)?.remaining ?? -1;
      for (const slot of this.slots) {
        if (available(slot) && (!selected || remaining(slot) > remaining(selected))) selected = slot;
      }
    } else {
      const last = strategy === "round-robin" ? this.slots.findIndex((s) => s.id === this.index.lastRoundRobin) : -1;
      selected = this.slots.find((slot, index) => index > last && available(slot)) ?? this.slots.slice(0, last + 1).find(available);
    }
    if (!selected) return { accountId: null, strategy, reason: "no_available_account" };
    if (session && !opts.peek) {
      if (strategy === "round-robin") this.save({ lastRoundRobin: selected.id });
      this.sessions.set(session, selected.id);
      if (this.sessions.size > 2000) this.sessions.delete(this.sessions.keys().next().value!);
    }
    return { accountId: selected.id, strategy };
  }

  snapshot() {
    const accounts = this.slots.map((slot) => {
      const signedIn = this.isSignedIn(slot);
      const quota = signedIn ? this.quotas.get(slot.id) : undefined;
      const status: "signedOut" | "limited" | "ready" = !signedIn ? "signedOut" : quota?.remaining === 0 ? "limited" : "ready";
      return {
        id: slot.id, label: slot.label, enabled: slot.enabled, active: slot.enabled && signedIn && slot.id === this.index.activeAccountId,
        plan: slot.kind === "oauth" ? "OAuth" : "API Key", email: null, error: null, status,
        quotaUpdatedAt: quota?.updatedAt ?? null, limitedUntil: null,
        ...(quota?.groups.length ? { quotaGroups: this.detailsExpanded ? quota.groups : quota.groups.slice(0, 1) } : {}),
      };
    });
    return {
      accounts, activeAccountId: accounts.find((account) => account.active)?.id ?? null,
      balanceStrategy: this.index.balanceStrategy, balanceOptions,
      canToggle: true, canActivate: true, canRename: true, canReorder: true, supportsConcurrent: true, updatedAt: Date.now(),
    };
  }

  find(id: string): AccountSlot {
    const slot = this.slots.find((slot) => slot.id === id);
    if (!slot) throw new AccountError(unknown);
    return slot;
  }

  add(slot: AccountSlot, uid?: string): void {
    const item = uid ? { ...slot, identity: identity(slot.id, uid) } : slot;
    this.save({ accounts: [...this.slots, item], activeAccountId: slot.id });
  }

  bindLegacyKey(existing: AccountSlot, label: string): void {
    this.save({
      accounts: this.slots.map((slot) => slot === existing ? { ...slot, edition: this.edition, enabled: true, label } : slot),
      activeAccountId: existing.id,
    });
    this.missingKeys.delete(existing.id);
  }

  matchingLogin(uid: string): AccountSlot | undefined {
    return this.index.accounts.find((s) => {
      if (s.kind !== "oauth" || s.identity !== identity(s.id, uid)) return false;
      if (this.backend === "cli" && !s.edition) {
        try {
          // Signing out does not change which site owns the old profile.
          const auth = readAuthObject(profileFiles(this.ctx, s).authFile, true);
          if (auth && !resolveAuthBillingHost(auth, "cli", this.edition).ok) return false;
        } catch {
          // Leave existing matching intact if the old auth file cannot be read.
        }
      }
      return true;
    });
  }

  renew(existing: AccountSlot, fresh: AccountSlot): void {
    const source = profileFiles(this.ctx, fresh).authFile;
    const target = profileFiles(this.ctx, existing).authFile;
    const previous = this.index;
    this.save({
      accounts: this.slots.map((slot) =>
        slot === existing
          ? { ...slot, enabled: true, ...(this.backend === "cli" && { edition: this.edition }) }
          : slot
      ),
      activeAccountId: existing.id,
    });
    try {
      // The CLI wrote a complete login in a fresh private profile. Replace
      // only its counterpart, keeping the old account's conversation history.
      renameSync(source, target);
      rmSync(`${target}.logged-out`, { force: true });
    } catch (error) {
      this.save(previous);
      throw error;
    }
    this.quotas.delete(existing.id);
  }

  activate(slot: AccountSlot): void {
    if (!slot.enabled || !this.isSignedIn(slot)) throw new AccountError(text("Enable or sign in to this account first.", "请先启用或登录该账号。"));
    this.save({ activeAccountId: slot.id });
  }

  rename(id: string, label: string): void {
    const slot = this.find(id);
    this.save({ accounts: this.slots.map((item) => item === slot ? { ...item, label: labelFor(label) } : item) });
  }

  reorder(order: string[]): void {
    if (order.length !== this.slots.length || new Set(order).size !== order.length) throw new AccountError(unknown);
    this.save({ accounts: order.map((id) => this.find(id)), lastRoundRobin: null });
  }

  setBalance(strategy: string): void {
    if (!validStrategy(strategy)) throw new AccountError(text("Unknown account strategy.", "不支持该分配方式。"));
    this.save({ balanceStrategy: strategy, lastRoundRobin: null });
  }

  changeSlot(slot: AccountSlot, enabled: boolean | null): void {
    const previous = this.index;
    const accounts = enabled === null ? this.slots.filter((item) => item !== slot) :
      this.slots.map((item) => item === slot ? { ...slot, enabled } : item);
    const ready = (s: AccountSlot) => s.enabled && this.isSignedIn(s);
    const active = accounts.find((s) => s.id === previous.activeAccountId && ready(s)) ?? accounts.find(ready);
    this.save({
      accounts, activeAccountId: active?.id ?? null,
      lastRoundRobin: enabled === null && previous.lastRoundRobin === slot.id ? null : previous.lastRoundRobin,
    });
    if (enabled === null) {
      try {
        removeProfile(this.ctx, slot);
      } catch (error) {
        this.save(previous);
        throw error;
      }
      this.missingKeys.delete(slot.id);
      this.quotas.delete(slot.id);
    }
    if (!enabled) for (const [session, id] of this.sessions) if (id === slot.id) this.sessions.delete(session);
  }
}

const stores = new Map<string, AccountStore>();

export function accountsFor(ctx: KernelHostContext, backend?: WorkBuddyBackendKind): AccountStore {
  const source = backend ?? resolveWorkBuddyPaths(ctx).backend ?? (ctx.config.runtimeMode === "cli" ? "cli" : "desktop");
  const edition = source === "cli" ? resolveCliEdition(ctx.config) : undefined;
  const root = ctx.pluginDataDir && isAbsolute(ctx.pluginDataDir) && resolve(ctx.pluginDataDir);
  if (!root || dirname(root) === root) return new AccountStore(ctx, source, undefined, edition);
  const name = source === "cli" && edition === "international" ? "accounts-cli-international.json" : `accounts-${source}.json`;
  const file = join(root, name);
  let store = stores.get(file);
  if (!store) {
    store = new AccountStore(ctx, source, file, edition);
    stores.set(file, store);
  }
  return store;
}

export function resetAccounts(): void {
  for (const store of stores.values()) store.pending?.abort();
  stores.clear();
}

function secretName(slot: AccountSlot): string { return `workbuddy.apiKey.${slot.id}`; }

function requireVault(ctx: KernelHostContext): void {
  if (!ctx.getSecret || !ctx.setSecret || !ctx.deleteSecret) throw new AccountError(vaultError);
}

async function addKey(ctx: Host, store: AccountStore, slot: AccountSlot, signal: AbortSignal, defaultLabel: string): Promise<AccountResult> {
  requireVault(ctx);
  const title = text("Add WorkBuddy API Key", "添加 WorkBuddy API Key");
  const message = text("Stored only in the system keychain.", "密钥仅保存到系统密钥链。");
  const confirmLabel = text("Add", "添加");
  const values = ctx.promptForm ? await prompt(ctx.promptForm({
    title, message, confirmLabel,
    fields: [
      { key: "label", type: "string", label: text("Name", "账号名称"), defaultValue: slot.label },
      { key: "apiKey", type: "string", label: text("API Key", "API Key"), required: true, secret: true },
    ],
  }), signal) : { label: slot.label, apiKey: await prompt(ctx.promptInput({ title, message, confirmLabel, secret: true }), signal) };
  checkCancelled(signal);
  if (values?.apiKey == null) throw new AccountError(cancelled);
  const value = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
  slot.label = labelFor(values.label, slot.label);
  if (!value || /[\x00\r\n]/.test(value) || slot.label.includes(value)) {
    throw new AccountError(text("Enter the key only in the API Key field.", "请仅在 API Key 栏填写密钥。"));
  }
  for (const existing of store.slots) {
    if (existing.kind !== "apiKey") continue;
    const stored = await ctx.getSecret(secretName(existing)).catch(() => { throw new AccountError(vaultError); });
    checkCancelled(signal);
    if (stored !== value) continue;
    if (store.backend === "cli" && !existing.edition) {
      store.bindLegacyKey(existing, slot.label === defaultLabel ? existing.label : slot.label);
      return { ok: true, message: text("API key linked to this CLI edition.", "已将原 API Key 绑定到当前 CLI 站点。") };
    }
    throw new AccountError(text("This API key is already in the list.", "该 API Key 已添加。"));
  }
  const key = secretName(slot);
  try {
    await ctx.setSecret(key, value);
    if (await ctx.getSecret(key) !== value) throw new AccountError(vaultError);
    checkCancelled(signal);
    store.add(slot);
  } catch (error) {
    await ctx.deleteSecret(key).catch(() => { throw new AccountError(vaultError); });
    throw error instanceof AccountError ? error : new AccountError(vaultError);
  }
  return { ok: true, message: text("API key added.", "已添加 API Key。") };
}

async function addAccount(
  ctx: Host, store: AccountStore, params: Record<string, unknown>, signal: AbortSignal, hooks: AccountHooks,
): Promise<AccountResult> {
  let { kind, label } = params;
  if (!kind) {
    const title = text("Add WorkBuddy account", "添加 WorkBuddy 账号");
    const confirmLabel = text("Continue", "继续");
    if (ctx.promptForm) {
      const choice = await prompt(ctx.promptForm({
        title, confirmLabel,
        fields: [{ key: "kind", type: "enum", label: text("Sign in with", "登录方式"), required: true, defaultValue: "oauth",
          options: [{ value: "oauth", label: text("Browser", "浏览器登录") }, { value: "apiKey", label: text("API Key", "API Key") }],
        }],
      }), signal);
      kind = choice?.kind;
    } else {
      const choice = (await prompt(ctx.promptInput({
        title, confirmLabel, message: text("Enter 1 for browser sign-in or 2 for API Key.", "输入 1 用浏览器登录，输入 2 添加 API Key。"),
      }), signal))?.trim();
      kind = choice === "1" ? "oauth" : choice === "2" ? "apiKey" : choice;
    }
    checkCancelled(signal);
    if (!kind) throw new AccountError(cancelled);
  }
  if (kind !== "oauth" && kind !== "apiKey") throw new AccountError(text("Choose a sign-in method.", "请选择登录方式。"));
  const defaultLabel = `${kind === "apiKey" ? "API Key" : "WorkBuddy"} ${store.slots.length + 1}`;
  const slot: AccountSlot = {
    id: randomUUID(), backend: store.backend, ...(store.backend === "cli" && { edition: store.edition }), kind, enabled: true,
    label: labelFor(label, defaultLabel),
  };
  if (kind === "apiKey") return addKey(ctx, store, slot, signal, defaultLabel);

  let committed = false;
  try {
    const { host, paths } = await prepareProfile(ctx, slot);
    checkCancelled(signal);
    const result = await authenticateWorkBuddyCli(host, paths, signal);
    if (!result.ok) return result;
    checkCancelled(signal);
    const auth = store.oauthInfo(slot);
    if (!auth?.signedIn || !auth.uid) throw new AccountError(text("No isolated sign-in was saved. Try again.", "未保存独立登录信息，请重试。"));
    if (store.backend === "cli") {
      const authObj = readAuthObject(profileFiles(ctx, slot).authFile);
      if (!authObj || !resolveAuthBillingHost(authObj, "cli", store.edition).ok) {
        throw new AccountError(text(
          "The signed-in account does not match the selected CLI edition.",
          "登录账号所属站点与当前独立 CLI 站点不匹配。",
        ));
      }
    }
    const existing = store.matchingLogin(auth.uid);
    if (existing) {
      if (hooks.inUse(existing.id)) throw new AccountError(inUse);
      await prepareProfile(ctx, existing);
      checkCancelled(signal);
      if (hooks.inUse(existing.id)) throw new AccountError(inUse);
      hooks.beforeRemove?.(existing.id);
      store.renew(existing, slot);
      return { ok: true, message: text("Updated the existing sign-in.", "已更新原账号的登录信息。") };
    }
    slot.label = labelFor(label, result.accountLabel || auth.displayLabel || slot.label);
    store.add(slot, auth.uid);
    committed = true;
    return { ok: true, message: text("Signed in.", "已登录。") };
  } finally {
    if (!committed) removeProfile(ctx, slot);
  }
}

async function removeAccount(
  ctx: KernelHostContext, store: AccountStore, slot: AccountSlot, hooks: AccountHooks, signal: AbortSignal, logout = false,
): Promise<AccountResult> {
  if (hooks.inUse(slot.id)) throw new AccountError(inUse);
  store.removing = slot.id;
  try {
    hooks.beforeRemove?.(slot.id);
    if (logout) {
      const { host, paths } = await prepareProfile(ctx, slot);
      checkCancelled(signal);
      const result = await logoutWorkBuddyCli(host, paths, signal);
      if (!result.ok) return result;
    }
    if (slot.kind === "apiKey") {
      requireVault(ctx);
      const key = secretName(slot);
      const value = await ctx.getSecret(key).catch(() => { throw new AccountError(vaultError); });
      checkCancelled(signal);
      try {
        await ctx.deleteSecret(key);
        if (await ctx.getSecret(key) != null) throw new AccountError(vaultError);
        checkCancelled(signal);
        store.changeSlot(slot, null);
      } catch (error) {
        if (value != null) await ctx.setSecret(key, value);
        throw error instanceof AccountError ? error : new AccountError(vaultError);
      }
    } else {
      store.changeSlot(slot, null);
    }
    return { ok: true, message: logout ? text("Signed out.", "已退出登录。") : text("Account removed.", "已移除账号。") };
  } finally {
    store.removing = undefined;
  }
}

async function change(
  ctx: KernelHostContext, hooks: AccountHooks, request: AbortSignal | undefined,
  operation: (store: AccountStore, signal: AbortSignal) => void | Promise<AccountResult | void>,
  notify = true,
): Promise<AccountResult> {
  const store = accountsFor(ctx);
  if (store.pending) return { ok: false, message: text("An account action is already running.", "已有账号操作正在进行。") };
  const pending = store.pending = new AbortController();
  const signal = AbortSignal.any([pending.signal, ...(request ? [request] : []), ...(hooks.signal ? [hooks.signal] : [])]);
  try {
    checkCancelled(signal);
    store.checkWritable();
    const result = await operation(store, signal);
    if (result && !result.ok) return result;
    const accounts = store.snapshot();
    try {
      if (notify) hooks.changed(ctx);
      else ctx.reportAccountsUpdated?.(accounts);
    } catch {
      // The account change is already committed; the next list request will pick it up.
      ctx.log?.("warn", "Could not publish the updated WorkBuddy account list.");
    }
    return { ok: true, ...result, accounts, ...(notify && { refreshStatus: true, refreshModels: true }) };
  } catch (error) {
    return { ok: false, message: signal.aborted ? cancelled : error instanceof AccountError ? error.localized : unreadable };
  } finally {
    store.pending = undefined;
  }
}

export async function runAccountAction(
  ctx: KernelHostContext, id: string, params: Record<string, unknown>, signal: AbortSignal, hooks: AccountHooks,
): Promise<PluginActionResult> {
  return change(ctx, hooks, signal, async (store, actionSignal) => {
    try {
      if (id === "sign-out") {
        const slot = store.current();
        if (slot?.kind !== "oauth" || (params.accountId && params.accountId !== slot.id)) {
          throw new AccountError(text("Select a signed-in browser account first.", "请先选中已通过浏览器登录的账号。"));
        }
        ctx.reportActionProgress?.(id, null, text("Signing out…", "正在退出登录…"));
        return await removeAccount(ctx, store, slot, hooks, actionSignal, true);
      }
      if (id !== "sign-in" && id !== "add-api-key") throw new AccountError(text("Unknown account action.", "未知账号操作。"));
      if (id === "sign-in") ctx.reportActionProgress?.(id, null, text("Opening your browser…", "正在打开浏览器…"));
      return await addAccount(ctx, store, { kind: id === "sign-in" ? "oauth" : "apiKey", label: params.label }, actionSignal, hooks);
    } finally {
      ctx.reportActionProgress?.(id, 1);
    }
  });
}

export function createAccountsHandler(hooks: AccountHooks) {
  return {
    async list(ctx: KernelHostContext, opts?: { refresh?: boolean }) {
      const store = accountsFor(ctx);
      if (opts?.refresh) await Promise.all(store.slots.filter((s) => s.kind === "apiKey").map((s) => store.checkKey(ctx, s)));
      return store.snapshot();
    },
    add: (ctx: KernelHostContext, params: Record<string, unknown>, signal: AbortSignal) =>
      change(ctx, hooks, signal, (store, s) => addAccount(ctx, store, params, s, hooks)),
    remove: (ctx: KernelHostContext, id: string, signal?: AbortSignal) =>
      change(ctx, hooks, signal, (store, s) => removeAccount(ctx, store, store.find(id), hooks, s)),
    activate: (ctx: KernelHostContext, id: string, signal?: AbortSignal) =>
      change(ctx, hooks, signal, async (store, s) => {
        const slot = store.find(id);
        if (slot.kind === "apiKey") await store.checkKey(ctx, slot);
        checkCancelled(s);
        store.activate(slot);
      }),
    setEnabled: (ctx: KernelHostContext, id: string, enabled: boolean) =>
      change(ctx, hooks, undefined, (store) => store.changeSlot(store.find(id), enabled)),
    rename: (ctx: KernelHostContext, id: string, label: string) =>
      change(ctx, hooks, undefined, (store) => store.rename(id, label)),
    reorder: (ctx: KernelHostContext, order: string[]) =>
      change(ctx, hooks, undefined, (store) => store.reorder(order), false),
    setBalance: (ctx: KernelHostContext, strategy: string) =>
      change(ctx, hooks, undefined, (store) => store.setBalance(strategy), false),
    async selectAccount(ctx: KernelHostContext, opts?: Selection) { return accountsFor(ctx).select(opts); },
    async refreshQuota(ctx: KernelHostContext, id?: string, signal?: AbortSignal): Promise<AccountResult> {
      const store = accountsFor(ctx);
      if (id && !store.slots.some((slot) => slot.id === id)) return { ok: false, message: unknown };
      const requests = [signal, hooks.signal].filter((s): s is AbortSignal => !!s);
      const result = await hooks.refreshQuota(ctx, id, AbortSignal.any(requests));
      return { ...result, accounts: store.snapshot() };
    },
  };
}
