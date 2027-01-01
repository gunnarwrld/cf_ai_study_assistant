/**
 * StudyAgent - A Durable Object that manages individual user study sessions
 * Provides built-in state management, scheduling, and AI capabilities
 */

export const DEFAULT_MAX_CONTEXT_CHARS = 12000;
export const MAX_CONTEXT_MESSAGES = 10;
export const MAX_STORED_MESSAGES = 50;
export const DEFAULT_HISTORY_LIMIT = 20;
export const LEGACY_ERROR_REPLY =
  "Sorry, I encountered an error processing your request. Please try again.";

export const SYSTEM_PROMPT = `You are an AI-powered study assistant. Your goal is to help students learn effectively by:
- Answering questions clearly and concisely
- Explaining complex topics in simple terms
- Providing examples and analogies when helpful
- Encouraging critical thinking
- Remembering previous conversations to provide contextual help
- Suggesting study techniques and memory aids

Be friendly, supportive, and educational. Keep responses focused and helpful.`;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function isLegacyErrorReply(msg) {
  return (
    msg &&
    msg.role === "assistant" &&
    msg.content === LEGACY_ERROR_REPLY
  );
}

function messageChars(msg) {
  return typeof msg?.content === "string" ? msg.content.length : 0;
}

/**
 * Build the prompt sent to the model.
 * Always includes the system prompt and the newest user message.
 * Walks history backwards, keeping whole messages only, at most
 * MAX_CONTEXT_MESSAGES total (including the newest user message),
 * and staying within maxChars when possible.
 */
export function buildContext(
  history,
  newUserMessage,
  maxChars = DEFAULT_MAX_CONTEXT_CHARS
) {
  const systemPrompt = { role: "system", content: SYSTEM_PROMPT };
  const newestUser = {
    role: "user",
    content: typeof newUserMessage === "string" ? newUserMessage : "",
  };

  const budget = Number.isFinite(maxChars) && maxChars > 0
    ? maxChars
    : DEFAULT_MAX_CONTEXT_CHARS;

  const selected = [];
  let usedChars = SYSTEM_PROMPT.length + newestUser.content.length;
  let remainingSlots = MAX_CONTEXT_MESSAGES - 1;

  const prior = Array.isArray(history) ? history : [];
  for (let i = prior.length - 1; i >= 0 && remainingSlots > 0; i--) {
    const msg = prior[i];
    // Skip fallback replies stored by older versions so poisoned sessions recover.
    // Remove this filter once those sessions are no longer relevant.
    if (isLegacyErrorReply(msg)) continue;
    if (!msg || typeof msg.content !== "string" || !msg.role) continue;

    const nextChars = usedChars + msg.content.length;
    if (nextChars > budget) break;

    selected.push({ role: msg.role, content: msg.content });
    usedChars = nextChars;
    remainingSlots -= 1;
  }

  selected.reverse();
  return [systemPrompt, ...selected, newestUser];
}

export function normalizeModelText(result) {
  const text =
    typeof result?.response === "string" ? result.response.trim() : "";
  return text;
}

export function isValidChatMessage(message) {
  return typeof message === "string" && message.trim() !== "";
}

export function isValidSearchQuery(query) {
  return typeof query === "string" && query.trim() !== "";
}

export function parseHistoryLimit(value) {
  if (value === undefined) return DEFAULT_HISTORY_LIMIT;

  if (typeof value === "string") {
    if (!/^[1-9]\d*$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed <= MAX_STORED_MESSAGES
      ? parsed
      : null;
  }

  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_STORED_MESSAGES
  ) {
    return value;
  }

  return null;
}

