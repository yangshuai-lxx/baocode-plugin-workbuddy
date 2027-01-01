import type { ForeignBrief } from "@baocode/kernel-sdk";

export interface WorkBuddyUsageByCategory {
  systemPrompt: number;
  conversation: number;
  tools: number;
  mcp: number;
  skills: number;
}

export interface ContextCategoryEntry {
  name: string;
  tokens: number;
  kind: "used" | "free" | "buffer" | "deferred";
}

export interface WorkBuddyContextUsageInput {
  used: number;
  maxTokens: number;
  rawCategories?: WorkBuddyUsageByCategory | null;
  brief?: ForeignBrief | null;
  chain?: readonly Record<string, unknown>[];
  tools?: readonly string[];
  mcpServers?: ReadonlyArray<Record<string, unknown>>;
  autoCompactEnabled?: boolean | null;
  autoCompactThreshold?: number | null;
}

export interface ModelUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

function modelUsageDelta(
  current: ModelUsageTotals,
  previous: ModelUsageTotals | null,
): ModelUsageTotals | null {
  if (
    !previous ||
    current.inputTokens < previous.inputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.cacheReadInputTokens < previous.cacheReadInputTokens ||
    current.cacheCreationInputTokens < previous.cacheCreationInputTokens
  ) {
    return null;
  }
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    cacheReadInputTokens: current.cacheReadInputTokens - previous.cacheReadInputTokens,
    cacheCreationInputTokens: current.cacheCreationInputTokens - previous.cacheCreationInputTokens,
  };
}

/**
 * Converts WorkBuddy's cumulative per-model `result.modelUsage` map into
 * per-turn deltas for each model's token counters (`inputTokens`,
 * `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`) while
 * preserving static metadata such as `contextWindow` and `maxOutputTokens`.
 */
export function diffModelUsageByModel(
  currentModelUsage: unknown,
  prevByModel: Record<string, ModelUsageTotals> | null,
): {
  modelUsage: Record<string, Record<string, unknown>> | null;
  nextByModel: Record<string, ModelUsageTotals> | null;
} {
  if (!isRecord(currentModelUsage)) {
    return { modelUsage: null, nextByModel: prevByModel };
  }

  let found = false;
  const diffed: Record<string, Record<string, unknown>> = {};
  const nextByModel: Record<string, ModelUsageTotals> = {
    ...(prevByModel ?? {}),
  };

  for (const [modelId, rawEntry] of Object.entries(currentModelUsage)) {
    if (!isRecord(rawEntry)) continue;
    found = true;

    const cur: ModelUsageTotals = {
      inputTokens: nonNegInt(rawEntry.inputTokens),
      outputTokens: nonNegInt(rawEntry.outputTokens),
      cacheReadInputTokens: nonNegInt(rawEntry.cacheReadInputTokens),
      cacheCreationInputTokens: nonNegInt(rawEntry.cacheCreationInputTokens),
    };
    diffed[modelId] = {
      ...rawEntry,
      ...(modelUsageDelta(cur, prevByModel?.[modelId] ?? null) ?? cur),
    };
    nextByModel[modelId] = cur;
  }

  if (!found) {
    return { modelUsage: null, nextByModel: prevByModel };
  }

  return { modelUsage: diffed, nextByModel };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegInt(value: unknown): number {
  const n = asNumber(value);
  return n !== null && n > 0 ? Math.round(n) : 0;
}

/**
 * Estimates token count with CJK/ASCII weighting (matches BaoCode & WorkBuddy
 * heuristics closely enough for per-item proportional breakdowns).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      ascii++;
    } else {
      other++;
      if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
  }
  return Math.round(ascii / 4 + other);
}

export function parseUsageByCategory(
  raw: unknown,
): WorkBuddyUsageByCategory | null {
  if (!isRecord(raw)) return null;
  const systemPrompt = nonNegInt(raw.systemPrompt);
  const conversation = nonNegInt(raw.conversation);
  const tools = nonNegInt(raw.tools);
  const mcp = nonNegInt(raw.mcp);
  const skills = nonNegInt(raw.skills);
  if (
    systemPrompt === 0 &&
    conversation === 0 &&
    tools === 0 &&
    mcp === 0 &&
    skills === 0
  ) {
    return null;
  }
  return { systemPrompt, conversation, tools, mcp, skills };
}

/**
 * Converts a WorkBuddy usage payload (where `input_tokens` is total prompt
 * tokens inclusive of cache read/write, OpenAI Agents SDK style) into
 * Anthropic / Claude Code `stream-json` style where `input_tokens` is
 * non-cached input only (`input_tokens + cache_read + cache_creation = total`).
 */
export function normalizeWorkBuddyUsageForClaude(
  raw: unknown,
): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const totalInput = nonNegInt(raw.input_tokens);
  const output = nonNegInt(raw.output_tokens);
  const cacheRead = nonNegInt(raw.cache_read_input_tokens);
  const cacheCreate = nonNegInt(raw.cache_creation_input_tokens);

  if (totalInput === 0 && output === 0 && cacheRead === 0 && cacheCreate === 0) {
    if (
      raw.input_tokens === null ||
      raw.output_tokens === null ||
      raw.cache_read_input_tokens === null ||
      raw.cache_creation_input_tokens === null
    ) {
      return {
        ...raw,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      };
    }
    return raw;
  }

  const uncachedInput =
    totalInput >= cacheRead + cacheCreate
      ? totalInput - cacheRead - cacheCreate
      : totalInput;

  return {
    ...raw,
    input_tokens: uncachedInput,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreate,
  };
}

