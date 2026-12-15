import { test } from "node:test";
import assert from "node:assert/strict";
import {
  conservativePrice,
  lookupModelPrice,
  modelIdCandidates,
  priceTokenUsage,
} from "../pricing.js";
import { ANTHROPIC_MODEL_PRICING } from "../anthropic.js";
import { OPENAI_MODEL_PRICING } from "../openai.js";
import { GEMINI_MODEL_PRICING, GeminiProvider } from "../gemini.js";
import { OPENROUTER_MODEL_PRICING, OpenRouterProvider } from "../openrouter.js";
import { MINIMAX_MODEL_PRICING, MiniMaxProvider } from "../minimax.js";
import { PROVIDER_CATALOG, RUNTIME_PROVIDER_NAMES } from "../catalog.js";
import type { ModelPriceTable } from "../pricing.js";
import type { ProviderName } from "../types.js";

test("modelIdCandidates strips snapshot, bracket, @ and models/ decorations", () => {
  assert.deepEqual(modelIdCandidates("gpt-4o-mini-2024-07-18"), [
    "gpt-4o-mini-2024-07-18",
    "gpt-4o-mini",
  ]);
  assert.ok(modelIdCandidates("claude-haiku-4-5-20251001").includes("claude-haiku-4-5"));
  assert.ok(modelIdCandidates("claude-opus-4-7[1m]").includes("claude-opus-4-7"));
  assert.ok(modelIdCandidates("claude-opus-4-5@20251101").includes("claude-opus-4-5"));
  assert.ok(modelIdCandidates("models/gemini-2.5-flash").includes("gemini-2.5-flash"));
  // Version-like suffixes that are not dates are left alone.
  assert.deepEqual(modelIdCandidates("qwen2.5-coder:32b"), ["qwen2.5-coder:32b"]);
});

test("lookupModelPrice tries each model in order and honours exactOnly", () => {
  const table: ModelPriceTable = { "gpt-4o": { input: 2.5, output: 10 } };
  assert.equal(lookupModelPrice(table, ["unknown", "gpt-4o-2024-08-06"])?.input, 2.5);
  assert.equal(lookupModelPrice(table, [undefined, "", "GPT-4O"])?.input, 2.5);
  assert.equal(
    lookupModelPrice(table, ["gpt-4o-2024-05-13"], { exactOnly: new Set(["gpt-4o-2024-05-13"]) }),
    undefined,
  );
});

test("conservativePrice takes each table's highest input and output rate independently", () => {
  const table: ModelPriceTable = {
    cheapIn: { input: 1, output: 40 },
    dearIn: { input: 9, output: 3 },
  };
  assert.deepEqual(conservativePrice(table), { input: 9, output: 40 });
  assert.deepEqual(conservativePrice(table, { more: { input: 12, output: 1 } }), {
    input: 12,
    output: 40,
  });
  assert.deepEqual(conservativePrice({}), { input: 0, output: 0 });
});

test("priceTokenUsage marks unpriced models costUnknown with a conservative estimate", () => {
  const table: ModelPriceTable = { known: { input: 1, output: 2 }, dear: { input: 4, output: 1 } };
  assert.deepEqual(priceTokenUsage(table, ["known"], 1_000_000, 1_000_000), {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    costUsd: 3,
  });
  // Unpriced: input at the dearest input rate (4), output at the dearest output rate (2).
  assert.deepEqual(priceTokenUsage(table, ["mystery"], 1_000_000, 1_000_000), {
    promptTokens: 1_000_000,
    completionTokens: 1_000_000,
    costUsd: 6,
    costUnknown: true,
  });
});

/**
 * Every hosted catalog default must be priced, so a Worker on a default route
 * never fails closed on costUnknown. Local and test providers are unmetered by
 * design (see ollama.ts and stub.ts) and report costUsd 0 without costUnknown.
 */
const PRICE_TABLES: Partial<Record<ProviderName, ModelPriceTable>> = {
  anthropic: ANTHROPIC_MODEL_PRICING,
  openai: OPENAI_MODEL_PRICING,
  openrouter: OPENROUTER_MODEL_PRICING,
  minimax: MINIMAX_MODEL_PRICING,
  gemini: GEMINI_MODEL_PRICING,
};
const INTENTIONALLY_UNMETERED: ReadonlySet<ProviderName> = new Set(["ollama", "stub"]);

test("every catalog default model is priced or its provider is intentionally unmetered", () => {
  for (const name of RUNTIME_PROVIDER_NAMES) {
    const entry = PROVIDER_CATALOG[name];
    if (INTENTIONALLY_UNMETERED.has(name)) {
      assert.notEqual(entry.locality, "hosted", `${name} is hosted but treated as unmetered`);
      continue;
    }
    const table = PRICE_TABLES[name];
    assert.ok(table, `${name} has no price table`);
    for (const [preset, model] of Object.entries(entry.defaultModels)) {
      assert.ok(
        lookupModelPrice(table, [model]),
        `${name} default model for ${preset} (${model}) has no price`,
      );
    }
  }
});

