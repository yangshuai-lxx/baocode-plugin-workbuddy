import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import type { AccountSlot } from "./accounts.ts";
import { syncCustomModels } from "./byok.ts";
import { resolveWorkBuddyPaths, type WorkBuddyPaths } from "./runtime.ts";

const SLOT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const UNSAFE_PROFILE = "Invalid WorkBuddy account directory or file.";

function profileHome(ctx: KernelHostContext, backend: string, slot: AccountSlot | null): string {
  if (!ctx.pluginDataDir || !isAbsolute(ctx.pluginDataDir) ||
      (backend !== "desktop" && backend !== "cli") ||
      (slot && (slot.backend !== backend || !SLOT_ID.test(slot.id)))) {
    throw new Error(UNSAFE_PROFILE);
  }
  const root = resolve(ctx.pluginDataDir);
  if (dirname(root) === root) throw new Error(UNSAFE_PROFILE);
  return join(root, "profiles", backend, slot?.id ?? "anonymous");
}

// Walk from the host-owned root down, before creating any nested directory.
// lstat rejects junctions and dangling symlinks as well as ordinary file links.
function privateDirs(root: string, dirs: string[], create: boolean): void {
  const paths = new Set([root]);
  for (const dir of dirs) {
    if (!dir.startsWith(root + sep)) throw new Error(UNSAFE_PROFILE);
    let path = root;
    for (const part of dir.slice(root.length + 1).split(sep)) {
      path = join(path, part);
      paths.add(path);
    }
  }
  for (const path of paths) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(UNSAFE_PROFILE);
    if (!create) continue;
    if (!stat) mkdirSync(path, { recursive: path === root, mode: 0o700 });
    else if (path !== root && process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) {
      chmodSync(path, 0o700);
    }
  }
}

function checkFile(path: string, secure = false): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(UNSAFE_PROFILE);
  if (secure && process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) {
    chmodSync(path, 0o600);
  }
  return true;
}

// Listing accounts must not re-discover the executable and parse the full
// product catalog for every credential check.
export function profileFiles(ctx: KernelHostContext, slot: AccountSlot | null, backend = slot?.backend) {
  backend ??= ctx.config.runtimeMode === "cli" ? "cli" : "desktop";
  const homeDir = profileHome(ctx, backend, slot);
  const configDir = join(homeDir, backend === "desktop" ? ".workbuddy" : ".codebuddy");
  // Match the standalone CLI's default under its private HOME as well, for
  // versions predating the absolute CODEBUDDY_AUTH_FILE_PATH override.
  const dataDir = process.platform === "win32" ? join(homeDir, "AppData", "Local")
    : process.platform === "darwin" ? join(homeDir, "Library", "Application Support")
    : join(homeDir, ".local", "share");
  const authFile = backend === "desktop" ? join(configDir, "auth", "workbuddy-desktop.info")
    : join(dataDir, "CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info");
  privateDirs(resolve(ctx.pluginDataDir), [configDir, dirname(authFile)], false);
  checkFile(authFile);
  checkFile(`${authFile}.logged-out`);
  return { configDir, homeDir, authFile };
}

export function profileFor(
  ctx: KernelHostContext,
  slot: AccountSlot | null,
  base: WorkBuddyPaths = resolveWorkBuddyPaths(ctx),
): { paths: WorkBuddyPaths; homeDir: string; authFile: string } {
  const { configDir, homeDir, authFile } = profileFiles(ctx, slot, base.backend ?? undefined);
  return { paths: { ...base, configDir }, homeDir, authFile };
}

// Settings, product snapshots, sidecar sockets and auth file descriptors all
// take precedence over normal sign-in. Filter both maps before proxy merging.
function cleanEnv(source: Record<string, string | undefined> = {}) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(?:CODEBUDDY|WORKBUDDY|CBC|CLIENT_INFO|ACC_PRODUCT_CONFIG|ENV_PRODUCT_CLI_ACCOUNT_TYPE)(?:_|$)/i.test(key) &&
    !/^(?:HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|LOCALAPPDATA|APPDATA|CONFIG_DIR|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME|XDG_RUNTIME_DIR|DISABLE_AUTOUPDATER|NODE_OPTIONS)$/i.test(key) &&
    !/(?:^|_)(?:API_?KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_FILE_PATH|CREDENTIALS)$/i.test(key),
  ));
}