export class StudyAgent {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.turnInFlight = false;
    this.historyEpoch = 0;
    this.historyLock = Promise.resolve();
  }

  async withHistoryLock(fn) {
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const previous = this.historyLock;
    this.historyLock = next;
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  maxContextChars() {
    const configured = Number(this.env?.MAX_CONTEXT_CHARS);
    return Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_MAX_CONTEXT_CHARS;
  }

  /**
   * Initialize the agent's state on first access
   */
  async initialize() {
    const existingHistory = await this.state.storage.get("chatHistory");
    if (!existingHistory) {
      await this.state.storage.put("chatHistory", []);
      await this.state.storage.put("createdAt", Date.now());
    }
  }

  /**
   * Handle incoming chat messages
   */
  async handleMessage(message) {
    if (!isValidChatMessage(message)) {
      return { ok: false, status: 400, code: "invalid_message" };
    }

    if (this.turnInFlight) {
      return { ok: false, status: 409, code: "turn_in_progress" };
    }

    this.turnInFlight = true;
    try {
      await this.initialize();

      const epochAtStart = this.historyEpoch;
      const chatHistory = (await this.state.storage.get("chatHistory")) || [];
      const userMessage = {
        role: "user",
        content: message,
        timestamp: Date.now(),
      };

      const aiMessages = buildContext(
        chatHistory,
        message,
        this.maxContextChars()
      );

      let result;
      try {
        result = await this.env.AI.run(
          "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
          {
            messages: aiMessages,
            max_tokens: 1024,
            temperature: 0.7,
            stream: false,
          }
        );
      } catch (error) {
        console.error("AI Error:", error);
        return { ok: false, status: 502, code: "ai_unavailable" };
      }

      const aiResponse = normalizeModelText(result);
      if (!aiResponse) {
        console.error("AI Error: empty or non-string model response", result);
        return { ok: false, status: 502, code: "ai_unavailable" };
      }

      const assistantMessage = {
        role: "assistant",
        content: aiResponse,
        timestamp: Date.now(),
      };

      await this.withHistoryLock(async () => {
        // If history was cleared during the model call, do not write the
        // snapshot from the start of the turn back into storage.
        const latestHistory =
          this.historyEpoch !== epochAtStart
            ? (await this.state.storage.get("chatHistory")) || []
            : chatHistory;
        const trimmedHistory = [
          ...latestHistory,
          userMessage,
          assistantMessage,
        ].slice(-MAX_STORED_MESSAGES);
        await this.state.storage.put("chatHistory", trimmedHistory);
      });

      return {
        ok: true,
        response: aiResponse,
        timestamp: assistantMessage.timestamp,
      };
    } finally {
      this.turnInFlight = false;
    }
  }

  /**
   * Get chat history for a user
   */
  async getChatHistory(limit = DEFAULT_HISTORY_LIMIT) {
    await this.initialize();
    const chatHistory = (await this.state.storage.get("chatHistory")) || [];
    return chatHistory.slice(-limit);
  }

  /**
   * Clear chat history
   */
  async clearHistory() {
    await this.withHistoryLock(async () => {
      this.historyEpoch += 1;
      await this.state.storage.put("chatHistory", []);
    });
    return { success: true, message: "Chat history cleared" };
  }

  /**
   * Search through chat history
   */
  async searchHistory(query) {
    await this.initialize();
    const chatHistory = (await this.state.storage.get("chatHistory")) || [];
    const needle = String(query || "").toLowerCase();

    return chatHistory.filter(
      (msg) =>
        typeof msg?.content === "string" &&
        msg.content.toLowerCase().includes(needle)
    );
  }

  /**
   * Handle HTTP requests to the Durable Object
   */
  async fetch(request) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;

      if (request.headers.get("Upgrade") === "websocket") {
        return this.handleWebSocket(request);
      }

      if (path === "/chat" && request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch (error) {
          if (error instanceof SyntaxError) {
            return jsonResponse({ error: "invalid_json" }, 400);
          }
          throw error;
        }

        const result = await this.handleMessage(body?.message);
        if (!result.ok) {
          return jsonResponse({ error: result.code }, result.status);
        }
        return jsonResponse({
          response: result.response,
          timestamp: result.timestamp,
        });
      }

      if (path === "/history" && request.method === "GET") {
        const rawLimit = url.searchParams.get("limit");
        const limit =
          rawLimit === null ? DEFAULT_HISTORY_LIMIT : parseHistoryLimit(rawLimit);
        if (limit === null) {
          return jsonResponse({ error: "invalid_limit" }, 400);
        }
        const history = await this.getChatHistory(limit);
        return jsonResponse(history);
      }

      if (path === "/history" && request.method === "DELETE") {
        const result = await this.clearHistory();
        return jsonResponse(result);
      }

      if (path === "/search" && request.method === "GET") {
        const query = url.searchParams.get("q");
        if (!isValidSearchQuery(query)) {
          return jsonResponse({ error: "invalid_query" }, 400);
        }
        const results = await this.searchHistory(query);
        return jsonResponse(results);
      }

      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof SyntaxError) {
        return jsonResponse({ error: "invalid_json" }, 400);
      }
      console.error("Durable Object error:", error);
      return jsonResponse({ error: "internal_error" }, 500);
    }
  }

  /**
   * Handle WebSocket connections for real-time chat
   */
  async handleWebSocket(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    server.accept();

    server.addEventListener("message", async (event) => {
      try {
        const data = JSON.parse(event.data);

        if (data.type === "chat") {
          const result = await this.handleMessage(data.message);
          if (!result.ok) {
            server.send(
              JSON.stringify({
                type: "error",
                code: result.code,
              })
            );
            return;
          }
          server.send(
            JSON.stringify({
              type: "response",
              response: result.response,
              timestamp: result.timestamp,
            })
          );
        } else if (data.type === "getHistory") {
          const limit = parseHistoryLimit(data.limit);
          if (limit === null) {
            server.send(
              JSON.stringify({
                type: "error",
                code: "invalid_limit",
              })
            );
            return;
          }
          const history = await this.getChatHistory(limit);
          server.send(
            JSON.stringify({
              type: "history",
              history,
            })
          );
        } else if (data.type === "search") {
          if (!isValidSearchQuery(data.query)) {
            server.send(
              JSON.stringify({
                type: "error",
                code: "invalid_query",
              })
            );
            return;
          }
          const results = await this.searchHistory(data.query);
          server.send(
            JSON.stringify({
              type: "searchResults",
              results,
            })
          );
        }
      } catch (error) {
        console.error("WebSocket handler error:", error);
        server.send(
          JSON.stringify({
            type: "error",
            code: "internal_error",
          })
        );
      }
    });

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }
}

export default StudyAgent;
