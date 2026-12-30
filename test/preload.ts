import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sdkMock = {
  defineKernel<T>(def: T): T {
    return def;
  },
  findExecutable(
    binary: string,
    opts: {
      configuredPath?: string;
      alternates?: string[];
      env?: Record<string, string | undefined>;
      extraDirs?: string[];
      platform?: NodeJS.Platform;
    } = {},
  ): string | null {
    if (opts.configuredPath && existsSync(opts.configuredPath)) {
      return opts.configuredPath;
    }
    const env = opts.env ?? process.env;
    const isWin = (opts.platform ?? process.platform) === "win32";
    const envValue = (name: string) =>
      isWin
        ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
        : env[name];
    const pathStr = envValue("PATH") ?? "";
    const exts = isWin
      ? ["", ...(envValue("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";")]
      : [""];
    const dirs = [...pathStr.split(isWin ? ";" : ":").filter(Boolean), ...(opts.extraDirs ?? [])];
    for (const name of [binary, ...(opts.alternates ?? [])]) {
      for (const dir of dirs) {
        for (const ext of exts) {
          const candidate = join(dir, name.endsWith(ext) ? name : name + ext);
          if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
        }
      }
    }
    return null;
  },
  resolveSpawnCommand(executable: string, args: string[], opts?: { platform?: NodeJS.Platform }) {
    // The fixtures use native executables and opaque .cmd files. BaoCode's
    // real SDK may also unwrap script shims; use it via BAOCODE_TEST_SDK_PATH.
    if ((opts?.platform ?? process.platform) === "win32" && /\.(cmd|bat)$/i.test(executable)) {
      const sibling = executable.replace(/\.(cmd|bat)$/i, ".exe");
      if (statSync(sibling, { throwIfNoEntry: false })?.isFile()) {
        return { command: sibling, args: [...args] };
      }
    }
    return { command: executable, args: [...args] };
  },
  parseCliArgs(input: string | string[] | undefined): string[] {
    if (!input) return [];
    if (Array.isArray(input)) return input.map(String);
    const out: string[] = [];
    let cur = "";
    let inToken = false;
    let quote: string | null = null;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i]!;
      const next = input[i + 1];
      if (quote) {
        if (ch === quote) quote = null;
        else if (quote === '"' && ch === "\\" && next && ['"', "\\", "$", "`"].includes(next)) {
          cur += next;
          i++;
        } else cur += ch;
      } else if (/\s/.test(ch)) {
        if (inToken) out.push(cur);
        cur = "";
        inToken = false;
      } else {
        inToken = true;
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "\\" && next) cur += input[++i];
        else cur += ch;
      }
    }
    if (inToken) out.push(cur);
    return out;
  },
  formatForeignBriefBody(
    brief:
      | {
          instructions?: string;
          appendedSystemPrompt?: string;
          files?: Array<{ text?: string }>;
        }
      | null
      | undefined,
  ): string | null {
    if (!brief) return null;
    const parts: string[] = [];
    if (brief.instructions) parts.push(String(brief.instructions));
    if (brief.appendedSystemPrompt)
      parts.push(String(brief.appendedSystemPrompt));
    for (const f of brief.files ?? []) {
      if (f?.text) parts.push(f.text);
    }
    return parts.length > 0 ? parts.join("\n\n") : null;
  },
  resolveSessionMcpServers(
    ctx: { mcpServers?: unknown[] } | undefined,
  ) {
    return {
      servers: (ctx?.mcpServers ?? []).flatMap((entry) => {
        const server = entry as { name?: unknown; url?: unknown; headers?: object } | null;
        if (typeof server?.name !== "string" || !server.name || typeof server.url !== "string" || !server.url) return [];
        return [{ name: server.name, url: server.url, type: "http", ...(server.headers && { headers: { ...server.headers } }) }];
      }),
      async close() {},
    };
  },
};

const sdkPath = process.env.BAOCODE_TEST_SDK_PATH;
const sdkExports = sdkPath ? { ...await import(pathToFileURL(sdkPath).href) } : sdkMock;

Bun.plugin({
  name: "baocode-kernel-sdk-test-resolver",
  setup(build) {
    build.module("@baocode/kernel-sdk", () => ({
      exports: sdkExports,
      loader: "object",
    }));
  },
});
