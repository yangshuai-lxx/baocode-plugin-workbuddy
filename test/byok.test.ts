import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { KernelHostContext } from "@baocode/kernel-sdk";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byokCard, runByokAction, syncCustomModels } from "../src/byok.ts";
import { readCustomModels } from "../src/runtime.ts";

let root: string, source: string, file: string, target: string, copy: string;
const model = { id: "vendor/model:small", url: "https://example.test/v1/chat/completions", apiKey: "fixture-only" };
const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));
const read = (path = file) => JSON.parse(readFileSync(path, "utf8"));
const act = (action: string, values: unknown, signal = new AbortController().signal) => runByokAction({
  promptForm: async () => values,
} as unknown as KernelHostContext, source, action, signal);
const edit = `byok-edit:${model.id}`;
const remove = `byok-remove:${model.id}`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "wb-byok-")));
  source = join(root, "source");
  target = join(root, "profile");
  mkdirSync(source);
  mkdirSync(target);
  file = join(source, "models.json");
  copy = join(target, "models.json");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("BYOK forms", () => {
  test("adds all capabilities with optional context tiers and populates the runtime catalog", async () => {
    const result = await act("byok-add", {
      ...model, name: "My model", url: "https://example.test/v1/", vendor: "Vendor",
      contextWindow: "1M, 128k，256K, 256000", maxOutputTokens: 8192, defaultEffort: "xhigh", supportsImages: false,
    });
    expect(result).toMatchObject({ ok: true, refreshModels: true, refreshStatus: true });
    const levels = ["minimal", "low", "medium", "high", "xhigh", "max"];
    expect(read()).toEqual({ models: [{
      ...model, name: "My model", vendor: "Vendor", maxInputTokens: 1_000_000, maxOutputTokens: 8192,
      contextWindow: { supportedLengths: [128_000, 256_000, 1_000_000] },
      supportsToolCall: true, supportsImages: false, supportsReasoning: true,
      reasoning: { supportedEfforts: levels, defaultEffort: "xhigh" },
    }] });
    expect(readCustomModels(source)[0]).toMatchObject({
      id: `custom-local:${model.id}`, label: "My model", contextWindow: 1_000_000,
      supportedEfforts: levels, defaultEffort: "xhigh", maxOutputTokens: 8192,
    });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(result)).not.toContain(model.apiKey);
    const rows = byokCard(source).rows;
    expect(rows).toMatchObject([{ label: "My model", value: model.id, actions: [{ id: edit }, { id: remove }] }]);
    expect(byokCard(source, false).actions?.map((a) => a.id)).toEqual(["byok-add", edit, remove]);
  });

  test("never sends the saved key to the host and keeps unknown metadata when editing", async () => {
    const other = { id: "one", disabled: true, extension: { value: 5 } };
    write({ availableModels: [model.id], metadata: { foo: 7 }, models: [other, {
      ...model, vendor: "Vendor", extension: ["a"], maxOutputTokens: 8192, maxInputTokens: 256000,
      contextWindow: { supportedLengths: [128000, 256000], defaultLength: 128000, extra: 1 },
      reasoning: { supportedEfforts: ["low", "medium"], defaultEffort: "low", extra: 2 },
    }] });
    let form: any;
    const result = await runByokAction({
      promptForm: async (input: unknown) => {
        form = input;
        return { name: "Updated", apiKey: "", contextWindow: "200K", supportsReasoning: false, maxOutputTokens: "" };
      },
    } as unknown as KernelHostContext, source, edit, new AbortController().signal);
    expect(result.ok).toBe(true);
    expect(JSON.stringify([form, result, byokCard(source)])).not.toContain(model.apiKey);
    expect(form.message.zh).toContain("明文");
    const field = (key: string) => form.fields.find((f: { key: string }) => f.key === key);
    expect(field("apiKey")).toMatchObject({ secret: true, required: false });
    expect(field("apiKey").defaultValue).toBeUndefined();
    expect(field("contextWindow").defaultValue).toBe("128K, 256K");
    expect(field("effort_high").defaultValue).toBe(false);
    const doc = read();
    expect(doc.availableModels).toBeUndefined();
    expect(doc.metadata).toEqual({ foo: 7 });
    expect(doc.models[0]).toEqual(other);
    expect(doc.models[1]).toMatchObject({ ...model, extension: ["a"], name: "Updated", maxInputTokens: 200000 });
    expect(doc.models[1].reasoning).toEqual({ extra: 2 });
    expect(doc.models[1].contextWindow).toEqual({ extra: 1 });
    expect(doc.models[1].maxOutputTokens).toBeUndefined();
  });

  test("preserves unedited CLI extensions and refuses to forward existing headers to a different endpoint", async () => {
    const existing = {
      ...model, customHeaders: { Authorization: "test-only" },
      reasoning: { supportedEfforts: ["future", "low"], defaultEffort: "future" },
      maxInputTokens: 512000, contextWindow: { supportedLengths: [128000, 256000] },
    };
    write([existing]);
    expect((await act(edit, { name: "Updated" })).ok).toBe(true);
    expect(read()[0]).toMatchObject({ ...existing, name: "Updated" });
    expect((await act(edit, { url: "https://new.test/v1", apiKey: "replacement" })).ok).toBe(false);
    expect(read()[0].url).toBe(model.url);
  });

  test("credentials pasted in public metadata or a prompt failure cannot escape to the status panel or error message", async () => {
    write([{ ...model, name: model.apiKey }]);
    expect(JSON.stringify(byokCard(source))).not.toContain(model.apiKey);
    expect((await act(edit, {})).ok).toBe(false);
    write([model]);
    const error = await runByokAction({
      promptForm: async () => { throw new Error(model.apiKey); },
    } as unknown as KernelHostContext, source, edit, new AbortController().signal);
    expect(error.ok).toBe(false);
    expect(JSON.stringify(error)).not.toContain(model.apiKey);
    expect((await act(edit, { name: model.apiKey })).ok).toBe(false);
    expect(read()).toEqual([model]);
  });

  test("changed host, port or path always needs a separately supplied key", async () => {
    write([model]);
    for (const url of ["https://new.test/v1", "https://example.test:8888/v1", "https://example.test/v2"]) {
      expect((await act(edit, { url })).ok).toBe(false);
      expect(read()).toEqual([model]);
    }
    expect((await act(edit, { url: "http://127.0.0.1:8080", apiKey: "replacement" })).ok).toBe(true);
    expect(read()[0]).toMatchObject({ url: "http://127.0.0.1:8080/v1/chat/completions", apiKey: "replacement" });
    expect(readFileSync(file, "utf8")).not.toContain(model.apiKey);
  });

  test("rejects credentials in URLs, insecure endpoints, placeholders, malformed limits and inconsistent effort choices", async () => {
    for (const patch of [
      { url: "https://u:pass@example.test" }, { url: "https://example.test/v1?key=unsafe" },
      { url: "https://example.test/v1#secret" }, { url: "http://example.test/v1" }, { url: "file:///tmp" },
      { apiKey: "${CODEBUDDY_API_KEY}" }, { apiKey: "" }, { id: "custom-local:" },
      { contextWindow: "128K, bad" }, { contextWindow: "0" }, { maxOutputTokens: 3.5 },
      { defaultEffort: "low", effort_low: false }, { defaultEffort: "invalid" },
    ]) {
      const result = await act("byok-add", { ...model, ...patch });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(model.apiKey);
      expect(existsSync(file)).toBe(false);
    }
  });

  test("supports array format, normalizes duplicate IDs and confirms deletion against the current model", async () => {
    write([model]);
    expect((await act("byok-add", { ...model, id: `custom-local:${model.id}` })).ok).toBe(false);
    expect((await act("byok-add", { ...model, id: "second" })).ok).toBe(true);
    expect((await act(edit, { id: "second" })).ok).toBe(false);
    expect((await act(remove, { id: "second" })).ok).toBe(false);
    expect((await act(remove, null)).ok).toBe(false);
    expect(read()[0]).toEqual(model);
    expect((await act(remove, { id: model.id })).ok).toBe(true);
    expect(read().map((m: { id: string }) => m.id)).toEqual(["second"]);
    expect((await act(remove, { id: model.id })).ok).toBe(false);
  });

  test("the installed promptInput path can add, edit selectively, rotate keys, cancel and delete", async () => {
    const prompts: { secret?: boolean }[] = [];
    const legacy = (action: string, ...answers: (string | null)[]) => runByokAction({
      promptInput: async (opts: { secret?: boolean }) => { prompts.push(opts); return answers.shift() ?? null; },
    } as KernelHostContext, source, action, new AbortController().signal);
    expect((await legacy("byok-add", model.id, model.url, model.apiKey)).ok).toBe(true);
    expect(prompts.map((p) => p.secret)).toEqual([false, false, true]);
    expect((await legacy(edit, "4,5,6,7,8,9,11,12", "Name", "Vendor", "64k 128K", "4096", "0", "1", "low", "low,high")).ok).toBe(true);
    expect(read().models[0]).toMatchObject({
      name: "Name", vendor: "Vendor", maxInputTokens: 128000, maxOutputTokens: 4096,
      supportsToolCall: false, supportsImages: true, reasoning: { defaultEffort: "low", supportedEfforts: ["low", "high"] },
    });
    expect((await legacy(edit, "2", "https://new.test/v1", null)).ok).toBe(false);
    expect(read().models[0].url).toBe(model.url);
    expect((await legacy(edit, "2", "https://new.test/v1", "replacement")).ok).toBe(true);
    expect(read().models[0].apiKey).toBe("replacement");
    expect((await legacy(remove, model.id)).ok).toBe(true);
    expect(read().models).toEqual([]);
    expect(JSON.stringify(prompts)).not.toContain(model.apiKey);
    expect(JSON.stringify(prompts)).not.toContain("replacement");
  });
});

