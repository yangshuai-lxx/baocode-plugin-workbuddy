import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import * as kernelSdk from "@baocode/kernel-sdk";
import {
  findExecutable,
  type KernelHostContext,
  type KernelOption,
  type ModelListResult,
  type PluginActionResult,
} from "@baocode/kernel-sdk";

export const WORKBUDDY_DOCS_URL =
  "https://www.workbuddy.cn/docs/workbuddy/Overview";

export const DEFAULT_APP_PATHS = [
  "/Applications/WorkBuddy.app",
  join(homedir(), "Applications", "WorkBuddy.app"),
];

export type WorkBuddyProxyMode = "bypass-workbuddy" | "system" | "follow";
export type WorkBuddyRuntimeMode = "auto" | "desktop" | "cli";
export type WorkBuddyCliEdition = "domestic" | "international";
export type WorkBuddyBackendKind = "desktop" | "cli";
export type WorkBuddyBillingHost = "www.workbuddy.cn" | "www.codebuddy.cn" | "www.codebuddy.ai";
export type AuthHostResolution =
  | { ok: true; host: WorkBuddyBillingHost; explicit: boolean }
  | { ok: false };

const ALLOWED_BILLING_HOSTS: ReadonlySet<string> = new Set([
  "www.workbuddy.cn",
  "www.codebuddy.cn",
  "www.codebuddy.ai",
]);

const OIDC_ISSUER_PATH_PATTERN = /^\/auth(?:-v2)?\/realms\/[a-z0-9_-]+\/?$/i;

function normalizeBillingHostCandidate(raw: string, backend: WorkBuddyBackendKind): string {
  const host = raw.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  if (host === "copilot.tencent.com" || host === "www.codebuddy.cn" || host === "www.workbuddy.cn") {
    return backend === "desktop" ? "www.workbuddy.cn" : "www.codebuddy.cn";
  }
  return host;
}

function normalizeIssuerHostCandidate(raw: string, backend: WorkBuddyBackendKind): string {
  const trimmed = raw.trim();
  if (/^https:\/\//i.test(trimmed)) {
    const parsed = URL.parse(trimmed);
    if (
      parsed &&
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      !parsed.search &&
      !parsed.hash &&
      (parsed.pathname === "/" || OIDC_ISSUER_PATH_PATTERN.test(parsed.pathname))
    ) {
      return normalizeBillingHostCandidate(parsed.hostname, backend);
    }
  }
  return normalizeBillingHostCandidate(trimmed, backend);
}

export function decodeJwtPayload(token: unknown): Record<string, unknown> {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length !== 3) return {};
  try {
    return asRecord(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")));
  } catch {
    return {};
  }
}

export function resolveAuthBillingHost(
  auth: Record<string, unknown>,
  backend: WorkBuddyBackendKind,
  edition?: WorkBuddyCliEdition,
  claims = decodeJwtPayload(auth.accessToken),
): AuthHostResolution {
  const domainRaw = asString(auth.domain);
  const issRaw = asString(claims.iss);
  const domainHost = domainRaw ? normalizeBillingHostCandidate(domainRaw, backend) : null;
  const issHost = issRaw ? normalizeIssuerHostCandidate(issRaw, backend) : null;

  if (domainHost !== null && !ALLOWED_BILLING_HOSTS.has(domainHost)) return { ok: false };
  if (issHost !== null && !ALLOWED_BILLING_HOSTS.has(issHost)) return { ok: false };
  if (domainHost !== null && issHost !== null && domainHost !== issHost) return { ok: false };

  const explicitHost = (domainHost ?? issHost) as WorkBuddyBillingHost | null;
  if (explicitHost !== null) {
    if (backend === "cli" && edition) {
      const expected: WorkBuddyBillingHost = edition === "domestic" ? "www.codebuddy.cn" : "www.codebuddy.ai";
      if (explicitHost !== expected) return { ok: false };
    }
    return { ok: true, host: explicitHost, explicit: true };
  }

  const host: WorkBuddyBillingHost =
    backend === "desktop"
      ? "www.workbuddy.cn"
      : edition === "domestic"
        ? "www.codebuddy.cn"
        : "www.codebuddy.ai";
  return { ok: true, host, explicit: false };
}

export const WORKBUDDY_BYPASS_DOMAINS: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "::1",
  "workbuddy.cn",
  "codebuddy.cn",
  "copilot.tencent.com",
  "tencentbuddy.com",
  "galileotelemetry.tencent.com",
];

const LOCAL_LOOPBACK_NO_PROXY: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "::1",
];

const WINDOWS_UNINSTALL_ROOTS = [
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];

const STANDALONE_CLI_PACKAGE = "@tencent-ai/codebuddy-code";
const REGISTRY_EMPTY_CACHE_TTL_MS = 10_000;
const PROBE_FORCE_KILL_GRACE_MS = 3_000;

interface WindowsRegistryCache {
  dirs: string[];
  displayVersionByDir: Map<string, string>;
  fetchedAt: number;
}

let cachedWinRegistry: WindowsRegistryCache | null = null;

export interface WorkBuddyPaths {
  backend: WorkBuddyBackendKind | null;
  cliCommand: string | null;
  appPath: string | null;
  appExecutable: string | null;
  resourcesDir: string | null;
  cliEntry: string | null;
  cliDir: string | null;
  nodePath: string | null;
  configDir: string;
  appVersion: string | null;
  cliVersion: string | null;
  deviceId: string | null;
}

export interface ResolvedWorkBuddyApp {
  appPath: string;
  appExecutable: string | null;
  resourcesDir: string | null;
  cliDir: string;
  cliEntry: string;
}

export interface WorkBuddyAuthSummary {
  signedIn: boolean;
  loggedOut?: true;
  uid: string | null;
  nickname?: string | null;
  accountType: string | null;
  editionType?: string | null;
  loginMethod: string | null;
  enterpriseName: string | null;
  displayLabel: string | null;
}

export interface WorkBuddyCliFlags {
  contextWindow: boolean;
  autocompact: boolean;
  autocompactAuto: boolean;
}

export const MIN_CONTEXT_WINDOW_TOKENS = 32_000;

export interface WorkBuddyModelInfo {
  id: string;
  label: string;
  description?: string;
  isCustom: boolean;
  channel?: "paid";
  vendor?: string;
  supportedEfforts: string[];
  defaultEffort?: string;
  contextWindow?: number;
  defaultContextLength?: number;
  supportedContextLengths?: number[];
  maxOutputTokens?: number;
  credits?: string;
}

export interface WorkBuddyProbeResult {
  models: WorkBuddyModelInfo[];
  currentModelId: string | null;
  commands: Array<{ name: string; description?: string }>;
  accountLabel: string | null;
  signedIn: boolean;
  succeeded: boolean;
}

