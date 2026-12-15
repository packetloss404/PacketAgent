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
 * The most expensive input and output rates across one or more of a provider's
 * own price tables (each rate maximized independently). Used to estimate an
 * unpriced model's cost for reporting (usage ledgers, dashboards). It is NOT a
 * budget bound: an off-table model can cost far more, so the Worker supervisor
 * charges an unpriced call its full reservation instead. Returns `{ input: 0, output: 0 }` only
 * when every table is empty.
 */
export function conservativePrice(...tables: readonly ModelPriceTable[]): ModelPrice {
  let input = 0;
  let output = 0;
  for (const table of tables) {
    for (const price of Object.values(table)) {
      if (Number.isFinite(price.input)) input = Math.max(input, price.input);
      if (Number.isFinite(price.output)) output = Math.max(output, price.output);
    }
  }
  return { input, output };
}

/**
 * Prices plain prompt/completion usage. When no model resolves, the call is
 * still marked costUnknown, and costUsd is an estimate at the table's most
 * expensive input and output rates (see conservativePrice) so reports do not
 * show the call as free. Budget enforcement ignores this estimate and fails
 * closed on costUnknown.
 */
export function priceTokenUsage(
  table: ModelPriceTable,
  models: readonly (string | null | undefined)[],
  promptTokens: number,
  completionTokens: number,
  options: PriceLookupOptions = {},
): ProviderUsage {
  const price = lookupModelPrice(table, models, options);
  const rate = price ?? conservativePrice(table);
  return {
    promptTokens,
    completionTokens,
    costUsd: (promptTokens * rate.input + completionTokens * rate.output) / 1_000_000,
    ...(price ? {} : { costUnknown: true }),
  };
}

/** Usage for self-hosted providers PacketAgent does not meter per token. */
export function unmeteredUsage(promptTokens: number, completionTokens: number): ProviderUsage {
  return { promptTokens, completionTokens, costUsd: 0 };
}