export async function prepareProfile(
  ctx: KernelHostContext,
  slot: AccountSlot | null,
  base: WorkBuddyPaths = resolveWorkBuddyPaths(ctx),
): Promise<{ host: KernelHostContext; paths: WorkBuddyPaths }> {
  const { paths, homeDir, authFile } = profileFor(ctx, slot, base);
  const { configDir } = paths;
  const directories = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_DATA_HOME: join(homeDir, ".local", "share"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    XDG_RUNTIME_DIR: join(homeDir, ".runtime"),
  };
  const backgroundPlugins = Object.entries(ctx.env)
    .find(([key]) => key.toUpperCase() === "CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT")?.[1]?.trim();
  const env: KernelHostContext["env"] = {
    ...cleanEnv(ctx.env),
    ...(backgroundPlugins && { CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT: backgroundPlugins }),
    ...directories,
    ...(process.platform === "win32" && {
      HOMEDRIVE: parse(homeDir).root.slice(0, -1),
      HOMEPATH: homeDir.slice(parse(homeDir).root.length - 1),
    }),
    CODEBUDDY_CONFIG_DIR: configDir,
    CODEBUDDY_AUTH_FILE_PATH: authFile,
    CODEBUDDY_API_KEY_HELPER_DISABLED: "1",
    ...(paths.backend === "desktop" && { WORKBUDDY_CONFIG_DIR: configDir, WORKBUDDY_DATA_DIR: configDir }),
    ...(slot?.kind !== "oauth" && { CODEBUDDY_CREDENTIALS_IN_MEMORY: "1" }),
  };
  if (slot?.kind === "apiKey") {
    // A probe can be cancelled and its slot removed while the keychain is open.
    // A late reply must not recreate that slot or copy BYOK credentials into it.
    privateDirs(resolve(ctx.pluginDataDir), [homeDir], true);
    let key: string | undefined;
    try {
      key = (await ctx.getSecret(`workbuddy.apiKey.${slot.id}`))?.trim();
    } catch {
      // Do not propagate the host/keychain error or use a fallback credential.
    }
    if (!key || /[\0\r\n]/.test(key)) {
      throw new Error(ctx.locale?.toLowerCase().startsWith("zh")
        ? "无法从系统密钥链读取此账号的 API Key，请重新添加账号。"
        : "This account's API key is unavailable in the system keychain. Add the account again.");
    }
    if (!lstatSync(homeDir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(UNSAFE_PROFILE);
    env.CODEBUDDY_API_KEY = key;
  }

  privateDirs(resolve(ctx.pluginDataDir), [configDir, dirname(authFile), ...Object.values(directories)], true);
  if (checkFile(authFile, true) && slot?.kind !== "oauth") throw new Error(UNSAFE_PROFILE);
  checkFile(`${authFile}.logged-out`);
  checkFile(join(configDir, "settings.json"));
  syncCustomModels(base.configDir, configDir);
  const host = { ...ctx, env, proxyEnv: cleanEnv(ctx.proxyEnv), config: { ...ctx.config, configDir } };
  return { host, paths };
}

export function removeProfile(ctx: KernelHostContext, slot: AccountSlot): void {
  const homeDir = profileHome(ctx, slot.backend, slot);
  // Windows may keep the CLI's working directory open briefly after SIGTERM.
  // Some hosts ignore rmSync's maxRetries, so retry only transient lock errors.
  for (let attempt = 0; ; attempt++) {
    privateDirs(resolve(ctx.pluginDataDir), [homeDir], false);
    try {
      rmSync(homeDir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 5 ||
          (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
    }
  }
}
