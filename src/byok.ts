import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type {
  KernelHostContext, PluginActionResult, PluginActionSpec, PluginStatusCard,
} from "@baocode/kernel-sdk";

const t = (en: string, zh: string) => ({ en, zh });
type Label = ReturnType<typeof t>;
type Model = Record<string, unknown> & { id: string };
type Values = Record<string, string | number | boolean>;
type Field = {
  key: string;
  type: "string" | "number" | "boolean" | "enum";
  label: Label;
  description?: Label;
  placeholder?: Label;
  required?: boolean;
  secret?: boolean;
  integer?: boolean;
  min?: number;
  defaultValue?: Values[string];
  options?: { value: string; label: Label }[];
};
// Older hosts only implement promptInput.
type Host = KernelHostContext & {
  promptForm?: (opts: {
    title: Label; message: Label; fields: Field[]; confirmLabel: Label; cancelLabel: Label;
  }) => Promise<Values | null>;
};

const efforts = ["minimal", "low", "medium", "high", "xhigh", "max"];
const cancel = t("Cancel", "取消");
const save = t("Save", "保存");
const add = t("Add model", "添加模型");
const storage = t(
  "The CLI stores this key in plain text in local models.json and its private account copies.",
  "按 CLI 要求，密钥会明文保存在本机 models.json 和各账号的私有副本中。",
);
const unreadable = t(
  "Check models.json for invalid data, links or missing permissions.",
  "请检查 models.json 的格式、链接和读写权限。",
);
const changed = t("Models changed. Refresh and try again.", "模型配置已更改，请刷新后重试。");
const cancelled = t("Cancelled.", "已取消。");
const duplicate = t("That model ID already exists.", "模型 ID 已存在，请更换。");

