import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { findExecutable, type KernelHostContext, type KernelSessionContext } from "@baocode/kernel-sdk";
import type { AccountSlot } from "../src/accounts.ts";
import { prepareProfile, profileFor, removeProfile } from "../src/profiles.ts";
import { buildWorkBuddyEnv, readAuthSummary, resolveWorkBuddyPaths } from "../src/runtime.ts";
import { redactSensitiveText, runWorkBuddyAuxiliaryPrompt, stripSensitiveFields, WorkBuddySession, type WorkBuddySessionOptions } from "../src/transport.ts";

const roots: string[] = [];
const sessions: WorkBuddySession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function fixture(backend: AccountSlot["backend"] = "desktop") {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "wb-profile-"));
  roots.push(root);
  const configDir = join(root, "original");
  const pluginDataDir = join(root, "private");
  const entry = join(root, "bin", backend === "desktop" ? "codebuddy" : "codebuddy.cjs");
  mkdirSync(configDir);
  mkdirSync(dirname(entry));
  writeFileSync(entry, CLI);
  const nodePath = findExecutable("node", { env: process.env });
  if (!nodePath) throw new Error("Node.js is required for the local CLI fixture");
  const logs: string[] = [];
  const secretsRead: string[] = [];
  const ctx = {
    config: { runtimeMode: backend, appPath: entry, cliPath: entry, configDir, nodePath },
    pluginDataDir, locale: "en",
    env: {
      ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
      HOMe: root, HomeDrive: root, HomePath: root, UserProfile: root, AppData: root, LocalAppData: root,
      xdg_Config_home: root, XDG_STATE_HOME: root, Xdg_Runtime_Dir: root, XDG_data_home: root, xdg_cache_home: root,
      CodeBuddy_Config_Dir: root, Workbuddy_Config_Dir: root, WORKBUDDY_DATA_DIR: root, CONFIG_DIR: root,
      CodeBuddy_Plugin_Background_Management: "1",
      CodeBuddy_Auth_File_Path: join(root, "foreign.info"), CODEBUDDY_AUTH_TOKEN: "inherited",
      CodeBuddy_Api_Key: "inherited", Auth_Token: "inherited", WorkBuddy_User_Id: "inherited",
      CODEBUDDY_AUTH_SESSION_FILE_DESCRIPTOR: "4", CodeBuddy_AUTH_Snapshot_Path: root,
      Acc_Product_Config_v3: "inherited", CLIENT_INFO_MACHINE_ID: "inherited", CODEBUDDY_BASE_URL: "inherited",
      ENV_PRODUCT_CLI_ACCOUNT_TYPE: "inherited", CODEBUDDY_SIDECAR_CREDENTIAL_BOOTSTRAP_SOCKET: root,
      CBC_SESSION_CONFIG_SYNC: "inherited", Codebuddy_Custom_headers: "inherited", NODE_OPTIONS: "inherited",
    },
    proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:9301", home: root, codebuddy_auth_file_path: root, codebuddy_api_key: "inherited" },
    getSecret: async (name: string) => { secretsRead.push(name); return "fixture-value-only"; },
    log: (...args: unknown[]) => logs.push(JSON.stringify(args)),
  } as unknown as KernelHostContext;
  const base = resolveWorkBuddyPaths(ctx);
  const slot: AccountSlot = { backend, id: randomUUID(), enabled: true, label: "Test", kind: "oauth" };
  const api: AccountSlot = { ...slot, id: randomUUID(), kind: "apiKey" };
  return { ctx, root, base, slot, api, logs, secretsRead };
}

