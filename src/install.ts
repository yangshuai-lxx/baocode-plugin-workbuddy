import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { KernelHostContext, PluginActionResult, PluginActionSpec } from "@baocode/kernel-sdk";
import { findNativeCli } from "./runtime.ts";

const SCRIPT_BASE = "https://www.codebuddy.cn/cli";
const WINDOWS_RELEASES = "https://acc-1258344699.cos.accelerate.myqcloud.com/@tencent-ai/codebuddy-code/releases";
const INSTALL_TIMEOUT_MS = 4 * 60_000;
const TIMED_OUT = Symbol("CodeBuddy CLI installation timed out");

export const CLI_INSTALL_GUIDE = "https://www.codebuddy.cn/docs/cli/installation";

const text = (en: string, zh: string) => ({ en, zh });

export const INSTALL_CLI_ACTION: PluginActionSpec = {
  id: "install-cli",
  label: text("Install CodeBuddy CLI", "安装 CodeBuddy CLI"),
  style: "primary",
  busyLabel: text("Installing…", "安装中…"),
  confirm: text(
    "Download and run Tencent's official CodeBuddy CLI installer for your user account? It may update your PATH or shell profile. WorkBuddy Desktop will stay unchanged.",
    "下载并运行腾讯官方 CodeBuddy CLI 安装程序？它可能更新当前用户的 PATH 或终端配置，不会改动 WorkBuddy 桌面端。",
  ),
};

export function supportsNativeInstall(platform: NodeJS.Platform, arch: string): boolean {
  return platform === "win32" ? arch === "x64"
    : (platform === "linux" || platform === "darwin") && (arch === "x64" || arch === "arm64");
}

/** Official manual instructions; the plugin action never evaluates a downloaded PowerShell script. */
export function nativeInstallCommand(platform: NodeJS.Platform): string {
  if (platform === "win32") return `irm ${SCRIPT_BASE}/install.ps1 | iex`;
  if (platform === "darwin" || platform === "linux") return `curl -fsSL ${SCRIPT_BASE}/install.sh | bash`;
  return "npm install -g @tencent-ai/codebuddy-code";
}

function readEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return Object.entries(env).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
}

const POSIX_INSTALL = [
  'script="$TMPDIR/install.sh"',
  `status=$(curl -q --proto '=https' --tlsv1.2 -fsS --max-filesize 524288 -o "$script" -w '%{http_code}' '${SCRIPT_BASE}/install.sh')`,
  '[[ "$status" == 200 ]]',
  'exec /bin/bash "$script"',
].join("\n");

// The vendor's Windows bootstrap is unsigned. Run its documented native-binary
// flow with a fixed local command, never the downloaded PowerShell text.
const WINDOWS_INSTALL = [
  "$ErrorActionPreference = 'Stop'",
  "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
  `$repo = '${WINDOWS_RELEASES}'`,
  "$archive = 'codebuddy-code_Windows_x86_64.zip'",
  "function Get-ReleaseText($url) {",
  "  $response = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri $url",
  "  if ($response.StatusCode -ne 200) { throw 'Unexpected response' }",
  "  if ($response.Content -is [byte[]]) { return [Text.Encoding]::UTF8.GetString($response.Content) }",
  "  return [string]$response.Content",
  "}",
  "$latest = (Get-ReleaseText ($repo + '/latest')).Trim()",
  "if ($latest -cnotmatch '^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$') { exit 1 }",
  "$base = $repo + '/download/' + $latest + '/'",
  "$checksums = Get-ReleaseText ($base + 'checksums.txt')",
  String.raw`$sum = [regex]::Match($checksums, '(?m)^([0-9a-fA-F]{64})[ \t]+\*?codebuddy-code_Windows_x86_64\.zip\r?$')`,
  "if (-not $sum.Success) { exit 1 }",
  "$zip = Join-Path $env:TEMP $archive",
  "Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -Uri ($base + $archive) -OutFile $zip",
  "if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $sum.Groups[1].Value) { exit 1 }",
  "Add-Type -AssemblyName System.IO.Compression.FileSystem",
  "$binary = Join-Path $env:TEMP 'codebuddy.exe'",
  "$bundle = [IO.Compression.ZipFile]::OpenRead($zip)",
  "try {",
  "  $entry = $bundle.GetEntry('codebuddy.exe')",
  "  if (-not $entry) { exit 1 }",
  "  [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $binary, $false)",
  "} finally { $bundle.Dispose() }",
  "& $binary install",
  "exit $LASTEXITCODE",
].join("\n");

interface InstallOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  systemEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

let installing = false;

