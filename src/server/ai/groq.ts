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
export const GROQ_MODEL =
  process.env.GROQ_MODEL ?? "llama-3.3-70b-versatile";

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

  const body = {
    model: GROQ_MODEL,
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
    throw new GroqError(
      detail || `Groq API returned HTTP ${res.status}`,
      res.status,
    );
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
    model: data.model ?? GROQ_MODEL,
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