describe("BYOK file isolation", () => {
  test("sync strips the allowlist without modifying the original, then removes stale copies only", () => {
    const doc = { models: [model], availableModels: [model.id], other: 1 };
    write(doc);
    writeFileSync(join(target, "unrelated"), "unrelated");
    syncCustomModels(source, target);
    expect(read()).toEqual(doc);
    expect(read(copy)).toEqual({ models: [model], other: 1 });
    if (process.platform !== "win32") expect(statSync(copy).mode & 0o777).toBe(0o600);
    write([model]);
    syncCustomModels(source, target);
    expect(read(copy)).toEqual([model]);
    write([]);
    syncCustomModels(source, target);
    expect(existsSync(copy)).toBe(false);
    writeFileSync(copy, JSON.stringify([model]));
    rmSync(file);
    syncCustomModels(source, target);
    expect(readdirSync(target)).toEqual(["unrelated"]);
    expect(() => syncCustomModels(source, source)).toThrow();
  });

  test("corrupt and ambiguous documents never get replaced or forwarded to the CLI", async () => {
    for (const invalid of ["not-json", "null", "{}", '{"models":1}', "[null]", JSON.stringify([model, model])]) {
      writeFileSync(file, invalid);
      expect(byokCard(source).banner?.tone).toBe("error");
      expect((await act("byok-add", model)).ok).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(invalid);
      expect(() => syncCustomModels(source, target)).toThrow();
      expect(existsSync(copy)).toBe(false);
    }
    for (const key of ["apiKey", "url"]) {
      write([{ ...model, [key]: "${codebuddy_api_key}" }]);
      expect(() => syncCustomModels(source, target)).toThrow();
      expect(existsSync(copy)).toBe(false);
    }
  });

  test("cancellation, an aborted dialog and concurrent writes leave no stale changes", async () => {
    expect((await act("byok-add", null)).ok).toBe(false);
    expect(readdirSync(source)).toEqual([]);
    write([model]);
    const controller = new AbortController();
    const pending = act(edit, { name: "Stale" }, controller.signal);
    controller.abort();
    expect((await pending).ok).toBe(false);
    expect(read()).toEqual([model]);
    const results = await Promise.all([act(edit, { name: "First" }), act(edit, { name: "Second" })]);
    expect(results.map((r) => r.ok)).toEqual([true, false]);
    expect(read()[0].name).toBe("First");
    expect(readdirSync(source)).toEqual(["models.json"]);
  });

  test("refuses hard links, linked directories and an existing staging file", async () => {
    const outside = join(root, "outside");
    writeFileSync(outside, JSON.stringify([model]));
    linkSync(outside, file);
    expect((await act(edit, { name: "Unsafe" })).ok).toBe(false);
    expect(() => syncCustomModels(source, target)).toThrow();
    rmSync(file);
    write([model]);
    const junction = join(root, "link");
    symlinkSync(target, junction, process.platform === "win32" ? "junction" : "dir");
    expect(() => syncCustomModels(source, junction)).toThrow();
    expect(existsSync(copy)).toBe(false);
    linkSync(outside, copy);
    expect(() => syncCustomModels(source, target)).toThrow();
    const temp = join(source, ".models.json.baocode.tmp");
    writeFileSync(temp, "busy");
    expect((await act(edit, { name: "Unsafe" })).ok).toBe(false);
    expect(readFileSync(temp, "utf8")).toBe("busy");
    expect(read(outside)).toEqual([model]);
    expect(read()).toEqual([model]);
  });
});
