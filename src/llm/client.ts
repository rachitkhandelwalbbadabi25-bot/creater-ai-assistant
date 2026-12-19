import type {
  ChatMessage,
  ToolSchemaDefinition,
  NativeToolCall,
  ChatWithToolsOptions,
  ChatWithToolsResult,
  OllamaPriority,
} from "./ollama.js";
import { env } from "@config/index.js";
import {
  ProviderAvailability,
  getProviderForModel,
  type ModelProvider,
  type GenerationOptions,
  type StructuredOutputFormat,
} from "@config/models.js";
import { createLogger } from "@utils/logger.js";
import { IS_RUNTIME_DEBUG } from "@utils/perf.js";
import { withLlmApiRetry } from "../tools/external/api.js";
import { llmSemanticCache } from "./semanticCache.js";

const log = createLogger("llm/client");

export type {
  ChatMessage,
  ToolSchemaDefinition,
  NativeToolCall,
  ChatWithToolsOptions,
  ChatWithToolsResult,
  OllamaPriority,
  StructuredOutputFormat,
};

export interface UnifiedChatOptions {
  model: string;
  messages: ChatMessage[];
  // Allow any generation options defined in GenerationOptions (temperature, top_p, top_k, num_predict, repeat_penalty, stop, num_ctx, num_thread)
  options?: Partial<GenerationOptions>;
  format?: StructuredOutputFormat;
  priority?: OllamaPriority;
}

function getProvider(modelId: string): ModelProvider {
  return getProviderForModel(modelId);
}

async function callOpenAICompatible(
  opts: UnifiedChatOptions,
  baseUrl: string,
  apiKey: string,
  providerName: string,
): Promise<string> {
  return withLlmApiRetry(`llm.${providerName.toLowerCase()}`, async () => {
    const body = {
      model: opts.model,
      messages: opts.messages,
      max_tokens: opts.options?.num_predict ?? 4096,
      temperature: opts.options?.temperature ?? 0.7,
    };

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`${providerName} API error ${res.status}: ${err}`);
    }

    const data = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    return data.choices[0]?.message?.content?.trim() ?? "";
  });
}

async function callAnthropic(opts: UnifiedChatOptions): Promise<string> {
  const apiKey = env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");

  return withLlmApiRetry("llm.anthropic", async () => {
    const system = opts.messages.find((m) => m.role === "system")?.content ?? "";
    const userMessages = opts.messages.filter((m) => m.role !== "system");

    const body = {
      model: opts.model,
      max_tokens: opts.options?.num_predict ?? 4096,
      temperature: opts.options?.temperature ?? 0.7,
      ...(system ? { system } : {}),
      messages: userMessages,
    };

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Anthropic API error ${res.status}: ${err}`);
    }

    const data = (await res.json()) as { content: Array<{ type: string; text: string }> };
    return data.content.map((c) => c.text).join("").trim();
  });
}

async function callGemini(opts: UnifiedChatOptions): Promise<string> {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not set");

  return withLlmApiRetry("llm.gemini", async () => {
    const contents = opts.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
    const systemText = opts.messages.find((m) => m.role === "system")?.content;

    const body: Record<string, unknown> = {
      contents,
      generationConfig: {
        maxOutputTokens: opts.options?.num_predict ?? 4096,
        temperature: opts.options?.temperature ?? 0.7,
      },
    };
    if (systemText) {
      body.systemInstruction = { parts: [{ text: systemText }] };
    }

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${opts.model}:generateContent?key=${apiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Gemini API error ${res.status}: ${err}`);
    }

    const data = (await res.json()) as {
      candidates: Array<{ content: { parts: Array<{ text: string }> } }>;
    };
    return data.candidates[0]?.content?.parts?.map((p) => p.text).join("").trim() ?? "";
  });
}

