import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import {
  formatForeignBriefBody,
  parseCliArgs,
  resolveSessionMcpServers,
  type AuxiliaryPromptParams,
  type ForeignBrief,
  type KernelHostContext,
  type KernelSession,
  type KernelSessionContext,
  type KernelTurn,
  type ResolvedMcpEndpoints,
  type SessionEmitter,
} from "@baocode/kernel-sdk";
import {
  buildWorkBuddyContextUsage,
  diffModelUsageByModel,
  extractTurnUsageFromResult,
  normalizeWorkBuddyUsageForClaude,
  parseUsageByCategory,
  type ModelUsageTotals,
  type WorkBuddyUsageByCategory,
} from "./context.ts";
import {
  buildRuntimeConfigSignature,
  buildWorkBuddyEnv,
  detectWorkBuddyCliFlags,
  getCachedWorkBuddyCliFlags,
  hasResolvedCli,
  readCustomModels,
  resolveCliEdition,
  resolveCliSpawn,
  resolvePreferredDefaultModel,
  resolveStrictMcpConfig,
  resolveSupportedContextTier,
  resolveWorkBuddyPaths,
  type WorkBuddyBackendKind,
  type WorkBuddyCliFlags,
  type WorkBuddyModelInfo,
  type WorkBuddyPaths,
} from "./runtime.ts";

export const WORKBUDDY_KERNEL_ID = "workbuddy";
const KERNEL_SYNC_TYPE = "kernel-session";
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CONTROL_TIMEOUT_MS = 20_000;
const INTERRUPT_GRACE_MS = 5_000;
const FORCE_KILL_GRACE_MS = 3_000;
const AUXILIARY_TIMEOUT_MS = 120_000;
const MCP_TEMP_FILE_PREFIX = "baocode-workbuddy-mcp-";
const MCP_TEMP_FILE_SUFFIX = ".json";
const WINDOWS_LONG_SYSTEM_PROMPT_THRESHOLD = 4_000;
const CLI_NOT_FOUND_MESSAGE =
  "WorkBuddy Desktop or CodeBuddy CLI was not found. Check Plugins → WorkBuddy.";
const PROFILE_MANAGED_ARGS = new Set([
  "--settings", "--setting-sources", "--config-dir", "--auth", "--auth-token", "--auth-file",
  "--api-key", "--base-url", "--login", "--token", "--token-stdin", "--header", "--resume",
  "--resume-session-at", "--resume-create-missing", "--session-id", "--continue", "--teleport",
]);

/**
 * Matches credential/secret field names while preserving token-count fields
 * such as `input_tokens`, `output_tokens`, `maxOutputTokens`, and `totalTokens`.
 */
const SENSITIVE_KEY_PATTERN =
  /^(?:(?:codebuddy|workbuddy)_)?(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bearer[_-]?token|session[_-]?token|oauth[_-]?token|api[_-]?token|jwt(?:[_-]?token)?|x[_-]?api[_-]?key|api[_-]?key|secret|client[_-]?secret|api[_-]?secret|secret[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|password|passwd|(?:proxy[_-]?)?authorization|cookie|set[_-]?cookie|credentials?)$/i;

function writePrivateTempFile(
  pluginDataDir: string | undefined,
  name: string,
  contents: string,
): string {
  let dir = tmpdir();
  if (pluginDataDir?.trim()) {
    dir = join(pluginDataDir, "mcp-tmp");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid WorkBuddy temp directory");
    if (process.platform !== "win32") chmodSync(dir, 0o700);
  }
  const file = join(dir, name);
  try {
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    return file;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      try {
        unlinkSync(file);
      } catch {
        // The write may have failed before creating the file.
      }
    }
    throw err;
  }
}

/** Never sweep the shared system temp directory or follow directory symlinks. */
export function cleanupStaleMcpTempFiles(pluginDataDir?: string): void {
  if (!pluginDataDir?.trim()) return;
  const dir = join(pluginDataDir, "mcp-tmp");
  try {
    if (!lstatSync(dir).isDirectory()) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name.startsWith(MCP_TEMP_FILE_PREFIX) &&
        entry.name.endsWith(MCP_TEMP_FILE_SUFFIX)
      ) {
        try {
          unlinkSync(join(dir, entry.name));
        } catch {
          // A previous session may already have removed this file.
        }
      }
    }
  } catch {
    // The private directory may not exist yet.
  }
}

/**
 * Redacts common credential fragments (Bearer/Basic tokens, `sk-...` API keys,
 * JWTs, URL basic-auth credentials, and inline secret header/key assignments)
 * from logs and error text.
 */
export function redactSensitiveText(text: string): string {
  if (!text) return text;
  return text
    .replace(/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/(\/mcp\/)[^/?#\s"']+(?=\/)/gi, "$1[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
      "[REDACTED]",
    )
    .replace(
      /([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+):([^@\s/]+)@/gi,
      "$1[REDACTED]:[REDACTED]@",
    )
    .replace(
      /([?&](?:state|code)=)[^&#\s"'<>]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /\b((?:(?:codebuddy|workbuddy)_)?(?:x-api-key|api[_-]?key|(?:api|access|refresh|id|auth|session|oauth)[_-]?token|token|jwt|(?:access|secret|private)[_-]?key|(?:client|api)[_-]?secret|secret|passwd|password|authorization|set-cookie|cookie)["']?\s*[:=]\s*["']?)(?!\[REDACTED\]|Bearer\b|Basic\b)([^\s"',;}{&]+)/gi,
      "$1[REDACTED]",
    );
}

/**
 * Terminal-only or host-conflicting WorkBuddy slash commands omitted from the
 * BaoCode command picker.
 */
const EXCLUDED_WORKBUDDY_COMMANDS = new Set([
  "clear",
  "new",
  "exit",
  "quit",
  "login",
  "logout",
  "resume",
  "vim",
  "theme",
  "terminal-setup",
  "ide",
  "upgrade",
  "migrate-installer",
  "keybindings",
  "statusline",
  "web",
  "gateway",
  "remote-control",
  "install-github-app",
  "background",
  "bg",
  "fork-bg",
  "multitask",
  "copy",
  "feedback",
  "release-notes",
  "_compact",
]);

interface PendingControl {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurn {
  uuid: string;
  startedAt: number;
  interrupted: boolean;
  finished: boolean;
  rawMessage: Record<string, unknown>;
  sent: boolean;
  sentModel?: string | null;
  hasEmittedOutput: boolean;
  retriedWithoutResume: boolean;
  briefDelta: string | null;
  done: Promise<void>;
  resolveDone: () => void;
}

/**
 * Determines whether a `user` frame emitted by WorkBuddy CLI stdout should be
 * forwarded and persisted into BaoCode's SessionStore.
 * `runTurn()` already persists and replays the user's own top-level prompt, so
 * only tool-result frames, compaction summaries, and subagent prompts should
 * be forwarded from WorkBuddy stdout; echoed/replayed user prompts are dropped.
 */
export function shouldForwardWorkBuddyUserFrame(
  msg: Record<string, unknown>,
): boolean {
  if (msg.isReplay === true) return false;
  if (msg.isCompactSummary === true) return true;
  if (
    typeof msg.parent_tool_use_id === "string" &&
    msg.parent_tool_use_id.length > 0
  ) {
    return true;
  }
  const inner = asRecord(msg.message);
  const content = inner.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block.type === "tool_result") {
        return true;
      }
    }
  }
  return false;
}

function normalizeStreamEventUsage(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  const event = asRecord(msg.event);
  if (event.type === "message_delta" && isRecord(event.usage)) {
    const normalized = normalizeWorkBuddyUsageForClaude(event.usage);
    if (normalized) {
      return {
        ...msg,
        event: {
          ...event,
          usage: normalized,
        },
      };
    }
  } else if (event.type === "message_start" && isRecord(event.message)) {
    const inner = event.message;
    if (isRecord(inner.usage)) {
      const normalized = normalizeWorkBuddyUsageForClaude(inner.usage);
      if (normalized) {
        return {
          ...msg,
          event: {
            ...event,
            message: {
              ...inner,
              usage: normalized,
            },
          },
        };
      }
    }
  }
  return msg;
}

function parseCliJson(text: string, apiKey?: string): unknown {
  if (!apiKey || !text.includes(apiKey)) return JSON.parse(text);
  return JSON.parse(text, (_, value) =>
    typeof value === "string" ? value.replaceAll(apiKey, "[REDACTED]") : value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseContextSizeTokens(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "default" || trimmed === "auto") return null;
  const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(trimmed);
  if (!match) return null;
  const unit = match[2];
  const value = Number(match[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function extractContentBlocks(
  message: Record<string, unknown>,
): Record<string, unknown>[] {
  const rawMsg = asRecord(message.message);
  const content = rawMsg.content;
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) return [];
  return content.filter(isRecord);
}

/**
 * Translates an inbound BaoCode `control_response` (Claude Code `behavior: "allow" | "deny"`
 * schema) into WorkBuddy CLI's `sdkPermissionClient.handleResponse` schema
 * (`allowed: boolean`, `reason?: string`, `interrupt?: boolean`, `updatedInput?: ...`).
 * Also extracts any `setMode` permission update requested by the user.
 */
export function translateControlResponseForWorkBuddy(
  message: Record<string, unknown>,
): {
  translated: Record<string, unknown>;
  requestedMode: string | null;
} {
  const resp = asRecord(message.response);
  if (resp.subtype !== "success") {
    return { translated: message, requestedMode: null };
  }
  const inner = asRecord(resp.response);
  let requestedMode: string | null = null;

  if (Array.isArray(inner.updatedPermissions)) {
    for (let i = inner.updatedPermissions.length - 1; i >= 0; i--) {
      const rule = asRecord(inner.updatedPermissions[i]);
      if (rule.type === "setMode" && typeof rule.mode === "string") {
        requestedMode = rule.mode;
        break;
      }
    }
  }

  // Already in WorkBuddy native `{ allowed: boolean }` shape.
  if (typeof inner.allowed === "boolean") {
    return { translated: message, requestedMode };
  }

  // Claude Code `{ behavior: "allow" | "deny" }` shape -> translate.
  if (inner.behavior === "allow" || inner.behavior === "deny") {
    const allowed = inner.behavior === "allow";
    const wbInner: Record<string, unknown> = {
      allowed,
      ...(inner.updatedInput !== undefined
        ? { updatedInput: inner.updatedInput }
        : {}),
      ...(!allowed && typeof inner.message === "string"
        ? { reason: inner.message }
        : {}),
      ...(!allowed &&
      typeof inner.message !== "string" &&
      typeof inner.reason === "string"
        ? { reason: inner.reason }
        : {}),
      ...(typeof inner.interrupt === "boolean"
        ? { interrupt: inner.interrupt }
        : {}),
    };
    return {
      translated: {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: resp.request_id,
          response: wbInner,
        },
      },
      requestedMode,
    };
  }

  return { translated: message, requestedMode };
}

function stripForeignChainKeys(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(msg)) {
    if (k === "parentUuid" || k === "sessionId") continue;
    out[k] = v;
  }
  return out;
}

function isSameDirectoryPath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const resolved = resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

/**
 * Safely terminates a child process across Windows, macOS, and Linux without
 * throwing on destroyed streams or already-exited processes, and schedules an
 * unref'd SIGKILL fallback if the process ignores SIGTERM.
 */
function terminateChildProcess(child: ChildProcess | null): void {
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
      child.stdin.end();
    }
  } catch {
    // Ignore stdin shutdown errors on already-closed pipes.
  }

  const isRunning = (): boolean =>
    child.exitCode === null && child.signalCode === null && !child.killed;

  if (!isRunning()) return;

  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore kill errors if the process already exited.
  }

  if (process.platform !== "win32" && child.exitCode === null && child.signalCode === null) {
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }
    }, FORCE_KILL_GRACE_MS);
    forceTimer.unref?.();
    child.once("exit", () => clearTimeout(forceTimer));
  }
}

function stripSensitiveValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveValue(item));
  }
  if (isRecord(value)) {
    return stripSensitiveFields(value);
  }
  return typeof value === "string" ? redactSensitiveText(value) : value;
}

/**
 * Strips any sensitive credential/token fields recursively (including inside
 * nested objects and arrays) from WorkBuddy CLI frames before forwarding or logging.
 */
export function stripSensitiveFields(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) continue;
    out[k] = stripSensitiveValue(v);
  }
  return out;
}

// Replies and tool arguments are payloads, not diagnostic text.
function sanitizeFrameEnvelope(
  msg: Record<string, unknown>,
  payloadKey: "event" | "request" | "input" | "result",
): Record<string, unknown> {
  const { [payloadKey]: payload, ...envelope } = msg;
  return { ...stripSensitiveFields(envelope), [payloadKey]: payload };
}

export function normalizeWorkBuddyCommands(
  wbCommands: ReadonlyArray<{ name: string; description?: string }>,
  brief?: ForeignBrief,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();

  const briefCommands = (
    brief as (ForeignBrief & {
      commands?: Array<{
        name?: string;
        description?: string;
        argumentHint?: string;
      }>;
    }) | null | undefined
  )?.commands;

  if (Array.isArray(briefCommands)) {
    for (const cmd of briefCommands) {
      const name = asString(cmd?.name)?.replace(/^\//, "");
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        description: asString(cmd.description) ?? "",
        ...(asString(cmd.argumentHint)
          ? { argumentHint: asString(cmd.argumentHint) }
          : {}),
      });
    }
  }

  for (const cmd of wbCommands) {
    const name = cmd.name.replace(/^\//, "").trim();
    if (!name || EXCLUDED_WORKBUDDY_COMMANDS.has(name) || seen.has(name)) {
      continue;
    }
    seen.add(name);
    out.push({
      name,
      description: cmd.description ?? "",
    });
  }
  return out;
}

function formatBriefDelta(
  prev: ForeignBrief | undefined,
  next: ForeignBrief,
): string | null {
  const body = formatForeignBriefBody(next);
  const prevBody = prev ? formatForeignBriefBody(prev) : null;
  if (!body || body === prevBody) return null;
  return `<system-reminder>\nUpdated session instructions/skills:\n${body}\n</system-reminder>`;
}

export interface WorkBuddySessionOptions {
  getCachedModels: () => readonly WorkBuddyModelInfo[];
  getCachedCommands: () => ReadonlyArray<{ name: string; description?: string }>;
  getCachedCliFlags?: (paths?: WorkBuddyPaths | null) => WorkBuddyCliFlags | null;
  getDefaultModel: () => string | null;
  prepareLaunch?: () => Promise<{ host: KernelHostContext; paths: WorkBuddyPaths }>;
  onDispose?: () => void;
}

export class WorkBuddySession implements KernelSession {
  private readonly ctx: KernelSessionContext;
  private readonly opts: WorkBuddySessionOptions;
  private readonly sessionId: string;
  private readonly cwd: string;
  private readonly persist: boolean;

  private model: string | null;
  private followDefaultModel: boolean;
  private mode: string;
  private effort: string | null;
  private selectedContextTokens: number | null;
  private legacyAutocompactTokens: number | null;
  private currentBrief: ForeignBrief | undefined;
  private pendingBriefDelta: string | null = null;

  private remoteSessionId: string | null = null;
  private remoteProfile: string | null = null;
  private authGeneration = 0;
  private canResumeFromHandoff = true;
  private lastPersistedUuid: string | null = null;
  private hydratePromise: Promise<void> | null = null;
  private emittedInit = false;

  private child: ChildProcessWithoutNullStreams | null = null;
  private childGen = 0;
  private childInitialized = false;
  private rl: ReadlineInterface | null = null;
  private errRl: ReadlineInterface | null = null;
  private childAppliedModel: string | null = null;
  private childAppliedMode: string | null = null;
  private childStartedWithEffort: string | null = null;
  private childCheckedContext = false;
  private childStartedWithContextWindowArg: number | null = null;
  private childStartedWithAutocompactArg: string | null = null;
  private childStartedWithRuntimeSig: string | null = null;
  private childStartedBackend: WorkBuddyBackendKind | null = null;
  private childStartedWithResume = false;
  private lastSpawnUsedResume = false;
  private childHasTurn = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingControl = new Map<string, PendingControl>();
  private controlSeq = 0;

  private mcpEndpoints: ResolvedMcpEndpoints | null = null;
  private mcpConfigFile: string | null = null;
  private mcpStatuses: Array<Record<string, unknown>> = [];

  private pendingEditPaths = new Map<string, string>();
  private contextUsed = 0;
  private contextWindow = 0;
  private rawUsageByCategory: WorkBuddyUsageByCategory | null = null;
  private knownTools: string[] = [];
  private sessionChain: Record<string, unknown>[] = [];
  private persistedUuids = new Set<string>();
  private prevModelUsageTotals: ModelUsageTotals | null = null;
  private prevModelUsageByModel: Record<string, ModelUsageTotals> | null = null;
  private lastContextSignature = "";

  private queue: Record<string, unknown>[] = [];
  private activeTurn: ActiveTurn | null = null;
  private rewinding = 0;
  private rewindChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(ctx: KernelSessionContext, opts: WorkBuddySessionOptions) {
    this.ctx = ctx;
    this.opts = opts;
    this.sessionId = ctx.sessionId ?? ctx.instanceId;
    this.cwd = ctx.cwd || process.cwd();
    this.persist = ctx.persist !== false;
    this.currentBrief = ctx.brief;

    const requestedModel = asString(ctx.model);
    this.followDefaultModel = !requestedModel || requestedModel === "default";
    this.model = this.followDefaultModel
      ? opts.getDefaultModel()
      : requestedModel;
    this.mode = asString(ctx.permissionMode) ?? (ctx.approvesAll ? "bypassPermissions" : "default");
    this.effort = asString(ctx.effort);
    const hasContextSetting =
      ctx.settings !== undefined &&
      Object.prototype.hasOwnProperty.call(ctx.settings, "context");
    this.selectedContextTokens = hasContextSetting
      ? parseContextSizeTokens(ctx.settings?.context)
      : null;
    this.legacyAutocompactTokens = hasContextSetting
      ? null
      : parseContextSizeTokens(ctx.autocompact);

    if (ctx.resume?.id) {
      this.remoteSessionId = ctx.resume.id;
    }

    this.syncContextWindowFromModels();
  }

  private resolveModelInfo(modelId = this.model): WorkBuddyModelInfo | undefined {
    const models = this.opts.getCachedModels();
    if (modelId) return models.find((m) => m.id === modelId);
    return undefined;
  }

  private resolveEffectiveContextTokens(
    modelInfo = this.resolveModelInfo(),
    requested = this.selectedContextTokens,
  ): number | null {
    return resolveSupportedContextTier(modelInfo, requested);
  }

  private needsCliFlagProbe(): boolean {
    return this.selectedContextTokens !== null || this.legacyAutocompactTokens !== null;
  }

  private resolveCachedCliFlags(paths?: WorkBuddyPaths | null): WorkBuddyCliFlags | null {
    if (paths) {
      return this.opts.getCachedCliFlags
        ? this.opts.getCachedCliFlags(paths)
        : getCachedWorkBuddyCliFlags(paths);
    }
    if (!this.needsCliFlagProbe()) return null;
    const currentPaths = resolveWorkBuddyPaths(this.ctx.host);
    return this.opts.getCachedCliFlags
      ? this.opts.getCachedCliFlags(currentPaths)
      : getCachedWorkBuddyCliFlags(currentPaths);
  }

  private computeDesiredContextArgs(
    cliFlags = this.resolveCachedCliFlags(),
    modelInfo = this.resolveModelInfo(),
  ): { contextWindowArg: number | null; autocompactArg: string | null } {
    if (!cliFlags) {
      return { contextWindowArg: null, autocompactArg: null };
    }
    if (this.selectedContextTokens !== null) {
      const effective = this.resolveEffectiveContextTokens(modelInfo);
      if (effective === null || !cliFlags.contextWindow) {
        return { contextWindowArg: null, autocompactArg: null };
      }
      return {
        contextWindowArg: effective,
        autocompactArg: cliFlags.autocompact
          ? (cliFlags.autocompactAuto ? "auto" : String(effective))
          : null,
      };
    }
    if (this.legacyAutocompactTokens !== null && cliFlags.autocompact) {
      return {
        contextWindowArg: null,
        autocompactArg: String(this.legacyAutocompactTokens),
      };
    }
    return { contextWindowArg: null, autocompactArg: null };
  }

  private contextArgsChanged(model = this.model): boolean {
    // The CLI binds --context-window to the model named at launch.
    if (this.childStartedWithContextWindowArg !== null && this.childAppliedModel !== model) return true;
    const flags = this.resolveCachedCliFlags();
    const info = this.resolveModelInfo(model);
    // A default session may never have probed. Allow one attempt per selection
    // so a failed --help can't loop in sendTurnToChild or retry on every turn.
    if (!flags && !this.childCheckedContext && this.resolveEffectiveContextTokens(info) !== null) return true;
    const desired = this.computeDesiredContextArgs(flags, info);
    return this.childStartedWithContextWindowArg !== desired.contextWindowArg ||
      this.childStartedWithAutocompactArg !== desired.autocompactArg;
  }

  private syncContextWindowFromModels(forceReset = false): void {
    const match = this.resolveModelInfo();
    const effective = this.resolveEffectiveContextTokens(match);
    const cliFlags = this.resolveCachedCliFlags();
    if (
      effective !== null &&
      (this.childStartedWithContextWindowArg === effective ||
        cliFlags?.contextWindow === true)
    ) {
      this.contextWindow = effective;
      return;
    }
    const metaWindow = match?.defaultContextLength ?? match?.contextWindow;
    if (metaWindow && metaWindow > 0) {
      this.contextWindow = metaWindow;
    } else if (forceReset) {
      this.contextWindow = 0;
    }
  }

  private emitStream(message: Record<string, unknown>): void {
    if (this.closed) return;
    const stamped = {
      ...message,
      session_id: this.sessionId,
    };
    this.ctx.emitStream(stamped);
  }

  private storeNote(
    entry: Record<string, unknown>,
    op: "note" | "append" = "note",
  ): void {
    if (!this.persist) return;
    try {
      this.ctx.host.storeNote(this.ctx.instanceId, entry, op);
    } catch {
      // Ignore host store notification errors.
    }
  }

