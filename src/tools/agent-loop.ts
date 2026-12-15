import { recordedCall } from "../providers/ledger.js";
import {
  agentProviderRouteKey,
  getDefaultRouter,
  type ProviderRouter,
} from "../providers/router.js";
import type {
  ProviderCallResult,
  ProviderMessage,
  ProviderName,
  ProviderStopDetails,
  ProviderToolDef,
} from "../providers/types.js";
import { providerGenerationPolicy, providerModel } from "../providers/catalog.js";
import { malformedToolCalls } from "../providers/tool-input.js";
import { getDefaultToolRegistry } from "./registry.js";
import { executeTool } from "./executor.js";
import type { ToolCallRecord, ToolDefinition } from "./types.js";

export interface AgentLoopInput {
  workspaceId: string;
  userId: string;
  runId?: string;
  agentId?: string;
  routeKey: string;
  providerName?: ProviderName;
  model?: string;
  systemPrompt: string;
  userPrompt: string;
  toolNames?: string[];
  maxTurns?: number;
  signal?: AbortSignal;
}

export interface AgentLoopResult {
  finalContent: string;
  toolCalls: ToolCallRecord[];
  modelUsed: string;
  costUsd: number;
  turnsUsed: number;
  finishReason: ProviderCallResult["finishReason"] | "max_turns";
  /** Present when the provider refused the turn (`finishReason: "refusal"`). */
  stopDetails?: ProviderStopDetails;
}

const MAX_TURNS_DEFAULT = 8;

function toolDefForProvider(tool: ToolDefinition): ProviderToolDef {
  return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
}

/**
 * Resolves the provider/model for a loop. An explicit providerName always wins;
 * without a model it uses the route's model when the route already targets
 * that provider, then the provider's agent route, then its catalog default.
 */
function resolveAgentRoute(
  router: ProviderRouter,
  input: Pick<AgentLoopInput, "routeKey" | "providerName" | "model">,
): { provider: ProviderName; model: string } {
  const routed = router.resolve(input.routeKey);
  const provider = input.providerName;
  if (!provider) return { provider: routed.provider, model: input.model ?? routed.model };
  if (input.model) return { provider, model: input.model };
  if (routed.provider === provider) return { provider, model: routed.model };
  if (provider !== "stub") {
    const agentRoute = router.resolve(agentProviderRouteKey(provider));
    if (agentRoute.provider === provider) return { provider, model: agentRoute.model };
  }
  return { provider, model: providerModel(provider, "smart") };
}

