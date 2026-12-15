import type { ProviderUsage } from "./types.js";

/** USD per 1M tokens for uncached input and output. */
export interface ModelPrice {
  input: number;
  output: number;
}

export type ModelPriceTable = Readonly<Record<string, ModelPrice>>;

export interface PriceLookupOptions {
  /**
   * Model ids that must only match exactly. Use for dated snapshots whose
   * price differs from the alias they would normalize to, so they fail closed
   * as unpriced instead of borrowing the alias price.
   */
  exactOnly?: ReadonlySet<string>;
}

// `-2024-08-06` / `-20250514` style snapshot suffixes.
const SNAPSHOT_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;
// `[1m]` style context-window variants.
const BRACKET_SUFFIX = /\[[^\]]*\]$/;
// Vertex-style `@20250514` snapshot suffixes.
const AT_SUFFIX = /@[^@/]+$/;

/**
 * Candidate table keys for a model id, most specific first: the id itself,
 * then the id with a `models/` prefix, `[..]` variant, `@snapshot` or
 * `-YYYY-MM-DD` / `-YYYYMMDD` snapshot suffix removed.
 */
export function modelIdCandidates(model: string): string[] {
  const out: string[] = [];
  const push = (value: string): void => {
    if (value.length > 0 && !out.includes(value)) out.push(value);
  };
  const trimmed = model.trim();
  push(trimmed);
  let base = trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
  push(base);
  base = base.replace(AT_SUFFIX, "");
  push(base);
  const withoutSnapshot = base.replace(SNAPSHOT_SUFFIX, "");
  push(withoutSnapshot);
  const withoutBracket = base.replace(BRACKET_SUFFIX, "");
  push(withoutBracket);
  push(withoutBracket.replace(SNAPSHOT_SUFFIX, ""));
  return out;
}

function lookupOne(
  table: ModelPriceTable,
  model: string,
  options: PriceLookupOptions,
): ModelPrice | undefined {
  const exact = table[model.trim()];
  if (exact) return exact;
  if (options.exactOnly?.has(model.trim())) return undefined;
  const lowered = new Map<string, ModelPrice>();
  for (const [key, price] of Object.entries(table)) lowered.set(key.toLowerCase(), price);
  for (const candidate of modelIdCandidates(model)) {
    const price = table[candidate] ?? lowered.get(candidate.toLowerCase());
    if (price) return price;
  }
  return undefined;
}

/**
 * Finds the price for the first model id that resolves. Callers pass the
 * requested model first and the provider-reported model second, because
 * providers report dated snapshots (`gpt-4o-2024-08-06`) for aliases.
 */
export function lookupModelPrice(
  table: ModelPriceTable,
  models: readonly (string | null | undefined)[],
  options: PriceLookupOptions = {},
): ModelPrice | undefined {
  for (const model of models) {
    if (typeof model !== "string" || model.trim().length === 0) continue;
    const price = lookupOne(table, model, options);
    if (price) return price;
  }
  return undefined;
}

/**
 * Prices plain prompt/completion usage. When no model resolves, costUsd is 0
 * and costUnknown is true so budget enforcement fails closed.
 */
export function priceTokenUsage(
  table: ModelPriceTable,
  models: readonly (string | null | undefined)[],
  promptTokens: number,
  completionTokens: number,
  options: PriceLookupOptions = {},
): ProviderUsage {
  const price = lookupModelPrice(table, models, options);
  if (!price) return { promptTokens, completionTokens, costUsd: 0, costUnknown: true };
  return {
    promptTokens,
    completionTokens,
    costUsd: (promptTokens * price.input + completionTokens * price.output) / 1_000_000,
  };
}

/** Usage for self-hosted providers PacketAgent does not meter per token. */
export function unmeteredUsage(promptTokens: number, completionTokens: number): ProviderUsage {
  return { promptTokens, completionTokens, costUsd: 0 };
}