/**
 * Sums WorkBuddy's `result.modelUsage` entries (which already report non-cached
 * `inputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, and
 * `outputTokens`, cumulative for the CLI process).
 */
export function sumModelUsageTotals(
  modelUsage: unknown,
): ModelUsageTotals | null {
  if (!isRecord(modelUsage)) return null;
  let found = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  for (const entry of Object.values(modelUsage)) {
    if (!isRecord(entry)) continue;
    found = true;
    inputTokens += nonNegInt(entry.inputTokens);
    outputTokens += nonNegInt(entry.outputTokens);
    cacheReadInputTokens += nonNegInt(entry.cacheReadInputTokens);
    cacheCreationInputTokens += nonNegInt(entry.cacheCreationInputTokens);
  }
  if (!found) return null;
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
  };
}

/**
 * Computes exact per-turn Anthropic-style `usage` for a WorkBuddy `result`
 * frame. WorkBuddy's raw `result.usage` is cumulative across turns in the same
 * process AND includes `cache_read_input_tokens` inside `input_tokens`;
 * BaoCode expects per-turn non-cached `input_tokens` + `cache_read_input_tokens`.
 */
export function extractTurnUsageFromResult(
  resultMsg: Record<string, unknown>,
  prevModelTotals: ModelUsageTotals | null,
): {
  usage: Record<string, unknown> | null;
  nextModelTotals: ModelUsageTotals | null;
} {
  const currentTotals = sumModelUsageTotals(resultMsg.modelUsage);
  if (currentTotals) {
    const diff = modelUsageDelta(currentTotals, prevModelTotals);
    const delta = diff ?? currentTotals;
    if (
      diff ||
      delta.inputTokens > 0 ||
      delta.outputTokens > 0 ||
      delta.cacheReadInputTokens > 0 ||
      delta.cacheCreationInputTokens > 0
    ) {
      const base = isRecord(resultMsg.usage) ? resultMsg.usage : {};
      return {
        usage: {
          ...base,
          input_tokens: delta.inputTokens,
          output_tokens: delta.outputTokens,
          cache_read_input_tokens: delta.cacheReadInputTokens,
          cache_creation_input_tokens: delta.cacheCreationInputTokens,
        },
        nextModelTotals: currentTotals,
      };
    }
  }

  // Fallback: per-turn `_meta["codebuddy.ai/turnUsage"].total.usage`.
  const meta = isRecord(resultMsg._meta) ? resultMsg._meta : {};
  const turnUsage = isRecord(meta["codebuddy.ai/turnUsage"])
    ? meta["codebuddy.ai/turnUsage"]
    : {};
  const turnTotal = isRecord(turnUsage.total) ? turnUsage.total : {};
  const rawTurn = isRecord(turnTotal.usage)
    ? turnTotal.usage
    : isRecord(resultMsg.usage)
      ? resultMsg.usage
      : null;

  return {
    usage: normalizeWorkBuddyUsageForClaude(rawTurn),
    nextModelTotals: currentTotals ?? prevModelTotals,
  };
}

function extractBlockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function distributeEvenly(names: readonly string[], total: number): number[] {
  if (names.length === 0 || total <= 0) return names.map(() => 0);
  const base = Math.floor(total / names.length);
  let rem = total - base * names.length;
  return names.map(() => {
    const extra = rem > 0 ? 1 : 0;
    if (rem > 0) rem--;
    return base + extra;
  });
}

function scaleWeighted(
  weights: readonly number[],
  targetTotal: number,
): number[] {
  if (weights.length === 0 || targetTotal <= 0) return weights.map(() => 0);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return distributeEvenly(weights.map(String), targetTotal);

  const exact = weights.map((w, idx) => {
    const raw = (w / sum) * targetTotal;
    const floor = Math.floor(raw);
    return { idx, floor, rem: raw - floor };
  });
  let used = exact.reduce((a, b) => a + b.floor, 0);
  let left = targetTotal - used;
  if (left > 0) {
    const byRem = [...exact].sort((a, b) => b.rem - a.rem);
    for (let i = 0; i < left && i < byRem.length; i++) {
      byRem[i]!.floor += 1;
    }
  }
  const out = new Array<number>(weights.length).fill(0);
  for (const item of exact) out[item.idx] = item.floor;
  return out;
}

/**
 * Builds a complete BaoCode `get_context_usage` / `system/context_usage`
 * payload combining WorkBuddy CLI's authoritative token counts and category
 * buckets with detailed per-file, per-skill, per-tool, and per-message
 * breakdowns so BaoCode's ContextMeter and ContextUsagePanel work identically
 * to built-in Claude Code and Antigravity.
 */