export async function runAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  const registry = getDefaultToolRegistry();
  const tools = (input.toolNames ?? registry.list().map((t) => t.name))
    .map((name) => registry.get(name))
    .filter((t): t is ToolDefinition => Boolean(t));
  const toolDefs = tools.map(toolDefForProvider);
  const router = getDefaultRouter();
  const route = resolveAgentRoute(router, input);
  if (route.provider !== "stub" && !router.has(route.provider)) {
    throw new Error(`provider "${route.provider}" is not registered for agent execution`);
  }
  const maxTurns = Math.max(1, Math.min(input.maxTurns ?? MAX_TURNS_DEFAULT, 16));

  const messages: ProviderMessage[] = [
    { role: "system", content: input.systemPrompt },
    { role: "user", content: input.userPrompt },
  ];

  const toolCalls: ToolCallRecord[] = [];
  let totalCost = 0;
  let modelUsed = route.model;
  let finishReason: AgentLoopResult["finishReason"] = "stop";
  let turnsUsed = 0;
  let malformedCorrections = 0;
  const generationPolicy = providerGenerationPolicy(route.provider);

  for (let turn = 0; turn < maxTurns; turn++) {
    turnsUsed = turn + 1;
    if (input.signal?.aborted) {
      finishReason = "error";
      break;
    }

    const callResult = await recordedCall(
      {
        workspaceId: input.workspaceId,
        routeKey: input.routeKey,
        provider: route.provider,
        model: route.model,
      },
      () =>
        router.call({
          workspaceId: input.workspaceId,
          routeKey: input.routeKey,
          provider: route.provider,
          messages,
          ...(toolDefs.length > 0 ? { tools: toolDefs } : {}),
          model: route.model,
          ...(input.signal ? { signal: input.signal } : {}),
          maxTokens: 2048,
        }),
    );

    modelUsed = callResult.model;
    totalCost += callResult.usage.costUsd;
    finishReason = callResult.finishReason;

    const assistantToolCalls = callResult.toolCalls ?? [];
    if (callResult.content || assistantToolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: callResult.content,
        ...(assistantToolCalls.length > 0 ? { toolCalls: assistantToolCalls } : {}),
      });
    }

    if (callResult.finishReason === "refusal") {
      // A refusal is a policy decision, not a transient failure: stop here
      // rather than re-prompting, and surface the provider's explanation.
      return {
        finalContent: callResult.content,
        toolCalls,
        modelUsed,
        costUsd: totalCost,
        turnsUsed,
        finishReason: "refusal",
        ...(callResult.stopDetails ? { stopDetails: callResult.stopDetails } : {}),
      };
    }

    const malformed = malformedToolCalls(callResult.toolCalls);
    if (malformed.length > 0) {
      if (malformedCorrections < generationPolicy.malformedToolInputCorrectionAttempts) {
        malformedCorrections++;
        // Every replayed tool call needs a result before the next turn, even
        // though none of them were executed.
        const malformedIds = new Set(malformed.map((toolCall) => toolCall.id));
        for (const toolCall of assistantToolCalls) {
          messages.push({
            role: "tool",
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: JSON.stringify({
              error: malformedIds.has(toolCall.id)
                ? "malformed JSON arguments; the tool was not executed"
                : "not executed because another tool call in the same turn was malformed",
            }),
          });
        }
        messages.push({
          role: "user",
          content: [
            "Your previous tool call had malformed JSON arguments.",
            "Make one corrected tool call using a JSON object that matches the tool schema.",
            `Invalid tool calls: ${malformed.map((toolCall) => toolCall.name).join(", ")}.`,
          ].join(" "),
        });
        continue;
      }

      const timestamp = new Date().toISOString();
      for (const toolCall of malformed) {
        toolCalls.push({
          id: toolCall.id,
          toolName: toolCall.name,
          input: toolCall.input,
          error: `tool "${toolCall.name}" returned malformed input after one correction attempt`,
          durationMs: 0,
          startedAt: timestamp,
          completedAt: timestamp,
          status: "error",
        });
      }
      return {
        finalContent: callResult.content,
        toolCalls,
        modelUsed,
        costUsd: totalCost,
        turnsUsed,
        finishReason: "error",
      };
    }

    if (
      callResult.finishReason !== "tool_use" ||
      !callResult.toolCalls ||
      callResult.toolCalls.length === 0
    ) {
      return {
        finalContent: callResult.content,
        toolCalls,
        modelUsed,
        costUsd: totalCost,
        turnsUsed,
        finishReason,
      };
    }

    for (const toolCall of callResult.toolCalls) {
      const definition = registry.get(toolCall.name);
      if (!definition) {
        const synthetic: ToolCallRecord = {
          id: toolCall.id,
          toolName: toolCall.name,
          input: toolCall.input,
          error: `tool "${toolCall.name}" is not registered`,
          durationMs: 0,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          status: "error",
        };
        toolCalls.push(synthetic);
        messages.push({
          role: "tool",
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content: JSON.stringify({ error: synthetic.error }),
        });
        continue;
      }
      const record = await executeTool({
        tool: definition,
        input: toolCall.input,
        context: {
          workspaceId: input.workspaceId,
          userId: input.userId,
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.agentId ? { agentId: input.agentId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        },
      });
      toolCalls.push({ ...record, id: toolCall.id });
      const payload =
        record.status === "ok"
          ? { result: record.output }
          : { error: record.error, output: record.output };
      messages.push({
        role: "tool",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: JSON.stringify(payload).slice(0, 8_000),
      });
    }
  }

  return {
    finalContent: "",
    toolCalls,
    modelUsed,
    costUsd: totalCost,
    turnsUsed,
    finishReason: finishReason === "tool_use" ? "max_turns" : finishReason,
  };
}