export async function installCli(
  ctx: KernelHostContext,
  signal: AbortSignal,
  options: InstallOptions = {},
): Promise<PluginActionResult> {
  const { platform = process.platform, arch = process.arch, homeDir = homedir(), systemEnv = process.env,
    timeoutMs = INSTALL_TIMEOUT_MS, spawn: launch = spawn } = options;
  const actionId = INSTALL_CLI_ACTION.id;
  const canceled = text("Installation canceled. Files already installed may remain.", "已取消安装。已安装的文件可能仍会保留。");
  if (signal.aborted) return { ok: false, message: canceled };
  if (!supportsNativeInstall(platform, arch)) {
    return { ok: false, message: text("The native installer does not support this device. See the official installation guide.", "官方原生安装程序不支持此设备，请查看官方安装指南。") };
  }
  if (installing) {
    return { ok: false, message: text("An installation is already running.", "已有安装正在进行。") };
  }
  if (findNativeCli(systemEnv, platform, homeDir)) {
    return { ok: true, refreshStatus: true, refreshModels: true, message: text("The native CodeBuddy CLI is already installed.", "原生 CodeBuddy CLI 已安装。") };
  }

  installing = true;
  const deadline = new AbortController();
  const actionSignal = AbortSignal.any([signal, deadline.signal]);
  const timeout = setTimeout(() => deadline.abort(TIMED_OUT), timeoutMs);
  let scratch: string | undefined;
  try {
    ctx.reportActionProgress(actionId, null, text("Downloading and installing the official CLI…", "正在下载并安装官方 CLI…"));
    scratch = mkdtempSync(join(tmpdir(), "baocode-codebuddy-install-"));
    const win = platform === "win32";
    const systemRoot = readEnv(systemEnv, "SystemRoot");
    if (win && (!systemRoot || !isAbsolute(systemRoot))) throw new Error("Missing Windows system directory");
    const system32 = win ? join(systemRoot!, "System32") : "";
    const powershell = join(system32, "WindowsPowerShell", "v1.0");
    // Do not inherit plugin secrets, shell startup hooks, or executable lookup from the host.
    const env: NodeJS.ProcessEnv = { HOME: homeDir, TMPDIR: scratch, TEMP: scratch, TMP: scratch };
    if (win) {
      env.SystemRoot = systemRoot;
      env.WINDIR = systemRoot;
      env.ComSpec = join(system32, "cmd.exe");
      env.PATH = [system32, systemRoot, powershell].join(";");
      env.USERPROFILE = homeDir;
      env.LOCALAPPDATA = readEnv(systemEnv, "LOCALAPPDATA") ?? join(homeDir, "AppData", "Local");
      env.APPDATA = readEnv(systemEnv, "APPDATA") ?? join(homeDir, "AppData", "Roaming");
    } else {
      env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin";
      env.CURL_HOME = scratch;
      env.WGETRC = join(scratch, ".curlrc");
      writeFileSync(env.WGETRC, "", { mode: 0o600 });
    }
    const result = await new Promise<boolean>((done) => {
      if (actionSignal.aborted) return done(false);
      const command = win ? join(powershell, "powershell.exe") : "/bin/bash";
      const args = win
        ? ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_INSTALL]
        : ["--noprofile", "--norc", "-ec", POSIX_INSTALL];
      const child = launch(command, args, {
        env, cwd: scratch, shell: false, windowsHide: true, stdio: "ignore", detached: !win,
      });
      let killGrace: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        clearTimeout(killGrace);
        actionSignal.removeEventListener("abort", stop);
        done(ok);
      };
      const stop = () => {
        killGrace = setTimeout(() => {
          child.kill("SIGKILL");
          finish(false);
        }, 3_000);
        if (child.pid && win) {
          try {
            const killer = launch(join(system32, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
              env, cwd: scratch, shell: false, windowsHide: true, stdio: "ignore",
            });
            killer.once("error", () => child.kill("SIGKILL"));
            killer.once("exit", (code) => { if (code !== 0) child.kill("SIGKILL"); });
            return;
          } catch {
            // Fall back to stopping the installer itself if taskkill is unavailable.
          }
        } else if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            // The installer group may already have exited.
          }
        }
        child.kill("SIGKILL");
      };
      child.once("error", () => finish(false));
      child.once("close", (code) => finish(code === 0));
      actionSignal.addEventListener("abort", stop, { once: true });
      if (actionSignal.aborted) stop();
    });
    if (actionSignal.aborted) {
      return { ok: false, message: actionSignal.reason === TIMED_OUT
        ? text("Installation timed out. Check your connection and try again.", "安装超时，请检查网络后重试。")
        : canceled };
    }
    if (!result) throw new Error("Installer did not finish successfully");
    if (!findNativeCli(systemEnv, platform, homeDir)) {
      return { ok: false, refreshStatus: true, message: text("The installer finished, but the CLI was not found. Check the official installation guide.", "安装程序已结束，但未找到 CLI，请查看官方安装指南。") };
    }
    return { ok: true, refreshStatus: true, refreshModels: true, message: typeof ctx.config.cliPath === "string" && ctx.config.cliPath.trim()
      ? text("The native CLI was installed. Clear the configured CLI path to use automatic detection.", "原生 CLI 已安装。清空手动配置的 CLI 路径即可自动检测。")
      : text("The native CodeBuddy CLI was installed.", "原生 CodeBuddy CLI 已安装。") };
  } catch {
    return { ok: false, message: text("Installation failed. Check your connection and system policy, or see the official installation guide.", "安装失败，请检查网络和系统策略，或查看官方安装指南。") };
  } finally {
    clearTimeout(timeout);
    try {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    } catch {
      // A system scanner can briefly hold an installer file open.
    }
    installing = false;
    ctx.reportActionProgress(actionId, 1);
  }
}
