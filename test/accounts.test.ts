import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable, type KernelHostContext } from "@baocode/kernel-sdk";
import { accountsFor, createAccountsHandler, resetAccounts, runAccountAction } from "../src/accounts.ts";
import { profileFor } from "../src/profiles.ts";

const roots: string[] = [];
afterEach(async () => {
  resetAccounts();
  for (const root of roots.splice(0)) {
    // On Windows the fixture may still have its working directory open.
    for (let i = 0; ; i++) {
      try { rmSync(root, { recursive: true, force: true }); break; }
      catch (error) {
        if (i >= 10) throw error;
        await Bun.sleep(50);
      }
    }
  }
});

// Stand-in for both distributions. Never launch a browser or accept a path outside the test profile.
const cli = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const env = process.env;
const root = env.WB_TEST_ROOT;
const file = env.CODEBUDDY_AUTH_FILE_PATH;
if (![file, env.HOME, env.CODEBUDDY_CONFIG_DIR].every(p => p.startsWith(path.join(root, 'plugin') + path.sep))) process.exit(1);
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const { request_id, request } = JSON.parse(line);
  let response = {success: true};
  if (request.subtype === 'get_auth_methods') response = { authMethods: [{ id: 'mock' }] };
  if (request.subtype === 'authenticate') {
    const uid = env.WB_TEST_UID;
    const extraAuth = env.WB_TEST_AUTH ? JSON.parse(env.WB_TEST_AUTH) : {};
    if (uid !== 'missing') fs.writeFileSync(file, JSON.stringify({account: {uid}, auth: {accessToken: 'offline-auth', ...extraAuth}}));
    response = { success: uid !== 'failed', userinfo: {userNickname: 'Example', token: 'offline-auth'} };
  }
  if (request.subtype === 'logout') {
    fs.writeFileSync(path.join(root, 'logout'), file);
    response.success = env.WB_TEST_UID !== 'failed';
  }
  process.stdout.write(JSON.stringify({type:'control_response',response:{request_id,subtype:'success',response}}) + '\n');
});
`;

function fixture(backend: "cli" | "desktop" = "cli") {
  const root = mkdtempSync(join(tmpdir(), "wb-accounts-"));
  roots.push(root);
  const pluginDataDir = join(root, "plugin");
  const configDir = join(root, "external");
  const index = join(pluginDataDir, `accounts-${backend}.json`);
  const command = join(root, "app", "resources", "app.asar.unpacked", "cli", "bin", backend === "cli" ? "codebuddy.cjs" : "codebuddy");
  mkdirSync(dirname(command), { recursive: true });
  mkdirSync(configDir);
  writeFileSync(command, cli);
  writeFileSync(join(dirname(dirname(command)), "product.json"), JSON.stringify({ genieVersion: "5.13.2" }));
  const nodePath = findExecutable("node", { env: process.env });
  if (!nodePath) throw new Error("Node.js is required for the offline CLI fixture.");
  const vault = new Map<string, string>();
  const input: (string | null)[] = [];
  const prompts: Record<string, unknown>[] = [];
  const updates: unknown[] = [];
  const events: string[] = [];
  const busy = new Set<string>();
  const stop = new AbortController();
  const host = {
    config: { runtimeMode: backend, appPath: command, cliPath: command, configDir, nodePath },
    pluginDataDir, locale: "zh-CN",
    env: {
      WB_TEST_ROOT: root, WB_TEST_UID: "first", CODEBUDDY_AUTH_FILE_PATH: join(configDir, "external.info"),
      ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    },
    getSecret: async (key: string) => vault.get(key) ?? null,
    setSecret: async (key: string, value: string) => { vault.set(key, value); },
    deleteSecret: async (key: string) => { vault.delete(key); },
    promptInput: async (options: Record<string, unknown>) => { prompts.push(options); return input.shift() ?? null; },
    reportAccountsUpdated: (snapshot: unknown) => updates.push(snapshot),
    log: (_level: string, message: string) => events.push(message),
  };
  const ctx = host as unknown as KernelHostContext;
  const hooks = {
    changed: () => { events.push("changed"); },
    inUse: (id: string) => busy.has(id), signal: stop.signal,
    refreshQuota: async (_ctx: KernelHostContext, id?: string, signal?: AbortSignal) => {
      events.push(`refresh:${id}`);
      return { ok: !signal?.aborted };
    },
  };
  const api = createAccountsHandler(hooks);
  const signal = new AbortController().signal;
  const action = (id: string, params: Record<string, unknown> = {}) => runAccountAction(ctx, id, params, signal, hooks);
  const store = accountsFor(ctx);
  const addKey = async (label: string) => {
    input.push(`test-value-${label}`);
    const result = await action("add-api-key", { label });
    expect(result.ok).toBe(true);
    return store.current()!.id;
  };
  return { root, ctx, host, input, prompts, updates, events, stop, api, signal, action, addKey, vault, busy, store, index };
}

describe("WorkBuddy account storage and SDK actions", () => {
  test("uses only secret prompts and the keychain, rejects duplicates and restores account metadata on restart", async () => {
    const f = fixture();
    f.input.push("2", "test-value-first");
    const result = await f.api.add(f.ctx, {}, f.signal);
    expect(result.ok).toBe(true);
    expect(f.prompts.at(-1)?.secret).toBe(true);
    const { id } = f.store.current()!;
    expect([...f.vault.keys()]).toEqual([`workbuddy.apiKey.${id}`]);
    f.input.push("test-value-first");
    expect((await f.action("add-api-key")).ok).toBe(false);
    expect(f.vault.size).toBe(1);
    expect((await f.api.rename(f.ctx, id, "  Primary  ")).ok).toBe(true);
    expect((await f.api.rename(f.ctx, id, "   ")).ok).toBe(false);
    expect((await f.api.setBalance(f.ctx, "round-robin")).ok).toBe(true);
    expect((await f.api.setBalance(f.ctx, "constructor")).ok).toBe(false);
    expect(JSON.stringify([result, f.updates, f.events, readFileSync(f.index, "utf8")])).not.toContain("test-value-");
    expect(readdirSync(f.host.pluginDataDir)).toEqual(["accounts-cli.json"]);
    if (process.platform !== "win32") expect(statSync(f.index).mode & 0o777).toBe(0o600);
    expect(f.events).toEqual(["changed", "changed"]);
    resetAccounts();
    const snapshot = await f.api.list(f.ctx);
    expect(snapshot).toMatchObject({ activeAccountId: id, balanceStrategy: "round-robin", supportsConcurrent: true });
    expect(snapshot.accounts[0]).toMatchObject({ id, label: "Primary", active: true, status: "ready" });
    expect(accountsFor(f.ctx, "desktop").slots).toHaveLength(0);
    expect((await f.action("sign-out")).ok).toBe(false);
    f.busy.add(id);
    const blocked = await f.api.remove(f.ctx, id);
    expect(blocked.ok).toBe(false);
    expect(JSON.stringify(blocked.message)).toContain("关闭");
    expect(f.vault.size).toBe(1);
    f.busy.clear();
    expect((await f.api.remove(f.ctx, id)).ok).toBe(true);
    expect(f.vault.size).toBe(0);
    expect((await f.api.list(f.ctx)).accounts).toHaveLength(0);
  });

  test("new hosts provide a native method selector and a masked key field; cancel and bad names save nothing", async () => {
    const f = fixture();
    const forms: { fields: Record<string, unknown>[] }[] = [];
    const answers = [null, { kind: "apiKey" }, { label: "New account", apiKey: "test-value-form" }, { label: "test-value-bad", apiKey: "test-value-bad" }];
    Object.assign(f.host, { promptForm: async (form: typeof forms[number]) => { forms.push(form); return answers.shift(); } });
    expect((await f.api.add(f.ctx, {}, f.signal)).ok).toBe(false);
    expect((await f.api.add(f.ctx, {}, f.signal)).ok).toBe(true);
    expect(forms[0]!.fields[0]).toMatchObject({ type: "enum", options: [{ value: "oauth" }, { value: "apiKey" }] });
    expect(forms[2]!.fields.find((field) => field.key === "apiKey")).toMatchObject({ secret: true, required: true });
    expect(f.store.current()?.label).toBe("New account");
    expect((await f.action("add-api-key")).ok).toBe(false);
    expect(f.prompts).toHaveLength(0);
    expect(f.vault.size).toBe(1);
    expect(JSON.stringify([forms, f.updates, readFileSync(f.index, "utf8")])).not.toContain("test-value-");
  });

  test("SDK and panel mutations share one lock, and configuration changes cancel delayed writes", async () => {
    const f = fixture();
    let finish!: (value: string) => void;
    f.host.promptInput = () => new Promise<string>((resolve) => { finish = resolve; });
    const pending = f.action("add-api-key");
    expect((await f.api.add(f.ctx, { kind: "apiKey" }, f.signal)).ok).toBe(false);
    expect((await f.api.setBalance(f.ctx, "fill-first")).ok).toBe(false);
    f.stop.abort();
    expect((await pending).ok).toBe(false);
    finish("test-value-late");
    await Promise.resolve();
    expect(f.vault.size).toBe(0);
    expect(existsSync(f.index)).toBe(false);
    expect(f.updates).toHaveLength(0);
  });

  test("vault errors are redacted, failed writes roll back and a missing key is never activated", async () => {
    const f = fixture();
    const { setSecret, deleteSecret } = f.host;
    Object.assign(f.host, { deleteSecret: undefined });
    expect((await f.action("add-api-key")).ok).toBe(false);
    expect(f.prompts).toHaveLength(0);
    f.host.deleteSecret = deleteSecret;
    f.host.setSecret = async (key, value) => { await setSecret(key, value); throw new Error(value); };
    f.input.push("test-value-fail");
    const failed = await f.action("add-api-key");
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain("test-value-fail");
    expect(f.vault.size).toBe(0);
    f.host.setSecret = setSecret;
    const id = await f.addKey("kept");
    f.host.deleteSecret = async (key) => { await deleteSecret(key); throw new Error("test-value-kept"); };
    const notRemoved = await f.api.remove(f.ctx, id);
    expect(notRemoved.ok).toBe(false);
    expect(JSON.stringify(notRemoved)).not.toContain("test-value-kept");
    expect(f.store.current()?.id).toBe(id);
    expect(f.vault.size).toBe(1);
    f.vault.clear();
    expect((await f.api.list(f.ctx, { refresh: true })).accounts[0]?.status).toBe("signedOut");
    expect((await f.api.activate(f.ctx, id)).ok).toBe(false);
    expect(f.store.select().accountId).toBeNull();
  });

  test("out-of-band changes during keychain operations cannot overwrite the index or orphan a key", async () => {
    const f = fixture();
    const id = await f.addKey("one");
    const old = readFileSync(f.index, "utf8");
    const { setSecret, deleteSecret } = f.host;
    f.host.setSecret = async (key, value) => { await setSecret(key, value); writeFileSync(f.index, old + " "); };
    f.input.push("test-value-new");
    expect((await f.action("add-api-key")).ok).toBe(false);
    expect(f.vault.size).toBe(1);
    expect(readFileSync(f.index, "utf8")).toBe(old + " ");
    f.host.setSecret = setSecret;
    writeFileSync(f.index, old);
    f.host.deleteSecret = async (key) => { await deleteSecret(key); writeFileSync(f.index, old + "  "); };
    expect((await f.api.remove(f.ctx, id)).ok).toBe(false);
    expect(f.vault.size).toBe(1);
    expect(f.store.current()?.id).toBe(id);
    expect(readFileSync(f.index, "utf8")).toBe(old + "  ");
  });

  test("invalid IDs, corrupted and linked indexes fail closed without following external paths", async () => {
    const f = fixture();
    const id = await f.addKey("original");
    const raw = readFileSync(f.index, "utf8");
    expect((await f.api.remove(f.ctx, "../original")).ok).toBe(false);
    for (const bad of [raw.replaceAll(id, "../outside"), raw.replace('"backend":"cli"', '"backend":"desktop"'), "{broken"]) {
      resetAccounts();
      writeFileSync(f.index, bad);
      expect(accountsFor(f.ctx).slots).toHaveLength(0);
      expect((await f.action("add-api-key")).ok).toBe(false);
      expect(readFileSync(f.index, "utf8")).toBe(bad);
    }
    resetAccounts();
    writeFileSync(f.index, raw);
    linkSync(f.index, join(f.root, "linked-index"));
    expect(accountsFor(f.ctx).slots).toHaveLength(0);
    expect((await f.api.rename(f.ctx, id, "blocked")).ok).toBe(false);
    expect(readFileSync(f.index, "utf8")).toBe(raw);
  });
});

describe("Account selection and quota snapshots", () => {
  test("rotates only on new conversations, pins concurrent selections and applies exclusion, disable, reordering and removal", async () => {
    const f = fixture();
    const a = await f.addKey("A");
    const b = await f.addKey("B");
    const c = await f.addKey("C");
    expect((await f.api.activate(f.ctx, b)).ok).toBe(true);
    expect(f.store.select().accountId).toBe(b);
    expect(f.store.select({ exclude: [b] }).accountId).toBeNull();
    expect((await f.api.setBalance(f.ctx, "round-robin")).ok).toBe(true);
    for (let i = 0; i < 3; i++) {
      await f.api.list(f.ctx);
      expect(f.store.current()?.id).toBe(b);
      expect(f.store.select().accountId).toBe(a);
      expect(f.store.select({ sessionId: "preview", peek: true }).accountId).toBe(a);
    }
    const picks = await Promise.all(["one", "two", "one", "three", "four"].map((sessionId) => f.api.selectAccount(f.ctx, { sessionId })));
    expect(picks.map((p) => p.accountId)).toEqual([a, b, a, c, a]);
    expect(f.store.select({ sessionId: "one", exclude: [a, b] }).accountId).toBe(c);
    expect(f.store.select({ sessionId: "one" }).accountId).toBe(c);
    expect((await f.api.setEnabled(f.ctx, c, false)).ok).toBe(true);
    expect(f.store.select({ sessionId: "one" }).accountId).not.toBe(c);
    expect((await f.api.activate(f.ctx, c)).ok).toBe(false);
    expect((await f.api.reorder(f.ctx, [b, b, c])).ok).toBe(false);
    expect((await f.api.reorder(f.ctx, [c, b, a])).ok).toBe(true);
    expect(f.store.select({ strategy: "fill-first" }).accountId).toBe(b);
    expect((await f.api.setEnabled(f.ctx, b, false)).ok).toBe(true);
    expect(f.store.current()?.id).toBe(a);
    expect((await f.api.remove(f.ctx, a)).ok).toBe(true);
    expect(f.store.select({ sessionId: "four" }).accountId).toBeNull();
    expect(f.store.current()).toBeNull();
    expect((await f.api.setEnabled(f.ctx, b, true)).ok).toBe(true);
    expect(f.store.current()?.id).toBe(b);
    resetAccounts();
    expect(accountsFor(f.ctx).slots.map((s) => s.id)).toEqual([c, b]);
  });

  test("prefers actual remaining credits to unknown or zero, hides detail groups and ignores stale updates", async () => {
    const f = fixture();
    const a = await f.addKey("A");
    const b = await f.addKey("B");
    const c = await f.addKey("C");
    const groups = ["Total", "Weekly"].map((name) => ({ name, description: null, buckets: [] }));
    const update = (id: string, remaining: number, updatedAt = 2) => f.store.setQuota(id, { remaining, updatedAt, groups });
    update(b, 0.25);
    update(c, 0);
    expect(f.store.select().accountId).toBe(c);
    expect((await f.api.setBalance(f.ctx, "most-remaining")).ok).toBe(true);
    expect(f.store.select({ sessionId: "sticky" }).accountId).toBe(b);
    expect(f.store.select({ exclude: [b] }).accountId).toBe(a);
    update(a, 1);
    expect(f.store.select({ sessionId: "sticky" }).accountId).toBe(b);
    expect(f.store.select({ sessionId: "new" }).accountId).toBe(a);
    update(a, 0, 1);
    expect(f.store.quotaFor(a)?.remaining).toBe(1);
    expect(f.store.hasDetails).toBe(true);
    expect(f.store.snapshot().accounts[0]?.quotaGroups).toHaveLength(1);
    expect(f.store.quotaFor(a)?.groups).toHaveLength(2);
    f.store.setDetails(true);
    const refreshed = await f.api.refreshQuota(f.ctx, a);
    expect(refreshed.accounts?.accounts[0]?.quotaGroups).toHaveLength(2);
    expect(f.events.at(-1)).toBe(`refresh:${a}`);
    expect(f.store.snapshot().accounts[2]?.status).toBe("limited");
    update(b, 0, 3);
    expect(f.store.select({ sessionId: "sticky" }).accountId).toBe(a);
    update(a, 0, 3);
    expect(f.store.select().accountId).toBeNull();
    expect(f.store.select({ strategy: "fill-first" }).accountId).toBeNull();
  });
});

describe("Isolated browser account lifecycle", () => {
  test("reauthorizing an expired or missing login keeps the slot, display name and private history across a restart", async () => {
    const f = fixture();
    f.host.env.WB_TEST_UID = "opaque-user-id";
    expect((await f.action("sign-in")).ok).toBe(true);
    const slot = f.store.current()!;
    const { authFile, homeDir } = profileFor(f.ctx, slot);
    const history = join(homeDir, "fake-history");
    writeFileSync(history, "kept");
    expect((await f.api.rename(f.ctx, slot.id, "Primary")).ok).toBe(true);
    writeFileSync(authFile, JSON.stringify({ account: { uid: "opaque-user-id" }, auth: { accessToken: "expired" } }));
    expect((await f.action("sign-in")).ok).toBe(true);
    expect(readFileSync(authFile, "utf8").includes("expired")).toBe(false);
    expect(f.store.slots).toHaveLength(1);
    rmSync(authFile);
    writeFileSync(`${authFile}.logged-out`, "");
    resetAccounts();
    expect(accountsFor(f.ctx).current()).toBeNull();
    expect((await f.action("sign-in")).ok).toBe(true);
    const restored = accountsFor(f.ctx);
    expect(restored.current()).toMatchObject({ id: slot.id, label: "Primary" });
    expect(restored.slots).toHaveLength(1);
    expect(readdirSync(dirname(homeDir))).toEqual([slot.id]);
    expect(readFileSync(history, "utf8")).toBe("kept");
    expect(existsSync(`${authFile}.logged-out`)).toBe(false);
    expect(JSON.stringify(restored.snapshot())).not.toMatch(/identity|opaque-user-id|offline-auth/);
    expect(readFileSync(f.index, "utf8")).not.toMatch(/opaque-user-id|offline-auth/);
  });

  test.each(["desktop", "cli"] as const)("%s signs in to fresh profiles, rejects concurrent use and logs out only the current account", async (backend) => {
    const f = fixture(backend);
    const external = f.host.env.CODEBUDDY_AUTH_FILE_PATH;
    writeFileSync(external, JSON.stringify({ auth: { accessToken: "unrelated" }, account: { uid: "external" } }));
    f.input.push("1");
    const added = await f.api.add(f.ctx, {}, f.signal);
    expect(added.ok).toBe(true);
    const first = f.store.current()!;
    const initial = profileFor(f.ctx, first);
    const original = readFileSync(initial.authFile, "utf8");
    expect(first.label).toBe("Example");
    f.busy.add(first.id);
    expect((await f.action("sign-in")).ok).toBe(false);
    f.busy.clear();
    for (const uid of ["failed", "missing"]) {
      f.host.env.WB_TEST_UID = uid;
      expect((await f.action("sign-in")).ok).toBe(false);
      expect(f.store.current()?.id).toBe(first.id);
      expect(readFileSync(initial.authFile, "utf8")).toBe(original);
      expect(readdirSync(dirname(initial.homeDir))).toEqual([first.id]);
    }
    f.host.env.WB_TEST_UID = "second";
    expect((await f.action("sign-in", { label: "Second" })).ok).toBe(true);
    const second = f.store.current()!;
    const other = profileFor(f.ctx, second);
    expect(second.id).not.toBe(first.id);
    expect((await f.action("sign-out", { accountId: first.id })).ok).toBe(false);
    f.busy.add(second.id);
    expect((await f.action("sign-out")).ok).toBe(false);
    expect(existsSync(join(f.root, "logout"))).toBe(false);
    f.busy.clear();
    f.host.env.WB_TEST_UID = "failed";
    expect((await f.action("sign-out")).ok).toBe(false);
    expect(f.store.current()?.id).toBe(second.id);
    f.host.env.WB_TEST_UID = "second";
    expect((await f.action("sign-out")).ok).toBe(true);
    expect(readFileSync(join(f.root, "logout"), "utf8")).toBe(other.authFile);
    expect(existsSync(other.homeDir)).toBe(false);
    expect(readFileSync(initial.authFile, "utf8")).toBe(original);
    expect(f.store.current()?.id).toBe(first.id);
    writeFileSync(`${initial.authFile}.logged-out`, "");
    expect(f.store.select({ strategy: "fill-first" }).accountId).toBeNull();
    expect(f.store.snapshot().accounts[0]?.status).toBe("signedOut");
    expect((await f.action("sign-out")).ok).toBe(false);
    expect((await f.api.remove(f.ctx, first.id)).ok).toBe(true);
    expect(existsSync(initial.homeDir)).toBe(false);
    expect(existsSync(external)).toBe(true);
    expect(JSON.stringify([added, f.events, f.updates, readFileSync(f.index, "utf8")])).not.toMatch(/offline-auth|unrelated/);
  }, 15_000);

  test("isolates domestic and international standalone CLI account stores and rejects legacy cross-edition OAuth tokens", async () => {
    const f = fixture("cli");
    // Domestic default writes accounts-cli.json with edition: "domestic".
    const domesticId = await f.addKey("dom-key");
    const domesticIndex = join(f.host.pluginDataDir, "accounts-cli.json");
    const intlIndex = join(f.host.pluginDataDir, "accounts-cli-international.json");
    expect(f.store.current()?.edition).toBe("domestic");
    expect(JSON.parse(readFileSync(domesticIndex, "utf8")).accounts[0].edition).toBe("domestic");

    // Switching to international uses a completely separate store.
    f.host.config.cliEdition = "international";
    const intlStore = accountsFor(f.ctx);
    expect(intlStore.slots).toHaveLength(0);
    expect(intlStore.current()).toBeNull();
    expect(intlStore.select().accountId).toBeNull();
    f.input.push("test-value-intl-key");
    expect((await f.action("add-api-key", { label: "intl-key" })).ok).toBe(true);
    const intlId = intlStore.current()!.id;
    expect(intlId).not.toBe(domesticId);
    expect(intlStore.current()?.edition).toBe("international");
    expect(JSON.parse(readFileSync(intlIndex, "utf8")).accounts[0].edition).toBe("international");
    expect(readdirSync(f.host.pluginDataDir).sort()).toEqual(["accounts-cli-international.json", "accounts-cli.json"]);

    // Switching back to domestic sees only the domestic account.
    f.host.config.cliEdition = "domestic";
    expect(accountsFor(f.ctx).slots.map((s) => s.id)).toEqual([domesticId]);
    expect(accountsFor(f.ctx).select().accountId).toBe(domesticId);

    // Mismatched edition inside an index file fails closed.
    resetAccounts();
    const rawDomestic = readFileSync(domesticIndex, "utf8");
    writeFileSync(domesticIndex, rawDomestic.replace('"edition":"domestic"', '"edition":"international"'));
    expect(accountsFor(f.ctx).slots).toHaveLength(0);

    // Legacy CLI index without `edition` rejects OAuth tokens pointing at the opposite edition.
    resetAccounts();
    f.host.config.cliEdition = "domestic";
    f.host.env.WB_TEST_UID = "legacy-intl-uid";
    writeFileSync(domesticIndex, JSON.stringify({
      version: 1, accounts: [], activeAccountId: null, balanceStrategy: "manual", lastRoundRobin: null,
    }));
    expect((await f.action("sign-in", { label: "legacy" })).ok).toBe(true);
    const legacySlot = accountsFor(f.ctx).current()!;
    const { authFile } = profileFor(f.ctx, legacySlot);
    const saved = JSON.parse(readFileSync(domesticIndex, "utf8"));
    delete saved.accounts[0].edition;
    writeFileSync(domesticIndex, JSON.stringify(saved));

    // Auth domain pointing to international site is rejected under domestic.
    writeFileSync(authFile, JSON.stringify({ account: { uid: "legacy-intl-uid" }, auth: { accessToken: "offline-auth", domain: "https://www.codebuddy.ai" } }));
    resetAccounts();
    expect(accountsFor(f.ctx).current()).toBeNull();
    expect(accountsFor(f.ctx).isSignedIn(legacySlot)).toBe(false);

    // JWT iss pointing to international site is also rejected under domestic.
    const intlClaims = Buffer.from(JSON.stringify({ iss: "https://www.codebuddy.ai" })).toString("base64url");
    writeFileSync(authFile, JSON.stringify({ account: { uid: "legacy-intl-uid" }, auth: { accessToken: `mock.${intlClaims}.sig` } }));
    resetAccounts();
    expect(accountsFor(f.ctx).current()).toBeNull();

    // Legacy index under international rejects domestic copilot.tencent.com domain.
    f.host.config.cliEdition = "international";
    const legacyIntl = JSON.parse(JSON.stringify(saved));
    writeFileSync(intlIndex, JSON.stringify(legacyIntl));
    writeFileSync(authFile, JSON.stringify({ account: { uid: "legacy-intl-uid" }, auth: { accessToken: "offline-auth", domain: "https://copilot.tencent.com" } }));
    resetAccounts();
    expect(accountsFor(f.ctx).current()).toBeNull();
  });

  test("preserves a logged-out international legacy profile when the same UID signs in domestically", async () => {
    const f = fixture();
    expect((await f.action("sign-in")).ok).toBe(true);
    const old = f.store.current()!;
    const { authFile } = profileFor(f.ctx, old);
    const saved = JSON.parse(readFileSync(f.index, "utf8"));
    delete saved.accounts[0].edition;
    writeFileSync(f.index, JSON.stringify(saved));
    const original = JSON.stringify({ account: { uid: f.host.env.WB_TEST_UID }, auth: { domain: "www.codebuddy.ai", accessToken: "offline" } });
    writeFileSync(authFile, original);
    writeFileSync(`${authFile}.logged-out`, "keep");
    resetAccounts();
    const store = accountsFor(f.ctx);
    expect(store.current()).toBeNull();
    expect(store.matchingLogin(f.host.env.WB_TEST_UID)).toBeUndefined();
    expect((await f.action("sign-in")).ok).toBe(true);
    expect(store.slots).toHaveLength(2);
    expect(store.current()!.id).not.toBe(old.id);
    expect(store.find(old.id).edition).toBeUndefined();
    expect(readFileSync(authFile, "utf8")).toBe(original);
    expect(readFileSync(`${authFile}.logged-out`, "utf8")).toBe("keep");
  });

  test("rejects CLI sign-in and selection when nonempty sources normalize to empty hosts", async () => {
    const f = fixture();
    expect((await f.action("sign-in")).ok).toBe(true);
    const slot = f.store.current()!;
    const { authFile } = profileFor(f.ctx, slot);
    const claims = Buffer.from(JSON.stringify({ iss: "/" })).toString("base64url");
    for (const auth of [
      { domain: "https://", accessToken: "offline" },
      { domain: "www.codebuddy.cn", accessToken: `mock.${claims}.test` },
    ]) {
      writeFileSync(authFile, JSON.stringify({ account: { uid: f.host.env.WB_TEST_UID }, auth }));
      expect(f.store.isSignedIn(slot)).toBe(false);
      expect(f.store.current()).toBeNull();
      expect(f.store.select().accountId).toBeNull();
      Object.assign(f.host.env, { WB_TEST_AUTH: JSON.stringify(auth) });
      expect((await f.action("sign-in")).ok).toBe(false);
      expect(f.store.slots).toHaveLength(1);
    }
  });

  test.each([false, true])("rebinds a legacy CLI key in place without writing the vault (rename=%s)", async (rename) => {
    const f = fixture();
    const id = await f.addKey("legacy");
    const saved = JSON.parse(readFileSync(f.index, "utf8"));
    delete saved.accounts[0].edition;
    saved.accounts[0].enabled = false;
    saved.activeAccountId = null;
    writeFileSync(f.index, JSON.stringify(saved));
    resetAccounts();
    const store = accountsFor(f.ctx);
    const [name, value] = [...f.vault.entries()][0]!;
    f.vault.clear();
    await f.api.list(f.ctx, { refresh: true });
    f.vault.set(name, value);
    let writes = 0;
    f.host.setSecret = async () => { writes++; };
    if (rename) Object.assign(f.host, { promptForm: async () => ({ label: "Updated", apiKey: value }) });
    else f.input.push(value, value);
    expect((await f.action("add-api-key")).ok).toBe(true);
    expect(store.current()).toMatchObject({ id, edition: "domestic", enabled: true, label: rename ? "Updated" : "legacy" });
    expect(store.select().accountId).toBe(id);
    expect((await f.action("add-api-key")).ok).toBe(false);
    expect(writes).toBe(0);
    expect([...f.vault.keys()]).toEqual([name]);
    resetAccounts();
    expect(accountsFor(f.ctx).slots).toHaveLength(1);
    expect(accountsFor(f.ctx).current()?.id).toBe(id);
  });

  test("rejects legacy editionless CLI accounts without explicit provenance, handles same-UID renewal safely, and blocks wrong-edition/conflicting auth", async () => {
    const f = fixture("cli");
    const domesticIndex = join(f.host.pluginDataDir, "accounts-cli.json");

    // Seed a legacy editionless API key and verify it fails closed (signedOut).
    const keyId = await f.addKey("legacy-key");
    const rawWithKey = JSON.parse(readFileSync(domesticIndex, "utf8"));
    delete rawWithKey.accounts[0].edition;
    writeFileSync(domesticIndex, JSON.stringify(rawWithKey));
    resetAccounts();
    const keyStore = accountsFor(f.ctx);
    expect(keyStore.current()).toBeNull();
    expect(keyStore.select().accountId).toBeNull();
    expect(keyStore.isSignedIn(keyStore.slots[0]!)).toBe(false);
    expect(keyStore.snapshot().accounts[0]?.status).toBe("signedOut");

    // Seed a legacy editionless OAuth account with no domain or iss -> rejected until proven or renewed.
    f.host.env.WB_TEST_UID = "legacy-no-domain";
    expect((await f.action("sign-in", { label: "legacy-oauth" })).ok).toBe(true);
    const oauthSlot = accountsFor(f.ctx).current()!;
    const oauthAuth = profileFor(f.ctx, oauthSlot).authFile;
    const savedOauth = JSON.parse(readFileSync(domesticIndex, "utf8"));
    delete savedOauth.accounts.find((a: { id: string }) => a.id === oauthSlot.id).edition;
    writeFileSync(domesticIndex, JSON.stringify(savedOauth));
    resetAccounts();
    expect(accountsFor(f.ctx).current()).toBeNull();
    expect(accountsFor(f.ctx).isSignedIn(oauthSlot)).toBe(false);

    // Same legacy OAuth account WITH explicit copilot.tencent.com passes under domestic.
    writeFileSync(oauthAuth, JSON.stringify({ account: { uid: "legacy-no-domain" }, auth: { accessToken: "offline-auth", domain: "https://copilot.tencent.com" } }));
    resetAccounts();
    expect(accountsFor(f.ctx).current()?.id).toBe(oauthSlot.id);

    // Revert auth to no domain and re-authenticate the same UID -> renew upgrades edition to "domestic".
    writeFileSync(oauthAuth, JSON.stringify({ account: { uid: "legacy-no-domain" }, auth: { accessToken: "offline-auth" } }));
    resetAccounts();
    expect(accountsFor(f.ctx).current()).toBeNull();
    f.host.env.WB_TEST_AUTH = JSON.stringify({ domain: "https://www.codebuddy.cn" });
    expect((await f.action("sign-in", { label: "legacy-oauth" })).ok).toBe(true);
    const renewedSlot = accountsFor(f.ctx).current()!;
    expect(renewedSlot.id).toBe(oauthSlot.id);
    expect(renewedSlot.edition).toBe("domestic");
    expect(JSON.parse(readFileSync(domesticIndex, "utf8")).accounts.find((a: { id: string }) => a.id === oauthSlot.id).edition).toBe("domestic");

    // Legacy editionless account explicitly belonging to international must NOT be overwritten by same-UID domestic sign-in.
    const rawAfterRenew = JSON.parse(readFileSync(domesticIndex, "utf8"));
    delete rawAfterRenew.accounts.find((a: { id: string }) => a.id === oauthSlot.id).edition;
    writeFileSync(domesticIndex, JSON.stringify(rawAfterRenew));
    const intlAuthPayload = JSON.stringify({ account: { uid: "legacy-no-domain" }, auth: { accessToken: "intl-only-token", domain: "https://www.codebuddy.ai" } });
    writeFileSync(oauthAuth, intlAuthPayload);
    resetAccounts();
    f.host.env.WB_TEST_AUTH = JSON.stringify({ domain: "https://www.codebuddy.cn" });
    expect((await f.action("sign-in", { label: "fresh-dom" })).ok).toBe(true);
    const freshDomSlot = accountsFor(f.ctx).current()!;
    expect(freshDomSlot.id).not.toBe(oauthSlot.id);
    expect(freshDomSlot.edition).toBe("domestic");
    expect(readFileSync(oauthAuth, "utf8")).toBe(intlAuthPayload);

    // New account (with edition: "domestic") whose auth file switches to international or has conflicting domain/iss fails isSignedIn.
    const freshDomAuth = profileFor(f.ctx, freshDomSlot).authFile;
    writeFileSync(freshDomAuth, JSON.stringify({ account: { uid: "legacy-no-domain" }, auth: { accessToken: "offline-auth", domain: "https://www.codebuddy.ai" } }));
    expect(accountsFor(f.ctx).isSignedIn(freshDomSlot)).toBe(false);
    const intlClaims = Buffer.from(JSON.stringify({ iss: "https://www.codebuddy.ai" })).toString("base64url");
    writeFileSync(freshDomAuth, JSON.stringify({ account: { uid: "legacy-no-domain" }, auth: { accessToken: `mock.${intlClaims}.sig`, domain: "https://www.codebuddy.cn" } }));
    expect(accountsFor(f.ctx).isSignedIn(freshDomSlot)).toBe(false);

    // addAccount rejects wrong-edition and conflicting domain/iss without persisting a slot.
    const countBefore = accountsFor(f.ctx).slots.length;
    f.host.env.WB_TEST_UID = "bad-intl-uid";
    f.host.env.WB_TEST_AUTH = JSON.stringify({ domain: "https://www.codebuddy.ai" });
    expect((await f.action("sign-in", { label: "should-fail-intl" })).ok).toBe(false);
    expect(accountsFor(f.ctx).slots).toHaveLength(countBefore);

    f.host.env.WB_TEST_AUTH = JSON.stringify({ domain: "https://www.codebuddy.cn", accessToken: `mock.${intlClaims}.sig` });
    expect((await f.action("sign-in", { label: "should-fail-conflict" })).ok).toBe(false);
    expect(accountsFor(f.ctx).slots).toHaveLength(countBefore);

    // Real domestic OIDC realm issuer URL passes addAccount and isSignedIn.
    const oidcDomClaims = Buffer.from(JSON.stringify({ iss: "https://www.codebuddy.cn/auth/realms/copilot" })).toString("base64url");
    f.host.env.WB_TEST_UID = "real-oidc-dom-uid";
    f.host.env.WB_TEST_AUTH = JSON.stringify({ domain: "copilot.tencent.com", accessToken: `mock.${oidcDomClaims}.sig` });
    expect((await f.action("sign-in", { label: "oidc-dom" })).ok).toBe(true);
    expect(accountsFor(f.ctx).current()?.label).toBe("oidc-dom");
    delete f.host.env.WB_TEST_AUTH;
    expect(keyId).toBeTruthy();
  });
});