function jsonFetch(body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
}

function sseFetch(payloads: unknown[]): typeof fetch {
  return (async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of payloads) controller.enqueue(enc.encode(`data: ${JSON.stringify(p)}\n\n`));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}

const CALL = {
  workspaceId: "ws-1",
  routeKey: "agent.summary",
  messages: [{ role: "user" as const, content: "x" }],
};

function completion(model: string) {
  return {
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 1000 },
  };
}

test("OpenAI-compatible providers price the requested model when the response reports another id", async () => {
  const gemini = new GeminiProvider({
    apiKeyResolver: async () => "k",
    fetchFn: jsonFetch(completion("models/gemini-2.5-flash-001")),
  });
  const g = await gemini.call({ ...CALL, model: "gemini-2.5-flash" });
  assert.ok(g.usage.costUsd > 0);
  assert.equal(g.usage.costUnknown, undefined);

  const openrouter = new OpenRouterProvider({
    apiKeyResolver: async () => "k",
    fetchFn: jsonFetch(completion("anthropic/claude-4.5-haiku-20251001")),
  });
  const o = await openrouter.call({ ...CALL, model: "anthropic/claude-haiku-4-5" });
  assert.ok(o.usage.costUsd > 0);

  const minimax = new MiniMaxProvider({
    apiKeyResolver: async () => "k",
    fetchFn: jsonFetch(completion("abab6.5-chat")),
  });
  const m = await minimax.call({ ...CALL, model: "abab6.5-chat" });
  assert.ok(m.usage.costUsd > 0);
});

test("OpenAI-compatible providers report costUnknown for unpriced models (call and stream)", async () => {
  const providers = [
    (fetchFn: typeof fetch) => new GeminiProvider({ apiKeyResolver: async () => "k", fetchFn }),
    (fetchFn: typeof fetch) => new OpenRouterProvider({ apiKeyResolver: async () => "k", fetchFn }),
    (fetchFn: typeof fetch) => new MiniMaxProvider({ apiKeyResolver: async () => "k", fetchFn }),
  ];
  for (const make of providers) {
    const result = await make(jsonFetch(completion("future-model"))).call({
      ...CALL,
      model: "future-model",
    });
    assert.ok(result.usage.costUsd > 0, `${result.providerName} estimates unpriced cost`);
    assert.equal(result.usage.costUnknown, true, `${result.providerName} call`);

    let doneUsage: { costUnknown?: boolean } | undefined;
    const stream = make(
      sseFetch([
        {
          model: "future-model",
          choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 6 },
        },
      ]),
    ).stream({ ...CALL, model: "future-model" });
    for await (const chunk of stream) if (chunk.done) doneUsage = chunk.usage;
    assert.equal(doneUsage?.costUnknown, true, `${result.providerName} stream`);
  }
});

test("OpenRouter yields usage it already received when the stream reports an error", async () => {
  const provider = new OpenRouterProvider({
    apiKeyResolver: async () => "k",
    fetchFn: sseFetch([
      {
        model: "openai/gpt-4o",
        choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      },
      { error: { message: "upstream died" } },
    ]),
  });
  const chunks = [];
  for await (const chunk of provider.stream({ ...CALL, model: "openai/gpt-4o" })) {
    chunks.push(chunk);
  }
  const last = chunks.at(-1);
  assert.match(last?.error ?? "", /upstream died/);
  assert.equal(last?.usage?.promptTokens, 100);
  assert.ok((last?.usage?.costUsd ?? 0) > 0);
});

test("fetch-based providers label a signal abort during the request as aborted", async () => {
  const ctrl = new AbortController();
  ctrl.abort();
  const fetchFn = (async () => {
    throw new DOMException("This operation was aborted", "AbortError");
  }) as unknown as typeof fetch;
  const providers = [
    new GeminiProvider({ apiKeyResolver: async () => "k", fetchFn }),
    new OpenRouterProvider({ apiKeyResolver: async () => "k", fetchFn }),
    new MiniMaxProvider({ apiKeyResolver: async () => "k", fetchFn }),
  ];
  for (const provider of providers) {
    const errors: string[] = [];
    for await (const chunk of provider.stream({ ...CALL, model: "x", signal: ctrl.signal })) {
      if (chunk.error) errors.push(chunk.error);
    }
    assert.deepEqual(errors, ["aborted"], provider.name);
  }
});
