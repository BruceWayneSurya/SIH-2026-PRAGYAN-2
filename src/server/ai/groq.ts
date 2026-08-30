/**
 * Server-only Groq client.
 *
 * The API key is read from `process.env.GROQ_API_KEY` and is NEVER exposed
 * to the browser — every AI feature in the app calls into a server route
 * (e.g. /api/ai/chat) that imports this module.
 *
 * We call Groq's OpenAI-compatible REST endpoint directly so we don't add a
 * new dependency.
 * Docs: https://console.groq.com/docs/openai
 */

export const GROQ_API_KEY = process.env.GROQ_API_KEY ?? "";
export const GROQ_MODEL = process.env.GROQ_MODEL ?? "openai/gpt-oss-20b";

const DEFAULT_FALLBACK_MODELS = [
  "openai/gpt-oss-20b",
  "qwen/qwen3-32b",
  "meta-llama/llama-4-scout-17b-16e-instruct",
  "meta-llama/llama-4-maverick-17b-128e-instruct",
  "deepseek-r1-distill-llama-70b",
];

export type GroqMessage = {
  role: "user" | "model" | "assistant" | "system";
  parts?: { text: string }[];
  content?: string;
};

export type GroqChatRequest = {
  system?: string;
  messages: GroqMessage[];
  temperature?: number;
  maxOutputTokens?: number;
};

export type GroqChatResponse = {
  text: string;
  model: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
};

export class GroqError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = "GroqError";
    this.status = status;
  }
}

export function isAiConfigured(): boolean {
  return Boolean(GROQ_API_KEY && GROQ_API_KEY.trim().length > 0);
}

function configuredModelCandidates() {
  const extraFallbacks = (process.env.GROQ_FALLBACK_MODELS ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);

  return Array.from(
    new Set([GROQ_MODEL, ...extraFallbacks, ...DEFAULT_FALLBACK_MODELS]),
  );
}

function toGroqMessages(req: GroqChatRequest) {
  const messages: { role: "system" | "user" | "assistant"; content: string }[] = [];

  if (req.system?.trim()) {
    messages.push({ role: "system", content: req.system.trim() });
  }

  for (const message of req.messages) {
    const content =
      message.content ??
      message.parts
        ?.map((part) => part.text ?? "")
        .join("")
        .trim() ??
      "";

    if (!content.trim()) continue;

    const role =
      message.role === "model" || message.role === "assistant"
        ? "assistant"
        : message.role === "system"
          ? "system"
          : "user";

    messages.push({
      role,
      content: content.trim(),
    });
  }

  return messages;
}

function shouldTryNextModel(status: number, detail: string) {
  const lowerDetail = detail.toLowerCase();
  return (
    [400, 403, 404].includes(status) &&
    (lowerDetail.includes("model") || lowerDetail.includes("access"))
  );
}

async function fetchAvailableModelIds(): Promise<string[]> {
  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
    });

    if (!res.ok) return [];

    const data = (await res.json()) as { data?: { id?: string }[] };
    return (data.data ?? [])
      .map((model) => model.id)
      .filter((id): id is string => Boolean(id))
      .filter((id) => !/(whisper|guard|tts|audio|vision)/i.test(id));
  } catch {
    return [];
  }
}

async function postChatCompletion(
  req: GroqChatRequest,
  model: string,
): Promise<GroqChatResponse> {
  const body = {
    model,
    messages: toGroqMessages(req),
    temperature: req.temperature ?? 0.6,
    max_tokens: req.maxOutputTokens ?? 1024,
  };

  let res: Response;
  try {
    res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${GROQ_API_KEY}`,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new GroqError(
      `Could not reach the Groq API: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }

  if (!res.ok) {
    let detail = "";
    try {
      const j = (await res.json()) as { error?: { message?: string } };
      detail = j?.error?.message ?? "";
    } catch {
      // ignore — we'll just use the status text
    }
    throw new GroqError(detail || `Groq API returned HTTP ${res.status}`, res.status);
  }

  const data = (await res.json()) as {
    choices?: {
      message?: { content?: string };
    }[];
    model?: string;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };

  const text = data.choices?.[0]?.message?.content?.trim() ?? "";

  if (!text) {
    throw new GroqError("Groq returned an empty response.", 502);
  }

  return {
    text,
    model: data.model ?? model,
    usage: data.usage
      ? {
          promptTokens: data.usage.prompt_tokens,
          completionTokens: data.usage.completion_tokens,
          totalTokens: data.usage.total_tokens,
        }
      : undefined,
  };
}

/**
 * Calls Groq's OpenAI-compatible chat completions endpoint.
 * Throws GroqError on any non-2xx response.
 */
export async function groqChat(req: GroqChatRequest): Promise<GroqChatResponse> {
  if (!isAiConfigured()) {
    throw new GroqError(
      "AI features are not configured on the server. Set GROQ_API_KEY in your .env to enable them.",
      503,
    );
  }

  const triedModels = new Set<string>();
  let lastModelError: GroqError | null = null;

  for (const model of configuredModelCandidates()) {
    triedModels.add(model);
    try {
      return await postChatCompletion(req, model);
    } catch (err) {
      if (!(err instanceof GroqError) || !shouldTryNextModel(err.status, err.message)) {
        throw err;
      }
      lastModelError = err;
    }
  }

  for (const model of await fetchAvailableModelIds()) {
    if (triedModels.has(model)) continue;
    try {
      return await postChatCompletion(req, model);
    } catch (err) {
      if (!(err instanceof GroqError) || !shouldTryNextModel(err.status, err.message)) {
        throw err;
      }
      lastModelError = err;
    }
  }

  throw (
    lastModelError ??
    new GroqError(
      "No accessible Groq chat model was found for this API key. Set GROQ_MODEL to a model listed in your Groq console.",
      502,
    )
  );
}

/**
 * Quick single-turn prompt (no chat history). Used by one-shot AI helpers
 * like "summarize this note" or "explain this concept".
 */
export async function groqPrompt(
  prompt: string,
  system?: string,
  opts: { temperature?: number; maxOutputTokens?: number } = {},
): Promise<string> {
  const res = await groqChat({
    system,
    messages: [{ role: "user", parts: [{ text: prompt }] }],
    temperature: opts.temperature,
    maxOutputTokens: opts.maxOutputTokens,
  });
  return res.text;
}