async function fallbackToLocal(opts: UnifiedChatOptions): Promise<string> {
  const { isOllamaAvailable } = await import("./ollama.js");
  const available = await isOllamaAvailable();
  if (!available) {
    if (ProviderAvailability.gemini) {
      log.info("Falling back to Gemini in fallbackToLocal...");
      return callGemini({ ...opts, model: "gemini-1.5-flash" });
    }
    if (ProviderAvailability.openai) {
      log.info("Falling back to OpenAI in fallbackToLocal...");
      return callOpenAICompatible({ ...opts, model: "gpt-4o-mini" }, "https://api.openai.com/v1", env.OPENAI_API_KEY, "OpenAI");
    }
    if (ProviderAvailability.anthropic) {
      log.info("Falling back to Anthropic in fallbackToLocal...");
      return callAnthropic({ ...opts, model: "claude-3-haiku-20240307" });
    }
    throw new Error(`Unable to connect to Ollama at ${env.OLLAMA_BASE_URL} (ConnectionRefused). Please make sure Ollama is running.`);
  }

  log.warn(`Falling back to local model: ${env.OLLAMA_PRIMARY_MODEL}`);
  const { chat: ollamaChat } = await import("./ollama.js");
  return ollamaChat({ ...opts, model: env.OLLAMA_PRIMARY_MODEL });
}