const EFFORT_LABELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function expandHome(input: string, homeDir = homedir()): string {
  const trimmed = input.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function readJsonSafe(filePath: string): unknown {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function statKind(targetPath: string): "file" | "dir" | null {
  try {
    const st = statSync(targetPath);
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function compareSemverLike(a: string, b: string): number {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return a.localeCompare(b);
}

function findEnvValueCaseInsensitive(
  source: Record<string, string | undefined> | undefined,
  lowerKey: string,
): string | null {
  if (!source) return null;
  for (const [key, value] of Object.entries(source)) {
    if (key.toLowerCase() === lowerKey && typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function expandWindowsEnvVars(
  value: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return value.replace(/%([^%]+)%/g, (full, name: string) => {
    const resolved = findEnvValueCaseInsensitive(env, name.toLowerCase());
    return resolved ?? full;
  });
}

function stripQuotesAndTrailingSlash(value: string): string {
  let out = value.trim();
  if (
    (out.startsWith('"') && out.endsWith('"')) ||
    (out.startsWith("'") && out.endsWith("'"))
  ) {
    out = out.slice(1, -1).trim();
  }
  return out.replace(/[\\/]+$/, "");
}

function extractDirFromExePath(rawValue: string): string | null {
  let cleaned = rawValue.trim();
  if (!cleaned) return null;

  // Strip icon index suffix such as `,0` or `,-1` from DisplayIcon.
  cleaned = cleaned.replace(/,\s*-?\d+\s*$/, "").trim();

  if (cleaned.startsWith('"')) {
    const closeIdx = cleaned.indexOf('"', 1);
    if (closeIdx > 1) {
      cleaned = cleaned.slice(1, closeIdx).trim();
    }
  } else {
    const exeMatch = cleaned.match(/^(.*?\.exe)(?:\s|$)/i);
    if (exeMatch?.[1]) {
      cleaned = exeMatch[1].trim();
    }
  }

  cleaned = stripQuotesAndTrailingSlash(cleaned);
  if (!cleaned) return null;

  if (/\.exe$/i.test(cleaned)) {
    const lastSep = Math.max(
      cleaned.lastIndexOf("\\"),
      cleaned.lastIndexOf("/"),
    );
    if (lastSep > 0) {
      return cleaned.slice(0, lastSep);
    }
    return null;
  }
  return cleaned;
}

function parseWindowsRegistryDetails(
  regOutput: string,
  env: Record<string, string | undefined> = process.env,
): {
  dirs: string[];
  displayVersionByDir: Map<string, string>;
} {
  const installLocations: string[] = [];
  const iconDirs: string[] = [];
  const uninstallDirs: string[] = [];
  const displayVersionByDir = new Map<string, string>();

  // Group lines by registry key section so DisplayVersion can be associated
  // with the install directories from the same Uninstall entry.
  interface Section {
    dirs: string[];
    displayVersion: string | null;
  }
  const sections: Section[] = [];
  let current: Section = { dirs: [], displayVersion: null };
  sections.push(current);

  for (const rawLine of regOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^HKEY_/i.test(trimmed)) {
      current = { dirs: [], displayVersion: null };
      sections.push(current);
      continue;
    }

    const match = rawLine.match(
      /^\s*(InstallLocation|DisplayIcon|UninstallString|QuietUninstallString|DisplayVersion)\s+(REG_(?:SZ|EXPAND_SZ))\s+(.+)$/i,
    );
    if (!match) continue;
    const keyName = match[1]!.toLowerCase();
    const regType = match[2]!.toUpperCase();
    let rawValue = match[3]!.trim();
    if (!rawValue) continue;

    if (regType === "REG_EXPAND_SZ") {
      rawValue = expandWindowsEnvVars(rawValue, env);
    }

    if (keyName === "displayversion") {
      const ver = stripQuotesAndTrailingSlash(rawValue);
      if (ver) current.displayVersion = ver;
      continue;
    }

    let dir: string | null = null;
    if (keyName === "installlocation") {
      dir = stripQuotesAndTrailingSlash(rawValue) || null;
      if (dir) installLocations.push(dir);
    } else if (keyName === "displayicon") {
      dir = extractDirFromExePath(rawValue);
      if (dir) iconDirs.push(dir);
    } else {
      dir = extractDirFromExePath(rawValue);
      if (dir) uninstallDirs.push(dir);
    }
    if (dir) {
      current.dirs.push(dir);
    }
  }

  for (const section of sections) {
    if (!section.displayVersion) continue;
    for (const dir of section.dirs) {
      const norm = dir.toLowerCase();
      if (!displayVersionByDir.has(norm)) {
        displayVersionByDir.set(norm, section.displayVersion);
      }
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of [...installLocations, ...iconDirs, ...uninstallDirs]) {
    const norm = dir.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(dir);
  }
  return {
    dirs: out,
    displayVersionByDir,
  };
}

/**
 * Parses `reg.exe query` output from Windows Uninstall keys and extracts
 * candidate WorkBuddy installation directories in priority order.
 */
export function parseWindowsRegistryInstallDirs(
  regOutput: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  return parseWindowsRegistryDetails(regOutput, env).dirs;
}

export function clearWindowsRegistryCache(): void {
  cachedWinRegistry = null;
}

function bufferHasNonAscii(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i]! >= 0x80) return true;
  }
  return false;
}

function queryWindowsRegistryViaPowerShell(
  env: Record<string, string | undefined> = process.env,
): {
  dirs: string[];
  displayVersionByDir: Map<string, string>;
} | null {
  const psScript = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$roots = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
    "$names = 'DisplayVersion','InstallLocation','DisplayIcon','UninstallString','QuietUninstallString'",
    "Get-ItemProperty -Path $roots -ErrorAction SilentlyContinue | Where-Object { ($_.DisplayName -like '*WorkBuddy*') -or ($_.InstallLocation -like '*WorkBuddy*') -or ($_.DisplayIcon -like '*WorkBuddy*') } | ForEach-Object { $item = $_; 'HKEY_' + $item.PSChildName; foreach ($name in $names) { $value = $item.$name; if ($value) { $name + ' REG_EXPAND_SZ ' + $value } } }",
  ].join("; ");

  try {
    const raw = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return parseWindowsRegistryDetails(raw, env);
  } catch {
    return null;
  }
}

function queryWindowsRegistryInfo(
  env: Record<string, string | undefined> = process.env,
): WindowsRegistryCache {
  const now = Date.now();
  if (cachedWinRegistry !== null) {
    if (
      cachedWinRegistry.dirs.length > 0 ||
      now - cachedWinRegistry.fetchedAt < REGISTRY_EMPTY_CACHE_TTL_MS
    ) {
      return cachedWinRegistry;
    }
  }

  const found: string[] = [];
  const seenDirs = new Set<string>();
  const displayVersionByDir = new Map<string, string>();
  let sawNonAscii = false;

  const mergeDetails = (details: ReturnType<typeof parseWindowsRegistryDetails>) => {
    for (const [k, v] of details.displayVersionByDir) {
      if (!displayVersionByDir.has(k)) {
        displayVersionByDir.set(k, v);
      }
    }
    for (const dir of details.dirs) {
      const norm = dir.toLowerCase();
      if (seenDirs.has(norm)) continue;
      seenDirs.add(norm);
      found.push(dir);
    }
  };

  const matchedKeys = new Set<string>();
  const fastDeadline = Date.now() + 1_000;
  for (const root of WINDOWS_UNINSTALL_ROOTS) {
    const remaining = fastDeadline - Date.now();
    if (remaining <= 0) break;
    try {
      const buf = execFileSync(
        "reg.exe",
        ["query", root, "/s", "/f", "WorkBuddy", "/d"],
        {
          windowsHide: true,
          timeout: remaining,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      if (bufferHasNonAscii(buf)) {
        sawNonAscii = true;
      }
      const output = buf.toString("utf8");
      mergeDetails(parseWindowsRegistryDetails(output, env));
      for (const line of output.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (/^HKEY_/i.test(trimmed)) {
          matchedKeys.add(trimmed);
        }
      }
    } catch {
      // reg.exe exits with code 1 when no matches are found, or may time out.
    }
  }

  // Inspect matched Uninstall keys directly so InstallLocation and DisplayVersion
  // are found even when installed into a custom folder name.
  for (const key of matchedKeys) {
    const remaining = fastDeadline - Date.now();
    if (remaining <= 0) break;
    try {
      const buf = execFileSync("reg.exe", ["query", key], {
        windowsHide: true,
        timeout: remaining,
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (bufferHasNonAscii(buf)) {
        sawNonAscii = true;
      }
      const detail = buf.toString("utf8");
      mergeDetails(parseWindowsRegistryDetails(detail, env));
    } catch {
      // Ignore inaccessible key.
    }
  }

  // reg.exe may output a local code page or replace unsupported characters
  // with question marks. Recover the original paths through Unicode queries.
  const unicodeResult =
    sawNonAscii || found.some((dir) => dir.includes("?")) ||
    (matchedKeys.size > 0 && found.length === 0) || Date.now() >= fastDeadline
      ? queryWindowsRegistryViaPowerShell(env)
      : null;
  if (unicodeResult) {
    for (const [key, version] of unicodeResult.displayVersionByDir) {
      displayVersionByDir.set(key, version);
    }
  }
  const dirs = [...(unicodeResult?.dirs ?? []), ...found].filter((dir, i, all) => {
    const key = dir.toLowerCase();
    return !/[?\uFFFD]/.test(dir) && all.findIndex((other) => other.toLowerCase() === key) === i;
  });
  cachedWinRegistry = { dirs, displayVersionByDir, fetchedAt: Date.now() };
  return cachedWinRegistry;
}

function queryWindowsRegistryInstallDirs(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return queryWindowsRegistryInfo(env).dirs;
}

function getWindowsRegistryDisplayVersion(
  appPath: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const info = queryWindowsRegistryInfo(env);
  const key = stripQuotesAndTrailingSlash(appPath).toLowerCase();
  return info.displayVersionByDir.get(key) ?? null;
}

export function getDefaultAppPaths(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/WorkBuddy.app",
      join(homeDir, "Applications", "WorkBuddy.app"),
    ];
  }

  if (platform === "win32") {
    const candidates: string[] = [];
    if (process.platform === "win32") {
      candidates.push(...queryWindowsRegistryInstallDirs(env));
    }
    const localAppData = findEnvValueCaseInsensitive(env, "localappdata");
    if (localAppData) {
      candidates.push(join(localAppData, "Programs", "WorkBuddy"));
    }
    const programFiles = findEnvValueCaseInsensitive(env, "programfiles");
    if (programFiles) {
      candidates.push(join(programFiles, "WorkBuddy"));
    }
    const programFilesX86 = findEnvValueCaseInsensitive(
      env,
      "programfiles(x86)",
    );
    if (programFilesX86) {
      candidates.push(join(programFilesX86, "WorkBuddy"));
    }

    const seen = new Set<string>();
    const deduped: string[] = [];
    for (const candidate of candidates) {
      const norm = candidate.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      deduped.push(candidate);
    }
    return deduped;
  }

  return [
    "/opt/apps/workbuddy",
    "/opt/WorkBuddy",
    "/usr/lib/workbuddy",
    join(homeDir, ".local", "share", "workbuddy"),
  ];
}

function isSafeVersionToken(token: string): boolean {
  if (!token) return false;
  if (token.includes("/") || token.includes("\\") || token.includes("..")) {
    return false;
  }
  return /^\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.test(token);
}

/**
 * Reads the active version number from WorkBuddy 5.13+ `activation.record`
 * (typically line 4, e.g. `5.13.2`).
 */
function readActivationRecordVersion(appDir: string): string | null {
  try {
    const recordPath = join(appDir, "activation.record");
    if (statKind(recordPath) !== "file") return null;
    const content = readFileSync(recordPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (isSafeVersionToken(line)) {
        return line;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function extractVersionFromVersionedResources(
  resourcesDir: string | null,
): string | null {
  if (!resourcesDir) return null;
  const parent = dirname(resourcesDir);
  const grandParent = dirname(parent);
  if (basename(grandParent).toLowerCase() !== "versions") return null;
  const verName = basename(parent);
  return isSafeVersionToken(verName) ? verName : null;
}

function findAppExecutable(
  appDir: string,
  platform: NodeJS.Platform,
  versionDir: string | null = null,
): string | null {
  const candidates =
    platform === "win32"
      ? [
          join(appDir, "WorkBuddy.exe"),
          join(appDir, "workbuddy.exe"),
          ...(versionDir
            ? [
                join(versionDir, "WorkBuddy-app.exe"),
                join(versionDir, "WorkBuddy.exe"),
              ]
            : []),
        ]
      : platform === "darwin"
        ? [join(appDir, "Contents", "MacOS", "WorkBuddy")]
        : [
            join(appDir, "workbuddy"),
            join(appDir, "WorkBuddy"),
            join(appDir, "workbuddy-desktop"),
            ...(versionDir
              ? [
                  join(versionDir, "WorkBuddy-app"),
                  join(versionDir, "workbuddy"),
                  join(versionDir, "WorkBuddy"),
                ]
              : []),
          ];

  for (const candidate of candidates) {
    if (statKind(candidate) === "file") return candidate;
  }
  return null;
}

function inferAppLayoutFromCliDir(
  cliDir: string,
  platform: NodeJS.Platform,
  explicitExe: string | null = null,
): {
  appPath: string;
  appExecutable: string | null;
  resourcesDir: string | null;
} {
  const unpackedDir = dirname(cliDir);
  if (basename(unpackedDir).toLowerCase() === "app.asar.unpacked") {
    const resourcesDir = dirname(unpackedDir);
    const parent = dirname(resourcesDir);
    if (basename(parent).toLowerCase() === "contents") {
      const appPath = dirname(parent);
      return {
        appPath,
        appExecutable: explicitExe ?? findAppExecutable(appPath, platform),
        resourcesDir,
      };
    }
    // WorkBuddy 5.13+ multi-version layout: `<appDir>/versions/<ver>/resources/...`
    const grandParent = dirname(parent);
    if (basename(grandParent).toLowerCase() === "versions") {
      const appPath = dirname(grandParent);
      return {
        appPath,
        appExecutable:
          explicitExe ?? findAppExecutable(appPath, platform, parent),
        resourcesDir,
      };
    }
    return {
      appPath: parent,
      appExecutable: explicitExe ?? findAppExecutable(parent, platform),
      resourcesDir,
    };
  }
  return {
    appPath: cliDir,
    appExecutable: explicitExe,
    resourcesDir: null,
  };
}

function resolveVersionedInstallDir(
  baseDir: string,
  platform: NodeJS.Platform,
  explicitExe: string | null,
): ResolvedWorkBuddyApp | null {
  const versionsDir = join(baseDir, "versions");
  if (statKind(versionsDir) !== "dir") return null;

  const tryVersionDir = (verDir: string): ResolvedWorkBuddyApp | null => {
    if (statKind(verDir) !== "dir") return null;
    const resourcesDir = join(verDir, "resources");
    const cliDir = join(resourcesDir, "app.asar.unpacked", "cli");
    const cliEntry = join(cliDir, "bin", "codebuddy");
    if (statKind(cliEntry) === "file") {
      return {
        appPath: baseDir,
        appExecutable:
          explicitExe ?? findAppExecutable(baseDir, platform, verDir),
        resourcesDir,
        cliDir,
        cliEntry,
      };
    }
    return null;
  };

  // 1. Prefer the activated version recorded in `activation.record`.
  const activeVer = readActivationRecordVersion(baseDir);
  if (activeVer) {
    const activeHit = tryVersionDir(join(versionsDir, activeVer));
    if (activeHit) return activeHit;
  }

  // 2. Fallback: scan `versions/*` in descending semver order (skip hidden dirs).
  try {
    const entries = readdirSync(versionsDir)
      .filter(isSafeVersionToken)
      .sort((a, b) => {
        const aCore = a.split("-", 1)[0]!;
        const bCore = b.split("-", 1)[0]!;
        return compareSemverLike(bCore, aCore) ||
          Number(b === bCore) - Number(a === aCore) ||
          compareSemverLike(b, a);
      });
    for (const ver of entries) {
      if (activeVer && ver === activeVer) continue;
      const hit = tryVersionDir(join(versionsDir, ver));
      if (hit) return hit;
    }
  } catch {
    // Ignore unreadable versions directory.
  }

  return null;
}

/**
 * Resolves the bundled WorkBuddy CLI entry and desktop layout from a candidate
 * path that may point to an install directory (including 5.13+ `versions/`
 * multi-version layouts), macOS `.app`, desktop executable, `resources`
 * directory, `cli` directory, or directly to `bin/codebuddy`.
 */
export function resolveCliFromAppCandidate(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): ResolvedWorkBuddyApp | null {
  const resolved = resolve(candidate);
  const kind = statKind(resolved);
  if (!kind) return null;

  let baseDir = resolved;
  let explicitExe: string | null = null;

  if (kind === "file") {
    const fileName = basename(resolved).toLowerCase();
    const parentDir = dirname(resolved);
    if (
      basename(parentDir).toLowerCase() === "bin" &&
      (fileName === "codebuddy" ||
        fileName === "codebuddy.js" ||
        fileName === "codebuddy.mjs" ||
        fileName === "codebuddy.cjs")
    ) {
      const cliDir = dirname(parentDir);
      const layout = inferAppLayoutFromCliDir(cliDir, platform);
      return {
        ...layout,
        cliDir,
        cliEntry: resolved,
      };
    }

    explicitExe = resolved;
    const grandParent = dirname(parentDir);
    if (
      basename(parentDir).toLowerCase() === "macos" &&
      basename(grandParent).toLowerCase() === "contents"
    ) {
      baseDir = dirname(grandParent);
    } else {
      baseDir = parentDir;
    }
  }

  // Case 1: Candidate is the `cli` directory itself.
  const directEntry = join(baseDir, "bin", "codebuddy");
  if (statKind(directEntry) === "file") {
    const layout = inferAppLayoutFromCliDir(baseDir, platform, explicitExe);
    return {
      ...layout,
      cliDir: baseDir,
      cliEntry: directEntry,
    };
  }

  // Case 2: Candidate is the Electron `resources` / `Contents/Resources` directory.
  const resourcesCliDir = join(baseDir, "app.asar.unpacked", "cli");
  const resourcesCliEntry = join(resourcesCliDir, "bin", "codebuddy");
  if (statKind(resourcesCliEntry) === "file") {
    const layout = inferAppLayoutFromCliDir(
      resourcesCliDir,
      platform,
      explicitExe,
    );
    return {
      ...layout,
      resourcesDir: layout.resourcesDir ?? baseDir,
      cliDir: resourcesCliDir,
      cliEntry: resourcesCliEntry,
    };
  }

  // Case 3a: WorkBuddy 5.13+ multi-version layout under `<appDir>/versions/`.
  const versioned = resolveVersionedInstallDir(baseDir, platform, explicitExe);
  if (versioned) {
    return versioned;
  }

  // Case 3b: Legacy direct install directory / macOS `.app` / `versions/<ver>` dir.
  const resourceLayouts =
    platform === "darwin"
      ? [join(baseDir, "Contents", "Resources"), join(baseDir, "resources")]
      : [join(baseDir, "resources"), join(baseDir, "Contents", "Resources")];

  for (const resourcesDir of resourceLayouts) {
    const cliDir = join(resourcesDir, "app.asar.unpacked", "cli");
    const cliEntry = join(cliDir, "bin", "codebuddy");
    if (statKind(cliEntry) === "file") {
      const layout = inferAppLayoutFromCliDir(cliDir, platform, explicitExe);
      return {
        ...layout,
        resourcesDir: layout.resourcesDir ?? resourcesDir,
        cliDir,
        cliEntry,
      };
    }
  }

  return null;
}

function isExecutableFileForPlatform(
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  if (statKind(filePath) !== "file") return false;
  if (platform === "win32") return /\.(?:exe|cmd|bat|com)$/i.test(filePath);
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findNodeBinaryInVersionDir(
  versionDir: string,
  platform: NodeJS.Platform,
): string | null {
  const candidates =
    platform === "win32"
      ? [join(versionDir, "node.exe"), join(versionDir, "bin", "node.exe")]
      : [join(versionDir, "bin", "node"), join(versionDir, "node")];

  for (const candidate of candidates) {
    if (isExecutableFileForPlatform(candidate, platform)) return candidate;
  }
  return null;
}

function searchNodeVersionsDir(
  versionsDir: string,
  platform: NodeJS.Platform,
): string | null {
  if (statKind(versionsDir) !== "dir") return null;

  // Support `versions/current` as either a directory/symlink or a plain text
  // pointer file (WorkBuddy Desktop on Windows writes the active version name
  // such as `22.22.2-3` into `versions/current`).
  const currentPath = join(versionsDir, "current");
  const currentKind = statKind(currentPath);
  if (currentKind === "dir") {
    const fromCurrentDir = findNodeBinaryInVersionDir(currentPath, platform);
    if (fromCurrentDir) return fromCurrentDir;
  } else if (currentKind === "file") {
    try {
      const targetVer = readFileSync(currentPath, "utf8").trim();
      if (
        targetVer &&
        !targetVer.includes("/") &&
        !targetVer.includes("\\") &&
        !targetVer.includes("..")
      ) {
        const fromPointer = findNodeBinaryInVersionDir(
          join(versionsDir, targetVer),
          platform,
        );
        if (fromPointer) return fromPointer;
      }
    } catch {
      // Ignore unreadable current pointer file.
    }
  }

  try {
    const entries = readdirSync(versionsDir)
      .filter((name) => !name.startsWith(".") && name !== "current")
      .sort(compareSemverLike)
      .reverse();
    for (const ver of entries) {
      const candidate = findNodeBinaryInVersionDir(
        join(versionsDir, ver),
        platform,
      );
      if (candidate) return candidate;
    }
  } catch {
    // Ignore unreadable directory.
  }
  return null;
}

export function findBundledNode(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const plat = `${platform}-${arch}`;
  const flatVersions = join(configDir, "binaries", "node", "versions");
  const platformVersions = join(
    configDir,
    "binaries",
    "node",
    "platforms",
    plat,
    "versions",
  );

  const searchOrder =
    platform === "win32"
      ? [flatVersions, platformVersions]
      : [platformVersions, flatVersions];

  for (const versionsDir of searchOrder) {
    const found = searchNodeVersionsDir(versionsDir, platform);
    if (found) return found;
  }
  return null;
}

/**
 * Resolves a Node.js executable and argument vector for `child_process.spawn`,
 * unwrapping Windows `.cmd`/`.bat` shims via `@baocode/kernel-sdk`'s
 * `resolveSpawnCommand` when available and falling back to `cmd.exe /d /s /c`.
 */
export function resolveNodeSpawn(
  nodePath: string,
  args: string[],
  env?: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; windowsVerbatimArguments?: true } {
  const sdkResolveSpawn = (
    kernelSdk as {
      resolveSpawnCommand?: (
        executable: string,
        argv: string[],
        opts?: {
          env?: Record<string, string | undefined>;
          platform?: NodeJS.Platform;
        },
      ) => { command: string; args: string[] };
    }
  ).resolveSpawnCommand;
  const { command, args: resolvedArgs } = sdkResolveSpawn?.(nodePath, args, {
    env,
    platform,
  }) ?? { command: nodePath, args };

  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
    const values = [command, ...resolvedArgs];
    // cmd.exe expands percent variables even inside quotes. Keep arbitrary
    // arguments on the direct executable path instead of passing them to cmd.
    if (values.some((value) => /["%\x00\r\n]/.test(value))) {
      throw new Error("Cannot pass these arguments through a Windows Node.js shim. Set nodePath to node.exe.");
    }
    const comspec =
      findEnvValueCaseInsensitive(env ?? process.env, "comspec") ?? "cmd.exe";
    const commandLine = values
      .map((value) => `"${value.replace(/\\+$/, "$&$&")}"`)
      .join(" ");
    return {
      command: comspec,
      args: ["/d", "/v:off", "/s", "/c", `"${commandLine}"`],
      windowsVerbatimArguments: true,
    };
  }

  return { command, args: resolvedArgs };
}

export function resolveRuntimeMode(config?: Record<string, unknown>): WorkBuddyRuntimeMode {
  const mode = config?.runtimeMode;
  return mode === "desktop" || mode === "cli" ? mode : "auto";
}

export function resolveCliEdition(config?: Record<string, unknown>): WorkBuddyCliEdition {
  return asString(config?.cliEdition) === "international" ? "international" : "domestic";
}

function isNodeCliScript(command: string, platform = process.platform): boolean {
  return /\.(?:[mc]?js)$/i.test(command) ||
    (platform === "win32" && /(?:^|[\\/])bin[\\/]codebuddy$/i.test(command));
}

export function hasResolvedCli(paths: WorkBuddyPaths): boolean {
  if (paths.backend === "desktop") {
    return Boolean(paths.cliEntry && paths.nodePath);
  }
  return paths.backend === "cli" && Boolean(paths.cliCommand &&
    (!isNodeCliScript(paths.cliCommand) || paths.nodePath));
}

export function resolveCliSpawn(
  paths: WorkBuddyPaths,
  cliArgs: string[],
  env?: Record<string, string | undefined>,
): ReturnType<typeof resolveNodeSpawn> {
  if (paths.backend === "desktop") {
    return resolveNodeSpawn(paths.nodePath!, [paths.cliEntry!, ...cliArgs], env);
  }
  const command = paths.cliCommand!;
  return isNodeCliScript(command)
    ? resolveNodeSpawn(paths.nodePath!, [command, ...cliArgs], env)
    : resolveNodeSpawn(command, cliArgs, env);
}

/** Official native install location, including when BaoCode inherited an older PATH. */
export function findNativeCli(
  env: Record<string, string | undefined>,
  platform = process.platform,
  homeDir = homedir(),
): string | null {
  if (platform === "win32") {
    const defaultLocalAppData = join(homeDir, "AppData", "Local");
    const localAppData = findEnvValueCaseInsensitive(env, "localappdata");
    for (const dir of new Set([localAppData && isAbsolute(localAppData) ? localAppData : defaultLocalAppData, defaultLocalAppData])) {
      const command = join(dir, "codebuddy", "bin", "codebuddy.exe");
      if (isExecutableFileForPlatform(command, platform)) return command;
    }
  } else if (platform === "darwin" || platform === "linux") {
    const command = join(homeDir, ".local", "bin", "codebuddy");
    if (isExecutableFileForPlatform(command, platform)) return command;
  }
  return null;
}

export function resolveStandaloneCli(
  ctx: Pick<KernelHostContext, "config" | "env">,
  opts?: { platform?: NodeJS.Platform; homeDir?: string },
): { command: string; dir: string | null; version: string | null } | null {
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? homedir();
  const configured = asString(ctx.config.cliPath);
  const prefix = findEnvValueCaseInsensitive(ctx.env, "npm_config_prefix");
  const appData = findEnvValueCaseInsensitive(ctx.env, "appdata");
  const extraDirs = [
    ...(prefix ? [platform === "win32" ? prefix : join(prefix, "bin")] : []),
    ...(platform === "win32"
      ? [join(appData ?? join(homeDir, "AppData", "Roaming"), "npm")]
      : ["/usr/local/bin", join(homeDir, ".npm-global", "bin")]),
  ];
  let command: string | null;
  if (configured) {
    const candidate = resolve(expandHome(configured, homeDir));
    command = (isNodeCliScript(candidate, platform)
      ? statKind(candidate) === "file"
      : isExecutableFileForPlatform(candidate, platform)) ? candidate : null;
  } else {
    command = findExecutable("codebuddy", {
      alternates: ["cbc", "codebuddy-code"], env: ctx.env, extraDirs, platform, homeDir,
    });
    if (!command) {
      const native = findNativeCli(ctx.env, platform, homeDir);
      return native ? { command: native, dir: null, version: null } : null;
    }
  }
  if (!command) return null;

  let target = command;
  try {
    target = realpathSync(command);
  } catch {
    // Keep the resolved executable path if its symlink cannot be inspected.
  }
  const binDir = dirname(command);
  const packageDirs = new Set([
    dirname(target),
    dirname(dirname(target)),
    join(binDir, "node_modules", STANDALONE_CLI_PACKAGE),
    join(binDir, "..", "lib", "node_modules", STANDALONE_CLI_PACKAGE),
  ]);
  for (const dir of packageDirs) {
    const pkg = asRecord(readJsonSafe(join(dir, "package.json")));
    if (pkg.name !== STANDALONE_CLI_PACKAGE) continue;
    if (platform === "win32" && /\.(?:cmd|bat)$/i.test(command)) {
      // Bypass the official npm wrapper so arguments stay out of cmd.exe and
      // cancelling authentication terminates Node itself.
      const bins = asRecord(pkg.bin);
      const name = basename(command).replace(/\.(?:cmd|bat)$/i, "").toLowerCase();
      const entry = asString(bins[name]) ?? asString(pkg.bin);
      if (entry) {
        const target = resolve(dir, entry);
        const relativeEntry = relative(dir, target);
        if (relativeEntry !== ".." && !relativeEntry.startsWith(`..${sep}`) &&
          !isAbsolute(relativeEntry) && isNodeCliScript(target, platform) && statKind(target) === "file") {
          command = target;
        }
      }
    }
    return { command, dir, version: asString(pkg.version) };
  }
  return { command, dir: null, version: null };
}

function readInfoPlistVersion(appPath: string): string | null {
  try {
    const plistPath = join(appPath, "Contents", "Info.plist");
    if (!existsSync(plistPath)) return null;
    const content = readFileSync(plistPath, "utf8");
    const match = content.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/,
    );
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

export function resolveWorkBuddyPaths(
  ctx: Pick<KernelHostContext, "config" | "env">,
  opts?: {
    platform?: NodeJS.Platform;
    arch?: string;
    homeDir?: string;
  },
): WorkBuddyPaths {
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const homeDir = opts?.homeDir ?? homedir();

  const runtimeMode = resolveRuntimeMode(ctx.config);
  const configuredApp = asString(ctx.config.appPath);

  let appPath: string | null = null;
  let appExecutable: string | null = null;
  let resourcesDir: string | null = null;
  let cliDir: string | null = null;
  let cliEntry: string | null = null;
  let desktopPackage: Record<string, unknown> = {};

  if (runtimeMode !== "cli") {
    const appCandidates = configuredApp
      ? [resolve(expandHome(configuredApp, homeDir))]
      : getDefaultAppPaths(platform, ctx.env, homeDir);

    for (const candidate of appCandidates) {
      const resolved = resolveCliFromAppCandidate(candidate, platform);
      if (!resolved) continue;
      const pkg = asRecord(readJsonSafe(join(resolved.cliDir, "package.json")));
      // An npm package set as appPath by mistake must not receive Desktop identity.
      if (!resolved.resourcesDir && pkg.name === STANDALONE_CLI_PACKAGE) continue;
      desktopPackage = pkg;
      appPath = resolved.appPath;
      appExecutable = resolved.appExecutable;
      resourcesDir = resolved.resourcesDir;
      cliDir = resolved.cliDir;
      cliEntry = resolved.cliEntry;
      break;
    }
  }

  const standalone = runtimeMode === "cli" || (runtimeMode === "auto" && !cliEntry)
    ? resolveStandaloneCli(ctx, { platform, homeDir })
    : null;
  const backend: WorkBuddyBackendKind | null = standalone
    ? "cli"
    : runtimeMode !== "cli" && cliEntry ? "desktop" : null;
  const useCliConfig = runtimeMode === "cli" || backend === "cli";
  const configDirRaw = asString(ctx.config.configDir) ??
    findEnvValueCaseInsensitive(ctx.env, useCliConfig ? "codebuddy_config_dir" : "workbuddy_config_dir") ??
    join(homeDir, useCliConfig ? ".codebuddy" : ".workbuddy");
  const configDir = resolve(expandHome(configDirRaw, homeDir));

  const configuredNode = asString(ctx.config.nodePath);
  let nodePath: string | null = null;
  if (backend === "desktop" || (standalone && isNodeCliScript(standalone.command, platform))) {
    if (configuredNode) {
      const candidate = resolve(expandHome(configuredNode, homeDir));
      if (isExecutableFileForPlatform(candidate, platform)) nodePath = candidate;
    }
    if (backend === "desktop") nodePath ??= findBundledNode(configDir, platform, arch);
    nodePath ??= findExecutable("node", { env: ctx.env, platform, homeDir });
  }

  if (backend !== "desktop") {
    return {
      backend,
      cliCommand: standalone?.command ?? null,
      appPath,
      appExecutable,
      resourcesDir: null,
      cliEntry: null,
      cliDir: standalone?.dir ?? null,
      nodePath,
      configDir,
      appVersion: null,
      cliVersion: standalone?.version ?? null,
      deviceId: null,
    };
  }

  const pubCustom = asRecord(asRecord(desktopPackage.publishConfig).customPackage);
  const cliVersion = asString(pubCustom.version) ?? asString(desktopPackage.version);

  const lastLaunch = asRecord(readJsonSafe(join(configDir, "last-launch.json")));
  const cliProduct = cliDir
    ? asRecord(readJsonSafe(join(cliDir, "product.json")))
    : {};
  const accProductCache = asRecord(
    readJsonSafe(join(configDir, "cache", "acc-product-config-v3.json")),
  );
  // The selected directory reflects the CLI we will actually run, including
  // when activation.record still points to a missing or different version.
  const appVersion =
    extractVersionFromVersionedResources(resourcesDir) ??
    (appPath ? readActivationRecordVersion(appPath) : null) ??
    asString(lastLaunch.version) ??
    (appPath ? readInfoPlistVersion(appPath) : null) ??
    asString(cliProduct.genieVersion) ??
    asString(accProductCache.genieVersion) ??
    (appPath && platform === "win32" && process.platform === "win32"
      ? getWindowsRegistryDisplayVersion(appPath, ctx.env)
      : null);

  let deviceId: string | null = null;
  try {
    const idPath = join(configDir, "device-id");
    if (existsSync(idPath)) {
      deviceId = asString(readFileSync(idPath, "utf8"));
    }
  } catch {
    // Ignore unreadable device-id.
  }

  return {
    backend,
    cliCommand: null,
    appPath,
    appExecutable,
    resourcesDir,
    cliEntry,
    cliDir,
    nodePath,
    configDir,
    appVersion,
    cliVersion,
    deviceId,
  };
}

const PROXY_ENV_KEYS_LOWER: ReadonlySet<string> = new Set([
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "ftp_proxy",
  "socks_proxy",
  "socks5_proxy",
  "npm_config_proxy",
  "npm_config_https_proxy",
  "npm_config_noproxy",
  "yarn_proxy",
  "yarn_https_proxy",
  "grpc_proxy",
  "node_use_env_proxy",
  "otel_exporter_otlp_proxy_url",
  "global_agent_http_proxy",
  "global_agent_https_proxy",
  "global_agent_no_proxy",
  "workbuddy_proxy_source",
  "workbuddy_pac_rpc_socket",
  "workbuddy_pac_rpc_token",
]);

const PROXY_URL_PRIORITY_KEYS: readonly string[] = [
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "socks5_proxy",
  "socks_proxy",
];

export function resolveProxyMode(
  config?: Record<string, unknown>,
): WorkBuddyProxyMode {
  const raw = asString(config?.proxyMode);
  if (raw === "bypass-workbuddy" || raw === "system" || raw === "follow") {
    return raw;
  }
  if (config && typeof config.bypassProxy === "boolean") {
    return config.bypassProxy === false ? "follow" : "system";
  }
  return "bypass-workbuddy";
}

export function shouldBypassProxy(config?: Record<string, unknown>): boolean {
  return resolveProxyMode(config) !== "follow";
}

export function stripProxyEnv(
  env: Record<string, string | undefined>,
  proxyEnv?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const blocked = new Set<string>(PROXY_ENV_KEYS_LOWER);
  for (const key of Object.keys(proxyEnv ?? {})) {
    blocked.add(key.toLowerCase());
  }
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!blocked.has(key.toLowerCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function mergeNoProxyEnv(
  env: Record<string, string | undefined>,
  proxyEnv: Record<string, string | undefined> | undefined,
  domains: readonly string[],
): Record<string, string | undefined> {
  const existingEntries: string[] = [];
  const seen = new Set<string>();
  const addEntry = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    existingEntries.push(trimmed);
  };

  const out: Record<string, string | undefined> = {};
  const suppliedKeys = new Set(Object.keys(proxyEnv ?? {}).map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "no_proxy") {
      value?.split(",").forEach(addEntry);
    } else if (process.platform !== "win32" || !suppliedKeys.has(key.toLowerCase())) {
      out[key] = value;
    }
  }
  for (const [key, value] of Object.entries(proxyEnv ?? {})) {
    if (key.toLowerCase() === "no_proxy") {
      value?.split(",").forEach(addEntry);
    } else {
      out[key] = value;
    }
  }

  for (const domain of domains) {
    addEntry(domain);
  }

  const merged = existingEntries.join(",");
  out.NO_PROXY = merged;
  out.no_proxy = merged;
  return out;
}

function sanitizeProxyUrl(raw: string): string | null {
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.host) return null;
    return parsed.origin === "null" ? `${parsed.protocol}//${parsed.host}` : parsed.origin;
  } catch {
    return null;
  }
}

export function describeHostProxyUrl(
  proxyEnv?: Record<string, string | undefined>,
): string | null {
  return describeEnvProxyUrl(proxyEnv);
}

export function describeEnvProxyUrl(
  env?: Record<string, string | undefined>,
): string | null {
  for (const key of PROXY_URL_PRIORITY_KEYS) {
    const found = findEnvValueCaseInsensitive(env, key);
    const url = found && sanitizeProxyUrl(found);
    if (url) return url;
  }
  return null;
}

export function describeProxyUrl(
  env: Record<string, string | undefined>,
  proxyEnv?: Record<string, string | undefined>,
): string | null {
  return describeHostProxyUrl(proxyEnv) ?? describeEnvProxyUrl(env);
}

export function resolveStrictMcpConfig(
  config?: Record<string, unknown>,
): boolean {
  return config?.strictMcpConfig !== false;
}

export function buildLaunchBaseEnv(
  ctx: Pick<KernelHostContext, "env"> & {
    config?: Record<string, unknown>;
    proxyEnv?: Record<string, string | undefined>;
  },
): Record<string, string | undefined> {
  const mode = resolveProxyMode(ctx.config);
  if (mode === "system") {
    return stripProxyEnv(ctx.env, ctx.proxyEnv);
  }
  const domains = mode === "follow" ? LOCAL_LOOPBACK_NO_PROXY : WORKBUDDY_BYPASS_DOMAINS;
  const merged = mergeNoProxyEnv(ctx.env, ctx.proxyEnv, domains);
  if (mode === "bypass-workbuddy") {
    // WorkBuddy's Galileo/OTLP telemetry exporter checks
    // `OTEL_EXPORTER_OTLP_PROXY_URL ?? HTTPS_PROXY` without honoring NO_PROXY.
    // Setting it to an empty string short-circuits the fallback so telemetry
    // also goes direct while keeping HTTPS_PROXY available for non-WorkBuddy tools.
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === "otel_exporter_otlp_proxy_url") {
        delete merged[key];
      }
    }
    merged.OTEL_EXPORTER_OTLP_PROXY_URL = "";
  }
  return merged;
}

export function buildNetworkConfigSignature(
  ctx: Pick<KernelHostContext, "env"> & {
    config?: Record<string, unknown>;
    proxyEnv?: Record<string, string | undefined>;
  },
): string {
  const proxyMode = resolveProxyMode(ctx.config);
  const trackedKeys = new Set([
    ...PROXY_ENV_KEYS_LOWER,
    ...Object.keys(ctx.proxyEnv ?? {}).map((key) => key.toLowerCase()),
  ]);
  const byKey = ([a]: [string, unknown], [b]: [string, unknown]) =>
    a < b ? -1 : a > b ? 1 : 0;
  const envEntries = Object.entries(ctx.env)
    .filter(([key]) => trackedKeys.has(key.toLowerCase()))
    .sort(byKey);
  const proxyEnvEntries = Object.entries(ctx.proxyEnv ?? {}).sort(byKey);
  // Hash raw settings so credentials affect invalidation without appearing in
  // the signature and even changes to normalized NO_PROXY values are tracked.
  const digest = createHash("sha256")
    .update(JSON.stringify({ proxyMode, envEntries, proxyEnvEntries }))
    .digest("hex");

  return `${proxyMode}:${digest}`;
}

export function buildRuntimeConfigSignature(
  ctx: Pick<KernelHostContext, "env"> & {
    config?: Record<string, unknown>;
    proxyEnv?: Record<string, string | undefined>;
  },
  backend?: WorkBuddyBackendKind | null,
): string {
  const cfg = ctx.config ?? {};
  const runtimeMode = resolveRuntimeMode(cfg);
  const effectiveBackend = backend ?? (runtimeMode === "desktop" ? "desktop" : runtimeMode === "cli" ? "cli" : null);
  const extraArgsRaw = cfg.extraArgs;
  const extraArgs =
    typeof extraArgsRaw === "string"
      ? extraArgsRaw
      : Array.isArray(extraArgsRaw)
        ? extraArgsRaw.map(String).join("\u0000")
        : "";
  return JSON.stringify({
    network: buildNetworkConfigSignature(ctx),
    runtimeMode,
    cliEdition: effectiveBackend === "desktop" ? null : resolveCliEdition(cfg),
    cliPath: asString(cfg.cliPath) ?? "",
    appPath: asString(cfg.appPath) ?? "",
    configDir: asString(cfg.configDir) ?? "",
    nodePath: asString(cfg.nodePath) ?? "",
    strictMcpConfig: resolveStrictMcpConfig(cfg),
    extraArgs,
  });
}

function stripHostRuntimeEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(NODE_OPTIONS|WORKBUDDY_APP_VERSION|CLIENT_INFO_(PLATFORM|PRODUCT|PLUGIN)_VERSION)$/i.test(key),
  ));
}

export function buildWorkBuddyEnv(
  ctx: Pick<KernelHostContext, "env"> & {
    config?: Record<string, unknown>;
    proxyEnv?: Record<string, string | undefined>;
  },
  paths: WorkBuddyPaths,
): Record<string, string | undefined> {
  const base = stripHostRuntimeEnv(buildLaunchBaseEnv(ctx));
  // Avoid background built-in marketplace zip downloads/extractions on every
  // headless BaoCode session unless the caller explicitly opted in.
  const disableBackgroundPlugins =
    findEnvValueCaseInsensitive(base, "codebuddy_plugin_background_management") === null
      ? { CODEBUDDY_PLUGIN_BACKGROUND_MANAGEMENT: "0" }
      : {};
  if (paths.backend === "cli") {
    const env = Object.fromEntries(Object.entries(base).filter(([key]) =>
      !/^(WORKBUDDY_|CLIENT_INFO_)/i.test(key) &&
      !/^(CODEBUDDY_HOST|CODEBUDDY_FORCE_LITE_WB_BUNDLE|CODEBUDDY_FORCE_HEADLESS_BUNDLE|CODEBUDDY_CONFIG_DIR|CODEBUDDY_DISABLE_IDE|CODEBUDDY_INTERNET_ENVIRONMENT|DISABLE_AUTOUPDATER)$/i.test(key),
    ));
    const cliEdition = resolveCliEdition(ctx.config);
    return {
      ...env,
      ...disableBackgroundPlugins,
      CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1",
      CODEBUDDY_CONFIG_DIR: paths.configDir,
      CODEBUDDY_DISABLE_IDE: "1",
      ...(cliEdition === "domestic" ? { CODEBUDDY_INTERNET_ENVIRONMENT: "internal" } : {}),
      DISABLE_AUTOUPDATER: "1",
    };
  }
  const env: Record<string, string | undefined> = {
    ...base,
    ...disableBackgroundPlugins,
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
    CODEBUDDY_FORCE_HEADLESS_BUNDLE: "1",
    CODEBUDDY_CONFIG_DIR: paths.configDir,
    WORKBUDDY_CONFIG_DIR: paths.configDir,
    WORKBUDDY_DATA_DIR: paths.configDir,
    WORKBUDDY_DATA_FOLDER_NAME: ".workbuddy",
    WORKBUDDY_NODE_ENV: "production",
    CODEBUDDY_HOST: "workbuddy-desktop",
    CODEBUDDY_DISABLE_IDE: "1",
    CODEBUDDY_API_KEY_HELPER_DISABLED: "1",
    CODEBUDDY_WEBFETCH_DISABLE_LOCAL_FALLBACK: "0",
    DISABLE_AUTOUPDATER: "1",
    CBC_SESSION_CONFIG_SYNC: "1",
    CLIENT_INFO_APPLICATION_NAME: "WorkBuddy",
    CLIENT_INFO_PLATFORM: "WorkBuddy",
    CLIENT_INFO_IDE_TYPE: "WorkBuddy",
    CLIENT_INFO_PRODUCT_NAME: "WorkBuddy",
    CLIENT_INFO_PLUGIN_NAME: "workbuddy-desktop",
  };
  if (paths.appVersion) {
    env.WORKBUDDY_APP_VERSION = paths.appVersion;
    env.CLIENT_INFO_PLATFORM_VERSION = paths.appVersion;
    env.CLIENT_INFO_PRODUCT_VERSION = paths.appVersion;
    env.CLIENT_INFO_PLUGIN_VERSION = paths.appVersion;
  }
  if (paths.resourcesDir) {
    env.WORKBUDDY_RESOURCES_PATH = paths.resourcesDir;
  }
  if (paths.cliVersion) {
    env.CLIENT_INFO_USER_AGENT_EXTENSION = `CLI/${paths.cliVersion}`;
  }
  if (paths.deviceId) {
    env.CLIENT_INFO_MACHINE_ID = paths.deviceId;
  }
  return env;
}

function formatSafeAccountLabel(params: {
  enterpriseName: string | null;
  nickname: string | null;
  loginMethod: string | null;
  accountType: string | null;
  editionType: string | null;
  uid: string | null;
}): string | null {
  const {
    enterpriseName,
    nickname,
    loginMethod,
    accountType,
    editionType,
    uid,
  } = params;
  if (enterpriseName) return enterpriseName;
  if (nickname && nickname !== ".") {
    const suffix = editionType ?? accountType;
    return suffix ? `${nickname} (${suffix})` : nickname;
  }
  if (loginMethod && accountType) {
    return `${loginMethod} (${accountType})`;
  }
  if (accountType && editionType) {
    return `${accountType} (${editionType})`;
  }
  if (uid) {
    return uid.length > 12 ? `${uid.slice(0, 8)}…` : uid;
  }
  return null;
}

function summarizeAccount(
  account: Record<string, unknown>,
  desktopInfo = false,
): WorkBuddyAuthSummary | null {
  const uid = asString(account.uid) ?? asString(account.uniqueUserId);
  if (!uid) return null;
  const accountType = asString(account.type);
  const loginMethod = asString(account.loginMethod);
  const enterpriseName = asString(account.enterpriseName);
  const nickname = asString(account.nickname);
  const editionType = asString(account.editionType);
  const displayLabel = desktopInfo && !enterpriseName && loginMethod && accountType
    ? `${loginMethod} (${accountType})`
    : formatSafeAccountLabel({ enterpriseName, nickname, loginMethod, accountType, editionType, uid });
  return { signedIn: true, uid, nickname, accountType, editionType, loginMethod, enterpriseName, displayLabel };
}

function readAuthInfo(path: string, desktopInfo = false): WorkBuddyAuthSummary | null {
  if (existsSync(`${path}.logged-out`)) return null;
  const raw = asRecord(readJsonSafe(path));
  // Only check presence of the auth object; never access credential fields.
  if (Object.keys(asRecord(raw.auth)).length === 0) return null;
  return summarizeAccount(asRecord(raw.account), desktopInfo);
}

/** Reads only display metadata from local account snapshots and CLI auth state. */
export function readAuthSummary(
  configDir: string,
  backend: WorkBuddyBackendKind | null = "desktop",
  opts?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    env?: Record<string, string | undefined>;
    cliDir?: string | null;
  },
): WorkBuddyAuthSummary {
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? homedir();
  const envSource = opts?.env ?? process.env;
  const localAppData = findEnvValueCaseInsensitive(envSource, "localappdata");
  const sharedRoot = platform === "win32" ? localAppData ?? join(homeDir, "AppData", "Local")
    : platform === "darwin" ? join(homeDir, "Library", "Application Support")
    : join(homeDir, ".local", "share");
  const localAuth = join(configDir, "auth");
  const sharedAuth = join(sharedRoot, "CodeBuddyExtension", "Data", "Public", "auth");
  const signedOut: WorkBuddyAuthSummary = {
    signedIn: false,
    uid: null,
    nickname: null,
    accountType: null,
    editionType: null,
    loginMethod: null,
    enterpriseName: null,
    displayLabel: null,
  };

  const authOverrideRaw = findEnvValueCaseInsensitive(envSource, "codebuddy_auth_file_path");
  if (authOverrideRaw) {
    const cleaned = authOverrideRaw.replace(/^"(.*)"$/, "$1").trim();
    if (cleaned && isAbsolute(cleaned)) {
      if (existsSync(`${cleaned}.logged-out`)) return { ...signedOut, loggedOut: true };
      return readAuthInfo(cleaned, backend === "desktop") ?? signedOut;
    }
  }

  if (backend === "cli") {
    const productAuthId = opts?.cliDir
      ? asString(asRecord(asRecord(readJsonSafe(join(opts.cliDir, "product.json"))).authentication).id)
      : null;
    const safeProductFile =
      productAuthId && !/[\\/]/.test(productAuthId) && !productAuthId.includes("..")
        ? `${productAuthId}.info`
        : null;
    const preferred = safeProductFile
      ? [safeProductFile]
      : ["codebuddy-code.info", "codebuddy.info", "auth.info"];

    // Respect logout markers strictly: once a target auth file is marked
    // `.logged-out`, stop immediately rather than falling back to another
    // product's `.info` file (such as `workbuddy-desktop.info`).
    for (const name of preferred) {
      for (const dir of [localAuth, sharedAuth]) {
        const path = join(dir, name);
        if (existsSync(`${path}.logged-out`)) {
          return { ...signedOut, loggedOut: true };
        }
        const auth = readAuthInfo(path);
        if (auth) return auth;
      }
    }
    return signedOut;
  }

  if (backend === "desktop") {
    const path = join(localAuth, "workbuddy-desktop.info");
    const sharedPath = join(sharedAuth, "workbuddy-desktop.info");
    const hasLocalInfo = existsSync(path);
    if (existsSync(`${path}.logged-out`) || (!hasLocalInfo && existsSync(`${sharedPath}.logged-out`))) {
      return { ...signedOut, loggedOut: true };
    }
    const auth = hasLocalInfo ? readAuthInfo(path, true) : null;
    if (auth) return auth;
    const snapshot = asRecord(readJsonSafe(join(configDir, "storage", "skeleton", "account-snapshot.json")));
    return summarizeAccount(asRecord(snapshot.primary)) ??
      (!hasLocalInfo ? readAuthInfo(sharedPath, true) : null) ?? signedOut;
  }
  return signedOut;
}

function parseEfforts(raw: unknown): {
  supportedEfforts: string[];
  defaultEffort?: string;
} {
  const reasoning = asRecord(raw);
  const supported = Array.isArray(reasoning.supportedEfforts)
    ? reasoning.supportedEfforts
        .map((e) => (typeof e === "string" ? e.trim().toLowerCase() : ""))
        .filter((e) => e.length > 0 && e !== "off")
    : [];
  const defaultEffort = asString(reasoning.defaultEffort)?.toLowerCase();
  return {
    supportedEfforts: Array.from(new Set(supported)),
    defaultEffort:
      defaultEffort && defaultEffort !== "off" ? defaultEffort : undefined,
  };
}

function parsePositiveIntegers(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
  if (values.length === 0) return undefined;
  return Array.from(new Set(values)).sort((a, b) => a - b);
}

/**
 * Returns the validated, sorted selectable context tiers (>= 32K, safe integers,
 * within the model's real upper limit when known). Requires at least 2 tiers so
 * the menu, launch args, and reporting share identical eligibility rules.
 */
export function getEffectiveContextTiers(
  model: Pick<WorkBuddyModelInfo, "contextWindow" | "supportedContextLengths"> | undefined | null,
): number[] {
  if (!model?.supportedContextLengths?.length) return [];
  const rawLimit = asNumber(model.contextWindow);
  const limit = rawLimit !== null ? Math.round(rawLimit) : undefined;
  const tiers = [...new Set(
    model.supportedContextLengths
      .filter((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= MIN_CONTEXT_WINDOW_TOKENS)
      .filter((n) => limit === undefined || n <= limit),
  )].sort((a, b) => a - b);
  return tiers.length >= 2 ? tiers : [];
}

/**
 * Validates that `requestedTokens` belongs to the model's effective context
 * tiers. Returns `null` for missing/tierless models, sub-32K values, or tiers
 * outside the model's real supported set or upper limit.
 */
export function resolveSupportedContextTier(
  model: Pick<WorkBuddyModelInfo, "contextWindow" | "supportedContextLengths"> | undefined | null,
  requestedTokens: number | null,
): number | null {
  if (
    requestedTokens === null ||
    typeof requestedTokens !== "number" ||
    !Number.isSafeInteger(requestedTokens) ||
    requestedTokens < MIN_CONTEXT_WINDOW_TOKENS
  ) {
    return null;
  }
  return getEffectiveContextTiers(model).includes(requestedTokens) ? requestedTokens : null;
}

function parseContextWindowMeta(raw: Record<string, unknown>): {
  contextWindow?: number;
  defaultContextLength?: number;
  supportedContextLengths?: number[];
} {
  const cw = asRecord(raw.contextWindow);
  const rawLimit = asNumber(raw.maxInputTokens) ?? asNumber(raw.maxAllowedSize);
  const limit = rawLimit !== null ? Math.round(rawLimit) : undefined;
  const rawDefault = asNumber(cw.defaultLength);
  const defaultContextLength =
    rawDefault !== null && (limit === undefined || Math.round(rawDefault) <= limit)
      ? Math.round(rawDefault)
      : undefined;
  const rawSupported = parsePositiveIntegers(cw.supportedLengths);
  const filteredSupported = rawSupported
    ? rawSupported.filter((n) => limit === undefined || n <= limit)
    : undefined;
  const supportedContextLengths =
    filteredSupported && filteredSupported.length > 0 ? filteredSupported : undefined;
  const contextWindow =
    limit ??
    supportedContextLengths?.at(-1) ??
    defaultContextLength ??
    undefined;

  return {
    contextWindow,
    defaultContextLength,
    supportedContextLengths,
  };
}

function formatContextTokens(tokens: number): string {
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

/**
 * Reads custom models configured by the user in `~/.workbuddy/models.json`.
 * Never reads or returns API keys or credentials.
 */
export function readCustomModels(configDir: string): WorkBuddyModelInfo[] {
  const raw = readJsonSafe(join(configDir, "models.json"));
  const items = Array.isArray(raw)
    ? raw
    : Array.isArray(asRecord(raw).models)
      ? (asRecord(raw).models as unknown[])
      : [];

  const out: WorkBuddyModelInfo[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const rec = asRecord(item);
    if (rec.disabled === true) continue;
    const rawId = asString(rec.id);
    if (!rawId) continue;
    const id = rawId.startsWith("custom-local:")
      ? rawId
      : `custom-local:${rawId}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const name = asString(rec.name) ?? rawId;
    const { supportedEfforts, defaultEffort } = parseEfforts(rec.reasoning);
    const cwMeta = parseContextWindowMeta(rec);
    out.push({
      id,
      label: name,
      description: "Custom model (~/.workbuddy/models.json)",
      isCustom: true,
      vendor: asString(rec.vendor) ?? "Custom",
      supportedEfforts,
      defaultEffort,
      ...cwMeta,
      maxOutputTokens: asNumber(rec.maxOutputTokens) ?? undefined,
    });
  }
  return out;
}

function findLatestProductSnapshot(configDir: string): string | null {
  const dir = join(configDir, "product-snapshots");
  if (!existsSync(dir)) return null;
  try {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const full = join(dir, f);
        return { full, mtime: statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return files[0]?.full ?? null;
  } catch {
    return null;
  }
}

function readBundledCliModelIds(cliDir: string | null): Set<string> {
  const ids = new Set<string>();
  if (!cliDir) return ids;
  const data = asRecord(readJsonSafe(join(cliDir, "product.json")));
  if (!Array.isArray(data.agents)) return ids;
  const cliAgent = data.agents
    .map(asRecord)
    .find((a) => a.name === "cli" && Array.isArray(a.models));
  if (cliAgent && Array.isArray(cliAgent.models)) {
    for (const id of cliAgent.models) {
      if (typeof id === "string" && id.trim()) {
        ids.add(id.trim());
      }
    }
  }
  return ids;
}

export interface PaidLinePair {
  freeId: string;
  paidId: string;
}

function readPaidLines(data: Record<string, unknown>): PaidLinePair[] {
  const { lines } = asRecord(asRecord(data.productFeaturesConfig).ModelRateLimitCap);
  const pairs: PaidLinePair[] = [];
  if (Array.isArray(lines)) {
    for (const item of lines) {
      const line = asRecord(item);
      const freeId = asString(line.freeId);
      const paidId = asString(line.paidId);
      if (freeId && paidId && freeId !== paidId) pairs.push({ freeId, paidId });
    }
  }
  return pairs;
}

// Trust at most one daily quota cycle. Keep badges out of the long-lived
// catalog, and ignore anonymous, hashed and compressed records.
const PROMOTION_MAX_AGE = 24 * 60 * 60_000;

function readStorageEntries(path: string): unknown[] {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) return [];
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const file = fstatSync(fd);
      if (file.ino !== stat.ino || file.dev !== stat.dev || file.nlink !== 1 || file.size !== stat.size) return [];
      const bytes = Buffer.alloc(file.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== file.size) return [];
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, file.size)).trimStart();
      if (!text.startsWith("[")) return [];
      const entries = JSON.parse(text);
      return Array.isArray(entries) ? entries : [];
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

// Only the observed Shanghai schedule and matcher semantics are understood.
// The authorization matcher describes the campaign, not this user's balance.
function promotionEnd(promo: Record<string, unknown>, now: number): string | null {
  const discount = asRecord(promo.discount);
  const schedule = asRecord(promo.schedule);
  const badge = asRecord(promo.badge);
  if (promo.enabled !== true || promo.kind !== "discount" || discount.factor !== 0 ||
      !isZeroCredits(asString(discount.discountedCredits)) || discount.displayMode !== "replace" ||
      badge.display !== "activeOnly" || badge.label !== "限时免费" || schedule.timezone !== "Asia/Shanghai" ||
      !Array.isArray(promo.matchers) || promo.matchers.length !== 2) return null;
  const matchers = promo.matchers.map(asRecord);
  const range = asRecord(matchers.find(m => m.date_range)?.date_range);
  if (matchers.some(m => Object.keys(m).length !== 1) || !matchers.some(m => m.limit_authorized === false)) return null;
  const from = asString(schedule.validFrom);
  const until = asString(schedule.validUntil);
  const format = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?\+08:00$/;
  if (!from || !until || !format.test(from) || !format.test(until)) return null;
  const start = Date.parse(from);
  const end = Date.parse(until);
  if (!(start <= now && now < end)) return null;
  const day = (ms: number) => new Date(ms + 8 * 60 * 60_000).toISOString().slice(0, 10);
  const lastDay = day(end - 1);
  if (day(start) !== from.slice(0, 10) || day(end) !== until.slice(0, 10) ||
      range.start !== day(start) || range.end !== lastDay) return null;
  return lastDay;
}

export function readModelOffers(configDir: string, uid: string, now = Date.now()) {
  const dir = join(configDir, "local_storage");
  let latest: Record<string, unknown> | undefined;
  let timestamp = 0;
  try {
    if (!uid || !lstatSync(dir).isDirectory()) return;
    const storage = opendirSync(dir);
    try {
      let files = 0;
      for (let count = 0; ; count++) {
        const file = storage.readSync();
        if (!file) break;
        if (count >= 64) return;
        if (!file.isFile() || !/^entry_[\w-]+\.info$/.test(file.name)) continue;
        if (++files > 16) return;
        for (const item of readStorageEntries(join(dir, file.name))) {
          const { userId, ts, data } = asRecord(item);
          if (userId !== uid || typeof ts !== "number" || !Number.isSafeInteger(ts) || ts < timestamp) continue;
          const config = asRecord(data);
          if (!("modelPromotions" in config || "ModelRateLimitCap" in asRecord(config.productFeaturesConfig))) continue;
          // Equally recent scopes are ambiguous. Don't pick one by file order.
          latest = ts === timestamp ? undefined : config;
          timestamp = ts;
        }
      }
    } finally {
      storage.closeSync();
    }
  } catch {
    return;
  }
  if (!latest || timestamp > now || now - timestamp >= PROMOTION_MAX_AGE) return;
  const paidLines = readPaidLines(latest);
  const standard = new Set(paidLines.map(p => p.freeId));
  const freeThrough = new Map<string, string>();
  if (Array.isArray(latest.modelPromotions)) {
    for (const item of latest.modelPromotions) {
      const promo = asRecord(item);
      const end = promotionEnd(promo, now);
      if (!end || !Array.isArray(promo.modelIds)) continue;
      for (const id of promo.modelIds) {
        if (typeof id === "string" && standard.has(id)) freeThrough.set(id, end);
      }
    }
  }
  return { paidLines, freeThrough };
}

export type ModelOffers = ReturnType<typeof readModelOffers>;

export interface SnapshotCatalogInfo {
  modelsById: Map<string, WorkBuddyModelInfo>;
  cliModelIds: string[];
  paidLines: PaidLinePair[];
}

export function readSnapshotCatalog(
  configDir: string,
  cliDir: string | null,
  locale?: string,
): SnapshotCatalogInfo {
  const isEn =
    typeof locale === "string" &&
    locale.trim().length > 0 &&
    !locale.toLowerCase().startsWith("zh");
  const modelsById = new Map<string, WorkBuddyModelInfo>();
  const cliModelIds: string[] = [];
  const paidLines: PaidLinePair[] = [];
  const seenPaidPairs = new Set<string>();
  const sources: string[] = [];
  const snap = findLatestProductSnapshot(configDir);
  if (snap) sources.push(snap);
  const accCache = join(configDir, "cache", "acc-product-config-v3.json");
  if (existsSync(accCache)) sources.push(accCache);
  if (cliDir) {
    const bundled = join(cliDir, "product.json");
    if (existsSync(bundled)) sources.push(bundled);
  }

  for (const src of sources) {
    const data = asRecord(readJsonSafe(src));

    if (cliModelIds.length === 0 && Array.isArray(data.agents)) {
      const cliAgent = data.agents
        .map(asRecord)
        .find((a) => a.name === "cli" && Array.isArray(a.models));
      if (cliAgent && Array.isArray(cliAgent.models)) {
        for (const id of cliAgent.models) {
          if (typeof id === "string" && id.trim()) {
            cliModelIds.push(id.trim());
          }
        }
      }
    }

    for (const pair of readPaidLines(data)) {
      const key = `${pair.freeId}::${pair.paidId}`;
      if (!seenPaidPairs.has(key)) {
        seenPaidPairs.add(key);
        paidLines.push(pair);
      }
    }

    const list = Array.isArray(data.models) ? data.models : [];
    for (const item of list) {
      const rec = asRecord(item);
      const id = asString(rec.id);
      if (!id || modelsById.has(id)) continue;
      const { supportedEfforts, defaultEffort } = parseEfforts(rec.reasoning);
      const description = isEn
        ? asString(rec.descriptionEn) ??
          asString(rec.description) ??
          asString(rec.descriptionZh) ??
          undefined
        : asString(rec.descriptionZh) ??
          asString(rec.descriptionEn) ??
          asString(rec.description) ??
          undefined;
      const cwMeta = parseContextWindowMeta(rec);
      modelsById.set(id, {
        id,
        label: asString(rec.name) ?? id,
        description,
        isCustom: false,
        vendor: asString(rec.vendor) ?? undefined,
        supportedEfforts,
        defaultEffort,
        ...cwMeta,
        maxOutputTokens: asNumber(rec.maxOutputTokens) ?? undefined,
        credits: asString(rec.credits) ?? undefined,
      });
    }
  }
  return { modelsById, cliModelIds, paidLines };
}

export function readSnapshotModelMeta(
  configDir: string,
  cliDir: string | null,
  locale?: string,
): Map<string, WorkBuddyModelInfo> {
  return readSnapshotCatalog(configDir, cliDir, locale).modelsById;
}

export function readSnapshotFallbackModels(
  configDir: string,
  cliDir: string | null,
  locale?: string,
): {
  models: WorkBuddyModelInfo[];
  meta: Map<string, WorkBuddyModelInfo>;
  paidLines: PaidLinePair[];
} {
  const { modelsById, cliModelIds, paidLines } = readSnapshotCatalog(
    configDir,
    cliDir,
    locale,
  );
  if (cliModelIds.length > 0) {
    const allowed: WorkBuddyModelInfo[] = [];
    for (const id of cliModelIds) {
      const m = modelsById.get(id);
      if (m) allowed.push(m);
    }
    if (allowed.length > 0) {
      return { models: allowed, meta: modelsById, paidLines };
    }
  }
  return {
    models: Array.from(modelsById.values()),
    meta: modelsById,
    paidLines,
  };
}

function normalizeCliRawModels(
  rawModels: unknown,
  fallbackMeta: Map<string, WorkBuddyModelInfo>,
  locale: string,
): WorkBuddyModelInfo[] {
  if (!Array.isArray(rawModels)) return [];
  const isZh = locale.toLowerCase().startsWith("zh");
  const out: WorkBuddyModelInfo[] = [];
  const seen = new Set<string>();

  for (const item of rawModels) {
    const rec = asRecord(item);
    if (rec.disabled === true) continue;
    const id = asString(rec.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const tags = Array.isArray(rec.tags) ? rec.tags.map(String) : [];
    const vendor = asString(rec.vendor) ?? undefined;
    const isCustom =
      id.startsWith("custom-local:") ||
      tags.includes("custom") ||
      vendor?.toLowerCase() === "custom";

    const meta = fallbackMeta.get(id);
    const { supportedEfforts, defaultEffort } = parseEfforts(rec.reasoning);
    const desc = isZh
      ? asString(rec.descriptionZh) ??
        asString(rec.description) ??
        asString(rec.descriptionEn) ??
        meta?.description
      : asString(rec.descriptionEn) ??
        asString(rec.description) ??
        asString(rec.descriptionZh) ??
        meta?.description;

    const cwMeta = parseContextWindowMeta(rec);
    const hasOwnLimit = asNumber(rec.maxInputTokens) !== null || asNumber(rec.maxAllowedSize) !== null;
    const mergedLimit = hasOwnLimit ? cwMeta.contextWindow : undefined;
    const supportedBase = cwMeta.supportedContextLengths ?? meta?.supportedContextLengths;
    const supportedContextLengths = supportedBase
      ? supportedBase.filter((n) => mergedLimit === undefined || n <= mergedLimit)
      : undefined;
    const effectiveSupported =
      supportedContextLengths && supportedContextLengths.length > 0
        ? supportedContextLengths
        : undefined;
    const defaultBase = cwMeta.defaultContextLength ?? meta?.defaultContextLength;
    const defaultContextLength =
      defaultBase !== undefined && (mergedLimit === undefined || defaultBase <= mergedLimit)
        ? defaultBase
        : undefined;

    out.push({
      id,
      label: asString(rec.name) ?? meta?.label ?? id,
      description: desc ?? (isCustom ? "Custom model" : undefined),
      isCustom,
      vendor: vendor ?? meta?.vendor,
      supportedEfforts:
        supportedEfforts.length > 0
          ? supportedEfforts
          : (meta?.supportedEfforts ?? []),
      defaultEffort: defaultEffort ?? meta?.defaultEffort,
      contextWindow: cwMeta.contextWindow ?? meta?.contextWindow,
      defaultContextLength,
      supportedContextLengths: effectiveSupported,
      maxOutputTokens: asNumber(rec.maxOutputTokens) ?? meta?.maxOutputTokens,
      credits: asString(rec.credits) ?? meta?.credits,
    });
  }
  return out;
}

function isZeroCredits(credits: string | null): boolean {
  if (!credits) return false;
  const multiplier = parseCreditsMultiplier(credits);
  return /^0(?:\.0+)?(?:\s*credits?)?$/i.test(multiplier ?? credits.trim());
}

// Distinct IDs must remain selectable even when a later profile cache is
// the only source that distinguishes two identically named channels.
export function mergeAndSortModels(
  customModels: readonly WorkBuddyModelInfo[],
  liveModels: readonly WorkBuddyModelInfo[],
  snapshotMeta: Map<string, WorkBuddyModelInfo>,
  paidLines: readonly PaidLinePair[] = [],
  fallbackModels: readonly WorkBuddyModelInfo[] = [],
): WorkBuddyModelInfo[] {
  const byId = new Map<string, WorkBuddyModelInfo>();
  for (const m of liveModels.length > 0 ? liveModels : fallbackModels) {
    byId.set(m.id, m);
  }
  for (const custom of customModels) {
    const existing = byId.get(custom.id);
    if (!existing) {
      byId.set(custom.id, custom);
    } else {
      const mergedContextWindow = existing.contextWindow ?? custom.contextWindow;
      const candidateSupported =
        existing.supportedContextLengths?.length
          ? existing.supportedContextLengths
          : custom.supportedContextLengths;
      const boundedSupported = candidateSupported
        ? candidateSupported.filter(
            (n) =>
              Number.isSafeInteger(n) &&
              n > 0 &&
              (mergedContextWindow === undefined || n <= mergedContextWindow),
          )
        : undefined;
      const supportedContextLengths =
        boundedSupported && boundedSupported.length > 0 ? boundedSupported : undefined;
      const candidateDefault = existing.defaultContextLength ?? custom.defaultContextLength;
      const defaultContextLength =
        candidateDefault !== undefined &&
        Number.isSafeInteger(candidateDefault) &&
        candidateDefault > 0 &&
        (mergedContextWindow === undefined || candidateDefault <= mergedContextWindow)
          ? candidateDefault
          : undefined;
      byId.set(custom.id, {
        ...existing,
        isCustom: true,
        supportedEfforts:
          existing.supportedEfforts.length > 0
            ? existing.supportedEfforts
            : custom.supportedEfforts,
        contextWindow: mergedContextWindow,
        defaultContextLength,
        supportedContextLengths,
        maxOutputTokens: existing.maxOutputTokens ?? custom.maxOutputTokens,
      });
    }
  }

  // Only supplement `hy4flash-free` when live/built-in models are present.
  if (liveModels.length > 0) {
    const freeFlash = snapshotMeta.get("hy4flash-free");
    if (freeFlash && !byId.has(freeFlash.id) && !byId.has("hy4.1-flash")) {
      byId.set(freeFlash.id, {
        ...freeFlash,
        label: "Hy4.1 flash",
      });
    }
  }

  const customs: WorkBuddyModelInfo[] = [];
  const builtins: WorkBuddyModelInfo[] = [];
  const paidIds = new Set(paidLines.filter(p => !byId.get(p.freeId)?.isCustom).map(p => p.paidId));
  for (const m of byId.values()) {
    if (m.isCustom) {
      customs.push(m);
      continue;
    }
    const base = m.id.endsWith("-paid") ? byId.get(m.id.slice(0, -5)) : undefined;
    const sibling = base && !base.isCustom && base.label.trim().toLowerCase() === m.label.trim().toLowerCase();
    builtins.push(paidIds.has(m.id) || sibling ? { ...m, channel: "paid" } : m);
  }
  return [...customs, ...builtins];
}

export function resolvePreferredDefaultModel(
  ctx: Pick<KernelHostContext, "config">,
  models: readonly WorkBuddyModelInfo[],
  currentModelId?: string | null,
): string | null {
  const configured = asString(ctx.config.defaultModel);
  if (configured) return configured;

  const firstCustom = models.find((m) => m.isCustom);
  if (firstCustom) return firstCustom.id;

  if (currentModelId && models.some((m) => m.id === currentModelId)) {
    return currentModelId;
  }
  return models[0]?.id ?? currentModelId ?? null;
}

function parseCreditsMultiplier(credits: string): string | null {
  const trimmed = credits.trim();
  const match = /^(?:x(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)x)(?:\s+credits?)?$/i.exec(trimmed);
  return match ? (match[1] ?? match[2]!) : null;
}

function formatModelCreditsLabel(credits: string): string {
  if (isZeroCredits(credits)) return "0.00x";
  const multiplier = parseCreditsMultiplier(credits);
  return multiplier !== null ? `${multiplier}x` : credits.trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function creditsPattern(rawCredits: string, displayCredits: string): RegExp {
  const candidates = new Set([rawCredits.trim(), displayCredits.trim()]);
  const multiplier = parseCreditsMultiplier(rawCredits);
  if (multiplier !== null) {
    candidates.add(`x${multiplier}`);
    candidates.add(`${multiplier}x`);
  }
  const variants = [...candidates].map(escapeRegExp).join("|");
  return new RegExp(`(?<![\\w.])(?:${variants})(?![\\w.])`, "i");
}

export const creditChannel = { en: "Use Credits Directly", zh: "直接消耗积分" };
export const limitedFree = { en: "Free for a limited time", zh: "限时免费" };

// Only the menu and status panel use this order. Default selection, billing
// and existing sessions continue to see the original catalog and model IDs.
export function modelDisplayRows(models: readonly WorkBuddyModelInfo[], offers?: ModelOffers) {
  const customs = new Set(models.filter(m => m.isCustom).map(m => m.id));
  const paidIds = new Set(offers?.paidLines.filter(p => !customs.has(p.freeId)).map(p => p.paidId));
  const rows = models.map(model => {
    const paid = !model.isCustom && (model.channel === "paid" || paidIds.has(model.id));
    const through = !paid && !model.isCustom ? offers?.freeThrough.get(model.id) : undefined;
    const rate = !model.isCustom && model.credits ? formatModelCreditsLabel(model.credits) : "";
    // Some CLI versions already include the normal rate in the name.
    let name = model.label;
    if (through && rate && model.credits) {
      const match = creditsPattern(model.credits, rate).source;
      name = name.replace(new RegExp(`\\s*(?:·\\s*|\\()?${match}(?:\\s+credits?)?\\)?$`, "i"), "").trim() || model.id;
    }
    return { model, paid, through, rate: through ? "" : rate, name };
  });
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.model.isCustom) continue;
    const key = `${row.paid}:${row.name.trim().toLowerCase()}`;
    if (seen.has(key)) row.name += ` (${row.model.id})`;
    seen.add(key);
  }
  return rows.sort((a, b) => Number(a.paid) - Number(b.paid));
}

export function toModelListResult(
  models: readonly WorkBuddyModelInfo[],
  account?: string | null,
  locale = "en",
  backend?: WorkBuddyBackendKind | null,
  opts?: { supportsContextWindow?: boolean; offers?: ModelOffers },
): ModelListResult {
  const isZh = locale.toLowerCase().startsWith("zh");
  const lang = isZh ? "zh" : "en";
  const paidGroup = { id: "paid", label: creditChannel[lang] };
  const customGroup = {
    id: "custom",
    label: isZh ? "自定义模型" : "Custom Models",
  };
  const builtinGroup = backend === "cli"
    ? { id: "codebuddy", label: isZh ? "CodeBuddy 模型" : "CodeBuddy Models" }
    : { id: "workbuddy", label: isZh ? "WorkBuddy 模型" : "WorkBuddy Models" };

  const options: KernelOption[] = [];
  const effortsByModel: Record<string, KernelOption[]> = {};
  const contextsByModel: Record<string, KernelOption[]> = {};
  const exposeContexts = opts?.supportsContextWindow === true;

  for (const { model: m, paid, through, rate, name } of modelDisplayRows(models, opts?.offers)) {
    const descParts: string[] = [];
    let displayLabel = name;
    if (m.isCustom) {
      descParts.push(isZh ? "自定义模型" : "Custom model");
    } else if (through) {
      displayLabel += ` · ${limitedFree[lang]}`;
      descParts.push(isZh
        ? `活动截至 ${through}（北京时间），每日额度以官方为准，用尽后可能消耗积分。`
        : `Offer through ${through} (Beijing time). WorkBuddy sets the daily quota. Further use may cost credits.`);
    } else {
      if (paid) descParts.push(isZh ? "即使还有限免额度，使用此模型也会消耗积分" : "Uses credits even if you have free quota left");
      if (m.credits) descParts.push(m.credits);
      if (m.description) descParts.push(m.description);
      if (rate && m.credits && !creditsPattern(m.credits, rate).test(displayLabel)) {
        displayLabel += ` · ${rate}`;
      }
    }
    options.push({
      id: m.id,
      label: displayLabel,
      description: descParts.length > 0 ? descParts.join(" · ") : undefined,
      group: m.isCustom ? customGroup : paid ? paidGroup : builtinGroup,
    });
    if (m.supportedEfforts.length > 0) {
      effortsByModel[m.id] = m.supportedEfforts.map((effort) => ({
        id: effort,
        label: EFFORT_LABELS[effort] ?? effort[0]!.toUpperCase() + effort.slice(1),
      }));
    }
    if (exposeContexts) {
      const tiers = getEffectiveContextTiers(m);
      if (tiers.length > 0) {
        const upperLimit = m.contextWindow;
        const defaultLen =
          m.defaultContextLength !== undefined &&
          Number.isSafeInteger(m.defaultContextLength) &&
          m.defaultContextLength > 0 &&
          (upperLimit === undefined || m.defaultContextLength <= upperLimit)
            ? m.defaultContextLength
            : undefined;
        const defaultLabel = defaultLen
          ? (isZh ? `默认 (${formatContextTokens(defaultLen)})` : `Default (${formatContextTokens(defaultLen)})`)
          : (isZh ? "默认" : "Default");
        contextsByModel[m.id] = [
          { id: "default", label: defaultLabel },
          ...tiers.map((len) => ({
            id: String(len),
            label: formatContextTokens(len),
          })),
        ];
      }
    }
  }

  return {
    models: options,
    effortsByModel,
    defaultEfforts: [],
    ...(exposeContexts && Object.keys(contextsByModel).length > 0
      ? { contextsByModel, defaultContexts: [] }
      : {}),
    account: account ?? null,
  };
}

function terminateCliChild(child: ChildProcessWithoutNullStreams): void {
  if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // The child may already have exited.
  }
  if (process.platform !== "win32" && child.exitCode === null && child.signalCode === null) {
    const forceTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may already have exited.
      }
    }, PROBE_FORCE_KILL_GRACE_MS);
    forceTimer.unref?.();
    child.once("exit", () => clearTimeout(forceTimer));
  }
}

const CLI_FLAGS_TIMEOUT_MS = 5_000;
const cliFlagsCache = new Map<string, WorkBuddyCliFlags>();
const cliFlagsInflight = new Map<string, Promise<WorkBuddyCliFlags>>();

export function parseCliSupportedFlags(helpOutput: string): WorkBuddyCliFlags {
  const contextWindow = /(?:^|[\s,])--context-window(?:[\s=<,]|$)/m.test(helpOutput);
  const autocompactMatch = /(?:^|[\s,])--autocompact(?:([ \t=<][^\r\n]*)|(?=[,]|$))/m.exec(helpOutput);
  const autocompact = autocompactMatch !== null;
  const autocompactSpec = autocompactMatch?.[1] ?? "";
  const autocompactAuto =
    autocompact && /<[^>]*\bauto\b[^>]*>|["']auto["']|=auto(?:\b|$)/i.test(autocompactSpec);
  return { contextWindow, autocompact, autocompactAuto };
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function cliFlagsCacheKey(paths: WorkBuddyPaths): string | null {
  if (!hasResolvedCli(paths)) return null;
  const target = paths.backend === "cli" ? paths.cliCommand : paths.cliEntry;
  if (!target) return null;
  const realTarget = safeRealpath(target);
  const nodeKey = paths.nodePath ? safeRealpath(paths.nodePath) : "";
  let fileId = "";
  try {
    const st = statSync(realTarget);
    fileId = `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    fileId = "";
  }
  return `${paths.backend}:${realTarget}:${paths.cliVersion ?? ""}:${nodeKey}:${fileId}`;
}

export function getCachedWorkBuddyCliFlags(paths: WorkBuddyPaths): WorkBuddyCliFlags | null {
  const key = cliFlagsCacheKey(paths);
  if (!key) return null;
  return cliFlagsCache.get(key) ?? null;
}

export function clearWorkBuddyCliFlagsCache(): void {
  cliFlagsCache.clear();
  cliFlagsInflight.clear();
}

export async function detectWorkBuddyCliFlags(
  ctx: Pick<KernelHostContext, "env"> & {
    config?: Record<string, unknown>;
    proxyEnv?: Record<string, string | undefined>;
  },
  paths: WorkBuddyPaths,
  timeoutMs = CLI_FLAGS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<WorkBuddyCliFlags> {
  const none: WorkBuddyCliFlags = {
    contextWindow: false,
    autocompact: false,
    autocompactAuto: false,
  };
  const key = cliFlagsCacheKey(paths);
  if (!key || signal?.aborted) return none;
  const cached = cliFlagsCache.get(key);
  if (cached) return cached;
  const inflight = cliFlagsInflight.get(key);
  if (inflight) return inflight;

  const task = new Promise<WorkBuddyCliFlags>((resolveFlags) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      const env = buildWorkBuddyEnv(ctx, paths);
      const spawned = resolveCliSpawn(paths, ["--help"], env);
      child = spawn(spawned.command, spawned.args, {
        cwd: statKind(paths.configDir) === "dir" ? paths.configDir : homedir(),
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spawned.windowsVerbatimArguments,
      });
      child.stdin.on("error", () => {});
      child.stdin.end();
    } catch {
      resolveFlags(none);
      return;
    }

    let finished = false;
    let output = "";
    const MAX_OUTPUT = 256 * 1024;
    const append = (chunk: Buffer | string) => {
      if (output.length >= MAX_OUTPUT) return;
      output += chunk.toString();
    };
    const finish = (flags: WorkBuddyCliFlags, cache = true) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (cache) cliFlagsCache.set(key, flags);
      resolveFlags(flags);
    };
    const onAbort = () => {
      terminateCliChild(child);
      finish(none, false);
    };
    const timer = setTimeout(() => {
      terminateCliChild(child);
      finish(none, false);
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", () => finish(none, false));
    child.once("close", (code) => {
      const parsed = parseCliSupportedFlags(output);
      const definitive = code === 0 || parsed.contextWindow || parsed.autocompact;
      finish(definitive ? parsed : none, definitive);
    });
  }).finally(() => {
    cliFlagsInflight.delete(key);
  });

  cliFlagsInflight.set(key, task);
  return task;
}

const CLI_CONTROL_ARGS = [
  "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--no-session-persistence",
  "--setting-sources", "user",
];

function spawnCliControl(
  ctx: KernelHostContext,
  paths: WorkBuddyPaths,
  extraEnv?: Record<string, string>,
): ChildProcessWithoutNullStreams {
  const baseEnv = buildWorkBuddyEnv(ctx, paths);
  // Disable the CLI's on-disk product cache for short-lived probe and
  // sign-in/sign-out control processes so unauthenticated runs never poison
  // the cache and model probes always read the live catalog, while long-lived
  // chat sessions keep fast warm startup from the valid cache.
  const controlCacheEnv =
    findEnvValueCaseInsensitive(baseEnv, "codebuddy_disable_product_cache") === null
      ? { CODEBUDDY_DISABLE_PRODUCT_CACHE: "1" }
      : {};
  const env = { ...baseEnv, ...controlCacheEnv, ...extraEnv };
  const spawned = resolveCliSpawn(paths, CLI_CONTROL_ARGS, env);
  const child = spawn(spawned.command, spawned.args, {
    cwd: statKind(paths.configDir) === "dir" ? paths.configDir : homedir(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: spawned.windowsVerbatimArguments,
  });
  child.stdin.on("error", () => {});
  child.stderr.resume();
  return child;
}

type WorkBuddyAuthActionResult = PluginActionResult & { accountLabel?: string | null };

export function authenticateWorkBuddyCli(
  ctx: KernelHostContext,
  paths: WorkBuddyPaths,
  signal: AbortSignal,
): Promise<WorkBuddyAuthActionResult> {
  return runCliAuthAction(ctx, paths, signal, "sign-in");
}

export function logoutWorkBuddyCli(
  ctx: KernelHostContext,
  paths: WorkBuddyPaths,
  signal: AbortSignal,
): Promise<WorkBuddyAuthActionResult> {
  return runCliAuthAction(ctx, paths, signal, "sign-out");
}

async function runCliAuthAction(
  ctx: KernelHostContext,
  paths: WorkBuddyPaths,
  signal: AbortSignal,
  action: "sign-in" | "sign-out",
): Promise<WorkBuddyAuthActionResult> {
  const fail = (en: string, zh: string): WorkBuddyAuthActionResult => ({ ok: false, message: { en, zh } });
  const cancelled = fail("Account action cancelled.", "已取消账号操作。");
  if (signal.aborted) return cancelled;
  if (!hasResolvedCli(paths)) return fail("No runnable CLI was found. Check the plugin's runtime settings.", "未找到可用的 CLI，请检查插件的运行环境设置。");

  let child: ChildProcessWithoutNullStreams;
  try {
    // Suppress the CLI's own browser opener during sign-in so only the
    // plugin's validated `ctx.openUrl` opens the browser (once).
    child = spawnCliControl(
      ctx,
      paths,
      action === "sign-in" ? { BROWSER: "baocode-disabled-browser" } : undefined,
    );
  } catch {
    return fail("Could not start the CLI for this account action.", "无法启动 CLI 来处理账号操作。");
  }

  return await new Promise((resolveAction) => {
    const signIn = action === "sign-in";
    const requestId = signIn ? "auth-login" : "auth-logout";
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let finished = false;
    let loginRequested = false;
    let gotLoginResult = false;
    let browserOpen: Promise<boolean> | undefined;
    const rejected = signIn
      ? fail("The CLI could not sign in. Please try again.", "CLI 登录失败，请重试。")
      : fail("The CLI could not sign out. Please try again.", "CLI 退出登录失败，请重试。");
    const browserFailed = fail("Could not open the browser. Check your default browser and try again.", "无法打开浏览器，请检查默认浏览器后重试。");
    const finish = (result: WorkBuddyAuthActionResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      rl.close();
      terminateCliChild(child);
      resolveAction(result);
    };
    const abort = () => finish(cancelled);
    const timer = setTimeout(() => finish(fail(
      signIn ? "Browser sign-in timed out. Please try again." : "Sign-out timed out. Please try again.",
      signIn ? "等待浏览器登录超时，请重试。" : "等待退出登录超时，请重试。",
    )), signIn ? 5 * 60_000 : 30_000);
    timer.unref?.();
    signal.addEventListener("abort", abort, { once: true });

    const send = (message: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify(message)}\n`);
    const request = (id: string, payload: Record<string, unknown>) =>
      send({ type: "control_request", request_id: id, request: payload });

    rl.on("line", (line) => {
      if (finished) return;
      let msg: Record<string, unknown>;
      try {
        msg = asRecord(JSON.parse(line));
      } catch {
        return;
      }
      if (signIn && loginRequested && msg.type === "control_request") {
        const payload = asRecord(msg.request);
        const callback = payload.subtype;
        const id = asString(msg.request_id);
        if (!id || (callback !== "auth_url_callback" && callback !== "auth_result_callback")) return;
        const ack = () => send({
          type: "control_response",
          response: { subtype: "success", request_id: id, response: {} },
        });
        if (callback === "auth_result_callback") {
          ack();
          return;
        }
        const authUrl = asString(asRecord(payload.authState).authUrl);
        const url = authUrl && /^https?:\/\//i.test(authUrl) ? URL.parse(authUrl) : null;
        if (!url || url.username || url.password || (url.protocol !== "https:" &&
          !(url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")))) {
          finish(fail("The CLI supplied an invalid sign-in link.", "CLI 返回的登录链接无效。"));
          return;
        }
        ack();
        if (browserOpen) return;
        browserOpen = Promise.resolve().then(async () => {
          if (finished) return false;
          try {
            if (await ctx.openUrl(url.href) === false) return false;
            if (!finished) ctx.reportActionProgress(action, null, {
              en: "Complete sign-in in your browser…",
              zh: "请在浏览器中完成登录…",
            });
            return true;
          } catch {
            return false;
          }
        });
        void browserOpen.then((opened) => { if (!opened) finish(browserFailed); });
        return;
      }
      if (msg.type !== "control_response") return;
      const response = asRecord(msg.response);
      const payload = asRecord(response.response);
      if (signIn && !loginRequested && response.request_id === "auth-methods") {
        if (response.subtype !== "success") {
          finish(rejected);
          return;
        }
        const methodId = Array.isArray(payload.authMethods) ? asString(asRecord(payload.authMethods[0]).id) : null;
        loginRequested = true;
        request(requestId, { subtype: "authenticate", ...(methodId ? { methodId } : {}) });
      } else if (response.request_id === requestId && (!signIn || loginRequested)) {
        if (response.subtype !== "success" || (signIn ? payload.success !== true : payload.success === false)) {
          finish(rejected);
          return;
        }
        if (!signIn) {
          finish({ ok: true, message: { en: "Signed out.", zh: "已退出登录。" } });
          return;
        }
        const user = asRecord(payload.userinfo);
        delete user.token;
        const uid = asString(user.userId);
        const nickname = asString(user.userNickname);
        const enterprise = asString(user.enterprise) ?? asString(asRecord(user.enterprise).name);
        const label = enterprise ?? (nickname === "." ? null : nickname) ?? asString(user.userName) ?? (uid ? `${uid.slice(0, uid.length > 8 ? 4 : 1)}…` : null);
        gotLoginResult = true;
        const success: WorkBuddyAuthActionResult = {
          ok: true,
          accountLabel: label,
          message: label ? { en: `Signed in as ${label}.`, zh: `已登录：${label}。` } : { en: "Signed in.", zh: "已登录。" },
        };
        if (browserOpen) void browserOpen.then((opened) => finish(opened ? success : browserFailed));
        else finish(success);
      }
    });
    child.on("error", () => finish(rejected));
    const finishIfNoResult = () => { if (!gotLoginResult) finish(rejected); };
    child.stdin.once("error", finishIfNoResult);
    child.once("close", finishIfNoResult);
    request(signIn ? "auth-methods" : requestId, { subtype: signIn ? "get_auth_methods" : "logout" });
  });
}

/**
 * Probes the live WorkBuddy CLI via bidirectional `stream-json` `initialize` +
 * `get_available_models` and exits cleanly. Strips all sensitive account tokens.
 */
export async function probeWorkBuddyCli(
  ctx: KernelHostContext,
  paths: WorkBuddyPaths,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<WorkBuddyProbeResult> {
  const snapshotFallback = readSnapshotFallbackModels(
    paths.configDir,
    paths.cliDir,
    ctx.locale,
  );
  const snapshotMeta = snapshotFallback.meta;
  const paidLines = snapshotFallback.paidLines;
  const customModels = readCustomModels(paths.configDir);
  const authSummary = readAuthSummary(paths.configDir, paths.backend, {
    env: ctx.env,
    cliDir: paths.cliDir,
  });

  const fallback = (): WorkBuddyProbeResult => ({
    models: mergeAndSortModels(
      customModels,
      [],
      snapshotMeta,
      paidLines,
      snapshotFallback.models,
    ),
    currentModelId: customModels[0]?.id ?? null,
    commands: [],
    accountLabel: authSummary.displayLabel,
    signedIn: authSummary.signedIn,
    succeeded: false,
  });
  if (!hasResolvedCli(paths) || signal?.aborted) return fallback();

  return new Promise<WorkBuddyProbeResult>((resolveProbe) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnCliControl(ctx, paths);
    } catch {
      ctx.log("warn", "WorkBuddy CLI probe could not start; using local model metadata");
      resolveProbe(fallback());
      return;
    }

    let finished = false;
    let initDone = false;
    let modelsDone = false;
    let initResp: Record<string, unknown> | null = null;
    let modelsResp: Record<string, unknown> | null = null;
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });

    const finalize = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finalize);
      try {
        rl.close();
      } catch {
        // Ignore readline close error.
      }
      terminateCliChild(child);
      if (
        signal?.aborted ||
        !initDone ||
        !modelsDone ||
        initResp === null ||
        modelsResp === null
      ) {
        resolveProbe(fallback());
        return;
      }

      const rawModels = modelsResp?.rawModels ?? initResp?.models;
      const liveModels = normalizeCliRawModels(
        rawModels,
        snapshotMeta,
        ctx.locale,
      );
      if (liveModels.length === 0) {
        resolveProbe(fallback());
        return;
      }

      // Never read or expose `account.token`.
      const acct = asRecord(initResp?.account);
      const hasAcct = !authSummary.loggedOut && Boolean(asString(acct.uid) ?? asString(acct.userId));
      const enterprise = asString(acct.enterpriseName) ?? asString(acct.enterprise);
      const nickname = asString(acct.nickname) ?? asString(acct.userNickname) ?? asString(acct.userName);
      const acctType = asString(acct.type);
      const editionType = asString(acct.editionType);
      let accountLabel = authSummary.displayLabel;
      if (hasAcct) {
        if (enterprise) accountLabel = enterprise;
        else if (nickname && nickname !== ".") {
          const suffix = editionType ?? acctType;
          accountLabel = suffix ? `${nickname} (${suffix})` : nickname;
        } else if (acctType && authSummary.loginMethod) {
          accountLabel = `${authSummary.loginMethod} (${acctType})`;
        }
      }

      // When the Desktop CLI is unauthenticated it falls back to the static
      // bundled `product.json` model list; keep a fresher Desktop snapshot
      // catalog instead of regressing the picker to stale bundled models.
      let effectiveLiveModels = liveModels;
      if (
        !hasAcct &&
        paths.backend === "desktop" &&
        findLatestProductSnapshot(paths.configDir) !== null &&
        snapshotFallback.models.length > 0
      ) {
        const bundledIds = readBundledCliModelIds(paths.cliDir);
        const nonCustomLive = liveModels.filter((m) => !m.isCustom);
        const isBundledStaticFallback =
          bundledIds.size > 0 &&
          nonCustomLive.length > 0 &&
          nonCustomLive.every((m) => bundledIds.has(m.id)) &&
          snapshotFallback.models.length > nonCustomLive.length;
        if (isBundledStaticFallback) {
          const liveCustom = liveModels.filter((m) => m.isCustom);
          effectiveLiveModels = [...liveCustom, ...snapshotFallback.models];
        }
      }

      const merged = mergeAndSortModels(
        customModels,
        effectiveLiveModels,
        snapshotMeta,
        paidLines,
      );

      const commands: Array<{ name: string; description?: string }> = [];
      if (Array.isArray(initResp?.commands)) {
        for (const item of initResp.commands) {
          const rec = asRecord(item);
          const name = asString(rec.name);
          if (name) {
            commands.push({
              name,
              description: asString(rec.description) ?? undefined,
            });
          }
        }
      }

      resolveProbe({
        models: merged,
        currentModelId: asString(initResp?.currentModelId),
        commands,
        accountLabel,
        signedIn: hasAcct || authSummary.signedIn,
        succeeded: true,
      });
    };

    const timer = setTimeout(() => {
      ctx.log(
        "warn",
        "WorkBuddy CLI probe timed out; using local model metadata",
      );
      finalize();
    }, timeoutMs);
    timer.unref?.();

    signal?.addEventListener("abort", finalize, { once: true });

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        if (msg.type !== "control_response") return;
        const respWrap = asRecord(msg.response);
        const rid = asString(respWrap.request_id);
        const subtype = asString(respWrap.subtype);
        if (subtype !== "success" && subtype !== "error") return;
        if (rid === "probe-init") {
          initDone = true;
          if (subtype === "success") {
            initResp = asRecord(respWrap.response);
          } else {
            finalize();
            return;
          }
        } else if (rid === "probe-models") {
          modelsDone = true;
          if (subtype === "success") {
            modelsResp = asRecord(respWrap.response);
          } else {
            finalize();
            return;
          }
        }
        if (initDone && modelsDone) {
          finalize();
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });

    child.on("error", (err) => {
      ctx.log("warn", "WorkBuddy CLI probe failed to spawn", { code: err.code });
      finalize();
    });
    child.once("close", finalize);

    try {
      child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: "probe-init",
          request: { subtype: "initialize" },
        })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({
          type: "control_request",
          request_id: "probe-models",
          request: { subtype: "get_available_models" },
        })}\n`,
      );
    } catch {
      finalize();
    }
  });
}