export function buildWorkBuddyContextUsage({
  used,
  maxTokens,
  rawCategories,
  brief,
  chain = [],
  tools = [],
  mcpServers = [],
  autoCompactEnabled = null,
  autoCompactThreshold = null,
}: WorkBuddyContextUsageInput): Record<string, unknown> | null {
  const safeUsed = Math.max(0, Math.round(used));
  const safeMax =
    maxTokens > 0 ? Math.round(maxTokens) : safeUsed > 0 ? Math.max(safeUsed, 200_000) : 0;
  if (safeMax <= 0 && safeUsed <= 0) return null;

  // 1. Estimate memory files & skills from BaoCode ForeignBrief.
  const briefFiles = (brief?.files ?? []).map((f) => ({
    path: f.path,
    type: f.type,
    tokens: estimateTokens(f.text),
  }));
  const briefSkills = (brief?.skills ?? []).map((s) => ({
    name: s.name,
    tokens: estimateTokens(s.text),
    source: "user",
  }));

  // 2. Estimate conversation breakdown since the last compaction boundary.
  let userEst = 0;
  let assistantEst = 0;
  const callsByTool = new Map<string, number>();
  const resultsByTool = new Map<string, number>();
  const toolNamesById = new Map<string, string>();

  let start = 0;
  for (let i = chain.length - 1; i >= 0; i--) {
    const entry = chain[i];
    if (
      entry &&
      entry.type === "system" &&
      entry.subtype === "compact_boundary"
    ) {
      start = i + 1;
      break;
    }
  }

  for (let i = start; i < chain.length; i++) {
    const entry = chain[i];
    if (!entry) continue;
    const message = entry.message;
    if (!isRecord(message)) continue;
    const content = message.content;

    if (entry.type === "assistant") {
      if (typeof content === "string") {
        assistantEst += estimateTokens(content);
        continue;
      }
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          assistantEst += estimateTokens(block.text);
        } else if (block.type === "tool_use") {
          const name =
            typeof block.name === "string" && block.name ? block.name : "Tool";
          if (typeof block.id === "string" && block.id) {
            toolNamesById.set(block.id, name);
          }
          const inputJson = JSON.stringify(block.input ?? {}) ?? "{}";
          callsByTool.set(
            name,
            (callsByTool.get(name) ?? 0) +
              estimateTokens(name) +
              estimateTokens(inputJson),
          );
        }
      }
    } else if (entry.type === "user") {
      if (typeof content === "string") {
        userEst += estimateTokens(content);
        continue;
      }
      const blocks = Array.isArray(content) ? content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === "tool_result") {
          const tid =
            typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const name = toolNamesById.get(tid) ?? "Tool";
          resultsByTool.set(
            name,
            (resultsByTool.get(name) ?? 0) +
              estimateTokens(extractBlockText(block.content)),
          );
        } else if (block.type === "text" && typeof block.text === "string") {
          userEst += estimateTokens(block.text);
        } else if (block.type === "image") {
          userEst += 1600;
        }
      }
    }
  }

  let totalCallsEst = 0;
  for (const v of callsByTool.values()) totalCallsEst += v;
  let totalResultsEst = 0;
  for (const v of resultsByTool.values()) totalResultsEst += v;
  const totalMessagesEst =
    userEst + assistantEst + totalCallsEst + totalResultsEst;

  // 3. Resolve top-level category buckets so their sum equals `safeUsed`.
  let systemPromptTokens = 0;
  let memoryTokens = 0;
  let skillsTokens = 0;
  let systemToolsTokens = 0;
  let mcpToolsTokens = 0;
  let messagesTokens = 0;

  if (safeUsed > 0) {
    const rawFileSum = briefFiles.reduce((a, b) => a + b.tokens, 0);
    const rawSkillSum = briefSkills.reduce((a, b) => a + b.tokens, 0);

    if (rawCategories) {
      // WorkBuddy gave authoritative per-category buckets for a snapshot.
      // If `safeUsed` grew since that snapshot (mid-turn live growth), keep
      // the fixed overhead buckets and attribute the delta to `conversation`.
      const rawSum =
        rawCategories.systemPrompt +
        rawCategories.tools +
        rawCategories.mcp +
        rawCategories.skills +
        rawCategories.conversation;

      if (rawSum > 0 && Math.abs(rawSum - safeUsed) <= 2) {
        systemPromptTokens = rawCategories.systemPrompt;
        systemToolsTokens = rawCategories.tools;
        mcpToolsTokens = rawCategories.mcp;
        skillsTokens = rawCategories.skills;
        messagesTokens = rawCategories.conversation;
      } else if (rawSum > 0 && safeUsed > rawSum) {
        systemPromptTokens = rawCategories.systemPrompt;
        systemToolsTokens = rawCategories.tools;
        mcpToolsTokens = rawCategories.mcp;
        skillsTokens = rawCategories.skills;
        messagesTokens = rawCategories.conversation + (safeUsed - rawSum);
      } else if (rawSum > 0) {
        // `safeUsed` shrank (e.g. after compaction or smaller turn) -> scale proportionally.
        const scaled = scaleWeighted(
          [
            rawCategories.systemPrompt,
            rawCategories.tools,
            rawCategories.mcp,
            rawCategories.skills,
            rawCategories.conversation,
          ],
          safeUsed,
        );
        systemPromptTokens = scaled[0]!;
        systemToolsTokens = scaled[1]!;
        mcpToolsTokens = scaled[2]!;
        skillsTokens = scaled[3]!;
        messagesTokens = scaled[4]!;
      }

      // Carve BaoCode brief memory files out of `systemPrompt` (where
      // `appendSystemPrompt` injected them) without altering total tokens.
      if (rawFileSum > 0 && systemPromptTokens > 0) {
        memoryTokens = Math.min(rawFileSum, systemPromptTokens);
        systemPromptTokens -= memoryTokens;
      }
    } else {
      // Mid-turn before the first `usageByCategory` snapshot arrives.
      memoryTokens = Math.min(rawFileSum, safeUsed);
      skillsTokens = Math.min(rawSkillSum, safeUsed - memoryTokens);
      const room = Math.max(0, safeUsed - memoryTokens - skillsTokens);
      messagesTokens = Math.min(totalMessagesEst, room);
      const remainder = Math.max(0, room - messagesTokens);
      // Split unknown fixed overhead between System tools (if known) and System prompt.
      if (tools.length > 0 && remainder > 0) {
        systemToolsTokens = Math.round(remainder * 0.7);
        systemPromptTokens = remainder - systemToolsTokens;
      } else {
        systemPromptTokens = remainder;
      }
    }

    // Reconcile any rounding drift so sum(used categories) === safeUsed.
    const usedSum =
      systemPromptTokens +
      memoryTokens +
      skillsTokens +
      systemToolsTokens +
      mcpToolsTokens +
      messagesTokens;
    const drift = safeUsed - usedSum;
    if (drift !== 0) {
      messagesTokens = Math.max(0, messagesTokens + drift);
    }
  }

  // 4. Build categories array with explicit `kind`.
  const categories: ContextCategoryEntry[] = [];
  if (safeUsed > 0) {
    if (systemPromptTokens > 0) {
      categories.push({
        name: "System prompt",
        tokens: systemPromptTokens,
        kind: "used",
      });
    }
    if (memoryTokens > 0) {
      categories.push({
        name: "Memory files",
        tokens: memoryTokens,
        kind: "used",
      });
    }
    if (skillsTokens > 0) {
      categories.push({
        name: "Skills",
        tokens: skillsTokens,
        kind: "used",
      });
    }
    if (systemToolsTokens > 0) {
      categories.push({
        name: "System tools",
        tokens: systemToolsTokens,
        kind: "used",
      });
    }
    if (mcpToolsTokens > 0) {
      categories.push({
        name: "MCP tools",
        tokens: mcpToolsTokens,
        kind: "used",
      });
    }
    if (messagesTokens > 0) {
      categories.push({
        name: "Messages",
        tokens: messagesTokens,
        kind: "used",
      });
    }
  }
  if (safeMax > safeUsed) {
    categories.push({
      name: "Free space",
      tokens: safeMax - safeUsed,
      kind: "free",
    });
  }

  // 5. Build detailed per-part breakdowns for BaoCode's ContextUsagePanel.
  const scaledMemoryFiles =
    memoryTokens > 0 && briefFiles.length > 0
      ? (() => {
          const dist = scaleWeighted(
            briefFiles.map((f) => Math.max(1, f.tokens)),
            memoryTokens,
          );
          return briefFiles.map((f, i) => ({
            path: f.path,
            type: f.type,
            tokens: dist[i]!,
          }));
        })()
      : [];

  const scaledSkills =
    skillsTokens > 0 && briefSkills.length > 0
      ? (() => {
          const dist = scaleWeighted(
            briefSkills.map((s) => Math.max(1, s.tokens)),
            skillsTokens,
          );
          return briefSkills.map((s, i) => ({
            name: s.name,
            tokens: dist[i]!,
            source: s.source,
          }));
        })()
      : [];

  const builtinToolNames: string[] = [];
  const mcpToolEntries: Array<{ name: string; serverName: string }> = [];
  for (const toolName of tools) {
    if (toolName.startsWith("mcp__")) {
      const rest = toolName.slice("mcp__".length);
      const sep = rest.indexOf("__");
      const serverName = sep > 0 ? rest.slice(0, sep) : "mcp";
      mcpToolEntries.push({ name: toolName, serverName });
    } else if (toolName) {
      builtinToolNames.push(toolName);
    }
  }

  const systemToolsDetail =
    systemToolsTokens > 0 && builtinToolNames.length > 0
      ? (() => {
          const dist = distributeEvenly(builtinToolNames, systemToolsTokens);
          return builtinToolNames.map((name, i) => ({
            name,
            tokens: dist[i]!,
            isLoaded: true,
          }));
        })()
      : [];

  const mcpToolsDetail =
    mcpToolsTokens > 0
      ? mcpToolEntries.length > 0
        ? (() => {
            const dist = distributeEvenly(
              mcpToolEntries.map((m) => m.name),
              mcpToolsTokens,
            );
            return mcpToolEntries.map((m, i) => ({
              name: m.name,
              serverName: m.serverName,
              tokens: dist[i]!,
              isLoaded: true,
            }));
          })()
        : mcpServers.length > 0
          ? (() => {
              const names = mcpServers
                .map((s) => (typeof s.name === "string" ? s.name : ""))
                .filter(Boolean);
              const dist = distributeEvenly(names, mcpToolsTokens);
              return names.map((serverName, i) => ({
                name: `mcp__${serverName}__tools`,
                serverName,
                tokens: dist[i]!,
                isLoaded: true,
              }));
            })()
          : []
      : [];

  const systemPromptSections =
    systemPromptTokens > 0
      ? [{ name: "WorkBuddy system prompt", tokens: systemPromptTokens }]
      : [];

  const msgScale =
    totalMessagesEst > 0 && messagesTokens > 0
      ? messagesTokens / totalMessagesEst
      : 1;
  const scaleMsg = (n: number): number =>
    totalMessagesEst > 0 ? Math.round(n * msgScale) : 0;

  const allToolNames = new Set<string>([
    ...callsByTool.keys(),
    ...resultsByTool.keys(),
  ]);

  const messageBreakdown =
    totalMessagesEst > 0
      ? {
          userMessageTokens: scaleMsg(userEst),
          assistantMessageTokens: scaleMsg(assistantEst),
          toolCallTokens: scaleMsg(totalCallsEst),
          toolResultTokens: scaleMsg(totalResultsEst),
          toolCallsByType: [...allToolNames].map((name) => ({
            name,
            callTokens: scaleMsg(callsByTool.get(name) ?? 0),
            resultTokens: scaleMsg(resultsByTool.get(name) ?? 0),
          })),
        }
      : messagesTokens > 0
        ? {
            userMessageTokens: messagesTokens,
            assistantMessageTokens: 0,
            toolCallTokens: 0,
            toolResultTokens: 0,
            toolCallsByType: [],
          }
        : undefined;

  const hasAutoCompactThreshold =
    typeof autoCompactThreshold === "number" &&
    Number.isFinite(autoCompactThreshold) &&
    autoCompactThreshold > 0;
  const resolvedAutoCompactEnabled =
    typeof autoCompactEnabled === "boolean"
      ? autoCompactEnabled
      : hasAutoCompactThreshold
        ? true
        : null;

  return {
    categories,
    totalTokens: safeUsed,
    maxTokens: safeMax,
    rawMaxTokens: safeMax,
    percentage: safeMax > 0 ? Math.round((safeUsed * 100) / safeMax) : 0,
    ...(systemPromptSections.length > 0 ? { systemPromptSections } : {}),
    ...(systemToolsDetail.length > 0 ? { systemTools: systemToolsDetail } : {}),
    ...(mcpToolsDetail.length > 0 ? { mcpTools: mcpToolsDetail } : {}),
    ...(scaledMemoryFiles.length > 0 ? { memoryFiles: scaledMemoryFiles } : {}),
    ...(scaledSkills.length > 0
      ? { skills: { skillFrontmatter: scaledSkills } }
      : {}),
    ...(messageBreakdown ? { messageBreakdown } : {}),
    ...(resolvedAutoCompactEnabled !== null
      ? { isAutoCompactEnabled: resolvedAutoCompactEnabled }
      : {}),
    ...(hasAutoCompactThreshold
      ? { autoCompactThreshold: Math.round(autoCompactThreshold) }
      : {}),
  };
}