export async function chat(opts: UnifiedChatOptions): Promise<string> {
  const userMessages = opts.messages.filter((m) => m.role === "user");
  const canUseSemanticCache =
    env.ENABLE_SEMANTIC_CACHE &&
    userMessages.length === 1 &&
    opts.messages.length <= 2 &&
    !opts.format;
  const cachePrompt = canUseSemanticCache ? userMessages[0]?.content ?? "" : "";

  if (canUseSemanticCache && cachePrompt) {
    const cached = llmSemanticCache.get(opts.model, cachePrompt, "chat");
    if (cached !== null) {
      log.debug("LLM semantic cache hit (<1ms)", { model: opts.model, promptLen: cachePrompt.length });
      return cached;
    }
  }

  const provider = getProvider(opts.model);
  if (provider === "ollama") {
    const { isOllamaAvailable } = await import("./ollama.js");
    const available = await isOllamaAvailable();
    if (!available) {
      log.warn(`Ollama service at ${env.OLLAMA_BASE_URL} is unreachable. Checking cloud fallback providers.`);
      if (ProviderAvailability.gemini) {
        log.info("Falling back to Gemini...");
        return callGemini({ ...opts, model: "gemini-1.5-flash" });
      }
      if (ProviderAvailability.openai) {
        log.info("Falling back to OpenAI...");
        return callOpenAICompatible({ ...opts, model: "gpt-4o-mini" }, "https://api.openai.com/v1", env.OPENAI_API_KEY, "OpenAI");
      }
      if (ProviderAvailability.anthropic) {
        log.info("Falling back to Anthropic...");
        return callAnthropic({ ...opts, model: "claude-3-haiku-20240307" });
      }
      throw new Error(`Unable to connect to Ollama at ${env.OLLAMA_BASE_URL} (ConnectionRefused). Please make sure Ollama is running.`);
    }
  }
  if (IS_RUNTIME_DEBUG) {
    log.info(`Chat -> provider: ${provider}, model: ${opts.model}`);
    log.info("Prompt received", {
      provider,
      model: opts.model,
      messageCount: opts.messages.length,
      format: opts.format ?? "text",
      lastMsg: opts.messages[opts.messages.length - 1]?.content.slice(0, 120),
    });
  }

  try {
    switch (provider) {
      case "anthropic":
        if (!ProviderAvailability.anthropic) throw new Error("Anthropic key not configured");
        return await callAnthropic(opts);
      case "openai":
        if (!ProviderAvailability.openai) throw new Error("OpenAI key not configured");
        return await callOpenAICompatible(opts, "https://api.openai.com/v1", env.OPENAI_API_KEY, "OpenAI");
      case "grok":
        if (!ProviderAvailability.grok) throw new Error("Grok key not configured");
        return await callOpenAICompatible(opts, "https://api.x.ai/v1", env.GROK_API_KEY, "Grok");
      case "deepseek":
        if (!ProviderAvailability.deepseek) throw new Error("DeepSeek key not configured");
        return await callOpenAICompatible(opts, "https://api.deepseek.com/v1", env.DEEPSEEK_API_KEY, "DeepSeek");
      case "gemini":
        if (!ProviderAvailability.gemini) throw new Error("Gemini key not configured");
        return await callGemini(opts);
      default: {
        const { chat: ollamaChat } = await import("./ollama.js");
        const response = await ollamaChat(opts as never);
        if (canUseSemanticCache && cachePrompt && response) {
          llmSemanticCache.set(opts.model, cachePrompt, response, "chat");
        }
        return response;
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isAbort =
      Boolean((opts as { signal?: AbortSignal }).signal?.aborted) ||
      (err instanceof Error && err.name === "AbortError") ||
      /\baborted\b/i.test(message);
    if (isAbort) {
      throw err;
    }

    log.error(`Cloud provider (${provider}) failed: ${message}. Initiating fallback chain.`);
    // Fallback chain for specific model failures — NEVER recurse into the same model
    const fallbackModels: string[] = [];
    if (opts.model === "qwen3:4b") {
      fallbackModels.push("qwen2.5:3b");
    }
    for (const fbModel of fallbackModels) {
      if (fbModel === opts.model) continue;
      try {
        log.info(`Attempting fallback model: ${fbModel}`);
        const fbOpts = { ...opts, model: fbModel } as any;
        const result = await chat(fbOpts);
        return result;
      } catch (fbErr) {
        log.warn(`Fallback model ${fbModel} also failed`, { error: fbErr instanceof Error ? fbErr.message : String(fbErr) });
        // continue to next fallback
      }
    }
    // If all fallbacks fail, fall back to local default
    return fallbackToLocal(opts);
  }
}

export async function chatStream(
  opts: Omit<UnifiedChatOptions, "format">,
  onToken: (token: string) => void,
): Promise<string> {
  const provider = getProvider(opts.model);
  if (IS_RUNTIME_DEBUG) {
    log.info("Prompt received", {
      provider,
      model: opts.model,
      messageCount: opts.messages.length,
      stream: true,
      lastMsg: opts.messages[opts.messages.length - 1]?.content.slice(0, 120),
    });
  }

  if (provider === "ollama") {
    const { isOllamaAvailable } = await import("./ollama.js");
    const available = await isOllamaAvailable();
    if (!available) {
      log.warn(`Ollama service at ${env.OLLAMA_BASE_URL} is unreachable. Checking cloud fallback providers.`);
      // Check cloud providers before failing
      if (ProviderAvailability.gemini) {
        log.info("Falling back to Gemini...");
        const res = await callGemini({ ...opts, model: "gemini-1.5-flash" });
        onToken(res);
        return res;
      }
      if (ProviderAvailability.openai) {
        log.info("Falling back to OpenAI...");
        const res = await callOpenAICompatible({ ...opts, model: "gpt-4o-mini" }, "https://api.openai.com/v1", env.OPENAI_API_KEY, "OpenAI");
        onToken(res);
        return res;
      }
      if (ProviderAvailability.anthropic) {
        log.info("Falling back to Anthropic...");
        const res = await callAnthropic({ ...opts, model: "claude-3-haiku-20240307" });
        onToken(res);
        return res;
      }
      throw new Error(`Unable to connect to Ollama at ${env.OLLAMA_BASE_URL} (ConnectionRefused). Please make sure Ollama is running.`);
    }

    try {
      const ollamaModule = await import("./ollama.js");
      const ollamaChatStream = ollamaModule.chatStream as any;
      const response: any = await ollamaChatStream(opts as never, onToken);
      const content = typeof response === "string" ? response : (response?.message?.content ?? "");
      if (IS_RUNTIME_DEBUG) {
        log.info("Ollama stream response received", { model: opts.model, responseLength: content.length });
      }
      return content.trim();
    } catch (err) {
      log.error(`Local Ollama stream failed for model ${opts.model}: ${err}. Checking fallback providers.`);
      
      // Attempt available cloud fallback providers before throwing
      if (ProviderAvailability.gemini) {
        try {
          log.info("Falling back from Ollama to Gemini stream...");
          const res = await callGemini({ ...opts, model: "gemini-1.5-flash" });
          onToken(res);
          return res;
        } catch (gErr) {
          log.warn("Gemini fallback failed", { error: String(gErr) });
        }
      }
      if (ProviderAvailability.openai) {
        try {
          log.info("Falling back from Ollama to OpenAI stream...");
          const res = await callOpenAICompatible({ ...opts, model: "gpt-4o-mini" }, "https://api.openai.com/v1", env.OPENAI_API_KEY, "OpenAI");
          onToken(res);
          return res;
        } catch (oErr) {
          log.warn("OpenAI fallback failed", { error: String(oErr) });
        }
      }
      if (ProviderAvailability.anthropic) {
        try {
          log.info("Falling back from Ollama to Anthropic stream...");
          const res = await callAnthropic({ ...opts, model: "claude-3-haiku-20240307" });
          onToken(res);
          return res;
        } catch (aErr) {
          log.warn("Anthropic fallback failed", { error: String(aErr) });
        }
      }

      throw err;
    }
  }

  try {
    const response = await chat(opts);
    onToken(response);
    if (IS_RUNTIME_DEBUG) {
      log.info("Stream ended", {
        provider,
        model: opts.model,
        stream: false,
        outputChars: response.length,
      });
    }
    return response;
  } catch {
    const local = await fallbackToLocal(opts);
    onToken(local);
    if (IS_RUNTIME_DEBUG) {
      log.info("Stream ended", {
        provider,
        model: opts.model,
        stream: false,
        outputChars: local.length,
      });
    }
    return local;
  }
}

/**
 * Unified native tool-calling chat interface (Ollama native `tools` API by default,
 * plus OpenAI-compatible cloud providers when configured).
 */
export async function chatWithTools(opts: ChatWithToolsOptions): Promise<ChatWithToolsResult> {
  const provider = getProvider(opts.model);

  if (provider === "ollama") {
    const ollamaModule = await import("./ollama.js");
    return ollamaModule.chatWithTools(opts);
  }

  // OpenAI-compatible native function calling (OpenAI, DeepSeek, Grok)
  if (
    (provider === "openai" && ProviderAvailability.openai) ||
    (provider === "deepseek" && ProviderAvailability.deepseek) ||
    (provider === "grok" && ProviderAvailability.grok)
  ) {
    const baseUrl =
      provider === "openai"
        ? "https://api.openai.com/v1"
        : provider === "deepseek"
          ? "https://api.deepseek.com/v1"
          : "https://api.x.ai/v1";
    const apiKey =
      provider === "openai"
        ? env.OPENAI_API_KEY
        : provider === "deepseek"
          ? env.DEEPSEEK_API_KEY
          : env.GROK_API_KEY;

    try {
      return await withLlmApiRetry(`llm.${provider}.tools`, async () => {
        const mappedMessages = opts.messages.map((m) => {
          if (m.role === "tool") {
            return { role: "tool", tool_call_id: m.tool_name || "call", content: m.content };
          }
          if (m.role === "assistant" && m.tool_calls?.length) {
            return {
              role: "assistant",
              content: m.content || null,
              tool_calls: m.tool_calls.map((tc, i) => ({
                id: `call_${i}`,
                type: "function",
                function: {
                  name: tc.function.name,
                  arguments: JSON.stringify(tc.function.arguments || {}),
                },
              })),
            };
          }
          return { role: m.role, content: m.content };
        });

        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: opts.model,
            messages: mappedMessages,
            tools: opts.tools,
            max_tokens: opts.options?.num_predict ?? 1024,
            temperature: opts.options?.temperature ?? 0.2,
          }),
        });
        if (!res.ok) {
          throw new Error(`${provider} tools API error ${res.status}: ${await res.text()}`);
        }
        const data = (await res.json()) as {
          choices?: Array<{
            message?: {
              content?: string | null;
              tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
            };
          }>;
        };
        const msg = data.choices?.[0]?.message;
        const toolCalls: NativeToolCall[] = (msg?.tool_calls || [])
          .filter((tc) => Boolean(tc?.function?.name))
          .map((tc, idx) => {
            let parsedArgs: Record<string, unknown> = {};
            try {
              parsedArgs = tc.function?.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
            } catch {
              parsedArgs = {};
            }
            return {
              id: tc.id || `call_${Date.now()}_${idx + 1}`,
              name: tc.function!.name!,
              arguments: parsedArgs,
            };
          });
        return {
          content: (msg?.content ?? "").trim(),
          toolCalls,
          finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
        };
      });
    } catch (err) {
      log.warn(`Cloud tool calling (${provider}) failed, falling back to local Ollama`, {
        error: err instanceof Error ? err.message : String(err),
      });
      const ollamaModule = await import("./ollama.js");
      return ollamaModule.chatWithTools({ ...opts, model: env.OLLAMA_PRIMARY_MODEL || "qwen3:4b" });
    }
  }

  // Fallback for Anthropic/Gemini or unconfigured cloud -> local Ollama native tool calling
  const ollamaModule = await import("./ollama.js");
  return ollamaModule.chatWithTools({
    ...opts,
    model: env.OLLAMA_PRIMARY_MODEL || "qwen3:4b",
  });
}