test.each(["desktop", "cli"] as const)("%s isolates every login source, including proxy overrides, without touching the host", async (backend) => {
  const { ctx, root, base, slot, api, secretsRead } = fixture(backend);
  const before = JSON.stringify(ctx);
  const oauth = profileFor(ctx, slot, base);
  expect(existsSync(ctx.pluginDataDir)).toBe(false);
  expect(oauth.paths).toEqual({ ...base, configDir: oauth.paths.configDir });
  expect(oauth.paths.configDir).not.toBe(base.configDir);
  expect(profileFor(ctx, slot)).toEqual(oauth);
  writeFileSync(join(base.configDir, "models.json"), JSON.stringify([{ id: "custom" }]));
  writeFileSync(join(root, "foreign.info"), JSON.stringify({ account: { uid: "foreign" }, auth: { method: "mock" } }));
  const homes = new Set();
  for (const account of [null, slot, { ...slot, id: randomUUID() }, api]) {
    const { homeDir, authFile } = profileFor(ctx, account, base);
    const { host, paths } = await prepareProfile(ctx, account, base);
    const env = buildWorkBuddyEnv(host, paths);
    homes.add(homeDir);
    expect(homeDir.startsWith(ctx.pluginDataDir + sep)).toBe(true);
    expect(authFile.startsWith(homeDir + sep)).toBe(true);
    expect(env).toMatchObject({
      HOME: homeDir, USERPROFILE: homeDir, CODEBUDDY_CONFIG_DIR: paths.configDir,
      CODEBUDDY_AUTH_FILE_PATH: authFile, CODEBUDDY_API_KEY_HELPER_DISABLED: "1",
      CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT: "1",
      HTTPS_PROXY: "http://127.0.0.1:9301",
    });
    for (const key of ["APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
      expect(env[key]?.startsWith(homeDir + sep)).toBe(true);
    }
    expect(Object.keys(env).map((key) => key.toUpperCase()).filter((key) => key === "HOME")).toHaveLength(1);
    expect(Object.values(env)).not.toContain(root);
    expect(Object.values(env)).not.toContain("inherited");
    expect(env.WORKBUDDY_CONFIG_DIR).toBe(backend === "desktop" ? paths.configDir : undefined);
    expect(env.CODEBUDDY_CREDENTIALS_IN_MEMORY).toBe(account?.kind === "oauth" ? undefined : "1");
    expect(env.CODEBUDDY_API_KEY).toBe(account === api ? "fixture-value-only" : undefined);
    expect(readAuthSummary(paths.configDir, backend, { env }).signedIn).toBe(false);
    expect(JSON.parse(readFileSync(join(paths.configDir, "models.json"), "utf8"))).toEqual([{ id: "custom" }]);
    if (process.platform !== "win32") expect(statSync(dirname(authFile)).mode & 0o777).toBe(0o700);
  }
  expect(homes.size).toBe(4);
  expect(secretsRead).toEqual([`workbuddy.apiKey.${api.id}`]);
  expect(JSON.stringify(ctx)).toBe(before);
  writeFileSync(oauth.authFile, JSON.stringify({ account: { uid: "mine" }, auth: { method: "mock" } }));
  rmSync(join(base.configDir, "models.json"));
  const fresh = await prepareProfile(ctx, slot, base);
  expect(readAuthSummary(fresh.paths.configDir, backend, { env: fresh.host.env }).uid).toBe("mine");
  expect(existsSync(join(fresh.paths.configDir, "models.json"))).toBe(false);
  if (process.platform !== "win32") expect(statSync(oauth.authFile).mode & 0o777).toBe(0o600);
  removeProfile(ctx, slot);
  expect(existsSync(oauth.homeDir)).toBe(false);
  expect(existsSync(profileFor(ctx, api, base).homeDir)).toBe(true);
  expect(existsSync(join(root, "foreign.info"))).toBe(true);
});

test("redacts account environment assignments and fields returned by a CLI", () => {
  expect(redactSensitiveText("CodeBuddy_API_KEY=fixture WORKBUDDY_AUTH_TOKEN=fixture")).toBe(
    "CodeBuddy_API_KEY=[REDACTED] WORKBUDDY_AUTH_TOKEN=[REDACTED]",
  );
  expect(stripSensitiveFields({ env: { CODEBUDDY_API_KEY: "fixture", WorkBuddy_Access_Token: "fixture" } })).toEqual({ env: {} });
});

test("fails closed for unavailable, empty or invalid keychain values", async () => {
  const { ctx, api, base } = fixture();
  for (const getSecret of [undefined, async () => null, async () => " ", async () => "invalid\nkey", async () => { throw new Error("private failure"); }]) {
    const host = { ...ctx, getSecret } as KernelHostContext;
    await expect(prepareProfile(host, api, base)).rejects.toThrow(/^This account's API key is unavailable in the system keychain\. Add the account again\.$/);
  }
  expect(existsSync(profileFor(ctx, api, base).paths.configDir)).toBe(false);
});

test("a late keychain reply cannot resurrect an account removed during a model probe", async () => {
  const { ctx, api, base } = fixture();
  const lookup = Promise.withResolvers<string>();
  const loading = prepareProfile({ ...ctx, getSecret: () => lookup.promise }, api, base);
  removeProfile(ctx, api);
  lookup.resolve("fixture-value-only");
  await expect(loading).rejects.toThrow();
  expect(existsSync(profileFor(ctx, api, base).homeDir)).toBe(false);
});

test("anonymous and keychain launches never fall back to an unexpected on-disk login", async () => {
  const { ctx, api, base } = fixture();
  for (const slot of [null, api]) {
    const { host } = await prepareProfile(ctx, slot, base);
    writeFileSync(host.env.CODEBUDDY_AUTH_FILE_PATH!, "{}");
    await expect(prepareProfile(ctx, slot, base)).rejects.toThrow();
  }
});

test("rejects cross-backend use, traversal, redirected directories and hard-linked auth", async () => {
  const { root, ctx, slot, base } = fixture();
  const other = { ...slot, backend: "cli" as const };
  expect(() => profileFor(ctx, other, base)).toThrow();
  expect(() => profileFor({ ...ctx, pluginDataDir: "" }, slot, base)).toThrow();
  for (const id of ["..", "anonymous", "../original", root, "a\\b"]) {
    expect(() => profileFor(ctx, { ...slot, id }, base)).toThrow();
    expect(() => removeProfile(ctx, { ...slot, id })).toThrow();
  }
  const { homeDir, authFile } = profileFor(ctx, slot, base);
  const outside = join(base.configDir, "keep");
  writeFileSync(outside, "untouched");
  mkdirSync(dirname(homeDir), { recursive: true });
  symlinkSync(base.configDir, homeDir, "junction");
  expect(() => profileFor(ctx, slot, base)).toThrow();
  await expect(prepareProfile(ctx, slot, base)).rejects.toThrow();
  expect(() => removeProfile(ctx, slot)).toThrow();
  rmSync(homeDir);
  await prepareProfile(ctx, slot, base);
  linkSync(outside, authFile);
  expect(() => profileFor(ctx, slot, base)).toThrow();
  await expect(prepareProfile(ctx, slot, base)).rejects.toThrow();
  symlinkSync(base.configDir, join(homeDir, "foreign"), "junction");
  removeProfile(ctx, slot);
  expect(readFileSync(outside, "utf8")).toBe("untouched");
});

// Local protocol fixture: report only isolation booleans and fake session IDs.
const CLI = String.raw`
const args = process.argv.slice(2), env = process.env;
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const isolated = env.HOME === env.USERPROFILE && env.CODEBUDDY_AUTH_FILE_PATH.startsWith(env.HOME) &&
  env.CODEBUDDY_CONFIG_DIR.startsWith(env.HOME) && !env.CODEBUDDY_AUTH_TOKEN &&
  args[args.indexOf('--setting-sources') + 1] === 'user' && !args.includes('fixture-value-only');
const result = () => {
  const keyed = env.CODEBUDDY_API_KEY === 'fixture-value-only';
  const resumed = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
  if (keyed) process.stderr.write('fixture-value-only\n');
  send({ type: 'result', subtype: 'success', session_id: 'mock-remote', is_error: false,
    result: JSON.stringify({ isolated, keyed, resumed }), diagnostic: keyed ? 'fixture-value-only' : 'none' });
};
if (args.includes('json')) {
  process.stdin.resume();
  process.stdin.on('end', result);
} else {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const frame = JSON.parse(line);
    if (frame.type === 'user') result();
    else send({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'success', response: {} } });
  });
}
`;

type Frame = Record<string, unknown>;
function open(ctx: KernelHostContext, prepareLaunch: NonNullable<WorkBuddySessionOptions["prepareLaunch"]>, notes: Frame[] = []) {
  let result: ReturnType<typeof Promise.withResolvers<Frame>>;
  const session = new WorkBuddySession({
    host: { ...ctx,
      readStoreChain: async () => ({ chain: notes.filter((note) => note.type === "user"), extras: notes.filter((note) => note.type === "kernel-session") }),
      storeNote: (_: string, note: Frame) => notes.push(note),
    },
    cwd: tmpdir(), instanceId: randomUUID(), resume: { id: "unbound-legacy" },
    emitStream: (message: Frame) => { if (message.type === "result") result.resolve(message); },
  } as unknown as KernelSessionContext, { prepareLaunch, getCachedModels: () => [], getCachedCommands: () => [], getDefaultModel: () => null });
  sessions.push(session);
  const send = () => {
    result = Promise.withResolvers<Frame>();
    session.rawMessage({ type: "user", uuid: randomUUID(), message: { role: "user", content: "mock" } });
    return result.promise;
  };
  return { session, send };
}

test("binds resume to the prepared profile across restarts and session recreation", async () => {
  const { ctx, base, slot, api, logs, secretsRead } = fixture("cli");
  const notes: Frame[] = [];
  let current = api;
  const prepare = () => prepareProfile(ctx, current, base);
  const first = open(ctx, prepare, notes);
  expect(JSON.parse(String((await first.send()).result))).toEqual({ isolated: true, keyed: true, resumed: null });
  expect(first.session.isBusy).toBe(false);
  first.session.refreshAuth();
  expect(JSON.parse(String((await first.send()).result)).resumed).toBe("mock-remote");
  expect(secretsRead).toHaveLength(2);
  await first.session.dispose();
  const second = open(ctx, prepare, notes);
  const resumed = await second.send();
  expect(JSON.parse(String(resumed.result)).resumed).toBe("mock-remote");
  expect(resumed.diagnostic).toBe("[REDACTED]");
  current = slot;
  second.session.refreshAuth();
  expect(JSON.parse(String((await second.send()).result))).toEqual({ isolated: true, keyed: false, resumed: null });
  await second.session.dispose();
  current = api;
  expect(JSON.parse(String((await open(ctx, prepare, notes).send()).result)).resumed).toBeNull();
  expect(JSON.stringify([logs, notes])).not.toContain("fixture-value-only");
  expect(JSON.stringify(notes)).not.toContain(ctx.pluginDataDir);
}, 15_000);

test.each(["cancel", "dispose", "switch"])("does not spawn a stale child after %s during preparation", async (reason) => {
  const { ctx, base, slot, api, logs } = fixture();
  const first = await prepareProfile(ctx, api, base);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<typeof first>();
  let attempts = 0;
  const { session, send } = open(ctx, async () => {
    if (++attempts > 1) return prepareProfile(ctx, slot, base);
    ready.resolve();
    return release.promise;
  });
  const pending = send();
  await ready.promise;
  expect(session.isBusy).toBe(true);
  if (reason === "switch") session.refreshAuth();
  else if (reason === "cancel") await session.cancel();
  else await session.dispose();
  release.resolve(first);
  await Bun.sleep(5);
  if (reason === "switch") {
    expect(JSON.parse(String((await pending).result))).toEqual({ isolated: true, keyed: false, resumed: null });
    expect(attempts).toBe(2);
  } else {
    expect(logs.some((line) => line.includes("Spawning"))).toBe(false);
    if (reason === "cancel") expect((await pending).is_error).toBe(false);
  }
  expect(session.isBusy).toBe(false);
});

test("blocks extra arguments that override private settings or resume an unbound conversation", async () => {
  const { ctx, slot, base, logs } = fixture();
  const { send } = open(ctx, () => prepareProfile(ctx, slot, base));
  for (const arg of ["--setting-sources project", "--settings=external", "--resume=old", "-r old", "--api-key ignored"]) {
    ctx.config.extraArgs = arg;
    expect(await send()).toMatchObject({ is_error: true });
  }
  expect(logs.some((line) => line.includes("Spawning"))).toBe(false);
});

test("auxiliary launches use prepared discovery and an isolated account", async () => {
  const { ctx, api, base } = fixture();
  const { host, paths } = await prepareProfile(ctx, api, base);
  host.config.appPath = join(ctx.pluginDataDir, "not-an-installation");
  const result = await runWorkBuddyAuxiliaryPrompt(host, { prompt: "mock", systemPrompt: "private fixture" }, new AbortController().signal, null, paths);
  expect(JSON.parse(result.text)).toEqual({ isolated: true, keyed: true, resumed: null });
});

test("host CODEBUDDY_INTERNET_ENVIRONMENT never overrides configured cliEdition", async () => {
  const cliFixture = fixture("cli");
  cliFixture.ctx.env.CODEBUDDY_INTERNET_ENVIRONMENT = "foreign";
  cliFixture.ctx.proxyEnv!.codebuddy_internet_environment = "foreign";

  const defaultPrepared = await prepareProfile(cliFixture.ctx, cliFixture.slot, cliFixture.base);
  const defaultEnv = buildWorkBuddyEnv(defaultPrepared.host, defaultPrepared.paths);
  expect(defaultEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");

  cliFixture.ctx.config.cliEdition = "international";
  const intlPrepared = await prepareProfile(cliFixture.ctx, cliFixture.slot, cliFixture.base);
  const intlEnv = buildWorkBuddyEnv(intlPrepared.host, intlPrepared.paths);
  expect(Object.keys(intlEnv).filter((key) => key.toLowerCase() === "codebuddy_internet_environment")).toEqual([]);

  cliFixture.ctx.config.cliEdition = "domestic";
  const domesticPrepared = await prepareProfile(cliFixture.ctx, cliFixture.slot, cliFixture.base);
  const domesticEnv = buildWorkBuddyEnv(domesticPrepared.host, domesticPrepared.paths);
  expect(domesticEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("internal");

  const desktopFixture = fixture("desktop");
  desktopFixture.ctx.env.CODEBUDDY_INTERNET_ENVIRONMENT = "internal";
  desktopFixture.ctx.config.cliEdition = "domestic";
  const desktopPrepared = await prepareProfile(desktopFixture.ctx, desktopFixture.slot, desktopFixture.base);
  const desktopEnv = buildWorkBuddyEnv(desktopPrepared.host, desktopPrepared.paths);
  expect(Object.keys(desktopEnv).filter((key) => key.toLowerCase() === "codebuddy_internet_environment")).toEqual([]);
});