  private hydrateStoreOnce(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.hydratePromise) return this.hydratePromise;

    this.hydratePromise = (async () => {
      const snap = await this.ctx.host.readStoreChain(this.ctx.instanceId);
      if (this.closed) return;

      if (Array.isArray(snap.chain)) {
        const hydrated = snap.chain.filter(isRecord);
        const hydratedUuids = new Set<string>();
        for (const entry of hydrated) {
          const u = asString(entry.uuid);
          if (u) hydratedUuids.add(u);
        }
        const extraInMemory = this.sessionChain.filter((entry) => {
          const u = asString(entry.uuid);
          return !u || !hydratedUuids.has(u);
        });
        this.sessionChain = [...hydrated, ...extraInMemory];
        this.persistedUuids.clear();
        for (const entry of this.sessionChain) {
          const u = asString(entry.uuid);
          if (u) this.persistedUuids.add(u);
        }
      }

      const extras = Array.isArray(snap.extras) ? snap.extras : [];
      for (let i = extras.length - 1; i >= 0; i--) {
        const entry = asRecord(extras[i]);
        if (
          entry.type === KERNEL_SYNC_TYPE &&
          entry.kernelId === WORKBUDDY_KERNEL_ID &&
          typeof entry.remoteSessionId === "string" &&
          entry.remoteSessionId.length > 0
        ) {
          const syncedUuid = asString(entry.syncedUuid);
          if (syncedUuid && !this.persistedUuids.has(syncedUuid)) {
            continue;
          }
          if (!this.child) {
            this.remoteSessionId = entry.remoteSessionId;
            this.remoteProfile = asString(entry.profile);
          }
          const savedUsed = asNumber(entry.contextUsed);
          if (savedUsed !== null && savedUsed > 0 && this.contextUsed === 0) {
            this.contextUsed = Math.round(savedUsed);
          }
          const savedWindow = asNumber(entry.contextWindow);
          if (savedWindow !== null && savedWindow > 0 && this.contextWindow === 0) {
            this.contextWindow = Math.round(savedWindow);
          }
          const savedCats = parseUsageByCategory(entry.usageByCategory);
          if (savedCats && !this.rawUsageByCategory) {
            this.rawUsageByCategory = savedCats;
          }
          if (Array.isArray(entry.tools) && this.knownTools.length === 0) {
            this.knownTools = entry.tools.filter(
              (t): t is string => typeof t === "string" && t.length > 0,
            );
          }
          break;
        }
      }
      if (
        !this.lastPersistedUuid &&
        typeof snap.leaf === "string" &&
        snap.leaf.length > 0
      ) {
        this.lastPersistedUuid = snap.leaf;
      }
    })().catch(() => {
      // Store chain unavailable; allow a later call to retry.
      this.hydratePromise = null;
    });
    return this.hydratePromise;
  }

  // --- KernelSession interface -----------------------------------------------

  async send(turn: KernelTurn, _emit: SessionEmitter): Promise<void> {
    // Fallback for any caller invoking `send` directly instead of `rawMessage`.
    const content: Record<string, unknown>[] = [];
    for (const note of turn.notes ?? []) {
      if (note.trim()) {
        content.push({ type: "text", text: note.trim() });
      }
    }
    if (turn.text) {
      content.push({ type: "text", text: turn.text });
    }
    for (const img of turn.images ?? []) {
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type: img.mediaType,
          data: img.data,
        },
      });
    }
    this.rawMessage({
      type: "user",
      uuid: turn.id || randomUUID(),
      message: { role: "user", content },
    });
  }

  rawMessage(message: Record<string, unknown>): void {
    if (this.closed) return;

    if (isRecord(message._brief)) {
      const nextBrief = message._brief as unknown as ForeignBrief;
      const delta = formatBriefDelta(this.currentBrief, nextBrief);
      this.currentBrief = nextBrief;
      if (delta) {
        this.pendingBriefDelta = this.pendingBriefDelta
          ? `${this.pendingBriefDelta}\n\n${delta}`
          : delta;
      }
      this.emitStream({
        type: "system",
        subtype: "commands_changed",
        commands: normalizeWorkBuddyCommands(
          this.opts.getCachedCommands(),
          this.currentBrief,
        ),
      });
    }

    switch (message.type) {
      case "control_response": {
        const { translated, requestedMode } =
          translateControlResponseForWorkBuddy(message);
        if (requestedMode && requestedMode !== this.mode) {
          this.mode = requestedMode;
          const targetChild = this.child;
          if (targetChild && this.childInitialized) {
            void this.sendControlToChild("set_permission_mode", {
              mode: requestedMode,
            })
              .then(() => {
                if (this.child === targetChild) {
                  this.childAppliedMode = requestedMode;
                }
              })
              .catch(() => {});
          }
        }
        this.writeChildLine(translated);
        break;
      }
      case "user": {
        this.queue.push(message);
        this.pumpQueue();
        break;
      }
      default:
        break;
    }
  }

  async rawControl(
    subtype: string,
    request: Record<string, unknown>,
    _requestId?: string,
  ): Promise<Record<string, unknown>> {
    switch (subtype) {
      case "initialize": {
        await this.hydrateStoreOnce();
        this.syncContextWindowFromModels();
        queueMicrotask(() => this.emitContextUsage(true));
        return {
          commands: normalizeWorkBuddyCommands(
            this.opts.getCachedCommands(),
            this.currentBrief,
          ),
          models: [],
          current_permission_mode: this.mode,
        };
      }
      case "set_model": {
        const raw = asString(request.model);
        this.followDefaultModel = !raw || raw === "default";
        const nextModel = this.followDefaultModel
          ? this.opts.getDefaultModel()
          : raw;
        const modelChanged = this.model !== nextModel;
        this.model = nextModel;
        const restart = this.child && this.contextArgsChanged();
        if (restart && !this.activeTurn) this.stopChild();
        if (modelChanged && !this.activeTurn) {
          this.syncContextWindowFromModels(true);
          this.emitContextUsage(true);
        }
        if (restart) return {};
        const targetChild = this.child;
        if (targetChild && this.childInitialized && this.childHasTurn && nextModel) {
          try {
            await this.sendControlToChild("set_model", { model: nextModel });
            if (this.child === targetChild) {
              this.childAppliedModel = nextModel;
            }
          } catch (err) {
            this.ctx.host.log("debug", "WorkBuddy set_model deferred to next spawn", {
              model: nextModel,
              error: redactSensitiveText(
                err instanceof Error ? err.message : String(err),
              ),
            });
            if (this.child === targetChild && !this.activeTurn) {
              this.stopChild();
            }
          }
        } else if (
          this.child &&
          !this.activeTurn &&
          this.childAppliedModel !== nextModel
        ) {
          this.stopChild();
        }
        return {};
      }
      case "set_permission_mode": {
        const nextMode = asString(request.mode) ?? this.mode;
        this.mode = nextMode;
        const targetChild = this.child;
        if (targetChild && this.childInitialized && this.childHasTurn) {
          try {
            await this.sendControlToChild("set_permission_mode", {
              mode: nextMode,
            });
            if (this.child === targetChild) {
              this.childAppliedMode = nextMode;
            }
          } catch (err) {
            this.ctx.host.log(
              "debug",
              "WorkBuddy set_permission_mode deferred",
              {
                mode: nextMode,
                error: redactSensitiveText(
                  err instanceof Error ? err.message : String(err),
                ),
              },
            );
            if (this.child === targetChild && !this.activeTurn) {
              this.stopChild();
            }
          }
        } else if (
          this.child &&
          !this.activeTurn &&
          this.childAppliedMode !== nextMode
        ) {
          this.stopChild();
        }
        return { mode: this.mode };
      }
      case "apply_flag_settings": {
        const settings = asRecord(request.settings);
        let shouldStopIdleChild = false;
        let contextChanged = false;
        if (Object.prototype.hasOwnProperty.call(settings, "effortLevel")) {
          const rawEffort = settings.effortLevel;
          if (rawEffort === null || typeof rawEffort === "string") {
            this.effort = rawEffort?.trim() || null;
            if (this.child && !this.activeTurn && this.childStartedWithEffort !== this.effort) {
              shouldStopIdleChild = true;
            }
          }
        }
        if (Object.prototype.hasOwnProperty.call(settings, "contextSize")) {
          const rawContext = settings.contextSize;
          if (
            rawContext === null ||
            typeof rawContext === "string" ||
            typeof rawContext === "number"
          ) {
            const nextTokens = parseContextSizeTokens(rawContext);
            if (nextTokens !== this.selectedContextTokens || this.legacyAutocompactTokens !== null) {
              this.selectedContextTokens = nextTokens;
              this.legacyAutocompactTokens = null;
              this.childCheckedContext = false;
              contextChanged = true;
            }
            if (this.child && !this.activeTurn && this.contextArgsChanged()) {
              shouldStopIdleChild = true;
            }
          }
        }
        if (shouldStopIdleChild && this.child && !this.activeTurn) {
          this.stopChild();
        }
        if (contextChanged && !this.activeTurn) {
          this.syncContextWindowFromModels(true);
          this.emitContextUsage(true);
        }
        return {};
      }
      case "set_max_thinking_tokens":
        return {};
      case "get_settings": {
        const effectiveContext = this.resolveEffectiveContextTokens();
        return {
          applied: {
            model: this.model,
            effort: this.effort,
            contextSize:
              effectiveContext !== null &&
              this.resolveCachedCliFlags()?.contextWindow === true
                ? String(effectiveContext)
                : null,
          },
        };
      }
      case "interrupt": {
        await this.interruptActiveTurn();
        return {};
      }
      case "stop_task":
        return { stopped: false };
      case "rename_session": {
        const title = asString(request.title)?.trim();
        if (!title) throw new Error("A title is required");
        this.storeNote({ type: "custom-title", customTitle: title }, "note");
        queueMicrotask(() => {
          this.emitStream({
            type: "system",
            subtype: "session_title_changed",
            title,
          });
        });
        return {};
      }
      case "get_context_usage": {
        await this.hydrateStoreOnce();
        const usage = this.buildContextUsage();
        if (!usage) {
          throw new Error("Context usage not reported yet");
        }
        return usage;
      }
      case "rewind_conversation": {
        return await this.handleRewindConversation(request);
      }
      case "rewind_files": {
        const userMessageId = asString(request.user_message_id);
        if (!userMessageId || !this.child || !this.childHasTurn) {
          return { canRewind: false };
        }
        try {
          return await this.sendControlToChild("rewind_files", {
            user_message_id: userMessageId,
            dry_run: Boolean(request.dry_run),
          });
        } catch {
          return { canRewind: false };
        }
      }
      case "mcp_status": {
        return { mcpServers: this.mcpStatuses };
      }
      case "cancel_async_message": {
        const uuid = asString(request.message_uuid);
        const idx = uuid
          ? this.queue.findIndex((m) => m.uuid === uuid)
          : -1;
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          this.emitStream({
            type: "command_lifecycle",
            command_uuid: uuid,
            state: "cancelled",
          });
          return { cancelled: true };
        }
        return { cancelled: false };
      }
      default:
        throw new Error(`Unsupported control request on WorkBuddy: ${subtype}`);
    }
  }

  async contextUsage(): Promise<Record<string, unknown> | null> {
    await this.hydrateStoreOnce();
    return this.buildContextUsage();
  }

  get isBusy(): boolean {
    return this.activeTurn !== null || this.queue.length > 0 || this.rewinding > 0;
  }

  async cancel(): Promise<void> {
    await this.interruptActiveTurn();
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearIdleTimer();
    this.queue.length = 0;
    const turn = this.activeTurn;
    this.stopChild();
    if (turn && !turn.finished) {
      turn.interrupted = true;
      this.finishTurn(turn, {
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        duration_ms: Date.now() - turn.startedAt,
      });
    }
    try {
      await this.cleanupMcp();
    } finally {
      try {
        this.opts.onDispose?.();
      } catch {
        // Ignore host dispose callback errors.
      }
    }
  }

  // --- Context usage & rewind ------------------------------------------------

  private buildContextUsage(): Record<string, unknown> | null {
    if (this.contextWindow <= 0 && !this.child) {
      this.syncContextWindowFromModels();
    }
    const desired = this.child
      ? {
          contextWindowArg: this.childStartedWithContextWindowArg,
          autocompactArg: this.childStartedWithAutocompactArg,
        }
      : this.computeDesiredContextArgs();
    let autoCompactEnabled: boolean | null = null;
    let autoCompactThreshold: number | null = null;
    if (desired.autocompactArg === "auto") {
      autoCompactEnabled = true;
    } else if (desired.autocompactArg) {
      const n = parseContextSizeTokens(desired.autocompactArg);
      if (n !== null) {
        autoCompactEnabled = true;
        if (n >= 100_000 && n <= 1_000_000) {
          autoCompactThreshold = n;
        }
      }
    }
    return buildWorkBuddyContextUsage({
      used: this.contextUsed,
      maxTokens: this.contextWindow,
      rawCategories: this.rawUsageByCategory,
      brief: this.currentBrief,
      chain: this.sessionChain,
      tools: this.knownTools,
      mcpServers: this.mcpStatuses,
      autoCompactEnabled,
      autoCompactThreshold,
    });
  }

  private emitContextUsage(force = false): void {
    if (this.closed) return;
    const usage = this.buildContextUsage();
    if (!usage) return;
    const sig = JSON.stringify({
      used: usage.totalTokens,
      max: usage.maxTokens,
      cats: usage.categories,
      tools: this.knownTools.length,
      chain: this.sessionChain.length,
      autoCompact: usage.isAutoCompactEnabled ?? null,
      autoCompactThreshold: usage.autoCompactThreshold ?? null,
    });
    if (!force && sig === this.lastContextSignature) return;
    this.lastContextSignature = sig;
    this.emitStream({
      type: "system",
      subtype: "context_usage",
      usage,
    });
  }

  private handleRewindConversation(
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.rewinding++;
    const run = this.rewindChain.then(async () => {
      try {
        return await this.executeRewindConversation(request);
      } finally {
        this.rewinding--;
        this.pumpQueue();
      }
    });
    this.rewindChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async executeRewindConversation(
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      return { rewound: false, error: "Session closed" };
    }

    const uuid =
      asString(request.target_message_uuid) ??
      asString(request.user_message_id) ??
      asString(request.uuid);
    if (!uuid) {
      return { rewound: false, error: "Missing rewind target uuid" };
    }

    // If the target message is still queued, cancel it and everything queued
    // after it without disturbing the currently running session state.
    const queueIdx = this.queue.findIndex((m) => asString(m.uuid) === uuid);
    if (queueIdx >= 0) {
      const removed = this.queue.splice(queueIdx);
      for (const item of removed) {
        const itemUuid = asString(item.uuid);
        if (itemUuid) {
          this.emitStream({
            type: "command_lifecycle",
            command_uuid: itemUuid,
            state: "cancelled",
          });
        }
      }
      return { rewound: true };
    }

    if (this.activeTurn && request.interrupt_if_running === false) {
      return { rewound: false, error: "Turn is running" };
    }

    await this.hydrateStoreOnce();
    if (this.closed) {
      return { rewound: false, error: "Session closed" };
    }

    const cutIdx = this.sessionChain.findIndex((e) => asString(e.uuid) === uuid);
    if (cutIdx < 0) {
      return { rewound: false, error: "Rewind target not found" };
    }

    if (this.activeTurn) {
      await this.interruptActiveTurn();
      if (this.closed) return { rewound: false, error: "Session closed" };
    }

    this.storeNote({ op: "rewindTo", entry: { uuid } }, "note");
    this.sessionChain = this.sessionChain.slice(0, cutIdx);
    this.persistedUuids.clear();
    let newLastUuid: string | null = null;
    for (const entry of this.sessionChain) {
      const u = asString(entry.uuid);
      if (u) {
        this.persistedUuids.add(u);
        newLastUuid = u;
      }
    }
    this.lastPersistedUuid = newLastUuid;

    // Invalidate WorkBuddy's remote thread so the next turn starts cleanly from
    // BaoCode's truncated handoff transcript.
    this.remoteSessionId = null;
    this.canResumeFromHandoff = false;
    this.contextUsed = 0;
    this.rawUsageByCategory = null;
    this.prevModelUsageTotals = null;
    this.prevModelUsageByModel = null;
    this.lastContextSignature = "";
    this.stopChild();
    this.emitContextUsage(true);
    return { rewound: true };
  }

  // --- Queue & Turn execution ------------------------------------------------

  private pumpQueue(): void {
    if (
      this.closed ||
      this.rewinding > 0 ||
      this.activeTurn !== null ||
      this.queue.length === 0
    ) {
      return;
    }
    const nextMessage = this.queue.shift()!;
    void this.runTurn(nextMessage);
  }

  private async runTurn(message: Record<string, unknown>): Promise<void> {
    const uuid = asString(message.uuid) ?? randomUUID();
    const userContent = extractContentBlocks(message);
    const nowIso = new Date().toISOString();

    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    const turn: ActiveTurn = {
      uuid,
      startedAt: Date.now(),
      interrupted: false,
      finished: false,
      rawMessage: message,
      sent: false,
      hasEmittedOutput: false,
      retriedWithoutResume: false,
      briefDelta: this.pendingBriefDelta,
      done,
      resolveDone,
    };
    this.activeTurn = turn;
    this.clearIdleTimer();

    // Persist clean user message to BaoCode store and replay to UI.
    const persistedUserEntry = {
      type: "user",
      message: { role: "user", content: userContent },
      uuid,
      timestamp: nowIso,
    };
    this.storeNote(persistedUserEntry, "append");
    this.persistedUuids.add(uuid);
    this.sessionChain.push(persistedUserEntry);
    this.lastPersistedUuid = uuid;

    this.emitStream({
      type: "user",
      message: { role: "user", content: userContent },
      parent_tool_use_id: null,
      uuid,
      isReplay: true,
      timestamp: nowIso,
    });
    this.emitStream({
      type: "command_lifecycle",
      command_uuid: uuid,
      state: "started",
    });
    this.emitStream({
      type: "system",
      subtype: "session_state_changed",
      state: "running",
    });

    try {
      await this.hydrateStoreOnce();
      if (this.closed || turn.interrupted) {
        this.finishTurn(turn, {
          type: "result",
          subtype: "error_during_execution",
          is_error: false,
          duration_ms: Date.now() - turn.startedAt,
        });
        return;
      }

      // A queued handoff can still refer to the pre-rewind or expired thread.
      if (this.canResumeFromHandoff) {
        this.remoteSessionId ??= asString(asRecord(message._handoff).remoteSessionId);
        this.canResumeFromHandoff = false;
      }

      if (!this.model) {
        this.model = this.opts.getDefaultModel();
      }

      await this.sendTurnToChild(turn);
      await turn.done;
    } catch (err) {
      const msg = redactSensitiveText(
        err instanceof Error ? err.message : String(err),
      );
      this.finishTurn(turn, {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: msg,
        duration_ms: Date.now() - turn.startedAt,
      });
    }
  }

  private buildOutboundContent(
    userContent: Record<string, unknown>[],
    handoff: Record<string, unknown>,
    briefDelta: string | null,
  ): Record<string, unknown>[] {
    const prefixTexts: string[] = [];

    const reminder = asString(handoff.reminder)?.trim();
    if (reminder) {
      prefixTexts.push(reminder);
    }

    if (briefDelta) {
      prefixTexts.push(briefDelta);
    }

    if (prefixTexts.length === 0) return userContent;
    return [
      { type: "text", text: prefixTexts.join("\n\n") },
      ...userContent,
    ];
  }

  private finishTurn(
    turn: ActiveTurn,
    resultMsg: Record<string, unknown>,
  ): void {
    if (turn.finished) return;
    turn.finished = true;

    const isError = resultMsg.is_error === true;
    if (!isError && !turn.interrupted) {
      // Only consume the borrowed brief delta once the turn succeeds cleanly.
      if (turn.briefDelta) {
        if (this.pendingBriefDelta === turn.briefDelta) {
          this.pendingBriefDelta = null;
        } else if (this.pendingBriefDelta?.startsWith(`${turn.briefDelta}\n\n`)) {
          this.pendingBriefDelta = this.pendingBriefDelta.slice(
            turn.briefDelta.length + 2,
          );
        }
      }
      // Once a turn succeeds on a resumed child, subsequent crashes are not
      // stale `--resume` startup failures.
      this.childStartedWithResume = false;
    }

    if (
      !isError &&
      !turn.interrupted &&
      this.remoteSessionId &&
      this.lastPersistedUuid
    ) {
      this.storeNote(
        {
          type: KERNEL_SYNC_TYPE,
          kernelId: WORKBUDDY_KERNEL_ID,
          remoteSessionId: this.remoteSessionId,
          ...(this.remoteProfile && { profile: this.remoteProfile }),
          syncedUuid: this.lastPersistedUuid,
          ...(this.contextUsed > 0 ? { contextUsed: this.contextUsed } : {}),
          ...(this.contextWindow > 0 ? { contextWindow: this.contextWindow } : {}),
          ...(this.rawUsageByCategory
            ? { usageByCategory: this.rawUsageByCategory }
            : {}),
          ...(this.knownTools.length > 0 ? { tools: this.knownTools } : {}),
        },
        "note",
      );
    }

    if (this.activeTurn === turn) {
      this.activeTurn = null;
    }

    if (!this.closed) {
      this.emitStream(resultMsg);
      this.emitStream({
        type: "system",
        subtype: "session_state_changed",
        state: "idle",
      });
    }

    turn.resolveDone();
    this.refreshRuntimeConfig();
    // A live set_model keeps the child, but the final usage frame still
    // describes the model that received this turn.
    if (this.child && turn.sent && turn.sentModel !== this.model && this.childAppliedModel === this.model) {
      this.syncContextWindowFromModels(true);
      this.emitContextUsage(true);
    }
    this.scheduleIdleShutdown();
    this.pumpQueue();
  }

  private async interruptActiveTurn(): Promise<void> {
    const turn = this.activeTurn;
    if (!turn || turn.finished) return;
    turn.interrupted = true;

    if (!turn.sent || !this.child || !this.childInitialized) {
      if (!this.childInitialized) this.stopChild();
      this.finishTurn(turn, {
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        duration_ms: Date.now() - turn.startedAt,
      });
      return;
    }

    let interruptSent = false;
    try {
      await this.sendControlToChild("interrupt", {}, 4_000);
      interruptSent = true;
    } catch {
      // Child may not have registered session yet or failed to respond.
    }

    // Wait briefly for child to emit its cancelled result when an active turn
    // is running in a live child; otherwise stop immediately.
    if (
      !turn.finished &&
      this.child &&
      !this.child.killed &&
      this.child.exitCode === null &&
      (interruptSent || this.childHasTurn)
    ) {
      const grace = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, INTERRUPT_GRACE_MS);
        timer.unref?.();
        void turn.done.finally(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await grace;
    }

    if (!turn.finished) {
      this.stopChild();
      this.finishTurn(turn, {
        type: "result",
        subtype: "error_during_execution",
        is_error: false,
        duration_ms: Date.now() - turn.startedAt,
      });
    }
  }

  // --- Child process lifecycle -----------------------------------------------

  private async ensureMcpConfigFile(gen: number): Promise<string | null> {
    if (this.closed) return null;
    const hasServers =
      (this.ctx.mcpServers && this.ctx.mcpServers.length > 0) ||
      (this.ctx.sdkServers && this.ctx.sdkServers.length > 0);
    if (!hasServers) return null;

    if (this.mcpConfigFile && existsSync(this.mcpConfigFile)) {
      return this.mcpConfigFile;
    }
    this.mcpConfigFile = null;

    if (!this.mcpEndpoints) {
      const resolved = await resolveSessionMcpServers(this.ctx);
      if (this.closed || gen !== this.childGen) {
        await resolved.close().catch(() => {});
        return null;
      }
      if (resolved.servers.length === 0) {
        await resolved.close().catch(() => {});
        return null;
      }
      this.mcpEndpoints = resolved;
    }

    const mcpMap: Record<string, Record<string, unknown>> = {};
    for (const s of this.mcpEndpoints.servers) {
      mcpMap[s.name] = {
        type: s.type ?? "http",
        url: s.url,
        ...(s.headers && Object.keys(s.headers).length > 0
          ? { headers: s.headers }
          : {}),
      };
    }

    try {
      this.mcpConfigFile = writePrivateTempFile(
        this.ctx.host.pluginDataDir,
        `${MCP_TEMP_FILE_PREFIX}${randomUUID()}${MCP_TEMP_FILE_SUFFIX}`,
        JSON.stringify({ mcpServers: mcpMap }),
      );
      return this.mcpConfigFile;
    } catch (err) {
      await this.cleanupMcp();
      throw err;
    }
  }

  private async cleanupMcp(): Promise<void> {
    const filePath = this.mcpConfigFile;
    this.mcpConfigFile = null;
    if (filePath) {
      try {
        unlinkSync(filePath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    const endpoints = this.mcpEndpoints;
    this.mcpEndpoints = null;
    if (endpoints) {
      await endpoints.close().catch(() => {});
    }
  }

  private resolveDesiredModel(): string | null {
    if (this.followDefaultModel) {
      this.model = this.opts.getDefaultModel();
    }
    return this.model;
  }

  private modelOrContextChanged(): boolean {
    const desiredModel = this.resolveDesiredModel();
    return this.childAppliedModel !== desiredModel || this.contextArgsChanged(desiredModel);
  }

  private needsChildRestart(modelOrContextChanged?: boolean): boolean {
    if (!this.child) return false;
    return (
      (modelOrContextChanged ?? this.modelOrContextChanged()) ||
      this.childAppliedMode !== this.mode ||
      this.childStartedWithEffort !== this.effort ||
      this.childStartedWithRuntimeSig !== buildRuntimeConfigSignature(this.ctx.host, this.childStartedBackend)
    );
  }

  refreshRuntimeConfig(): void {
    if (this.closed || !this.child || this.isBusy) return;
    const contextOrModelChanged = this.modelOrContextChanged();
    if (this.needsChildRestart(contextOrModelChanged)) {
      this.stopChild();
      if (contextOrModelChanged) {
        this.syncContextWindowFromModels(true);
        this.emitContextUsage(true);
      }
    }
  }

  refreshAuth(): void {
    if (this.closed) return;
    // Invalidate a pending keychain lookup as well as an already spawned CLI.
    this.authGeneration++;
    if (!this.child) return;
    this.childStartedWithRuntimeSig = null;
    if (!this.activeTurn) this.stopChild();
  }

  refreshNetworkConfig(): void {
    this.refreshRuntimeConfig();
  }

  private async ensureChild(turn: ActiveTurn): Promise<void> {
    if (this.child && !this.child.killed && this.childInitialized) return;
    try {
      await this.spawnChild();
    } catch (err) {
      if (
        this.activeTurn !== turn || this.closed || turn.interrupted ||
        turn.hasEmittedOutput || turn.retriedWithoutResume ||
        !this.lastSpawnUsedResume || !this.remoteSessionId
      ) {
        throw err;
      }
      this.ctx.host.log(
        "warn",
        "WorkBuddy resumed session failed during startup; retrying without --resume",
        { error: redactSensitiveText(err instanceof Error ? err.message : String(err)) },
      );
      this.remoteSessionId = null;
      turn.retriedWithoutResume = true;
      await this.spawnChild();
    }
  }

  private async spawnChild(): Promise<void> {
    const gen = ++this.childGen;
    this.lastSpawnUsedResume = false;
    const mcpFile = await this.ensureMcpConfigFile(gen);
    if (this.closed || gen !== this.childGen) {
      throw new Error("WorkBuddy session closed");
    }

    // A keychain lookup or CLI flag probe can outlive a cancel, an account
    // change or a settings update. Recheck generation and config signature
    // after every async step before updating profile state or spawning.
    let runtimeSig: string;
    let host = this.ctx.host;
    let paths: WorkBuddyPaths;
    let cliFlags: WorkBuddyCliFlags | null = null;
    if (this.opts.prepareLaunch) {
      for (;;) {
        const authGen = this.authGeneration;
        const startSig = buildRuntimeConfigSignature(this.ctx.host);
        ({ host, paths } = await this.opts.prepareLaunch());
        if (this.closed || gen !== this.childGen) throw new Error("WorkBuddy session closed");
        if (!hasResolvedCli(paths)) throw new Error(CLI_NOT_FOUND_MESSAGE);
        cliFlags = this.resolveCachedCliFlags(paths);
        if (!cliFlags && this.needsCliFlagProbe()) {
          cliFlags = await detectWorkBuddyCliFlags(host, paths, 5_000);
          if (this.closed || gen !== this.childGen) throw new Error("WorkBuddy session closed");
        }
        const endSig = buildRuntimeConfigSignature(this.ctx.host);
        runtimeSig = buildRuntimeConfigSignature(this.ctx.host, paths.backend);
        if (authGen === this.authGeneration && startSig === endSig) break;
      }
      // A remote ID from another profile (including legacy shared logins)
      // must never be sent to this CLI. BaoCode's handoff text stays intact.
      const profile = createHash("sha256")
        .update(paths.backend === "cli"
          ? `${paths.backend}:${resolveCliEdition(host.config)}:${paths.configDir}`
          : `${paths.backend}:${paths.configDir}`)
        .digest("hex");
      if (this.remoteSessionId && this.remoteProfile !== profile) {
        this.remoteSessionId = null;
        this.contextUsed = 0;
        this.rawUsageByCategory = null;
        this.knownTools = [];
      }
      this.remoteProfile = profile;
    } else {
      for (;;) {
        const startSig = buildRuntimeConfigSignature(this.ctx.host);
        paths = resolveWorkBuddyPaths(host);
        if (!hasResolvedCli(paths)) throw new Error(CLI_NOT_FOUND_MESSAGE);
        cliFlags = this.resolveCachedCliFlags(paths);
        if (!cliFlags && this.needsCliFlagProbe()) {
          cliFlags = await detectWorkBuddyCliFlags(host, paths, 5_000);
          if (this.closed || gen !== this.childGen) throw new Error("WorkBuddy session closed");
        }
        const endSig = buildRuntimeConfigSignature(this.ctx.host);
        runtimeSig = buildRuntimeConfigSignature(this.ctx.host, paths.backend);
        if (startSig === endSig) break;
      }
    }

    const env = buildWorkBuddyEnv(host, paths);
    const spawnMode = this.mode;
    const spawnEffort = this.effort;
    const args: string[] = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--permission-mode",
      spawnMode,
    ];

    if (!this.persist) {
      args.push("--no-session-persistence");
    }

    const activeModel = this.resolveDesiredModel();
    if (activeModel) {
      this.model = activeModel;
      args.push("--model", activeModel);
    }

    if (spawnEffort) {
      args.push("--effort", spawnEffort);
    }

    const usedResume = Boolean(this.remoteSessionId);
    if (usedResume && this.remoteSessionId) {
      args.push("--resume", this.remoteSessionId);
    }

    const desiredContext = this.computeDesiredContextArgs(
      cliFlags,
      this.resolveModelInfo(activeModel),
    );
    if (desiredContext.contextWindowArg !== null) {
      args.push("--context-window", String(desiredContext.contextWindowArg));
    }
    if (desiredContext.autocompactArg !== null) {
      args.push("--autocompact", desiredContext.autocompactArg);
    }

    const extraDirs = this.currentBrief?.directories ?? [];
    for (const dir of extraDirs) {
      if (dir && !isSameDirectoryPath(dir, this.cwd)) {
        args.push("--add-dir", dir);
      }
    }

    const strictMcp = resolveStrictMcpConfig(this.ctx.host.config);
    if (mcpFile) {
      args.push("--mcp-config", mcpFile);
    } else if (strictMcp) {
      const emptyConfig = '{"mcpServers":{}}';
      // The cmd.exe fallback rejects quoted JSON. Reuse the session's private
      // config file and cleanup path even when the server list is empty.
      if (resolveCliSpawn(paths, args, env).windowsVerbatimArguments) {
        if (!this.mcpConfigFile || !existsSync(this.mcpConfigFile)) {
          this.mcpConfigFile = writePrivateTempFile(
            this.ctx.host.pluginDataDir,
            `${MCP_TEMP_FILE_PREFIX}${randomUUID()}${MCP_TEMP_FILE_SUFFIX}`,
            emptyConfig,
          );
        }
        args.push("--mcp-config", this.mcpConfigFile);
      } else {
        args.push("--mcp-config", emptyConfig);
      }
    }
    if (strictMcp) {
      args.push("--strict-mcp-config");
    }

    const extraArgs = parseCliArgs(
      typeof this.ctx.host.config.extraArgs === "string"
        ? this.ctx.host.config.extraArgs
        : undefined,
    );
    if (this.opts.prepareLaunch) {
      // Project/local settings can inject credentials and reroute model calls.
      if (extraArgs.some((arg) => /^-[Hrc]/.test(arg) || PROFILE_MANAGED_ARGS.has(arg.split("=", 1)[0]!))) {
        throw new Error(this.ctx.host.locale?.toLowerCase().startsWith("zh")
          ? "额外参数不能覆盖托管账号、设置来源或恢复的会话。"
          : "Extra arguments cannot override the managed account, settings sources or resumed session.");
      }
      args.push("--setting-sources", "user");
    }
    args.push(...extraArgs);

    this.ctx.host.log("info", "Spawning WorkBuddy CLI session", {
      backend: paths.backend,
      cwd: this.cwd,
      model: activeModel,
      mode: spawnMode,
      effort: spawnEffort,
      resuming: usedResume,
      mcpBridged: Boolean(mcpFile),
    });

    const spawnSpec = resolveCliSpawn(paths, args, env);
    this.lastSpawnUsedResume = usedResume;
    const child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
    });

    // A write can fail asynchronously after stdin.write() accepted the buffer.
    child.stdin.on("error", (err) => {
      if (this.child !== child || gen !== this.childGen) return;
      const failure = new Error(redactSensitiveText(`WorkBuddy stdin: ${err.message}`));
      this.rejectAllPendingControls(failure);
      const turn = this.activeTurn;
      this.stopChild();
      if (turn?.sent && !turn.finished) {
        this.finishTurn(turn, {
          type: "result",
          subtype: "error_during_execution",
          is_error: !turn.interrupted,
          result: failure.message,
          duration_ms: Date.now() - turn.startedAt,
        });
      }
    });

    this.child = child;
    this.childInitialized = false;
    this.childAppliedModel = activeModel;
    this.childAppliedMode = spawnMode;
    this.childStartedWithEffort = spawnEffort;
    this.childCheckedContext = cliFlags !== null;
    this.childStartedWithContextWindowArg = desiredContext.contextWindowArg;
    this.childStartedWithAutocompactArg = desiredContext.autocompactArg;
    this.childStartedWithRuntimeSig = runtimeSig;
    this.childStartedBackend = paths.backend;
    this.childStartedWithResume = usedResume;
    this.childHasTurn = false;
    this.emittedInit = false;
    this.prevModelUsageTotals = null;
    this.prevModelUsageByModel = null;

    const stderrLines: string[] = [];
    const errRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
    this.errRl = errRl;
    errRl.on("line", (line) => {
      // A managed CLI can print unstructured account data, including raw keys.
      if (this.opts.prepareLaunch) return;
      const trimmed = redactSensitiveText(line.trim());
      if (!trimmed) return;
      stderrLines.push(trimmed);
      if (stderrLines.length > 30) stderrLines.shift();
      this.ctx.host.log("debug", `[workbuddy stderr] ${trimmed}`);
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => {
      if (this.child !== child || gen !== this.childGen) return;
      this.handleChildLine(line, env.CODEBUDDY_API_KEY);
    });

    const detachInterfaces = () => {
      errRl.removeAllListeners();
      errRl.close();
      rl.removeAllListeners();
      rl.close();
      if (this.errRl === errRl) this.errRl = null;
      if (this.rl === rl) this.rl = null;
      if (this.child === child && gen === this.childGen) {
        this.child = null;
        this.childInitialized = false;
        this.childHasTurn = false;
        this.childStartedWithResume = false;
        this.childAppliedModel = null;
        this.childAppliedMode = null;
        this.childStartedWithEffort = null;
        this.childStartedWithContextWindowArg = null;
        this.childStartedWithAutocompactArg = null;
        this.childStartedWithRuntimeSig = null;
        this.childStartedBackend = null;
      }
    };

    child.on("exit", (code, signal) => {
      const isCurrent = this.child === child && gen === this.childGen;
      const wasInitialized = this.childInitialized;
      const startedWithResume = this.childStartedWithResume;
      detachInterfaces();
      if (!isCurrent) return;

      const detail = redactSensitiveText(
        stderrLines.slice(-4).join("\n").trim() ||
          `WorkBuddy CLI exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      this.rejectAllPendingControls(new Error(detail));

      if (!wasInitialized) {
        return;
      }

      const turn = this.activeTurn;
      if (turn?.sent && !turn.finished) {
        // Automatic recovery ONLY when `--resume` was actually used on this child,
        // before any assistant output/tool_use/stream_event was emitted.
        if (
          startedWithResume &&
          !turn.hasEmittedOutput &&
          !turn.retriedWithoutResume &&
          !turn.interrupted &&
          !this.closed
        ) {
          turn.retriedWithoutResume = true;
          this.remoteSessionId = null;
          this.ctx.host.log(
            "warn",
            "WorkBuddy resumed session exited before emitting output; retrying fresh without --resume",
          );
          void this.retryTurnFresh(turn);
          return;
        }

        this.finishTurn(turn, {
          type: "result",
          subtype: "error_during_execution",
          is_error: !turn.interrupted,
          ...(turn.interrupted ? {} : { result: detail }),
          duration_ms: Date.now() - turn.startedAt,
        });
      }
    });

    child.on("error", (err) => {
      const isCurrent = this.child === child && gen === this.childGen;
      const wasInitialized = this.childInitialized;
      detachInterfaces();
      if (!isCurrent) return;

      const safeErr = new Error(
        redactSensitiveText(`Failed to start WorkBuddy CLI: ${err.message}`),
      );
      this.rejectAllPendingControls(safeErr);

      if (!wasInitialized) {
        return;
      }

      const turn = this.activeTurn;
      if (turn && !turn.finished) {
        this.finishTurn(turn, {
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          result: safeErr.message,
          duration_ms: Date.now() - turn.startedAt,
        });
      }
    });

    // Perform WorkBuddy stream-json `initialize` handshake with BaoCode brief
    // and interactive capabilities. `hasPrompt: true` is critical: when
    // `--resume` is active, omitting it causes WorkBuddy CLI to run
    // `[ResumeReplay]` (`renderHistory()`), which replays prior turns and a
    // stale `result` frame onto stdout and scrambles BaoCode's message chain.
    const initPayload: Record<string, unknown> = {
      hasPrompt: true,
      capabilities: {
        askUserQuestion: true,
        elicitation: { form: true },
      },
    };
    if (this.currentBrief) {
      if (this.currentBrief.ownPrompt && this.currentBrief.systemPrompt) {
        initPayload.systemPrompt = this.currentBrief.systemPrompt;
      } else {
        const briefBody = formatForeignBriefBody(this.currentBrief);
        if (briefBody) {
          initPayload.appendSystemPrompt = briefBody;
        }
      }
    }

    let initResp: Record<string, unknown>;
    try {
      initResp = await this.sendControlToChild(
        "initialize",
        initPayload,
        CONTROL_TIMEOUT_MS,
      );
    } catch (err) {
      if (this.child === child && gen === this.childGen) this.stopChild();
      throw err;
    }

    if (this.closed || this.child !== child || gen !== this.childGen) {
      throw new Error("WorkBuddy CLI exited during initialization");
    }

    this.childInitialized = true;
    if (this.childStartedWithContextWindowArg !== null) {
      this.contextWindow = this.childStartedWithContextWindowArg;
    } else {
      this.syncContextWindowFromModels(false);
    }
    this.emitContextUsage(true);

    if (Array.isArray(initResp.commands)) {
      const parsed: Array<{ name: string; description?: string }> = [];
      for (const item of initResp.commands) {
        const rec = asRecord(item);
        const name = asString(rec.name);
        if (name) {
          parsed.push({
            name,
            description: asString(rec.description) ?? undefined,
          });
        }
      }
      if (parsed.length > 0) {
        this.emitStream({
          type: "system",
          subtype: "commands_changed",
          commands: normalizeWorkBuddyCommands(parsed, this.currentBrief),
        });
      }
    }
  }

  private async sendTurnToChild(turn: ActiveTurn): Promise<void> {
    // Only the active turn may start a child. A setting can change while the
    // initialize handshake is in flight, so recheck before every write.
    do {
      if (this.needsChildRestart()) this.stopChild();
      await this.ensureChild(turn);
      if (this.activeTurn !== turn || this.closed || turn.interrupted) return;
    } while (this.needsChildRestart());

    if (!turn.retriedWithoutResume) turn.briefDelta = this.pendingBriefDelta;
    const content = this.buildOutboundContent(
      extractContentBlocks(turn.rawMessage),
      asRecord(turn.rawMessage._handoff),
      turn.briefDelta,
    );
    this.childHasTurn = true;
    turn.sentModel = this.childAppliedModel;
    turn.sent = true;
    if (!this.writeChildLine({ type: "user", message: { role: "user", content } })) {
      this.stopChild();
      throw new Error("Failed to send message to WorkBuddy CLI stdin");
    }
  }

  private async retryTurnFresh(turn: ActiveTurn): Promise<void> {
    turn.sent = false;
    try {
      await this.sendTurnToChild(turn);
    } catch (err) {
      this.finishTurn(turn, {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: redactSensitiveText(
          err instanceof Error ? err.message : String(err),
        ),
        duration_ms: Date.now() - turn.startedAt,
      });
    }
  }

  private stopChild(): void {
    this.childGen++;
    this.clearIdleTimer();
    this.rejectAllPendingControls(new Error("WorkBuddy session closed"));
    const child = this.child;
    this.child = null;
    this.childInitialized = false;
    this.childHasTurn = false;
    this.childStartedWithResume = false;
    this.childAppliedModel = null;
    this.childAppliedMode = null;
    this.childStartedWithEffort = null;
    this.childStartedWithContextWindowArg = null;
    this.childStartedWithAutocompactArg = null;
    this.childStartedWithRuntimeSig = null;
    this.childStartedBackend = null;
    this.prevModelUsageTotals = null;
    this.prevModelUsageByModel = null;
    this.pendingEditPaths.clear();
    if (this.rl) {
      this.rl.removeAllListeners();
      this.rl.close();
      this.rl = null;
    }
    if (this.errRl) {
      this.errRl.removeAllListeners();
      this.errRl.close();
      this.errRl = null;
    }
    terminateChildProcess(child);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.closed || !this.child || this.activeTurn || this.queue.length > 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (!this.activeTurn && this.queue.length === 0) {
        this.ctx.host.log("debug", "Closing idle WorkBuddy CLI process");
        this.stopChild();
      }
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  private writeChildLine(payload: Record<string, unknown>): boolean {
    const child = this.child;
    if (
      !child ||
      child.killed ||
      !child.stdin ||
      child.stdin.destroyed ||
      child.stdin.writableEnded
    ) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch (err) {
      this.ctx.host.log("warn", "Failed writing to WorkBuddy CLI stdin", {
        error: redactSensitiveText(
          err instanceof Error ? err.message : String(err),
        ),
      });
      return false;
    }
  }

  private sendControlToChild(
    subtype: string,
    payload: Record<string, unknown>,
    timeoutMs = CONTROL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (
      !this.child ||
      this.child.killed ||
      !this.child.stdin ||
      this.child.stdin.destroyed ||
      this.child.stdin.writableEnded
    ) {
      return Promise.reject(new Error("WorkBuddy CLI is not running"));
    }
    const requestId = `wb-ctl-${++this.controlSeq}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(requestId);
        reject(new Error(`WorkBuddy control request '${subtype}' timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingControl.set(requestId, { resolve, reject, timer });
      const wrote = this.writeChildLine({
        type: "control_request",
        request_id: requestId,
        request: { subtype, ...payload },
      });
      if (!wrote) {
        clearTimeout(timer);
        this.pendingControl.delete(requestId);
        reject(
          new Error(
            `Failed to write WorkBuddy control request '${subtype}' to stdin`,
          ),
        );
      }
    });
  }

  private rejectAllPendingControls(err: Error): void {
    for (const [, pending] of this.pendingControl) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingControl.clear();
  }

  // --- Child stdout stream handling ------------------------------------------

  private handleChildLine(line: string, apiKey?: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;

    let msg: Record<string, unknown>;
    try {
      const parsed = parseCliJson(trimmed, apiKey);
      if (!isRecord(parsed)) return;
      msg = parsed;
    } catch {
      return;
    }

    const type = asString(msg.type);
    if (!type) return;

    switch (type) {
      case "control_response": {
        const resp = asRecord(msg.response);
        const rid = asString(resp.request_id);
        if (!rid) return;
        const pending = this.pendingControl.get(rid);
        if (!pending) return;
        this.pendingControl.delete(rid);
        clearTimeout(pending.timer);
        if (resp.subtype === "success") {
          pending.resolve(stripSensitiveFields(asRecord(resp.response)));
        } else {
          pending.reject(
            new Error(
              redactSensitiveText(
                asString(resp.error) ?? "WorkBuddy control request failed",
              ),
            ),
          );
        }
        return;
      }

      case "tool_use":
      case "control_request": {
        if (type === "control_request") {
          const reqSub = asString(asRecord(msg.request).subtype);
          if (reqSub === "auth_url_callback" || reqSub === "auth_result_callback") {
            const rid = asString(msg.request_id);
            if (rid) {
              this.writeChildLine({
                type: "control_response",
                response: { subtype: "success", request_id: rid, response: {} },
              });
            }
            return;
          }
        }
        // Even a pending permission prompt makes replaying the user turn unsafe.
        if (this.activeTurn?.sent) this.activeTurn.hasEmittedOutput = true;
        this.emitStream(sanitizeFrameEnvelope(msg, type === "tool_use" ? "input" : "request"));
        return;
      }

      case "stream_event": {
        if (!this.childHasTurn) return;
        const event = asRecord(msg.event);
        if (this.activeTurn && asString(event.type)) {
          this.activeTurn.hasEmittedOutput = true;
        }
        this.emitStream(normalizeStreamEventUsage(sanitizeFrameEnvelope(msg, "event")));
        return;
      }

      case "system": {
        this.handleSystemFrame(msg);
        return;
      }

      case "assistant": {
        if (!this.childHasTurn || msg.isReplay === true) return;
        const rawUuid = asString(msg.uuid);
        if (rawUuid && this.persistedUuids.has(rawUuid)) {
          // Drop duplicate/replayed assistant frame so BaoCode's parentUuid chain stays intact.
          return;
        }
        if (this.activeTurn) {
          this.activeTurn.hasEmittedOutput = true;
        }
        const inner = asRecord(msg.message);
        const blocks = Array.isArray(inner.content) ? inner.content : [];
        for (const block of blocks) {
          const b = asRecord(block);
          if (b.type === "tool_use") {
            const name = asString(b.name);
            const id = asString(b.id);
            const input = asRecord(b.input);
            const filePath =
              asString(input.file_path) ??
              asString(input.path) ??
              asString(input.notebook_path);
            if (
              id &&
              filePath &&
              (name === "Edit" ||
                name === "Write" ||
                name === "MultiEdit" ||
                name === "NotebookEdit")
            ) {
              const resolvedPath = resolve(this.cwd, filePath);
              this.pendingEditPaths.set(id, resolvedPath);
              void this.ctx.beforeEdit(resolvedPath).catch(() => {});
            }
          }
        }

        // Capture live context usage from main-agent assistant frames BEFORE
        // converting `input_tokens` from total-inclusive to uncached-only.
        const rawUsage = asRecord(inner.usage);
        const rawInput = asNumber(rawUsage.input_tokens);
        const isMainAgent =
          msg.parent_tool_use_id === null ||
          msg.parent_tool_use_id === undefined;
        let contextUpdated = false;
        if (isMainAgent && rawInput !== null && rawInput > 0) {
          const rounded = Math.round(rawInput);
          if (rounded !== this.contextUsed) {
            this.contextUsed = rounded;
            contextUpdated = true;
          }
        }

        const normalizedUsage = isRecord(inner.usage)
          ? normalizeWorkBuddyUsageForClaude(inner.usage)
          : null;
        const normalizedMessage = normalizedUsage
          ? { ...inner, usage: normalizedUsage }
          : inner;

        const uuid = rawUuid ?? randomUUID();
        this.persistedUuids.add(uuid);
        this.lastPersistedUuid = uuid;
        const { message: _rawAssistantMessage, ...assistantEnvelope } =
          stripForeignChainKeys(msg);
        const outbound: Record<string, unknown> = {
          ...stripSensitiveFields(assistantEnvelope),
          uuid,
          message: normalizedMessage,
          _persist: true,
        };
        this.sessionChain.push(outbound);
        this.emitStream(outbound);
        if (contextUpdated) {
          this.emitContextUsage();
        }
        return;
      }

      case "user": {
        if (!this.childHasTurn || !shouldForwardWorkBuddyUserFrame(msg)) {
          return;
        }
        const rawUuid = asString(msg.uuid);
        if (rawUuid && this.persistedUuids.has(rawUuid)) {
          return;
        }
        const inner = asRecord(msg.message);
        const blocks = Array.isArray(inner.content) ? inner.content : [];
        for (const block of blocks) {
          const b = asRecord(block);
          if (b.type === "tool_result") {
            const toolUseId = asString(b.tool_use_id);
            if (toolUseId) {
              const editedPath = this.pendingEditPaths.get(toolUseId);
              if (editedPath) {
                this.pendingEditPaths.delete(toolUseId);
                void this.ctx.afterEdit(editedPath).catch(() => {});
              }
            }
          }
        }
        const uuid = rawUuid ?? randomUUID();
        this.persistedUuids.add(uuid);
        this.lastPersistedUuid = uuid;
        // WorkBuddy omits `message.role` on tool_result user frames; normalize it.
        const { message: _rawUserMessage, ...userEnvelope } =
          stripForeignChainKeys(msg);
        const outbound: Record<string, unknown> = {
          ...stripSensitiveFields(userEnvelope),
          uuid,
          message: {
            role: "user",
            ...inner,
          },
          _persist: true,
        };
        this.sessionChain.push(outbound);
        this.emitStream(outbound);
        return;
      }

      case "result": {
        const turn = this.activeTurn;
        if (!turn?.sent || turn.finished) return;
        const normalizedResult = this.captureAndNormalizeResult(msg);
        this.finishTurn(turn, normalizedResult);
        return;
      }

      default:
        return;
    }
  }

  private handleSystemFrame(msg: Record<string, unknown>): void {
    const subtype = asString(msg.subtype);
    const remoteSid = asString(msg.session_id);
    if (remoteSid && remoteSid !== this.sessionId) {
      this.remoteSessionId = remoteSid;
    }

    if (subtype === "init") {
      if (Array.isArray(msg.mcp_servers)) {
        this.mcpStatuses = msg.mcp_servers
          .filter(isRecord)
          .map((server) => stripSensitiveFields(server));
      }
      if (Array.isArray(msg.tools)) {
        const parsedTools = msg.tools.filter(
          (t): t is string => typeof t === "string" && t.length > 0,
        );
        if (parsedTools.length > 0) {
          this.knownTools = parsedTools;
        }
      }
      if (!this.emittedInit) {
        this.emittedInit = true;
        const safeMsg = stripSensitiveFields(msg);
        this.emitStream({
          ...safeMsg,
          cwd: this.cwd,
          model: this.model ?? safeMsg.model,
          permissionMode: this.mode,
        });
      }
      this.emitContextUsage();
      return;
    }

    if (subtype === "usage_update") {
      const meta = asRecord(msg._meta);
      let changed = false;

      const cw = asNumber(meta["codebuddy.ai/contextWindow"]);
      if (cw !== null && cw > 0 && Math.round(cw) !== this.contextWindow) {
        this.contextWindow = Math.round(cw);
        changed = true;
      }

      const used = asNumber(meta["codebuddy.ai/contextUsed"]);
      if (used !== null && used > 0) {
        const rounded = Math.round(used);
        if (rounded !== this.contextUsed) {
          this.contextUsed = rounded;
          changed = true;
        }
      } else {
        // Mid-turn `kind: "stage"` usage_update carries per-call prompt tokens.
        const turnUsage = asRecord(meta["codebuddy.ai/turnUsage"]);
        const stage = asRecord(turnUsage.stage);
        if (stage.source === "model") {
          const stageUsage = asRecord(stage.usage);
          const stageInput = asNumber(stageUsage.input_tokens);
          if (stageInput !== null && stageInput > 0) {
            const rounded = Math.round(stageInput);
            if (rounded !== this.contextUsed) {
              this.contextUsed = rounded;
              changed = true;
            }
          }
        }
      }

      const byCat = parseUsageByCategory(meta["codebuddy.ai/usageByCategory"]);
      if (byCat) {
        this.rawUsageByCategory = byCat;
        changed = true;
      }

      if (changed) {
        this.emitContextUsage();
      }
      return;
    }

    if (subtype === "compact_boundary") {
      const rawUuid = asString(msg.uuid);
      if (rawUuid && this.persistedUuids.has(rawUuid)) return;
      const uuid = rawUuid ?? randomUUID();
      this.persistedUuids.add(uuid);
      this.lastPersistedUuid = uuid;
      const compactMeta = asRecord(msg.compact_metadata);
      const postTokens = asNumber(compactMeta.post_tokens);
      if (postTokens !== null && postTokens >= 0) {
        this.contextUsed = Math.round(postTokens);
      }
      this.rawUsageByCategory = null;
      const outbound: Record<string, unknown> = {
        ...stripSensitiveFields(stripForeignChainKeys(msg)),
        uuid,
        _persist: true,
      };
      this.sessionChain.push(outbound);
      this.emitStream(outbound);
      this.emitContextUsage(true);
      return;
    }

    if (subtype === "status") {
      this.emitStream(stripSensitiveFields(msg));
    }
  }

  private captureAndNormalizeResult(
    msg: Record<string, unknown>,
  ): Record<string, unknown> {
    const remoteSid = asString(msg.session_id);
    if (remoteSid && remoteSid !== this.sessionId) {
      this.remoteSessionId = remoteSid;
    }

    const meta = asRecord(msg._meta);
    const metaWindow = asNumber(meta["codebuddy.ai/contextWindow"]);
    if (metaWindow !== null && metaWindow > 0) {
      this.contextWindow = Math.round(metaWindow);
    } else if (this.childStartedWithContextWindowArg === null) {
      // modelUsage can describe the model's full capacity even when the CLI
      // is running with a smaller --context-window or reported a live limit.
      const modelUsage = asRecord(msg.modelUsage);
      const preferredModel = this.model ?? asString(msg.model);
      const preferredEntry = preferredModel
        ? asRecord(modelUsage[preferredModel])
        : null;
      const preferredCw = preferredEntry
        ? asNumber(preferredEntry.contextWindow)
        : null;
      if (preferredCw !== null && preferredCw > 0) {
        this.contextWindow = Math.round(preferredCw);
      } else {
        const entries = Object.values(modelUsage);
        for (let i = entries.length - 1; i >= 0; i--) {
          const rec = asRecord(entries[i]);
          const cw = asNumber(rec.contextWindow);
          if (cw !== null && cw > 0) {
            this.contextWindow = Math.round(cw);
            break;
          }
        }
      }
    }

    const metaUsed = asNumber(meta["codebuddy.ai/contextUsed"]);
    if (metaUsed !== null && metaUsed > 0) {
      this.contextUsed = Math.round(metaUsed);
    } else if (this.contextUsed === 0) {
      const turnUsage = asRecord(meta["codebuddy.ai/turnUsage"]);
      const stages = Array.isArray(turnUsage.stages) ? turnUsage.stages : [];
      for (let i = stages.length - 1; i >= 0; i--) {
        const s = asRecord(stages[i]);
        const inp = asNumber(asRecord(s.usage).input_tokens);
        if (inp !== null && inp > 0) {
          this.contextUsed = Math.round(inp);
          break;
        }
      }
    }

    const byCat = parseUsageByCategory(meta["codebuddy.ai/usageByCategory"]);
    if (byCat) {
      this.rawUsageByCategory = byCat;
    }

    this.emitContextUsage();

    const result = msg.is_error !== true && typeof msg.result === "string"
      ? sanitizeFrameEnvelope(msg, "result")
      : stripSensitiveFields(msg);

    // Normalize `result.usage` and `result.modelUsage` to per-turn deltas so
    // BaoCode's turn footer and UsageLedger do not double-count cache hits or
    // accumulate prior turns across the same CLI child process.
    const { usage: perTurnUsage, nextModelTotals } = extractTurnUsageFromResult(
      result,
      this.prevModelUsageTotals,
    );
    this.prevModelUsageTotals = nextModelTotals;

    const { modelUsage: perTurnModelUsage, nextByModel } =
      diffModelUsageByModel(result.modelUsage, this.prevModelUsageByModel);
    this.prevModelUsageByModel = nextByModel;

    if (msg.is_error === true && !asString(result.result)) {
      result.result = extractResultErrorMessage(result);
    }

    return {
      ...result,
      ...(perTurnUsage ? { usage: perTurnUsage } : {}),
      ...(perTurnModelUsage ? { modelUsage: perTurnModelUsage } : {}),
      ...(this.model && !asString(msg.model) ? { model: this.model } : {}),
    };
  }
}

function extractAssistantItemText(item: Record<string, unknown>): string {
  const rawContent =
    item.role === "assistant"
      ? item.content
      : item.type === "assistant"
        ? asRecord(item.message).content
        : undefined;
  if (typeof rawContent === "string") {
    return rawContent.trim();
  }
  if (!Array.isArray(rawContent)) return "";
  const texts: string[] = [];
  for (const block of rawContent) {
    const rec = asRecord(block);
    const text = asString(rec.text);
    if (text) texts.push(text);
  }
  return texts.join("\n").trim();
}

function extractResultErrorMessage(rec: Record<string, unknown>): string {
  if (Array.isArray(rec.errors)) {
    const errs = rec.errors
      .map((e) => (typeof e === "string" ? e.trim() : ""))
      .filter(Boolean);
    if (errs.length > 0) return errs.join("\n");
  }
  const resultText = asString(rec.result)?.trim();
  if (resultText) return resultText;
  return "WorkBuddy returned an error";
}

/**
 * Parses WorkBuddy CLI `-p --output-format json` stdout.
 * Supports both single-object `result` payloads and the JSON array of
 * history items + trailing `result` frame produced by `LLMView.toSerializableArray()`.
 */
export function parseWorkBuddyAuxiliaryOutput(
  stdout: string,
  apiKey?: string,
): { text: string; usage?: Record<string, unknown> } | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = parseCliJson(trimmed, apiKey);
  } catch {
    return null;
  }

  if (isRecord(parsed)) {
    if (parsed.is_error === true) {
      throw new Error(redactSensitiveText(extractResultErrorMessage(parsed)));
    }
    const normalizedUsage = isRecord(parsed.usage)
      ? (normalizeWorkBuddyUsageForClaude(parsed.usage) ?? parsed.usage)
      : undefined;
    if (typeof parsed.result === "string" && parsed.result.trim()) {
      return {
        text: parsed.result.trim(),
        ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      };
    }
    const assistantText = extractAssistantItemText(parsed);
    if (assistantText) {
      return {
        text: assistantText,
        ...(normalizedUsage ? { usage: normalizedUsage } : {}),
      };
    }
  } else if (Array.isArray(parsed)) {
    let usage: Record<string, unknown> | undefined;
    for (let i = parsed.length - 1; i >= 0; i--) {
      const item = asRecord(parsed[i]);
      if (item.type === "result") {
        if (item.is_error === true) {
          throw new Error(redactSensitiveText(extractResultErrorMessage(item)));
        }
        if (isRecord(item.usage)) {
          usage = normalizeWorkBuddyUsageForClaude(item.usage) ?? item.usage;
        }
        if (typeof item.result === "string" && item.result.trim().length > 0) {
          return {
            text: item.result.trim(),
            ...(usage ? { usage } : {}),
          };
        }
        break;
      }
    }

    for (let i = parsed.length - 1; i >= 0; i--) {
      const item = asRecord(parsed[i]);
      const text = extractAssistantItemText(item);
      if (text) {
        return {
          text,
          ...(usage ? { usage } : {}),
        };
      }
    }
  }

  throw new Error("WorkBuddy auxiliary prompt returned JSON without assistant text");
}

/**
 * Runs a lightweight one-shot prompt via WorkBuddy CLI for BaoCode auxiliary
 * features (such as automatic session titles and summaries).
 */
export async function runWorkBuddyAuxiliaryPrompt(
  ctx: KernelHostContext,
  params: AuxiliaryPromptParams,
  signal: AbortSignal,
  fallbackModel: string | null,
  preparedPaths?: WorkBuddyPaths,
): Promise<{ text: string; usage?: Record<string, unknown> }> {
  if (signal.aborted) {
    throw new Error("Aborted");
  }

  const paths = preparedPaths ?? resolveWorkBuddyPaths(ctx);
  if (!hasResolvedCli(paths)) {
    throw new Error(CLI_NOT_FOUND_MESSAGE);
  }

  const customModels = readCustomModels(paths.configDir);
  const rawModel = asString(params.model);
  const requestedModel = rawModel && rawModel !== "default" ? rawModel : null;
  const model =
    requestedModel ??
    resolvePreferredDefaultModel(ctx, customModels, fallbackModel);

  const args: string[] = [
    "-p",
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "",
  ];
  if (model && model !== "default") {
    args.push("--model", model);
  }

  if (params.effort?.trim()) {
    args.push("--effort", params.effort.trim());
  }

  if (preparedPaths) args.push("--setting-sources", "user");
  const env = buildWorkBuddyEnv(ctx, paths);
  const safeCwd = params.cwd && statSync(params.cwd, { throwIfNoEntry: false })?.isDirectory()
    ? params.cwd
    : preparedPaths?.configDir ?? homedir();
  const systemPrompt = params.systemPrompt?.trim();
  let systemPromptFile: string | null = null;
  // Resolve the launcher before passing arbitrary prompt text to a possible cmd shim.
  let spawnSpec = resolveCliSpawn(paths, args, env);
  try {
    if (systemPrompt) {
      if (
        preparedPaths || spawnSpec.windowsVerbatimArguments === true ||
        (process.platform === "win32" && systemPrompt.length > WINDOWS_LONG_SYSTEM_PROMPT_THRESHOLD)
      ) {
        systemPromptFile = writePrivateTempFile(
          ctx.pluginDataDir,
          `baocode-workbuddy-sysprompt-${randomUUID()}.txt`,
          systemPrompt,
        );
        args.push("--system-prompt-file", systemPromptFile);
      } else {
        args.push("--system-prompt", systemPrompt);
      }
      spawnSpec = resolveCliSpawn(paths, args, env);
    }
    return await new Promise((resolvePrompt, rejectPrompt) => {
      if (signal.aborted) {
        rejectPrompt(new Error("Aborted"));
        return;
      }

      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: safeCwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
      });

      child.stdin.on("error", () => {});

      let settled = false;
      let stdout = "";
      let stderr = "";

      const finish = (
        outcome:
          | { ok: true; value: { text: string; usage?: Record<string, unknown> } }
          | { ok: false; error: Error },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        signal.removeEventListener("abort", onAbort);
        if (outcome.ok) {
          resolvePrompt(outcome.value);
        } else {
          rejectPrompt(outcome.error);
        }
      };

      const onAbort = () => {
        terminateChildProcess(child);
        finish({ ok: false, error: new Error("Aborted") });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        terminateChildProcess(child);
        finish({
          ok: false,
          error: new Error(
            `WorkBuddy auxiliary prompt timed out after ${Math.round(AUXILIARY_TIMEOUT_MS / 1000)}s`,
          ),
        });
      }, AUXILIARY_TIMEOUT_MS);
      timeoutTimer.unref?.();

      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (!preparedPaths) stderr += chunk;
      });

      child.on("error", (err) => {
        terminateChildProcess(child);
        finish({
          ok: false,
          error: new Error(
            redactSensitiveText(
              err instanceof Error ? err.message : String(err),
            ),
          ),
        });
      });

      child.on("close", (code, sig) => {
        if (settled) return;
        const trimmed = stdout.trim();
        try {
          const parsed = parseWorkBuddyAuxiliaryOutput(trimmed, env.CODEBUDDY_API_KEY);
          if (parsed && parsed.text.length > 0) {
            finish({ ok: true, value: parsed });
            return;
          }
        } catch (err) {
          finish({
            ok: false,
            error: new Error(
              redactSensitiveText(
                err instanceof Error ? err.message : String(err),
              ),
            ),
          });
          return;
        }

        if (!preparedPaths && code === 0 && trimmed) {
          finish({ ok: true, value: { text: trimmed } });
          return;
        }
        finish({
          ok: false,
          error: new Error(
            redactSensitiveText(
              (!preparedPaths && (stderr.trim() || trimmed)) ||
                `WorkBuddy auxiliary prompt failed (code=${code ?? "null"}, signal=${sig ?? "null"})`,
            ),
          ),
        });
      });

      // Deliver prompt via stdin to avoid Windows 32KB CreateProcess arg limits
      // and prevent prompts starting with '-' from being parsed as CLI flags.
      try {
        child.stdin.end(params.prompt, "utf8");
      } catch (err) {
        terminateChildProcess(child);
        finish({
          ok: false,
          error: new Error(
            redactSensitiveText(
              err instanceof Error ? err.message : String(err),
            ),
          ),
        });
      }
    });
  } finally {
    if (systemPromptFile) {
      try {
        unlinkSync(systemPromptFile);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }
}