class ModelError extends Error {
  constructor(readonly label: Label) { super(label.en); }
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function localId(id: unknown): string {
  return text(id).replace(/^custom-local:/, "").trim();
}

function checkPublicFields(model: Model): void {
  const key = text(model.apiKey);
  if (!key) return;
  // A pasted key in the display metadata must not be sent back with a card or form.
  for (const value of [model.id, model.name, model.vendor, model.url]) {
    if (text(value) === key || (key.length >= 8 && text(value).includes(key))) throw new ModelError(unreadable);
  }
}

function checkDir(dir: string): void {
  const parent = dirname(dir);
  if (parent !== dir) checkDir(parent);
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  // macOS owns these aliases to /private; user-controlled descendants still need checking.
  if (process.platform === "darwin" && (dir === "/var" || dir === "/tmp")) return;
  if (stat && !stat.isDirectory()) throw new ModelError(unreadable);
}

function readText(dir: string): string | null {
  checkDir(resolve(dir));
  const path = join(dir, "models.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new ModelError(unreadable);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const file = fstatSync(fd);
    if (file.ino !== stat.ino || file.dev !== stat.dev || file.nlink !== 1) throw new ModelError(changed);
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

function load(dir: string) {
  const before = readText(dir);
  const root: unknown = before === null ? { models: [] } : JSON.parse(before);
  const data = record(root);
  const models = Array.isArray(root) ? root : data.models;
  if (!Array.isArray(models)) throw new ModelError(unreadable);
  const seen = new Set<string>();
  for (const model of models) {
    const id = localId(model?.id);
    if (!id || /[\r\n\0]/.test(id)) throw new ModelError(unreadable);
    if (seen.has(id)) throw new ModelError(t("Remove duplicate IDs from models.json.", "请先清理 models.json 中重复的模型 ID。"));
    checkPublicFields(model);
    seen.add(id);
  }
  // This CLI allowlist would hide official models. Never write it to either copy.
  delete data.availableModels;
  return { before, root, models: models as Model[] };
}

function serialize(root: unknown): string {
  return JSON.stringify(root, null, 2) + "\n";
}

function commit(dir: string, before: string | null, next: string | null): void {
  const file = join(dir, "models.json");
  checkDir(resolve(dir));
  if (next === before && (!next || process.platform === "win32" || !(lstatSync(file).mode & 0o077))) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The exclusive staging file doubles as a lock. Never hold it across a dialog.
  const temp = join(dir, ".models.json.baocode.tmp");
  const fd = openSync(temp, "wx", 0o600);
  let stage: { dev: number; ino: number } | undefined;
  const ownsStage = () => {
    const stat = lstatSync(temp, { throwIfNoEntry: false });
    return stage && stat?.isFile() && stat.nlink === 1 && stat.dev === stage.dev && stat.ino === stage.ino;
  };
  let renamed = false;
  try {
    try {
      stage = fstatSync(fd);
      if (next !== null) {
        writeFileSync(fd, next, "utf8");
        fsyncSync(fd);
      }
    } finally {
      closeSync(fd);
    }
    if (readText(dir) !== before || !ownsStage()) throw new ModelError(changed);
    if (next === null) unlinkSync(file);
    else {
      renameSync(temp, file);
      renamed = true;
    }
  } finally {
    if (!renamed && ownsStage()) unlinkSync(temp);
  }
}

export function syncCustomModels(sourceDir: string, targetDir: string): void {
  try {
    if (!relative(sourceDir, targetDir)) throw new ModelError(unreadable);
    const source = load(sourceDir);
    const target = load(targetDir);
    if (source.before !== null && target.before !== null) {
      const from = lstatSync(sourceDir);
      const to = lstatSync(targetDir);
      if (from.dev === to.dev && from.ino === to.ino) throw new ModelError(unreadable);
    }
    // The CLI expands ${ENV} in both fields after injecting the selected account's key.
    for (const model of source.models) {
      if ([model.url, model.apiKey].some((value) => /\$\{CODEBUDDY_API_KEY\}/i.test(text(value)))) {
        throw new ModelError(t("An account key cannot be used for BYOK.", "自定义模型不能引用账号密钥。"));
      }
    }
    commit(targetDir, target.before, source.models.length ? serialize(source.root) : null);
  } catch (error) {
    throw error instanceof ModelError ? error : new ModelError(unreadable);
  }
}

export function byokCard(configDir: string, inlineActions = true): PluginStatusCard {
  const title = t("Custom models", "自定义模型");
  const actions: PluginActionSpec[] = [{ id: "byok-add", label: add, style: "primary" }];
  try {
    const { models } = load(configDir);
    const rows = models.map((model) => {
      const id = text(model.id);
      const name = text(model.name);
      const rowActions: PluginActionSpec[] = [
        { id: `byok-edit:${id}`, label: inlineActions ? t("Edit", "编辑") : t(`Edit ${id}`, `编辑 ${id}`) },
        { id: `byok-remove:${id}`, label: inlineActions ? t("Delete", "删除") : t(`Delete ${id}`, `删除 ${id}`), style: "danger" },
      ];
      if (!inlineActions) actions.push(...rowActions);
      return {
        label: name || id,
        value: name && name !== id ? id : text(model.vendor) || contextText(model) || t("Custom", "自定义"),
        ...(model.disabled === true && { badge: { label: t("Disabled", "已停用"), tone: "neutral" as const } }),
        ...(inlineActions && { actions: rowActions }),
      };
    });
    return { id: "byok", title, rows, actions };
  } catch (error) {
    return {
      id: "byok", title, rows: [], actions: [],
      banner: { tone: "error", message: error instanceof ModelError ? error.label : unreadable },
    };
  }
}

function endpoint(raw: string): URL | null {
  if (!/^https?:\/\//i.test(raw) || /[\s\\?#@]|\$\{/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

function contextText(model: Model): string {
  const context = record(model.contextWindow);
  const lengths = context.supportedLengths;
  const cap = model.maxInputTokens ?? context.defaultLength ?? model.maxAllowedSize;
  const sizes = Array.isArray(lengths) && lengths.length ? lengths : [cap];
  return sizes.filter((n) => Number.isSafeInteger(n) && n > 0)
    .map((n) => n % 1_000_000 === 0 ? `${n / 1_000_000}M` : n % 1000 === 0 ? `${n / 1000}K` : n).join(", ");
}

function modelFields(model?: Model): Field[] {
  const url = text(model?.url);
  const canReuse = Boolean(endpoint(url) && text(model?.apiKey));
  const reasoning = record(model?.reasoning);
  const enabled = Array.isArray(reasoning.supportedEfforts) ? reasoning.supportedEfforts : model ? [] : efforts;
  return [
    { key: "id", type: "string", label: t("Model ID", "模型 ID"), required: true, defaultValue: text(model?.id) },
    {
      key: "url", type: "string", label: t("Endpoint URL", "接口地址"), required: true,
      description: t("HTTPS base URL or full endpoint. Use HTTP only for localhost.", "填写 HTTPS 基础地址或完整接口，仅本机支持 HTTP。"),
      defaultValue: endpoint(url) ? url : "",
    },
    {
      key: "apiKey", type: "string", label: t("API key", "API 密钥"), secret: true, required: !canReuse,
      ...(canReuse && { description: t("Leave blank only if the endpoint is unchanged.", "仅在接口地址不变时可留空沿用原密钥。") }),
    },
    { key: "name", type: "string", label: t("Display name", "展示名称"), defaultValue: text(model?.name), placeholder: t("Model ID", "默认使用模型 ID") },
    { key: "vendor", type: "string", label: t("Vendor", "供应商"), defaultValue: text(model?.vendor), placeholder: t("Endpoint host", "默认使用接口域名") },
    {
      key: "contextWindow", type: "string", label: t("Context limit or tiers", "上下文上限或档位"),
      description: t("Enter one limit or comma-separated tiers, e.g. 128K, 256K, 1M.", "填一个上限，或用逗号分隔多档，如 128K, 256K, 1M。"),
      defaultValue: model ? contextText(model) : "",
    },
    {
      key: "maxOutputTokens", type: "number", label: t("Maximum output tokens", "最大输出 token"), min: 1, integer: true,
      ...(typeof model?.maxOutputTokens === "number" && { defaultValue: model.maxOutputTokens }),
    },
    { key: "supportsToolCall", type: "boolean", label: t("Tool calls", "工具调用"), defaultValue: model?.supportsToolCall !== false },
    { key: "supportsImages", type: "boolean", label: t("Image input", "图片输入"), defaultValue: model?.supportsImages !== false },
    {
      key: "supportsReasoning", type: "boolean", label: t("Reasoning", "深度思考"), defaultValue: model?.supportsReasoning !== false,
      description: t("Off clears the effort settings below.", "关闭后清除下方思考档位设置。"),
    },
    ...efforts.map((effort): Field => ({
      key: `effort_${effort}`, type: "boolean", label: t(`Effort: ${effort}`, `思考档位：${effort}`), defaultValue: enabled.includes(effort),
    })),
    {
      key: "defaultEffort", type: "enum", label: t("Default effort", "默认思考档位"),
      options: [{ value: "default", label: t("Automatic", "自动") }, ...efforts.map((value) => ({ value, label: t(value, value) }))],
      defaultValue: efforts.includes(text(reasoning.defaultEffort)) ? text(reasoning.defaultEffort) : "default",
    },
  ];
}

function parseContext(value: string): number[] {
  if (!value) return [];
  const lengths = value.split(/[,，;；/\s]+/).map((part) => {
    const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(part);
    const unit = match?.[2]?.toLowerCase();
    const n = Number(match?.[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1);
    if (!Number.isSafeInteger(n) || n <= 0) throw new ModelError(t(
      "Use positive context sizes such as 128K, 256K, 1M.", "上下文大小请填写正整数或 128K, 256K, 1M 这样的档位。",
    ));
    return n;
  });
  return [...new Set(lengths)].sort((a, b) => a - b);
}

function requireEndpoint(value: string): URL {
  const url = endpoint(value);
  if (!url) throw new ModelError(t(
    "Use HTTPS or local HTTP without credentials, query or fragment.",
    "请用 HTTPS 或本机 HTTP 地址，去掉用户凭据、查询参数和片段。",
  ));
  return url;
}

function checkId(id: string, otherIds: Set<string>): void {
  if (!localId(id) || /[\s,，;；\0]/.test(id)) throw new ModelError(t("Enter one model ID.", "请填写一个模型 ID。"));
  if (otherIds.has(localId(id))) throw new ModelError(duplicate);
}

function updateModel(model: Model | undefined, values: Values, otherIds: Set<string>): Model {
  const id = text(values.id);
  checkId(id, otherIds);
  const url = requireEndpoint(text(values.url));
  const sameEndpoint = url.href === endpoint(text(model?.url))?.href;
  const key = text(values.apiKey);
  if (!key && (!sameEndpoint || !text(model?.apiKey))) throw new ModelError(t(
    "Enter a key for this endpoint. Changing the endpoint requires a new key.", "请填写密钥，更换接口地址时必须重新输入。",
  ));
  if (/[\r\n\0]|\$\{/.test(key)) throw new ModelError(t("Enter the API key directly.", "请直接填写密钥。"));
  if (!sameEndpoint) {
    if (model && Object.keys(model).some((name) => /headers?$|^(?:authorization|auth|accessToken|authToken)$/i.test(name))) {
      throw new ModelError(t(
        "This model has custom credentials or headers. Add a separate model for the new endpoint.",
        "该模型含自定义认证信息或请求头，请为新接口单独添加模型。",
      ));
    }
    const path = url.pathname.replace(/\/+$/, "");
    if (!path) url.pathname = "/v1/chat/completions";
    else if (/\/v\d+$/.test(path)) url.pathname = `${path}/chat/completions`;
    else if (path.endsWith("/chat/completions")) url.pathname = path;
  }
  const next: Model = {
    ...model,
    id, url: url.href, apiKey: key || model?.apiKey,
    name: text(values.name) || id, vendor: text(values.vendor) || url.hostname,
    supportsToolCall: values.supportsToolCall === true,
    supportsImages: values.supportsImages === true,
    supportsReasoning: values.supportsReasoning === true,
  };
  const context = text(values.contextWindow);
  if (!model || context !== contextText(model)) {
    const sizes = parseContext(context);
    const window = { ...record(model?.contextWindow) };
    if (sizes.length) next.maxInputTokens = sizes.at(-1);
    else delete next.maxInputTokens;
    delete next.maxAllowedSize;
    if (sizes.length > 1) window.supportedLengths = sizes;
    else delete window.supportedLengths;
    if (!sizes.includes(Number(window.defaultLength))) delete window.defaultLength;
    if (Object.keys(window).length) next.contextWindow = window;
    else delete next.contextWindow;
  }
  const output = values.maxOutputTokens;
  if (output == null || output === "") delete next.maxOutputTokens;
  else if (!Number.isSafeInteger(output) || Number(output) <= 0) {
    throw new ModelError(t("Maximum output must be a positive integer.", "最大输出请填写正整数。"));
  } else next.maxOutputTokens = output;

  checkPublicFields(next);
  const reasoning = { ...record(model?.reasoning) };
  const selected = next.supportsReasoning ? efforts.filter((effort) => values[`effort_${effort}`] === true) : [];
  const preferred = next.supportsReasoning && values.defaultEffort !== "default" ? text(values.defaultEffort) : "";
  // Editing another field should not drop future CLI effort names or reorder an existing list.
  const previous = Array.isArray(reasoning.supportedEfforts) ? reasoning.supportedEfforts : [];
  const priorDefault = text(reasoning.defaultEffort);
  if (model && next.supportsReasoning && preferred === (efforts.includes(priorDefault) ? priorDefault : "") &&
      efforts.every((level) => selected.includes(level) === previous.includes(level))) return next;
  if (preferred && !selected.includes(preferred)) throw new ModelError(t(
    "Enable the default effort or select Automatic.", "请勾选默认思考档位，或将默认档位设为自动。",
  ));
  if (selected.length) reasoning.supportedEfforts = selected;
  else delete reasoning.supportedEfforts;
  if (preferred) reasoning.defaultEffort = preferred;
  else delete reasoning.defaultEffort;
  if (Object.keys(reasoning).length) next.reasoning = reasoning;
  else delete next.reasoning;
  return next;
}

async function promptModel(host: Host, model: Model | undefined, otherIds: Set<string>, signal: AbortSignal): Promise<Values> {
  const title = model ? t(`Edit ${model.id}`, `编辑 ${model.id}`) : add;
  const fields = modelFields(model);
  const values: Values = {};
  for (const field of fields) if (field.defaultValue !== undefined) values[field.key] = field.defaultValue;
  if (host.promptForm) {
    const answers = await host.promptForm({ title, message: storage, fields, confirmLabel: save, cancelLabel: cancel });
    if (!answers || signal.aborted) throw new ModelError(cancelled);
    return { ...values, ...answers };
  }

  // Keep creation to three prompts. Edit lets older hosts change just the selected fields.
  const ask = async (heading: Label, message: Label, last: boolean, secret = false) => {
    const answer = await host.promptInput({
      title: heading, message, secret, cancelLabel: cancel, confirmLabel: last ? save : t("Continue", "继续"),
    });
    if (answer == null || signal.aborted) throw new ModelError(cancelled);
    return answer.trim();
  };
  let prompts = fields.filter((field) => field.required);
  if (model) {
    const menu = fields.filter((field) => !field.key.startsWith("effort_"));
    menu.push({
      key: "efforts", type: "string", label: t("Effort levels", "思考档位"),
      description: t(`Separate with commas: ${efforts.join(", ")}`, `用逗号分隔：${efforts.join(", ")}`),
      defaultValue: efforts.filter((level) => values[`effort_${level}`]).join(", "),
    });
    const list = (locale: "en" | "zh") => menu.map((field, i) => `${i + 1}. ${field.label[locale]}`).join("\n");
    const choice = await ask(title, t(
      `Which fields? Enter numbers separated by commas.\n${list("en")}`,
      `输入要修改的编号，可用逗号分隔。\n${list("zh")}`,
    ), false);
    const selected = choice.split(/[,，\s]+/).map(Number);
    if (selected.some((i) => !Number.isInteger(i) || i < 1 || i > menu.length)) {
      throw new ModelError(t("Choose a listed field number.", "请选择列表中的编号。"));
    }
    prompts = menu.filter((_, i) => selected.includes(i + 1));
    if (prompts.some((f) => f.key === "url") && !prompts.some((f) => f.secret)) prompts.push(fields.find((f) => f.secret)!);
  }
  for (const field of prompts) {
    const hint = (locale: "en" | "zh") => {
      if (field.secret) return [storage[locale], field.description?.[locale]].filter(Boolean).join("\n");
      if (field.key === "id" && !model) return t("Edit the model after adding it to adjust limits and capabilities.", "添加后可点编辑，调整展示名称、上下文和能力开关。")[locale];
      const instructions = field.type === "boolean" ? t("1: on, 0: off", "1 开启，0 关闭")
        : field.options ? t("default for automatic", "default 表示自动") : field.description;
      return [instructions?.[locale], field.options?.map((opt) => opt.value).join(", "),
        field.defaultValue !== undefined && field.defaultValue !== "" ? `${locale === "zh" ? "当前" : "Current"}: ${field.defaultValue}` : null,
      ].filter(Boolean).join("\n") || title[locale];
    };
    const input = await ask(field.label, t(hint("en"), hint("zh")), field === prompts.at(-1), field.secret);
    if (field.key === "id") checkId(input, otherIds);
    if (field.key === "url") requireEndpoint(input);
    if (field.type === "boolean") {
      if (!/^[01]$/.test(input)) throw new ModelError(t("Enter 1 or 0.", "请输入 1 或 0。"));
      values[field.key] = input === "1";
    } else if (field.key === "efforts") {
      const selected = input ? input.toLowerCase().split(/[,，\s]+/) : [];
      if (selected.some((level) => !efforts.includes(level))) throw new ModelError(t("Unknown effort level.", "思考档位无效。"));
      for (const level of efforts) values[`effort_${level}`] = selected.includes(level);
    } else values[field.key] = field.type === "number" && input ? Number(input) : input;
  }
  return values;
}

export async function runByokAction(
  ctx: KernelHostContext, configDir: string, actionId: string, signal: AbortSignal,
): Promise<PluginActionResult> {
  try {
    if (signal.aborted) throw new ModelError(cancelled);
    const host: Host = ctx;
    if (!host.promptForm && !host.promptInput) throw new ModelError(t("Update BaoCode to manage models.", "请更新 BaoCode 后管理模型。"));
    const { root, models, before } = load(configDir);
    const match = /^byok-(edit|remove):(.+)$/.exec(actionId);
    const current = match ? models.find((m) => text(m.id) === match[2]) : undefined;
    if (actionId !== "byok-add" && !current) throw new ModelError(changed);
    const removing = match?.[1] === "remove";
    if (current && removing) {
      const id = text(current.id);
      const title = t(`Delete ${id}?`, `删除 ${id}？`);
      const message = t(
        "This removes the model and its key from the local CLI and every account copy. Type its ID to confirm.",
        "将从本机 CLI 和所有账号副本中删除该模型及其密钥。输入模型 ID 确认。",
      );
      const opts = { title, message, confirmLabel: t("Delete", "删除"), cancelLabel: cancel };
      const confirmation = host.promptForm
        ? (await host.promptForm({ ...opts, fields: [{ key: "id", label: t("Model ID", "模型 ID"), type: "string", required: true }] }))?.id
        : await host.promptInput(opts);
      if (text(confirmation) !== id) throw new ModelError(cancelled);
      models.splice(models.indexOf(current), 1);
    } else {
      const otherIds = new Set(models.filter((m) => m !== current).map((m) => localId(m.id)));
      const values = await promptModel(host, current, otherIds, signal);
      const next = updateModel(current, values, otherIds);
      if (current) models[models.indexOf(current)] = next;
      else models.push(next);
    }
    if (signal.aborted) throw new ModelError(cancelled);
    commit(configDir, before, serialize(root));
    return {
      ok: true, refreshModels: true, refreshStatus: true,
      message: removing ? t("Model deleted.", "已删除模型。") : t("Model saved.", "已保存模型。"),
    };
  } catch (error) {
    return { ok: false, message: signal.aborted ? cancelled : error instanceof ModelError ? error.label : unreadable };
  }
}
