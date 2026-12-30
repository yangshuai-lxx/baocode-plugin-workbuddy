import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import { INSTALL_CLI_ACTION, installCli, nativeInstallCommand, supportsNativeInstall } from "../src/install.ts";
import { findNativeCli, hasResolvedCli, resolveStandaloneCli, resolveWorkBuddyPaths } from "../src/runtime.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "workbuddy test home-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function file(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fixture", { mode: 0o755 });
  return path;
}

function nativeFixture(platform: NodeJS.Platform) {
  return file(platform === "win32" ? join(home, "AppData", "Local", "codebuddy", "bin", "codebuddy.exe")
    : join(home, ".local", "bin", "codebuddy"));
}

function context(config: Record<string, unknown> = {}) {
  const progress: Array<unknown[]> = [];
  const ctx = {
    config,
    env: { CODEBUDDY_API_KEY: "fixture-secret", BASH_ENV: "injected-bash-startup" },
    secrets: { apiKey: "fixture-secret" },
    reportActionProgress: (...args: unknown[]) => progress.push(args),
  } as unknown as KernelHostContext;
  return { ctx, progress };
}

function child(pid?: number) {
  const events = new EventEmitter();
  return Object.assign(events, {
    pid,
    kill: () => { queueMicrotask(() => events.emit("close", null)); return true; },
  }) as unknown as ChildProcess;
}

