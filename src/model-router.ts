import {
  createOpenAIAdaptiveProvider,
  withModelFallbacks,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@future-agi/omega-core";
import type { NightShiftConfig } from "./config.js";
import type { ShiftLogger } from "./logger.js";
import type { ShiftStateStore } from "./state-store.js";

export interface RoutedModelOptions {
  readonly config: NightShiftConfig;
  readonly logger: ShiftLogger;
  readonly store: ShiftStateStore;
  readonly shiftId: string;
  readonly agentName: string;
  readonly tier: "coder" | "fast";
  readonly taskId?: string;
}

function isRateLimitError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.includes("429") || text.toLowerCase().includes("rate limit");
}

function isRetryableProviderError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return (
    isRateLimitError(error) ||
    text.includes("422") ||
    text.includes("503") ||
    text.includes("502") ||
    text.includes("504") ||
    text.toLowerCase().includes("timeout") ||
    text.toLowerCase().includes("overloaded") ||
    text.toLowerCase().includes("econnreset")
  );
}

/**
 * Create an Omega `ModelProvider` backed by NVIDIA NIM with automatic multi-model fallback
 * (`withModelFallbacks`) and `429` exponential backoff + telemetry recording.
 */
export function createResilientNvidiaProvider(options: RoutedModelOptions): ModelProvider {
  const { config, logger, store, shiftId, agentName, tier, taskId } = options;

  const modelChain =
    tier === "fast"
      ? [config.fastModel, config.primaryModel, ...config.backupModels]
      : [config.primaryModel, ...config.backupModels, config.fastModel];

  const uniqueModels = [...new Set(modelChain)];

  const providers = uniqueModels.map((modelName, index) =>
    createOpenAIAdaptiveProvider({
      id: `nvidia:${modelName}`,
      model: modelName,
      baseUrl: config.openaiBaseUrl,
      apiKey: config.nvidiaApiKey,
      apiMode: "chat",
      timeoutMs: 30_000,
      totalTimeoutMs: 45_000,
      defaultMaxOutputTokens: 2048,
      promptCacheKey: `nightshift-${shiftId}-${index}`
    })
  );

  const [primary, ...fallbacks] = providers;
  const fallbackWrapped =
    fallbacks.length > 0
      ? withModelFallbacks(primary, fallbacks, {
          shouldFallback: (err) => isRetryableProviderError(err),
          onFallback: (info) => {
            logger.log("WARN", agentName, "Model fallback triggered", {
              from: info.from,
              to: info.to,
              attempt: info.attempt,
              reason: info.error instanceof Error ? info.error.message : String(info.error)
            });
            store.recordModelTelemetry({
              shiftId,
              taskId,
              agent: agentName,
              model: info.to,
              fallbackFrom: info.from,
              latencyMs: 0,
              status: "FALLBACK",
              note: info.error instanceof Error ? info.error.message : String(info.error)
            });
          }
        })
      : primary;

  return {
    id: fallbackWrapped.id,
    supports: fallbackWrapped.supports,
    toolResultMedia: fallbackWrapped.toolResultMedia,
    hardBudget: fallbackWrapped.hardBudget,
    stream: fallbackWrapped.stream ? (req: ModelRequest) => fallbackWrapped.stream!(req) : undefined,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      let attempt = 0;
      const maxRateLimitRetries = 3;

      while (true) {
        const started = Date.now();
        try {
          const response = await fallbackWrapped.generate(request);
          const latencyMs = Date.now() - started;
          const totalTokens =
            (response.usage?.inputTokens ?? 0) + (response.usage?.outputTokens ?? 0);
          store.recordModelTelemetry({
            shiftId,
            taskId,
            agent: agentName,
            model: response.raw ? String((response.raw as Record<string, unknown>).model ?? uniqueModels[0]) : uniqueModels[0],
            latencyMs,
            status: "OK",
            tokensUsed: totalTokens
          });
          return response;
        } catch (error) {
          const latencyMs = Date.now() - started;
          if (isRateLimitError(error) && attempt < maxRateLimitRetries) {
            attempt += 1;
            const waitMs = Math.min(30_000, 2000 * 2 ** attempt);
            logger.log("WARN", agentName, `All NVIDIA models rate-limited; cooling down ${waitMs}ms`, {
              attempt,
              taskId
            });
            store.recordModelTelemetry({
              shiftId,
              taskId,
              agent: agentName,
              model: uniqueModels[0],
              latencyMs,
              status: "RATE_LIMIT",
              note: `Cooldown ${waitMs}ms (attempt ${attempt})`
            });
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }

          store.recordModelTelemetry({
            shiftId,
            taskId,
            agent: agentName,
            model: uniqueModels[0],
            latencyMs,
            status: "ERROR",
            note: error instanceof Error ? error.message : String(error)
          });
          throw error;
        }
      }
    }
  };
}