describe("native CLI discovery", () => {
  test.each(["win32", "darwin", "linux"] as const)("finds %s installation with a stale PATH", (platform) => {
    const env = { PATH: join(home, "old-path") };
    expect(resolveStandaloneCli({ config: {}, env }, { platform, homeDir: home })).toBeNull();
    const command = nativeFixture(platform);
    expect(findNativeCli(env, platform, home)).toBe(command);
    const paths = resolveWorkBuddyPaths({ config: { runtimeMode: "cli" }, env }, { platform, homeDir: home });
    expect(paths.cliCommand).toBe(command);
    expect(paths.nodePath).toBeNull();
    if (platform === process.platform) expect(hasResolvedCli(paths)).toBe(true);
  });

  test("detects relocated Windows LOCALAPPDATA without depending on the existing PATH", () => {
    const dir = join(home, "remapped Local App Data");
    const command = file(join(dir, "codebuddy", "bin", "codebuddy.exe"));
    const env = { Path: "", LocalAppData: dir };
    expect(resolveStandaloneCli({ config: {}, env }, { platform: "win32", homeDir: home })?.command).toBe(command);
  });

  test("preserves explicit paths, npm and desktop-first runtime selection", () => {
    nativeFixture("win32");
    const npm = file(join(home, "global npm", "codebuddy.cmd"));
    const manual = file(join(home, "manual.exe"));
    const opts = { platform: "win32", homeDir: home } as const;
    const env = { PATH: dirname(npm) };
    expect(resolveStandaloneCli({ config: {}, env }, opts)?.command).toBe(npm);
    expect(resolveStandaloneCli({ config: { cliPath: manual }, env }, opts)?.command).toBe(manual);
    expect(resolveStandaloneCli({ config: { cliPath: join(home, "missing.exe") }, env }, opts)).toBeNull();
    const app = join(home, "desktop");
    file(join(app, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
    expect(resolveWorkBuddyPaths({ config: { appPath: app }, env }, opts).backend).toBe("desktop");
  });
});

describe("official install action", () => {
  test("publishes confirmation and restricts the native OS and architecture matrix", () => {
    expect(INSTALL_CLI_ACTION.id).toBe("install-cli");
    expect(INSTALL_CLI_ACTION.confirm).toBeDefined();
    expect(supportsNativeInstall("win32", "x64")).toBe(true);
    expect(supportsNativeInstall("win32", "arm64")).toBe(false);
    expect(supportsNativeInstall("darwin", "arm64")).toBe(true);
    expect(supportsNativeInstall("linux", "arm64")).toBe(true);
    expect(supportsNativeInstall("freebsd", "x64")).toBe(false);
    expect(nativeInstallCommand("win32")).toContain("https://www.codebuddy.cn/cli/install.ps1");
    expect(nativeInstallCommand("linux")).toContain("https://www.codebuddy.cn/cli/install.sh");
  });

  test.each(["win32", "darwin", "linux"] as const)("launches a fixed %s command without secrets and rescans after success", async (platform) => {
    const { ctx, progress } = context({ cliPath: "fixture-secret; bogus command" });
    const systemEnv = { sYsTeMrOoT: join(home, "Windows"), PATH: "untrusted-path", CODEBUDDY_API_KEY: "fixture-secret" };
    const observed: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
    const result = await installCli(ctx, new AbortController().signal, {
      platform, arch: "x64", homeDir: home, systemEnv,
      spawn(command, args, options) {
        observed.push({ command, args, options });
        const process = child();
        nativeFixture(platform);
        queueMicrotask(() => process.emit("close", 0));
        return process;
      },
    });
    expect(result).toMatchObject({ ok: true, refreshStatus: true, refreshModels: true });
    expect(observed).toHaveLength(1);
    const { command, args, options } = observed[0]!;
    expect(JSON.stringify({ command, args, options, result, progress })).not.toMatch(/fixture-secret|untrusted-path|injected-bash-startup/);
    expect(options).toMatchObject({ shell: false, stdio: "ignore", windowsHide: true, detached: platform !== "win32" });
    expect(existsSync(String(options.cwd))).toBe(false);
    if (platform === "win32") {
      expect(command).toBe(join(systemEnv.sYsTeMrOoT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
      expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
      expect(args[3]).toContain("Get-FileHash");
      expect(args[3]).toContain("-MaximumRedirection 0");
      expect(args[3]).toContain(String.raw`codebuddy-code_Windows_x86_64\.zip\r?$`);
      expect(args[3]).not.toMatch(/ExecutionPolicy|Invoke-Expression|\biex\b|RunAs/);
    } else {
      expect(command).toBe("/bin/bash");
      expect(args.at(-1)).toContain("https://www.codebuddy.cn/cli/install.sh");
      expect(args.at(-1)).toContain("--proto '=https'");
    }
    expect(progress.at(-1)).toEqual(["install-cli", 1]);
    expect(resolveStandaloneCli({ config: {}, env: {} }, { platform, homeDir: home })?.command).toBe(nativeFixture(platform));
  });

  test("returns safe messages for failure, unsupported devices, and a missing result", async () => {
    const { ctx, progress } = context();
    const base = { platform: "linux", arch: "x64", homeDir: home } as const;
    const action = new AbortController();
    const bad = await installCli(ctx, action.signal, {
      ...base, spawn: () => { throw new Error("fixture-secret"); },
    });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify([bad, progress])).not.toContain("fixture-secret");
    const missing = await installCli(ctx, action.signal, {
      ...base, spawn: () => {
        const proc = child();
        queueMicrotask(() => proc.emit("close", 0));
        return proc;
      },
    });
    expect(missing).toMatchObject({ ok: false, refreshStatus: true });
    const unsupported = await installCli(ctx, action.signal, {
      ...base, platform: "win32", arch: "arm64", spawn: () => { throw new Error("unexpected spawn"); },
    });
    expect(unsupported).toMatchObject({ ok: false, message: { en: expect.stringContaining("does not support") } });
  });

  test("can cancel the Windows process tree, and does not start duplicate or canceled actions", async () => {
    const { ctx } = context();
    const request = new AbortController();
    const systemRoot = join(home, "Windows");
    const root = child(4351);
    const calls: Array<{ command: string; args: string[] }> = [];
    const options = {
      platform: "win32", arch: "x64", homeDir: home, systemEnv: { SystemRoot: systemRoot },
      spawn(command: string, args: string[]) {
        calls.push({ command, args });
        if (calls.length === 1) return root;
        const killer = child();
        queueMicrotask(() => { killer.emit("exit", 0); root.emit("close", null); });
        return killer;
      },
    } as const;
    const action = installCli(ctx, request.signal, options);
    expect(await installCli(ctx, request.signal, options)).toMatchObject({ ok: false, message: { en: expect.stringContaining("already running") } });
    request.abort();
    expect(await action).toMatchObject({ ok: false, message: { en: expect.stringContaining("canceled") } });
    expect(await installCli(ctx, request.signal, options)).toMatchObject({ ok: false, message: { en: expect.stringContaining("canceled") } });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ command: join(systemRoot, "System32", "taskkill.exe"), args: ["/pid", "4351", "/t", "/f"] });
  });

  test("stops a hung installer at the deadline", async () => {
    const { ctx, progress } = context();
    const result = await installCli(ctx, new AbortController().signal, {
      platform: "linux", arch: "x64", homeDir: home, timeoutMs: 5, spawn: () => child(),
    });
    expect(result).toMatchObject({ ok: false, message: { en: expect.stringContaining("timed out") } });
    expect(progress.at(-1)).toEqual(["install-cli", 1]);
  });
});
